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

private struct ApprovalHatch: Shape {
  func path(in rect: CGRect) -> Path {
    var path = Path()
    for x in stride(from: -rect.height, to: rect.width, by: 9) {
      path.move(to: CGPoint(x: x, y: rect.maxY))
      path.addLine(to: CGPoint(x: x + rect.height, y: 0))
    }
    return path
  }
}

struct StudioTrack: View {
  let model: SineSession
  let bots: BotSlice
  let bot: SineItem
  let jobs: [SineItem]
  let chosen: Bool
  @Binding var solo: String
  let animate: Bool
  @SineState private var editing = false
  private var paused: Bool { bot["status"] == "paused" }
  private var tint: Color { bot.trackColor }
  private func configure() {
    bots.editor = bot
    model.show("bots")
  }
  var body: some View {
    VStack(alignment:.leading,spacing:8) {
      HStack(spacing:9) {
        Button { editing.toggle() } label: {
          ScopeView(waveform:bot.synth["waveform"],tint:tint,animate:animate).frame(width:34,height:18).padding(5)
            .background(tint.opacity(0.12),in:RoundedRectangle(cornerRadius:6))
        }.buttonStyle(.plain).help("波形与标识颜色").popover(isPresented:$editing) {
          BotAppearance(model:model,bots:bots,bot:bot)
        }
        Circle().fill(tint).frame(width:7,height:7)
        Text(verbatim:bot["name"]).font(.system(size:14,weight:.semibold)).lineLimit(1)
        if paused { Text("已暂停").font(.caption).foregroundStyle(Ink.sub) }
        Spacer(minLength:0)
        Menu {
          Button("Bot 设置…") { configure() }
          Button(solo == bot.id ? "显示全部 Bot" : "仅看此 Bot") { solo = solo == bot.id ? "" : bot.id }
          Button(paused ? "恢复" : "暂停") { bots.setTrack(model,bot,paused ? "active":"paused") }
        } label: { Image(systemName:"ellipsis") }.menuStyle(.borderlessButton).frame(width:32)
      }.contentShape(Rectangle())
        .onTapGesture(count:2) { configure() }
        .onTapGesture { bots.choose(bot.id) }
      if !jobs.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          LazyHStack(spacing: 6) {
            ForEach(BotStudio.clipGroups(jobs)) { clip in
              let job = clip.job
              if clip.children.isEmpty {
                StudioClip(job: job, bot: bot, pending: bots.needsAttention(job.id), animate: animate) {
                  bots.openClip(model, job.id)
                }
              } else {
                TrialClips(model: model, bots: bots, bot: bot, root: job, children: clip.children)
              }
            }
          }
        }.frame(height:64)
      }
    }.padding(11).background(Ink.page,in:RoundedRectangle(cornerRadius:10))
      .overlay(RoundedRectangle(cornerRadius:10).stroke(chosen ? tint : Ink.border,lineWidth:chosen ? 1.5 : 1))
      .disabled(!model.online || bots.busy)
  }
}

private struct StudioClip: View {
  let job: SineItem
  let bot: SineItem
  let pending: Bool
  let animate: Bool
  let action: () -> Void
  private var approval: Bool { pending && job["status"] == "needs_approval" }
  private var running: Bool { job["status"] == "running" }
  private var tint: Color { bot.trackColor }
  private var status: String {
    if approval { return "待审批" }
    return [
      "running": "执行中", "completed": "已完成", "cancelled": "已取消", "failed": "失败",
      "blocked": "受阻", "expired": "已过期", "needs_verification": "待核对", "queued": "排队中",
    ][job["status"]] ?? "等待同步"
  }
  var body: some View {
    Button(action: action) {
      VStack(alignment: .leading, spacing: 7) {
        HStack(spacing: 5) {
          Circle().fill(tint).frame(width: 7, height: 7)
          Text(status).font(.system(size: 11, weight: .semibold))
          Spacer()
          Text(verbatim:job["shortId"]).font(StudioInk.label)
        }.foregroundStyle(tint)
        let links = job.items("connections").map { ($0.count("input") == 1 ? "← " : "→ ") + $0["shortId"] }
        Text(verbatim:links.isEmpty ? job["message"].or(job["prompt"]) : links.joined(separator:" ")).lineLimit(1)
      }.padding(.horizontal, 10).frame(width: 161, height: 56)
        .background {
          tint.opacity(0.115)
          if approval { ApprovalHatch().stroke(tint.opacity(0.13), lineWidth: 3) }
        }.clipShape(RoundedRectangle(cornerRadius: 6))
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(tint.opacity(approval ? 0.7 : 0.35)))
    }.buttonStyle(.plain).help("打开完整任务和审批记录")
  }
}
