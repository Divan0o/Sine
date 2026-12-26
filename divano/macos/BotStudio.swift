import AppKit
import SwiftUI

enum StudioInk {
  static let desk = Color(red: 0.063, green: 0.079, blue: 0.094)
  static let panel = Color(red: 0.104, green: 0.122, blue: 0.139)
  static let line = Color.white.opacity(0.11)
  static let sub = Color(red: 0.66, green: 0.72, blue: 0.74)
  static let accent = Color(red: 0.43, green: 0.91, blue: 0.74)
  static let alert = Color(red: 1, green: 0.42, blue: 0.45)
  static let amber = Color(red: 1, green: 0.71, blue: 0.33)
  static let label = Font.system(size: 11, weight: .semibold, design: .monospaced)
}

// Observe the actual document window. Idle views do not install a clock.
struct BotStudio: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  @SineState private var visible = false
  @SineState private var solo = ""
  @SineState private var rackOpen = true
  @SineState private var secondBank = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private var tracks: [SineItem] { bots.tracks(solo: solo) }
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
        HStack(spacing: 0) {
          VStack(spacing: 0) {
            if let current = selection {
              arrangement(current)
              Divider()
              HStack(spacing: 10) {
                Button {
                  rackOpen.toggle()
                } label: {
                  Label("单轨机架", systemImage: rackOpen ? "chevron.down" : "chevron.right")
                }.buttonStyle(.plain).fontWeight(.medium)
                Circle().fill(current.trackColor).frame(width: 7, height: 7)
                Text(verbatim: current["name"]).lineLimit(1)
                Spacer()
                if box.size.width * 0.778 < 930 && rackOpen {
                  Picker("机架模块", selection: $secondBank) {
                    Text("OSC · LFO").tag(false)
                    Text("GATE · SEND").tag(true)
                  }.pickerStyle(.segmented).labelsHidden().frame(width: 212)
                } else {
                  Text(verbatim: current["model"]).font(StudioInk.label).foregroundStyle(
                    StudioInk.sub)
                }
                Button("编辑 Bot") {
                  bots.editor = current
                  model.show("bots")
                }
              }.padding(.horizontal, 16).frame(height: 42).background(StudioInk.panel)
              if rackOpen {
                SynthRack(
                  model: model, bots: bots, bot: current,
                  bank: box.size.width * 0.778 < 930 ? secondBank : nil
                ).id(current.id + "-" + String(current.count("generation")))
                  .frame(height: min(314, max(279, box.size.height * 0.365)))
              }
            } else {
              VStack(spacing: 14) {
                Image(systemName: "waveform.path").font(.largeTitle).foregroundStyle(
                  StudioInk.accent)
                Text("添加 Bot，创建第一条轨道").font(.title3.weight(.semibold))
                Button("管理 Bots") { model.show("bots") }
              }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
          }.frame(maxWidth: .infinity, maxHeight: .infinity)
          Divider()
          MasterBus(model: model, bots: bots, rooms: model.directorySlice)
            .frame(width: max(216, min(294, box.size.width * 0.222)))
        }.disabled(!model.online || bots.busy)
      }
    }
    .foregroundStyle(Color.white).font(.system(size: 13)).background(StudioInk.desk)
    .environment(\.colorScheme, .dark).tint(StudioInk.accent)
    .onAppear { visibility() }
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
    HStack(spacing: 14) {
      Button {
        model.switchStudio(false)
      } label: {
        Label("经典对话", systemImage: "chevron.left")
      }.buttonStyle(.plain)
      Divider().frame(height: 18)
      Image(systemName: "waveform.path.ecg").font(.title2).foregroundStyle(StudioInk.accent)
      Text("多轨工作台").font(.system(size: 17, weight: .semibold))
      Text(String(tracks.count) + " 轨").foregroundStyle(StudioInk.sub)
      Spacer()
      if bots.busy { Text("正在同步").foregroundStyle(StudioInk.sub) }
      if !solo.isEmpty { Button("退出独奏") { solo = "" } }
      Button {
        bots.send(model, "refresh")
      } label: {
        Image(systemName: "arrow.clockwise")
      }
      .help("刷新任务").disabled(!model.online || bots.busy)
      Button {
        bots.editor = SineItem()
        model.show("bots")
      } label: {
        Label("新建 Bot", systemImage: "plus")
      }
      .disabled(!model.online || bots.busy)
      Menu {
        Button("管理 Bots 和例程") {
          bots.editor = nil
          model.show("bots")
        }
        ForEach(bots.bots.filter { $0["status"] == "archived" }) { bot in
          Button("恢复为静音轨道 · " + bot["name"]) { bots.setTrack(model, bot, "paused") }
        }
      } label: {
        Image(systemName: "ellipsis")
      }.menuIndicator(.hidden).fixedSize()
        .disabled(!model.online || bots.busy)
    }.padding(.horizontal, 18).frame(height: 56).background(StudioInk.panel)
  }
  private func arrangement(_ current: SineItem) -> some View {
    VStack(spacing: 0) {
      HStack(spacing: 8) {
        Text("TRACK  /  轨道").frame(width: 198, alignment: .leading)
        Text("最近更新").foregroundStyle(StudioInk.accent)
        Image(systemName: "arrow.right")
        Text("更早")
        Spacer()
        Text("SEND").frame(width: 70)
      }.padding(.horizontal, 14).frame(height: 30)
        .font(StudioInk.label).foregroundStyle(StudioInk.sub)
      ScrollView {
        LazyVStack(spacing: 1) {
          ForEach(Array(tracks.enumerated()), id: \.element.id) { index, bot in
            let jobs = bots.jobs.filter { $0["botId"] == bot.id }
            StudioTrack(
              model: model, bots: bots, bot: bot, index: index + 1, jobs: jobs,
              chosen: current.id == bot.id, solo: $solo,
              animate: Self.animate(
                visible: visible && !bots.comparing && model.panel == nil, reduceMotion: reduceMotion, jobs: jobs))
          }
        }
      }
    }.frame(maxHeight: .infinity)
  }
}

private struct MasterBus: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  @ObservedObject var rooms: DirectorySlice
  private var count: Int {
    bots.tickets.count + bots.waiting.count + rooms.directory.inboxRooms.count
  }
  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Image(systemName: "slider.vertical.3")
        Text("MASTER BUS").font(StudioInk.label)
        Spacer()
        Text("总控")
      }.padding(.horizontal, 15).frame(height: 42)
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 10) {
          Button {
            bots.target = ""
            model.showBotReader("botInbox")
          } label: {
            HStack {
              Text("Needs You").font(.headline)
              Text(String(count)).font(StudioInk.label).foregroundStyle(StudioInk.amber)
              Spacer()
              Image(systemName: "chevron.right")
            }
          }.buttonStyle(.plain)
          if count == 0 { Text("暂无待处理事项").foregroundStyle(StudioInk.sub) }
          ForEach(bots.tickets) { ticket in
            entry(
              ticket["jobId"], ticket["name"], ticket["title"], "exclamationmark.circle.fill",
              StudioInk.alert)
          }
          ForEach(bots.waiting) { job in
            entry(
              job.id, job["name"], "待核对 · " + job["prompt"], "questionmark.circle.fill",
              StudioInk.amber)
          }
          ForEach(rooms.directory.inboxRooms) { room in
            Button {
              model.openOriginal(room.id, attention: true)
            } label: {
              Label(room.inboxTitle, systemImage: "bubble.left")
            }.buttonStyle(.plain)
          }
          Divider().padding(.vertical, 6)
          Text("产物输出").font(.headline)
          let output = bots.jobs.filter {
            ($0["trialId"].isEmpty || $0["variant"] == "coordinator")
              && (!$0["artifact"].isEmpty || !$0["reply"].isEmpty)
          }
          if output.isEmpty { Text("完成后的结果将显示在这里").foregroundStyle(StudioInk.sub) }
          ForEach(output) { item in
            entry(
              item.id, item["name"],
              item["artifact"].or("回复") + " · " + item["reply"].or(item["prompt"]),
              "doc.text", StudioInk.accent)
          }
        }.padding(14).frame(maxWidth: .infinity, alignment: .leading)
      }
      Divider()
      LockedDelivery().padding(.vertical, 14)
    }.background(StudioInk.panel)
  }
  private func entry(_ id: String, _ name: String, _ title: String, _ icon: String, _ tint: Color)
    -> some View
  {
    Button {
      bots.openClip(model, id)
    } label: {
      HStack(alignment: .top, spacing: 9) {
        Image(systemName: icon).foregroundStyle(tint)
        VStack(alignment: .leading, spacing: 5) {
          Text(verbatim: name).fontWeight(.semibold).lineLimit(1)
          Text(verbatim: title).font(.system(size: 12)).foregroundStyle(StudioInk.sub).lineLimit(2)
        }
      }.frame(maxWidth: .infinity, alignment: .leading).padding(10)
        .background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
    }.buttonStyle(.plain)
  }
}
