import SwiftUI

struct StopBranch: View {
  let model: SineSession
  let bots: BotSlice
  @ObservedObject var management: WorkbenchManagement
  let jobId: String
  let finished: Bool
  @SineState private var showing = false
  var body: some View {
    Button(finished ? "停止后续工作…" : "取消任务…") {
      management.previewStop(model, jobId)
      showing = true
    }
    .buttonStyle(QuietButton(pad: 6))
    .popover(isPresented: $showing) {
      VStack(alignment: .leading, spacing: 10) {
        Text("停止范围").font(.headline)
        if management.removalBusy {
          ProgressView().controlSize(.small)
        } else if let p = management.cancelPreview, p["jobId"] == jobId, !p["digest"].isEmpty {
          let regular = p.count("ordinary")
          let independent = p.count("independent")
          Text("当前分支有 \(regular) 项任务或待收表单，涉及其他 \(p.count("otherBots")) 个 Bot。")
          if independent > 0 {
            Text("另有 \(independent) 项独立后续工作。全部停止将涉及其他 \(p.count("totalOthers")) 个 Bot。")
          }
          if regular + independent > 0 {
            Text("已经发出的操作无法收回，结果不明时仍需核对。").foregroundStyle(Ink.sub)
          }
          if regular > 0 {
            Button("仅停止当前分支", role: .destructive) { stop(p, false) }
          }
          if independent > 0 {
            Button("同时停止由此发起的独立工作", role: .destructive) { stop(p, true) }
          }
        } else {
          Text(verbatim: management.removalIssue.or("范围已变化，请重新查看。"))
        }
        Button("返回", role: .cancel) { showing = false }
      }.padding(16).frame(width: 320)
    }
  }
  private func stop(_ p: SineItem, _ all: Bool) {
    showing = false
    bots.send(model, "jobs.cancel", ["jobId": jobId, "includeIndependent": all, "expected": p["digest"]])
  }
}

/// A comparison and its candidates share one cancellation boundary.
struct StopTrial: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let id: String
  @SineState private var confirming: SineItem?
  private var active: SineItem? {
    guard let trial = bots.trials.first(where: { $0.id == id }) ?? bots.trialHistory.first(where: { $0.id == id }),
          ["queued","running"].contains(trial["status"]) else { return nil }
    return trial
  }
  var body: some View {
    Button("取消整次对照…") { confirming = active }
      .disabled(!model.online || bots.busy || active == nil)
      .confirmationDialog("取消整次对照？", isPresented:Binding(
        get: { confirming != nil },set: { if !$0 { confirming = nil } }
      ), titleVisibility:.visible, presenting:confirming) { old in
        Button("取消整次对照",role:.destructive) {
          guard model.online, let t = active, t.id == old.id, t["status"] == old["status"],
            t["rootJobId"] == old["rootJobId"] else {
            model.note("对照状态已变化，请刷新后核对。",temporary:true)
            return
          }
          bots.send(model,"harness.cancelTrial",["trialId":t.id])
        }
        Button("保留运行",role:.cancel) {}
      } message: { old in
        Text("对照 \(old.id.prefix(8)) 的基线、通用及领域候选将一起停止。已经发生的外发无法撤回。")
      }
  }
}
