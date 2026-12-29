import AppKit
import SwiftUI

enum StudioInk {
  static let desk = Ink.sidebar
  static let panel = Ink.page
  static let line = Ink.border
  static let sub = Ink.sub
  static let accent = Ink.green
  static let alert = Ink.green
  static let amber = Ink.warning

  // Preserve the six stored color IDs. Only the displayed tones change.
  static let swatches: [(id: String, tone: Color)] = [
    ("#58D6AB", Ink.color(0x00795D, 0x58D6AB)), ("#7CB4FF", Ink.color(0x145FC4, 0x7CB4FF)),
    ("#C7A1FA", Ink.color(0x793DBB, 0xC7A1FA)), ("#FEB863", Ink.color(0xA65700, 0xFEB863)),
    ("#FA829E", Ink.color(0xBF3059, 0xFA829E)), ("#75DBE6", Ink.color(0x006D83, 0x75DBE6)),
  ]
  static let label = Font.system(size: 11, weight: .semibold, design: .monospaced)
}

// Observe the actual document window. Idle views do not install a clock.
struct BotStudio: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @SineState private var visible = false

  struct GroupedClip: Identifiable {
    let job: SineItem
    let children: [SineItem]
    var id: String { job.id }
  }

  // Delta order follows completion times. Keep each comparison together in
  // its original Ref / general / domain order without hiding ordinary jobs.
  static func clipGroups(_ jobs: [SineItem]) -> [GroupedClip] {
    let trials = Dictionary(grouping: jobs.filter { !$0["trialId"].isEmpty }, by: { $0["trialId"] })
    var seen = Set<String>()
    return jobs.compactMap { job in
      let id = job["trialId"]
      guard !id.isEmpty, let group = trials[id],
        let root = group.first(where: { $0["variant"] == "coordinator" })
      else { return GroupedClip(job: job, children: []) }
      guard seen.insert(id).inserted else { return nil }
      // Both rounds are reserved together. Move the entire row only when the next round starts.
      let own = group.filter { $0["botId"] == root["botId"] }
      let started = own.filter { !["queued", "cancelled"].contains($0["status"]) }
      let round = started.map { $0.count("trialRound") }.max() ?? 0
      let visible = round > 0 ? round : (own.contains { $0.count("trialRound") == 1 } ? 1 : 0)
      let clips = ["reference", "general", "domain"].compactMap { role in
        own.first { $0["variant"] == role && $0.count("trialRound") == visible }
      }
      return GroupedClip(job: root, children: clips)
    }
  }

  static func animate(visible: Bool, reduceMotion: Bool, jobs: [SineItem]) -> Bool {
    visible && !reduceMotion && jobs.contains { $0["status"] == "running" }
  }

  private func visibility() {
    guard let window = model.app.window else {
      visible = false
      return
    }
    visible =
      window.isVisible && !window.isMiniaturized && window.occlusionState.contains(.visible)
      && !NSApp.isHidden
  }

  var body: some View {
    StudioWorkspace(model: model, bots: bots, layout: bots.layout, visible: visible)
      .foregroundStyle(Ink.text)
      .font(.system(size: 13))
      .background(StudioInk.desk)
      .tint(StudioInk.accent)
      .sheet(isPresented: $bots.collaborationOpen) {
        TaskCollaboration(model:model,bots:bots)
      }
      .sheet(isPresented: $bots.creating) {
        BotCreation(model: model, bots: bots)
      }
      .sheet(isPresented: $bots.cardCreatorOpen) {
        TaskCardCreatorSheet(model: model, bots: bots)
      }
      .sheet(item: $bots.editingCard) { card in
        if let owner = bots.visibleBots.first(where: { $0.id == card["botId"] }) {
          TaskCardEditorSheet(model: model, bots: bots, bot: owner, card: card)
        } else {
          VStack(spacing: 12) {
            Text("未找到该卡片所属的 Bot。")
              .foregroundStyle(Ink.sub)
            Button("关闭") { bots.editingCard = nil }
              .buttonStyle(QuietButton())
          }
          .padding(24)
        }
      }
      .onAppear { visibility() }
      .onChange(of: bots.loaded,initial:true) { _,loaded in
        if loaded && bots.selectedBot.isEmpty, let first = bots.tracks(solo:"").first { bots.selectedBot = first.id }
      }
      .onDisappear { visible = false }
      .onReceive(
        NotificationCenter.default.publisher(
          for: NSWindow.didChangeOcclusionStateNotification, object: model.app.window)
      ) { _ in visibility() }
      .onReceive(
        NotificationCenter.default.publisher(
          for: NSWindow.didMiniaturizeNotification, object: model.app.window)
      ) { _ in visible = false }
      .onReceive(
        NotificationCenter.default.publisher(
          for: NSWindow.didDeminiaturizeNotification, object: model.app.window)
      ) { _ in visibility() }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didHideNotification)) { _ in
        visible = false
      }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didUnhideNotification)) {
        _ in visibility()
      }
  }
}

private struct StudioWorkspace: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @ObservedObject var layout: WorkbenchLayout
  let visible: Bool

  @SineState private var solo = ""
  @SineState private var search = ""
  @FocusState private var searching: Bool
  @SineState private var dragging: String?
  @SineState private var gearOpen = false
  @SineState private var anchorBotId: String?
  @SineState private var magnifyBase: Int?
  @StateObject private var reorder = TrackReorderController()
  @StateObject private var wires = TaskWireController()
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var query: String { search.trimmed }
  private var isSearching: Bool { !query.isEmpty }
  private var isFiltering: Bool { isSearching || !solo.isEmpty }
  private var canReorderBots: Bool { !isFiltering }
  private var canReorderTasks: Bool { !isFiltering }

  private var allTracks: [SineItem] { bots.tracks(solo: "") }

  private var tracks: [SineItem] {
    let base = bots.tracks(solo: solo)
    guard isSearching else { return base }
    let matchBotIDs = Set(bots.matches.map { $0["botId"] })
    return base.filter { bot in
      bot["name"].localizedCaseInsensitiveContains(query)
        || matchBotIDs.contains(bot.id)
        || bots.lane(bot.id).contains {
          ($0["shortId"] + " " + $0["cardName"] + " " + $0["instruction"] + " " + $0["prompt"] + " " + $0["message"])
            .localizedCaseInsensitiveContains(query)
        }
    }
  }

  private var selection: SineItem? {
    if !bots.selectedBot.isEmpty {
      return bots.visibleBots.first(where: { $0.id == bots.selectedBot })
    }
    return allTracks.first
  }

  private func laneJobs(for bot: SineItem) -> [SineItem] {
    guard isSearching else { return bots.lane(bot.id) }
    let remote = bots.matches.filter { $0["botId"] == bot.id }
    if !remote.isEmpty {
      // A search hit is display-only. Live transitions win over the search reply.
      return remote.map { item in
        bots.jobs.first { $0.id == item.id && $0["botId"] == bot.id } ?? item
      }
    }
    if bot["name"].localizedCaseInsensitiveContains(query) { return bots.lane(bot.id) }
    return bots.lane(bot.id).filter {
      ($0["shortId"] + " " + $0["cardName"] + " " + $0["instruction"] + " " + $0["prompt"] + " " + $0["message"])
        .localizedCaseInsensitiveContains(query)
    }
  }

  private var magnifyGesture: some Gesture {
    MagnifyGesture()
      .onChanged { value in
        let base = magnifyBase ?? layout.density
        if magnifyBase == nil { magnifyBase = base }
        let scale = value.magnification
        let target: Int
        if scale >= 1.4 {
          target = min(ClipDensity.maxValue, base + 2)
        } else if scale >= 1.16 {
          target = min(ClipDensity.maxValue, base + 1)
        } else if scale <= 0.65 {
          target = max(ClipDensity.minValue, base - 2)
        } else if scale <= 0.86 {
          target = max(ClipDensity.minValue, base - 1)
        } else {
          target = base
        }
        if layout.density != target { layout.density = target }
      }
      .onEnded { _ in magnifyBase = nil }
  }

  var body: some View {
    let project = bots.projectsOpen && model.panel == nil
    let hidden = project || bots.settingsPage != nil
    ZStack {
      mainWorkspace
        .opacity(hidden ? 0 : 1)
        .allowsHitTesting(!hidden)
        .accessibilityHidden(hidden)
      if project {
        ProjectPanel(model: model, bots: bots)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .background(Ink.page)
      } else if bots.settingsPage != nil {
        WorkbenchSettings(model: model, bots: bots)
      }
    }
  }

  private var mainWorkspace: some View {
    GeometryReader { box in
      let convWidth = layout.width(box.size.width)
      let botOrderIds = allTracks.map(\.id)
      let chosenId = selection?.id
      let visibleTracks = tracks
      let activeVisible = visible && bots.settingsPage == nil && !bots.projectsOpen
      let _ = reorder.configure(
        canReorder: canReorderBots,
        orderIds: botOrderIds,
        tint: NSColor(StudioInk.accent),
        onCommit: { ids in
          bots.reorderTracks(model, ids)
        },
        onDraggingChange: { id in
          dragging = id
        }
      )
      let _ = wires.configure(
        model: model,
        bots: bots,
        routes: bots.routes,
        selectedJobId: bots.target,
        botOrderIds: botOrderIds,
        windowActive: activeVisible,
        reduceMotion: reduceMotion,
        tint: NSColor(StudioInk.accent),
        isFiltering: isFiltering
      )

      VStack(spacing: 0) {
        header
        if !model.online || !bots.issue.isEmpty {
          HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
            Text(verbatim: model.online ? bots.issue : "连接中断，正在恢复。不会重发任务或代为审批。")
              .lineLimit(1)
            Spacer()
            Button("重新连接") { model.app.refresh() }
          }
          .padding(.horizontal, 14)
          .frame(height: 34)
          .foregroundStyle(Ink.color(0x9A4E00, 0xFFB85C))
          .background(Ink.color(0x9A4E00, 0xFFB85C).opacity(0.08))
        }
        Divider()
        WorkbenchInbox(model: model, bots: bots, rooms: model.directorySlice)
        Divider()
        HStack(spacing: 0) {
          ScrollViewReader { proxy in
            ScrollView(.vertical) {
              LazyVStack(spacing: 8) {
                ForEach(visibleTracks) { bot in
                  let jobs = laneJobs(for: bot)
                  StudioTrack(
                    model: model,
                    bots: bots,
                    bot: bot,
                    jobs: jobs,
                    chosen: bot.id == chosenId,
                    solo: $solo,
                    animate: BotStudio.animate(
                      visible: activeVisible, reduceMotion: reduceMotion, jobs: jobs),
                    query: query,
                    canReorderBots: canReorderBots,
                    canReorderTasks: canReorderTasks,
                    isFiltering: isFiltering,
                    botOrderIds: botOrderIds,
                    draggingBot: $dragging,
                    trackHeight: layout.trackHeight(for: bot.id),
                    reorder: reorder,
                    wires: wires
                  )
                  .equatable()
                }
                if visibleTracks.isEmpty {
                  VStack(spacing:12) {
                    if !bots.loaded { Text("正在同步…") }
                    else if isSearching { Text("未找到匹配的 Bot 或任务") }
                    else if bots.bots.isEmpty {
                      Button("创建第一个 Bot") { bots.creating = true }
                    } else {
                      Button("查看已归档的 Bot") { bots.settingsPage = "历史记录" }
                    }
                  }
                    .foregroundStyle(Ink.sub)
                    .padding(.vertical, 24)
                }
              }
              .padding(10)
            }
            .id("studio-tracks-scroll")
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .simultaneousGesture(magnifyGesture)
            .onChange(of: bots.selectedBot) { _, id in
              if !id.isEmpty && !solo.isEmpty && id != solo {
                solo = ""
              }
              if !id.isEmpty {
                anchorBotId = id
              }
            }
            .onChange(of: bots.settingsPage) { oldValue, newValue in
              if oldValue == nil && newValue != nil {
                anchorBotId = bots.selectedBot.isEmpty ? selection?.id : bots.selectedBot
              } else if oldValue != nil && newValue == nil,
                let id = anchorBotId,
                !id.isEmpty,
                tracks.contains(where: { $0.id == id })
              {
                // Preserve scroll position when unchanged; restore if selected bot shifted.
                if bots.selectedBot == id {
                  return
                }
                if !bots.selectedBot.isEmpty, tracks.contains(where: { $0.id == bots.selectedBot }) {
                  proxy.scrollTo(bots.selectedBot, anchor: .center)
                }
              }
            }
          }
          .overlay {
            TaskWireOverlayHost(controller: wires)
          }
          if !layout.collapsed && convWidth > 0 {
            Divider()
            conversationPane
              .frame(width: convWidth)
              .frame(maxHeight: .infinity)
              .overlay(alignment: .leading) {
                WorkbenchSplit(layout: layout, available: box.size.width)
              }
          }
        }
      }
    }
    .task(id: search) {
      if !query.isEmpty {
        do { try await Task.sleep(for:.milliseconds(150)) } catch { return }
      }
      guard !Task.isCancelled else { return }
      bots.searchTracks(model, query)
    }
  }

  private var conversationPane: some View {
    VStack(spacing: 0) {
      if let current = selection {
        TaskConversation(model: model, bots: bots, bot: current)
      } else {
        Button("收起对话") { layout.collapsed = true }.buttonStyle(QuietButton(pad:6))
        ContentUnavailableView("选择一个 Bot", systemImage: "bubble.left.and.bubble.right")
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .background(Ink.page)
      }
    }
  }

  private var header: some View {
    HStack(spacing: 10) {
      if let icon = LocalIcons.brand {
        Image(nsImage: icon).resizable().frame(width: 22, height: 22)
      }
      Text("Sine").font(.system(size: 16, weight: .bold))
      if !solo.isEmpty {
        Button("显示全部 Bot") { solo = "" }
          .buttonStyle(QuietButton(pad: 6))
      }
      Spacer(minLength: 8)
      HStack(spacing: 6) {
        Image(systemName: "magnifyingglass")
          .font(.system(size: 12))
          .foregroundStyle(Ink.sub)
        TextField("搜索 Bot 或任务", text: $search)
          .focused($searching)
          .onChange(of: bots.searchFocus) { _, _ in searching = true }
          .textFieldStyle(.plain)
          .font(.system(size: 12))
        if !search.isEmpty {
          Button {
            search = ""
          } label: {
            Image(systemName: "xmark.circle.fill")
              .font(.system(size: 12))
              .foregroundStyle(Ink.sub)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("清空搜索")
        }
      }
      .padding(.horizontal, 8)
      .frame(maxWidth: 230)
      .frame(height: 28)
      .background(Ink.chip, in: RoundedRectangle(cornerRadius: 7))

      Button { bots.openProject(model, root: bots.projects.first?.id ?? "") } label: {
        Image(systemName: "square.stack.3d.up")
      }.buttonStyle(QuietButton(pad: 6)).help("项目协作").accessibilityLabel("项目协作")
      Button {
        bots.connect(model,sourceId:bots.target,targetId:"",targetBot:"")
      } label: { Label("协作",systemImage:"point.3.connected.trianglepath.dotted") }
      .buttonStyle(QuietButton(pad:6)).help("任务连线、递交表单与轮次")
      .accessibilityIdentifier("collaboration")
      DensityButtons(layout: layout, zoom: layout.zoom)

      if layout.collapsed {
        Button {
          bots.expandConversation(model)
        } label: {
          Label("展开对话", systemImage: "sidebar.right")
            .font(.system(size: 12, weight: .medium))
        }
        .buttonStyle(QuietButton(pad: 6))
        .help("展开对话")
        .accessibilityLabel("展开对话")
        .accessibilityIdentifier("expand-conversation")
      }

      Button {
        search = ""
        solo = ""
        bots.creating = true
      } label: {
        Label("新建 Bot", systemImage: "plus")
          .font(.system(size: 12, weight: .semibold))
      }
      .buttonStyle(QuietButton(prominent: true, pad: 8))

      Button {
        gearOpen.toggle()
      } label: {
        Image(systemName: "gearshape")
          .font(.system(size: 15, weight: .medium))
          .frame(width: 24, height: 24)
      }
      .buttonStyle(QuietButton(pad: 5))
      .help("菜单")
      .accessibilityLabel("菜单")
      .accessibilityIdentifier("gear")
      .background {
        WorkbenchMenuAnchor(isPresented: $gearOpen, bots: bots)
      }
      .onChange(of: bots.settingsPage) { _, page in
        if page != nil { gearOpen = false }
      }
    }
    .padding(.horizontal, 14)
    .frame(height: 46)
    .background(Ink.page)
  }
}

// An animated popover publishes its AX buttons before they accept mouse input.
// Keep AppKit's transient dismissal, but enable hit testing on the first frame.
private struct WorkbenchMenuAnchor: NSViewRepresentable {
  @Binding var isPresented: Bool
  let bots: BotSlice

  func makeNSView(context: Context) -> Anchor { Anchor() }

  func updateNSView(_ anchor: Anchor, context: Context) {
    guard isPresented else { anchor.dismiss(); return }
    guard anchor.popover == nil, anchor.window != nil, !anchor.bounds.isEmpty else { return }
    let menu = WorkbenchMenu { page in
      isPresented = false
      bots.settingsPage = page
    }
    let popover = NSPopover()
    popover.animates = false
    popover.behavior = .transient
    let controller = NSHostingController(rootView: menu)
    popover.contentViewController = controller
    popover.contentSize = controller.view.fittingSize
    popover.delegate = anchor
    anchor.popover = popover
    anchor.didDismiss = { isPresented = false }
    popover.show(relativeTo: anchor.bounds, of: anchor, preferredEdge: .minY)
    anchor.handleEscape()
  }

  static func dismantleNSView(_ anchor: Anchor, coordinator: ()) { anchor.dismiss() }

  final class Anchor: NSView, NSPopoverDelegate {
    var popover: NSPopover?
    var didDismiss: (() -> Void)?
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    private var escapeMonitor: Any?

    // The gear can keep focus in the main window while the transient menu is up.
    func handleEscape() {
      guard popover?.isShown == true else { return }
      escapeMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
        guard let self, event.keyCode == 53, let popover = self.popover,
          let source = event.window,
          source === self.window || source === popover.contentViewController?.view.window
        else { return event }
        popover.performClose(nil)
        return nil
      }
    }

    func dismiss() {
      if let escapeMonitor { NSEvent.removeMonitor(escapeMonitor) }
      escapeMonitor = nil
      popover?.delegate = nil
      popover?.close()
      popover = nil
      didDismiss = nil
    }

    // Let the gear button toggle the binding once on mouse-up. A transient
    // close on its mouse-down would make that same click reopen the menu.
    func popoverShouldClose(_ popover: NSPopover) -> Bool {
      guard let event = NSApp.currentEvent, event.type == .leftMouseDown, event.window === window
      else { return true }
      return !bounds.contains(convert(event.locationInWindow, from: nil))
    }

    func popoverDidClose(_ notification: Notification) {
      guard notification.object as? NSPopover === popover else { return }
      popover = nil
      let finish = didDismiss
      dismiss()
      finish?()
    }
  }
}

private struct WorkbenchMenu: View {
  let select: (String) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      item("设置", symbol: "gearshape", page: "通用")
        .accessibilityIdentifier("settings")
      item("历史记录", symbol: "clock.arrow.circlepath", page: "历史记录")
      item("帮助与诊断", symbol: "questionmark.circle", page: "帮助与诊断")
    }
    .padding(6)
    .frame(width: 156)
    .fixedSize()
  }

  private func item(_ title: String, symbol: String, page: String) -> some View {
    Button { select(page) } label: {
      Label(title, systemImage: symbol)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .buttonStyle(QuietButton(pad: 8))
  }
}

private struct WorkbenchInbox: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  @ObservedObject var rooms: DirectorySlice

  var body: some View {
    let ticketCount = bots.tickets.count
    let projectCount = bots.projectNeeds.count
    let verificationCount = bots.waiting.count
    let roomCount = rooms.directory.inboxRooms.count
    let amber = Ink.color(0x9A4E00, 0xFFB85C)

    Button {
      bots.clearReader()
      bots.target = ""
      model.showBotReader("botInbox")
    } label: {
      HStack(spacing: 10) {
        Label("Needs You", systemImage: "tray")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ticketCount + projectCount + verificationCount + roomCount > 0 ? amber : Ink.text)

        if !bots.ticketNotice.isEmpty {
          Text(verbatim: bots.ticketNotice)
            .font(.system(size: 12))
            .foregroundStyle(amber)
            .lineLimit(1)
        }

        if projectCount > 0 { countBadge("项目", projectCount, tint: amber) }
        countBadge("待审批", ticketCount, tint: amber)
        countBadge("待核对", verificationCount, tint: amber)
        if roomCount > 0 {
          countBadge("对话待处理", roomCount, tint: Ink.sub)
        }

        Spacer(minLength: 8)
        Image(systemName: "chevron.right")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(Ink.sub)
      }
      .padding(.horizontal, 14)
      .frame(height: 34)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Ink.page)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .help("打开待处理列表")
    .accessibilityLabel("Needs You，待审批 \(ticketCount) 项，待核对 \(verificationCount) 项")
  }

  private func countBadge(_ title: String, _ count: Int, tint: Color) -> some View {
    HStack(spacing: 4) {
      Text(title)
      Text("\(count)").monospacedDigit().fontWeight(.semibold)
    }
    .font(.system(size: 11, weight: .medium))
    .foregroundStyle(count > 0 ? tint : Ink.sub)
    .padding(.horizontal, 7)
    .frame(height: 20)
    .background(
      count > 0 ? tint.opacity(0.14) : Ink.chip,
      in: Capsule()
    )
  }
}

private struct DensityButtons: View {
  let layout: WorkbenchLayout
  @ObservedObject var zoom: ClipDensity
  var body: some View {
      HStack(spacing: 0) {
        Button {
          layout.density = max(ClipDensity.minValue, layout.density - 1)
        } label: {
          Image(systemName: "minus")
            .font(.system(size: 11, weight: .semibold))
            .frame(width: 24, height: 26)
        }
        .buttonStyle(.plain)
        .disabled(zoom.value <= ClipDensity.minValue)
        .help("缩小任务块")
        .accessibilityLabel("缩小任务块")
        .accessibilityIdentifier("zoom-out")

        Divider().frame(height: 14)

        Button {
          layout.density = min(ClipDensity.maxValue, layout.density + 1)
        } label: {
          Image(systemName: "plus")
            .font(.system(size: 11, weight: .semibold))
            .frame(width: 24, height: 26)
        }
        .buttonStyle(.plain)
        .disabled(zoom.value >= ClipDensity.maxValue)
        .help("放大任务块")
        .accessibilityLabel("放大任务块")
        .accessibilityIdentifier("zoom-in")
      }
      .background(Ink.chip, in: RoundedRectangle(cornerRadius: 7))
      .overlay(RoundedRectangle(cornerRadius: 7).stroke(Ink.hairline, lineWidth: 1))
  }
}
