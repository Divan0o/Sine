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
    ("#58D6AB", Ink.color(0x00795D,0x58D6AB)), ("#7CB4FF", Ink.color(0x145FC4,0x7CB4FF)),
    ("#C7A1FA", Ink.color(0x793DBB,0xC7A1FA)), ("#FEB863", Ink.color(0xA65700,0xFEB863)),
    ("#FA829E", Ink.color(0xBF3059,0xFA829E)), ("#75DBE6", Ink.color(0x006D83,0x75DBE6)),
  ]
  static let label = Font.system(size: 11, weight: .semibold, design: .monospaced)
}

// Observe the actual document window. Idle views do not install a clock.
struct BotStudio: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @SineState private var visible = false
  @SineState private var solo = ""
  @SineState private var search = ""
  @SineState private var dragging: String?
  @SineState private var initialized = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private var tracks: [SineItem] {
    bots.tracks(solo: solo).filter { bot in
      search.trimmed.isEmpty || bot["name"].localizedCaseInsensitiveContains(search.trimmed) ||
        bots.jobs.contains { $0["botId"] == bot.id && ($0["shortId"] + " " + $0["prompt"]).localizedCaseInsensitiveContains(search.trimmed) }
    }
  }
  private var selection: SineItem? {
    tracks.first(where: { $0.id == bots.selectedBot }) ?? tracks.first
  }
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
    GeometryReader { box in
      VStack(spacing: 0) {
        header
        if !model.online || !bots.issue.isEmpty {
          HStack {
            Text(verbatim: model.online ? bots.issue : "连接中断，正在恢复。不会重发任务或代为审批。")
            Spacer()
            Button("重新连接") { model.app.refresh() }
          }.padding(10).foregroundStyle(StudioInk.amber)
        }
        Divider()
        WorkbenchInbox(model:model, bots:bots, rooms:model.directorySlice)
        Divider()
        HStack(spacing:0) {
          ScrollView {
            LazyVStack(spacing:8) {
              ForEach(tracks) { bot in
                let jobs = bots.jobs.filter { $0["botId"] == bot.id }
                StudioTrack(model:model,bots:bots,bot:bot,jobs:jobs,chosen:bot.id == selection?.id,solo:$solo,
                  animate:Self.animate(visible:visible,reduceMotion:reduceMotion,jobs:jobs))
                  .onDrag {
                    dragging = bot.id
                    let item = NSItemProvider()
                    item.registerDataRepresentation(forTypeIdentifier: BotDrop.type, visibility: .ownProcess) { done in
                      done(Data(bot.id.utf8),nil)
                      return nil
                    }
                    return item
                  }.onDrop(of:[BotDrop.type],delegate:BotDrop(target:bot.id,ids:bots.tracks(solo:"").map(\.id),dragging:$dragging) { ids in
                    bots.send(model,"workbench.reorder",["ids":ids])
                  })
              }
              if tracks.isEmpty { Text(search.isEmpty ? "暂无 Bot" : "未找到匹配的 Bot 或任务").foregroundStyle(Ink.sub).padding() }
            }.padding(12)
          }.frame(width:max(302,min(514,box.size.width * 0.405)))
          Divider()
          if let current = selection {
            TaskConversation(model:model,bots:bots,bot:current).id(current.id)
          } else {
            ContentUnavailableView("选择一个 Bot",systemImage:"bubble.left.and.bubble.right")
          }
        }
      }
    }
    .foregroundStyle(Ink.text).font(.system(size: 13)).background(StudioInk.desk)
    .tint(StudioInk.accent)
    .onAppear { visibility() }
    .onChange(of: model.online && bots.loaded && !bots.busy && !model.isAwaitingReconnectState, initial:true) { _, ready in
      guard ready, !initialized else { return }
      initialized = true
      if !bots.bots.contains(where: { $0["status"] == "active" }) {
        bots.send(model,"workbench.create",["initial":true])
      }
    }
    .onChange(of:bots.selectedBot) { _, id in
      if id != solo { solo = "" }
      if !tracks.contains(where: { $0.id == id }) { search = "" }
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
  private var header: some View {
    HStack(spacing:12) {
      if let icon = LocalIcons.brand { Image(nsImage:icon).resizable().frame(width:26,height:26) }
      Text("Sine").font(.system(size:18,weight:.bold))
      if !solo.isEmpty { Button("显示全部 Bot") { solo = "" } }
      Spacer()
      if bots.busy { ProgressView().controlSize(.small) }
      HStack {
        Image(systemName:"magnifyingglass").foregroundStyle(Ink.sub)
        TextField("搜索 Bot 或任务",text:$search).textFieldStyle(.plain)
        if !search.isEmpty { Button { search = "" } label: { Image(systemName:"xmark.circle.fill") }.buttonStyle(.plain) }
      }.padding(8).frame(maxWidth:255).background(Ink.chip,in:RoundedRectangle(cornerRadius:8))
      Button {
        search = ""
        solo = ""
        bots.send(model,"workbench.create",["initial":false])
      } label: { Label("新建 Bot",systemImage:"plus") }
        .buttonStyle(QuietButton(prominent:true)).disabled(!model.online || bots.busy)
      SineGlyph("gearshape","设置") { bots.editor = nil; model.show("settings") }
    }.padding(.horizontal,18).frame(height:58).background(Ink.page)
  }
}

private struct WorkbenchInbox: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  @ObservedObject var rooms: DirectorySlice
  var body: some View {
    let count = bots.tickets.count + bots.waiting.count + rooms.directory.inboxRooms.count
    VStack(spacing:0) {
      HStack(spacing:10) {
        Label("Needs You",systemImage:"tray").font(.headline)
        Text(bots.ticketNotice.or(count == 0 ? "暂无待办" : "待你确认 · \(count)")).foregroundStyle(Ink.sub)
        Spacer()
        Button("任务记录") { bots.clearReader(); model.show("botJobs") }
        Button("查看详情") { model.showBotReader("botInbox") }
      }.buttonStyle(.plain).frame(height:38).padding(.horizontal,18)
      if !bots.tickets.isEmpty || !bots.waiting.isEmpty {
        ScrollView(.horizontal) {
          HStack(spacing:10) {
            ForEach(bots.tickets) { ticket in
              BotApprovalCard(model:model,bots:bots,ticket:ticket,compact:true)
                .frame(width:398).id(ticket["ref"])
            }
            ForEach(bots.waiting) { job in
              ScrollView { VerificationCard(model:model,bots:bots,job:job) }.frame(width:385).id(job.verificationKey)
            }
          }.padding(.horizontal,14)
        }.frame(height:174).padding(.bottom,10)
      }
    }.background(Ink.page)
  }
}
