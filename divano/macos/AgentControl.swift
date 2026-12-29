import AppKit
import CoreFoundation
import SwiftUI

enum AgentScope: String, CaseIterable, Identifiable {
  case read
  case result
  case draft
  case run
  case manage
  case create
  case connect
  case project
  case cancel

  var id: String { rawValue }

  var title: String {
    switch self {
    case .read: return "读取工作台状态"
    case .result: return "读取任务结果"
    case .draft: return "创建或修改任务草稿"
    case .run: return "启动任务"
    case .manage: return "管理 Bot 设置"
    case .create: return "创建 Bot"
    case .connect: return "连接上下游与提交表单"
    case .project: return "预览或请求项目协作"
    case .cancel: return "取消授权范围内的任务"
    }
  }

  var impact: String {
    switch self {
    case .read: return "仅返回授权内 Bot 名称、任务标题、任务状态和可用操作摘要；外部 Agent 服务可能处理这些内容。"
    case .result: return "单独授权：允许读取脱敏结果正文，外部 Agent 服务可能处理该内容。"
    case .draft: return "可创建收件卡或编辑任务草稿，不会直接外发。"
    case .run: return "可发起任务启动请求，模型外发仍须经过 L3 审批。"
    case .manage: return "可调整名称、排序、外观和暂停状态；恢复自动化仍须人工确认。"
    case .create: return "单独授权：仅从允许模板创建新 Bot，来源与模型创建后锁定。"
    case .connect: return "可配置授权范围内的连线或提交表单。断开连线若会停止任务，还需取消权限和本机确认。"
    case .project: return "复用项目预览与发起流程；代码项目仅限下方选定的单一仓库目录。"
    case .cancel: return "仅限取消已授权范围内的任务。"
    }
  }

  var isSensitive: Bool {
    self == .result || self == .create || self == .run || self == .project
  }
}

/// Dedicated management state isolated from regular BotSlice projections.
/// Sends exclusively through `model.send("bot", ...)` with RPC `workbench.manage`.
@MainActor final class WorkbenchManagement: ObservableObject {
  enum Operation: String {
    case status
    case enable
    case allow
    case revoke
    case resolve
    case previewCancel
    case previewRemoval
    case remove
    case planCleanup
    case confirmCleanup

    var group: Group {
      switch self {
      case .status, .enable, .allow, .revoke, .resolve: return .agent
      case .previewCancel, .previewRemoval, .remove: return .removal
      case .planCleanup, .confirmCleanup: return .cleanup
      }
    }
  }

  enum Group {
    case agent
    case removal
    case cleanup
  }

  private struct Pending {
    let op: Operation
    let botId: String
    let generation: Int
  }

  // Agent control state (explicit refresh only, default OFF).
  @Published private(set) var loaded = false
  @Published private(set) var enabled = false
  @Published private(set) var sessions = [SineItem]()
  @Published private(set) var requests = [SineItem]()
  @Published private(set) var agentBusy = false
  @Published private(set) var urgentControl = ""
  @Published private(set) var enabling = false
  @Published private(set) var agentIssue = ""
  @Published private(set) var agentNotice = ""
  @Published private(set) var allowConfirmed = ""
  private(set) var lastSentAllowRequestId = ""

  // Bot removal preview/confirmation state.
  @Published private(set) var cancelPreview: SineItem?
  @Published private(set) var removalPreview: RemovalPreview?
  @Published private(set) var removalBusy = false
  @Published private(set) var removalIssue = ""
  @Published private(set) var removalDoneBotId = ""

  // Retired removed bot cleanup plan/confirmation state.
  @Published private(set) var cleanupPlan: CleanupPlan?
  @Published private(set) var cleanupBusy = false
  @Published private(set) var cleanupIssue = ""
  @Published private(set) var cleanupDoneBotId = ""
  @Published private(set) var cleanupSummary = ""

  private var pending = [String: Pending]()

  func clear() {
    cancelPreview = nil
    pending.removeAll()
    loaded = false
    enabled = false
    sessions = []
    requests = []
    agentBusy = false
    urgentControl = ""
    enabling = false
    agentIssue = ""
    agentNotice = ""
    allowConfirmed = ""
    lastSentAllowRequestId = ""
    clearRemoval()
    clearCleanup()
  }

  func clearRemoval(for botId: String? = nil) {
    if let botId {
      if removalPreview?.botId == botId { removalPreview = nil }
      if removalDoneBotId == botId { removalDoneBotId = "" }
      if !pending.values.contains(where: { $0.op.group == .removal }) {
        removalIssue = ""
      }
      return
    }
    removalPreview = nil
    removalBusy = false
    removalIssue = ""
    removalDoneBotId = ""
  }

  func clearCleanup(for botId: String? = nil) {
    if let botId {
      if cleanupPlan?.botId == botId { cleanupPlan = nil }
      if cleanupDoneBotId == botId { cleanupDoneBotId = "" }
      if !pending.values.contains(where: { $0.op.group == .cleanup }) {
        cleanupIssue = ""
      }
      return
    }
    cleanupPlan = nil
    cleanupBusy = false
    cleanupIssue = ""
    cleanupDoneBotId = ""
  }

  private func canSend(_ model: SineSession) -> Bool {
    model.online
      && !model.isAwaitingReconnectState
      && !model.app.pendingTerminate
      && !model.isAuthorizingOrConfirming
  }

  private func setIssue(_ message: String, for group: Group) {
    switch group {
    case .agent:
      agentIssue = message
      agentNotice = ""
    case .removal:
      removalIssue = message
    case .cleanup:
      cleanupIssue = message
    }
  }

  private func setBusy(_ value: Bool, for group: Group) {
    switch group {
    case .agent: agentBusy = value
    case .removal: removalBusy = value
    case .cleanup: cleanupBusy = value
    }
  }

  private func isGroupBusy(_ group: Group) -> Bool {
    switch group {
    case .agent: return agentBusy
    case .removal: return removalBusy
    case .cleanup: return cleanupBusy
    }
  }

  private func encodeData(_ fields: DeskObject) -> String? {
    guard JSONSerialization.isValidJSONObject(fields),
      let bytes = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
      let text = String(data: bytes, encoding: .utf8)
    else { return nil }
    return text
  }

  @discardableResult
  private func send(
    _ model: SineSession,
    op: Operation,
    fields: DeskObject = [:],
    botId: String = "",
    generation: Int = 0
  ) -> Bool {
    let group = op.group
    let stopping = op == .enable && (fields["enabled"] as? Bool) == false
    let urgent = stopping || op == .revoke
    guard !isGroupBusy(group) || (urgent && (urgentControl.isEmpty || (stopping && urgentControl != "stop"))) else { return false }
    guard canSend(model) else {
      setIssue("当前连接不可用或正在等待确认，请稍后重试。", for: group)
      return false
    }
    guard let dataJSON = encodeData(fields) else {
      setIssue("请求参数无法编码，请核对后重试。", for: group)
      return false
    }
    let requestId = UUID().uuidString.lowercased()
    if urgent {
      // The new authoritative status supersedes any queued approval, allow or enable response.
      pending = pending.filter { $0.value.op.group != .agent }
      lastSentAllowRequestId = ""
      urgentControl = stopping ? "stop" : botId
    }
    if group == .agent { enabling = op == .enable && !stopping }
    pending[requestId] = Pending(op: op, botId: botId, generation: generation)
    if op == .allow {
      lastSentAllowRequestId = requestId
    }
    setBusy(true, for: group)
    setIssue("", for: group)
    if op == .previewRemoval {
      removalPreview = nil
      removalDoneBotId = ""
    } else if op == .planCleanup {
      cleanupPlan = nil
      cleanupDoneBotId = ""
    }
    let body: DeskObject = [
      "method": "workbench.manage",
      "requestId": requestId,
      "managementOp": op.rawValue,
      "data": dataJSON,
    ]
    if !model.send("bot", body) {
      pending.removeValue(forKey: requestId)
      if group == .agent { urgentControl = ""; enabling = false }
      if op == .allow && lastSentAllowRequestId == requestId {
        lastSentAllowRequestId = ""
      }
      setBusy(false, for: group)
      setIssue("无法发送管理请求，请检查本机连接。", for: group)
      return false
    }
    return true
  }

  func receive(_ data: SineItem) -> Bool {
    let requestId = data["requestId"]
    guard !requestId.isEmpty, let entry = pending.removeValue(forKey: requestId) else {
      return false
    }
    let group = entry.op.group
    if group == .agent { urgentControl = ""; enabling = false }
    setBusy(pending.values.contains { $0.op.group == group }, for: group)

    let failure = data["issue"]
    if !failure.isEmpty {
      if entry.op == .previewRemoval { removalPreview = nil }
      if entry.op == .planCleanup { cleanupPlan = nil }
      setIssue(failure, for: group)
      return true
    }

    let payload = data.child("management")
    switch entry.op {
    case .status, .enable, .allow, .revoke, .resolve:
      guard !payload.empty else {
        setIssue("暂时无法核对 Agent 控制状态。", for: .agent)
        return true
      }
      loaded = true
      enabled = payload.rawBool("enabled")
      sessions = payload.items("sessions")
      requests = payload.items("requests")
      agentIssue = ""
      switch entry.op {
      case .status: agentNotice = "已刷新 Agent 控制状态。"
      case .enable: agentNotice = enabled ? "已开启 Agent 控制。" : "已关闭 Agent 控制。"
      case .allow:
        guard requestId == lastSentAllowRequestId, sessions.contains(where: {
          $0.id == entry.botId && $0.rawBool("active")
        }) else {
          agentIssue = "连接已变化，请重新核对状态。"
          return true
        }
        agentNotice = "已允许本次连接。"
        allowConfirmed = requestId
      case .revoke: agentNotice = "已吊销该连接。"
      case .resolve: agentNotice = "已处理 Agent 请求。"
      default: break
      }
    case .previewCancel:
      cancelPreview = payload
    case .previewRemoval:
      guard let preview = RemovalPreview(botId: entry.botId, generation: entry.generation, item: payload) else {
        removalPreview = nil
        setIssue("删除预检结果不完整，请重新预检。", for: .removal)
        return true
      }
      removalPreview = preview
      removalIssue = ""
    case .remove:
      removalPreview = nil
      removalIssue = ""
      removalDoneBotId = entry.botId
    case .planCleanup:
      guard let plan = CleanupPlan(botId: entry.botId, item: payload) else {
        cleanupPlan = nil
        setIssue("清理清单不完整，请重新生成。", for: .cleanup)
        return true
      }
      cleanupPlan = plan
      cleanupIssue = ""
    case .confirmCleanup:
      cleanupPlan = nil
      cleanupIssue = ""
      cleanupSummary = "已处理 \(payload.count("processed")) 项，保留 \(payload.count("retained")) 项，受阻 \(payload.count("blocked")) 项，待核对 \(payload.count("unresolved")) 项。"
      cleanupDoneBotId = entry.botId
    }
    return true
  }

  // MARK: - Agent 控制

  func refreshStatus(_ model: SineSession) {
    _ = send(model, op: .status, fields: [:])
  }

  func setEnabled(_ model: SineSession, _ desired: Bool) {
    guard loaded else {
      agentIssue = "请先刷新状态后再更改开关。"
      return
    }
    _ = send(model, op: .enable, fields: ["enabled": desired])
  }

  @discardableResult
  func allowSession(
    _ model: SineSession,
    id: String,
    code: String,
    botIds: [String],
    scopes: [String],
    budget: Int,
    repo: String
  ) -> Bool {
    let trimmedId = id.trimmed
    let trimmedCode = code.trimmed
    guard !trimmedId.isEmpty, !trimmedCode.isEmpty else {
      agentIssue = "请填写连接标识与配对短码。"
      return false
    }
    let allowedScopes = AgentScope.allCases.map(\.rawValue).filter { scopes.contains($0) }
    guard allowedScopes.contains("read") else {
      agentIssue = "请先勾选读取工作台。"
      return false
    }
    let trimmedRepo = repo.trimmed
    if !allowedScopes.contains(AgentScope.project.rawValue) && !trimmedRepo.isEmpty {
      agentIssue = "未勾选项目协作权限时不能携带仓库目录。"
      return false
    }
    let clampedBudget = min(16, max(1, budget))
    let cleanBotIds = Array(Set(botIds.map(\.trimmed).filter { !$0.isEmpty })).sorted()
    let fields: DeskObject = [
      "id": trimmedId,
      "code": trimmedCode,
      "botIds": cleanBotIds,
      "scopes": allowedScopes,
      "budget": clampedBudget,
      "repo": trimmedRepo,
    ]
    return send(model, op: .allow, fields: fields, botId: trimmedId)
  }

  func revokeSession(_ model: SineSession, id: String) {
    guard sessions.contains(where: { $0.id == id }) else {
      agentIssue = "该连接已不在当前列表中，请刷新状态。"
      return
    }
    _ = send(model, op: .revoke, fields: ["id": id], botId: id)
  }

  func resolveRequest(_ model: SineSession, id: String, approve: Bool) {
    guard requests.contains(where: { $0.id == id }) else {
      agentIssue = "该请求已不在当前列表中，请刷新状态。"
      return
    }
    _ = send(model, op: .resolve, fields: ["id": id, "approve": approve])
  }

  // MARK: - Bot 删除与清理

  func previewStop(_ model: SineSession, _ jobId: String) {
    cancelPreview = nil
    send(model, op: .previewCancel, fields: ["jobId": jobId])
  }

  func previewRemoval(_ model: SineSession, botId: String, generation: Int) {
    guard !botId.isEmpty else {
      removalIssue = "缺少 Bot 标识，无法预检。"
      return
    }
    _ = send(model, op: .previewRemoval, fields: ["botId": botId], botId: botId, generation: generation)
  }

  func confirmRemoval(_ model: SineSession, botId: String, generation: Int, digest: String) {
    guard let preview = removalPreview, preview.botId == botId, preview.digest == digest else {
      removalIssue = "预检摘要已失效，请重新预检。"
      return
    }
    guard preview.generation == generation else {
      removalPreview = nil
      removalIssue = "Bot 代次已变化，请重新预检。"
      return
    }
    _ = send(
      model,
      op: .remove,
      fields: ["botId": botId, "generation": generation, "digest": digest],
      botId: botId,
      generation: generation
    )
  }

  func planCleanup(_ model: SineSession, botId: String, action: CleanupAction) {
    guard !botId.isEmpty else {
      cleanupIssue = "缺少 Bot 标识，无法生成清理清单。"
      return
    }
    _ = send(model, op: .planCleanup, fields: ["botId": botId, "action": action.rawValue], botId: botId)
  }

  func confirmCleanup(_ model: SineSession, botId: String, digest: String, selected: [String]) {
    guard let plan = cleanupPlan, plan.botId == botId, plan.digest == digest else {
      cleanupIssue = "清理清单已失效，请重新生成。"
      return
    }
    let allowed = Set(plan.items.filter { !$0.isBlocked }.map(\.id))
    let validated = plan.items
      .filter { selected.contains($0.id) && allowed.contains($0.id) }
      .map(\.id)
    guard !validated.isEmpty else {
      cleanupIssue = "请至少勾选一项可清理对象。"
      return
    }
    _ = send(
      model,
      op: .confirmCleanup,
      fields: ["botId": botId, "digest": digest, "selected": validated, "action": plan.action.rawValue, "challenge": plan.challenge],
      botId: botId
    )
  }
}

struct AgentControlSection: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @ObservedObject var management: WorkbenchManagement

  @SineState private var confirmEnable = false
  @SineState private var requestedEnable = false
  @SineState private var enrollId = ""
  @SineState private var enrollCode = ""
  @SineState private var selectedBotIds = Set<String>()
  @SineState private var selectedScopes = Set<AgentScope>()
  @SineState private var budget = 1
  @SineState private var repo = ""
  @SineState private var confirmAllow = false
  @SineState private var pendingAllowRequestId = ""
  @SineState private var revokeTarget: SineItem?
  @SineState private var pendingRequest: RequestDecision?

  private struct RequestDecision: Identifiable {
    let request: SineItem
    let approve: Bool
    var id: String { request.id + ":" + (approve ? "approve" : "reject") }
    var summary: String {
      let title = request["title"].or("未命名请求")
      let detail = request["detail"]
      return detail.isEmpty ? title : title + "\n\n" + detail
    }
  }

  private var selectableBots: [SineItem] {
    bots.bots.filter { !$0.isRemoved && !$0.isArchived && !$0.isRetiredProvider }
  }

  private var effectiveBotIds: [String] {
    selectableBots.map(\.id).filter { selectedBotIds.contains($0) }.sorted()
  }

  private var orderedScopeNames: [String] {
    AgentScope.allCases.filter { selectedScopes.contains($0) }.map(\.rawValue)
  }

  private var canPrepareAllow: Bool {
    model.online
      && management.loaded
      && management.enabled
      && !management.agentBusy
      && !enrollId.trimmed.isEmpty
      && !enrollCode.trimmed.isEmpty
      && selectedScopes.contains(.read)
      && (!effectiveBotIds.isEmpty || selectedScopes.contains(.create))
      && (selectedScopes.contains(.project) || repo.trimmed.isEmpty)
  }

  private var allowSummary: String {
    let botNames = selectableBots
      .filter { selectedBotIds.contains($0.id) }
      .map { $0["name"].or($0.id) }
    let scopeLabels = AgentScope.allCases
      .filter { selectedScopes.contains($0) }
      .map { "\($0.title)（\($0.rawValue)）" }
    let lines = [
      "本次授权有效 10 分钟，断线即失效。只核验本机中继签名，请核对外部 Agent 显示的 ID 和短码。外部服务可能处理授权内容（含 Bot 名称、任务标题及状态摘要）。",
      "连接 ID：\(enrollId.trimmed)",
      "配对短码：\(enrollCode.trimmed)",
      "允许的 Bot：" + (botNames.isEmpty ? "未选择" : botNames.joined(separator: "、")),
      "允许的能力：" + scopeLabels.joined(separator: "、"),
      "根任务预算：\(min(16, max(1, budget)))（范围 1–16）",
      "仓库路径：" + (!selectedScopes.contains(.project) || repo.trimmed.isEmpty ? "未选择（仅文本协作）" : repo.trimmed),
    ]
    return lines.joined(separator: "\n")
  }

  private func chooseRepo() {
    guard selectedScopes.contains(.project) else { return }
    let picker = NSOpenPanel()
    picker.canChooseFiles = false
    picker.canChooseDirectories = true
    picker.allowsMultipleSelection = false
    picker.prompt = "选定仓库"
    guard picker.runModal() == .OK, let url = picker.url else { return }
    repo = url.resolvingSymlinksInPath().path
  }

  private func formatExpiry(_ item: SineItem) -> String {
    let value = item.number("expiresAt")
    guard value > 0 else { return "" }
    let seconds = value > 100_000_000_000 ? value / 1000 : value
    let date = Date(timeIntervalSince1970: seconds)
    return date.formatted(.dateTime.hour().minute().second())
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      headerRow
      statusFeedback
      if management.loaded && management.enabled {
        Divider()
        enrollSection
      } else if !management.loaded {
        Text("默认关闭。仅手动点击「刷新状态」读取当前会话与待处理请求，不会自动弹窗或切换焦点。")
          .font(.callout)
          .foregroundStyle(Ink.sub)
      } else {
        Text("当前已关闭，不会接受新的外部 Agent 工作台连接。")
          .font(.callout)
          .foregroundStyle(Ink.sub)
      }
      if !management.sessions.isEmpty {
        Divider()
        sessionsSection
      }
      if !management.requests.isEmpty {
        Divider()
        requestsSection
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .card()
    .confirmationDialog(
      requestedEnable ? "开启 Agent 控制？" : "关闭 Agent 控制？",
      isPresented: $confirmEnable,
      titleVisibility: .visible
    ) {
      Button(
        requestedEnable ? "确认开启" : "确认关闭",
        role: requestedEnable ? nil : .destructive
      ) {
        management.setEnabled(model, requestedEnable)
      }
      Button("取消", role: .cancel) {}
    } message: {
      Text(
        requestedEnable
          ? "开启后仍须逐次核对连接短码并勾选权限；默认不授予结果读取或创建 Bot 权限，模型外发仍须 L3 审批。"
          : "关闭后断开全部连接。已经提交的任务不会自动取消。"
      )
    }
    .confirmationDialog(
      "确认允许本次 Agent 连接？",
      isPresented: $confirmAllow,
      titleVisibility: .visible
    ) {
      Button("确认允许") {
        let ok = management.allowSession(
          model,
          id: enrollId,
          code: enrollCode,
          botIds: effectiveBotIds,
          scopes: orderedScopeNames,
          budget: budget,
          repo: repo
        )
        if ok {
          pendingAllowRequestId = management.lastSentAllowRequestId
        }
      }
      Button("取消", role: .cancel) {}
    } message: {
      Text(verbatim: allowSummary)
    }
    .confirmationDialog(
      "确认吊销此 Agent 连接？",
      isPresented: Binding(
        get: { revokeTarget != nil },
        set: { if !$0 { revokeTarget = nil } }
      ),
      titleVisibility: .visible,
      presenting: revokeTarget
    ) { session in
      Button("确认吊销", role: .destructive) {
        management.revokeSession(model, id: session.id)
      }
      Button("取消", role: .cancel) {}
    } message: { session in
      Text(verbatim: "连接 ID：\(session.id)\n配对短码：\(session["code"].or("无"))\n吊销后该连接将无法继续调用工作台接口。")
    }
    .confirmationDialog(
      pendingRequest?.approve == true ? "确认同意此 Agent 请求？" : "确认拒绝此 Agent 请求？",
      isPresented: Binding(
        get: { pendingRequest != nil },
        set: { if !$0 { pendingRequest = nil } }
      ),
      titleVisibility: .visible,
      presenting: pendingRequest
    ) { decision in
      Button(
        decision.approve ? "确认同意" : "确认拒绝",
        role: decision.approve ? nil : .destructive
      ) {
        management.resolveRequest(model, id: decision.request.id, approve: decision.approve)
      }
      Button("取消", role: .cancel) {}
    } message: { decision in
      Text(verbatim: decision.summary)
    }
    .onChange(of: enrollId) { _, _ in pendingAllowRequestId = "" }
    .onChange(of: enrollCode) { _, _ in pendingAllowRequestId = "" }
    .onChange(of: management.allowConfirmed) { _, confirmed in
      guard !confirmed.isEmpty, confirmed == pendingAllowRequestId else { return }
      pendingAllowRequestId = ""
      enrollId = ""
      enrollCode = ""
    }
  }

  private var headerRow: some View {
    HStack(spacing: 10) {
      Image(systemName: "terminal")
        .font(.title3)
        .foregroundStyle(Ink.green)
      VStack(alignment: .leading, spacing: 2) {
        Text("Agent 控制").font(.headline)
        Text(
          !management.loaded
            ? "默认关闭 · 等待手动刷新"
            : management.enabled
              ? "已开启 · 会话 \(management.sessions.count) · 待确认请求 \(management.requests.count)"
              : "已关闭 · 仅手动刷新状态"
        )
        .font(.callout)
        .foregroundStyle(management.loaded && management.enabled ? Ink.green : Ink.sub)
      }
      Spacer()
      if management.agentBusy {
        ProgressView().controlSize(.small)
      }
      Button("刷新状态") {
        management.refreshStatus(model)
      }
      .buttonStyle(QuietButton(hot: true))
      .disabled(!model.online || management.agentBusy)
      .accessibilityIdentifier("agent-control-refresh")
      Toggle(
        "Agent 控制",
        isOn: Binding(
          get: { management.loaded && management.enabled },
          set: { desired in
            requestedEnable = desired
            confirmEnable = true
          }
        )
      )
      .labelsHidden()
      .toggleStyle(.switch)
      .disabled(!model.online || !management.loaded || management.urgentControl == "stop" ||
        (!management.enabled && management.agentBusy))
      .accessibilityLabel("启用 Agent 控制")
      if management.enabling {
        Button("停止开启") { management.setEnabled(model, false) }
      } else if management.urgentControl == "stop" {
        Text("正在关闭…")
      }
    }
  }

  @ViewBuilder private var statusFeedback: some View {
    if !management.agentIssue.isEmpty {
      Text(verbatim: management.agentIssue)
        .font(.callout)
        .foregroundStyle(Ink.warning)
        .fixedSize(horizontal: false, vertical: true)
    } else if !management.agentNotice.isEmpty {
      Text(verbatim: management.agentNotice)
        .font(.caption)
        .foregroundStyle(Ink.sub)
    }
  }

  private var enrollSection: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("允许本次连接").font(.subheadline.weight(.semibold))
      HStack(spacing: 10) {
        TextField("连接 ID（可从下方待确认连接选取）", text: $enrollId)
          .sineField()
        TextField("输入 Agent 显示的短码", text: $enrollCode)
          .sineField()
          .frame(width: 170)
      }

      VStack(alignment: .leading, spacing: 6) {
        Text("允许的 Bot（可多选，默认不选）")
          .font(.callout.weight(.medium))
        if selectableBots.isEmpty {
          Text("当前没有可授权的未删除/未归档 Bot。")
            .font(.caption)
            .foregroundStyle(Ink.sub)
        } else {
          ForEach(selectableBots) { bot in
            Toggle(
              isOn: Binding(
                get: { selectedBotIds.contains(bot.id) },
                set: { on in
                  if on { selectedBotIds.insert(bot.id) } else { selectedBotIds.remove(bot.id) }
                }
              )
            ) {
              HStack(spacing: 6) {
                Circle().fill(bot.trackColor).frame(width: 7, height: 7)
                Text(verbatim: bot["name"].or(bot.id))
                Text(verbatim: "(\(bot["provider"]) · \(bot["status"] == "paused" ? "已暂停" : "运行中"))")
                  .font(.caption)
                  .foregroundStyle(Ink.sub)
              }
            }
            .toggleStyle(.checkbox)
          }
        }
      }

      VStack(alignment: .leading, spacing: 6) {
        Text("能力授权（逐项勾选，无默认全选）")
          .font(.callout.weight(.medium))
        ForEach(AgentScope.allCases) { scope in
          Toggle(
            isOn: Binding(
              get: { selectedScopes.contains(scope) },
              set: { on in
                if on {
                  selectedScopes.insert(scope)
                } else {
                  selectedScopes.remove(scope)
                  if scope == .project { repo = "" }
                }
              }
            )
          ) {
            VStack(alignment: .leading, spacing: 1) {
              HStack(spacing: 6) {
                Text(scope.title)
                  .font(.system(size: 13, weight: scope.isSensitive ? .semibold : .regular))
                Text(verbatim: scope.rawValue)
                  .font(.caption.monospaced())
                  .foregroundStyle(scope.isSensitive ? Ink.warning : Ink.sub)
              }
              Text(scope.impact)
                .font(.caption)
                .foregroundStyle(Ink.sub)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
          .toggleStyle(.checkbox)
        }
      }

      HStack(spacing: 12) {
        Stepper(
          "根任务预算：\(budget) 个（1–16）",
          value: $budget,
          in: 1...16
        )
        .frame(maxWidth: 280, alignment: .leading)
        Spacer()
      }

      if selectedScopes.contains(.project) {
        VStack(alignment: .leading, spacing: 6) {
          Text("可选仓库目录（最多一个，仅用于项目协作）")
            .font(.callout.weight(.medium))
          HStack(spacing: 8) {
            Text(verbatim: repo.isEmpty ? "未选择（仅文本协作）" : repo)
              .font(.system(size: 12, design: repo.isEmpty ? .default : .monospaced))
              .foregroundStyle(repo.isEmpty ? Ink.sub : Ink.text)
              .lineLimit(2)
              .truncationMode(.middle)
              .textSelection(.enabled)
            Spacer()
            Button("选择仓库…") { chooseRepo() }
              .buttonStyle(QuietButton(hot: true))
            if !repo.isEmpty {
              Button("清除") { repo = "" }
                .buttonStyle(QuietButton())
            }
          }
          Text("影响说明：仅将所选单一仓库路径作为本次连接的授权范围用于项目预览与协作参考；不授予任意路径读写、终端执行或自动外发权限。")
            .font(.caption)
            .foregroundStyle(Ink.sub)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      HStack {
        if selectedBotIds.isEmpty && !selectedScopes.contains(.create) && !selectedScopes.isEmpty {
          Text("未选择 Bot，本次连接不会获得现有 Bot 操作范围。")
            .font(.caption)
            .foregroundStyle(Ink.warning)
        }
        Spacer()
        Button("允许本次连接…") {
          confirmAllow = true
        }
        .buttonStyle(QuietButton(prominent: true))
        .disabled(!canPrepareAllow)
      }
    }
  }

  private var sessionsSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("连接与会话（\(management.sessions.count)）")
        .font(.subheadline.weight(.semibold))
      ForEach(management.sessions) { session in
        let active = session.rawBool("active")
        let expiry = formatExpiry(session)
        let botIds = session["botIds"]
          .split(separator: ",")
          .map { id in
            let key = String(id).trimmed
            let name = selectableBots.first(where: { $0.id == key })?["name"] ?? ""
            return name.isEmpty ? key : name + " · " + String(key.suffix(8))
          }
        let repoName = session["repo"].trimmed
        let remaining = active ? String(session.count("remaining")) : ""
        let meta = [
          botIds.isEmpty ? (active ? "Bot: 无" : "") : "Bot: " + botIds.joined(separator: "、"),
          repoName.isEmpty ? "" : "仓库: " + repoName,
          remaining.isEmpty ? "" : "剩余预算: \(remaining)",
        ].filter { !$0.isEmpty }
        HStack(alignment: .top, spacing: 10) {
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Text(active ? "授权有效" : "请在 Agent 查询 sine.status")
                .font(.system(size: 13, weight: .semibold, design: .monospaced))
              Text(active ? "已连接" : "等待确认")
                .font(.caption)
                .foregroundStyle(active ? Ink.green : Ink.warning)
            }
            Text(verbatim: "ID: " + session.id)
              .font(.caption.monospaced())
              .foregroundStyle(Ink.sub)
              .textSelection(.enabled)
            Text(
              verbatim: "权限: " + session["scopes"].or("无")
                + (expiry.isEmpty ? "" : " · 到期 \(expiry)")
            )
            .font(.caption)
            .foregroundStyle(Ink.sub)
            if !meta.isEmpty {
              Text(verbatim: meta.joined(separator: " · "))
                .font(.caption)
                .foregroundStyle(Ink.sub)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
          Spacer()
          if !active && management.enabled {
            Button("选择") {
              enrollId = session.id
              enrollCode = ""
            }
            .buttonStyle(QuietButton(hot: true))
            .disabled(management.agentBusy)
          }
          Button(management.urgentControl == session.id ? "正在吊销…" : "吊销…", role: .destructive) {
            revokeTarget = session
          }
          .buttonStyle(QuietButton())
          .disabled(!model.online || !management.urgentControl.isEmpty)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
      }
    }
  }

  private var requestsSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("待确认的 Agent 请求（\(management.requests.count)）")
        .font(.subheadline.weight(.semibold))
      ForEach(management.requests) { req in
        VStack(alignment: .leading, spacing: 6) {
          Text(verbatim: req["title"].or("未命名请求"))
            .font(.system(size: 13, weight: .semibold))
          if !req["detail"].isEmpty {
            Text(verbatim: req["detail"])
              .font(.callout)
              .foregroundStyle(Ink.sub)
              .textSelection(.enabled)
              .fixedSize(horizontal: false, vertical: true)
          }
          HStack {
            Text(verbatim: "请求 ID: " + req.id)
              .font(.caption.monospaced())
              .foregroundStyle(Ink.sub)
            Spacer()
            Button("拒绝…", role: .destructive) {
              pendingRequest = RequestDecision(request: req, approve: false)
            }
            .buttonStyle(QuietButton())
            .disabled(!model.online || management.agentBusy)
            Button("同意…") {
              pendingRequest = RequestDecision(request: req, approve: true)
            }
            .buttonStyle(QuietButton(prominent: true))
            .disabled(!model.online || management.agentBusy)
          }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
      }
    }
  }
}
