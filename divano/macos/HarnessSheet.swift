import SwiftUI

@MainActor
struct HarnessSheet: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let botId: String
  @Environment(\.dismiss) private var dismiss
  @SineState private var selectedVariant = ""
  private var bot: SineItem? { bots.bots.first { $0.id == botId } }
  private var botName: String {
    let n = bot?["name"].trimmed ?? ""
    return n.isEmpty ? "当前助手" : n
  }
  private var mergedTrials: [SineItem] {
    var seen = Set<String>()
    // Only the cursor projection owns active state. Never revive a stale cancel button.
    let finished = bots.trialHistory.filter { !["queued", "running"].contains($0["status"]) }
    return (bots.trials + finished).filter {
      $0["botId"] == botId && seen.insert($0.id).inserted
    }.sorted { trialStamp($0) > trialStamp($1) }
  }
  private var selectedTrial: SineItem? {
    guard let t = bots.trial, t["botId"] == botId else { return nil }
    return t
  }
  var body: some View {
    VStack(spacing: 0) {
      headerBar
      if !bots.issue.trimmed.isEmpty {
        HStack(spacing: 6) {
          Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(StudioInk.alert)
          Text(verbatim: bots.issue).font(.caption).foregroundStyle(StudioInk.alert).lineLimit(2)
          Spacer()
        }.padding(.horizontal, 16).padding(.vertical, 6).background(StudioInk.panel)
      }
      Divider()
      HStack(spacing: 0) {
        reportColumn.frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }.frame(width: 836, height: 604).background(StudioInk.desk).tint(StudioInk.accent)
  }

  private var headerBar: some View {
    HStack(spacing: 10) {
      Text("回答对照记录").font(StudioInk.label).foregroundStyle(StudioInk.accent)
      Text(verbatim: botName).font(.headline).lineLimit(1)
      Spacer()
      if !model.online { Text("离线").font(.caption).foregroundStyle(StudioInk.alert) }
      Button("关闭") { dismiss() }.keyboardShortcut(.cancelAction)
    }.padding(.horizontal, 16).padding(.vertical, 10).background(StudioInk.panel)
  }

  private var reportColumn: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text("近期报告").font(StudioInk.label).foregroundStyle(StudioInk.sub)
        Spacer()
        Button("刷新") { bots.send(model, "harness.listTrials", ["botId": botId]) }.disabled(
          !model.online || bots.busy
        ).controlSize(.small)
      }.padding(.horizontal, 14).padding(.vertical, 8)
      ScrollView {
        LazyVStack(spacing: 5) {
          if mergedTrials.isEmpty {
            Text("尚无对照记录").font(.caption).foregroundStyle(StudioInk.sub).padding(.top, 20)
          }
          ForEach(mergedTrials) { trialRow($0) }
          if !bots.nextTrial.isEmpty {
            Button("查看更早记录") {
              bots.send(model, "harness.listTrials", ["botId": botId, "beforeId": bots.nextTrial])
            }.disabled(bots.busy || !model.online)
          }
        }.padding(.horizontal, 12).padding(.bottom, 8)
      }.frame(
        height: min(selectedTrial == nil ? 186 : 110, CGFloat(max(1, mergedTrials.count)) * 38 + 8))
      Divider()
      reportDetail.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      HStack(spacing: 5) {
        if let t = selectedTrial {
          let state = bots.trials.first { $0.id == t.id } ?? t
          let pending = canReview(state)
          let stale = !pending && ["pending", "reconfirm"].contains(state["proposalStatus"])
          Image(systemName: pending ? "clock" : "info.circle")
          Text(verbatim: stale ? "请刷新核对提案状态" : state.trialPublication).font(.caption)
            .foregroundStyle(pending ? StudioInk.amber : StudioInk.sub)
          Spacer()
          if pending { inboxButton(state) }
        } else {
          Image(systemName: "info.circle")
          Text("改进提案需在 Needs You 单独审批").font(.caption)
          Spacer()
        }
      }.foregroundStyle(StudioInk.sub).padding(.horizontal, 14).padding(.vertical, 7).background(
        StudioInk.panel)
    }
  }

  private func canReview(_ t: SineItem) -> Bool {
    bots.trials.contains { $0.id == t.id && $0["rootJobId"] == t["rootJobId"] }
      && bots.tickets.contains { $0["jobId"] == t["rootJobId"] }
  }
  private func inboxButton(_ t: SineItem) -> some View {
    Button("前往 Needs You") {
      guard canReview(t), model.online, !bots.busy else { return }
      bots.comparing = false
      bots.target = t["rootJobId"]
      model.showBotReader("botInbox")
    }.controlSize(.small).disabled(!model.online || bots.busy)
  }
  private func trialRow(_ t: SineItem) -> some View {
    let status = t["status"]
    let consent = t["authorizationStatus"] == "pending" && canReview(t)
    let info = consent ? ("待批外发", StudioInk.amber) : statusMeta(status)
    let active = status == "queued" || status == "running"
    return HStack(spacing: 8) {
      Text(verbatim: info.0).font(.caption.weight(.medium)).foregroundStyle(info.1).frame(
        width: 48, alignment: .leading)
      Text(t["engine"] == "model" ? "模型" : "离线").font(.caption)
      Text(verbatim: "\(t.count("k")) 轮").font(.caption.monospacedDigit()).foregroundStyle(
        StudioInk.sub)
      Text(verbatim: trialTime(t)).font(.caption).foregroundStyle(StudioInk.sub).lineLimit(1)
      Spacer()
      if active {
        if consent { inboxButton(t) }
        Button("取消") { bots.send(model, "harness.cancelTrial", ["trialId": t.id]) }.controlSize(
          .small
        ).disabled(!model.online || bots.busy)
      } else if t.hasTrialReport {
        Button(selectedTrial?.id == t.id ? "查看中" : (status == "completed" ? "查看" : "进度")) {
          selectedVariant = ""
          bots.send(model, "harness.getTrial", ["trialId": t.id])
        }
        .controlSize(.small).disabled(!model.online || bots.busy)
      }
    }.padding(.horizontal, 10).padding(.vertical, 6).background(
      selectedTrial?.id == t.id ? StudioInk.accent.opacity(0.14) : StudioInk.panel,
      in: RoundedRectangle(cornerRadius: 6))
  }

  @ViewBuilder private var reportDetail: some View {
    if let t = selectedTrial, t["engine"] == "model", t["status"] != "completed" {
      InterruptedTrialReport(report: t).id(t.id)
    } else if let t = selectedTrial, t["engine"] == "model" {
      ModelTrialReport(report: t).id(t.id)
    } else if let t = selectedTrial {
      let variants = t.items("variants")
      let active =
        variants.first { $0.id == selectedVariant } ?? variants.first { $0.id == t["adopted"] }
        ?? variants.first
      let picked = Binding(get: { active?.id ?? "" }, set: { selectedVariant = $0 })
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          Text("对照结果").font(.caption).foregroundStyle(StudioInk.sub)
          Text(verbatim: t["adopted"].trimmed.isEmpty ? "—" : TrialClips.label(t["adopted"])).font(
            .caption.weight(.semibold)
          ).foregroundStyle(StudioInk.accent)
        }
        if !variants.isEmpty {
          Picker("变体预览", selection: picked) {
            ForEach(variants) { Text(verbatim: TrialClips.label($0.id)).tag($0.id) }
          }.pickerStyle(.segmented).labelsHidden()
        }
        ScrollView {
          VStack(alignment: .leading, spacing: 8) {
            if !t["summary"].trimmed.isEmpty {
              Text(verbatim: t["summary"]).font(.caption).textSelection(.enabled).frame(
                maxWidth: .infinity, alignment: .leading)
            }
            if let output = active?["output"] {
              Text(verbatim: output).font(.system(.caption, design: .monospaced)).textSelection(
                .enabled
              )
              .frame(maxWidth: .infinity, alignment: .leading).padding(8).background(
                StudioInk.panel, in: RoundedRectangle(cornerRadius: 6))
            }
          }
        }
      }.padding(12)
    } else if let t = mergedTrials.first(where: {
      $0["authorizationStatus"] == "pending" && canReview($0)
    }),
      let ticket = bots.tickets.first(where: {
        $0["jobId"] == t["rootJobId"] && $0["kind"] == "harness.authorize"
      })
    {
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          Label("等待外发审批", systemImage: "lock.shield").foregroundStyle(StudioInk.amber)
          Text("本次输入尚未发送。请到 Needs You 核对后决定是否批准。")
            .font(.callout).foregroundStyle(StudioInk.sub)
          Text(verbatim: ticket["prompt"]).font(.callout).textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading).padding(12)
            .background(StudioInk.panel, in: RoundedRectangle(cornerRadius: 6))
        }.padding(14)
      }
    } else {
      Text("在上方选择对照，查看完整报告或中断时的已确认进度。").font(.caption).foregroundStyle(StudioInk.sub).padding(16)
    }
  }

  private func trialStamp(_ t: SineItem) -> Date {
    t.number("updatedAt") > 0
      ? t.date("updatedAt") : (t.number("createdAt") > 0 ? t.date("createdAt") : .distantPast)
  }
  private func trialTime(_ t: SineItem) -> String {
    let d = trialStamp(t)
    return d == .distantPast ? "—" : d.formatted(date: .abbreviated, time: .shortened)
  }
  private func statusMeta(_ s: String) -> (String, Color) {
    [
      "queued": ("排队中", StudioInk.amber), "running": ("运行中", StudioInk.amber),
      "completed": ("已完成", StudioInk.accent), "failed": ("已失败", StudioInk.alert),
      "cancelled": ("已取消", StudioInk.sub),
    ][s] ?? (s, StudioInk.sub)
  }
}
