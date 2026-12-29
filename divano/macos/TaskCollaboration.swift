import AppKit
import CryptoKit
import Foundation
import SwiftUI

struct TaskCollaboration: View {
  #if SINE_CHECKS
    static var inspectEditor: ((Binding<String>,Binding<Bool>,Binding<Bool>) -> Void)?
    static var builtRows = 0
  #endif
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @Environment(\.dismiss) private var dismiss

  private enum Tab: String, CaseIterable, Identifiable {
    case triggers = "触发与连线"
    case submit = "提交表单"
    case inbox = "收件与轮次"
    var id: String { rawValue }
  }

  private enum InboxFilter: String, CaseIterable, Identifiable {
    case all = "全部"
    case pending = "待接收"
    case accepted = "已接收"
    case blocked = "阻塞"
    case closed = "拒绝/撤销"
    var id: String { rawValue }
  }

  private struct TriggerConfirm: Identifiable {
    let id = UUID()
    var payload: DeskObject
    var summary: String
    let isRemove: Bool
    var stopped = 0
  }

  private struct ResolveConfirm: Identifiable {
    let id = UUID()
    let rowId: String
    let sourceShort: String
  }

  private struct RetryConfirm: Identifiable {
    let id = UUID()
    let jobId: String
  }

  private struct ReferenceRemoveConfirm: Identifiable {
    let id = UUID()
    let sourceId: String
    let targetId: String
    let sourceShort: String
    let targetShort: String
  }

  @SineState private var tab: Tab = .triggers
  @SineState private var didInit = false

  // Shared card/bot selection
  @SineState private var sourceCardId = ""
  @SineState private var targetCardId = ""
  @SineState private var targetBotId = ""
  @SineState private var inspectCardId = ""

  // Trigger configuration form
  @SineState private var useNewCard = true
  @SineState private var triggerMode = "auto"
  @SineState private var autoSubmit = false
  @SineState private var edgeLabel = ""
  @SineState private var edgeInstruction = ""
  @SineState private var editingEdgeId = ""
  @SineState private var editingRevision = 0
  @SineState private var showAllRoutes = false
  @SineState private var triggerConfirm: TriggerConfirm?

  // Task picker popover
  @SineState private var pickingSource = false
  @SineState private var pickingTarget = false
  @SineState private var pickingInspect = false

  // Submit form
  @SineState private var selectedEdgeIds: Set<String> = []
  @SineState private var formTitle = ""
  @SineState private var formGoal = ""
  @SineState private var formChecks = ""
  @SineState private var formConstraints = ""
  @SineState private var includeResult = true
  @SineState private var newWork = false
  @SineState private var project: URL?
  @SineState private var projectBase = ""
  @SineState private var projectPaths = ""
  private var allowedPaths: [String] {
    projectPaths.split(whereSeparator: \.isNewline).map { String($0).trimmed }
  }
  private var developerTargets: Bool {
    !selectedEdges.isEmpty && selectedEdges.allSatisfy { botById($0["targetBot"])?["role"] == "worker" }
  }

  // Inbox & rounds
  @SineState private var inboxFilter: InboxFilter = .all
  @SineState private var expandedRounds: Set<Int> = []
  @SineState private var expandedBodies: Set<String> = []
  @SineState private var expandedReplies: Set<String> = []
  @SineState private var resolveConfirm: ResolveConfirm?
  @SineState private var retryConfirm: RetryConfirm?
  @SineState private var referenceRemoveConfirm: ReferenceRemoveConfirm?
  @SineState private var copiedReceipt = false

  @SineState private var operation: FormOperation?
  @SineState private var reviewKeys = false
  private var canWrite: Bool {
    onlineReady && !bots.busy && !bots.formsWaiting && operation?.state != .sending && operation?.state != .syncing
  }
  @SineState private var pendingConfirmation: TriggerConfirm?
  @SineState private var notice = ""

  private var availableBots: [SineItem] {
    bots.tracks(solo: "")
  }

  private var availableActiveBots: [SineItem] {
    availableBots.filter(CardDraftChoice.isEligibleBot)
  }

  private func isBotRetired(_ botId: String) -> Bool {
    bots.isBotRetired(botId)
  }

  private var isSourceRetired: Bool {
    guard !sourceCardId.isEmpty else { return false }
    if let bot = sourceBotItem {
      return bot["status"] == "archived" || !BotChoice.providers.contains(bot["provider"])
    }
    return false
  }

  private var isTargetRetired: Bool {
    guard let bot = targetBotItem else { return !targetBotId.isEmpty && bots.loaded }
    return bot["status"] == "archived" || !BotChoice.providers.contains(bot["provider"])
  }

  private var onlineReady: Bool {
    model.online && !model.isAwaitingReconnectState && !model.isAuthorizingOrConfirming
  }

  private var sourceTask: SineItem? { findTask(sourceCardId) }
  private var targetTask: SineItem? { findTask(targetCardId) }
  private var inspectTask: SineItem? { findTask(inspectCardId) }

  private var sourceBotItem: SineItem? {
    if let task = sourceTask, !task["botId"].isEmpty {
      return botById(task["botId"])
    }
    if let live = bots.cachedJob(sourceCardId), !live["botId"].isEmpty {
      return botById(live["botId"])
    }
    return nil
  }

  private var targetBotItem: SineItem? {
    if !targetBotId.isEmpty {
      return botById(targetBotId)
    }
    if let task = targetTask, !task["botId"].isEmpty {
      return botById(task["botId"])
    }
    return nil
  }

  private var isSourceWorker: Bool {
    sourceBotItem?["role"] == "worker"
  }

  private var sourceDeliveryJobId: String {
    resolvedDeliveryJobId(for: sourceCardId)
  }

  private var activeRoutes: [SineItem] { bots.collaborationRoutes.active }

  private var sourceRoutes: [SineItem] {
    guard !sourceCardId.isEmpty else { return [] }
    return bots.collaborationRoutes.outgoing[sourceCardId] ?? []
  }

  private var displayedRoutes: [SineItem] {
    if showAllRoutes || sourceCardId.isEmpty {
      return bots.routes
    }
    return bots.collaborationRoutes.related[sourceCardId] ?? []
  }

  private var selectedEdges: [SineItem] {
    sourceRoutes.filter { selectedEdgeIds.contains($0.id) }.sorted { $0.id < $1.id }
  }

  private var pendingInboxCount: Int {
    bots.formRows.filter { $0["state"] == "pending" }.count
  }

  private var filteredRows: [SineItem] {
    bots.formRows.filter { row in
      switch inboxFilter {
      case .all: return true
      case .pending: return row["state"] == "pending"
      case .accepted: return row["state"] == "accepted"
      case .blocked: return row["state"] == "blocked"
      case .closed: return ["declined", "revoked"].contains(row["state"])
      }
    }
  }

  private var groupedRounds: [(roundNo: Int, rows: [SineItem])] {
    var buckets: [Int: [SineItem]] = [:]
    for row in filteredRows {
      let round = max(0, row.count("roundNo"))
      buckets[round, default: []].append(row)
    }
    let keys = buckets.keys.sorted { a, b in
      if a == 0 { return true }
      if b == 0 { return false }
      return a > b
    }
    return keys.map { ($0, buckets[$0] ?? []) }
  }

  private var currentSubmitSlot: String {
    submitSlot(
      jobId: sourceDeliveryJobId,
      edges: selectedEdges,
      title: formTitle.trimmed,
      goal: formGoal.trimmed,
      checks: formChecks.trimmed,
      constraints: formConstraints.trimmed,
      includeResult: includeResult,
      newWork: isSourceWorker ? false : newWork
    )
  }

  private var persistedSubmitKey: String? {
    CollabKeyStore.load(bucket: CollabKeyStore.submitBucket, slot: currentSubmitSlot)
  }

  @SineState private var selectedReference = ""
  private var matchingReferences: [SineItem] {
    guard editingEdgeId.isEmpty, !useNewCard else { return [] }
    return (bots.collaborationRoutes.related[sourceCardId] ?? []).filter {
      BotSlice.routeKind($0) == .reference && $0["sourceId"] == sourceCardId && $0["targetId"] == targetCardId
    }
  }
  private var referenceToUpgrade: SineItem? {
    let matches = matchingReferences
    if matches.count == 1 { return matches.first }
    return matches.first(where: { $0.id == selectedReference })
  }
  private var canConfigureTrigger: Bool {
    guard canWrite, !sourceCardId.isEmpty, !isSourceRetired else { return false }
    if !editingEdgeId.isEmpty {
      guard let editing = bots.collaborationRoutes.byID[editingEdgeId],
        editing.count("revision") == editingRevision,
        BotSlice.routeKind(editing) == .trigger,
        bots.canEditTriggerRoute(editing)
      else { return false }
      return !targetCardId.isEmpty || !targetBotId.isEmpty
    }
    guard !isTargetRetired else { return false }
    if useNewCard {
      return !targetBotId.isEmpty && !edgeLabel.trimmed.isEmpty
    }
    if !matchingReferences.isEmpty {
      guard let route = referenceToUpgrade, !route["sourceJobId"].isEmpty, !route["targetJobId"].isEmpty else { return false }
    }
    return !targetCardId.isEmpty && targetCardId != sourceCardId
  }

  private var canSubmitForm: Bool {
    guard canWrite, !isSourceWorker, !isSourceRetired, !sourceDeliveryJobId.isEmpty else { return false }
    guard !selectedEdges.isEmpty else { return false }
    if selectedEdges.contains(where: { isBotRetired($0["targetBot"]) }) { return false }
    if project != nil {
      guard developerTargets, !newWork, [40,64].contains(projectBase.trimmed.count),
            projectBase.trimmed.allSatisfy(\.isHexDigit), (1...8).contains(allowedPaths.count) else { return false }
    }
    if formTitle.trimmed.isEmpty || formGoal.trimmed.isEmpty { return false }
    return true
  }

  var body: some View {
    VStack(spacing: 0) {
      headerBar
      Divider()
      tabBar
      Divider()
      statusBanners
      if bots.formsWaiting && operation?.state != .syncing {
        HStack {
          Text("上次请求已提交，等待核对最新状态。")
          Button("重新核对") { bots.send(model,"refresh") }.disabled(!onlineReady || bots.busy)
        }
      }
      pendingRequests
      ScrollViewReader { proxy in
        ScrollView {
          VStack(alignment: .leading, spacing: 14) {
            switch tab {
            case .triggers:
              triggersTab
            case .submit:
              submitTab
            case .inbox:
              inboxTab
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(16)
        }
        .task {
          guard let anchor = bots.wireAnchor else { return }
          bots.wireAnchor = nil
          guard bots.collaborationRoutes.byID[anchor] != nil else {
            notice = "原连线已不可用，请核对当前列表。"
            return
          }
          tab = .triggers
          if !displayedRoutes.contains(where: { $0.id == anchor }) { showAllRoutes = true }
          await Task.yield()
          guard !Task.isCancelled, bots.collaborationOpen, tab == .triggers else { return }
          proxy.scrollTo(anchor, anchor: .center)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .frame(
      minWidth: 520, idealWidth: 640, maxWidth: 760,
      minHeight: 460, idealHeight: 620, maxHeight: 740
    )
    .background(Ink.page)
    .foregroundStyle(Ink.text)
    .font(.system(size: 13))
    .tint(StudioInk.accent)
    .onAppear {
      applyPrefillIfNeeded()
      #if SINE_CHECKS
        Self.inspectEditor?($edgeLabel,$useNewCard,$showAllRoutes)
      #endif
    }
    .onChange(of: bots.formInspectSeq) { _, _ in syncExternalInspect() }
    .onChange(of: bots.formSource) { _, _ in syncExternalPrefill() }
    .onChange(of: bots.formTarget) { _, _ in syncExternalPrefill() }
    .onChange(of: bots.formBot) { _, _ in syncExternalPrefill() }
    .onChange(of: sourceCardId) { _, _ in
      project = nil
      projectPaths = ""
      projectBase = ""
      if isSourceWorker { newWork = false }
      let valid = Set(sourceRoutes.map(\.id))
      selectedEdgeIds = selectedEdgeIds.intersection(valid)
      if selectedEdgeIds.isEmpty, let first = sourceRoutes.first {
        selectedEdgeIds.insert(first.id)
      }
    }
    .onChange(of: operation?.state) { _, _ in handleOperation() }
    .onChange(of: bots.formRows.map(\.roundRowKey)) { _, _ in
      seedExpandedRoundsIfNeeded()
    }
    .onChange(of: inspectCardId) { oldId, newId in
      guard oldId != newId else { return }
      if !expandedRounds.isEmpty { expandedRounds.removeAll() }
      if !expandedBodies.isEmpty { expandedBodies.removeAll() }
      if !expandedReplies.isEmpty { expandedReplies.removeAll() }
      if resolveConfirm != nil { resolveConfirm = nil }
      if retryConfirm != nil { retryConfirm = nil }
      if bots.formRoundsCardId != newId {
        bots.clearRounds(cardId: newId)
      }
    }
    .confirmationDialog(
      triggerConfirm?.isRemove == true ? "移除触发连线？" : "确认触发与自动提交设置？",
      isPresented: Binding(
        get: { triggerConfirm != nil },
        set: { if !$0 { triggerConfirm = nil } }
      ),
      titleVisibility: .visible,
      presenting: triggerConfirm
    ) { item in
      Button(
        item.stopped > 0 ? (item.isRemove ? "断开" : "保存") + "并停止 \(item.stopped) 项任务" : (item.isRemove ? "确认移除" : "确认保存"),
        role: item.isRemove || item.stopped > 0 ? .destructive : nil
      ) {
        sendTrigger(item.payload)
      }
      Button("取消", role: .cancel) {}
    } message: { item in
      Text(verbatim: item.summary)
    }
    .confirmationDialog(
      "拒绝该条协作投递？",
      isPresented: Binding(
        get: { resolveConfirm != nil },
        set: { if !$0 { resolveConfirm = nil } }
      ),
      titleVisibility: .visible,
      presenting: resolveConfirm
    ) { item in
      Button("确认拒绝", role: .destructive) {
        sendResolve(id: item.rowId, accept: false)
      }
      Button("取消", role: .cancel) {}
    } message: { item in
      Text(verbatim: "来自 \(item.sourceShort.or("上游任务")) 的投递将被标记为已拒绝。")
    }
    .confirmationDialog(
      "重试此协作任务？",
      isPresented: Binding(
        get: { retryConfirm != nil },
        set: { if !$0 { retryConfirm = nil } }
      ),
      titleVisibility: .visible,
      presenting: retryConfirm
    ) { item in
      Button("确认重试") {
        sendRetry(jobId: item.jobId)
      }
      Button("取消", role: .cancel) {}
    } message: { _ in
      Text("重试会沿用幂等键提交，仍受权限、白名单与额度约束。")
    }
    .confirmationDialog(
      "解除普通引用？",
      isPresented: Binding(
        get: { referenceRemoveConfirm != nil },
        set: { if !$0 { referenceRemoveConfirm = nil } }
      ),
      titleVisibility: .visible,
      presenting: referenceRemoveConfirm
    ) { item in
      Button("确认解除引用", role: .destructive) {
        sendUnlinkReference(sourceId: item.sourceId, targetId: item.targetId)
      }
      Button("取消", role: .cancel) {}
    } message: { item in
      Text(verbatim: "将解除 \(item.sourceShort.or(shortIdTail(item.sourceId))) → \(item.targetShort.or(shortIdTail(item.targetId))) 的摘要引用，不会删除历史任务。")
    }
  }

  // MARK: - Header & Tabs

  private var headerBar: some View {
    HStack(spacing: 10) {
      Image(systemName: "arrow.triangle.branch")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(StudioInk.accent)
      VStack(alignment: .leading, spacing: 1) {
        Text("任务协作")
          .font(.system(size: 15, weight: .semibold))
        Text("配置触发路由、提交协作表单及处理收件轮次")
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
          .lineLimit(1)
      }
      Spacer(minLength: 8)
      if bots.busy {
        ProgressView().controlSize(.small)
      }
      LockedDelivery()
        .foregroundStyle(Ink.sub)
        .fixedSize()
      Button("关闭") { dismiss() }
        .buttonStyle(QuietButton(pad: 10))
        .keyboardShortcut(.cancelAction)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .background(Ink.page)
  }

  private var tabBar: some View {
    HStack(spacing: 6) {
      ForEach(Tab.allCases) { item in
        let selected = tab == item
        let badge = item == .inbox ? pendingInboxCount : (item == .triggers ? activeRoutes.count : 0)
        Button {
          tab = item
          if item == .inbox && !inspectCardId.isEmpty && (bots.formRoundsCardId != inspectCardId || bots.formRows.isEmpty) {
            loadRounds(cardId: inspectCardId, offset: 0)
          }
        } label: {
          HStack(spacing: 5) {
            Text(item.rawValue)
              .font(.system(size: 12, weight: selected ? .semibold : .medium))
            if badge > 0 {
              Text("\(badge)")
                .font(.system(size: 10, weight: .semibold).monospacedDigit())
                .foregroundStyle(item == .inbox ? Ink.warning : Ink.sub)
                .padding(.horizontal, 5)
                .frame(height: 16)
                .background(
                  (item == .inbox ? Ink.warning : Ink.sub).opacity(0.14),
                  in: Capsule()
                )
            }
          }
          .padding(.horizontal, 10)
          .frame(height: 28)
          .foregroundStyle(selected ? Ink.text : Ink.sub)
          .background(
            selected ? Ink.chip : .clear,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
              .stroke(selected ? Ink.border : .clear, lineWidth: 1)
          )
        }
        .buttonStyle(.plain)
      }
      Spacer(minLength: 4)
      Button {
        bots.searchFocus += 1
      } label: {
        Label("工作台搜索", systemImage: "magnifyingglass")
          .font(.system(size: 11))
      }
      .buttonStyle(QuietButton(pad: 6))
      .help("聚焦工作台主搜索框")
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 8)
    .background(Ink.sidebar.opacity(0.6))
  }

  @ViewBuilder
  private var statusBanners: some View {
    if !model.online || model.isAwaitingReconnectState {
      HStack(spacing: 8) {
        Image(systemName: "wifi.slash")
        Text("连接已中断或正在同步，暂不可提交变更。已填写内容与幂等键已保留。")
          .lineLimit(2)
      }
      .font(.system(size: 12))
      .foregroundStyle(Ink.warning)
      .padding(.horizontal, 14)
      .padding(.vertical, 8)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Ink.warning.opacity(0.08))
    }
    if !bots.issue.isEmpty {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: "exclamationmark.triangle")
        Text(verbatim: bots.issue)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      }
      .font(.system(size: 12))
      .foregroundStyle(Ink.warning)
      .padding(.horizontal, 14)
      .padding(.vertical, 8)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Ink.warning.opacity(0.08))
    }
    if !notice.isEmpty {
      HStack {
        Text(verbatim: notice)
        if operation?.state == .unknown || operation?.state == .syncing {
          Button("重新核对") { bots.send(model, "refresh") }
        }
      }.padding(.horizontal,14).padding(.vertical,6)
    }
    if let operation, operation.state == .saved, !operation.result.isEmpty {
      HStack(spacing: 8) {
        Image(systemName: "checkmark.circle.fill")
          .foregroundStyle(StudioInk.accent)
        Text(verbatim: "回执：" + operation.result)
          .font(StudioInk.label)
          .textSelection(.enabled)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 4)
        Button {
          copyToPasteboard(operation.result)
          copiedReceipt = true
          DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copiedReceipt = false }
        } label: {
          Label(copiedReceipt ? "已复制" : "复制", systemImage: copiedReceipt ? "checkmark" : "doc.on.doc")
            .font(.system(size: 11))
        }
        .buttonStyle(QuietButton(pad: 5))
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 7)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(StudioInk.accent.opacity(0.09))
    }
  }

  // MARK: - Tab 1: Triggers & Routes

  private var triggersTab: some View {
    VStack(alignment: .leading, spacing: 14) {
      if let inspected = bots.inspectedRoute {
        inspectedRouteCard(inspected)
      }

      sectionCard(title: editingEdgeId.isEmpty ? "新建触发连线" : "编辑触发连线") {
        if !editingEdgeId.isEmpty {
          VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
              Text(verbatim: "正在编辑边 \(shortIdTail(editingEdgeId)) · rev \(editingRevision)")
                .font(StudioInk.label)
                .foregroundStyle(StudioInk.accent)
              Spacer()
              Button("取消编辑") { resetTriggerEditor() }
                .buttonStyle(.plain)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Ink.sub)
            }
            if let live = bots.collaborationRoutes.byID[editingEdgeId], BotSlice.routeKind(live) == .trigger {
              if live.count("revision") != editingRevision {
                Text("连线已变更，已保留当前编辑。").foregroundStyle(Ink.warning)
                Button("载入最新版本，放弃当前编辑") { loadRouteForEdit(live) }
              }
            } else { Text("连线已撤销或暂不可用。").foregroundStyle(Ink.warning) }
            Text("编辑原边已锁定两端；如需改接其他目标，请移除原边后新建替换连线。")
              .font(.system(size: 11))
              .foregroundStyle(Ink.sub)
          }
        }

        if isSourceRetired {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "hand.raised.fill")
            Text("来源已停用，禁止新增投递或创建/编辑触发连线；仍可查看历史或移除旧连线。")
              .fixedSize(horizontal: false, vertical: true)
          }
          .font(.system(size: 11.5))
          .foregroundStyle(Ink.warning)
          .padding(8)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Ink.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 7))
        }

        // Source card selector (locked when editing an existing edge)
        fieldRow("上游任务") {
          cardSelectorButton(
            cardId: sourceCardId,
            placeholder: "选择上游任务卡",
            isPresented: $pickingSource,
            blockRetired: true
          ) { task in
            sourceCardId = task.id
            if targetCardId == task.id { targetCardId = "" }
          }
          .disabled(!editingEdgeId.isEmpty)
        }

        if !sourceCardId.isEmpty {
          HStack(spacing: 6) {
            Text(verbatim: sourceDeliveryJobId.isEmpty ? "投递 jobId：暂无可执行作业" : "投递 jobId：" + shortIdTail(sourceDeliveryJobId, limit: 18))
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(Ink.sub)
              .lineLimit(1)
              .truncationMode(.middle)
            if isSourceRetired {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "hand.raised.fill")
            Text("来源已停用，禁止新增投递。")
              .fixedSize(horizontal: false, vertical: true)
          }
          .font(.system(size: 12))
          .foregroundStyle(Ink.warning)
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Ink.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        }

        if isSourceWorker {
              roleTag("Worker · 只接收/转交终稿", warning: true)
            }
          }
        }

        Divider().opacity(0.6)

        // Target mode: existing card vs new card on bot
        Picker("目标方式", selection: $useNewCard) {
          Text("目标 Bot（新卡）").tag(true)
          Text("已有下游任务卡").tag(false)
        }
        .pickerStyle(.segmented)
        .disabled(!editingEdgeId.isEmpty)

        if useNewCard {
          fieldRow("目标 Bot") {
            Picker("目标 Bot", selection: $targetBotId) {
              Text("请选择目标 Bot").tag("")
              ForEach(availableActiveBots) { bot in
                Text(verbatim: botPickerLabel(bot)).tag(bot.id)
              }
              if !targetBotId.isEmpty,
                !availableActiveBots.contains(where: { $0.id == targetBotId }),
                let retired = botById(targetBotId)
              {
                Text(verbatim: botPickerLabel(retired) + "（来源已停用）").tag(retired.id)
              }
            }
            .labelsHidden()
            .pickerStyle(.menu)
            .frame(maxWidth: .infinity, alignment: .leading)
            .disabled(!editingEdgeId.isEmpty)
          }
          fieldRow("连线标签") {
            TextField("例如：代码审查 / 汇总", text: $edgeLabel)
              .sineField()
          }
          if botById(targetBotId)?["role"] == "worker" {
            HStack {
              Button("填入开发交付要求") {
                edgeInstruction = "仅根据已授权的材料开发。先核对基线提交、允许的相对路径和验收要求。材料不足时列出缺项。材料充分时只输出一份可应用的 Git 统一补丁，从 diff --git 开始，禁止执行命令。"
              }
              .disabled(!edgeInstruction.trimmed.isEmpty)
              Text("上游表单需附基线、范围及必要源码片段。")
                .font(.caption).foregroundStyle(Ink.sub)
            }
          }
          fieldRow("触发说明") {
            TextField("投递给目标新卡的说明或约束", text: $edgeInstruction, axis: .vertical)
              .lineLimit(2...4)
              .sineField()
          }
        } else {
          fieldRow("下游任务") {
            cardSelectorButton(
              cardId: targetCardId,
              placeholder: "选择下游任务卡",
              isPresented: $pickingTarget,
              blockRetired: true
            ) { task in
              targetCardId = task.id
              if !task["botId"].isEmpty {
                targetBotId = task["botId"]
              }
            }
            .disabled(!editingEdgeId.isEmpty)
          }
        }

        Divider().opacity(0.6)

        // Trigger mode & autoSubmit
        HStack(spacing: 12) {
          Text("触发模式")
            .font(.system(size: 12))
            .foregroundStyle(Ink.sub)
            .frame(width: 64, alignment: .leading)
          Picker("触发模式", selection: $triggerMode) {
            Text("手动接收").tag("manual")
            Text("自动触发").tag("auto")
          }
          .pickerStyle(.segmented)
          .frame(maxWidth: 220)
          Spacer(minLength: 0)
        }

        HStack(alignment: .top, spacing: 8) {
          Toggle(isOn: $autoSubmit) {
            VStack(alignment: .leading, spacing: 2) {
              Text("自动提交")
                .font(.system(size: 12.5, weight: .medium))
              Text("开启后上游完成时自动创建待投递表单，仍受目标 ARM、白名单、额度与 L3 审批约束。")
                .font(.system(size: 11))
                .foregroundStyle(Ink.sub)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
          .toggleStyle(.switch)
          .controlSize(.small)
        }

        if let bot = targetBotItem {
          targetBotGuardCard(bot)
        }

        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) {
            Spacer(minLength: 0)
            triggerButtons
          }
          VStack(alignment: .trailing, spacing: 6) {
            triggerButtons
          }
        }
      }

      sectionCard(title: "现有触发连线") {
        HStack {
          Text(verbatim: showAllRoutes || sourceCardId.isEmpty ? "共 \(displayedRoutes.count) 条" : "当前卡相关 \(displayedRoutes.count) 条")
            .font(.system(size: 11))
            .foregroundStyle(Ink.sub)
          Spacer()
          Toggle("显示全部", isOn: $showAllRoutes)
            .toggleStyle(.checkbox)
            .controlSize(.small)
            .font(.system(size: 11))
        }

        if displayedRoutes.isEmpty {
          Text("暂无已配置的触发连线。")
            .font(.system(size: 12))
            .foregroundStyle(Ink.sub)
            .padding(.vertical, 6)
        } else {
          LazyVStack(spacing: 8) {
            ForEach(displayedRoutes) { route in
              routeRow(route)
            }
          }
        }
      }
    }
  }

  @ViewBuilder
  private var triggerButtons: some View {
    if matchingReferences.count > 1 {
      Picker("升级引用", selection: $selectedReference) {
        Text("选择轮次").tag("")
        ForEach(matchingReferences) { route in
          Text(route["sourceShort"] + " → " + route["targetShort"]).tag(route.id)
        }
      }
    }
    if !editingEdgeId.isEmpty {
      Button("移除连线…") {
        let payload = buildTriggerPayload(mode: "remove")
        review(TriggerConfirm(
          payload: payload,
          summary: "将移除边 \(shortIdTail(editingEdgeId))（rev \(editingRevision)），后续不会再沿此连线投递。",
          isRemove: true
        ))
      }
      .buttonStyle(QuietButton(pad: 10))
      .disabled(!canWrite)
    }
    Button {
      let payload = buildTriggerPayload(mode: triggerMode)
      review(TriggerConfirm(
        payload: payload,
        summary: triggerConfirmSummary(),
        isRemove: false
      ))
    } label: {
      Text(editingEdgeId.isEmpty ? "保存触发连线" : "更新连线设置")
    }
    .buttonStyle(QuietButton(prominent: true, pad: 12))
    .disabled(!canConfigureTrigger)
  }

  private func targetBotGuardCard(_ bot: SineItem) -> some View {
    let armed = bot.count("armed") == 1
    let fanout = bot.count("fanout")
    let whitelistItems = whitelistSummary(for: bot)
    let quotaItems = quotaSummary(for: bot, fanout: fanout)
    return VStack(alignment: .leading, spacing: 8) {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) {
          armBadge(armed: armed)
          Text(verbatim: bot["name"].or(bot.id))
            .font(.system(size: 12, weight: .semibold))
            .lineLimit(1)
          if bot["role"] == "worker" {
            roleTag("Worker", warning: false)
          }
          Spacer(minLength: 4)
          TrackArm(model: model, bots: bots, bot: bot, compact: true)
        }
        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 8) {
            armBadge(armed: armed)
            Text(verbatim: bot["name"].or(bot.id))
              .font(.system(size: 12, weight: .semibold))
              .lineLimit(1)
          }
          TrackArm(model: model, bots: bots, bot: bot, compact: true)
        }
      }

      if triggerMode == "auto" && !armed {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Image(systemName: "exclamationmark.triangle")
          Text("目标 Bot 当前 ARM 已关闭，即使保存为自动触发也不会自动执行，请先开启目标 Bot 的自动触发。")
            .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: 11))
        .foregroundStyle(Ink.warning)
      }

      VStack(alignment: .leading, spacing: 4) {
        guardInfoRow(label: "权限级别", value: bot.trackGate.title + " · 外发必审 (L3)")
        guardInfoRow(label: "白名单", value: whitelistItems)
        guardInfoRow(label: "额度限制", value: quotaItems)
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.page, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke((triggerMode == "auto" && !armed) ? Ink.warning.opacity(0.6) : Ink.border, lineWidth: 1)
    )
  }

  @ViewBuilder
  private func inspectedRouteCard(_ inspected: BotSlice.InspectedRoute) -> some View {
    let live = inspected.edgeId.isEmpty ? nil : bots.collaborationRoutes.byID[inspected.edgeId]
    let isMissingOrRevoked = inspected.kind == .revoked
      || (bots.loaded && !inspected.edgeId.isEmpty && live == nil)
      || (live.map { BotSlice.routeKind($0) == .revoked } == true)
    let revMismatch = !isMissingOrRevoked && (live.map { $0.count("revision") != inspected.revision } ?? false)
    let fromLabel = inspected.sourceShort.or(shortIdTail(inspected.sourceId))
    let targetBot = botById(live?["targetBot"] ?? inspected.targetBot)
    let toLabel = inspected.targetShort.or(
      inspected.targetId.isEmpty
        ? (targetBot?["name"].or("新卡") ?? "新卡")
        : shortIdTail(inspected.targetId)
    )
    let targetArmed = targetBot?.count("armed") == 1
    let autoSub = (live?.count("autoSubmit") == 1 || live?.flag("autoSubmit") == true)
      || (live == nil && inspected.autoSubmit)
    let modeValue = live?["mode"] ?? inspected.mode
    let isAuto = modeValue == "auto"
    let sourceRetired = isBotRetired(live?["sourceBot"] ?? inspected.sourceBot)
    let canEdit = !isMissingOrRevoked && !revMismatch && (live.map { bots.canEditTriggerRoute($0) } ?? false)
    let canonicalTarget = bots.canonicalCardId(inspected.targetId)
    let roundsLoadedForTarget = !canonicalTarget.isEmpty && bots.formRoundsCardId == canonicalTarget
    let latestDelivery = roundsLoadedForTarget
      ? bots.formRows.first(where: {
        (!inspected.sourceShort.isEmpty && $0["sourceShort"] == inspected.sourceShort)
          || (!inspected.sourceId.isEmpty && $0["sourceId"] == inspected.sourceId)
      })
      : nil

    sectionCard(title: "当前选中连线") {
      HStack(spacing: 6) {
        Text(verbatim: fromLabel)
          .font(StudioInk.label)
        Image(systemName: "arrow.right")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(Ink.sub)
        Text(verbatim: toLabel)
          .font(StudioInk.label)
          .lineLimit(1)
        Spacer(minLength: 4)
        if !inspected.edgeId.isEmpty {
          Text(verbatim: "\(shortIdTail(inspected.edgeId)) · rev \(inspected.revision)")
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(Ink.sub)
        }
      }

      if isMissingOrRevoked {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Image(systemName: "exclamationmark.triangle.fill")
          Text("此连线已失效或已撤销，不可编辑或投递。")
            .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: 12))
        .foregroundStyle(Ink.warning)
      } else if revMismatch, let live {
        HStack(spacing: 8) {
          Image(systemName: "arrow.triangle.2.circlepath")
            .foregroundStyle(Ink.warning)
          Text(verbatim: "连线版本已变化（请求 rev \(inspected.revision) · 当前 rev \(live.count("revision"))），请核对后再操作。")
            .font(.system(size: 11.5))
            .foregroundStyle(Ink.warning)
            .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 4)
          Button("采用最新版本") {
            bots.inspectRoute(model, route: live, action: .inspect)
          }
          .buttonStyle(QuietButton(hot: true, pad: 6))
        }
      } else {
        VStack(alignment: .leading, spacing: 4) {
          guardInfoRow(
            label: "自动提交",
            value: (autoSub ? "开启" : "关闭") + "（由 auto_submit 控制上游完成时是否自动创建待投递表单）"
          )
          guardInfoRow(
            label: "接收方式",
            value: (isAuto ? "自动触发" : "手动接收") + " · 目标 ARM " + (targetArmed ? "已开启" : "已关闭（会进入待接收，不会自动执行）")
          )
          guardInfoRow(
            label: "约束说明",
            value: "外发仍须 L3 审批。新增连线默认处理未来提交，补投过去结果需单独发起。查看连线不会改变 ARM。"
          )
          if sourceRetired {
            guardInfoRow(label: "来源状态", value: "来源已停用，禁止新增投递；仍可查看历史或断开连线。")
          }
        }

        Divider().opacity(0.6)

        if bots.formRoundsLoading && roundsLoadedForTarget {
          HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            Text("正在载入最近投递与阻塞原因…")
              .font(.system(size: 11.5))
              .foregroundStyle(Ink.sub)
          }
        } else if let latestDelivery {
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Text("最近投递")
                .font(.system(size: 11))
                .foregroundStyle(Ink.sub)
              statusBadge(deliveryStateLabel(latestDelivery["state"]), tint: deliveryStateTint(latestDelivery["state"]))
              if !latestDelivery["status"].isEmpty {
                Text(verbatim: jobStatusText(latestDelivery["status"]))
                  .font(.system(size: 11))
                  .foregroundStyle(Ink.sub)
              }
            }
            if !latestDelivery["reason"].isEmpty {
              Text(verbatim: "阻塞/说明：" + latestDelivery["reason"])
                .font(.system(size: 11))
                .foregroundStyle(latestDelivery["state"] == "blocked" ? Ink.warning : Ink.sub)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        } else {
          Text("暂无该边投递记录（空收件卡也可查看配置）。")
            .font(.system(size: 11.5))
            .foregroundStyle(Ink.sub)
        }

        if let live {
          HStack(spacing: 8) {
            Spacer(minLength: 0)
            Button("查看轮次") {
              inspectCardId = !canonicalTarget.isEmpty ? canonicalTarget : bots.canonicalCardId(live["sourceId"])
              tab = .inbox
              if !inspectCardId.isEmpty { loadRounds(cardId: inspectCardId, offset: 0) }
            }
            .buttonStyle(QuietButton(pad: 7))
            Button("编辑") {
              loadRouteForEdit(live)
            }
            .buttonStyle(QuietButton(hot: editingEdgeId == live.id, pad: 7))
            .disabled(!canWrite || !canEdit)
            Button("断开…") {
              review(makeRemoveConfirm(for: live))
            }
            .buttonStyle(QuietButton(pad: 7))
            .disabled(!canWrite)
          }
        }
      }
    }
  }

  private func routeRow(_ route: SineItem) -> some View {
    #if SINE_CHECKS
      Self.builtRows += 1
    #endif
    let kind = BotSlice.routeKind(route)
    let isProject = kind == .project
    let isRemoved = kind == .revoked
    let isReference = kind == .reference
    let isTrigger = kind == .trigger
    let autoSub = isTrigger && (route.count("autoSubmit") == 1 || route.flag("autoSubmit"))
    let pending = isTrigger ? (route.count("pending") > 0 ? route.count("pending") : (Int(route["pending"]) ?? 0)) : 0
    let isEditing = isTrigger && editingEdgeId == route.id
    let isInspected = bots.inspectedRoute?.edgeId == route.id
    let targetBot = botById(route["targetBot"])
    let targetArmed = targetBot?.count("armed") == 1
    let canEdit = isTrigger && bots.canEditTriggerRoute(route)

    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Text(verbatim: route["sourceShort"].or(shortIdTail(route["sourceId"])))
          .font(StudioInk.label)
        Image(systemName: "arrow.right")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(Ink.sub)
        Text(
          verbatim: route["targetShort"].isEmpty
            ? (targetBot?["name"].or(shortIdTail(route["targetBot"])) ?? "新卡")
            : route["targetShort"]
        )
        .font(StudioInk.label)
        .lineLimit(1)
        Spacer(minLength: 4)
        statusBadge(
          isProject
            ? "项目边"
            : (isRemoved
              ? "已失效"
              : (isReference ? "普通引用" : (route["mode"] == "auto" ? "自动触发" : "手动接收"))),
          tint: isProject ? .blue : (isTrigger && route["mode"] == "auto" ? StudioInk.accent : Ink.sub)
        )
        if autoSub {
          statusBadge("自动提交", tint: Ink.warning)
        }
        if pending > 0 {
          statusBadge("待处理 \(pending)", tint: Ink.warning)
        }
      }

      HStack(spacing: 8) {
        if isProject {
          Text("由总控 Coordinator 管理，不可普通编辑或手动提交。")
            .font(.system(size: 11))
            .foregroundStyle(Ink.sub)
          Spacer(minLength: 4)
          Button("打开项目…") {
            bots.openProject(model, root: route["projectId"], anchor: route.id, step: .edge(route.id))
          }
          .buttonStyle(QuietButton(pad: 5))
        } else if isRemoved {
          Text(verbatim: "rev \(route.count("revision")) · 此连线已撤销或失效")
            .font(.system(size: 11))
            .foregroundStyle(Ink.sub)
          Spacer(minLength: 4)
        } else if isReference {
          Text("仅引用摘要 · 不自动执行")
            .font(.system(size: 11))
            .foregroundStyle(Ink.sub)
          Spacer(minLength: 4)
          if !route["targetId"].isEmpty {
            Button("查看目标历史") {
              bots.inspectRoute(model, route: route)
              dismiss()
            }
            .buttonStyle(QuietButton(pad: 5))
          }
          Button("解除引用…") {
            referenceRemoveConfirm = ReferenceRemoveConfirm(
              sourceId: route["sourceJobId"],
              targetId: route["targetJobId"],
              sourceShort: route["sourceShort"],
              targetShort: route["targetShort"]
            )
          }
          .buttonStyle(QuietButton(pad: 5))
          .disabled(!canWrite || route["sourceJobId"].isEmpty || route["targetJobId"].isEmpty)
        } else {
          Text(
            verbatim: [
              "rev \(route.count("revision"))",
              routeStatusLabel(route["status"]),
              targetBot != nil ? (targetArmed ? "目标ARM开" : "目标ARM关(待接收)") : "",
            ].filter { !$0.isEmpty }.joined(separator: " · ")
          )
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
          Spacer(minLength: 4)
          Button("查看轮次") {
            let t = bots.canonicalCardId(route["targetId"])
            let s = bots.canonicalCardId(route["sourceId"])
            inspectCardId = !t.isEmpty ? t : s
            tab = .inbox
            if !inspectCardId.isEmpty { loadRounds(cardId: inspectCardId, offset: 0) }
          }
          .buttonStyle(QuietButton(pad: 5))
          Button("编辑") { loadRouteForEdit(route) }
            .buttonStyle(QuietButton(hot: isEditing, pad: 5))
            .disabled(!canWrite || !canEdit)
          Button("去提交") {
            sourceCardId = route["sourceId"]
            selectedEdgeIds = [route.id]
            tab = .submit
          }
          .buttonStyle(QuietButton(pad: 5))
          .disabled(!canEdit)
          Button("移除…") {
            review(makeRemoveConfirm(for: route))
          }
          .buttonStyle(QuietButton(pad: 5))
          .disabled(!canWrite)
        }
      }
    }
    .padding(9)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.page, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke((isEditing || isInspected) ? StudioInk.accent : Ink.hairline, lineWidth: (isEditing || isInspected) ? 1.5 : 1)
    )
  }

  // MARK: - Tab 2: Submit Form

  private var submitTab: some View {
    VStack(alignment: .leading, spacing: 14) {
      sectionCard(title: "来源与投递目标") {
        fieldRow("源任务卡") {
          cardSelectorButton(
            cardId: sourceCardId,
            placeholder: "选择源任务卡",
            isPresented: $pickingSource,
            blockRetired: true
          ) { task in
            sourceCardId = task.id
          }
        }

        if !sourceCardId.isEmpty {
          HStack(spacing: 8) {
            Text(verbatim: sourceDeliveryJobId.isEmpty ? "实际投递 jobId：暂无可执行作业" : "实际投递 jobId：" + sourceDeliveryJobId)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(Ink.sub)
              .lineLimit(1)
              .truncationMode(.middle)
              .textSelection(.enabled)
            Spacer(minLength: 4)
            if let task = sourceTask, !task["status"].isEmpty {
              statusBadge(BotPanel.statusLabel(task), tint: task["status"] == "completed" ? StudioInk.accent : Ink.sub)
            }
          }
        }

        if isSourceRetired {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "hand.raised.fill")
            Text("来源已停用，禁止新增投递。")
              .fixedSize(horizontal: false, vertical: true)
          }
          .font(.system(size: 12))
          .foregroundStyle(Ink.warning)
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Ink.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        }

        if isSourceWorker {
          VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Image(systemName: "hand.raised.fill")
              Text("Worker 禁止直接提交协作表单，也禁止创建新根任务。只能在任务历史中转交已验证终稿。")
                .fixedSize(horizontal: false, vertical: true)
            }
            .font(.system(size: 12))
            .foregroundStyle(Ink.warning)

            if !sourceDeliveryJobId.isEmpty {
              Button {
                bots.openFormJob(model, jobId: sourceDeliveryJobId)
                dismiss()
              } label: {
                Label("前往任务历史转交终稿", systemImage: "clock.arrow.circlepath")
              }
              .buttonStyle(QuietButton(hot: true, pad: 8))
            }
          }
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Ink.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        }

        Divider().opacity(0.6)

        VStack(alignment: .leading, spacing: 6) {
          HStack {
            Text("目标路由（可多选）")
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(Ink.sub)
            Spacer()
            if !sourceRoutes.isEmpty {
              Button(selectedEdgeIds.count == sourceRoutes.count ? "清空选择" : "全选") {
                if selectedEdgeIds.count == sourceRoutes.count {
                  selectedEdgeIds.removeAll()
                } else {
                  selectedEdgeIds = Set(sourceRoutes.map(\.id))
                }
              }
              .buttonStyle(.plain)
              .font(.system(size: 11))
              .foregroundStyle(StudioInk.accent)
            }
          }

          if sourceRoutes.isEmpty {
            HStack(spacing: 8) {
              Text("当前源任务卡还没有可用触发路由。")
                .font(.system(size: 12))
                .foregroundStyle(Ink.sub)
              Spacer(minLength: 4)
              Button("去配置连线") { tab = .triggers }
                .buttonStyle(QuietButton(hot: true, pad: 6))
            }
            .padding(8)
            .background(Ink.page, in: RoundedRectangle(cornerRadius: 8))
          } else {
            VStack(spacing: 6) {
              ForEach(sourceRoutes) { route in
                let checked = selectedEdgeIds.contains(route.id)
                let botName = botById(route["targetBot"])?["name"] ?? route["targetBot"]
                Button {
                  if checked { selectedEdgeIds.remove(route.id) }
                  else { selectedEdgeIds.insert(route.id) }
                } label: {
                  HStack(spacing: 8) {
                    Image(systemName: checked ? "checkmark.square.fill" : "square")
                      .foregroundStyle(checked ? StudioInk.accent : Ink.sub)
                    Text(
                      verbatim: route["targetShort"].isEmpty
                        ? "\(botName)（新卡）"
                        : "\(route["targetShort"]) · \(botName)"
                    )
                    .font(.system(size: 12))
                    .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(verbatim: (route["mode"] == "auto" ? "自动" : "手动") + " · rev \(route.count("revision"))")
                      .font(.system(size: 11, design: .monospaced))
                      .foregroundStyle(Ink.sub)
                  }
                  .padding(.horizontal, 9)
                  .padding(.vertical, 7)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .background(Ink.page, in: RoundedRectangle(cornerRadius: 7))
                  .overlay(
                    RoundedRectangle(cornerRadius: 7)
                      .stroke(checked ? StudioInk.accent : Ink.hairline, lineWidth: 1)
                  )
                }
                .buttonStyle(.plain)
              }
            }
          }
        }
      }

      sectionCard(title: "表单内容") {
        fieldRow("标题") {
          TextField("简短任务标题", text: $formTitle)
            .sineField()
        }
        fieldRow("目标") {
          TextField("说明希望下游完成的具体目标", text: $formGoal, axis: .vertical)
            .lineLimit(2...5)
            .sineField()
        }
        fieldRow("验收项") {
          TextField("可核对的检查条件（选填）", text: $formChecks, axis: .vertical)
            .lineLimit(2...4)
            .sineField()
        }
        fieldRow("约束") {
          TextField("范围、禁区或格式要求（选填）", text: $formConstraints, axis: .vertical)
            .lineLimit(2...4)
            .sineField()
        }

        VStack(alignment: .leading, spacing: 6) {
          if developerTargets || project != nil { materialFields }
          Toggle("附带源任务结果摘要", isOn: $includeResult)
            .toggleStyle(.checkbox)
            .controlSize(.small)
            .font(.system(size: 12))
          if includeResult {
            Text("长终稿仅附节选与原文标识。超长补丁只附引用，不会截取执行。").font(.caption).foregroundStyle(Ink.sub)
          }
          Toggle("独立发起新任务（单独计算委派额度）", isOn: Binding(
            get: { isSourceWorker ? false : newWork },
            set: { if !isSourceWorker { newWork = $0 } }
          ))
          .toggleStyle(.checkbox)
          .controlSize(.small)
          .font(.system(size: 12))
          .disabled(isSourceWorker || isSourceRetired)
          if isSourceWorker {
            Text("已禁用：禁止 Worker 创建新根。")
              .font(.system(size: 11))
              .foregroundStyle(Ink.warning)
          }
        }
        .padding(.top, 2)

        if let existingKey = persistedSubmitKey {
          HStack(spacing: 6) {
            Image(systemName: "key.fill")
              .font(.system(size: 10))
            Text(verbatim: "已持久化幂等键 …\(existingKey.suffix(8))，重试将复用直至收到回执。")
              .font(.system(size: 11))
          }
          .foregroundStyle(Ink.sub)
        }

        HStack {
          Spacer()
          Button {
            submitForm()
          } label: {
            HStack(spacing: 6) {
              if bots.busy && operation?.state == .sending {
                ProgressView().controlSize(.small)
              }
              Text(persistedSubmitKey != nil ? "使用原幂等键重提" : "提交协作表单")
            }
          }
          .buttonStyle(QuietButton(prominent: true, pad: 14))
          .disabled(!canSubmitForm)
        }
      }
      .disabled(isSourceWorker || isSourceRetired)
    }
  }

  // MARK: - Tab 3: Inbox & Rounds

  private var inboxTab: some View {
    VStack(alignment: .leading, spacing: 14) {
      sectionCard(title: "查看对象") {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) {
            inspectPickerControl
            refreshRoundsButton
          }
          VStack(alignment: .leading, spacing: 6) {
            inspectPickerControl
            refreshRoundsButton
          }
        }

        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(InboxFilter.allCases) { item in
              let active = inboxFilter == item
              Button(item.rawValue) {
                inboxFilter = item
              }
              .buttonStyle(.plain)
              .font(.system(size: 11, weight: active ? .semibold : .regular))
              .foregroundStyle(active ? Ink.inverse : Ink.sub)
              .padding(.horizontal, 9)
              .frame(height: 22)
              .background(active ? StudioInk.accent : Ink.page, in: Capsule())
              .overlay(Capsule().stroke(active ? .clear : Ink.hairline, lineWidth: 1))
            }
          }
        }
      }

      let latestAttempts = latestAttemptMap(for: bots.formRows)
      if groupedRounds.isEmpty {
        VStack(spacing: 8) {
          if bots.formRoundsLoading && bots.formRows.isEmpty {
            ProgressView().controlSize(.small)
            Text("正在载入收件与轮次…")
              .font(.system(size: 12.5))
              .foregroundStyle(Ink.sub)
          } else {
            Image(systemName: "tray")
              .font(.system(size: 20))
              .foregroundStyle(Ink.sub)
            Text(bots.formRows.isEmpty ? "暂无收件或轮次记录" : "当前筛选下无记录")
              .font(.system(size: 12.5))
              .foregroundStyle(Ink.sub)
            if !inspectCardId.isEmpty && bots.formRows.isEmpty {
              Button("读取轮次") { loadRounds(cardId: inspectCardId, offset: 0) }
                .buttonStyle(QuietButton(pad: 8))
                .disabled(!onlineReady)
            }
          }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .background(Ink.chip.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
      } else {
        ForEach(groupedRounds, id: \.roundNo) { group in
          roundGroupView(roundNo: group.roundNo, rows: group.rows, latestAttempts: latestAttempts)
        }
      }

      HStack(spacing: 8) {
        Text("已载入 \(bots.formRows.count) 条记录")
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
        Spacer()
        if bots.formMore {
          Button {
            loadRounds(cardId: inspectCardId, offset: bots.formRows.count)
          } label: {
            HStack(spacing: 5) {
              if bots.formRoundsLoading { ProgressView().controlSize(.mini) }
              Text("加载更多")
            }
          }
          .buttonStyle(QuietButton(hot: true, pad: 10))
          .disabled(!onlineReady || bots.formRoundsLoading || inspectCardId.isEmpty)
        }
      }
    }
  }

  private var inspectPickerControl: some View {
    cardSelectorButton(
      cardId: inspectCardId,
      placeholder: "选择要查看收件的任务卡",
      isPresented: $pickingInspect
    ) { task in
      inspectCardId = task.id
      loadRounds(cardId: task.id, offset: 0)
    }
  }

  private var refreshRoundsButton: some View {
    Button {
      loadRounds(cardId: inspectCardId, offset: 0)
    } label: {
      Label("刷新", systemImage: "arrow.clockwise")
        .font(.system(size: 12))
    }
    .buttonStyle(QuietButton(pad: 8))
    .disabled(!onlineReady || inspectCardId.isEmpty)
  }

  private func roundGroupView(roundNo: Int, rows: [SineItem], latestAttempts: [String: Int]) -> some View {
    let isExpanded = Binding<Bool>(
      get: { expandedRounds.contains(roundNo) },
      set: { open in
        if open { expandedRounds.insert(roundNo) }
        else { expandedRounds.remove(roundNo) }
      }
    )
    let title = roundNo == 0 ? "待分配收件" : "第 \(roundNo) 轮"
    let pendingCount = rows.filter { $0["state"] == "pending" }.count
    let blockedCount = rows.filter { $0["state"] == "blocked" }.count

    return DisclosureGroup(isExpanded: isExpanded) {
      VStack(spacing: 8) {
        ForEach(rows, id: \.roundRowKey) { row in
          deliveryRowCard(row, latestAttempts: latestAttempts)
        }
      }
      .padding(.top, 8)
    } label: {
      HStack(spacing: 8) {
        Text(title)
          .font(.system(size: 12.5, weight: .semibold))
        Text("\(rows.count) 条")
          .font(.system(size: 11).monospacedDigit())
          .foregroundStyle(Ink.sub)
        if pendingCount > 0 {
          statusBadge("待接收 \(pendingCount)", tint: Ink.warning)
        }
        if blockedCount > 0 {
          statusBadge("阻塞 \(blockedCount)", tint: Ink.warning)
        }
        Spacer(minLength: 4)
      }
    }
    .padding(11)
    .background(Ink.chip, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .stroke(Ink.hairline, lineWidth: 1)
    )
  }

  private func deliveryRowCard(_ row: SineItem, latestAttempts: [String: Int]) -> some View {
    let rowKey = row.roundRowKey
    let state = row["state"]
    let attempt = row.count("attempt")
    let jobId = row["jobId"]
    let effectiveStatus = effectiveRowStatus(row)
    let isUnknown = effectiveStatus == "needs_verification"
    let bodyText = row["body"]
    let replyText = row["reply"]
    let reason = row["reason"]
    let tickets = row["tickets"]
    let bodyLong = bodyText.count > 180 || bodyText.filter { $0 == "\n" }.count > 4
    let replyLong = replyText.count > 180 || replyText.filter { $0 == "\n" }.count > 4
    let bodyExpanded = expandedBodies.contains(rowKey)
    let replyExpanded = expandedReplies.contains(rowKey)
    let retryable = isRowRetryable(row, effectiveStatus: effectiveStatus, latestAttempts: latestAttempts)
    let retryKey = jobId.isEmpty ? nil : CollabKeyStore.load(bucket: CollabKeyStore.retryBucket, slot: jobId)

    return VStack(alignment: .leading, spacing: 7) {
      HStack(spacing: 6) {
        Text(verbatim: row["sourceShort"].or("上游投递"))
          .font(StudioInk.label)
        statusBadge(deliveryStateLabel(state), tint: deliveryStateTint(state))
        if attempt > 0 {
          Text("尝试 #\(attempt)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(Ink.sub)
        }
        if !effectiveStatus.isEmpty {
          Text(verbatim: jobStatusText(effectiveStatus))
            .font(.system(size: 10.5))
            .foregroundStyle(isUnknown ? Ink.warning : Ink.sub)
        }
        Spacer(minLength: 4)
        Text(verbatim: shortIdTail(row.id, limit: 10))
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(Ink.sub.opacity(0.8))
      }

      if !row["budget"].isEmpty {
        Text(verbatim: row["budget"]).font(.caption).foregroundStyle(Ink.sub)
      }
      if !row["proofSummary"].isEmpty {
        Text(verbatim: row["proofSummary"]).font(.caption).textSelection(.enabled)
        if !row["proofJobId"].isEmpty {
          let edges = (bots.collaborationRoutes.outgoing[inspectCardId] ?? []).filter {
            $0["mode"] == "manual" &&
              botById($0["targetBot"])?["role"] == "worker"
          }
          if edges.isEmpty {
            Text("合并前可沿手动接收线递交给测试 Worker 复验。").font(.caption).foregroundStyle(Ink.sub)
          } else {
            Menu("递交同版复验…") {
              ForEach(edges) { edge in
                Button("递交给 " + edge["targetShort"] + " · 待手动接收") {
                  sendVerification(row, edge: edge)
                }
              }
            }.disabled(!canWrite)
            Text("使用独立副本，应用和检查分别审批，不调用模型、不合并。请在复验完成后再合并开发版本。")
              .font(.caption).foregroundStyle(Ink.sub)
          }
        }
      }
      if isUnknown {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
          Image(systemName: "exclamationmark.triangle")
            .font(.system(size: 11))
          Text("执行结果未知，请先核对后再决定是否重试。")
            .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: 11.5))
        .foregroundStyle(Ink.warning)
      }

      if !reason.isEmpty {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
          Image(systemName: "info.circle")
            .font(.system(size: 11))
          Text(verbatim: reason)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: 11.5))
        .foregroundStyle(state == "blocked" || state == "declined" ? Ink.warning : Ink.sub)
      }

      if !bodyText.isEmpty {
        VStack(alignment: .leading, spacing: 3) {
          Text("投递内容")
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(Ink.sub)
          Text(verbatim: bodyText)
            .font(.system(size: 12))
            .lineLimit(bodyLong && !bodyExpanded ? 4 : nil)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
          if bodyLong {
            Button(bodyExpanded ? "收起内容" : "展开全文") {
              if bodyExpanded { expandedBodies.remove(rowKey) }
              else { expandedBodies.insert(rowKey) }
            }
            .buttonStyle(.plain)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(StudioInk.accent)
          }
        }
        .padding(8)
        .background(Ink.sidebar.opacity(0.5), in: RoundedRectangle(cornerRadius: 7))
      }

      if !replyText.isEmpty {
        VStack(alignment: .leading, spacing: 3) {
          Text("执行回复")
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(Ink.sub)
          Text(verbatim: replyText)
            .font(.system(size: 12))
            .lineLimit(replyLong && !replyExpanded ? 4 : nil)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
          if replyLong {
            Button(replyExpanded ? "收起回复" : "展开回复") {
              if replyExpanded { expandedReplies.remove(rowKey) }
              else { expandedReplies.insert(rowKey) }
            }
            .buttonStyle(.plain)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(StudioInk.accent)
          }
        }
        .padding(8)
        .background(StudioInk.accent.opacity(0.05), in: RoundedRectangle(cornerRadius: 7))
      }

      if !tickets.isEmpty {
        VStack(alignment: .leading, spacing: 2) {
          Text("审批历史")
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(Ink.sub)
          Text(verbatim: tickets)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(Ink.sub)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
      }

      ViewThatFits(in: .horizontal) {
        HStack(spacing: 6) {
          rowActionButtons(
            row: row, state: state, jobId: jobId, effectiveStatus: effectiveStatus,
            isUnknown: isUnknown, retryable: retryable, retryKey: retryKey
          )
          Spacer(minLength: 0)
        }
        VStack(alignment: .leading, spacing: 6) {
          rowActionButtons(
            row: row, state: state, jobId: jobId, effectiveStatus: effectiveStatus,
            isUnknown: isUnknown, retryable: retryable, retryKey: retryKey
          )
        }
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.page, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke(state == "pending" || isUnknown ? Ink.warning.opacity(0.55) : Ink.hairline, lineWidth: 1)
    )
  }

  @ViewBuilder
  private func rowActionButtons(
    row: SineItem,
    state: String,
    jobId: String,
    effectiveStatus: String,
    isUnknown: Bool,
    retryable: Bool,
    retryKey: String?
  ) -> some View {
    if state == "pending" {
      Button("接收") {
        sendResolve(id: row.id, accept: true)
      }
      .buttonStyle(QuietButton(prominent: true, pad: 8))
      .disabled(!canWrite)

      Button("拒绝…") {
        resolveConfirm = ResolveConfirm(rowId: row.id, sourceShort: row["sourceShort"])
      }
      .buttonStyle(QuietButton(pad: 8))
      .disabled(!canWrite)
    }

    if isUnknown && !jobId.isEmpty {
      Button("先核对结果") {
        bots.openFormJob(model, jobId: jobId)
        dismiss()
      }
      .buttonStyle(QuietButton(hot: true, pad: 8))
    } else if retryable {
      Button(retryKey != nil ? "用原键重试…" : "重试…") {
        retryConfirm = RetryConfirm(jobId: jobId)
      }
      .buttonStyle(QuietButton(hot: true, pad: 8))
      .disabled(!canWrite || bots.jobBusy(jobId))
    }

    if !jobId.isEmpty {
      if row.flag("canProposePatch"), row["proofJobId"].isEmpty, effectiveStatus == "completed", row["reply"].contains("diff --git "),
        botById(inspectTask?["botId"] ?? "")?["role"] == "worker" {
        WorkerPatchButton(model: model, bots: bots, jobId: jobId).id(jobId)
      }
      Button {
        bots.openFormJob(model, jobId: jobId)
        dismiss()
      } label: {
        Label("关联审批 / 任务", systemImage: "arrow.up.right.square")
          .font(.system(size: 11.5))
      }
      .buttonStyle(QuietButton(pad: 7))
    }
  }

  // MARK: - Reusable Layout Pieces

  private func sectionCard<Content: View>(
    title: String,
    @ViewBuilder content: () -> Content
  ) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(title)
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(Ink.text)
      content()
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.chip, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .stroke(Ink.hairline, lineWidth: 1)
    )
  }

  private func fieldRow<Content: View>(
    _ label: String,
    @ViewBuilder content: () -> Content
  ) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      Text(label)
        .font(.system(size: 12))
        .foregroundStyle(Ink.sub)
        .frame(width: 64, alignment: .leading)
      content()
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private func guardInfoRow(label: String, value: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(label)
        .font(.system(size: 11))
        .foregroundStyle(Ink.sub)
        .frame(width: 56, alignment: .leading)
      Text(verbatim: value)
        .font(.system(size: 11))
        .foregroundStyle(Ink.text)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private func cardSelectorButton(
    cardId: String,
    placeholder: String,
    isPresented: Binding<Bool>,
    blockRetired: Bool = false,
    onPick: @escaping (SineItem) -> Void
  ) -> some View {
    Button {
      isPresented.wrappedValue = true
    } label: {
      HStack(spacing: 6) {
        if cardId.isEmpty {
          Text(placeholder).foregroundStyle(Ink.sub)
        } else {
          let task = findTask(cardId)
          let owner = task.flatMap { botById($0["botId"]) }
          Text(verbatim: taskLabel(task, fallbackId: cardId, botName: owner?["name"] ?? ""))
            .lineLimit(1)
            .truncationMode(.middle)
        }
        Spacer(minLength: 4)
        Image(systemName: "chevron.up.chevron.down")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(Ink.sub)
      }
      .padding(.horizontal, 9)
      .frame(height: 28)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Ink.page, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 7, style: .continuous)
          .stroke(Ink.border, lineWidth: 1)
      )
    }
    .buttonStyle(.plain)
    .popover(isPresented: isPresented, arrowEdge: .bottom) {
      CollabTaskPicker(model: model, bots: bots, blockRetired: blockRetired) { task in
        if blockRetired && isBotRetired(task["botId"]) { return }
        isPresented.wrappedValue = false
        onPick(task)
      }
    }
  }

  private func armBadge(armed: Bool) -> some View {
    HStack(spacing: 4) {
      Circle()
        .fill(armed ? StudioInk.accent : Ink.sub)
        .frame(width: 6, height: 6)
      Text(armed ? "ARM 已开" : "ARM 已关")
        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
    }
    .foregroundStyle(armed ? StudioInk.accent : Ink.sub)
    .padding(.horizontal, 7)
    .frame(height: 19)
    .background((armed ? StudioInk.accent : Ink.sub).opacity(0.12), in: Capsule())
  }

  private func roleTag(_ text: String, warning: Bool) -> some View {
    Text(verbatim: text)
      .font(.system(size: 10.5, weight: .medium))
      .foregroundStyle(warning ? Ink.warning : Ink.sub)
      .padding(.horizontal, 6)
      .frame(height: 18)
      .background((warning ? Ink.warning : Ink.sub).opacity(0.12), in: Capsule())
  }

  private func statusBadge(_ text: String, tint: Color) -> some View {
    Text(verbatim: text)
      .font(.system(size: 10.5, weight: .medium))
      .foregroundStyle(tint)
      .padding(.horizontal, 6)
      .frame(height: 18)
      .background(tint.opacity(0.13), in: Capsule())
  }

  // MARK: - Actions & Helpers

  private func applyPrefillIfNeeded() {
    guard !didInit else { return }
    didInit = true
    if !bots.formEdgeId.isEmpty {
      syncExternalInspect()
    } else {
      syncExternalPrefill()
      if bots.formSource.isEmpty && !bots.formTarget.isEmpty {
        tab = .inbox
      } else if !bots.formTarget.isEmpty || !bots.formBot.isEmpty {
        tab = .triggers
      } else if !sourceRoutes.isEmpty {
        tab = .submit
      } else if !bots.formRows.isEmpty {
        tab = .inbox
      }
      if !inspectCardId.isEmpty {
        loadRounds(cardId: inspectCardId, offset: 0)
      }
    }
    seedExpandedRoundsIfNeeded()
  }

  private func syncExternalInspect() {
    operation = nil
    notice = ""
    pendingConfirmation = nil
    triggerConfirm = nil
    syncExternalPrefill()
    guard !bots.formEdgeId.isEmpty else {
      resetTriggerEditor()
      return
    }
    let exactRoute = bots.collaborationRoutes.byID[bots.formEdgeId].flatMap {
      $0.count("revision") == bots.formEdgeRevision ? $0 : nil
    }
    switch bots.formRouteAction {
    case .rounds:
      resetTriggerEditor()
      tab = .inbox
      if !inspectCardId.isEmpty {
        loadRounds(cardId: inspectCardId, offset: 0)
      }
    case .edit:
      tab = .triggers
      if let exactRoute, BotSlice.routeKind(exactRoute) == .trigger, bots.canEditTriggerRoute(exactRoute) {
        loadRouteForEdit(exactRoute)
      } else {
        resetTriggerEditor()
      }
    case .remove:
      resetTriggerEditor()
      tab = .triggers
      if let exactRoute {
        let kind = BotSlice.routeKind(exactRoute)
        if kind == .reference {
          referenceRemoveConfirm = ReferenceRemoveConfirm(
            sourceId: exactRoute["sourceJobId"],
            targetId: exactRoute["targetJobId"],
            sourceShort: exactRoute["sourceShort"],
            targetShort: exactRoute["targetShort"]
          )
        } else if kind == .trigger {
          review(makeRemoveConfirm(for: exactRoute))
        }
      }
    case .inspect:
      resetTriggerEditor()
      tab = .triggers
      if !inspectCardId.isEmpty {
        loadRounds(cardId: inspectCardId, offset: 0)
      }
    }
  }

  private func makeRemoveConfirm(for route: SineItem) -> TriggerConfirm {
    var payload: DeskObject = [
      "sourceId": route["sourceId"],
      "mode": "remove",
      "autoSubmit": false,
      "edgeId": route.id,
      "revision": route.count("revision"),
    ]
    if !route["targetId"].isEmpty {
      payload["targetId"] = route["targetId"]
    } else if !route["targetBot"].isEmpty {
      payload["botId"] = route["targetBot"]
    }
    return TriggerConfirm(
      payload: payload,
      summary: "将移除 \(route["sourceShort"].or(shortIdTail(route["sourceId"]))) → \(route["targetShort"].or(shortIdTail(route["targetId"])))（rev \(route.count("revision"))）。",
      isRemove: true
    )
  }

  private func sendUnlinkReference(sourceId: String, targetId: String) {
    guard canWrite, !sourceId.isEmpty, !targetId.isEmpty else { return }
    bots.send(model, "workbench.link", [
      "upstream": sourceId,
      "downstream": targetId,
      "remove": true,
    ])
  }

  private func syncExternalPrefill() {
    let rawIncoming = !bots.formSource.isEmpty || !bots.formTarget.isEmpty ? bots.formSource : bots.target
    let incomingSource = bots.canonicalCardId(rawIncoming)
    if !incomingSource.isEmpty && sourceCardId != incomingSource {
      sourceCardId = incomingSource
    }
    let resolvedTarget = bots.canonicalCardId(bots.formTarget)
    if !resolvedTarget.isEmpty {
      if targetCardId != resolvedTarget { targetCardId = resolvedTarget }
      if useNewCard { useNewCard = false }
      if let owner = findTask(resolvedTarget)?["botId"], !owner.isEmpty, targetBotId != owner {
        targetBotId = owner
      }
    }
    if !bots.formBot.isEmpty {
      if targetBotId != bots.formBot { targetBotId = bots.formBot }
      if resolvedTarget.isEmpty && !useNewCard {
        useNewCard = true
      }
    }
    if isSourceWorker && newWork {
      newWork = false
    }
    let nextInspect = !resolvedTarget.isEmpty
      ? resolvedTarget
      : (!incomingSource.isEmpty ? incomingSource : inspectCardId)
    if !nextInspect.isEmpty && inspectCardId != nextInspect {
      inspectCardId = nextInspect
      if didInit && tab == .inbox {
        loadRounds(cardId: nextInspect, offset: 0)
      }
    }
    if selectedEdgeIds.isEmpty, let first = sourceRoutes.first {
      selectedEdgeIds.insert(first.id)
    }
  }

  private func loadRouteForEdit(_ route: SineItem) {
    guard BotSlice.routeKind(route) == .trigger, bots.canEditTriggerRoute(route) else { return }
    guard let revision = TrackBrowser.strictInt(route.raw["revision"]), revision > 0 else { return }
    pendingConfirmation = nil
    editingEdgeId = route.id
    editingRevision = revision
    sourceCardId = route["sourceId"]
    targetCardId = route["targetId"]
    targetBotId = route["targetBot"]
    useNewCard = route["targetId"].isEmpty
    triggerMode = route["mode"] == "auto" ? "auto" : "manual"
    autoSubmit = route.count("autoSubmit") == 1 || route.flag("autoSubmit")
    edgeLabel = route["label"]
    edgeInstruction = route["instruction"]
    tab = .triggers
  }

  private func resetTriggerEditor() {
    pendingConfirmation = nil
    editingEdgeId = ""
    editingRevision = 0
    edgeLabel = ""
    edgeInstruction = ""
    triggerMode = "auto"
    autoSubmit = false
  }

  private func buildTriggerPayload(mode: String) -> DeskObject {
    let lockedRoute = editingEdgeId.isEmpty ? nil : bots.collaborationRoutes.byID[editingEdgeId]
    let effectiveSource = lockedRoute?["sourceId"].or(sourceCardId) ?? sourceCardId
    let effectiveTarget = lockedRoute?["targetId"] ?? targetCardId
    let effectiveBot = lockedRoute?["targetBot"].or(targetBotId) ?? targetBotId
    var payload: DeskObject = [
      "sourceId": effectiveSource,
      "mode": mode,
      "autoSubmit": mode == "remove" ? false : autoSubmit,
    ]
    if !editingEdgeId.isEmpty {
      payload["edgeId"] = editingEdgeId
      payload["revision"] = editingRevision
    }
    if (lockedRoute != nil ? effectiveTarget.isEmpty : useNewCard) || effectiveTarget.isEmpty {
      payload["botId"] = effectiveBot
      payload["label"] = edgeLabel.trimmed
      payload["instruction"] = edgeInstruction.trimmed
    } else {
      payload["targetId"] = effectiveTarget
      if let route = referenceToUpgrade {
        payload["upgradeReference"] = true
        payload["sourceJobId"] = route["sourceJobId"]
        payload["targetJobId"] = route["targetJobId"]
      }
    }
    return payload
  }

  private func triggerConfirmSummary() -> String {
    var parts: [String] = []
    if let route = referenceToUpgrade {
      parts.append("仅升级 " + route["sourceShort"] + " → " + route["targetShort"] + "，保留其他轮次的引用。")
    }
    let source = sourceTask?["shortId"] ?? shortIdTail(sourceCardId)
    let target = useNewCard ? edgeLabel.trimmed : (targetTask?["shortId"] ?? shortIdTail(targetCardId))
    parts.append("从 \(source) 递交到 \(target)")
    parts.append("新增连线默认处理未来提交，补投过去结果需单独发起。外发仍须 L3 审批。")
    parts.append("上游自动提交（auto_submit）：\(autoSubmit ? "开启（完成后自动创建待投递表单）" : "关闭")")
    if let bot = targetBotItem {
      let armed = bot.count("armed") == 1
      parts.append("目标接收（mode + ARM）：\(triggerMode == "auto" ? "自动触发" : "手动接收") · 目标 Bot（\(bot["name"].or(bot.id))）ARM \(armed ? "已开启" : "已关闭（将进入待接收，不会自动执行）")")
      parts.append("白名单：\(whitelistSummary(for: bot))")
      parts.append("额度：\(quotaSummary(for: bot, fanout: bot.count("fanout")))")
    } else {
      parts.append("目标接收模式：\(triggerMode == "auto" ? "自动触发" : "手动接收")")
    }
    return parts.joined(separator: "\n")
  }

  private var pendingRequests: some View {
    PendingCollabRequests(bots:bots,entries:CollabKeyStore.entries,canWrite:canWrite,reviewKeys:$reviewKeys)
  }

  private func sendTrigger(_ payload: DeskObject) {
    guard canWrite else { return }
    var reservation: CollabKeyStore.Entry?
    if payload["edgeId"] == nil, payload["targetId"] == nil, payload["botId"] != nil {
      guard let entry = CollabKeyStore.reserveReceiver(payload) else {
        notice = "上次可能已保存。请刷新查看连线，在待核对中确认后才可再次新建。"
        reviewKeys = true
        return
      }
      reservation = entry
    }
    perform("workbench.configureTrigger", payload, reservation:reservation)
  }

  @ViewBuilder private var materialFields: some View {
    HStack {
      Button(project?.lastPathComponent ?? "指定开发材料…") {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        if panel.runModal() == .OK {
          project = panel.url
          projectBase = ""
          projectPaths = ""
          newWork = false
        }
      }
      if project != nil {
        Button("移除") { project = nil; projectPaths = ""; projectBase = "" }
      }
    }
    if project != nil {
      TextField("当前基线完整提交 SHA", text: $projectBase).sineField()
      TextField("相对文件名，每行一个", text: $projectPaths, axis: .vertical)
        .lineLimit(2...5).sineField()
      Text("仅限普通根任务发给开发 Worker。最多 8 个短文本文件，合计约 2,400 字。仅从指定提交读取，过长会拒绝。提交后请核对外发审批里的完整输入。")
        .font(.caption).foregroundStyle(Ink.sub).fixedSize(horizontal: false, vertical: true)
    }
  }

  private func submitForm() {
    guard canSubmitForm, !isSourceWorker else { return }
    let jobId = sourceDeliveryJobId
    let title = formTitle.trimmed
    let goal = formGoal.trimmed
    let checks = formChecks.trimmed
    let constraints = formConstraints.trimmed
    let allowNewWork = !isSourceWorker && newWork
    let selected = selectedEdges
    guard selected.count == selectedEdgeIds.count, !selected.isEmpty else {
      notice = "目标连线已改变，请核对后重试。"
      return
    }
    let targetItems: [DeskObject] = selected.compactMap { edge in
      guard let revision = TrackBrowser.strictInt(edge.raw["revision"]), revision > 0 else { return nil }
      return ["edgeId": edge.id, "revision": revision]
    }
    guard targetItems.count == selected.count else { notice = "连线版本无效，请刷新。"; return }
    let slot = submitSlot(
      jobId: jobId,
      edges: selected,
      title: title,
      goal: goal,
      checks: checks,
      constraints: constraints,
      includeResult: includeResult,
      newWork: allowNewWork
    )
    guard let entry = CollabKeyStore.reserve(bucket: CollabKeyStore.submitBucket, slot: slot) else { notice = "待核对请求已满，请先核对之前的提交。"; return }

    var fields: DeskObject = [
      "jobId": jobId,
      "key": entry.key,
      "targets": targetItems,
      "title": title,
      "goal": goal,
      "checks": checks,
      "constraints": constraints,
      "includeResult": includeResult,
      "newWork": allowNewWork,
    ]
    if let project {
      fields["selection"] = ["repo": project.path, "base": projectBase.trimmed.lowercased(), "allowed": allowedPaths] as DeskObject
    }
    perform("workbench.submitForm", fields, reservation: entry)
  }

  private func sendVerification(_ row: SineItem, edge: SineItem) {
    guard canWrite, !row["proofJobId"].isEmpty, bots.formRoundsCardId == inspectCardId,
          edge["sourceId"] == inspectCardId, edge["mode"] == "manual" else { return }
    guard let revision = TrackBrowser.strictInt(edge.raw["revision"]), revision > 0 else { return }
    let legacy = row["proofJobId"] + "/" + edge.id + "/"
    guard CollabKeyStore.load(bucket: CollabKeyStore.submitBucket, slot: legacy) == nil else {
      notice = "存在未核对的旧复验请求，无法确认原连线版本。请先查看历史轮次。"
      return
    }
    let slot = legacy + String(revision)
    guard let entry = CollabKeyStore.reserve(bucket: CollabKeyStore.submitBucket, slot: slot) else { notice = "待核对请求已满，请先核对之前的提交。"; return }
    perform("workbench.submitForm",[
      "key": entry.key, "jobId":row["jobId"], "proofJobId":row["proofJobId"],
      "targets":[["edgeId":edge.id,"revision":revision] as DeskObject],
      "title":"同版复验","goal":"在独立副本中复验获准补丁。","checks":"","constraints":"",
      "includeResult":false,"newWork":false
    ], reservation: entry)
  }

  private func sendResolve(id: String, accept: Bool) {
    guard canWrite, !id.isEmpty,
      bots.formRows.contains(where: { $0.id == id && $0["state"] == "pending" })
    else { return }
    perform("workbench.resolveForm", [
      "id": id,
      "accept": accept,
    ])
  }

  private func sendRetry(jobId: String) {
    let latestMap = latestAttemptMap(for: bots.formRows)
    guard canWrite, !bots.jobBusy(jobId), !jobId.isEmpty,
      bots.formRows.contains(where: {
        $0["jobId"] == jobId && isRowRetryable($0, effectiveStatus: effectiveRowStatus($0), latestAttempts: latestMap)
      })
    else { return }
    guard let entry = CollabKeyStore.reserve(bucket: CollabKeyStore.retryBucket, slot: jobId) else { notice = "待核对请求已满，请先核对之前的提交。"; return }
    perform("workbench.retryForm", [
      "jobId": jobId,
      "key": entry.key,
    ], reservation: entry)
  }

  private func loadRounds(cardId: String, offset: Int) {
    guard onlineReady, !cardId.isEmpty else { return }
    bots.loadRounds(model, cardId: cardId, offset: max(0, offset))
  }

  private func review(_ item: TriggerConfirm) {
    guard canWrite else { return }
    guard item.payload["edgeId"] != nil else { triggerConfirm = item; return }
    let keys = ["sourceId","targetId","mode","autoSubmit","edgeId","revision"]
    let input = item.payload.filter { keys.contains($0.key) }
    guard input.count == keys.count,
          let bytes = try? JSONSerialization.data(withJSONObject: input),
          let data = String(data: bytes, encoding: .utf8) else {
      notice = "连线信息不完整，请刷新后重试。"
      return
    }
    pendingConfirmation = item
    perform("workbench.manage", ["managementOp":"previewTriggerChange","data":data])
  }

  private func perform(_ method: String, _ fields: DeskObject, reservation: CollabKeyStore.Entry? = nil) {
    guard canWrite else { reservation?.finish(committed: false); return }
    let op = FormOperation(fields, inspect: bots.formInspectSeq, reservation: reservation)
    notice = ""
    operation = op
    bots.send(model, method, fields, form: op)
    if op.state == .rejected { notice = "本次请求未发送，请刷新连接并核对。" }
  }

  private func handleOperation() {
    guard let op = operation, op.inspect == bots.formInspectSeq else { return }
    switch op.state {
    case .preview:
      guard var confirm = pendingConfirmation else { return }
      pendingConfirmation = nil
      let impact = op.impact
      confirm.payload["expectedImpact"] = impact["digest"]
      let stopped = impact.count("jobs")
      confirm.stopped = stopped
      confirm.summary += "\n撤回 \(impact.count("pending")) 份投递，停止 \(stopped) 项任务，撤销 \(impact.count("tickets")) 张审批，阻止 \(impact.count("outputs")) 项待发结果。已完成记录保留。"
      if impact.count("unknown") > 0 {
        confirm.summary += "\n有 \(impact.count("unknown")) 项正在执行的操作将转为待核对，不会自动重发。"
      }
      triggerConfirm = confirm
    case .saved:
      notice = op.successMessage
      if !op.mode.isEmpty, editingEdgeId == op.edge, editingRevision == op.revision {
        if op.mode == "remove" { resetTriggerEditor() }
        else if let route = bots.collaborationRoutes.byID[op.result],
                op.source == sourceCardId, op.mode == triggerMode, autoSubmit == op.automatic,
                (op.target.isEmpty ? op.targetBot == targetBotId : op.target == targetCardId) {
          loadRouteForEdit(route)
        }
      }
      if !inspectCardId.isEmpty && (op.mode.isEmpty || tab == .inbox) { loadRounds(cardId: inspectCardId, offset: 0) }
    case .rejected: notice = "操作未完成，请核对最新配置后重试。"
    case .changed: notice = "配置又有更新，请查看最新版本。"
    case .unknown: notice = "结果待核对，请先刷新检查。没有自动重发。"
    case .syncing: notice = "已保存，正在同步。请勿重复提交。"
    case .sending: break
    }
  }

  private func latestAttemptMap(for rows: [SineItem]) -> [String: Int] {
    var map = [String: Int]()
    for row in rows {
      let roundNo = row.count("roundNo")
      guard roundNo > 0 else { continue }
      let key = "\(row.id)|\(roundNo)"
      let attempt = row.count("attempt")
      if attempt > (map[key] ?? 0) { map[key] = attempt }
    }
    return map
  }

  private func effectiveRowStatus(_ row: SineItem) -> String {
    let jobId = row["jobId"]
    if !jobId.isEmpty, let live = bots.jobs.first(where: { $0.id == jobId }) {
      return live["status"]
    }
    return row["status"]
  }

  private func isRowRetryable(_ row: SineItem, effectiveStatus: String, latestAttempts: [String: Int]) -> Bool {
    if row.raw["retryable"] != nil && !row.flag("retryable") { return false }
    let jobId = row["jobId"]
    let roundNo = row.count("roundNo")
    let attempt = row.count("attempt")
    guard !jobId.isEmpty,
      row["state"] == "accepted",
      roundNo > 0,
      attempt > 0,
      attempt == (latestAttempts["\(row.id)|\(roundNo)"] ?? 0)
    else { return false }
    return ["failed", "cancelled", "expired"].contains(effectiveStatus)
  }

  private func seedExpandedRoundsIfNeeded() {
    guard !bots.formRows.isEmpty else { return }
    let rounds = Set(bots.formRows.map { max(0, $0.count("roundNo")) })
    if expandedRounds.isEmpty {
      if rounds.contains(0) { expandedRounds.insert(0) }
      if let latest = rounds.filter({ $0 > 0 }).max() { expandedRounds.insert(latest) }
      for row in bots.formRows where ["pending", "blocked"].contains(row["state"]) {
        expandedRounds.insert(max(0, row.count("roundNo")))
      }
    }
  }

  private func botById(_ id: String) -> SineItem? {
    guard !id.isEmpty else { return nil }
    return bots.visibleBots.first(where: { $0.id == id })
      ?? bots.bots.first(where: { $0.id == id })
  }

  private func findTask(_ id: String) -> SineItem? {
    guard !id.isEmpty else { return nil }
    for bot in availableBots {
      if let hit = bots.lane(bot.id).first(where: { $0.id == id }) {
        return hit
      }
    }
    if let hit = bots.matches.first(where: { $0.id == id }) { return hit }
    return bots.cachedJob(id)
  }

  private func resolvedDeliveryJobId(for cardId: String) -> String {
    bots.executionId(for: cardId) ?? ""
  }

  private func taskLabel(_ task: SineItem?, fallbackId: String, botName: String) -> String {
    guard let task else { return shortIdTail(fallbackId, limit: 16) }
    let short = task["shortId"].or(shortIdTail(task.id, limit: 10))
    let title = task["name"].or(task["prompt"])
    let head = title.isEmpty ? short : "\(short) · \(title)"
    return botName.isEmpty ? head : "\(head)（\(botName)）"
  }

  private func botPickerLabel(_ bot: SineItem) -> String {
    let role = bot["role"] == "worker" ? " [Worker]" : ""
    let arm = bot.count("armed") == 1 ? " · ARM开" : " · ARM关"
    return bot["name"].or(bot.id) + role + arm
  }

  private func whitelistSummary(for bot: SineItem) -> String {
    for key in ["whitelist", "allowlist", "allowedSources"] {
      let list = bot.strings(key)
      if !list.isEmpty {
        return list.joined(separator: "、")
      }
      let text = bot[key]
      if !text.isEmpty { return text }
    }
    return "仅限已授权的路由来源，未授权或已撤销来源将被拦截。"
  }

  private func quotaSummary(for bot: SineItem, fanout: Int) -> String {
    var notes: [String] = []
    if fanout > 0 { notes.append("累计子任务上限 \(fanout)") }
    for key in ["quota", "budget", "dailyLimit", "maxRuns"] {
      let text = bot[key]
      if !text.isEmpty {
        notes.append(text)
      } else if bot.count(key) > 0 {
        notes.append("\(key): \(bot.count(key))")
      }
    }
    return notes.isEmpty ? "遵循目标 Bot 与工作台额度策略，超额自动阻塞。" : notes.joined(separator: " · ")
  }

  private func routeStatusLabel(_ value: String) -> String {
    switch value {
    case "active": return "启用"
    case "paused": return "已暂停"
    case "blocked": return "已阻塞"
    case "removed": return "已移除"
    default: return value.or("正常")
    }
  }

  private func deliveryStateLabel(_ state: String) -> String {
    switch state {
    case "pending": return "待接收"
    case "accepted": return "已接收"
    case "blocked": return "已阻塞"
    case "declined": return "已拒绝"
    case "revoked": return "已撤销"
    default: return state.or("未知")
    }
  }

  private func deliveryStateTint(_ state: String) -> Color {
    switch state {
    case "pending": return Ink.warning
    case "accepted": return StudioInk.accent
    case "blocked": return Ink.warning
    case "declined", "revoked": return Ink.sub
    default: return Ink.sub
    }
  }

  private func jobStatusText(_ status: String) -> String {
    BotPanel.statusLabel(SineItem(["status": status]))
  }

  private func shortIdTail(_ value: String, limit: Int = 8) -> String {
    guard value.count > limit else { return value }
    return String(value.suffix(limit))
  }

  private func submitSlot(
    jobId: String,
    edges: [SineItem],
    title: String,
    goal: String,
    checks: String,
    constraints: String,
    includeResult: Bool,
    newWork: Bool
  ) -> String {
    let targetSpec = edges
      .map { "\($0.id)@\($0.count("revision"))" }
      .sorted()
      .joined(separator: ",")
    let raw = [
      jobId,
      targetSpec,
      title,
      goal,
      checks,
      constraints,
      includeResult ? "1" : "0",
      newWork ? "1" : "0",
      project?.path ?? "", projectBase.trimmed.lowercased(), allowedPaths.joined(separator: "\n"),
    ].joined(separator: "\u{1f}")
    let digest = SHA256.hash(data: Data(raw.utf8))
    return digest.prefix(12).map { String(format: "%02x", $0) }.joined()
  }

  private func copyToPasteboard(_ value: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(value, forType: .string)
  }
}

// MARK: - Task Picker Popover (uses bots.lane + existing workbench.search)

private struct CollabTaskPicker: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  var blockRetired: Bool = false
  let choose: (SineItem) -> Void

  @SineState private var selectedBotFilter = ""
  @SineState private var query = ""

  private var visibleBots: [SineItem] {
    let base = bots.tracks(solo: "")
    guard blockRetired else { return base }
    return base.filter { $0["status"] != "archived" && BotChoice.providers.contains($0["provider"]) }
  }

  private var trimmedQuery: String {
    query.trimmed
  }

  private var botNames: [String: String] {
    Dictionary(uniqueKeysWithValues: bots.visibleBots.map { ($0.id, $0["name"].or($0.id)) })
  }

  private var rows: [SineItem] {
    var seen = Set<String>()
    var pool: [SineItem] = []

    let targetBots = selectedBotFilter.isEmpty
      ? visibleBots
      : visibleBots.filter { $0.id == selectedBotFilter }

    for bot in targetBots {
      for item in bots.lane(bot.id) where seen.insert(item.id).inserted {
        pool.append(item)
      }
    }

    if !trimmedQuery.isEmpty {
      let allowedBotIds = Set(visibleBots.map(\.id))
      for item in bots.matches {
        if blockRetired && !allowedBotIds.contains(item["botId"]) { continue }
        if !selectedBotFilter.isEmpty && item["botId"] != selectedBotFilter { continue }
        if seen.insert(item.id).inserted {
          pool.append(item)
        }
      }
    }

    guard !trimmedQuery.isEmpty else { return pool }
    return pool.filter { item in
      let owner = botNames[item["botId"]] ?? ""
      let haystack = [item["shortId"], item["name"], item["prompt"], item["instruction"], item["id"], owner]
        .joined(separator: " ")
      return haystack.localizedCaseInsensitiveContains(trimmedQuery)
    }
  }

  private var canLoadMoreForBot: Bool {
    guard !selectedBotFilter.isEmpty,
      let lane = bots.browser.lanes[selectedBotFilter]
    else { return false }
    return !lane.afterId.isEmpty
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Image(systemName: "magnifyingglass")
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
        TextField("搜索短号、标题或任务", text: $query)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
        if !query.isEmpty {
          Button {
            query = ""
            bots.searchTracks(model, "")
          } label: {
            Image(systemName: "xmark.circle.fill")
              .font(.system(size: 11))
              .foregroundStyle(Ink.sub)
          }
          .buttonStyle(.plain)
        }
        Button {
          bots.searchFocus += 1
        } label: {
          Image(systemName: "arrow.up.right.square")
            .font(.system(size: 11))
        }
        .buttonStyle(.plain)
        .foregroundStyle(Ink.sub)
        .help("聚焦工作台主搜索框")
      }
      .padding(.horizontal, 8)
      .frame(height: 28)
      .background(Ink.chip, in: RoundedRectangle(cornerRadius: 7))

      Picker("按 Bot 筛选", selection: $selectedBotFilter) {
        Text("全部 Bot（已加载任务）").tag("")
        ForEach(visibleBots) { bot in
          Text(verbatim: bot["name"].or(bot.id) + (bot["role"] == "worker" ? " [Worker]" : ""))
            .tag(bot.id)
        }
      }
      .labelsHidden()
      .pickerStyle(.menu)

      Divider()

      let items = rows
      if items.isEmpty {
        VStack(spacing: 6) {
          Text(bots.browser.searching ? "正在搜索…" : "暂无匹配的已加载任务")
            .font(.system(size: 12))
            .foregroundStyle(Ink.sub)
          if !selectedBotFilter.isEmpty {
            Button("刷新该 Bot 任务列表") {
              bots.loadTrack(model, selectedBotFilter)
            }
            .buttonStyle(QuietButton(pad: 6))
          }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
      } else {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 5) {
            ForEach(items) { item in
              let ownerName = botNames[item["botId"]] ?? ""
              let latest = bots.executionId(for: item.id) ?? item["latestJobId"]
              Button {
                choose(item)
              } label: {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(verbatim: item["shortId"].or(String(item.id.suffix(8))))
                      .font(StudioInk.label)
                      .foregroundStyle(StudioInk.accent)
                    Text(verbatim: item["name"].or(item["prompt"]).or("未命名任务"))
                      .font(.system(size: 12))
                      .lineLimit(1)
                      .truncationMode(.tail)
                    Spacer(minLength: 4)
                  }
                  HStack(spacing: 6) {
                    if !ownerName.isEmpty {
                      Text(verbatim: ownerName)
                    }
                    if !item["status"].isEmpty {
                      Text(verbatim: BotPanel.statusLabel(item))
                    }
                    if latest.isEmpty && item["status"] == "waiting" {
                      Text("空接收卡")
                    } else if !latest.isEmpty && latest != item.id {
                      Text(verbatim: "投递→" + String(latest.suffix(6)))
                    }
                  }
                  .font(.system(size: 10.5))
                  .foregroundStyle(Ink.sub)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Ink.chip.opacity(0.65), in: RoundedRectangle(cornerRadius: 6))
              }
              .buttonStyle(.plain)
            }
          }
        }
        .frame(height: 220)
      }

      if canLoadMoreForBot {
        HStack {
          Spacer()
          Button("加载该 Bot 更多任务") {
            bots.loadTrack(model, selectedBotFilter, more: true)
          }
          .buttonStyle(QuietButton(pad: 6))
          .disabled(bots.browser.lanes[selectedBotFilter]?.loading == true || !model.online)
        }
      }
    }
    .padding(12)
    .frame(width: 360)
    .background(Ink.page)
    .task(id: query) {
      let q = trimmedQuery
      guard !q.isEmpty else { return }
      do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
      guard !Task.isCancelled else { return }
      bots.searchTracks(model, q)
    }
  }
}

// MARK: - Persisted UUID Idempotency Keys

@MainActor enum CollabKeyStore {
  static let decisionBucket = "sine.collab.projectDecisions.v1"
  static let projectBucket = "sine.collab.projectKeys.v1"
  static let submitBucket = "sine.collab.submitKeys.v1"
  static let retryBucket = "sine.collab.retryKeys.v1"
  static let receiverBucket = "sine.collab.receivers.v1"
  private static let names = [decisionBucket:"项目决定", projectBucket:"项目", submitBucket:"提交", retryBucket:"重试", receiverBucket:"新建收件卡"]
  @Observable final class Cache {
    var version = 0
    @ObservationIgnored var snapshot: [Entry]?
    func reset() { snapshot = nil; version &+= 1 }
  }
  #if SINE_CHECKS
    static var defaults = UserDefaults.standard { didSet { cache.reset() } }
  #else
    private static let defaults = UserDefaults.standard
  #endif
  private static let cache = Cache()

  struct Entry: Identifiable {
    let bucket, slot, key: String
    let fresh: Bool
    var id: String { bucket + "/" + slot }
    @MainActor var label: String {
      let parts = slot.split(separator: ".")
      if bucket == decisionBucket, parts.count == 5, parts[1] == "delivery" {
        let title = parts.last == "accept" ? "接收投递" : "拒绝投递"
        return "\(title) · 项目 \(parts[2]) · 表单 \(parts[3].prefix(8))"
      }
      let action = bucket == decisionBucket ? parts.last.map(String.init) : nil
      let title = action.flatMap(ProjectAction.title) ?? names[bucket] ?? "请求"
      return title + " · " + String(slot.prefix(12))
    }

    // An unsent retry says nothing about the original attempt.
    @MainActor func finish(committed: Bool) {
      guard committed || fresh, var dict = defaults.dictionary(forKey: bucket),
        dict[slot] as? String == key else { return }
      dict.removeValue(forKey: slot)
      if dict.isEmpty { defaults.removeObject(forKey: bucket) }
      else { defaults.set(dict, forKey: bucket) }
      cache.reset()
    }
  }
  static var entries: [Entry] {
    _ = cache.version
    if let snapshot = cache.snapshot { return snapshot }
    var list = [Entry]()
    for bucket in names.keys.sorted() {
      let dict = defaults.dictionary(forKey: bucket) ?? [:]
      for slot in dict.keys.sorted() {
        if let key = dict[slot] as? String {
          list.append(Entry(bucket:bucket,slot:slot,key:key,fresh:false))
        }
      }
    }
    cache.snapshot = list
    return list
  }
  static func load(bucket: String, slot: String) -> String? {
    guard !slot.isEmpty, let key = defaults.dictionary(forKey: bucket)?[slot] as? String,
      UUID(uuidString: key) != nil else { return nil }
    return key
  }
  static func reserve(bucket: String, slot: String, proposed: String? = nil) -> Entry? {
    guard !slot.isEmpty else { return nil }
    if let existing = load(bucket: bucket, slot: slot) {
      guard bucket != receiverBucket, proposed == nil || existing == proposed else { return nil }
      return Entry(bucket:bucket,slot:slot,key:existing,fresh:false)
    }
    var dict = defaults.dictionary(forKey: bucket) ?? [:]
    guard dict.count < (bucket == projectBucket || bucket == decisionBucket ? 32 : 128), dict[slot] == nil else { return nil }
    let key = proposed ?? UUID().uuidString.lowercased()
    dict[slot] = key
    defaults.set(dict,forKey:bucket)
    cache.reset()
    return Entry(bucket:bucket,slot:slot,key:key,fresh:true)
  }
  // Keep the persisted v1 encoding exactly the same across previews and retries.
  static func fingerprint(_ fields: DeskObject) -> String? {
    guard let bytes = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { return nil }
    return fingerprint(bytes)
  }
  static func fingerprint(_ bytes: Data) -> String {
    Data(SHA256.hash(data: bytes)).base64EncodedString()
  }
  static func reserveReceiver(_ fields: DeskObject) -> Entry? {
    guard let slot = fingerprint(fields) else { return nil }
    return reserve(bucket:receiverBucket,slot:slot)
  }
}

struct PendingCollabRequests: View {
  let bots: BotSlice
  let entries: [CollabKeyStore.Entry]
  let canWrite: Bool
  @Binding var reviewKeys: Bool
  @SineState private var pendingRelease: CollabKeyStore.Entry?
  var body: some View {
    if !entries.isEmpty {
      DisclosureGroup("待核对请求（\(entries.count)）", isExpanded: $reviewKeys) {
        Text("上次操作可能已保存。先刷新核对连线、轮次或项目。清除记录不会撤销服务端操作。")
          .font(.caption).foregroundStyle(Ink.sub)
        ScrollView {
          LazyVStack {
            ForEach(entries) { item in
              HStack {
                Text(verbatim:item.label)
                Spacer()
                Button("已核对…") { pendingRelease = item }.disabled(!canWrite)
              }
            }
          }
        }.frame(maxHeight:120)
      }
      .padding(.horizontal,14)
      .confirmationDialog("确认放弃原请求保护？", isPresented: Binding(
        get: { pendingRelease != nil }, set: { if !$0 { pendingRelease = nil } }
      ), titleVisibility: .visible, presenting: pendingRelease) { entry in
        Button("已核对，允许再次新建或提交",role:.destructive) {
          guard canWrite else { return }
          entry.finish(committed:true)
          bots.invalidateProjectPreview()
        }
        Button("取消",role:.cancel) {}
      } message: { entry in Text(verbatim:entry.label + " · 清除后重复提交可能造成重复任务。") }
    }
  }

}
