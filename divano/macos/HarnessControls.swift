import SwiftUI

enum HarnessEngine: String, CaseIterable {
  case deterministic, model

  var name: String { self == .model ? "模型行为对照" : "离线文本对照" }
  var start: String { self == .model ? "申请外发审批" : "开始对照" }
  func workers(_ k: Int) -> Int { self == .model ? 4 * k : 3 }
  func cost(_ k: Int, readOnly: Bool) -> String {
    guard self == .model else { return "零额度 · 仅在本机运行" }
    let turns = k * 5
    let estimate = readOnly ? "\(turns)" : "\(turns)–\(turns + 1)"
    return "需审批 · 预计 \(estimate) 次调用 · 每轮约 3–4× 额度"
  }
  func input(_ text: String, jobId: String?, adopt: String) -> DeskObject {
    var fields: DeskObject = ["engine": rawValue, "adopt": self == .model ? "auto" : adopt]
    if let jobId {
      fields["jobId"] = jobId
    } else {
      fields[self == .model ? "goal" : "draft"] = text
    }
    return fields
  }
}

extension SineItem {
  func canImprove(with bot: SineItem) -> Bool {
    BotChoice.providers.contains(bot["provider"]) && bot["status"] == "active"
      && bot.count("fanout") >= 4 && usableTrialSource(for:bot.id)
  }

  func usableTrialSource(for botId: String) -> Bool {
    self["botId"] == botId && self["status"] == "completed"
      && self["actionKind"] == "provider.send" && self["sourceStatus"] == "available"
      && !self["reply"].trimmed.isEmpty
  }

  var hasTrialReport: Bool {
    self["status"] == "completed" ||
      (self["engine"] == "model" && ["failed", "cancelled"].contains(self["status"]))
  }

  var trialPublication: String {
    let target =
      [
        "experience.append": "经验", "memory.append": "记忆", "skill.draft": "技能",
        "routine.prompt": "例程提示词",
      ][self["proposalKind"]] ?? "改进"
    let state = [
      "pending": "待审批", "reconfirm": "文件已变更，需重审", "approved": "已批准，待写入",
      "applied": "已生效", "rejected": "已拒绝", "expired": "已过期", "revoked": "已撤销",
      "failed": "写入失败", "blocked": "已阻塞", "needs_verification": "待核对",
      "cancelled": "已取消", "conflict": "文件冲突", "modified": "已修订",
    ][self["proposalStatus"]]
    return state.map { target + "提案 · " + $0 } ?? "未生成写入提案"
  }
}

struct TrialClips: View {
  let model: SineSession
  let bots: BotSlice
  let bot: SineItem
  let root: SineItem
  let children: [SineItem]
  var body: some View {
    let approval = bots.needsAttention(root.id) && root["status"] == "needs_approval"
    let rootText = approval ? "待审批" : statusText(root["status"])
    let rootColor = approval ? StudioInk.alert : statusColor(root["status"])
    VStack(alignment: .leading, spacing: 4) {
      Button {
        bots.openClip(model, root.id)
      } label: {
        HStack(spacing: 5) {
          Image(systemName: "arrow.triangle.branch").foregroundStyle(bot.trackColor)
          Text("行为对照").foregroundStyle(Color.primary).fixedSize()
          if let round = children.first?.count("trialRound"), round > 0 {
            Text("第 \(round) 轮").foregroundStyle(StudioInk.sub)
          }
          Spacer(minLength: 4)
          Circle().fill(rootColor).frame(width: 6, height: 6)
          Text(rootText).foregroundStyle(rootColor).fixedSize()
        }.contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityLabel("行为对照，\(rootText)").help("打开行为对照 · \(rootText)")
      HStack(spacing: 0) {
        ForEach(Array(children.prefix(3).enumerated()), id: \.element.id) { index, child in
          if index > 0 { Rectangle().fill(StudioInk.line).frame(width: 6, height: 1) }
          clip(child)
        }
      }
    }
    .font(StudioInk.label).padding(.horizontal, 8).padding(.vertical, 5).frame(
      width: 276, height: 56
    )
    .background(StudioInk.panel, in: RoundedRectangle(cornerRadius: 7))
    .overlay(
      RoundedRectangle(cornerRadius: 7).stroke(
        approval ? StudioInk.alert : bot.trackColor.opacity(0.65), lineWidth: 1))
  }
  private func clip(_ item: SineItem) -> some View {
    let role = Self.label(item["variant"])
    let text = statusText(item["status"])
    let color = statusColor(item["status"])
    return Button {
      bots.openClip(model, item.id)
    } label: {
      HStack(spacing: 4) {
        Circle().fill(color).frame(width: 5, height: 5)
        Text(role).foregroundStyle(Color.primary).fixedSize()
      }
      .frame(maxWidth: .infinity, minHeight: 21)
      .background(StudioInk.desk, in: RoundedRectangle(cornerRadius: 4))
      .overlay(RoundedRectangle(cornerRadius: 4).stroke(StudioInk.line, lineWidth: 1))
    }.buttonStyle(.plain).accessibilityLabel("\(role) 对照片段").accessibilityValue(text).help(
      "\(role) · \(text)")
  }
  static func label(_ role: String) -> String {
    ["reference": "Ref", "general": "通用", "domain": "领域", "combined": "组合"][role] ?? role
  }
  private func statusText(_ raw: String) -> String {
    [
      "running": "运行中", "queued": "排队中", "completed": "已完成", "failed": "已失败", "blocked": "已阻塞",
      "needs_verification": "待核对", "needs_approval": "等待同步", "cancelled": "已取消", "expired": "已过期",
    ][raw] ?? "待处理"
  }
  private func statusColor(_ raw: String) -> Color {
    raw == "failed"
      ? StudioInk.alert
      : (raw == "needs_verification" || raw == "blocked")
        ? StudioInk.amber
        : (raw == "running" || raw == "completed") ? StudioInk.accent : StudioInk.sub
  }
}
