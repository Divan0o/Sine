import CryptoKit
import SwiftUI

@MainActor final class BotSlice: ObservableObject {
  // Both readers observe exactly one replacement per cursor, including on disconnect.
  let remote = RemotePairing()
  private struct Projection {
    var tickets = [SineItem]()
    var ticketNotice = ""
    var jobs = [SineItem]()
    var bots = [SineItem]()
    var routines = [SineItem]()
    var skills = [SineItem]()
    var handoffs = [SineItem]()
    var trials = [SineItem]()
    var blockedCount = 0
    var resident = false
    var residentRepair = false
  }
  @Published private var projection = Projection()
  var tickets: [SineItem] { projection.tickets }
  var ticketNotice: String { projection.ticketNotice }
  var jobs: [SineItem] { projection.jobs }
  var bots: [SineItem] { projection.bots }
  var routines: [SineItem] { projection.routines }
  var skills: [SineItem] { projection.skills }
  var handoffs: [SineItem] { projection.handoffs }
  var trials: [SineItem] { projection.trials }
  @Published private(set) var trialHistory = [SineItem]()
  @Published private(set) var trial: SineItem?
  @Published private(set) var nextTrial = ""
  @Published var comparing = false
  private var requestedTrial = ""
  private var historyAnchor = ""
  private var historyOwner = ""
  private var focusTrial = ""
  // Hold only a fingerprint across ambiguous replies and reconnects, never the draft.
  private var trialRequest: (digest: SHA256.Digest, key: String)?
  func clearTrials() {
    focusTrial = ""
    historyOwner = ""
    trial = nil
    trialHistory = []
    nextTrial = ""
    requestedTrial = ""
    historyAnchor = ""
  }
  private func showFinishedTrial(_ model: SineSession) {
    guard comparing, !busy, !focusTrial.isEmpty,
      let current = trials.first(where: { $0.id == focusTrial }),
      !["queued", "running"].contains(current["status"]) else { return }
    focusTrial = ""
    if current.hasTrialReport {
      send(model, "harness.getTrial", ["trialId": current.id])
    }
  }
  var resident: Bool { projection.resident }
  var residentRepair: Bool { projection.residentRepair }
  var blockedCount: Int { projection.blockedCount }
  var activeCount: Int { active.filter { $0["status"] != "blocked" }.count + blockedCount }
  @Published var page: SineItem?
  @Published var detail: SineItem?
  private var reading = ""
  private var blockedOnly = false
  @Published var draft: SkillDraft.BotSteps?
  @Published private(set) var pending = ""
  @Published private(set) var issue = ""
  @Published private(set) var granted = ""
  @Published var target = ""
  @Published var selectedBot = ""
  @Published var prompt = ""
  @Published var editor: SineItem?
  @Published var loaded = false
  @Published var info = SineItem()
  @Published var history = [SineItem]()
  private var requestOwner = ""
  @Published var drafts: [String:String] = [:]
  private var pendingDraft = ""
  private var turnRequest: (SHA256.Digest, String)?
  private var method = ""
  func choose(_ id: String) {
    selectedBot = id
    target = ""
    clearReader()
  }
  func sendTurn(_ model: SineSession, bot: SineItem, previous: String, text: String, draftKey: String) {
    guard !text.trimmed.isEmpty else { return }
    var fields = bot.ownerFields
    fields["previous"] = previous
    fields["prompt"] = text.trimmed
    guard let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { return }
    let fingerprint = SHA256.hash(data: data)
    if turnRequest?.0 != fingerprint { turnRequest = (fingerprint, UUID().uuidString.lowercased()) }
    fields["key"] = turnRequest?.1
    pendingDraft = draftKey
    send(model, "workbench.send", fields)
  }
  private var previousDispatch: (bot: String, prompt: String)?
  private var dispatchKey = UUID().uuidString.lowercased()
  var waiting: [SineItem] { jobs.filter { $0["status"] == "needs_verification" } }
  var active: [SineItem] { jobs.filter { ["running","queued","blocked"].contains($0["status"]) } }
  var busy: Bool { !pending.isEmpty }

  func clearReader() {
    history = []
    page = nil
    detail = nil
    reading = ""
  }
  func disconnected() {
    loaded = false
    info = SineItem()
    remote.clear()
    clearReader()
    comparing = false
    clearTrials()
    pending = ""
    projection = Projection()
    granted = ""
    draft = nil
    issue = ""
  }
  func receive(_ event: String, _ data: SineItem, model: SineSession) {
    if event == "botResult" {
      if remote.receive(data) { return }
      guard busy, data["requestId"] == pending else { return }
      pending = ""
      issue = data["issue"]
      guard issue.isEmpty else { return }
      if method == "workbench.info" {
        var fields = data.child("info").raw
        fields["id"] = requestOwner
        info = SineItem(fields)
      } else if method == "workbench.preferences" {
        send(model, "workbench.info", ["botId":""])
      } else if method == "workbench.create" {
        if !data.id.isEmpty { choose(data.id) }
      } else if method == "bots.setStatus" {
        if editor != nil { editor = nil }
      } else if method == "workbench.send" {
        drafts[pendingDraft] = nil
        turnRequest = nil
        choose(requestOwner)
        target = data.id
        send(model, "workbench.history", ["jobId":target])
      } else if method == "workbench.history" {
        let rows = data.items("history")
        if target == requestOwner && rows.last?.id == target { history = rows }
      } else if method == "harness.startTrial" {
        trialRequest = nil
        if comparing {
          focusTrial = data.id
          trial = nil
          showFinishedTrial(model)
        }
      } else if method == "harness.getTrial" {
        let report = data.child("trial")
        if !requestedTrial.isEmpty && report.id == requestedTrial { trial = report }
      } else if method == "harness.listTrials" {
        let page = data.items("trialHistory")
        guard !historyOwner.isEmpty, page.allSatisfy({ $0["botId"] == historyOwner }) else { return }
        if historyAnchor.isEmpty { trialHistory = page }
        else if historyAnchor == nextTrial { trialHistory += page }
        nextTrial = page.count == 32 ? (page.last?.id ?? "") : ""
      } else if method == "jobs.get" {
        let response = data.child("detail")
        let job = response.child("job")
        guard !reading.isEmpty, job.id == reading, job.id == target,
          (displayedJobs.contains(where: { $0.matchesVersion(job) }) || !displayedJobs.contains(where: { $0.id == job.id })) else { return }
        detail = response
        selectedBot = job["botId"]
        if !job["previousId"].isEmpty { send(model, "workbench.history", ["jobId":job.id]) }
      } else if method == "jobs.list" {
        guard reading == "page" else { return }
        var result = data.child("page").raw
        result["blocked"] = blockedOnly
        page = SineItem(result)
        detail = nil
        target = ""
      } else if method == "bots.create" || method == "bots.update" {
        selectedBot = data.id
        editor = nil
      } else if method == "skills.extractFromJob" {
        draft = SkillDraft.BotSteps(data.child("draft"))
      } else if method == "skills.save" {
        draft = nil
      } else if ["memory.propose", "routines.triggerNow"].contains(method) {
        clearReader()
        target = data.id
        model.showBotReader("botInbox")
      } else if method == "jobs.grantCli" {
        granted = data.id
      } else if ["jobs.dispatchCode", "jobs.handoff"].contains(method) {
        clearReader()
        target = data.id
        model.showBotReader("botJobs")
      } else if method == "jobs.dispatch" {
        prompt = ""
        dispatchKey = UUID().uuidString.lowercased()
        clearReader()
        target = data.id
        model.showBotReader(tickets.contains(where: { $0["jobId"] == target }) ? "botInbox" : "botJobs")
      }
      return
    }
    if data.flag("reset") || !data["issue"].isEmpty {
      remote.clear()
      clearReader()
      comparing = false
      clearTrials()
    }
    if !data["issue"].isEmpty {
      projection = Projection()
      issue = data["issue"]
      return
    }
    let previous = Set(tickets.map { $0["jobId"] } + waiting.map(\.id))
    projection = Projection(tickets: data.items("tickets"), ticketNotice: data["ticketNotice"], jobs: data.items("jobs"),
      bots: data.items("bots"), routines: data.items("routines"), skills: data.items("skills"),
      handoffs: data.items("handoffs"), trials: data.items("trials"),
      blockedCount: data.count("blockedCount"), resident: data.flag("resident"), residentRepair: data.flag("residentRepair"))
    loaded = true
    let current = Set(tickets.map { $0["jobId"] } + waiting.map(\.id))
    model.app.botNotifications.update(before: previous, after: current)
    showFinishedTrial(model)
  }
  func send(_ model: SineSession, _ operation: String, _ fields: DeskObject = [:]) {
    guard !busy, model.online, !model.isAwaitingReconnectState, !model.app.pendingTerminate,
      !model.isAuthorizingOrConfirming else { return }
    var body = fields
    if operation == "harness.startTrial" {
      guard let bytes = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { return }
      let digest = SHA256.hash(data: bytes)
      if trialRequest?.digest != digest { trialRequest = (digest, UUID().uuidString.lowercased()) }
      body["key"] = trialRequest?.key
    }
    if operation == "harness.getTrial" {
      focusTrial = ""
      requestedTrial = fields["trialId"] as? String ?? ""
      trial = nil
    }
    if operation == "harness.listTrials" {
      historyOwner = fields["botId"] as? String ?? ""
      historyAnchor = fields["beforeId"] as? String ?? ""
    }
    if operation == "jobs.get" { reading = fields["jobId"] as? String ?? "" }
    if operation == "jobs.list" {
      reading = "page"
      blockedOnly = fields["blocked"] as? Bool == true
    }
    pending = UUID().uuidString.lowercased()
    issue = ""
    method = operation
    requestOwner = fields["botId"] as? String ?? fields["jobId"] as? String ?? ""
    body["method"] = operation
    body["requestId"] = pending
    if !model.send("bot", body) { pending = "" }
  }
  func dispatch(_ model: SineSession) {
    guard !prompt.trimmed.isEmpty, bots.contains(where: { $0.id == selectedBot }) else { return }
    if let old = previousDispatch, old.bot != selectedBot || old.prompt != prompt {
      dispatchKey = UUID().uuidString.lowercased()
    }
    previousDispatch = (selectedBot, prompt)
    send(model, "jobs.dispatch", ["botId": selectedBot, "prompt": prompt, "key": dispatchKey])
  }
  func isPaused(_ ticket: SineItem) -> Bool {
    guard let task = jobs.first(where: { $0.id == ticket["jobId"] }) else { return false }
    return bots.contains { $0.id == task["botId"] && $0["status"] == "paused" }
  }
  func isAvailable(_ ticket: SineItem) -> Bool {
    !isPaused(ticket) && !busy && !ticket["ref"].isEmpty && ticket.date("expires") > Date()
      && tickets.contains { $0.id == ticket.id && $0["ref"] == ticket["ref"] }
  }
  func decide(_ model: SineSession, _ ticket: SineItem, _ decision: String) {
    guard isAvailable(ticket), ["approve", "reject"].contains(decision) else { return }
    send(model, "approvals.decide", ["ticketId":ticket.id, "ref":ticket["ref"], "decision":decision])
  }
}

extension SineItem {
  var inboxTitle: String { "对话待处理 · " + topicLabel.or("打开原话题") }
}

extension TopicDirectory {
  var inboxRooms: [SineItem] { attentionRooms.filter { $0.count("pending") > 0 } }
}

struct BotSidebar: View {
  @ObservedObject var rooms: DirectorySlice
  let model: SineSession
  @ObservedObject var bots: BotSlice
  var body: some View {
    VStack(spacing: 1) {
      SidebarFooterLink(title: "Needs You", symbol: "tray", badge: bots.tickets.count + bots.waiting.count + rooms.directory.inboxRooms.count) {
        bots.clearReader()
        bots.target = ""
        model.showBotReader("botInbox")
      }
      SidebarFooterLink(title: "In Progress", symbol: "hourglass", badge: bots.activeCount) {
        bots.clearReader()
        model.showBotReader("botJobs")
      }
      SidebarFooterLink(title: "Bots", symbol: "cpu", badge: bots.bots.count) {
        model.show("bots")
      }
      Divider().padding(.vertical, 6)
    }.padding(.horizontal, 10)
  }
}

struct BotPanel: View {
  @ObservedObject private var rooms: DirectorySlice
  init(model: SineSession, bots: BotSlice, mode: String) {
    self.model = model
    self.bots = bots
    self.mode = mode
    _rooms = ObservedObject(wrappedValue: model.directorySlice)
  }
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let mode: String
  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        if bots.busy { ProgressView().controlSize(.small) }
        if !bots.issue.isEmpty { Text(verbatim: bots.issue).foregroundStyle(Ink.warning) }
        Spacer()
        Button("刷新") { bots.send(model, "refresh") }.buttonStyle(QuietButton())
      }
      if mode == "bots" {
        BotEditor(model: model, bots: bots)
      } else if mode == "botInbox" {
        if !bots.ticketNotice.isEmpty { Text(verbatim: bots.ticketNotice).font(.callout).foregroundStyle(Ink.warning) }
        let conversations = rooms.directory.inboxRooms
        if bots.ticketNotice.isEmpty && conversations.isEmpty && bots.waiting.isEmpty && bots.tickets.isEmpty { Text("暂无待审批或待核对的任务。") }
        if let selected = bots.jobs.first(where: { $0.id == bots.target }),
           bots.tickets.contains(where: { $0["jobId"] == selected.id }) || selected["status"] == "needs_verification" {
          ConversationStream.botContext(model, selected)
        }
        if let selected = bots.tickets.first(where: { $0["jobId"] == bots.target }) {
          BotApprovalCard(model: model, bots: bots, ticket: selected)
        }
        ForEach(bots.waiting.sorted { $0.id == bots.target && $1.id != bots.target }) { job in
          VerificationCard(model: model, bots: bots, job: job).id(job.verificationKey)
        }
        ForEach(bots.tickets.filter { $0["jobId"] != bots.target }) { ticket in
          BotApprovalCard(model: model, bots: bots, ticket: ticket)
        }
        ForEach(conversations) { room in
          Button {
            model.openOriginal(room.id, attention: true)
          } label: {
            Label(room.inboxTitle, systemImage: "bubble.left")
          }.buttonStyle(QuietButton())
        }
      } else {
        JobPages(model: model, bots: bots)
        if bots.displayedJobs.isEmpty { Text(bots.page == nil ? "尚无任务。请在 Bots 中选择助手并手动派发。" : "此页没有任务。") }
        if let draft = bots.draft {
          BotSkillEditor(model: model, bots: bots, initial: draft).id(draft.jobId)
        }
        ForEach(bots.displayedJobs.sorted { $0.id == bots.target && $1.id != bots.target }) { job in
          VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: job["name"] + " · " + job["model"]).fontWeight(.medium)
            if job.id == bots.target {
              ConversationStream.botContext(model, job)
              JobEvidence(model:model, bots:bots, job:job)
            } else {
              Text(verbatim: job["prompt"]).lineLimit(3)
              Button("查看任务记录") { bots.readJob(model,job) }
            }
            if bots.evidence(for:job)?.items("actions").isEmpty != false || job["status"] != "completed" {
              Text(verbatim: Self.statusLabel(job)).foregroundStyle(Ink.sub)
              if !job["receipt"].isEmpty { Text(verbatim: job.receiptLabel) }
            }
            if job.id != bots.target && !job["reply"].isEmpty { Text(verbatim: job["reply"]).textSelection(.enabled) }
            if job["trialId"].isEmpty && job["status"] == "completed" && !job["reply"].isEmpty {
              Button("提取技能草案") { bots.send(model, "skills.extractFromJob", ["jobId": job.id]) }
              if let gate = BotGate(rawValue:job["effective"]), gate != .read {
                Button("将回复追加到记忆…") {
                  bots.send(model, "memory.propose", ["jobId": job.id, "addition": job["reply"]])
                }.disabled(job["reply"].utf16.count > 4096)
              }
            }
            if job["trialId"].isEmpty && ["running","needs_approval"].contains(job["status"]) {
              WorkerControls(model: model, bots: bots, job: job)
            }
            if ["needs_approval","needs_verification"].contains(job["status"]) {
              Button("前往核对") { bots.target = job.id; model.showBotReader("botInbox") }
            }
            if ["queued","running","needs_approval","blocked"].contains(job["status"]) {
              Button(job["trialId"].isEmpty ? "取消任务" : "取消本组对照") {
                bots.send(model, "jobs.cancel", ["jobId":job.id])
              }
            }
          }.frame(maxWidth: .infinity, alignment: .leading).card(Ink.chip)
        }
      }
    }.disabled(bots.busy || !model.online)
  }
  static func statusLabel(_ job: SineItem) -> String {
    if job["status"] == "blocked" && !job["statusNote"].isEmpty { return job["statusNote"] }
    return status[job["status"]] ?? "请核对任务状态"
  }
  private static let status = ["queued":"排队中","running":"正在执行","needs_approval":"等待批准",
    "needs_verification":"执行结果待核对","blocked":"已暂停，请核对原账号、模型、会话和工作区。",
    "failed":"任务未完成","cancelled":"已取消","expired":"审批已过期","completed":"已完成"]
}

struct VerificationCard: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let job: SineItem
  @SineState private var confirming = false
  private func verify(_ choice: String) {
    bots.verify(model, job, choice)
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Label(job["name"] + " · " + job["model"], systemImage: "exclamationmark.triangle")
        .foregroundStyle(Ink.warning)
      if bots.target != job.id { Text(verbatim: job["prompt"]).textSelection(.enabled) }
      Text(verbatim: job.verificationNotice)
      JobEvidence(model:model, bots:bots, job:job)
      if job["trialId"].isEmpty {
        Button(job.completionLabel) { verify("completed") }
        Button(job["actionKind"] == "provider.send" ? "确认未发生并重发…" : "确认未完成并重试…") { confirming = true }
          .confirmationDialog("重试可能重复执行或消耗额度", isPresented: $confirming, titleVisibility: .visible) {
            Button("我已核对，重试一次", role: .destructive) { verify("resend") }
          }
      }
      Button("中止任务") { verify("abort") }
    }.frame(maxWidth: .infinity, alignment: .leading).card(Ink.chip)
  }
}

private struct WorkerControls: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let job: SineItem
  @SineState private var confirm = false
  @SineState private var worker = ""
  @SineState private var task = ""
  @SineState private var level = ""
  var body: some View {
    if job.count("depth") < 2 {
      DisclosureGroup("委派给其他 Bot") {
        VStack(alignment: .leading, spacing: 8) {
          Picker("执行助手", selection: $worker) {
            Text("请选择").tag("")
            ForEach(bots.bots.filter { $0.id != job["botId"] }) { bot in
              Text(verbatim: bot["name"]).tag(bot.id)
            }
          }
          Picker("本次权限", selection: $level) {
            Text("双方权限交集").tag("")
            Text("只读").tag("L0_READONLY")
            Text("隔离文件读写").tag("L1A_FILE_IO")
            Text("L1b 权限上限").tag("L1B_SANDBOX_EXEC")
          }
          Text("这里只委派文字任务。选择 L1b 不会运行脚本或创建工作树。超出双方权限交集需单独审批，外发仍需确认。")
            .font(.caption).foregroundStyle(Ink.sub)
          TextField("子任务说明", text: $task, axis: .vertical).sineField()
          Button("提交委派") {
            var fields: DeskObject = ["parentId":job.id,"botId":worker,"prompt":task,
              "key":UUID().uuidString.lowercased()]
            if !level.isEmpty { fields["requested"] = level }
            bots.send(model, "jobs.handoff", fields)
          }.disabled(worker.isEmpty || task.trimmed.isEmpty)
        }
      }
    }
    Button("授权本机 sine CLI…") { confirm = true }
      .confirmationDialog("允许本机 CLI 查询、取消此任务或发起受控委派？", isPresented: $confirm, titleVisibility: .visible) {
        Button("授权此任务，最长十分钟") { bots.send(model, "jobs.grantCli", ["jobId":job.id]) }
      }
    if bots.granted == job.id {
      Text("已生成任务授权文件。请勿分享。").foregroundStyle(Ink.sub)
      Text(verbatim: job.id).font(.caption.monospaced()).textSelection(.enabled)
    }
  }
}
