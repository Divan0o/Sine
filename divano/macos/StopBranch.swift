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
