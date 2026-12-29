import SwiftUI

private struct ScopeTrace: Shape {
  let waveform: String
  let phase: Double
  func path(in rect: CGRect) -> Path {
    var path = Path()
    let steps = max(40, Int(rect.width))
    for i in 0...steps {
      let u = Double(i) / Double(steps)
      let y = ScopeSignal.sample(waveform, at: 2 * u + phase)
      let p = CGPoint(x: rect.width * u, y: rect.height * (0.5 - y * 0.4))
      if i == 0 { path.move(to: p) } else { path.addLine(to: p) }
    }
    return path
  }
}

struct ScopeView: View {
  let waveform: String
  let tint: Color
  let animate: Bool
  #if SINE_CHECKS
    static var frames = 0
  #endif
  var body: some View {
    Group {
      if animate {
        TimelineView(.animation(minimumInterval: 1.0 / 18.0)) { time in
          let phase =
            time.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 2) / 2
          Canvas { context, bounds in
            #if SINE_CHECKS
              ScopeView.frames += 1
            #endif
            let trace = ScopeTrace(waveform: waveform, phase: phase)
            context.opacity = 0.78 + 0.22 * sin(phase * 2 * .pi)
            context.stroke(
              trace.path(in: CGRect(origin: .zero, size: bounds)), with: .color(tint),
              lineWidth: 1.7)
          }
        }
      } else {
        ScopeTrace(waveform: waveform, phase: 0).stroke(tint, lineWidth: 1.4)
      }
    }.accessibilityHidden(true)
  }
}

struct StudioTrack: View, Equatable {
  private let trackVersion: UInt64
  private let soloID: String
  private let query: String
  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.bots === rhs.bots && lhs.model === rhs.model && lhs.trackVersion == rhs.trackVersion
      && lhs.bot.id == rhs.bot.id && lhs.chosen == rhs.chosen && lhs.selectedTask == rhs.selectedTask
      && lhs.animate == rhs.animate && lhs.soloID == rhs.soloID && lhs.query == rhs.query
      && lhs.canReorderBots == rhs.canReorderBots && lhs.canReorderTasks == rhs.canReorderTasks
      && lhs.isFiltering == rhs.isFiltering && lhs.botOrderIds == rhs.botOrderIds
      && lhs.trackHeight == rhs.trackHeight && lhs.reorder === rhs.reorder
      && lhs.wires === rhs.wires

  }
  let model: SineSession
  let bots: BotSlice
  let bot: SineItem
  let jobs: [SineItem]
  let chosen: Bool
  let selectedTask: String
  @Binding var solo: String
  let animate: Bool
  let canReorderBots: Bool
  let canReorderTasks: Bool
  let isFiltering: Bool
  let botOrderIds: [String]
  @Binding var draggingBot: String?
  let trackHeight: CGFloat
  let reorder: TrackReorderController?
  let wires: TaskWireController?

  @SineState private var rowVisible = false

  init(
    model: SineSession,
    bots: BotSlice,
    bot: SineItem,
    jobs: [SineItem],
    chosen: Bool,
    solo: Binding<String>,
    animate: Bool,
    query: String,
    canReorderBots: Bool = false,
    canReorderTasks: Bool = false,
    isFiltering: Bool = false,
    botOrderIds: [String] = [],
    draggingBot: Binding<String?> = .constant(nil),
    trackHeight: CGFloat = WorkbenchLayout.defaultTrackHeight,
    reorder: TrackReorderController? = nil,
    wires: TaskWireController? = nil
  ) {
    self.model = model
    self.bots = bots
    self.bot = bot
    self.jobs = jobs
    self.chosen = chosen
    self.selectedTask = chosen ? bots.target : ""
    _solo = solo
    self.animate = animate
    self.trackVersion = bots.trackVersion
    self.soloID = solo.wrappedValue
    self.query = query
    self.canReorderBots = canReorderBots
    self.canReorderTasks = canReorderTasks
    self.isFiltering = isFiltering
    self.botOrderIds = botOrderIds
    _draggingBot = draggingBot
    self.trackHeight = WorkbenchLayout.clampTrackHeight(trackHeight)
    self.reorder = reorder
    self.wires = wires
  }

  private var tint: Color { bot.trackColor }
  private var laneAnimate: Bool { animate && rowVisible }

  var body: some View {
    let groups = BotStudio.clipGroups(jobs)
    let lane = bots.browser.lanes[bot.id]
    let canLoadMore = lane.map {
      $0.loaded && !$0.stale && !$0.loading && !$0.afterId.isEmpty && !$0.pageFailed
    } ?? false

    HStack(spacing: 0) {
      TrackHead(
        model: model,
        bots: bots,
        bot: bot,
        solo: $solo,
        laneAnimate: laneAnimate,
        canReorderBots: canReorderBots,
        botOrderIds: botOrderIds,
        trackHeight: trackHeight,
        reorder: reorder
      )
      .equatable()
      .accessibilityElement(children: .contain)
      .accessibilityLabel(bot["name"])
      .accessibilityIdentifier("bot-\(bot.id)")
      .accessibilityValue(chosen ? "已选中" : "")
      .accessibilityAddTraits(chosen ? .isSelected : [])
      Rectangle()
        .fill(chosen ? tint.opacity(0.45) : Ink.hairline)
        .frame(width: 1, height: trackHeight)
      TaskLane(model:model, bots:bots, bot:bot, groups:groups, selected:selectedTask,
        clipWidth:bots.layout.clipWidth, canReorder:canReorderTasks && lane?.canMove == true && BotChoice.providers.contains(bot["provider"]), filtering:isFiltering,
        more:canLoadMore, tint:tint, trackHeight:trackHeight, wires:wires)
        .frame(maxWidth:.infinity).frame(height:trackHeight)
      if let lane, !isFiltering, lane.pageFailed || lane.loadFailed, !lane.loading {
        let retryMore = lane.pageFailed && lane.loaded && !lane.stale && !lane.afterId.isEmpty
        Button {
          bots.loadTrack(model, bot.id, more: retryMore)
        } label: {
          Label("重试", systemImage: "arrow.clockwise")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(Ink.text)
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(Ink.page, in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(Ink.border, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .help(retryMore ? "加载后续任务失败，点击重试" : "加载任务轨道失败，点击重试")
        .accessibilityIdentifier("retry-track-\(bot.id)")
        .padding(.trailing, 8)
      } else if let lane, !isFiltering, lane.offPage > 0 && !lane.afterId.isEmpty {
        Button("另有 \(lane.offPage) 项") { bots.loadTrack(model, bot.id, more:true) }
          .buttonStyle(.plain).font(.caption.weight(.medium)).foregroundStyle(Ink.text)
          .help("最近任务中有尚未展示的项目，按顺序加载下一页")
          .disabled(!canLoadMore).padding(.trailing, 8)
      }
    }
    .frame(height: trackHeight)
    .background(chosen ? tint.opacity(0.06) : Ink.page, in: RoundedRectangle(cornerRadius: 8))
    .background {
      TrackRowProbe(botId: bot.id, controller: reorder)
    }
    .clipShape(RoundedRectangle(cornerRadius: 8))
    .overlay(
      RoundedRectangle(cornerRadius: 8)
        .stroke(chosen ? tint : Ink.border, lineWidth: chosen ? 1.75 : 1)
    )
    .overlay(alignment: .bottom) {
      TrackResizeHandle(botId: bot.id, layout: bots.layout, tint: tint, reorder: reorder)
        .frame(height: 6)
        .frame(maxWidth: .infinity)
    }
    .onAppear { rowVisible = true }
    .onChange(of: rowVisible && !isFiltering && lane?.loaded != true &&
      lane?.loading != true && lane?.loadFailed != true && bot.raw["orderRevision"] != nil,
      initial:true) { _, shouldLoad in
        if shouldLoad { bots.loadTrack(model, bot.id) }
      }
    .onDisappear {
      rowVisible = false
    }
  }
}

// Selection changes only the row outline and AX state. Keep the menus, drag
// handle and waveform alive when switching tracks or picking another task.
private struct TrackHead: View, Equatable {
  private let trackVersion: UInt64
  private let soloID: String
  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.bots === rhs.bots && lhs.model === rhs.model && lhs.trackVersion == rhs.trackVersion
      && lhs.bot.id == rhs.bot.id
      && lhs.laneAnimate == rhs.laneAnimate && lhs.soloID == rhs.soloID
      && lhs.canReorderBots == rhs.canReorderBots && lhs.botOrderIds == rhs.botOrderIds
      && lhs.trackHeight == rhs.trackHeight && lhs.reorder === rhs.reorder
  }
  let model: SineSession
  let bots: BotSlice
  let bot: SineItem
  @Binding var solo: String
  let laneAnimate: Bool
  let canReorderBots: Bool
  let botOrderIds: [String]
  let trackHeight: CGFloat
  let reorder: TrackReorderController?

  @SineState private var editing = false
  @SineState private var confirmingRemoval = false

  init(
    model: SineSession,
    bots: BotSlice,
    bot: SineItem,
    solo: Binding<String>,
    laneAnimate: Bool,
    canReorderBots: Bool,
    botOrderIds: [String],
    trackHeight: CGFloat,
    reorder: TrackReorderController?
  ) {
    self.model = model
    self.bots = bots
    self.bot = bot
    _solo = solo
    self.laneAnimate = laneAnimate
    self.trackVersion = bots.trackVersion
    self.soloID = solo.wrappedValue
    self.canReorderBots = canReorderBots
    self.botOrderIds = botOrderIds
    self.trackHeight = trackHeight
    self.reorder = reorder
  }

  private var paused: Bool { bot["status"] == "paused" }
  private var tint: Color { bot.trackColor }

  private var providerLabel: String {
    switch bot["provider"] {
    case "gemini": return "来源已停用 · 仅查看"
    case "codex": return "Codex"
    case "antigravity": return "Antigravity"
    default: return "来源已停用 · 仅查看"
    }
  }

  private func configure() {
    guard let current = bots.currentTrack(bot) else { return }
    bots.editor = current
    model.show("bots")
  }

  private func pressTitle(_ count: Int) {
    if count == 2 && BotChoice.providers.contains(bot["provider"]) { configure() }
    else { bots.selectTrack(model, bot.id) }
  }

  @SineState private var rename = false
  @SineState private var draftName = ""

  private func move(_ delta: Int) {
    guard bots.currentTrack(bot) != nil, reorder?.accepts(botOrderIds) == true,
          let next = BotDrop.movedStep(botOrderIds, id: bot.id, delta: delta) else {
      bots.staleMenu()
      return
    }
    bots.reorderTracks(model, next, expected: botOrderIds)
  }

  @ViewBuilder private var trackMenu: some View {
    Button { if bots.currentTrack(bot) != nil { bots.beginCreateCard(model, botId:bot.id) } } label: {
      Label(CardDraftChoice.creationTitle(bot), systemImage:"plus.square")
    }
    .disabled(!CardDraftChoice.isEligibleBot(bot))
    .accessibilityIdentifier("card.create")
    .help(CardDraftChoice.creationHint(bot))
    if CardDraftChoice.isDisabledProvider(bot) {
      Button("历史与清理…") { bots.settingsPage = "历史记录" }.accessibilityIdentifier("track.history")
    } else {
      Button("重命名…") {
        guard let live = bots.currentTrack(bot) else { return }
        draftName = live["name"]
        rename = true
      }
      .accessibilityIdentifier("track.rename")
      Button("Bot 设置…", action: configure).accessibilityIdentifier("track.configure")
    }
    Divider()
    Button(solo == bot.id ? "显示全部 Bot" : "仅看此 Bot") {
      if bots.currentTrack(bot) != nil { solo = solo == bot.id ? "" : bot.id }
    }
    .accessibilityIdentifier("track.solo")
    ForEach(TrackStep.allCases,id: \.rawValue) { step in
      let hint = step.reason(bot.id,botOrderIds,allowed:canReorderBots)
      Button { move(step.rawValue) } label: { Label(step.title,systemImage:step.symbol) }
        .accessibilityIdentifier(step.id).disabled(hint != nil).help(hint ?? step.title)
    }
    if !CardDraftChoice.isDisabledProvider(bot) {
      Button(paused ? "恢复" : "暂停") {
        if let live = bots.currentTrack(bot) { bots.setTrack(model, live, paused ? "active" : "paused") }
      }.accessibilityIdentifier("track.status")
    }
    if !bot.isRemoved {
      Divider()
      Button("从工作台删除，保留历史和文件…", role: .destructive) {
        if bots.currentTrack(bot) != nil { confirmingRemoval = true }
      }.accessibilityIdentifier("track.remove")
    }
  }

  var body: some View {
    return HStack(spacing: 5) {
      TrackReorderHandle(
        botId: bot.id,
        botName: bot["name"],
        orderIds: botOrderIds,
        canReorder: canReorderBots,
        tint: tint,
        controller: reorder,
        onClick: { bots.selectTrack(model, bot.id) },
        onDoubleClick: {
          if BotChoice.providers.contains(bot["provider"]) {
            configure()
          } else {
            bots.selectTrack(model, bot.id)
          }
        }
      )
      .frame(width: 16)
      .frame(maxHeight: .infinity)
      .padding(.vertical, 8)

      Button {
        editing.toggle()
      } label: {
        ScopeView(waveform: bot.synth["waveform"], tint: tint, animate: laneAnimate)
          .frame(width: 34, height: 18)
          .padding(3)
          .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 6))
      }
      .buttonStyle(.plain)
      .disabled(!BotChoice.providers.contains(bot["provider"]))
      .help("波形与标识颜色")
      .popover(isPresented: $editing) {
        BotAppearance(model: model, bots: bots, bot: bot)
      }

      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 5) {
          Circle().fill(tint).frame(width: 6, height: 6)
          Text(verbatim: bot["name"] + (bot["role"] == "worker" ? " · Worker" : ""))
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(Ink.text)
            .lineLimit(1)
        }
        HStack(spacing: 4) {
          Text(verbatim: providerLabel)
            .lineLimit(1)
          if paused {
            Text("· 已暂停").lineLimit(1)
          }
        }
        .font(.system(size: 10, weight: .medium))
        .foregroundStyle(Ink.sub)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
      .overlay {
        WorkbenchClick(key: bot.id, select: pressTitle)
          .accessibilityHidden(true)
      }
      .contextMenu { trackMenu }
      .popover(isPresented: $rename) {
        TrackRename(model: model, bots: bots, bot: bot, name: $draftName, rename: $rename)
      }

      Button {
        bots.beginCreateCard(model, botId: bot.id)
      } label: {
        Image(systemName: "plus")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(BotChoice.providers.contains(bot["provider"]) ? Ink.text : Ink.sub)
          .frame(width: 20, height: 22)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(!CardDraftChoice.isEligibleBot(bot))
      .help(CardDraftChoice.creationHint(bot))
      .accessibilityLabel(bot["role"] == "worker" ? "新建收件卡" : "新建任务卡")
      .accessibilityIdentifier("create-card-\(bot.id)")

      Menu {
        trackMenu
      } label: {
        Image(systemName: "ellipsis")
          .font(.system(size: 12, weight: .medium))
          .frame(width: 22, height: 22)
      }
      .menuStyle(.borderlessButton)
      .frame(width: 22)
    }
    .padding(.leading, 4)
    .padding(.trailing, 6)
    .frame(width: 204, height: trackHeight)
    .contentShape(Rectangle())
    .onTapGesture {
      if let event = NSApp.currentEvent, [.leftMouseDown, .leftMouseUp].contains(event.type) {
        pressTitle(event.clickCount)
      } else {
        pressTitle(1)
      }
    }
    .sheet(isPresented: $confirmingRemoval) {
      BotRemovalSheet(model: model, bots: bots, bot: bot)
    }
  }
}

// Use the same press/release bounds for non-destructive navigation even
// when the first mouse event arrives before SwiftUI activates the window.
struct WorkbenchClick: NSViewRepresentable {
  let key: String
  var menu: WorkbenchMenuController? = nil
  var inlineZoom = false
  var opensUp = false
  var session: SineSession? = nil
  let select: (Int) -> Void

  func makeNSView(context:Context) -> HitArea { HitArea() }
  func updateNSView(_ view:HitArea,context:Context) {
    view.key = key
    view.controller = menu
    view.session = session
    view.select = select
    if let menu { menu.register(view, inlineZoom: inlineZoom, opensUp: opensUp) }
    #if SINE_CHECKS
      if key == WorkbenchMenuController.items.first?.id { HitArea.firstOption = view }
    #endif
  }
  final class HitArea: NSView {
    #if SINE_CHECKS
      static weak var firstOption: HitArea?
    #endif
    weak var controller: WorkbenchMenuController?
    weak var session: SineSession?
    var key = ""
    var select: ((Int) -> Void)?
    private var pressed: String?
    override func acceptsFirstMouse(for event:NSEvent?) -> Bool { true }
    override func rightMouseDown(with event:NSEvent) {
      if controller != nil { mouseDown(with:event) } else { super.rightMouseDown(with:event) }
    }
    override func rightMouseDragged(with event:NSEvent) {
      if controller != nil { mouseDragged(with:event) } else { super.rightMouseDragged(with:event) }
    }
    override func rightMouseUp(with event:NSEvent) {
      if controller != nil { mouseUp(with:event) } else { super.rightMouseUp(with:event) }
    }
    override func mouseDown(with event:NSEvent) {
      if let menu = controller {
        menu.press(key,in:window,session:session,at:event.locationInWindow,button:event.buttonNumber)
        return
      }
      pressed = event.buttonNumber == 0 ? key : nil
    }
    override func mouseDragged(with event:NSEvent) {
      if let menu = controller { menu.move(event.locationInWindow,button:event.buttonNumber); return }
      if !bounds.contains(convert(event.locationInWindow,from:nil)) { pressed = nil }
    }
    override func mouseUp(with event:NSEvent) {
      if let menu = controller { menu.release(at:event.locationInWindow,button:event.buttonNumber); return }
      defer { pressed = nil }
      guard pressed == key, bounds.contains(convert(event.locationInWindow,from:nil)) else { return }
      select?(event.clickCount)
    }
  }
}
