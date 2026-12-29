import AppKit
import SwiftUI
import UniformTypeIdentifiers

struct TaskConversation: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  @ObservedObject private var progress: TaskPreview
  @SineState private var following = true
  @SineState private var unread = false
  @SineState private var readingID: String?
  init(model: SineSession, bots: BotSlice, bot: SineItem) {
    self.model = model
    self.bots = bots
    self.bot = bot
    self.progress = bots.progress
  }

  @SineState private var rename = false
  @SineState private var name = ""
  @SineState private var readingTurn: SineItem?
  @SineState private var pendingAnchor = ""
  @SineState private var pendingCount = 0

  private static let allowedEfforts: Set<String> = ["low", "medium", "high", "xhigh"]

  private var readOnly: Bool {
    bot["status"] == "archived" || !BotChoice.providers.contains(bot["provider"])
  }
  private var isWorker: Bool { bot["role"] == "worker" }
  private var isExplicitNew: Bool { bots.target.isEmpty }

  // Resolve once per render. A lane outside the recent projection can require
  // a search across multiple pages and a copy of the live transcript.
  private var rawTargetJob: SineItem?
  private var actualJobId: String?
  private func resolveTarget() -> SineItem? {
    guard !bots.target.isEmpty else { return nil }
    if let live = bots.cachedJob(bots.target) {
      let hasProgress = live["status"] == "running" && !progress.text.isEmpty
      if !hasProgress && bots.history.isEmpty { return live }
      var row = live.raw
      let execId = actualJobId
      if let turn = bots.history.last, let execId, turn.id == execId {
        for key in ["message","reply"] where !turn[key].isEmpty { row[key] = turn[key] }
      }
      if hasProgress { row["partial"] = progress.text }
      return SineItem(row)
    }
    if let detailJob = bots.detail?.child("job"), !detailJob.id.isEmpty {
      if detailJob.id == bots.target
        || (!detailJob["cardId"].isEmpty && detailJob["cardId"] == bots.target)
        || (bots.executionId(for: bots.target) == detailJob.id) {
        return detailJob
      }
    }
    return nil
  }

  private var job: SineItem? {
    guard let item = rawTargetJob, item["botId"] == bot.id else { return nil }
    return item
  }

  private func executionItem(for job: SineItem, id: String) -> SineItem {
    guard job.id != id else { return job }
    var raw = job.raw
    raw["id"] = id
    return SineItem(raw)
  }

  private var targetMismatch: Bool {
    guard let raw = rawTargetJob else { return false }
    return !raw["botId"].isEmpty && raw["botId"] != bot.id
  }

  private var isProjectWaitingCard: Bool {
    guard !isExplicitNew, let job else { return false }
    return job.isProjectCard && job["status"] == "waiting"
  }

  private var isBlankManualCard: Bool {
    guard !isExplicitNew, let job else { return false }
    return job.isBlankManualCard
  }

  private var isBlankReceiverCard: Bool {
    guard !isExplicitNew, let job else { return false }
    return job.isBlankReceiverCard
  }

  private var isWaitingReceiver: Bool {
    isBlankReceiverCard
  }

  private var isEmptyCard: Bool {
    guard !isExplicitNew, let job else { return false }
    return job.isBlankCard && !job.isBlankManualCard
  }

  private var canContinue: Bool {
    guard !isWorker, let job, actualJobId != nil else { return false }
    return job["status"] == "completed" && job["trialId"].isEmpty
  }

  private var previous: String {
    canContinue ? (job?.id ?? "") : ""
  }

  private var draftKey: String {
    bots.draftKey(bot.id, bots.target)
  }

  private var bodyOnlyBinding: Binding<Bool> {
    let key = draftKey
    return Binding(
      get: { bots.composer.isBodyOnly(key) },
      set: { enabled in
        _ = bots.composer.setBodyOnly(enabled, for: key)
      }
    )
  }

  private var matchedModel: SineItem? {
    let provider = bot["provider"]
    let modelId = bot["model"]
    guard !provider.isEmpty, !modelId.isEmpty else { return nil }
    return model.models.first { $0["member"] == provider && $0["model"] == modelId }
  }

  private var effortLevels: [SineItem] {
    guard let matched = matchedModel else { return [] }
    return matched.items("levels").filter { Self.allowedEfforts.contains($0.id) }
  }

  private var turns: [SineItem] {
    var seen = Set<String>()
    var rows = [SineItem]()
    let currentExecId = actualJobId ?? ""
    let job = self.job
    for item in bots.history where item["botId"] == bot.id && item.id != job?.id && item.id != currentExecId {
      if seen.insert(item.id).inserted { rows.append(item) }
    }
    if let job {
      let key = currentExecId.isEmpty ? job.id : currentExecId
      if seen.insert(key).inserted { rows.append(job) }
    }
    return rows
  }

  private var upstreamEdges: [SineItem] {
    job?.items("connections").filter { $0.count("input") == 1 } ?? []
  }

  private var validUpstreamCount: Int {
    upstreamEdges.filter { linkStatus($0, jobs: bots.jobs).valid }.count
  }

  var body: some View {
    var page = self
    page.actualJobId = bots.executionId(for: bots.target)
    page.rawTargetJob = page.resolveTarget()
    return page.conversation
  }

  private var conversation: some View {
    VStack(spacing: 0) {
      header
      Divider()
      if let job, isProjectWaitingCard {
        projectWaitingPanel(job)
      } else if let job, !job["projectId"].isEmpty, job.id == job["projectId"] {
        let row = bots.projects.first { $0.id == job.id }
        VStack(alignment:.leading,spacing:12) {
          Label(row?["stage"] ?? "项目协作",systemImage:"square.stack.3d.up").font(.headline)
          Text(verbatim:row?["goal"] ?? job["message"]).lineLimit(5)
          if let row { Text("第 \(row.count("round")) 轮 · 待接收 \(row.count("waiting"))").foregroundStyle(Ink.sub) }
        }.padding(16).frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
      } else {
        contentArea
      }
      if let job, !job["projectId"].isEmpty {
        Button("查看项目与交付") {
          let root = job["projectId"]
          let step: ProjectLocation?
          if let actualJobId { step = actualJobId == root ? nil : .job(actualJobId) }
          else { step = .card(job.id) }
          bots.openProject(model, root: root, step: step)
        }
          .buttonStyle(QuietButton()).padding(8)
      } else if readOnly {
        let disabledProvider = !BotChoice.providers.contains(bot["provider"])
        readOnlyFooter(
          icon: bot["status"] == "archived" ? "archivebox" : "exclamationmark.triangle",
          title: bot["status"] == "archived" ? "已归档 · 仅查看" : "来源已停用 · 仅查看",
          detail: disabledProvider ? "可查看历史记录或进行清理，不可新建或直接发送。" : nil,
          actionTitle: disabledProvider ? "历史与清理" : nil,
          action: disabledProvider ? { bots.settingsPage = "历史记录" } : nil
        )
      } else if isWorker {
        if let job, let execId = actualJobId, job["status"] == "completed", job["reply"].contains("diff --git ") {
          WorkerPatchButton(model: model, bots: bots, jobId: execId).id(execId)
        } else if let job, job["status"] == "completed", actualJobId != nil {
          Text("仅建议 · 未检测到可核对的 Git 补丁").font(.caption).foregroundStyle(Ink.sub)
        } else if job != nil, actualJobId == nil {
          Text("空收件卡 · 暂无执行记录").font(.caption).foregroundStyle(Ink.sub)
        }
        let receiverJobId = isBlankReceiverCard ? job?.id : nil
        readOnlyFooter(
          icon: "person.badge.shield.checkmark",
          title: "Worker · 接收委派与已授权表单",
          detail: "Worker Bot 不支持直派新任务或续聊。",
          actionTitle: receiverJobId != nil ? "连接上游" : nil,
          action: receiverJobId.map { id in
            { bots.connect(model, sourceId: "", targetId: id, targetBot: bot.id) }
          }
        )
      } else if isWaitingReceiver || isEmptyCard {
        let receiverJobId = isWaitingReceiver ? job?.id : nil
        readOnlyFooter(
          icon: isWaitingReceiver ? "tray.and.arrow.down" : "doc",
          title: isWaitingReceiver ? "等待接收中 · 仅查看" : "空任务卡 · 暂无执行记录",
          detail: isWaitingReceiver
            ? "当前收件卡处于等待状态，暂不支持直派或续聊。"
            : "此任务卡尚无实际执行记录，相关操作已禁用。",
          actionTitle: receiverJobId != nil ? "连接上游" : nil,
          action: receiverJobId.map { id in
            { bots.connect(model, sourceId: "", targetId: id, targetBot: bot.id) }
          }
        )
      } else {
        TaskComposer(
          model: model,
          bots: bots,
          composer: bots.composer,
          bot: bot,
          draftKey: draftKey,
          previous: isBlankManualCard ? "" : previous,
          isExplicitNew: isExplicitNew,
          targetLoaded: job != nil,
          targetMismatch: targetMismatch,
          targetJob: job,
          targetExecId: actualJobId,
          hasUpstreamLinks: !upstreamEdges.isEmpty,
          validUpstreamCount: validUpstreamCount,
          supportedProvider: BotChoice.providers.contains(bot["provider"]),
          online: model.online,
          busy: bots.draftBusy(draftKey),
          matchedModel: matchedModel,
          effortLevels: effortLevels,
          bodyOnly: bodyOnlyBinding,
          cardId: isBlankManualCard ? job?.id : nil,
          cardVersion: isBlankManualCard ? job?.cardVersionInt : nil,
          isBlankManualCard: isBlankManualCard
        )
      }
    }
    .frame(minWidth: 216, maxWidth: .infinity, maxHeight: .infinity)
    .background(Ink.page)
    .onChange(of: bot.id) { _, _ in
      rename = false
      name = ""
      readingTurn = nil
      unread = false
      following = true
      pendingAnchor = ""
      pendingCount = 0
    }
    .sheet(item: $readingTurn) { turn in
      ReplyReadingSheet(turn: turn)
    }
    .sheet(isPresented: $bots.comparing, onDismiss: { bots.clearTrials() }) {
      HarnessSheet(model: model, bots: bots, botId: bot.id)
    }
  }

  private func readOnlyFooter(
    icon: String,
    title: String,
    detail: String?,
    actionTitle: String? = nil,
    action: (() -> Void)? = nil
  ) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Image(systemName: icon)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(Ink.sub)
        Text(verbatim: title)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(Ink.sub)
          .lineLimit(1)
        Spacer(minLength: 0)
        if let actionTitle, let action {
          Button(actionTitle, action: action)
            .buttonStyle(QuietButton(pad: 6))
            .font(.system(size: 11, weight: .medium))
        }
      }
      if let detail, !detail.isEmpty {
        Text(verbatim: detail)
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 10)
    .padding(.vertical, 9)
    .background(Ink.chip.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .stroke(Ink.hairline, lineWidth: 1)
    )
    .padding(.horizontal, 8)
    .padding(.vertical, 8)
  }

  private func projectWaitingPanel(_ job: SineItem) -> some View {
    VStack(spacing: 12) {
      Image(systemName: "square.stack.3d.up")
        .font(.system(size: 24))
        .foregroundStyle(bot.trackColor)
      Text(verbatim: job.cardTitle.or("项目保留卡"))
        .font(.system(size: 15, weight: .semibold))
      if !job.cardGoal.isEmpty {
        Text(verbatim: job.cardGoal)
          .font(.system(size: 12))
          .foregroundStyle(Ink.sub)
          .multilineTextAlignment(.center)
      }
    }
    .padding(16)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private func blankCardPanel(_ job: SineItem, isManual: Bool) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        Text(isManual ? "手动草稿卡" : "收件卡")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(isManual ? bot.trackColor : Ink.sub)
          .padding(.horizontal, 7)
          .frame(height: 20)
          .background((isManual ? bot.trackColor : Ink.sub).opacity(0.14), in: Capsule())
        if let version = job.cardVersionInt {
          Text(verbatim: "v\(version)")
            .font(StudioInk.label)
            .foregroundStyle(Ink.sub)
        }
        Spacer(minLength: 4)
        if !readOnly && job.cardVersionInt != nil {
          Button {
            bots.beginEditCard(job)
          } label: {
            Label("编辑", systemImage: "pencil")
              .font(.system(size: 11, weight: .medium))
          }
          .buttonStyle(QuietButton(pad: 6))
          .disabled(bots.cardBusy(job.id) || !model.online)
          .accessibilityIdentifier("edit-card-inline")
        }
      }
      Text(verbatim: job.cardTitle.or(isManual ? "未命名草稿卡" : "未命名收件卡"))
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(Ink.text)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
      if !job.cardGoal.isEmpty {
        Text(verbatim: job.cardGoal)
          .font(.system(size: 12.5))
          .foregroundStyle(Ink.sub)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      } else {
        Text(isManual ? "尚未填写任务目标，可点击「编辑」补充目标与标题。" : "尚未填写收件说明。")
          .font(.system(size: 12))
          .foregroundStyle(Ink.sub)
      }
      Divider().opacity(0.6)
      Text(
        isManual
          ? "首次发送前可编辑标题与目标、选择思考强度、添加附件或配置上下游。建卡和改名不会调用模型。"
          : "等待上游委派或已授权表单投递。可先连接上游或查看收件轮次。"
      )
      .font(.system(size: 11))
      .foregroundStyle(Ink.sub)
      .fixedSize(horizontal: false, vertical: true)
      HStack(spacing: 8) {
        if isManual {
          Button {
            bots.connect(model, sourceId: job.id, targetId: "", targetBot: bot.id)
          } label: {
            Label("配置上下游", systemImage: "point.3.connected.trianglepath.dotted")
              .font(.system(size: 11.5))
          }
          .buttonStyle(QuietButton(pad: 7))
          .disabled(!model.online)
        } else {
          Button {
            bots.connect(model, sourceId: "", targetId: job.id, targetBot: bot.id)
          } label: {
            Label("连接上游 / 轮次", systemImage: "tray.and.arrow.down")
              .font(.system(size: 11.5))
          }
          .buttonStyle(QuietButton(pad: 7))
          .disabled(!model.online)
        }
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.chip.opacity(0.75), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .stroke(Ink.border, lineWidth: 1)
    )
  }

  private var header: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 6) {
        Circle().fill(bot.trackColor).frame(width: 8, height: 8)
        Button {
          name = bot["name"]
          rename = true
        } label: {
          Text(verbatim: bot["name"].or("未命名 Bot"))
            .font(.system(size: 14, weight: .semibold))
            .lineLimit(1)
            .truncationMode(.tail)
        }
        .buttonStyle(.plain)
        .disabled(readOnly)
        .help("重命名")
        .popover(isPresented: $rename) {
          TrackRename(model:model, bots:bots, bot:bot, name:$name, rename:$rename)
        }
        Spacer(minLength: 4)
        Menu {
          if !readOnly {
          Button {
            name = bot["name"]
            rename = true
          } label: {
            Label("重命名…", systemImage: "pencil")
          }
          if let job, job.isIndependentCard, job.cardVersionInt != nil {
            Button {
              bots.beginEditCard(job)
            } label: {
              Label("编辑标题与目标…", systemImage: "square.and.pencil")
            }
          }
          Button {
            bots.beginCreateCard(model, botId: bot.id)
          } label: {
            Label(CardDraftChoice.creationTitle(bot), systemImage: "plus.square")
          }
          .disabled(!CardDraftChoice.isEligibleBot(bot))
          if !isWorker {
            let saved = bots.composer.savedDrafts(for: bot.id)
            if !saved.isEmpty {
              Menu("未发送的草稿") {
                ForEach(saved, id: \.self) { id in
                  let snippet = String((bots.drafts[id] ?? "").prefix(28))
                  let attachCount = bots.composer.attachmentList(id).count
                  let hasExpired = bots.composer.hasExpiredAttachments(id)
                  let attachSuffix = attachCount > 0
                    ? (hasExpired ? " (\(attachCount)附件·已过期)" : " (\(attachCount)附件)")
                    : ""
                  let label = !snippet.isEmpty
                    ? snippet + attachSuffix
                    : (hasExpired ? "附件草稿 (\(attachCount)·已过期)" : "附件草稿 (\(attachCount))")
                  Button(label) {
                    bots.composer.selectDraft(id, for: bot.id)
                    bots.clearReader()
                    bots.target = ""
                    bots.objectWillChange.send()
                  }
                }
              }
            }
          }
          }
          if let job, !job["shortId"].isEmpty {
            Button {
              copyText(job["shortId"])
            } label: {
              Label("复制任务 ID (\(job["shortId"]))", systemImage: "doc.on.doc")
            }
          }
          Divider()
          Button {
            bots.editor = bot
            model.show("bots")
          } label: {
            Label("Bot 设置", systemImage: "slider.horizontal.3")
          }.disabled(readOnly)
          Button {
            bots.layout.collapsed = true
          } label: {
            Label("收起面板", systemImage: "sidebar.right")
          }
        } label: {
          Image(systemName: "ellipsis.circle")
            .font(.system(size: 14, weight: .medium))
            .foregroundStyle(Ink.sub)
            .frame(width: 22, height: 22)
            .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .accessibilityLabel("更多操作")
        .help("更多操作")
        SineGlyph("sidebar.right", "收起面板", size: 13) {
          bots.layout.collapsed = true
        }.accessibilityIdentifier("collapse-conversation")
      }
      HStack(spacing: 6) {
        if let job {
          if !job["shortId"].isEmpty {
            Button {
              copyText(job["shortId"])
            } label: {
              Label(job["shortId"], systemImage: "doc.on.doc")
                .font(StudioInk.label)
                .lineLimit(1)
            }
            .buttonStyle(.plain)
            .foregroundStyle(bot.trackColor)
            .help("复制任务 ID")
          }
          Text(verbatim: (job.isIndependentCard && !job.cardTitle.isEmpty)
            ? job.cardTitle + " · " + BotPanel.statusLabel(job)
            : BotPanel.statusLabel(job))
            .font(.system(size: 11))
            .foregroundStyle(Ink.sub)
            .lineLimit(1)
            .truncationMode(.tail)
        } else if targetMismatch {
          Text("任务不属于此 Bot")
            .font(.system(size: 11))
            .foregroundStyle(Ink.warning)
            .lineLimit(1)
        } else if !isExplicitNew {
          Text("载入任务中…")
            .font(.system(size: 11))
            .foregroundStyle(Ink.sub)
            .lineLimit(1)
        } else {
          Text("新任务")
            .font(.system(size: 11))
            .foregroundStyle(Ink.sub)
            .lineLimit(1)
        }
        Spacer(minLength: 4)
        if !readOnly {
          Button(isWorker ? "新建收件卡" : "新任务") { bots.beginCreateCard(model, botId: bot.id) }
            .disabled(!CardDraftChoice.isEligibleBot(bot))
            .buttonStyle(.plain)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(bot.trackColor)
            .fixedSize()
        }
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
  }

  private var contentArea: some View {
    // Keep one scroll container when crossing between an empty and a populated lane.
    historyStream.overlay {
      if isExplicitNew || targetMismatch { emptyState }
    }
  }

  @ViewBuilder
  private var emptyState: some View {
    if isExplicitNew {
      VStack(spacing: 10) {
        ScopeView(waveform: bot.synth["waveform"], tint: bot.trackColor, animate: false)
          .frame(width: 64, height: 32)
        Text(isWorker ? "等待委派任务" : "开始一项任务")
          .font(.system(size: 15, weight: .semibold))
        Text(isWorker ? "此执行助手仅接收委派，不支持直接派发。" : "在下方输入目标。外发前，你可以核对全文。")
          .font(.system(size: 12))
          .foregroundStyle(Ink.sub)
          .multilineTextAlignment(.center)
      }
      .padding(14)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else if targetMismatch {
      VStack(spacing: 10) {
        Image(systemName: "exclamationmark.triangle")
          .foregroundStyle(Ink.warning)
        Text("当前选中的任务不属于此 Bot。")
          .font(.system(size: 12))
          .foregroundStyle(Ink.sub)
          .multilineTextAlignment(.center)
        if !isWorker {
          Button("开始新任务") { bots.newTask(bot.id) }
            .buttonStyle(QuietButton())
        }
      }
      .padding(14)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  private var historyStream: some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 14) {
          if !isExplicitNew && !targetMismatch {
          if bots.canLoadOlder {
            Button {
              guard let execId = actualJobId, execId == bots.executionId(for: bots.target),
                let first = bots.history.first else { return }
              pendingAnchor = turns.first?.id ?? ""
              pendingCount = turns.count
              bots.send(model, "workbench.history", ["jobId": execId, "beforeId": first.id])
            } label: {
              HStack(spacing: 6) {
                if bots.busy && !pendingAnchor.isEmpty {
                  ProgressView().controlSize(.mini)
                }
                Text("加载更早记录")
              }
              .frame(maxWidth: .infinity)
            }
            .buttonStyle(QuietButton(hot: true))
            .disabled(bots.busy || !model.online || actualJobId == nil || bots.history.isEmpty)
          }
          if let job {
            if isBlankManualCard {
              blankCardPanel(job, isManual: true)
            } else if isBlankReceiverCard {
              blankCardPanel(job, isManual: false)
            } else {
              TaskLinks(
                model: model,
                bots: bots,
                job: job,
                canContinue: canContinue,
                drafts: bots.composer, draftKey: draftKey,
                validUpstreamCount: validUpstreamCount
              ).disabled(readOnly)
            }
          } else {
            missingTargetNotice
          }
          if !isBlankManualCard && !isBlankReceiverCard {
            ForEach(turns) { turn in
              turnView(turn)
                .id(turn.id)
            }
            if let job {
              jobFooter(job)
            }
          }
          }
          Color.clear.frame(height:1).id("conversation-bottom")
            .onAppear { following = true; unread = false }
            .onDisappear { following = false }
        }
        .scrollTargetLayout()
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
      }
      .scrollPosition(id:$readingID,anchor:.top)
      .onChange(of:readingID) { _,id in
        if let id, !bots.target.isEmpty, turns.contains(where:{ $0.id == id }) {
          bots.readingPositions[bots.target] = id
        }
      }
      .onChange(of:progress.text) { _,text in
        guard !text.isEmpty else { return }
        if following { proxy.scrollTo("conversation-bottom",anchor:.bottom) }
        else { unread = true }
      }
      .overlay(alignment:.bottom) {
        if unread {
          Button("有新内容 ↓") { proxy.scrollTo("conversation-bottom",anchor:.bottom); unread = false }
            .padding(6).background(Ink.chip,in:Capsule())
        }
      }
      .onAppear {
        if pendingAnchor.isEmpty, let id = bots.readingPositions[bots.target] ?? job?.id {
          let selected = draftKey
          DispatchQueue.main.async {
            guard selected == bots.draftKey(bots.selectedBot, bots.target) else { return }
            proxy.scrollTo(id, anchor: .top)
          }
        }
      }
      .onChange(of: bots.target) { _, _ in
        unread = false
        pendingAnchor = ""
        pendingCount = 0
        if let id = bots.readingPositions[bots.target] ?? job?.id {
          let selected = draftKey
          DispatchQueue.main.async {
            guard selected == bots.draftKey(bots.selectedBot, bots.target) else { return }
            proxy.scrollTo(id, anchor: .top)
          }
        }
      }
      .onChange(of: turns.map(\.id)) { _, ids in
        guard !pendingAnchor.isEmpty else { return }
        if ids.count > pendingCount, ids.contains(pendingAnchor) {
          let anchor = pendingAnchor
          pendingAnchor = ""
          pendingCount = 0
          let selected = draftKey
          DispatchQueue.main.async {
            guard selected == bots.draftKey(bots.selectedBot, bots.target) else { return }
            proxy.scrollTo(anchor, anchor: .top)
          }
        }
      }
      .onChange(of: bots.busy) { _, isBusy in
        if !isBusy && !pendingAnchor.isEmpty && !bots.canLoadOlder {
          pendingAnchor = ""
          pendingCount = 0
        }
      }
    }
  }

  private var missingTargetNotice: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        if bots.busy { ProgressView().controlSize(.mini) }
        Text(
          bots.busy
            ? "正在读取任务详情…"
            : (actualJobId == nil
              ? "此任务卡暂无实际执行记录，无法读取详情。"
              : "尚未取得此任务详情，草稿仍保持在当前任务。")
        )
          .font(.system(size: 12))
          .foregroundStyle(Ink.sub)
      }
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) {
          reloadTargetButton
          if !isWorker { newTaskButton }
        }
        VStack(alignment: .leading, spacing: 6) {
          reloadTargetButton
          if !isWorker { newTaskButton }
        }
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.chip, in: RoundedRectangle(cornerRadius: 10))
  }

  private var reloadTargetButton: some View {
    Button("重新读取") {
      guard let execId = actualJobId, execId == bots.executionId(for: bots.target) else { return }
      bots.send(model, "jobs.get", ["jobId": execId])
    }
    .buttonStyle(QuietButton(pad: 6))
    .disabled(bots.busy || !model.online || actualJobId == nil)
  }

  private var newTaskButton: some View {
    Button("新任务") { bots.beginCreateCard(model, botId: bot.id) }
      .disabled(!CardDraftChoice.isEligibleBot(bot))
      .buttonStyle(QuietButton(pad: 6))
  }

  private func turnView(_ turn: SineItem) -> some View {
    let promptText = turn["message"].or(turn["prompt"])
    let replyText = turn["reply"].or(turn["partial"])
    let isLong = replyText.count > 235 || replyText.filter { $0 == "\n" }.count > 6
    let streaming = ["running", "queued"].contains(turn["status"])
    return VStack(alignment: .leading, spacing: 8) {
      if !promptText.isEmpty {
        HStack {
          Spacer(minLength: 14)
          Text(verbatim: promptText)
            .font(.system(size: 13))
            .padding(9)
            .background(Ink.chip, in: RoundedRectangle(cornerRadius: 10))
            .textSelection(.enabled)
        }
      }
      HStack(spacing: 6) {
        Text(verbatim: [turn["shortId"], turn["provider"], turn["model"], turn["thinking_level"]].filter { !$0.isEmpty }.joined(separator: " · "))
          .font(StudioInk.label)
          .foregroundStyle(Ink.sub)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 2)
        if !replyText.isEmpty {
          SineGlyph("arrow.up.left.and.arrow.down.right", "独立窗口阅读", size: 11) {
            readingTurn = turn
          }
        }
      }
      if !replyText.isEmpty {
        MessageText(value: replyText, font: 13.5, expand: streaming || !isLong)
          .frame(maxWidth: .infinity, alignment: .leading)
        if isLong {
          Button {
            readingTurn = turn
          } label: {
            Label("全宽阅读", systemImage: "arrow.up.left.and.arrow.down.right")
              .font(.system(size: 12, weight: .medium))
          }
          .buttonStyle(.plain)
          .foregroundStyle(bot.trackColor)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .textSelection(.enabled)
  }

  private func jobFooter(_ job: SineItem) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Divider()
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) {
          Text(verbatim: BotPanel.statusLabel(job))
            .font(.system(size: 12, weight: .medium))
          Spacer(minLength: 4)
          attentionAndCancelButtons(job)
        }
        VStack(alignment: .leading, spacing: 6) {
          Text(verbatim: BotPanel.statusLabel(job))
            .font(.system(size: 12, weight: .medium))
          attentionAndCancelButtons(job)
        }
      }
      if !job["artifact"].isEmpty {
        Text(verbatim: "产物 · " + job["artifact"])
          .font(.system(size: 12))
          .textSelection(.enabled)
      }
      if !job["receipt"].isEmpty {
        Text(verbatim: job.receiptLabel)
          .font(.caption)
          .foregroundStyle(Ink.sub)
      }
      if !job["trialId"].isEmpty || job.usableTrialSource(for: bot.id) {
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 8) { trialButtons(job) }
          VStack(alignment: .leading, spacing: 6) { trialButtons(job) }
        }
      }
      if ["completed", "failed", "needs_verification"].contains(job["status"]) {
        if let execId = actualJobId {
          let execJob = executionItem(for: job, id: execId)
          JobEvidenceSection(model: model, bots: bots, job: execJob)
            .id(execJob.verificationKey)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder
  private func attentionAndCancelButtons(_ job: SineItem) -> some View {
    if bots.needsAttention(job.id) {
      Button("查看并确认") { model.showBotReader("botInbox") }
        .buttonStyle(QuietButton(hot: true, pad: 6))
    }
    if ["running", "queued", "needs_approval", "blocked","completed"].contains(job["status"]),
      job["trialId"].isEmpty, job["projectId"].isEmpty, let id = actualJobId {
      StopBranch(model: model, bots: bots, management: bots.management, jobId: id,
                 finished: job["status"] == "completed")
        .disabled(bots.jobBusy(id) || !model.online)
    }
  }

  @ViewBuilder
  private func trialButtons(_ job: SineItem) -> some View {
    if job.canImprove(with:bot) {
      let execId = actualJobId
      Button("改进回答…") {
        guard let execId else { return }
        var fields = HarnessEngine.model.input("", jobId: execId, adopt: "auto")
        fields.merge(bot.ownerFields) { _, value in value }
        fields["once"] = true
        fields["target"] = "EXPERIENCE.md"
        fields["mode"] = "parallel"
        fields["k"] = 1
        bots.send(model, "harness.startTrial", fields)
      }
      .help(HarnessEngine.model.cost(1, readOnly: bot.trackGate == .read))
      .disabled(execId == nil || bots.jobBusy(execId ?? "") || !model.online)
    }
    Button("对照记录") {
      bots.comparing = true
      bots.send(model, "harness.listTrials", ["botId": bot.id])
    }
    .disabled(!model.online)
  }
}

private struct JobEvidenceSection: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let job: SineItem
  @SineState private var expanded = false

  var body: some View {
    DisclosureGroup("执行记录", isExpanded: $expanded) {
      if bots.busy && bots.evidence(for: job) == nil {
        HStack(spacing: 6) {
          ProgressView().controlSize(.mini)
          Text("正在读取执行记录…")
            .font(.caption)
            .foregroundStyle(Ink.sub)
        }
        .padding(.vertical, 4)
      }
      JobEvidence(model: model, bots: bots, job: job)
        .padding(.top, 4)
    }
    .font(.system(size: 12, weight: .medium))
    .onChange(of: expanded) { _, open in
      if open && bots.evidence(for: job) == nil && !bots.busy && model.online {
        bots.readJob(model, job)
      }
    }
  }
}

private struct TaskComposer: View {
  let model: SineSession
  let bots: BotSlice
  @ObservedObject var composer: WorkbenchDrafts
  let bot: SineItem
  let draftKey: String
  let previous: String
  let isExplicitNew: Bool
  let targetLoaded: Bool
  let targetMismatch: Bool
  let targetJob: SineItem?
  let targetExecId: String?
  let hasUpstreamLinks: Bool
  let validUpstreamCount: Int
  let supportedProvider: Bool
  let online: Bool
  let busy: Bool
  let matchedModel: SineItem?
  let effortLevels: [SineItem]
  @Binding var bodyOnly: Bool
  var cardId: String? = nil
  var cardVersion: Int? = nil
  var isBlankManualCard: Bool = false

  @SineState private var isDropTargeted = false
  @SineState private var isTextDropHovered = false
  @SineState private var linkingFromMenu = false

  private var textBinding: Binding<String> {
    let key = draftKey
    return Binding(
      get: { composer.texts[key] ?? "" },
      set: { composer.texts[key] = $0 }
    )
  }

  private var currentText: String { composer.texts[draftKey] ?? "" }
  private var committedAttachments: [DraftAttachment] { composer.attachmentList(draftKey) }
  private var pendingItems: [PendingDraftAttachment] { composer.pendingList(draftKey) }
  private var hasAnyAttachments: Bool { !committedAttachments.isEmpty || !pendingItems.isEmpty }
  private var hasExpiredAttachments: Bool { composer.hasExpiredAttachments(draftKey) }
  private var hasActiveAttachments: Bool {
    !committedAttachments.isEmpty || composer.hasActivePendingAttachments(draftKey)
  }
  private var isStagingAttachments: Bool { composer.hasActivePendingAttachments(draftKey) }
  private var attachmentIssue: String { composer.attachmentIssues[draftKey] ?? "" }
  private var attachmentCount: Int {
    committedAttachments.count + composer.activePendingCount(draftKey)
  }

  private var storedEffort: String { composer.efforts[draftKey] ?? "" }
  private var effectiveEffort: String {
    effortLevels.contains(where: { $0.id == storedEffort }) ? storedEffort : ""
  }

  private var isAntigravity: Bool { bot["provider"] == "antigravity" }
  private var inactive: Bool { bot["status"] != "active" }
  private var modelOffline: Bool { !online || matchedModel == nil }
  private var isEmptyTargetCard: Bool {
    guard !isExplicitNew, !isBlankManualCard, let targetJob else { return false }
    return targetJob["status"] == "waiting" || (targetExecId?.isEmpty != false)
  }
  private var canContinueTarget: Bool {
    guard let targetJob, let targetExecId, !targetExecId.isEmpty else { return false }
    return targetJob["status"] == "completed"
      && targetJob["trialId"].isEmpty
      && (bots.history.last?.id == targetJob.id || bots.history.last?.id == targetExecId)
  }
  private var canSendTarget: Bool {
    isExplicitNew || (isBlankManualCard && cardId != nil && cardVersion != nil) || canContinueTarget
  }
  private var canLinkExistingTask: Bool {
    guard let targetJob else { return false }
    return targetJob["trialId"].isEmpty && online && !busy
  }
  private var canAddAttachments: Bool {
    supportedProvider && !bodyOnly && attachmentCount < DraftAttachmentLimits.maxCount
  }
  private var canAddImages: Bool {
    canAddAttachments && !isAntigravity
  }

  private var sendDisabled: Bool {
    !supportedProvider
      || inactive
      || (!storedEffort.isEmpty && effectiveEffort.isEmpty)
      || modelOffline
      || isEmptyTargetCard
      || !canSendTarget
      || busy
      || isStagingAttachments
      || hasExpiredAttachments
      || (bodyOnly && !committedAttachments.isEmpty)
      || currentText.trimmed.isEmpty
      || currentText.utf16.count > 4096
  }

  private var effortDisabled: Bool {
    !supportedProvider || inactive || modelOffline || busy || effortLevels.isEmpty
  }

  private var dropHighlighted: Bool {
    (isDropTargeted || isTextDropHovered) && canAddAttachments
  }

  private func submit() {
    guard !composer.refreshExpiredAttachmentIssues(for: draftKey) else { return }
    guard !sendDisabled else { return }
    bots.sendTurn(
      model,
      bot: bot,
      previous: isBlankManualCard ? "" : previous,
      text: currentText,
      draftKey: draftKey,
      thinking: effectiveEffort,
      bodyOnly: isBlankManualCard ? false : bodyOnly,
      attachmentIds: committedAttachments.map(\.id),
      cardId: isBlankManualCard ? cardId : nil,
      cardVersion: isBlankManualCard ? cardVersion : nil
    )
  }

  private func canDispatchStage() -> Bool {
    model.online
      && !model.isAwaitingReconnectState
      && !model.app.pendingTerminate
      && !model.isAuthorizingOrConfirming
  }

  private func isImageURL(_ url: URL) -> Bool {
    if DraftAttachmentSanitizer.isLikelyImageURL(url) { return true }
    if !url.pathExtension.isEmpty,
      let type = UTType(filenameExtension: url.pathExtension),
      type.conforms(to: .image)
    {
      return true
    }
    return false
  }

  private func enqueueURLs(_ urls: [URL], for key: String? = nil) {
    guard !urls.isEmpty else { return }
    guard supportedProvider else { return }
    let targetKey = key ?? draftKey
    let acceptedURLs: [URL]
    let rejectedImage: Bool
    if isAntigravity {
      acceptedURLs = urls.filter { !isImageURL($0) }
      rejectedImage = acceptedURLs.count != urls.count
      if acceptedURLs.isEmpty {
        composer.attachmentIssues[targetKey] = WorkbenchDrafts.antigravityImageUnsupportedMessage
        return
      }
    } else {
      acceptedURLs = urls
      rejectedImage = false
    }
    composer.enqueueAttachmentURLs(
      acceptedURLs,
      for: targetKey,
      allowImages: !isAntigravity,
      canSend: canDispatchStage
    ) { prepared in
      bots.send(model, "workbench.stageAttachment", prepared.rpcFields())
    }
    if rejectedImage {
      composer.attachmentIssues[targetKey] = WorkbenchDrafts.antigravityImageUnsupportedMessage
    }
  }

  private func enqueuePastedImage(_ data: Data, mime: String) {
    guard supportedProvider else { return }
    if isAntigravity {
      composer.attachmentIssues[draftKey] = WorkbenchDrafts.antigravityImageUnsupportedMessage
      return
    }
    composer.enqueuePastedImage(data, mime: mime, for: draftKey, canSend: canDispatchStage) { prepared in
      bots.send(model, "workbench.stageAttachment", prepared.rpcFields())
    }
  }

  private func openAttachmentPanel(imagesOnly: Bool) {
    if imagesOnly && isAntigravity {
      composer.attachmentIssues[draftKey] = WorkbenchDrafts.antigravityImageUnsupportedMessage
      return
    }
    guard canAddAttachments else { return }
    let panel = NSOpenPanel()
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = true
    panel.resolvesAliases = false
    panel.treatsFilePackagesAsDirectories = false
    panel.prompt = "添加"
    panel.message = imagesOnly
      ? "选择单帧 PNG 或 JPEG 图片（≤12MP，单件 ≤8 MiB）"
      : (isAntigravity
        ? "Antigravity 暂不支持图片附件，请选择 UTF-8 文本（最多 6 件，总 ≤16 MiB）"
        : "选择 PNG/JPEG 图片或 UTF-8 文本（最多 6 件，总 ≤16 MiB）")
    if imagesOnly {
      panel.allowedContentTypes = [.png, .jpeg]
    } else {
      var types: [UTType] = isAntigravity
        ? [.utf8PlainText, .plainText, .text, .sourceCode, .json, .commaSeparatedText, .xml]
        : [.png, .jpeg, .utf8PlainText, .plainText, .text, .sourceCode, .json, .commaSeparatedText, .xml]
      if let yaml = UTType(filenameExtension: "yaml") { types.append(yaml) }
      if let yml = UTType(filenameExtension: "yml") { types.append(yml) }
      if let log = UTType(filenameExtension: "log") { types.append(log) }
      if let md = UTType(filenameExtension: "md") { types.append(md) }
      panel.allowedContentTypes = types
    }
    panel.begin { response in
      guard response == .OK else { return }
      enqueueURLs(panel.urls)
    }
  }

  private func handleDrop(_ providers: [NSItemProvider]) -> Bool {
    guard canAddAttachments else {
      if bodyOnly {
        composer.attachmentIssues[draftKey] = DraftAttachmentError.bodyOnlyConflict.localizedDescription
      }
      return false
    }
    let fileProviders = providers.filter {
      $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
    }
    if fileProviders.isEmpty {
      if isAntigravity && providers.contains(where: { $0.hasItemConformingToTypeIdentifier(UTType.image.identifier) }) {
        composer.attachmentIssues[draftKey] = WorkbenchDrafts.antigravityImageUnsupportedMessage
        return true
      }
      return false
    }

    let key = draftKey
    let group = DispatchGroup()
    final class CollectedURLs: @unchecked Sendable {
      let lock = NSLock()
      var urls: [URL] = []
      func append(_ url: URL) {
        lock.lock()
        urls.append(url)
        lock.unlock()
      }
    }
    let collector = CollectedURLs()

    for provider in fileProviders {
      group.enter()
      provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
        defer { group.leave() }
        if let url = item as? URL {
          collector.append(url)
        } else if let data = item as? Data,
          let url = URL(dataRepresentation: data, relativeTo: nil)
        {
          collector.append(url)
        }
      }
    }

    group.notify(queue: .main) {
      let urls = collector.urls
      guard !urls.isEmpty else { return }
      enqueueURLs(urls, for: key)
    }
    return true
  }

  private var placeholder: String {
    if !supportedProvider { return "当前来源暂不支持" }
    if inactive { return "Bot 已暂停，可先起草" }
    if isBlankManualCard { return "输入首发任务内容…" }
    if isExplicitNew { return "输入新任务…" }
    if targetMismatch { return "当前任务不属于此 Bot" }
    if !targetLoaded { return "载入中，可先起草…" }
    if !canContinueTarget { return "当前任务不可继续，可先起草" }
    return "继续对话…"
  }

  private var statusHint: String {
    if !supportedProvider { return "来源已停用 · 仅查看" }
    if !composer.issue.isEmpty { return composer.issue }
    if hasExpiredAttachments { return WorkbenchDrafts.expiredAttachmentMessage }
    if !attachmentIssue.isEmpty { return attachmentIssue }
    if bodyOnly && !committedAttachments.isEmpty { return "仅发正文与附件互斥，请移除附件或关闭仅发正文" }
    if !storedEffort.isEmpty && effectiveEffort.isEmpty { return "原思考强度不可用，请重新选择。" }
    if inactive { return bot["status"] == "paused" ? "Bot 已暂停，可先编辑草稿" : "Bot 未启用，可先编辑草稿" }
    if !online { return "连接已断开，草稿已保留" }
    if matchedModel == nil { return "当前模型离线，可先编辑草稿" }
    if targetMismatch { return "任务不属于此 Bot，无法发送" }
    if !isExplicitNew && !targetLoaded { return "任务详情尚未载入，暂不可发送" }
    if isBlankManualCard && cardVersion == nil { return "卡片版本未知，请刷新轨道后核对。" }
    if !isBlankManualCard, let targetJob, !targetJob["trialId"].isEmpty { return "对照任务不可继续，请点新任务" }
    if !isBlankManualCard, let targetJob, targetJob["status"] != "completed" {
      return "任务\(BotPanel.statusLabel(targetJob))，暂不可继续"
    }
    if isStagingAttachments { return "正在净化并暂存附件…" }
    if currentText.utf16.count > 4096 { return "已超出 4096 字符上限" }
    if !committedAttachments.isEmpty && currentText.trimmed.isEmpty {
      return "已附加 \(committedAttachments.count) 项 · 请补充说明文字"
    }
    if isBlankManualCard {
      if !committedAttachments.isEmpty {
        return "首次发送 · 含 \(committedAttachments.count) 项附件 · 外发必审"
      }
      return "首次发送 · 外发必审"
    }
    if isExplicitNew {
      if !committedAttachments.isEmpty {
        return "含 \(committedAttachments.count) 项附件 · 外发必审"
      }
      return bodyOnly ? "仅发正文 · 外发必审" : "外发必审"
    }
    if bodyOnly {
      return "仅发正文（不附带历史与上游摘要）· 外发必审"
    }
    if !committedAttachments.isEmpty {
      if validUpstreamCount > 0 {
        return "含 \(committedAttachments.count) 项附件 · 可引用 \(validUpstreamCount) 条上游摘要 · 外发必审"
      }
      return "含 \(committedAttachments.count) 项附件 · 外发必审"
    }
    if validUpstreamCount > 0 {
      return "可引用 \(validUpstreamCount) 条上游摘要 · 以审批预览为准"
    }
    if hasUpstreamLinks {
      return "上游摘要待核验 · 可选择仅发正文"
    }
    return "含历史摘要 · 外发必审"
  }

  private var statusIsWarning: Bool {
    !attachmentIssue.isEmpty
      || hasExpiredAttachments
      || !composer.issue.isEmpty
      || (bodyOnly && !committedAttachments.isEmpty)
      || currentText.utf16.count > 4096
      || !supportedProvider
      || inactive
      || modelOffline
      || targetMismatch
      || (isBlankManualCard && cardVersion == nil)
  }

  private var fullModelHelp: String {
    let raw = bot["model"].or("未配置模型")
    let namePart: String
    if let matched = matchedModel, !matched["name"].isEmpty, matched["name"] != raw {
      namePart = "\(matched["name"]) (\(raw))"
    } else {
      namePart = raw
    }
    let providerPart = bot["provider"].isEmpty ? "" : "\(bot["provider"]) · "
    return providerPart + namePart + (matchedModel == nil ? " · 当前离线" : "")
  }

  private var shortModelName: String {
    if let matched = matchedModel, !matched["shortName"].isEmpty {
      return matched["shortName"]
    }
    let raw = bot["model"].or("未配置")
    let leaf = String(raw.split(separator: "/").last ?? Substring(raw))
    if leaf.count <= 12 { return leaf }
    for prefix in ["gpt-", "claude-", "gemini-"] where leaf.hasPrefix(prefix) && leaf.count > prefix.count {
      return String(leaf.dropFirst(prefix.count))
    }
    return leaf
  }

  private var compactEffortLabel: String {
    switch effectiveEffort {
    case "low": return "低"
    case "medium": return "中"
    case "high": return "高"
    case "xhigh": return "极高"
    default:
      if let found = effortLevels.first(where: { $0.id == effectiveEffort }) {
        return found["name"].or(found.id)
      }
      return "默认"
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      VStack(alignment: .leading, spacing: 6) {
        if hasAnyAttachments {
          attachmentStrip
        }

        DraftInput(
          text: textBinding,
          identity: draftKey,
          placeholder: placeholder,
          composer: composer,
          submit: submit,
          onPasteFiles: { enqueueURLs($0) },
          onPasteImage: enqueuePastedImage,
          onDragHover: { hovering in isTextDropHovered = hovering }
        )
        .frame(maxWidth: .infinity, alignment: .leading)

        bottomBar
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 7)
      .background(
        Ink.page,
        in: RoundedRectangle(cornerRadius: 16, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 16, style: .continuous)
          .stroke(
            dropHighlighted ? bot.trackColor : Ink.border,
            lineWidth: dropHighlighted ? 1.5 : 1
          )
      )
      .onDrop(of: [.fileURL, .image], isTargeted: $isDropTargeted, perform: handleDrop)

      HStack(spacing: 4) {
        if isStagingAttachments {
          ProgressView()
            .controlSize(.mini)
            .scaleEffect(0.75)
        }
        Text(verbatim: statusHint)
          .font(.system(size: 10.5))
          .foregroundStyle(statusIsWarning ? Ink.warning : Ink.sub)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(.horizontal, 4)
    }
    .padding(.horizontal, 8)
    .padding(.bottom, 8)
    .padding(.top, 4)
    .onAppear {
      _ = composer.refreshExpiredAttachmentIssues(for: draftKey)
    }
    .onChange(of: online) { _, isOnline in
      composer.handleOnlineChanged(isOnline)
      if isOnline {
        _ = composer.refreshExpiredAttachmentIssues(for: draftKey)
      }
    }
    .onChange(of: draftKey) { _, newKey in
      isDropTargeted = false
      isTextDropHovered = false
      linkingFromMenu = false
      _ = composer.refreshExpiredAttachmentIssues(for: newKey)
    }
  }

  private var attachmentStrip: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(committedAttachments) { item in
          committedChip(item)
        }
        ForEach(pendingItems) { item in
          pendingChip(item)
        }
        if hasExpiredAttachments {
          Button("移除过期附件") {
            composer.removeExpiredAttachments(for: draftKey)
          }
          .buttonStyle(.plain)
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(Ink.warning)
          .padding(.horizontal, 6)
          .padding(.vertical, 4)
          .background(Ink.warning.opacity(0.1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
      }
      .padding(.vertical, 1)
    }
  }

  private func committedChip(_ item: DraftAttachment) -> some View {
    let expired = composer.isAttachmentExpired(item.id)
    return HStack(spacing: 4) {
      if expired {
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.system(size: 10.5))
          .foregroundStyle(Ink.warning)
      } else if let thumb = composer.attachmentThumbnails[item.id], let nsImage = NSImage(data: thumb) {
        Image(nsImage: nsImage)
          .resizable()
          .scaledToFill()
          .frame(width: 18, height: 18)
          .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
      } else {
        Image(systemName: item.isImage ? "photo" : "doc.text")
          .font(.system(size: 10.5))
          .foregroundStyle(bot.trackColor)
      }
      Text(verbatim: item.name)
        .font(.system(size: 10.5, weight: .medium))
        .foregroundStyle(expired ? Ink.warning : Ink.text)
        .lineLimit(1)
        .truncationMode(.middle)
        .frame(maxWidth: 96, alignment: .leading)
      if expired {
        Text("已过期")
          .font(.system(size: 9.5, weight: .semibold))
          .foregroundStyle(Ink.warning)
      }
      Button {
        composer.removeAttachment(item.id, for: draftKey)
      } label: {
        Image(systemName: "xmark.circle.fill")
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("移除附件 \(item.name)")
      .help("移除 \(item.name)")
    }
    .padding(.horizontal, 6)
    .padding(.vertical, 4)
    .background(
      expired ? Ink.warning.opacity(0.1) : Ink.chip,
      in: RoundedRectangle(cornerRadius: 8, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke(expired ? Ink.warning.opacity(0.45) : Ink.hairline, lineWidth: 1)
    )
    .help(expired ? "\(item.name) · 已超过 30 分钟失效，请移除后重新添加" : "\(item.name) · \(item.sizeLabel)")
  }

  private func pendingChip(_ item: PendingDraftAttachment) -> some View {
    let failedMessage: String? = {
      if case .failed(let message) = item.status { return message }
      return nil
    }()
    return HStack(spacing: 4) {
      if let thumb = item.thumbnailData, let nsImage = NSImage(data: thumb) {
        Image(nsImage: nsImage)
          .resizable()
          .scaledToFill()
          .frame(width: 18, height: 18)
          .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
      } else if failedMessage != nil {
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.system(size: 10.5))
          .foregroundStyle(Ink.warning)
      } else {
        ProgressView()
          .controlSize(.mini)
          .scaleEffect(0.68)
          .frame(width: 12, height: 12)
      }
      Text(verbatim: item.name)
        .font(.system(size: 10.5))
        .foregroundStyle(failedMessage != nil ? Ink.warning : Ink.sub)
        .lineLimit(1)
        .truncationMode(.middle)
        .frame(maxWidth: 88, alignment: .leading)
      Button {
        composer.removePendingAttachment(item.id, for: draftKey)
      } label: {
        Image(systemName: "xmark.circle.fill")
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("移除 \(item.name)")
      .help("移除")
    }
    .padding(.horizontal, 6)
    .padding(.vertical, 4)
    .background(
      failedMessage != nil ? Ink.warning.opacity(0.1) : Ink.chip.opacity(0.75),
      in: RoundedRectangle(cornerRadius: 8, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .stroke(failedMessage != nil ? Ink.warning.opacity(0.45) : Ink.hairline, lineWidth: 1)
    )
    .help(failedMessage ?? "正在处理 \(item.name)")
  }

  private var bottomBar: some View {
    HStack(spacing: 4) {
      Menu {
        Button {
          openAttachmentPanel(imagesOnly: false)
        } label: {
          Label("文件…", systemImage: "doc")
        }
        .disabled(!canAddAttachments)

        Button {
          openAttachmentPanel(imagesOnly: true)
        } label: {
          Label(isAntigravity ? "图片…（Antigravity 暂不支持）" : "图片…", systemImage: "photo")
        }
        .disabled(!canAddImages)

        Button {
          DispatchQueue.main.async { linkingFromMenu = true }
        } label: {
          Label("引用已有任务…", systemImage: "link")
        }
        .disabled(!canLinkExistingTask)
        Button { DispatchQueue.main.async { bots.openProject(model) } } label: {
          Label("项目协作…", systemImage: "square.stack.3d.up")
        }

        Divider()

        Button {
          bodyOnly.toggle()
        } label: {
          if bodyOnly {
            Label("仅发正文", systemImage: "checkmark")
          } else {
            Label("仅发正文", systemImage: "text.alignleft")
          }
        }
        .disabled(isExplicitNew || isBlankManualCard || (!bodyOnly && hasActiveAttachments))
      } label: {
        Image(systemName: "plus")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(Ink.text)
          .frame(width: 22, height: 22)
          .background(Ink.chip, in: Circle())
          .contentShape(Circle())
      }
      .menuStyle(.borderlessButton)
      .menuIndicator(.hidden)
      .fixedSize()
      .accessibilityLabel("添加附件或选项")
      .accessibilityIdentifier("composer-plus-menu")
      .help("文件、图片、引用已有任务或仅发正文")
      .popover(isPresented: $linkingFromMenu) {
        if let targetJob {
          LinkDestinations(bots: bots, job: targetJob) { from, to in
            linkingFromMenu = false
            guard targetJob.id == bots.target else { return }
            bots.send(model, "workbench.link", ["upstream": from, "downstream": to, "remove": false])
          }
        }
      }

      HStack(spacing: 3) {
        if let icon = bot["provider"] == "codex" ? LocalIcons.codex : bot["provider"] == "antigravity" ? LocalIcons.agy : nil {
          Image(nsImage: icon)
            .renderingMode(.original)
            .resizable()
            .frame(width: 12, height: 12)
        }
        Text(verbatim: shortModelName)
          .font(.system(size: 11))
          .foregroundStyle(matchedModel == nil ? Ink.warning : Ink.sub)
          .lineLimit(1)
          .truncationMode(.tail)
          .frame(minWidth: 0)
      }
      .help(fullModelHelp)
      .accessibilityLabel("模型 \(fullModelHelp)")

      Spacer(minLength: 2)

      Menu {
        Button {
          composer.efforts[draftKey] = ""
        } label: {
          let title = matchedModel?["automatic"].or("模型默认") ?? "模型默认"
          if effectiveEffort.isEmpty {
            Label(title, systemImage: "checkmark")
          } else {
            Text(verbatim: title)
          }
        }
        ForEach(effortLevels) { level in
          Button {
            composer.efforts[draftKey] = level.id
          } label: {
            let title = level["name"].or(level.id)
            if level.id == effectiveEffort {
              Label(title, systemImage: "checkmark")
            } else {
              Text(verbatim: title)
            }
          }
        }
      } label: {
        HStack(spacing: 2) {
          Image(systemName: "brain")
            .font(.system(size: 10.5))
          Text(verbatim: effortLevels.isEmpty ? "默认" : compactEffortLabel)
            .font(.system(size: 11))
            .lineLimit(1)
        }
        .foregroundStyle(Ink.sub)
        .padding(.horizontal, 4)
        .padding(.vertical, 3)
        .contentShape(Capsule())
      }
      .menuStyle(.borderlessButton)
      .menuIndicator(.hidden)
      .fixedSize()
      .disabled(effortDisabled)
      .accessibilityLabel("思考强度")
      .help(effortLevels.isEmpty ? "当前模型使用默认思考强度" : "选择思考强度")

      Button(action: submit) {
        Image(systemName: "arrow.up")
          .font(.system(size: 12, weight: .bold))
          .foregroundStyle(Color.white)
          .frame(width: 24, height: 24)
          .background(sendDisabled ? Ink.sub.opacity(0.32) : bot.trackColor, in: Circle())
      }
      .buttonStyle(.plain)
      .disabled(sendDisabled)
      .accessibilityLabel("发送")
      .accessibilityIdentifier("send-turn")
      .help(sendDisabled ? statusHint : "发送 (Enter)")
    }
  }
}

// The server checks input links against the exact continuation policy, even
// when the source has fallen outside the recent snapshot. Never infer an
// available source from the independent Harness eligibility of a live row.
private func linkStatus(_ edge: SineItem, jobs: [SineItem]) -> (text: String, valid: Bool) {
  let live = jobs.first { $0.id == edge.id }
  if !edge["trialId"].isEmpty || !(live?["trialId"] ?? "").isEmpty { return ("对照任务", false) }
  let status = live?["status"] ?? edge["status"]
  if !status.isEmpty && status != "completed" { return (BotPanel.statusLabel(live ?? edge), false) }
  if edge.count("input") != 1 { return ("下游任务", false) }
  switch edge["sourceStatus"] {
  case "available": return ("摘要可用", true)
  case "stale": return ("来源已变更", false)
  case "unverified": return ("摘要未通过核验", false)
  default: return ("摘要状态未知", false)
  }
}

// Build the picker only when it opens. The track browser already owns the
// paged task summaries; no eager menu tree on every selection or resize.
private struct LinkDestinations: View {
  @ObservedObject var bots: BotSlice
  let job: SineItem
  let choose: (String, String) -> Void
  @SineState private var query = ""
  private var choices: [SineItem] {
    var seen = Set(job.items("connections").map(\.id))
    seen.insert(job.id)
    let valid = bots.tracks(solo:"").filter { BotChoice.providers.contains($0["provider"]) }
    let owners = Set(valid.map(\.id))
    return (bots.jobs + valid.flatMap { bots.lane($0.id) }).filter { row in
      owners.contains(row["botId"]) && row["trialId"].isEmpty && row["status"] == "completed"
        && seen.insert(row.id).inserted
        && (query.trimmed.isEmpty || (row["shortId"] + " " + row["name"] + " " + row["message"])
          .localizedCaseInsensitiveContains(query.trimmed))
    }
  }
  var body: some View {
    VStack(alignment:.leading, spacing:10) {
      Text("从下次续聊生效，当前审批内容不变。").font(.callout)
      TextField("筛选已载入的任务或短号",text:$query)
      let destinations = choices
      if destinations.isEmpty { Text("暂无匹配的已完成任务").foregroundStyle(Ink.sub) }
      ScrollView {
        LazyVStack(alignment:.leading,spacing:10) {
          ForEach(destinations) { row in
            HStack {
              Text(verbatim:row["shortId"] + " · " + row["name"].or(row["message"])).lineLimit(1)
              Spacer()
              Button("作为上游") { choose(row.id,job.id) }
                .disabled(row["sourceStatus"] != "available")
              if job["status"] == "completed" {
                Button("作为下游") { choose(job.id,row.id) }
                  .disabled(job["sourceStatus"] != "available")
              }
            }
          }
        }
      }.frame(height:200)
    }.padding(14).frame(width:400)
  }
}

private struct TaskLinks: View {
  @SineState private var choosing = false
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let job: SineItem
  let canContinue: Bool
  @ObservedObject var drafts: WorkbenchDrafts
  let draftKey: String
  let validUpstreamCount: Int

  private func edit(_ a: String, _ b: String, _ remove: Bool) {
    bots.send(model, "workbench.link", ["upstream": a, "downstream": b, "remove": remove])
  }

  var body: some View {
    let edges = job.items("connections")
    let hasInputs = edges.contains { $0.count("input") == 1 }
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Text("任务连线")
          .font(.system(size: 12, weight: .semibold))
        Spacer(minLength: 4)
        if job["trialId"].isEmpty {
          Button("连接到…") { choosing = true }
            .popover(isPresented: $choosing) {
              LinkDestinations(bots: bots, job: job) { from, to in
                choosing = false
                guard job.id == bots.target else { return }
                edit(from, to, false)
              }
            }
          .font(.system(size: 11.5))
          .fixedSize()
          .help("下游继续对话时会附带可用上游摘要，仍需审批")
        }
      }
      ForEach(edges) { edge in
        let input = edge.count("input") == 1
        let info = linkStatus(edge, jobs: bots.jobs)
        HStack(spacing: 6) {
          Button((input ? "← " : "→ ") + edge["shortId"]) {
            bots.openClip(model, edge.id)
          }
          .buttonStyle(.plain)
          .font(StudioInk.label)
          .foregroundStyle(Ink.text)
          .lineLimit(1)
          Text(verbatim: info.text)
            .font(.system(size: 10.5))
            .foregroundStyle(info.valid ? Ink.sub : Ink.warning)
            .lineLimit(1)
          Spacer(minLength: 2)
          Button("断开") {
            edit(input ? edge.id : job.id, input ? job.id : edge.id, true)
          }
          .buttonStyle(.plain)
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
        }
      }
      if !edges.isEmpty {
        let note: String = {
          if validUpstreamCount > 0 && drafts.isBodyOnly(draftKey) {
            return "已勾选仅发正文，下次发送不附带上游摘要。"
          }
          if canContinue && validUpstreamCount > 0 {
            return "下次继续对话将附带 \(validUpstreamCount) 条上游摘要，外发前请核对。"
          }
          if hasInputs {
            return "仅已完成、无对照且来源可用的上游摘要会在下次继续对话时附带。"
          }
          return "继续下游对话时附带可用上游摘要，外发前请核对。"
        }()
        Text(verbatim: note)
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .disabled(bots.busy || !model.online)
  }
}

private struct ReplyReadingSheet: View {
  let turn: SineItem
  @Environment(\.dismiss) private var dismiss
  @SineState private var copied = false

  private var promptText: String { turn["message"].or(turn["prompt"]) }
  private var replyText: String { turn["reply"].or(turn["partial"]) }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        Text(verbatim: [turn["shortId"], turn["provider"], turn["model"], turn["thinking_level"]].filter { !$0.isEmpty }.joined(separator: " · "))
          .font(.system(size: 13, weight: .semibold))
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer()
        Button {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(replyText, forType: .string)
          copied = true
          DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied = false }
        } label: {
          Label(copied ? "已复制" : "复制回复", systemImage: copied ? "checkmark" : "doc.on.doc")
        }
        .buttonStyle(QuietButton())
        .disabled(replyText.isEmpty)
        Button("关闭") { dismiss() }
          .buttonStyle(QuietButton())
          .keyboardShortcut(.cancelAction)
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 12)
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          if !promptText.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
              Text("提问")
                .font(.caption.weight(.medium))
                .foregroundStyle(Ink.sub)
              Text(verbatim: promptText)
                .font(.system(size: 14))
                .textSelection(.enabled)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Ink.chip, in: RoundedRectangle(cornerRadius: 12))
            }
          }
          if !replyText.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
              Text("回复")
                .font(.caption.weight(.medium))
                .foregroundStyle(Ink.sub)
              MessageText(value: replyText, font: 15, expand: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
      }
    }
    .frame(
      minWidth: 480, idealWidth: 720, maxWidth: .infinity,
      minHeight: 360, idealHeight: 560, maxHeight: .infinity
    )
    .background(Ink.page)
  }
}

struct TrackRename: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  @Binding var name: String
  @Binding var rename: Bool
  var body: some View {
    HStack(spacing: 8) {
      TextField("Bot 名称", text: $name)
        .sineField()
        .frame(width: 170)
        .onSubmit { saveRename() }
      Button("保存") { saveRename() }
        .disabled(!BotChoice.validName(name) || bots.botBusy(bot.id) || !model.online)
    }
    .padding(12)
  }

  private func saveRename() {
    let trimmed = name.trimmed
    guard BotChoice.validName(trimmed), !bots.botBusy(bot.id), model.online else { return }
    guard let live = bots.currentTrack(bot), live["name"] == bot["name"] else { bots.staleMenu(); return }
    bots.send(model, "workbench.rename", ["botId": bot.id, "name": trimmed])
    rename = false
  }
}
