import AppKit
import CryptoKit
import Foundation
import SwiftUI

struct TaskCollaboration: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @Environment(\.dismiss) private var dismiss

  private enum Tab: String, CaseIterable, Identifiable {
    case triggers = "触发与连线"
    case submit = "提交表单"
    case inbox = "收件与轮次"
    var id: String { rawValue }
  }

  private enum PendingOp: Equatable {
    case none
    case trigger
    case submit
    case retry
    case resolve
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
    let payload: DeskObject
    let summary: String
    let isRemove: Bool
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

  // Inbox & rounds
  @SineState private var inboxFilter: InboxFilter = .all
  @SineState private var expandedRounds: Set<Int> = []
  @SineState private var expandedBodies: Set<String> = []
  @SineState private var expandedReplies: Set<String> = []
  @SineState private var resolveConfirm: ResolveConfirm?
  @SineState private var retryConfirm: RetryConfirm?
  @SineState private var copiedReceipt = false

  // Idempotency key tracking
  @SineState private var pendingOp: PendingOp = .none
  @SineState private var activeSubmitSlot = ""
  @SineState private var activeRetrySlot = ""
  @SineState private var receiptBaseline = ""

  private var availableBots: [SineItem] {
    bots.tracks(solo: "")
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

  private var activeRoutes: [SineItem] {
    bots.routes.filter { $0["status"] != "removed" && $0["mode"] != "reference" }
  }

  private var sourceRoutes: [SineItem] {
    guard !sourceCardId.isEmpty else { return [] }
    return activeRoutes.filter { $0["sourceId"] == sourceCardId }
  }

  private var displayedRoutes: [SineItem] {
    if showAllRoutes || sourceCardId.isEmpty {
      return bots.routes
    }
    let related = bots.routes.filter {
      $0["sourceId"] == sourceCardId || $0["targetId"] == sourceCardId
    }
    return related
  }

  private var selectedEdges: [SineItem] {
    sourceRoutes.filter { selectedEdgeIds.contains($0.id) }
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

  private var canConfigureTrigger: Bool {
    guard onlineReady, !bots.busy, !sourceCardId.isEmpty else { return false }
    if !editingEdgeId.isEmpty {
      return !targetCardId.isEmpty || !targetBotId.isEmpty
    }
    if useNewCard {
      return !targetBotId.isEmpty && !edgeLabel.trimmed.isEmpty
    }
    return !targetCardId.isEmpty && targetCardId != sourceCardId
  }

  private var canSubmitForm: Bool {
    guard onlineReady, !bots.busy, !isSourceWorker, !sourceDeliveryJobId.isEmpty else { return false }
    guard !selectedEdges.isEmpty else { return false }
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
    .onAppear { applyPrefillIfNeeded() }
    .onChange(of: bots.formSource) { _, _ in syncExternalPrefill() }
    .onChange(of: bots.formTarget) { _, _ in syncExternalPrefill() }
    .onChange(of: bots.formBot) { _, _ in syncExternalPrefill() }
    .onChange(of: sourceCardId) { _, _ in
      if isSourceWorker { newWork = false }
      let valid = Set(sourceRoutes.map(\.id))
      selectedEdgeIds = selectedEdgeIds.intersection(valid)
      if selectedEdgeIds.isEmpty, let first = sourceRoutes.first {
        selectedEdgeIds.insert(first.id)
      }
    }
    .onChange(of: bots.formReceipt) { _, newReceipt in
      handleReceiptChange(newReceipt)
    }
    .onChange(of: bots.formRows.map(\.id)) { _, _ in
      seedExpandedRoundsIfNeeded()
    }
    .onChange(of: inspectCardId) { _, _ in
      expandedRounds.removeAll()
      expandedBodies.removeAll()
      expandedReplies.removeAll()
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
        item.isRemove ? "确认移除" : "确认保存",
        role: item.isRemove ? .destructive : nil
      ) {
        sendTrigger(item.payload, isRemove: item.isRemove)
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
          if item == .inbox && bots.formRows.isEmpty && !inspectCardId.isEmpty {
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
    if !bots.formReceipt.isEmpty {
      HStack(spacing: 8) {
        Image(systemName: "checkmark.circle.fill")
          .foregroundStyle(StudioInk.accent)
        Text(verbatim: "回执：" + bots.formReceipt)
          .font(StudioInk.label)
          .textSelection(.enabled)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 4)
        Button {
          copyToPasteboard(bots.formReceipt)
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
      sectionCard(title: editingEdgeId.isEmpty ? "新建触发连线" : "编辑触发连线") {
        if !editingEdgeId.isEmpty {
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
        }

        // Source card selector
        fieldRow("上游任务") {
          cardSelectorButton(
            cardId: sourceCardId,
            placeholder: "选择上游任务卡",
            isPresented: $pickingSource
          ) { task in
            sourceCardId = task.id
            if targetCardId == task.id { targetCardId = "" }
          }
        }

        if !sourceCardId.isEmpty {
          HStack(spacing: 6) {
            Text(verbatim: "投递 jobId：" + shortIdTail(sourceDeliveryJobId, limit: 18))
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(Ink.sub)
              .lineLimit(1)
              .truncationMode(.middle)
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
              ForEach(availableBots) { bot in
                Text(verbatim: botPickerLabel(bot)).tag(bot.id)
              }
            }
            .labelsHidden()
            .pickerStyle(.menu)
            .frame(maxWidth: .infinity, alignment: .leading)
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
              isPresented: $pickingTarget
            ) { task in
              targetCardId = task.id
              if !task["botId"].isEmpty {
                targetBotId = task["botId"]
              }
            }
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
          VStack(spacing: 8) {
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
    if !editingEdgeId.isEmpty {
      Button("移除连线…") {
        let payload = buildTriggerPayload(mode: "remove")
        triggerConfirm = TriggerConfirm(
          payload: payload,
          summary: "将移除边 \(shortIdTail(editingEdgeId))（rev \(editingRevision)），后续不会再沿此连线投递。",
          isRemove: true
        )
      }
      .buttonStyle(QuietButton(pad: 10))
      .disabled(!onlineReady || bots.busy)
    }
    Button {
      let payload = buildTriggerPayload(mode: triggerMode)
      triggerConfirm = TriggerConfirm(
        payload: payload,
        summary: triggerConfirmSummary(),
        isRemove: false
      )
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

  private func routeRow(_ route: SineItem) -> some View {
    let autoSub = route.count("autoSubmit") == 1 || route.flag("autoSubmit")
    let pending = route.count("pending") > 0 ? route.count("pending") : (Int(route["pending"]) ?? 0)
    let isEditing = editingEdgeId == route.id
    let targetBot = botById(route["targetBot"])
    let targetArmed = targetBot?.count("armed") == 1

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
        statusBadge(route["mode"] == "auto" ? "自动触发" : "手动接收", tint: route["mode"] == "auto" ? StudioInk.accent : Ink.sub)
        if autoSub {
          statusBadge("自动提交", tint: Ink.warning)
        }
        if pending > 0 {
          statusBadge("待处理 \(pending)", tint: Ink.warning)
        }
      }

      HStack(spacing: 8) {
        Text(
          verbatim: [
            "rev \(route.count("revision"))",
            routeStatusLabel(route["status"]),
            targetBot != nil ? (targetArmed ? "目标ARM开" : "目标ARM关") : "",
          ].filter { !$0.isEmpty }.joined(separator: " · ")
        )
        .font(.system(size: 11))
        .foregroundStyle(Ink.sub)
        Spacer(minLength: 4)
        Button("编辑") { loadRouteForEdit(route) }
          .buttonStyle(QuietButton(hot: isEditing, pad: 5))
          .disabled(bots.busy)
        if route["status"] != "removed" {
          Button("去提交") {
            sourceCardId = route["sourceId"]
            selectedEdgeIds = [route.id]
            tab = .submit
          }
          .buttonStyle(QuietButton(pad: 5))
          Button("移除…") {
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
            triggerConfirm = TriggerConfirm(
              payload: payload,
              summary: "将移除 \(route["sourceShort"].or(shortIdTail(route["sourceId"]))) → \(route["targetShort"].or(shortIdTail(route["targetId"])))（rev \(route.count("revision"))）。",
              isRemove: true
            )
          }
          .buttonStyle(QuietButton(pad: 5))
          .disabled(!onlineReady || bots.busy)
        }
      }
    }
    .padding(9)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.page, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke(isEditing ? StudioInk.accent : Ink.hairline, lineWidth: isEditing ? 1.5 : 1)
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
            isPresented: $pickingSource
          ) { task in
            sourceCardId = task.id
          }
        }

        if !sourceCardId.isEmpty {
          HStack(spacing: 8) {
            Text(verbatim: "实际投递 jobId：" + sourceDeliveryJobId)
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
          Toggle("附带源任务结果摘要", isOn: $includeResult)
            .toggleStyle(.checkbox)
            .controlSize(.small)
            .font(.system(size: 12))
          Toggle("独立发起新任务（单独计算委派额度）", isOn: Binding(
            get: { isSourceWorker ? false : newWork },
            set: { if !isSourceWorker { newWork = $0 } }
          ))
          .toggleStyle(.checkbox)
          .controlSize(.small)
          .font(.system(size: 12))
          .disabled(isSourceWorker)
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
              if bots.busy && pendingOp == .submit {
                ProgressView().controlSize(.small)
              }
              Text(persistedSubmitKey != nil ? "使用原幂等键重提" : "提交协作表单")
            }
          }
          .buttonStyle(QuietButton(prominent: true, pad: 14))
          .disabled(!canSubmitForm)
        }
      }
      .disabled(isSourceWorker)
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

      if groupedRounds.isEmpty {
        VStack(spacing: 8) {
          Image(systemName: "tray")
            .font(.system(size: 20))
            .foregroundStyle(Ink.sub)
          Text(bots.formRows.isEmpty ? "暂无收件或轮次记录" : "当前筛选下无记录")
            .font(.system(size: 12.5))
            .foregroundStyle(Ink.sub)
          if !inspectCardId.isEmpty && bots.formRows.isEmpty {
            Button("读取轮次") { loadRounds(cardId: inspectCardId, offset: 0) }
              .buttonStyle(QuietButton(pad: 8))
              .disabled(!onlineReady || bots.busy)
          }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .background(Ink.chip.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
      } else {
        ForEach(groupedRounds, id: \.roundNo) { group in
          roundGroupView(roundNo: group.roundNo, rows: group.rows)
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
              if bots.busy { ProgressView().controlSize(.mini) }
              Text("加载更多")
            }
          }
          .buttonStyle(QuietButton(hot: true, pad: 10))
          .disabled(!onlineReady || bots.busy || inspectCardId.isEmpty)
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
    .disabled(!onlineReady || bots.busy || inspectCardId.isEmpty)
  }

  private func roundGroupView(roundNo: Int, rows: [SineItem]) -> some View {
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
        ForEach(rows) { row in
          deliveryRowCard(row)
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

  private func deliveryRowCard(_ row: SineItem) -> some View {
    let state = row["state"]
    let attempt = row.count("attempt")
    let jobId = row["jobId"]
    let bodyText = row["body"]
    let replyText = row["reply"]
    let reason = row["reason"]
    let tickets = row["tickets"]
    let bodyLong = bodyText.count > 180 || bodyText.filter { $0 == "\n" }.count > 4
    let replyLong = replyText.count > 180 || replyText.filter { $0 == "\n" }.count > 4
    let bodyExpanded = expandedBodies.contains(row.id)
    let replyExpanded = expandedReplies.contains(row.id)
    let retryable = !jobId.isEmpty && (
      state == "blocked" || ["failed", "blocked", "cancelled", "expired", "needs_verification"].contains(row["status"])
    )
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
        if !row["status"].isEmpty {
          Text(verbatim: jobStatusText(row["status"]))
            .font(.system(size: 10.5))
            .foregroundStyle(Ink.sub)
        }
        Spacer(minLength: 4)
        Text(verbatim: shortIdTail(row.id, limit: 10))
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(Ink.sub.opacity(0.8))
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
              if bodyExpanded { expandedBodies.remove(row.id) }
              else { expandedBodies.insert(row.id) }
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
              if replyExpanded { expandedReplies.remove(row.id) }
              else { expandedReplies.insert(row.id) }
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
          rowActionButtons(row: row, state: state, jobId: jobId, retryable: retryable, retryKey: retryKey)
          Spacer(minLength: 0)
        }
        VStack(alignment: .leading, spacing: 6) {
          rowActionButtons(row: row, state: state, jobId: jobId, retryable: retryable, retryKey: retryKey)
        }
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.page, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke(state == "pending" ? Ink.warning.opacity(0.55) : Ink.hairline, lineWidth: 1)
    )
  }

  @ViewBuilder
  private func rowActionButtons(
    row: SineItem,
    state: String,
    jobId: String,
    retryable: Bool,
    retryKey: String?
  ) -> some View {
    if state == "pending" {
      Button("接收") {
        sendResolve(id: row.id, accept: true)
      }
      .buttonStyle(QuietButton(prominent: true, pad: 8))
      .disabled(!onlineReady || bots.busy)

      Button("拒绝…") {
        resolveConfirm = ResolveConfirm(rowId: row.id, sourceShort: row["sourceShort"])
      }
      .buttonStyle(QuietButton(pad: 8))
      .disabled(!onlineReady || bots.busy)
    }

    if retryable {
      Button(retryKey != nil ? "用原键重试…" : "重试…") {
        retryConfirm = RetryConfirm(jobId: jobId)
      }
      .buttonStyle(QuietButton(hot: true, pad: 8))
      .disabled(!onlineReady || bots.busy)
    }

    if !jobId.isEmpty {
      if row["status"] == "completed", row["reply"].contains("diff --git "),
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
      CollabTaskPicker(model: model, bots: bots) { task in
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
    seedExpandedRoundsIfNeeded()
  }

  private func syncExternalPrefill() {
    let incomingSource = !bots.formSource.isEmpty || !bots.formTarget.isEmpty ? bots.formSource : bots.target
    if !incomingSource.isEmpty {
      sourceCardId = incomingSource
    }
    if !bots.formTarget.isEmpty {
      targetCardId = bots.formTarget
      useNewCard = false
      if let owner = findTask(bots.formTarget)?["botId"], !owner.isEmpty {
        targetBotId = owner
      }
    }
    if !bots.formBot.isEmpty {
      targetBotId = bots.formBot
      if bots.formTarget.isEmpty {
        useNewCard = true
      }
    }
    if isSourceWorker {
      newWork = false
    }
    let nextInspect = !bots.formTarget.isEmpty
      ? bots.formTarget
      : (!incomingSource.isEmpty ? incomingSource : inspectCardId)
    if !nextInspect.isEmpty {
      inspectCardId = nextInspect
    }
    if selectedEdgeIds.isEmpty, let first = sourceRoutes.first {
      selectedEdgeIds.insert(first.id)
    }
  }

  private func loadRouteForEdit(_ route: SineItem) {
    editingEdgeId = route.id
    editingRevision = route.count("revision")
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
    editingEdgeId = ""
    editingRevision = 0
    edgeLabel = ""
    edgeInstruction = ""
    triggerMode = "auto"
    autoSubmit = false
  }

  private func buildTriggerPayload(mode: String) -> DeskObject {
    var payload: DeskObject = [
      "sourceId": sourceCardId,
      "mode": mode,
      "autoSubmit": mode == "remove" ? false : autoSubmit,
    ]
    if !editingEdgeId.isEmpty {
      payload["edgeId"] = editingEdgeId
      payload["revision"] = editingRevision
    }
    if useNewCard || targetCardId.isEmpty {
      payload["botId"] = targetBotId
      payload["label"] = edgeLabel.trimmed
      payload["instruction"] = edgeInstruction.trimmed
    } else {
      payload["targetId"] = targetCardId
      if editingEdgeId.isEmpty && bots.routes.contains(where: { $0["mode"] == "reference" && $0["sourceId"] == sourceCardId && $0["targetId"] == targetCardId }) {
        payload["upgradeReference"] = true
      }
    }
    return payload
  }

  private func triggerConfirmSummary() -> String {
    var parts: [String] = []
    let source = sourceTask?["shortId"] ?? shortIdTail(sourceCardId)
    let target = useNewCard ? edgeLabel.trimmed : (targetTask?["shortId"] ?? shortIdTail(targetCardId))
    parts.append("从 \(source) 递交到 \(target)")
    parts.append("仅传表单和明确选择的交付结果。若已有同向摘要引用，将升级为触发连线，历史任务不会补跑。")
    parts.append("触发模式：\(triggerMode == "auto" ? "自动触发" : "手动接收")")
    parts.append("自动提交：\(autoSubmit ? "开启" : "关闭")")
    if let bot = targetBotItem {
      let armed = bot.count("armed") == 1
      parts.append("目标 Bot（\(bot["name"].or(bot.id))）ARM 实际状态：\(armed ? "已开启" : "已关闭")")
      parts.append("白名单：\(whitelistSummary(for: bot))")
      parts.append("额度：\(quotaSummary(for: bot, fanout: bot.count("fanout")))")
    }
    return parts.joined(separator: "\n")
  }

  private func sendTrigger(_ payload: DeskObject, isRemove: Bool) {
    guard onlineReady, !bots.busy else { return }
    pendingOp = .trigger
    receiptBaseline = bots.formReceipt
    bots.send(model, "workbench.configureTrigger", payload)
    if isRemove && !editingEdgeId.isEmpty {
      resetTriggerEditor()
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
    let slot = submitSlot(
      jobId: jobId,
      edges: selectedEdges,
      title: title,
      goal: goal,
      checks: checks,
      constraints: constraints,
      includeResult: includeResult,
      newWork: allowNewWork
    )
    let key = CollabKeyStore.getOrCreate(bucket: CollabKeyStore.submitBucket, slot: slot)
    activeSubmitSlot = slot
    pendingOp = .submit
    receiptBaseline = bots.formReceipt

    let targetItems: [DeskObject] = selectedEdges.map { edge in
      ["edgeId": edge.id, "revision": edge.count("revision")]
    }
    bots.send(model, "workbench.submitForm", [
      "jobId": jobId,
      "key": key,
      "targets": targetItems,
      "title": title,
      "goal": goal,
      "checks": checks,
      "constraints": constraints,
      "includeResult": includeResult,
      "newWork": allowNewWork,
    ])
  }

  private func sendResolve(id: String, accept: Bool) {
    guard onlineReady, !bots.busy, !id.isEmpty else { return }
    pendingOp = .resolve
    receiptBaseline = bots.formReceipt
    bots.send(model, "workbench.resolveForm", [
      "id": id,
      "accept": accept,
    ])
  }

  private func sendRetry(jobId: String) {
    guard onlineReady, !bots.busy, !jobId.isEmpty else { return }
    let key = CollabKeyStore.getOrCreate(bucket: CollabKeyStore.retryBucket, slot: jobId)
    activeRetrySlot = jobId
    pendingOp = .retry
    receiptBaseline = bots.formReceipt
    bots.send(model, "workbench.retryForm", [
      "jobId": jobId,
      "key": key,
    ])
  }

  private func loadRounds(cardId: String, offset: Int) {
    guard onlineReady, !cardId.isEmpty else { return }
    bots.send(model, "workbench.listRounds", [
      "cardId": cardId,
      "offset": max(0, offset),
    ])
  }

  private func handleReceiptChange(_ newReceipt: String) {
    guard !newReceipt.isEmpty, newReceipt != receiptBaseline else { return }
    switch pendingOp {
    case .submit:
      CollabKeyStore.clear(bucket: CollabKeyStore.submitBucket, slot: activeSubmitSlot)
      activeSubmitSlot = ""
    case .retry:
      CollabKeyStore.clear(bucket: CollabKeyStore.retryBucket, slot: activeRetrySlot)
      activeRetrySlot = ""
    default:
      break
    }
    pendingOp = .none
    receiptBaseline = newReceipt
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
    guard !cardId.isEmpty else { return "" }
    if let task = findTask(cardId) {
      let latest = task["latestJobId"]
      return latest.isEmpty ? task.id : latest
    }
    if let live = bots.cachedJob(cardId) {
      let latest = live["latestJobId"]
      return latest.isEmpty ? live.id : latest
    }
    return cardId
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
    if fanout > 0 { notes.append("并发上限 \(fanout)") }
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
  let choose: (SineItem) -> Void

  @SineState private var selectedBotFilter = ""
  @SineState private var query = ""

  private var visibleBots: [SineItem] {
    bots.tracks(solo: "")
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
      for item in bots.matches {
        if !selectedBotFilter.isEmpty && item["botId"] != selectedBotFilter { continue }
        if seen.insert(item.id).inserted {
          pool.append(item)
        }
      }
    }

    guard !trimmedQuery.isEmpty else { return pool }
    return pool.filter { item in
      let owner = botNames[item["botId"]] ?? ""
      let haystack = [item["shortId"], item["name"], item["prompt"], item["id"], owner]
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
              let latest = item["latestJobId"]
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
                    if !latest.isEmpty && latest != item.id {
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

private enum CollabKeyStore {
  static let submitBucket = "sine.collab.submitKeys.v1"
  static let retryBucket = "sine.collab.retryKeys.v1"

  static func load(bucket: String, slot: String) -> String? {
    guard !slot.isEmpty,
      let dict = UserDefaults.standard.dictionary(forKey: bucket) as? [String: String],
      let value = dict[slot],
      UUID(uuidString: value) != nil
    else { return nil }
    return value
  }

  static func getOrCreate(bucket: String, slot: String) -> String {
    if let existing = load(bucket: bucket, slot: slot) {
      return existing
    }
    let fresh = UUID().uuidString.lowercased()
    var dict = (UserDefaults.standard.dictionary(forKey: bucket) as? [String: String]) ?? [:]
    dict[slot] = fresh
    UserDefaults.standard.set(dict, forKey: bucket)
    return fresh
  }

  static func clear(bucket: String, slot: String) {
    guard !slot.isEmpty,
      var dict = UserDefaults.standard.dictionary(forKey: bucket) as? [String: String],
      dict.removeValue(forKey: slot) != nil
    else { return }
    if dict.isEmpty {
      UserDefaults.standard.removeObject(forKey: bucket)
    } else {
      UserDefaults.standard.set(dict, forKey: bucket)
    }
  }
}
