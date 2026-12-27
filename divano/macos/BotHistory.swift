import SwiftUI

extension SineSession {
  func showBotReader(_ id: String) {
    show(id)
  }

  func openOriginal(_ id: String, attention: Bool) {
    guard online, !id.isEmpty, !isAuthorizingOrConfirming, !isAwaitingReconnectState,
      !app.pendingTerminate, !isSwitching else { return }
    if ["botInbox","botJobs"].contains(panel?.id ?? "") { closePanel() }
    guard panel == nil else { return }
    if !attention { select(id) }
    else if id == state.id { focusAttention() }
    else { navigateToAttention(id) }
    show("sourceRecord")
  }
}

extension SineItem {
  var verificationKey: String { id + "/" + self["actionId"] + "/" + String(count("attempt")) }
  func matchesVersion(_ other: SineItem) -> Bool {
    verificationKey == other.verificationKey && self["status"] == other["status"]
      && number("updatedAt") == other.number("updatedAt") && self["execution"] == other["execution"]
  }
  var receiptLabel: String {
    switch self["receipt"] {
    case "manual": return "已记录人工核对"
    case "local": return "已保存本机回执"
    case "provider": return "已保存模型回执"
    default: return ""
    }
  }
  var completionLabel: String {
    switch self["actionKind"] {
    case "worktree.apply": return "核验已应用的补丁"
    case "worktree.merge": return "核验目标分支"
    case "sandbox.run": return "已确认隔离检查成功"
    default: return "已确认外部完成"
    }
  }
  var verificationNotice: String {
    let prefix = "第 \(count("attempt")) 次执行未取得可靠回执。"
    if self["actionKind"] == "harness.model" {
      return prefix + "模型可能已接收输入。请核对服务商记录，本次对照只能中止，不会自动重发。"
    }
    if !self["trialId"].isEmpty {
      return prefix + "请核对本机内容并保留独立修改。不会自动重写。"
    }
    switch self["actionKind"] {
    case "worktree.apply":
      return prefix + "先核验隔离工作树。只有与预期树完全一致才能进入独立检查审批。只有干净原始基线允许重试，不会覆盖其他改动。"
    case "worktree.merge":
      return prefix + "请查看已批准的差异。Sine 将在本机核对目标分支、提交和差异，只有一致才能确认合并。"
    case "sandbox.run":
      return prefix + "请核对工作树中的检查结果。重试仍受强沙箱限制，改动合并需要另行批准。"
    default:
      return prefix + "请先核对服务商记录，Sine 不会自动重发。"
    }
  }
}

extension BotSlice {
  // History is read only. Mutable state and approval references come from the
  // live projection. Old pages must never recreate an action or a button.
  var displayedJobs: [SineItem] {
    guard let page else { return jobs }
    let live = Dictionary(uniqueKeysWithValues:jobs.map { ($0.id, $0) })
    return page.items("jobs").compactMap { old in
      if let current = live[old.id] { return current }
      return ["running","queued","needs_approval","needs_verification"].contains(old["status"]) ? nil : old
    }
  }
  func evidence(for job: SineItem) -> SineItem? {
    guard target == job.id, let detail, job.matchesVersion(detail.child("job")) else { return nil }
    return detail
  }
  func loadPage(_ model: SineSession, blocked: Bool, before: String = "") {
    var fields: DeskObject = ["blocked":blocked]
    if !before.isEmpty { fields["beforeId"] = before }
    send(model,"jobs.list", fields)
  }
  func readJob(_ model: SineSession, _ job: SineItem) {
    guard !job.id.isEmpty, cachedJob(job.id)?.matchesVersion(job) == true || displayedJobs.contains(where: { $0.matchesVersion(job) }) else { return }
    detail = nil
    target = job.id
    send(model,"jobs.get",["jobId":job.id])
  }
  func verify(_ model: SineSession, _ job: SineItem, _ choice: String) {
    guard waiting.contains(where: { $0.matchesVersion(job) }), !job["actionId"].isEmpty,
      job.count("attempt") > 0, ["abort","completed","resend"].contains(choice),
      job["trialId"].isEmpty || choice == "abort" else { return }
    send(model, "jobs.verifyUnknownAction",
      ["jobId":job.id, "actionId":job["actionId"], "attempt":job.count("attempt"), "choice":choice])
  }
}

struct JobPages: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  var body: some View {
    HStack {
      if let page = bots.page {
        Button("返回近期任务") { bots.clearReader() }
        Text(page.flag("blocked") ? "受阻任务" : "任务历史").foregroundStyle(Ink.sub)
        Spacer()
        if !page["beforeId"].isEmpty {
          Button("更早的记录") { bots.loadPage(model,blocked:page.flag("blocked"),before:page["beforeId"]) }
        }
      } else if !bots.jobs.isEmpty {
        Button("任务历史") { bots.loadPage(model,blocked:false) }
        if bots.blockedCount > 0 {
          Button("受阻任务 · \(bots.blockedCount)") { bots.loadPage(model,blocked:true) }
        }
      }
    }
  }
}

struct JobEvidence: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let job: SineItem

  private static let actions = [
    "worktree.merge":"合并工作树", "sandbox.run":"沙箱检查", "provider.send":"发送至模型",
    "handoff_escalation":"委派提权", "memory.append":"追加记忆",
    "harness.authorize":"批准本次模型外发", "harness.model":"只读模型对照",
    "harness.probe":"离线文本对照", "experience.append":"追加实测经验",
    "skill.draft":"保存实测技能", "routine.prompt":"更新例程提示词"
  ]
  private static let states = [
    "cancelled":"已取消", "outcome_unknown":"待核对", "executing":"执行中", "pending_exec":"尚未执行",
    "confirmed_success":"已完成", "confirmed_failed":"执行失败"
  ]
  var body: some View {
    if let detail = bots.evidence(for:job) {
      VStack(alignment:.leading, spacing:8) {
        if !detail["roomId"].isEmpty {
          Button("打开关联对话") { model.openOriginal(detail["roomId"], attention:false) }
        }
        ForEach(Array(detail.items("actions").enumerated()), id:\.offset) { _, action in
          let title = Self.actions[action["kind"]] ?? "本机动作"
          let state = Self.states[action["status"]] ?? "请核对状态"
          let number = action.count("attempt")
          Text(verbatim:title + " · " + state + (number > 0 ? " · 第 " + String(number) + " 次" : ""))
            .font(.callout.bold())
          if !action.receiptLabel.isEmpty { Text(verbatim:action.receiptLabel).font(.caption) }
          if !action["preview"].isEmpty {
            Text(action["kind"] == "worktree.merge" ? "已批准的合并差异" : "已批准的操作").foregroundStyle(Ink.sub)
            let lines = action["preview"].prefix(4000).split(separator:"\n",omittingEmptySubsequences:false).count
            ScrollView([.horizontal,.vertical]) {
              Text(verbatim:action["preview"]).font(.system(.callout,design:.monospaced))
                .textSelection(.enabled).fixedSize()
            }.frame(height:min(250,max(60,CGFloat(lines) * 17 + 14)))
              .frame(maxWidth:.infinity,alignment:.leading)
              .padding(10).background(Color.primary.opacity(0.04),in:RoundedRectangle(cornerRadius:8))
          }
        }
      }
    } else {
      Button("查看执行记录") { bots.readJob(model,job) }
    }
  }
}
