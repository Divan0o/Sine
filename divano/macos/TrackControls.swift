import SwiftUI

enum BotGate: String, CaseIterable {
  case read = "L0_READONLY"
  case files = "L1A_FILE_IO"
  case sandbox = "L1B_SANDBOX_EXEC"
  case controlled = "L2_CONTROLLED"

  var title: String {
    switch self {
    case .read: return "L0 只读"
    case .files: return "L1a 隔离文件"
    case .sandbox: return "L1b 沙箱执行"
    case .controlled: return "L2 受控写入"
    }
  }
  var detail: String {
    switch self {
    case .read: return "只保留任务回复和回执，不写工作文件。"
    case .files: return "可在隔离目录保存结果并追加运行日志。"
    case .sandbox: return "可在强沙箱中自动测试、构建或静态检查，禁止联网。"
    case .controlled: return "受控写入逐次审批。运行脚本也须审批和强沙箱。"
    }
  }
  var flags: DeskObject {
    ["files": self != .read, "sandbox": self == .sandbox, "controlled": self == .controlled]
  }
  func comparison(from old: BotGate) -> String {
    var changes = [old.title + " → " + title]
    if old == .read && self != .read {
      changes.append("新增 · 隔离目录读写、保存 result.md 和追加 RUNLOG.md。")
    }
    if self == .sandbox && old != .sandbox {
      changes.append("新增 · 无需逐次确认即可在禁网工作树运行 test.mjs、build.mjs 或检查 index.js。")
    }
    if self == .controlled && old != .controlled {
      changes.append("受控写入 · 修改记忆和合并工作树均须查看差异后单独批准。")
    }
    if old == .sandbox && self != .sandbox { changes.append("移除 · 自动执行脚本。") }
    if self == .read && old != .read { changes.append("移除 · 隔离文件读写。") }
    changes.append("外发始终需要 L3 审批。")
    return changes.joined(separator: "\n")
  }
  static let revokeNotice = "改变权限、预算或推理档位会停止在途任务、撤销待审票据并关闭自动触发。"
}

struct LockedDelivery: View {
  var body: some View {
    HStack(spacing: 6) {
      Circle().fill(StudioInk.alert).frame(width: 8, height: 8)
      Text("L3").font(.system(size: 11, weight: .bold, design: .monospaced))
      Text("外发必审")
      Image(systemName: "lock.fill")
    }.font(.caption).accessibilityElement(children: .combine)
  }
}

extension SineItem {
  var trackGate: BotGate { BotGate(rawValue: self["tier"]) ?? .read }
  var synth: SineItem { child("ui_synth_json") }
  var trackColor: Color {
    let id = synth["color"].uppercased()
    return StudioInk.swatches.first { $0.id == id }?.tone ?? StudioInk.accent
  }
  var ownerFields: DeskObject { ["botId": id, "generation": count("generation")] }
  func trackSettings(gate: BotGate, thinking: String, fanout: Int) -> DeskObject {
    var fields = ownerFields
    fields["name"] = self["name"]
    fields["slug"] = self["slug"]
    fields["provider"] = self["provider"]
    fields["model"] = self["model"]
    fields["fanout"] = fanout
    fields["thinking_level"] = thinking
    fields.merge(gate.flags) { _, value in value }
    return fields
  }
}

extension BotSlice {
  func tracks(solo: String) -> [SineItem] {
    let available = visibleBots.filter { $0["status"] != "archived" }
    if let only = available.first(where: { $0.id == solo }) { return [only] }
    return available
  }
  func openClip(_ model: SineSession, _ id: String) {
    guard !id.isEmpty else { return }
    if !exactHistoryJob.isEmpty { clearReader() }
    let execId = executionId(for: id)
    if target == id, let execId, history.last?.id == execId {
      if layout.collapsed { layout.collapsed = false }
      return
    }
    let job = cachedJob(id) ?? execId.flatMap { cachedJob($0) }
    if let job {
      choose(job["botId"])
      if job.isProjectCard && job["status"] == "waiting" {
        target = id
        openProject(model, root: job["projectId"], step: .card(id))
        return
      }
      if job.isBlankManualCard {
        clearReader()
        if layout.collapsed { layout.collapsed = false }
        target = id
        return
      }
      if execId == nil || job["status"] == "waiting" || (!job["roundNo"].isEmpty && job["roundNo"] != "0") {
        target = id
        connect(model, sourceId: "", targetId: id, targetBot: job["botId"])
        return
      }
    } else if let match = browser.matches.first(where: { $0.id == id }) {
      choose(match["botId"])
      if match.isProjectCard && match["status"] == "waiting" {
        target = id
        openProject(model, root: match["projectId"], step: .card(id))
        return
      }
      if match.isBlankManualCard {
        clearReader()
        if layout.collapsed { layout.collapsed = false }
        target = id
        return
      }
      if execId == nil || match["status"] == "waiting" || (!match["roundNo"].isEmpty && match["roundNo"] != "0") {
        target = id
        connect(model, sourceId: "", targetId: id, targetBot: match["botId"])
        return
      }
    }
    clearReader()
    if layout.collapsed { layout.collapsed = false }
    if target != id { target = id }
    if job != nil { revealSelected(model, selectedBot) }
    if restoreHistory() { return }
    guard let job else {
      if let execId { send(model, "jobs.get", ["jobId": execId]) }
      else { send(model, "jobs.get", ["jobId": id]) }
      return
    }
    guard let execId else { return }
    let exactJob: SineItem = {
      if let live = cachedJob(execId) { return live }
      var fields = job.raw
      fields["id"] = execId
      return SineItem(fields)
    }()
    if exactJob["status"] == "completed" || !exactJob["previousId"].isEmpty {
      send(model, "workbench.history", ["jobId": execId])
    } else if ["failed", "needs_verification"].contains(exactJob["status"]) {
      readJob(model, exactJob)
    }
  }
  func needsAttention(_ id: String) -> Bool {
    attentionIDs.contains(id)
  }
  func setTrack(_ model: SineSession, _ bot: SineItem, _ status: String) {
    var fields = bot.ownerFields
    fields["status"] = status
    send(model, "bots.setStatus", fields)
  }
  func armTrack(_ model: SineSession, _ bot: SineItem, _ enabled: Bool, _ policy: String) {
    var fields = bot.ownerFields
    fields["enabled"] = enabled
    fields["queued_job_policy"] = policy
    send(model, "bots.setAutoTrigger", fields)
  }
  func paint(_ model: SineSession, _ bot: SineItem, _ field: String, _ value: Any) {
    guard ["waveform", "color", "track_order"].contains(field) else { return }
    send(model, "bots.updateUiSynth", ["botId": bot.id, field: value])
  }
  func reorderTracks(_ model: SineSession, _ ids: [String], expected: [String]) {
    let current = tracks(solo: "").map(\.id)
    guard expected == current else { staleMenu(); return }
    guard !ids.isEmpty,
      !ids.contains(""),
      ids.count == current.count,
      Set(ids) == Set(current),
      ids != current
    else { return }
    send(model, "workbench.reorder", ["ids": ids, "expected_order": expected])
  }
}

struct TrackArm: View {
  let model: SineSession
  let bots: BotSlice
  let bot: SineItem
  var compact = false
  @SineState private var requested: Bool?
  var body: some View {
    let armed = bot.count("armed") == 1
    Button {
      requested = !armed
    } label: {
      Text(armed ? "关闭自动触发…" : "开启自动触发…")
        .font(.system(size: compact ? 11 : 13, weight: .bold, design: .monospaced))
        .foregroundStyle(armed ? Ink.inverse : Ink.sub)
        .padding(.horizontal, 8).frame(height: 24)
        .background(
          armed ? StudioInk.accent : StudioInk.accent.opacity(0.07),
          in: RoundedRectangle(cornerRadius: 5))
    }.buttonStyle(.plain).disabled(bot["status"] != "active")
      .accessibilityLabel(armed ? "关闭自动触发" : "开启自动触发")
      .help(armed ? "自动触发已开启，点击选择队列处理策略" : "开启自动触发")
      .confirmationDialog(
        requested == true ? "开启自动触发？" : "关闭自动触发后，如何处理队列？",
        isPresented: Binding(get: { requested != nil }, set: { if !$0 { requested = nil } }),
        titleVisibility: .visible, presenting: requested
      ) { enable in
        Button(enable ? "开启并保留队列" : "让已入队任务继续") {
          bots.armTrack(model, bot, enable, "drain")
        }
        if !enable {
          Button("取消尚未开始的任务", role: .destructive) {
            bots.armTrack(model, bot, false, "cancel_queued")
          }
        }
        Button("取消", role: .cancel) {}
      } message: { _ in
        Text("任务仍须按权限审批。")
      }
  }
}
