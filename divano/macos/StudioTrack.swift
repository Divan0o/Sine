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

  @SineState private var editing = false
  @SineState private var rowVisible = false
  @SineState private var endTargeted = false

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
    draggingBot: Binding<String?> = .constant(nil)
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
  }

  private var paused: Bool { bot["status"] == "paused" }
  private var tint: Color { bot.trackColor }
  private var laneAnimate: Bool { animate && rowVisible }

  private var providerLabel: String {
    switch bot["provider"] {
    case "gemini": return "来源已停用 · 仅查看"
    case "codex": return "Codex"
    case "antigravity": return "Antigravity"
    default: return "来源已停用 · 仅查看"
    }
  }

  private func configure() {
    bots.editor = bot
    model.show("bots")
  }

  var body: some View {
    let groups = BotStudio.clipGroups(jobs)
    let lane = bots.browser.lanes[bot.id]
    let canLoadMore = lane.map {
      $0.loaded && !$0.stale && !$0.loading && !$0.afterId.isEmpty && !$0.pageFailed
    } ?? false

    HStack(spacing: 0) {
      botHeadDragDrop(botHead)
      Rectangle()
        .fill(chosen ? tint.opacity(0.45) : Ink.hairline)
        .frame(width: 1, height: 60)
      TaskLane(model:model, bots:bots, bot:bot, groups:groups, selected:selectedTask,
        clipWidth:bots.layout.clipWidth, canReorder:canReorderTasks && lane?.canMove == true && BotChoice.providers.contains(bot["provider"]), filtering:isFiltering,
        more:canLoadMore,tint:tint)
        .frame(maxWidth:.infinity).frame(height:60)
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
    .frame(height: 60)
    .background(chosen ? tint.opacity(0.06) : Ink.page, in: RoundedRectangle(cornerRadius: 8))
    .clipShape(RoundedRectangle(cornerRadius: 8))
    .overlay(
      RoundedRectangle(cornerRadius: 8)
        .stroke(chosen ? tint : Ink.border, lineWidth: chosen ? 1.75 : 1)
    )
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

  private var botHead: some View {
    HStack(spacing: 8) {
      Button {
        editing.toggle()
      } label: {
        ScopeView(waveform: bot.synth["waveform"], tint: tint, animate: laneAnimate)
          .frame(width: 34, height: 18)
          .padding(4)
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
          Text(verbatim: bot["name"])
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
      .frame(maxWidth: .infinity, alignment: .leading)

      Menu {
        Button(solo == bot.id ? "显示全部 Bot" : "仅看此 Bot") {
          solo = solo == bot.id ? "" : bot.id
        }
        if BotChoice.providers.contains(bot["provider"]) {
        Button(paused ? "恢复" : "暂停") {
          bots.setTrack(model, bot, paused ? "active" : "paused")
        }
        Button("Bot 设置…") { configure() }
        }
      } label: {
        Image(systemName: "ellipsis")
          .font(.system(size: 12, weight: .medium))
          .frame(width: 22, height: 22)
      }
      .menuStyle(.borderlessButton)
      .frame(width: 22)
    }
    .padding(.horizontal, 8)
    .frame(width: 172, height: 60)
    .contentShape(Rectangle())
    .onTapGesture {
      if let event = NSApp.currentEvent, [.leftMouseDown, .leftMouseUp].contains(event.type),
        event.clickCount == 2, BotChoice.providers.contains(bot["provider"]) {
        configure()
        return
      }
      bots.choose(bot.id)
      if !bots.target.isEmpty && bots.history.isEmpty { bots.openClip(model, bots.target) }
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel(bot["name"])
    .accessibilityIdentifier("bot-\(bot.id)")
    .accessibilityValue(chosen ? "已选中" : "")
    .accessibilityAddTraits(chosen ? .isSelected : [])
  }

  @ViewBuilder
  private func botHeadDragDrop<V: View>(_ view: V) -> some View {
    if canReorderBots {
      view
        .onDrag {
          draggingBot = bot.id
          let item = NSItemProvider()
          item.registerDataRepresentation(forTypeIdentifier: BotDrop.type, visibility: .ownProcess) {
            done in
            done(Data(bot.id.utf8), nil)
            return nil
          }
          return item
        }
        .onDrop(
          of: [BotDrop.type],
          delegate: BotDrop(target: bot.id, ids: botOrderIds, dragging: $draggingBot) { ids in
            bots.send(model, "workbench.reorder", ["ids": ids])
          }
        )
    } else {
      view
    }
  }
}
