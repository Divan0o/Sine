import CoreFoundation
import CryptoKit
import SwiftUI

@MainActor final class TaskPreview: ObservableObject {
  @Published var text = ""
}

// Opening settings must not invalidate every task, composer and inbox observer.
@MainActor @Observable final class WorkbenchSettingsNavigation {
  private(set) var isOpen = false
  private(set) var jump: UInt64 = 0
  var section = "" { didSet { jump &+= 1 } }
  var historySelection = ""
  var page: String? {
    didSet {
      if page == "安全与审批" && !section.isEmpty { jump &+= 1 }
      if (oldValue == nil) != (page == nil) { isOpen = page != nil }
      if page != "历史记录" && !historySelection.isEmpty { historySelection = "" }
      if page != "安全与审批" && !section.isEmpty { section = "" }
    }
  }
}

// The same fine-grained observation as settings. A detail receipt should
// invalidate the project view, never rebuild every track and conversation.
@MainActor @Observable private final class ProjectNavigation {
  var visit: UInt64 = 0
  var reading: String?
  var projectsOpen = false
  var projectRoot = ""
  var projectDetail = SineItem()
  var submittedProject = ""
  var projectFocus: ProjectLocation?
  var projectReadError = ""
  var projectSync = [String:FormOperation]()
  var projectPreview = SineItem()
}

// Only small, request-scoped metadata survives a panel switch. No draft text or attachment bytes.
@MainActor @Observable final class FormOperation {
  enum State { case sending, rejected, unknown, syncing, saved, changed, preview }
  let id = UUID().uuidString.lowercased()
  let inspect: UInt64
  let edge, source, target, targetBot, mode, decisionID: String
  let reservation: CollabKeyStore.Entry?
  let accepted: Bool
  var successMessage: String {
    if !decisionID.isEmpty { return accepted ? "已接收投递，请查看最新轮次。" : "已拒绝该投递。" }
    return mode.isEmpty ? "已记录请求，请核对轮次结果。" : "已保存并同步。"
  }
  func notSent() {
    reservation?.finish(committed:false)
    state = .rejected
  }
  let revision: Int
  let automatic: Bool
  var state: State = .sending
  var result = ""
  var impact = SineItem()
  private var stream = ""
  private var floor = 0

  init(_ fields: DeskObject, inspect: UInt64, reservation: CollabKeyStore.Entry? = nil) {
    let item = SineItem(fields)
    self.inspect = inspect
    self.reservation = reservation
    decisionID = item["id"].or(item["root"])
    accepted = item.flag("accept")
    edge = item["edgeId"]
    revision = item.count("revision")
    source = item["sourceId"]
    target = item["targetId"]
    targetBot = item["botId"]
    mode = item["mode"]
    automatic = item.flag("autoSubmit")
  }

  func finish(_ data: SineItem, method: String) {
    guard state == .sending, data["requestId"] == id else { return }
    if method == "workbench.manage" {
      impact = data.child("management")
      state = data["issue"].isEmpty && !impact["digest"].isEmpty ? .preview : .rejected
      return
    }
    result = data.id
    guard data["writeState"] == "committed", !result.isEmpty else {
      if data["writeState"] == "rejected" { notSent() } else { state = .unknown }
      return
    }
    guard decisionID.isEmpty || decisionID == result else { state = .changed; return }
    if let reservation, ![CollabKeyStore.receiverBucket,CollabKeyStore.decisionBucket,CollabKeyStore.projectBucket].contains(reservation.bucket) {
      reservation.finish(committed:true)
    }
    stream = data["projectionId"]
    floor = data.count("projectionSeq")
    guard !stream.isEmpty && floor > 0 else { state = .unknown; return }
    state = .syncing
  }

  func matches(stream: String) -> Bool { self.stream == stream }

  func reconcile(stream: String, sequence: Int, routes: [SineItem]) {
    guard state == .syncing, !stream.isEmpty, sequence > 0,
      self.stream != stream || sequence >= floor else { return }
    reservation?.finish(committed:true)
    guard !mode.isEmpty else { state = .saved; return }
    guard edge.isEmpty || result == edge else { state = .changed; return }
    let current = routes.first { $0.id == result && BotSlice.routeKind($0) == .trigger }
    if mode == "remove" {
      state = current == nil ? .saved : .changed
      return
    }
    guard let row = current, TrackBrowser.strictInt(row.raw["revision"]) == revision + 1,
          row["sourceId"] == source, row["mode"] == mode,
          (target.isEmpty ? row["targetBot"] == targetBot : row["targetId"] == target),
          (row.rawBool("autoSubmit") || TrackBrowser.strictInt(row.raw["autoSubmit"]) == 1) == automatic else { state = .changed; return }
    state = .saved
  }
}

@MainActor final class BotSlice: ObservableObject {
  // Both readers observe exactly one replacement per cursor, including on disconnect.
  let remote = RemotePairing()
  let management = WorkbenchManagement()
  private struct Projection {
    var routes = [SineItem]()
    var tickets = [SineItem]()
    var ticketNotice = ""
    var jobs = [SineItem]()
    var bots = [SineItem]()
    var routines = [SineItem]()
    var skills = [SineItem]()
    var handoffs = [SineItem]()
    var trials = [SineItem]()
    var projects = [SineItem]()
    var blockedCount = 0
    var resident = false
    var residentRepair = false
  }
  // A local selection or editor change must not redraw every other lane.
  // Indices live exactly as long as the cursor projection. Do not retain previous job bodies.
  private var jobIndex = [String: Int]()
  private var latestIndex = [String: Int]()
  private(set) var trackVersion: UInt64 = 0
  private(set) var attentionIDs = Set<String>()
  private(set) var projectStages = [String:String]()
  private(set) var cardAlerts = [String:String]()
  @Published private var projection = Projection() {
    didSet {
      collaborationCache = nil
      trackVersion &+= 1
      attentionIDs = Set(tickets.map { $0["jobId"] }).union(waiting.map(\.id))
      cardAlerts = [:]
      projectStages = Dictionary(projects.map { ($0.id, $0.flag("paused") ? "已暂停" : $0["stage"]) },
        uniquingKeysWith: { _, current in current })
      jobIndex.removeAll(keepingCapacity: true)
      latestIndex.removeAll(keepingCapacity: true)
      for (index, job) in jobs.enumerated() {
        jobIndex[job.id] = index
        let card = job["cardId"]
        guard !card.isEmpty else { continue }
        if job["cardLatest"] == job.id { latestIndex[card] = index }
        guard attentionIDs.contains(job.id) else { continue }
        if cardAlerts[card] != "needs_verification" { cardAlerts[card] = job["status"] }
      }
      attentionIDs.formUnion(cardAlerts.keys)
      if let image = ticketImage, !tickets.contains(where: { $0.id == image["ticketId"] }) { ticketImage = nil }
    }
  }
  var routes: [SineItem] { projection.routes }
  @Published var collaborationOpen = false
  @Published var formRows = [SineItem]()
  @Published var ticketImage: SineItem?
  @Published var formMore = false
  // Build only while inspecting collaboration. No extra work in track rendering.
  struct CollaborationRoutes {
    var byID = [String:SineItem]()
    var related = [String:[SineItem]]()
    var outgoing = [String:[SineItem]]()
    var active = [SineItem]()
    init(_ rows:[SineItem]) {
      for row in rows {
        if byID[row.id] == nil { byID[row.id] = row }
        let source = row["sourceId"], target = row["targetId"]
        related[source,default:[]].append(row)
        if target != source { related[target,default:[]].append(row) }
        guard row["projectId"].isEmpty, row["status"] != "removed", row["status"] != "revoked", row["mode"] != "reference" else { continue }
        active.append(row)
        outgoing[source,default:[]].append(row)
      }
    }
  }
  private var collaborationCache: CollaborationRoutes?
  var collaborationRoutes: CollaborationRoutes {
    if let index = collaborationCache { return index }
    let index = CollaborationRoutes(routes)
    collaborationCache = index
    return index
  }
  @Published private(set) var formRoundsCardId = ""
  @Published private(set) var formRoundsLoading = false
  private var roundsGeneration: UInt64 = 0
  enum WireRouteKind: String, Equatable {
    case trigger
    case reference
    case project
    case revoked
  }
  enum WireInspectAction: String, Equatable {
    case inspect
    case edit
    case rounds
    case remove
  }
  struct InspectedRoute: Equatable {
    let requestId: UInt64
    let edgeId: String
    let revision: Int
    let kind: WireRouteKind
    let sourceId: String
    let targetId: String
    let sourceBot: String
    let targetBot: String
    let sourceShort: String
    let targetShort: String
    let projectId: String
    let mode: String
    let status: String
    let autoSubmit: Bool
    let pending: Int
  }
  nonisolated static func routeKind(_ route: SineItem) -> WireRouteKind {
    if ["removed", "revoked"].contains(route["status"]) { return .revoked }
    if !route["projectId"].isEmpty { return .project }
    if route["mode"] == "reference" { return .reference }
    return .trigger
  }
  @Published private(set) var inspectedRoute: InspectedRoute?
  @Published private(set) var formInspectSeq: UInt64 = 0
  private var routeInspectSeq: UInt64 = 0
  var formSource = "", formTarget = "", formBot = ""
  var formEdgeId = ""
  var formEdgeRevision = 0
  var formRouteAction: WireInspectAction = .inspect
  var tickets: [SineItem] { projection.tickets }
  var ticketNotice: String { projection.ticketNotice }
  var jobs: [SineItem] { projection.jobs }
  var bots: [SineItem] { projection.bots }
  var routines: [SineItem] { projection.routines }
  var skills: [SineItem] { projection.skills }
  var handoffs: [SineItem] { projection.handoffs }
  var trials: [SineItem] { projection.trials }
  var projects: [SineItem] { projection.projects }
  var projectNeeds: [SineItem] {
    projects.filter { !$0.flag("paused") && ($0.count("waiting") > 0 || ["confirming","attention","changes","reissue"].contains($0["state"])) }
  }
  private let projectPage = ProjectNavigation()
  var projectsOpen: Bool {
    get { projectPage.projectsOpen }
    set { projectPage.projectsOpen = newValue }
  }
  private(set) var projectRoot: String {
    get { projectPage.projectRoot }
    set { projectPage.projectRoot = newValue }
  }
  private(set) var projectDetail: SineItem {
    get { projectPage.projectDetail }
    set { projectPage.projectDetail = newValue }
  }
  private var projectRequest: (digest: String, key: String)?
  private var detailRetry = 0
  private var draftEpoch: UInt64 = 0
  private var visit: UInt64 {
    get { projectPage.visit }
    set { projectPage.visit = newValue }
  }
  private var detailStream = ""
  private var lastProject = ""
  private(set) var submittedProject: String {
    get { projectPage.submittedProject }
    set { projectPage.submittedProject = newValue }
  }
  private var projectLaunch: (source:String, root:String, anchor:String, step:ProjectLocation?, token:UInt64)?
  private var projectReturn: (source:String, anchor:String)?
  @Published var inboxAnchor: String?
  var wireAnchor: String?
  private(set) var projectFocus: ProjectLocation? {
    get { projectPage.projectFocus }
    set { projectPage.projectFocus = newValue }
  }
  var projectVisit: UInt64 { visit }
  private(set) var projectReadError: String {
    get { projectPage.projectReadError }
    set { projectPage.projectReadError = newValue }
  }
  private(set) var projectSync: [String:FormOperation] {
    get { projectPage.projectSync }
    set { projectPage.projectSync = newValue }
  }
  lazy var projectDraft = ProjectDraft(self)

  var creatingProject: Bool { pending("workbench.startProject") }
  #if SINE_CHECKS
    var projectReadCount: Int { reads.values.filter { $0.method == "workbench.getProject" }.count }
  #endif
  var projectIsReading: Bool {
    !projectRoot.isEmpty && projectPage.reading == projectRoot
  }
  var pendingProjectEntries: [CollabKeyStore.Entry] {
    CollabKeyStore.entries.filter { $0.bucket == CollabKeyStore.projectBucket || $0.bucket == CollabKeyStore.decisionBucket }
  }
  private func decisionPrefix(_ root:String) -> String {
    CollabKeyStore.fingerprint(Data(root.utf8)) + "."
  }
  func hasUnresolvedDecision(_ root:String) -> Bool {
    let prefix = decisionPrefix(root)
    return pendingProjectEntries.contains { $0.bucket == CollabKeyStore.decisionBucket && $0.slot.hasPrefix(prefix) }
  }
  func canActOnProject(_ detail:SineItem) -> Bool {
    guard loaded, projectsOpen, !detail.id.isEmpty, detail.id == projectRoot,
      detail.id == projectDetail.id, detail.count("revision") == projectDetail.count("revision"),
      detailStream == projectionStream, projectReadError.isEmpty, !projectIsReading,
      !pending("project:" + detail.id), projectSync[detail.id] == nil,
      !hasUnresolvedDecision(detail.id) else { return false }
    return detail.count("revision") >= (projects.first { $0.id == detail.id }?.count("revision") ?? 0)
  }
  func decideProject(_ model:SineSession, detail:SineItem, choice:String) {
    guard canActOnProject(detail) else { return }
    let done = ["completed","cancelled","failed"].contains(detail["state"])
    let method: String
    if ["resume","pause","cancel"].contains(choice) {
      guard !done, choice == "cancel" || choice == (detail.flag("paused") ? "resume" : "pause") else { return }
      method = "workbench.setProjectState"
    } else {
      guard !choice.isEmpty, choice == detail["action"], !detail.flag("paused") else { return }
      method = choice == "confirm" ? "workbench.confirmPlan" : "workbench.resolveProject"
    }
    let revision = detail.count("revision")
    let slot = decisionPrefix(detail.id) + String(revision) + "." + choice
    guard let entry = CollabKeyStore.reserve(bucket:CollabKeyStore.decisionBucket, slot:slot), entry.fresh else {
      issue = "请先核对已有项目决定。"
      return
    }
    let fields:DeskObject = ["root":detail.id, "choice":choice, "revision":revision, "key":entry.key]
    send(model, method, fields, form:FormOperation(fields, inspect:visit, reservation:entry))
  }
  func resolveProjectDelivery(_ model:SineSession, detail:SineItem, delivery:String, accept:Bool) {
    guard canActOnProject(detail), !detail.flag("paused"), !delivery.isEmpty,
      projectDetail.items("rows").contains(where: { $0["delivery"] == delivery }) else { return }
    // A delivery is already idempotent server-side. Reserve its decision locally
    // until a matching receipt and projection, or explicit manual reconciliation.
    let slot = decisionPrefix(detail.id) + "delivery." + String(detail.id.prefix(8)) + "."
      + CollabKeyStore.fingerprint(Data(delivery.utf8)) + (accept ? ".accept" : ".decline")
    guard let entry = CollabKeyStore.reserve(bucket: CollabKeyStore.decisionBucket, slot: String(slot)), entry.fresh else {
      issue = "请先核对已有项目决定。"
      return
    }
    let fields:DeskObject = ["id":delivery, "accept":accept]
    send(model, "workbench.resolveForm", fields, form:FormOperation(fields,inspect:visit,reservation:entry), project:detail.id)
  }
  func invalidateProjectPreview() {
    draftEpoch &+= 1
    projectRequest = nil
    if !projectPreview["pin"].isEmpty { projectPreview = SineItem() }
  }
  private(set) var projectPreview: SineItem {
    get { projectPage.projectPreview }
    set { projectPage.projectPreview = newValue }
  }
  func preflight(for fields: DeskObject) -> SineItem? {
    guard !projectPreview["pin"].isEmpty,
      let digest = CollabKeyStore.fingerprint(fields), projectRequest?.digest == digest
    else { return nil }
    return projectPreview
  }
  func openRecentProject(_ model:SineSession) {
    let id = projects.first(where: { $0.id == lastProject })?.id ?? projects.first?.id ?? ""
    openProject(model,root:id)
  }

  func openProject(_ model: SineSession, root: String = "", anchor: String = "", step: ProjectLocation? = nil) {
    guard !model.isAuthorizingOrConfirming, !model.app.pendingTerminate,
          !editingWorkbench, projectLaunch == nil else { return }
    let source = model.panel?.id ?? (collaborationOpen ? "wires" : "")
    guard source.isEmpty || ["botInbox","botJobs","wires"].contains(source) else { return }
    leaveSettings()
    visit &+= 1
    let focus = step ?? (anchor.isEmpty || anchor == root ? nil : ProjectLocation.job(anchor))
    if projectsOpen && root == projectRoot { reads = reads.filter { $0.value.method != "workbench.getProject" } }
    if !source.isEmpty {
      projectLaunch = (source,root,anchor,focus,visit)
      if source == "wires" { collaborationOpen = false }
      else {
        model.closePanel()
        if model.panel != nil { projectLaunch = nil }
      }
      return
    }
    projectReturn = nil
    enterProject(model,root:root,step:focus)
  }

  func panelDismissed(_ model:SineSession, wires:Bool = false) {
    guard let pending = projectLaunch, (pending.source == "wires") == wires else { return }
    projectLaunch = nil
    guard pending.token == visit, model.panel == nil, !collaborationOpen, !editingWorkbench,
          !settingsNavigation.isOpen,
          !model.isAuthorizingOrConfirming, !model.app.pendingTerminate else { return }
    projectReturn = (pending.source,pending.anchor)
    enterProject(model,root:pending.root,step:pending.step)
  }
  private func enterProject(_ model:SineSession,root:String,step:ProjectLocation?) {
    if !projectsOpen { projectsOpen = true }
    showProject(model,root:root)
    projectFocus = step
  }
  func closeProject(_ model:SineSession) {
    let origin = projectReturn
    projectReturn = nil
    projectLaunch = nil
    visit &+= 1
    projectsOpen = false
    clearProject(projectRoot)
    guard let origin, model.panel == nil else { return }
    if origin.source == "wires" {
      wireAnchor = origin.anchor
      collaborationOpen = true
    } else {
      inboxAnchor = origin.anchor
      model.showBotReader(origin.source)
    }
  }
  func showProject(_ model: SineSession, root: String, retry: Bool = false) {
    if !retry { detailRetry = 0 }
    if root.isEmpty { projectDraft.begin(selectedBot) }
    else if submittedProject == root { submittedProject = "" }
    projectReadError = !root.isEmpty && projectSync[root] != nil ? "已提交，页面同步中。" : ""
    if root != projectRoot {
      visit &+= 1
      projectFocus = nil
      reads = reads.filter { $0.value.method != "workbench.getProject" }
      projectRoot = root
      projectDetail = SineItem()
      if !root.isEmpty { lastProject = root }
    }
    if !root.isEmpty && !projectIsReading && (loaded || projectSync[root] == nil) {
      send(model, "workbench.getProject", ["root": root])
      if !projectIsReading && projectDetail.id != root {
        projectReadError = projectSync[root] != nil ? "已提交，页面同步中。" : "项目暂不可用，请检查连接。"
      }
    }
  }
  func clearProject(_ root: String) {
    guard projectRoot == root && !projectsOpen else { return }
    reads = reads.filter { $0.value.method != "workbench.getProject" }
    projectRoot = ""
    projectFocus = nil
    projectReadError = ""
    detailRetry = 0
    projectDetail = SineItem()
  }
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
  var resident: Bool { loaded ? projection.resident : lastResident }
  var residentRepair: Bool { projection.residentRepair }
  var blockedCount: Int { projection.blockedCount }
  var activeCount: Int { active.filter { $0["status"] != "blocked" }.count + blockedCount }
  @Published var page: SineItem?
  @Published var detail: SineItem?
  private var reading = ""
  private var blockedOnly = false
  @Published var draft: SkillDraft.BotSteps?
  @Published private var writes = [String: Write]()
  @Published private(set) var preferenceIssue = ""
  @Published private(set) var issue = ""
  @Published private(set) var granted = ""
  private(set) var exactHistoryJob = ""
  @Published var target = "" {
    didSet { if target != exactHistoryJob { exactHistoryJob = "" } }
  }
  @Published var selectedBot = ""
  @Published var prompt = ""
  @Published var editor: SineItem?
  @Published var loaded = false
  @Published var info = SineItem()
  @Published var history = [SineItem]()
  let layout = WorkbenchLayout()
  let composer = WorkbenchDrafts()
  @Published var browser = TrackBrowser() { didSet { trackVersion &+= 1 } }
  // Panel commands and the gear must agree on who owns the window.
  var editingWorkbench: Bool { creating || cardCreatorOpen || editingCard != nil }
  var presentingEditor: Bool { collaborationOpen || editingWorkbench || projectLaunch != nil }
  var navigationBlocked: Bool { projectsOpen || presentingEditor }
  func leaveSettings() {
    gear.dismiss()
    if settingsNavigation.isOpen { settingsPage = nil }
  }
  let settingsNavigation = WorkbenchSettingsNavigation()
  let gear = WorkbenchMenuController()
  var settingsPage: String? {
    get { settingsNavigation.page }
    set { settingsNavigation.page = newValue }
  }
  @Published var creating = false
  @Published var cardCreatorOpen = false
  @Published var cardCreatorBotId = ""
  @Published private(set) var cardCreatorIssue = ""
  @Published var editingCard: SineItem? = nil
  @Published private(set) var cardUpdateIssue = ""
  @Published private(set) var cardUpdateSeq: UInt64 = 0
  @Published private(set) var lastUpdatedCardId = ""
  private var cardCreatorRequest: (digest: SHA256.Digest, key: String)?
  @Published var searchFocus = 0
  @Published private(set) var canLoadOlder = false
  let progress = TaskPreview()
  private(set) var preview: String {
    get { progress.text }
    set { if progress.text != newValue { progress.text = newValue } }
  }
  private var retainedBots = [SineItem]()
  var visibleBots: [SineItem] { loaded ? bots : retainedBots }
  var readingPositions = [String:String]()
  var drafts: [String:String] {
    get { composer.texts }
    set { composer.texts = newValue }
  }
  private var selectedByBot = [String:String]()
  // A completed turn is immutable. Retain only bounded, read-only transcript pages,
  // never controls, ticket references, provider handles or partial responses.
  private struct SavedTranscript {
    let owner: String
    let updatedAt: Double
    let rows: [SineItem]
    let hasOlder: Bool
    let bytes: Int
  }
  private var transcripts = [SavedTranscript]()
  private func rememberHistory() {
    guard loaded, !target.isEmpty, let execId = executionId(for: target),
      let current = cachedJob(execId),
      current["botId"] == selectedBot, current["status"] == "completed",
      history.last?.id == execId, history.count <= 60 else { return }
    let bytes = history.reduce(0) { $0 + $1["message"].utf8.count + $1["reply"].utf8.count }
    guard bytes <= 512 * 1024 else { return }
    transcripts.removeAll { $0.rows.last?.id == execId }
    transcripts.append(SavedTranscript(owner:selectedBot, updatedAt:current.number("updatedAt"),
      rows:history, hasOlder:canLoadOlder, bytes:bytes))
    while transcripts.count > 12 || transcripts.reduce(0, { $0 + $1.bytes }) > 2 * 1024 * 1024 {
      transcripts.removeFirst()
    }
  }

  func restoreHistory() -> Bool {
    guard loaded, !target.isEmpty, let execId = executionId(for: target),
      let job = cachedJob(execId), job["status"] == "completed",
      job["botId"] == selectedBot, let saved = transcripts.last(where: {
        $0.owner == selectedBot && $0.rows.last?.id == execId && $0.updatedAt == job.number("updatedAt")
      }) else { return false }
    history = saved.rows
    if canLoadOlder != saved.hasOlder { canLoadOlder = saved.hasOlder }
    return true
  }
  struct SentDraft {
    let key: String, text: String, effort: String, version: String
    let attachmentIds: [String], bodyOnly: Bool
    let selection: Int
    let cardId: String?
    let cardVersion: Int?

    init(
      key: String,
      text: String,
      effort: String,
      version: String,
      attachmentIds: [String] = [],
      bodyOnly: Bool = false,
      selection: Int,
      cardId: String? = nil,
      cardVersion: Int? = nil
    ) {
      self.key = key
      self.text = text
      self.effort = effort
      self.version = version
      self.attachmentIds = attachmentIds
      self.bodyOnly = bodyOnly
      self.selection = selection
      self.cardId = cardId
      self.cardVersion = cardVersion
    }
  }
  private var projectionStream = ""
  private var projectionSequence = 0
  private var syncingForms = [FormOperation]()
  @Published private(set) var formsWaiting = false
  // Only an incoming projection can supersede another stream. A receipt
  // must not advance unrelated writes using the previously displayed snapshot.
  private func reconcileForms(only receipt: FormOperation? = nil) {
    let wasSyncing = projectSync[projectRoot] != nil
    for op in syncingForms where receipt == nil || op === receipt {
      op.reconcile(stream: projectionStream, sequence: projectionSequence, routes: routes)
    }
    syncingForms.removeAll { $0.state != .syncing }
    for (id, op) in projectSync where op.state != .syncing { projectSync[id] = nil }
    if wasSyncing && projectSync[projectRoot] == nil && projectReadError == "已提交，页面同步中。" { projectReadError = "" }
    if projectSync.isEmpty && issue == "已提交，页面同步中。" { issue = "" }
    if formsWaiting != !syncingForms.isEmpty { formsWaiting = !syncingForms.isEmpty }
  }
  private struct Write {
    let form: FormOperation?
    let project: CollabKeyStore.Entry?
    let projectRoot: String
    let draftEpoch, visit: UInt64
    let submittedSequence: UInt64?
    let method: String, owner: String, resource: String
    let draft: SentDraft?
    let uploadKey: String
    let selection: Int
    let cardId: String
  }
  private func pending(_ resource: String) -> Bool {
    writes.values.contains { $0.resource == resource }
  }
  func botBusy(_ id: String) -> Bool { pending("bot:" + id) }
  func cardBusy(_ id: String) -> Bool { pending("card:" + id) }
  func cardCreateBusy(_ botId: String) -> Bool { pending("cardCreate:" + botId) }
  func jobBusy(_ id: String) -> Bool {
    guard !id.isEmpty else { return false }
    if let execId = executionId(for: id), execId != id {
      return pending("job:" + execId)
    }
    return pending("job:" + id)
  }
  func draftBusy(_ key: String) -> Bool { pending("draft:" + key) }
  private func resource(_ operation: String, _ fields: DeskObject, _ draft: SentDraft?) -> String {
    if operation == "workbench.startProject" { return operation }
    if let root = fields["root"] as? String { return "project:" + root }
    if operation == "workbench.stageAttachment" { return operation + (fields["key"] as? String ?? "") }
    if operation == "workbench.createCard" {
      return "cardCreate:" + (fields["botId"] as? String ?? "")
    }
    if operation == "workbench.updateCard" {
      return "card:" + (fields["cardId"] as? String ?? "")
    }
    if let draft { return "draft:" + draft.key }
    if let ticket = fields["ticketId"] as? String {
      return "job:" + (tickets.first { $0.id == ticket }?["jobId"] ?? ticket)
    }
    if let id = fields["jobId"] as? String { return "job:" + id }
    if let id = fields["botId"] as? String { return "bot:" + id }
    if let id = fields["trialId"] as? String { return "trial:" + id }
    return operation
  }
  private struct Read {
    let method: String, owner: String, fields: DeskObject, selection: Int
    let generation: UInt64
    var routeSeq: UInt64 = 0
    var projectStream = ""
    var projectVisit: UInt64 = 0
  }
  private var reads = [String: Read]() {
    didSet {
      guard projectPage.reading != nil || !projectRoot.isEmpty else { return }
      let root = reads.values.first { $0.method == "workbench.getProject" }?.fields["root"] as? String
      if projectPage.reading != root { projectPage.reading = root }
    }
  }
  private var selection = 0
  private var notified = [String:String]()
  private var lastUnfinished = 0
  private var lastResident = false
  private func clearProjection() {
    transcripts.removeAll()
    if loaded { lastUnfinished = unfinishedCount; lastResident = resident; retainedBots = bots }
    loaded = false
    projection = Projection()
  }

  func draftKey(_ id: String, _ job: String) -> String { composer.key(id, job) }
  func choose(_ id: String) {
    if !selectedBot.isEmpty { selectedByBot[selectedBot] = target }
    guard id != selectedBot else { return }
    prepareReaderChange()
    selectedBot = id
    let next = selectedByBot[id] ?? ""
    if target != next { target = next }
    // A cache hit replaces the old page directly; never publish an empty
    // conversation followed by the same page in a single selection.
    if !restoreHistory() { discardHistory() }
  }

  // Track navigation preserves the user's split preference. A hidden pane
  // needs the selection, but should not fetch the previous conversation.
  func selectTrack(_ model: SineSession, _ id: String) {
    choose(id)
    if !layout.collapsed { expandConversation(model) }
  }

  func expandConversation(_ model: SineSession) {
    if layout.collapsed { layout.collapsed = false }
    let readOwner = executionId(for: target) ?? target
    guard !target.isEmpty, history.isEmpty,
      !reads.values.contains(where: {
        $0.selection == selection && ($0.owner == target || $0.owner == readOwner) &&
          ($0.method == "workbench.history" || $0.method == "jobs.get")
      }) else { return }
    openClip(model, target)
  }

  func staleMenu() { issue = "操作对象已经改变，请重新打开菜单。" }

  func currentTrack(_ bot: SineItem) -> SineItem? {
    guard let live = visibleBots.first(where: { $0.id == bot.id }),
          !live.isRemoved, live["status"] == bot["status"], live["provider"] == bot["provider"],
          live["role"] == bot["role"], live["name"] == bot["name"],
          live.count("generation") == bot.count("generation"), live.count("auth_generation") == bot.count("auth_generation") else {
      staleMenu()
      return nil
    }
    return live
  }

  func newTask(_ id: String) {
    choose(id)
    if layout.collapsed { layout.collapsed = false }
    clearReader()
    target = ""
    composer.newTask(id)
  }
  func beginCreateCard(_ model: SineSession, botId: String) {
    cardCreatorIssue = ""
    cardCreatorRequest = nil
    if !botId.isEmpty {
      guard let bot = visibleBots.first(where: { $0.id == botId }), CardDraftChoice.isEligibleBot(bot) else {
        issue = "这条轨道已不可用，请先恢复或重新选择。"
        return
      }
      cardCreatorBotId = bot.id
    } else if !selectedBot.isEmpty,
      let bot = visibleBots.first(where: { $0.id == selectedBot && CardDraftChoice.isEligibleBot($0) }) {
      cardCreatorBotId = bot.id
    } else {
      // No valid track selected: force explicit picker; never fall back to first track.
      cardCreatorBotId = ""
    }
    cardCreatorOpen = true
  }
  func createCard(
    _ model: SineSession, bot: SineItem, kind: String, label: String, instruction: String
  ) {
    let trimmedLabel = label.trimmed
    let trimmedGoal = instruction.trimmed
    let allowedKind = bot["role"] == "worker" ? "receiver" : (kind == "receiver" ? "receiver" : "manual")
    guard model.online, !model.isAwaitingReconnectState, !model.isAuthorizingOrConfirming,
      CardDraftChoice.isEligibleBot(bot),
      CardDraftChoice.validLabel(trimmedLabel), CardDraftChoice.validGoal(trimmedGoal),
      !cardCreateBusy(bot.id)
    else { return }
    var fields = bot.ownerFields
    fields["kind"] = allowedKind
    fields["label"] = trimmedLabel
    fields["instruction"] = trimmedGoal
    guard let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { return }
    let digest = SHA256.hash(data: data)
    if cardCreatorRequest?.digest != digest {
      cardCreatorRequest = (digest, UUID().uuidString.lowercased())
    }
    guard let key = cardCreatorRequest?.key else { return }
    fields["key"] = key
    cardCreatorIssue = ""
    send(model, "workbench.createCard", fields)
  }
  func beginEditCard(_ card: SineItem) {
    cardUpdateIssue = ""
    editingCard = card
  }
  func updateCard(
    _ model: SineSession, bot: SineItem, cardId: String, cardVersion: Int, label: String,
    instruction: String
  ) {
    let trimmedLabel = label.trimmed
    let trimmedGoal = instruction.trimmed
    guard model.online, !model.isAwaitingReconnectState, !model.isAuthorizingOrConfirming,
      !cardId.isEmpty, cardVersion >= 0,
      CardDraftChoice.isEligibleBot(bot),
      CardDraftChoice.validLabel(trimmedLabel), CardDraftChoice.validGoal(trimmedGoal),
      !cardBusy(cardId)
    else { return }
    var fields = bot.ownerFields
    fields["cardId"] = cardId
    fields["cardVersion"] = cardVersion
    fields["label"] = trimmedLabel
    fields["instruction"] = trimmedGoal
    cardUpdateIssue = ""
    send(model, "workbench.updateCard", fields)
  }
  func older(_ model: SineSession) {
    guard canLoadOlder, let first = history.first, let execId = executionId(for: target) else { return }
    send(model, "workbench.history", ["jobId": execId, "beforeId": first.id])
  }

  /// Resolves a card ID or job ID to its exact execution job ID.
  /// - Empty ID or empty waiting receiver card returns `nil`.
  /// - Distinct historical attempt IDs resolve to themselves (never redirected to latest).
  /// - Normal first-round jobs resolve to themselves.
  /// - Cards with rounds/retries resolve to the latest execution job ID.
  func executionId(for cardId: String) -> String? {
    guard !cardId.isEmpty else { return nil }
    if cardId == exactHistoryJob { return cardId }
    if let index = latestIndex[cardId] { return jobs[index].id }
    if let index = jobIndex[cardId] { return Self.resolveExecutionId(jobs[index], for: cardId) }
    if let detailJob = detail?.child("job") {
      if detailJob.id == cardId {
        return Self.resolveExecutionId(detailJob, for: cardId)
      }
      if detailJob["cardId"] == cardId {
        if !detailJob["cardLatest"].isEmpty { return detailJob["cardLatest"] }
        if !detailJob["latestJobId"].isEmpty { return detailJob["latestJobId"] }
        if detailJob["status"] == "waiting" { return nil }
      }
    }
    if page != nil, let pageJob = displayedJobs.first(where: { $0.id == cardId }) {
      return Self.resolveExecutionId(pageJob, for: cardId)
    }
    for lane in browser.lanes.values where lane.displaySet.contains(cardId) {
      if let item = lane.cache[cardId] { return Self.resolveExecutionId(item, for: cardId) }
    }
    if let hit = browser.matches.first(where: { $0.id == cardId }) {
      return Self.resolveExecutionId(hit, for: cardId)
    }
    if formRows.contains(where: { $0["jobId"] == cardId })
      || history.contains(where: { $0.id == cardId })
      || tickets.contains(where: { $0["jobId"] == cardId })
      || browser.matches.contains(where: { $0["latestJobId"] == cardId })
    {
      return cardId
    }
    return nil
  }

  func canonicalCardId(_ id: String) -> String {
    guard !id.isEmpty else { return "" }
    if let index = jobIndex[id], !jobs[index]["cardId"].isEmpty {
      return jobs[index]["cardId"]
    }
    if let detailJob = detail?.child("job"), detailJob.id == id, !detailJob["cardId"].isEmpty {
      return detailJob["cardId"]
    }
    if let hit = browser.matches.first(where: { $0["latestJobId"] == id }) {
      return hit.id
    }
    return id
  }

  nonisolated static func roundRowKey(_ row: SineItem) -> String {
    "\(row.id)|\(row.count("roundNo"))|\(row.count("attempt"))|\(row["jobId"])"
  }

  private static func resolveExecutionId(_ item: SineItem, for id: String) -> String? {
    if !item["cardId"].isEmpty && item["cardId"] != id && item.id == id {
      return item["status"] == "waiting" ? nil : item.id
    }
    if !item["latestJobId"].isEmpty {
      return item["latestJobId"]
    }
    if !item["cardLatest"].isEmpty {
      return item["cardLatest"]
    }
    if item["status"] == "waiting" {
      return nil
    }
    return item.id.isEmpty ? nil : item.id
  }

  private func isWaitingCard(_ id: String) -> Bool {
    if cachedJob(id)?["status"] == "waiting" { return true }
    if browser.matches.first(where: { $0.id == id })?["status"] == "waiting" { return true }
    return false
  }

  private func matchesTargetJob(_ jobId: String) -> Bool {
    guard !target.isEmpty, !jobId.isEmpty else { return false }
    if let resolved = executionId(for: target) {
      return resolved == jobId
    }
    if isWaitingCard(target) { return false }
    return target == jobId
  }

  func cachedJob(_ id: String) -> SineItem? {
    if let index = latestIndex[id], jobs[index].id != id { return Self.cardItem(from: jobs[index]) }
    if let index = jobIndex[id] { return jobs[index] }
    if let job = detail?.child("job"), job.id == id { return job }
    for lane in browser.lanes.values where lane.displaySet.contains(id) {
      if let job = lane.cache[id] { return job }
    }
    return nil
  }
  func sendTurn(_ model: SineSession, bot: SineItem, previous: String, text: String,
    draftKey: String, thinking: String = "", bodyOnly: Bool = false, attachmentIds: [String]? = nil,
    cardId: String? = nil, cardVersion: Int? = nil) {
    let activeCardId = (cardId?.isEmpty == false) ? cardId : nil
    let isCardFirstSend = activeCardId != nil
    let sameTarget = isCardFirstSend
      ? (target == activeCardId)
      : (previous.isEmpty ? target.isEmpty : (target == previous || executionId(for: target) == previous))
    let sameDraftKey = isCardFirstSend
      ? (draftKey == self.draftKey(bot.id, activeCardId ?? ""))
      : (draftKey == self.draftKey(bot.id, previous)
        || (!previous.isEmpty && draftKey == self.draftKey(bot.id, target)))
    guard !draftBusy(draftKey), model.online, !text.trimmed.isEmpty, bot.id == selectedBot, sameTarget,
      BotChoice.providers.contains(bot["provider"]), bot["status"] == "active",
      bot["role"] != "worker",
      sameDraftKey else { return }
    if let activeCardId {
      guard previous.isEmpty, let cardVersion, cardVersion >= 0 else { return }
      if let cached = cachedJob(activeCardId) {
        guard cached["botId"] == bot.id, cached.isBlankManualCard,
          cached.cardVersionInt == cardVersion else { return }
      }
    }
    let resolvedPrevious = isCardFirstSend ? "" : (previous.isEmpty ? "" : (executionId(for: previous) ?? ""))
    if !isCardFirstSend && !previous.isEmpty {
      guard !resolvedPrevious.isEmpty, let job = cachedJob(resolvedPrevious), job["botId"] == bot.id,
        job["status"] == "completed", job["trialId"].isEmpty, history.last?.id == resolvedPrevious else { return }
    }
    let resolvedAttachmentIds = attachmentIds ?? composer.attachmentIDs(draftKey)
    if bodyOnly && !resolvedAttachmentIds.isEmpty {
      issue = "仅发正文与附件不能同时发送，请先调整。"
      return
    }
    if resolvedAttachmentIds.count > DraftAttachmentLimits.maxCount {
      issue = "附件数量不能超过 \(DraftAttachmentLimits.maxCount) 个。"
      return
    }
    if resolvedAttachmentIds.contains(where: { UUID(uuidString: $0) == nil }) {
      issue = "附件标识异常，请移除后重新添加。"
      return
    }
    if !resolvedAttachmentIds.isEmpty,
      resolvedAttachmentIds.count == composer.attachmentList(draftKey).count,
      composer.attachmentTotalBytes(draftKey) > DraftAttachmentLimits.maxTotalBytes {
      issue = "附件总大小超出 16 MiB 上限。"
      return
    }
    var fields = bot.ownerFields
    fields["previous"] = resolvedPrevious
    fields["prompt"] = text.trimmed
    fields["thinking_level"] = thinking.isEmpty ? "default" : thinking
    if let activeCardId, let cardVersion {
      fields["cardId"] = activeCardId
      fields["cardVersion"] = cardVersion
    }
    if bodyOnly && !resolvedPrevious.isEmpty { fields["bodyOnly"] = true }
    if !resolvedAttachmentIds.isEmpty { fields["attachmentIds"] = resolvedAttachmentIds }
    guard let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { return }
    guard let key = composer.submissionKey(draftKey, fields: data),
      let version = composer.submissionVersion(draftKey) else {
      issue = "草稿未能安全保存，请核对后重试。"
      return
    }
    fields["key"] = key
    let sent = SentDraft(
      key: draftKey,
      text: text,
      effort: composer.efforts[draftKey] ?? "",
      version: version,
      attachmentIds: resolvedAttachmentIds,
      bodyOnly: isCardFirstSend ? false : composer.isBodyOnly(draftKey),
      selection: selection,
      cardId: activeCardId,
      cardVersion: isCardFirstSend ? cardVersion : nil
    )
    send(model, "workbench.send", fields, draft:sent)
  }
  private var previousDispatch: (bot: String, prompt: String)?
  private var dispatchKey = UUID().uuidString.lowercased()
  var waiting: [SineItem] { jobs.filter { $0["status"] == "needs_verification" } }
  var active: [SineItem] { jobs.filter { ["running","queued","blocked"].contains($0["status"]) } }
  var busy: Bool { !writes.isEmpty }
  var unfinishedCount: Int {
    if !loaded { return lastUnfinished }
    let ids = Set(active.map(\.id) + waiting.map(\.id) + tickets.map { $0["jobId"] })
    return ids.count + max(0, blockedCount - active.filter { $0["status"] == "blocked" }.count)
  }

  func clearReader() {
    prepareReaderChange()
    discardHistory()
  }
  private func discardHistory() {
    if canLoadOlder { canLoadOlder = false }
    if !history.isEmpty { history = [] }
  }
  private func prepareReaderChange() {
    rememberHistory()
    exactHistoryJob = ""
    selection &+= 1
    preview = ""
    if page != nil { page = nil }
    if detail != nil { detail = nil }
    if !reading.isEmpty { reading = "" }
  }
  func clearRounds(cardId: String = "") {
    roundsGeneration &+= 1
    reads = reads.filter { $0.value.method != "workbench.listRounds" }
    if formRoundsCardId != cardId { formRoundsCardId = cardId }
    if !formRows.isEmpty { formRows = [] }
    if formMore { formMore = false }
    if formRoundsLoading { formRoundsLoading = false }
  }
  func loadRounds(_ model: SineSession, cardId: String, offset: Int) {
    guard !cardId.isEmpty else {
      clearRounds(cardId: "")
      return
    }
    let normalizedOffset = max(0, offset)
    if cardId != formRoundsCardId {
      clearRounds(cardId: cardId)
    } else if normalizedOffset == 0 {
      roundsGeneration &+= 1
      reads = reads.filter { $0.value.method != "workbench.listRounds" }
    } else {
      guard normalizedOffset == formRows.count, formMore else { return }
      roundsGeneration &+= 1
    }
    if !formRoundsLoading { formRoundsLoading = true }
    send(model, "workbench.listRounds", ["cardId": cardId, "offset": normalizedOffset])
  }
  func disconnected() {
    gear.dismiss()
    composer.handleOnlineChanged(false)
    if collaborationOpen { collaborationOpen = false }
    inspectedRoute = nil
    formEdgeId = ""
    formEdgeRevision = 0
    formRouteAction = .inspect
    routeInspectSeq &+= 1
    visit &+= 1
    projectLaunch = nil
    projectReturn = nil
    projectsOpen = false
    invalidateProjectPreview()
    clearProject(projectRoot)
    clearRounds(cardId: "")
    reads.removeAll()
    browser.reset()
    clearProjection()
    info = SineItem()
    remote.clear()
    management.clear()
    clearReader()
    if comparing { comparing = false }
    clearTrials()
    for write in writes.values { write.form?.state = .unknown }
    projectionStream = ""
    projectionSequence = 0
    writes.removeAll()
    if !preferenceIssue.isEmpty { preferenceIssue = "" }
    if !cardCreatorIssue.isEmpty { cardCreatorIssue = "" }
    if !cardUpdateIssue.isEmpty { cardUpdateIssue = "" }
    if !granted.isEmpty { granted = "" }
    if draft != nil { draft = nil }
    if !issue.isEmpty { issue = "" }
  }
  func receive(_ event: String, _ data: SineItem, model: SineSession) {
    if event == "botPreview" {
      guard let execId = executionId(for: target), data["jobId"] == execId,
        let job = cachedJob(execId), job["status"] == "running",
        job.count("attempt") == data.count("attempt"), !layout.collapsed, settingsPage == nil else { return }
      preview = data["partial"]
      return
    }
    if event == "botResult" {
      if remote.receive(data) { return }
      if management.receive(data) { return }
      let id = data["requestId"]
      let read = reads.removeValue(forKey: id)
      let write = writes[id]
      guard let method = read?.method ?? write?.method else { return }
      let requestOwner = read?.owner ?? write?.owner ?? ""
      if let read {
        if method == "workbench.getProject" {
          guard projectsOpen, read.fields["root"] as? String == projectRoot,
            read.projectStream == projectionStream, read.projectVisit == visit else { return }
          if !data["issue"].isEmpty {
            if projectSync[projectRoot] != nil {
              projectReadError = "已提交，页面同步中。"
            } else {
              projectReadError = data["issue"]
              // Drop potentially unauthorized data when no live listing attests this root.
              if detailStream != projectionStream || !projects.contains(where: { $0.id == projectRoot }) {
                projectDetail = SineItem()
              }
            }
            return
          }
        }
        if ["jobs.get","jobs.list","workbench.history"].contains(method), read.selection != selection { return }
        if read.routeSeq != 0 && read.routeSeq != routeInspectSeq { return }
        if !data["issue"].isEmpty {
          if method == "workbench.listRounds" {
            if read.generation == roundsGeneration && formRoundsLoading { formRoundsLoading = false }
          }
          clearRead(method, fields: read.fields)
          if method != "workbench.track" { issue = data["issue"] }
          return
        }
        if method == "workbench.previewImage" {
          let item = data.child("imagePreview")
          if tickets.contains(where: { $0.id == item["ticketId"] }) {
            ticketImage = item
          }
          return
        }
        if method == "workbench.listRounds" {
          let reqCard = read.fields["cardId"] as? String ?? ""
          let reqOffset = TrackBrowser.strictInt(read.fields["offset"]) ?? -1
          let respOffset = TrackBrowser.strictInt(data.raw["offset"])
          guard read.generation == roundsGeneration,
            !reqCard.isEmpty,
            reqCard == formRoundsCardId,
            reqCard == data["cardId"],
            reqOffset >= 0,
            respOffset == reqOffset,
            reqOffset == 0 || reqOffset == formRows.count
          else { return }
          if formRoundsLoading { formRoundsLoading = false }
          let incoming = data.items("rounds")
          if reqOffset == 0 {
            formRows = incoming
          } else if !incoming.isEmpty {
            var seen = Set(formRows.map(Self.roundRowKey))
            let unique = incoming.filter { seen.insert(Self.roundRowKey($0)).inserted }
            if !unique.isEmpty { formRows += unique }
          }
          let nextMore = data.flag("more")
          if formMore != nextMore { formMore = nextMore }
          return
        }
        if method == "workbench.track" { acceptPage(data, fields: read.fields, model:model); return }
        if method == "workbench.search" { acceptSearch(data, fields: read.fields); return }
      } else {
        writes[id] = nil
        if let form = write?.form {
          form.finish(data, method: method)
          if form.state == .syncing {
            if let root = write?.projectRoot, !root.isEmpty { projectSync[root] = form }
            syncingForms.append(form)
            // A different stream already on screen may predate this receipt.
            if form.matches(stream: projectionStream) { reconcileForms(only: form) }
            else if !formsWaiting { formsWaiting = true }
          }
        }
        if let write, method == "workbench.startProject" {
          finishProjectRequest(model, write, data)
          return
        }
        if let write, !write.projectRoot.isEmpty, let op = write.form {
          switch op.state {
          case .saved, .syncing:
            if projectsOpen && write.projectRoot == projectRoot && visit == write.visit {
              if loaded { showProject(model,root:projectRoot) }
              else { projectReadError = "已提交，页面同步中。" }
            }
          case .rejected:
            issue = data["issue"].or("未提交，请刷新后核对。")
            if projectsOpen && write.projectRoot == projectRoot && visit == write.visit { showProject(model,root:projectRoot) }
          default:
            issue = "结果待核对，请先刷新并检查原请求。"
          }
          return
        }
        let failure = data["issue"]
        if method == "workbench.preferences" { preferenceIssue = failure }
        if method == "workbench.move" { loadTrack(model, requestOwner) }
        if !failure.isEmpty {
          if method == "workbench.createCard" { cardCreatorIssue = failure }
          if method == "workbench.updateCard" { cardUpdateIssue = failure }
          if method == "workbench.stageAttachment" {
            _ = composer.failActiveStaging(key: write?.uploadKey ?? "", message: failure)
            return
          }
          if write?.selection == selection || write?.draft == nil { issue = failure }
          return
        }
      }
      if method == "workbench.getProject" {
        let row = data.child("project")
        guard row.id == projectRoot, !row.id.isEmpty else {
          projectReadError = "项目已变化，请重新读取。"
          return
        }
        let expected = projects.first(where: { $0.id == projectRoot })?.count("revision") ?? 0
        guard row.count("revision") >= max(projectDetail.count("revision"), expected) else {
          // Coalesce cursor jumps while the detail read is in flight. Bound retries
          // under persistent lag and keep manual refresh available.
          if detailRetry < 2 {
            detailRetry += 1
            showProject(model, root: projectRoot, retry: true)
          } else { projectReadError = "项目正在更新，请重新读取。" }
          return
        }
        detailRetry = 0
        detailStream = projectionStream
        projectReadError = ""
        projectDetail = row
        return
      }
      if method == "workbench.resolveForm", projectsOpen, !projectRoot.isEmpty {
        showProject(model, root: projectRoot)
      }
      if ["workbench.configureTrigger","workbench.submitForm","workbench.resolveForm","workbench.retryForm"].contains(method) {
        if method == "workbench.configureTrigger",let r = routes.first(where: { $0.id == data.id }) {
          loadTrack(model,r["targetBot"])
        }
        return
      }
      if method == "workbench.info" {
        var fields = data.child("info").raw
        fields["id"] = requestOwner
        info = SineItem(fields)
      } else if method == "workbench.preferences" {
        send(model, "workbench.info", ["botId":""])
      } else if method == "workbench.create" {
        if !data.id.isEmpty {
          creating = false
          choose(data.id)
          if layout.collapsed { layout.collapsed = false }
        }
      } else if method == "workbench.createCard" {
        guard !data.id.isEmpty else {
          cardCreatorIssue = "未收到新卡片标识，请刷新轨道后核对。"
          return
        }
        cardCreatorIssue = ""
        cardCreatorRequest = nil
        cardCreatorOpen = false
        choose(requestOwner)
        if selectedBot == requestOwner {
          clearReader()
          target = data.id
        }
        // Keep conversation pane collapsed until the user explicitly opens it.
        loadTrack(model, requestOwner)
      } else if method == "workbench.updateCard" {
        cardUpdateIssue = ""
        let updatedId = write?.cardId ?? ""
        if !updatedId.isEmpty {
          lastUpdatedCardId = updatedId
          cardUpdateSeq &+= 1
          if editingCard?.id == updatedId {
            editingCard = nil
          }
        }
        loadTrack(model, requestOwner)
      } else if method == "bots.setStatus" {
        if bots.first(where: { $0.id == requestOwner })?["status"] == "archived" { editor = nil }
      } else if method == "workbench.stageAttachment" {
        guard let key = write?.uploadKey, !key.isEmpty else { return }
        guard key == data["key"] else {
          _ = composer.failActiveStaging(key: key, message: "附件回执不匹配，请重新选择。")
          return
        }
        _ = composer.completeActiveStaging(response: data)
      } else if method == "workbench.send" {
        guard let sent = write?.draft, !data.id.isEmpty,
          composer.submissionVersion(sent.key) == sent.version else { return }
        composer.clearIfUnchanged(
          sent.key,
          text: sent.text,
          effort: sent.effort,
          attachmentIds: sent.attachmentIds,
          bodyOnly: sent.bodyOnly
        )
        if selection == sent.selection && selectedBot == requestOwner
          && composer.texts[sent.key] == nil
          && composer.attachmentList(sent.key).isEmpty {
          if let cardId = sent.cardId, !cardId.isEmpty {
            clearReader()
            target = cardId
            loadTrack(model, requestOwner)
          } else {
            let continuation = !target.isEmpty
            clearReader()
            target = data.id
            if continuation { send(model, "workbench.history", ["jobId": target]) }
          }
        }
      } else if method == "workbench.history" {
        guard matchesTargetJob(requestOwner) else { return }
        let rows = data.items("history").map { item -> SineItem in
          var row = item.raw
          row["botId"] = row["botId"] ?? selectedBot
          return SineItem(row)
        }
        guard rows.allSatisfy({ $0["botId"] == selectedBot }) else { return }
        if let before = read?.fields["beforeId"] as? String {
          guard history.first?.id == before else { return }
          let existing = Set(history.map(\.id))
          history.insert(contentsOf: rows.filter { !existing.contains($0.id) }, at: 0)
        } else if rows.last?.id == requestOwner { history = rows }
        canLoadOlder = rows.count == 20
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
        guard !reading.isEmpty, job.id == reading, matchesTargetJob(job.id),
          (displayedJobs.contains(where: { $0.matchesVersion(job) }) || !displayedJobs.contains(where: { $0.id == job.id })) else { return }
        detail = response
        selectedBot = job["botId"]
        revealSelected(model, selectedBot)
        if history.last?.id != job.id && (job["status"] == "completed" || !job["previousId"].isEmpty) { send(model, "workbench.history", ["jobId":job.id]) }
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
      reads.removeAll()
      roundsGeneration &+= 1
      if formRoundsLoading { formRoundsLoading = false }
      remote.clear()
      management.clear()
      clearReader()
      if comparing { comparing = false }
      clearTrials()
    }
    if !data["issue"].isEmpty {
      // A failed post-commit snapshot may precede a definitive write receipt.
      projectionStream = ""
      projectionSequence = 0
      writes = writes.filter { $0.value.form != nil || $0.value.method == "workbench.startProject" }
      if !projectRoot.isEmpty {
        projectReadError = projectSync[projectRoot] != nil ? "已提交，页面同步中。" : "连接中断，请刷新项目。"
      }
      projectDetail = SineItem()
      projectPreview = SineItem()
      projectRequest = nil
      browser.reset()
      clearProjection()
      issue = data["issue"]
      return
    }
    if data.flag("reset") {
      transcripts.removeAll()
      projectDetail = SineItem()
      detailRetry = 0
      invalidateProjectPreview()
    }
    let previousStream = projectionStream
    let incomingStream = data["projectionId"]
    let incomingSequence = data.count("projectionSeq")
    if !data.flag("reset"), !previousStream.isEmpty, projectionSequence > 0,
       incomingStream == previousStream, incomingSequence > 0,
       incomingSequence < projectionSequence {
      return
    }
    let previous = notified
    let oldExec = executionId(for: target)
    let oldStatus = (oldExec.flatMap { cachedJob($0)?["status"] }) ?? cachedJob(target)?["status"]
    let newBots = data.items("bots")
    if projectRequest != nil && projectDraft.authorization(bots) != projectDraft.authorization(newBots) {
      invalidateProjectPreview()
    }
    projection = Projection(routes: data.items("routes"), tickets: data.items("tickets"), ticketNotice: data["ticketNotice"], jobs: data.items("jobs"),
      bots: newBots, routines: data.items("routines"), skills: data.items("skills"),
      handoffs: data.items("handoffs"), trials: data.items("trials"), projects: data.items("projects"),
      blockedCount: data.count("blockedCount"), resident: data.flag("resident"), residentRepair: data.flag("residentRepair"))
    projectionStream = incomingStream
    projectionSequence = incomingSequence
    if previousStream != projectionStream {
      if !previousStream.isEmpty { projectDetail = SineItem(); invalidateProjectPreview() }
      reads = reads.filter { $0.value.method != "workbench.getProject" || $0.value.projectStream == projectionStream }
    }
    let syncedCurrent = !projectRoot.isEmpty && projectSync[projectRoot] != nil
    if !syncingForms.isEmpty { reconcileForms() }
    let becameSynced = syncedCurrent && projectSync[projectRoot] == nil
    if projectsOpen, !projectRoot.isEmpty,
       (becameSynced || projectDetail.id.isEmpty || detailStream != projectionStream ||
        (projects.first(where: { $0.id == projectRoot })?.count("revision") ?? 0) > projectDetail.count("revision")) ,
       (becameSynced || projectReadError.isEmpty || !loaded || data.flag("reset")) ,
       !projectIsReading {
      showProject(model, root: projectRoot)
    }
    if !loaded { loaded = true; retainedBots = []; if !issue.isEmpty { issue = "" } }
    refreshTracks(model, reset: data.flag("reset"))
    let currentExec = executionId(for: target)
    if (currentExec.flatMap { cachedJob($0)?["status"] } ?? cachedJob(target)?["status"]) != "running" { preview = "" }
    if !layout.collapsed, let execId = currentExec, let item = cachedJob(execId), item["status"] == "completed",
       oldStatus != "completed", history.last?.id != execId {
      send(model,"workbench.history",["jobId":execId])
    }
    notified = Dictionary(tickets.map { ($0["jobId"],$0.id) } + waiting.map { ($0.id,$0.verificationKey) },
      uniquingKeysWith:{ _,new in new })
    let stable = Set(previous.keys.filter { notified[$0] == nil || notified[$0] == previous[$0] })
    model.app.botNotifications.update(before: stable, after: Set(notified.keys))
    showFinishedTrial(model)
  }
  func isBotRetired(_ botId: String) -> Bool {
    guard !botId.isEmpty else { return false }
    guard let bot = (visibleBots.first(where: { $0.id == botId })
      ?? bots.first(where: { $0.id == botId }))
    else { return loaded }
    return bot["status"] == "archived" || !BotChoice.providers.contains(bot["provider"])
  }
  func canEditTriggerRoute(_ route: SineItem) -> Bool {
    guard Self.routeKind(route) == .trigger else { return false }
    guard !route["sourceId"].isEmpty else { return false }
    if isBotRetired(route["sourceBot"]) { return false }
    if !route["targetBot"].isEmpty && isBotRetired(route["targetBot"]) { return false }
    return true
  }
  private func tagRouteReads(since previousIds: Set<String>, seq: UInt64) {
    for key in Array(reads.keys) where !previousIds.contains(key) {
      guard var entry = reads[key], ["jobs.get", "workbench.history"].contains(entry.method) else { continue }
      entry.routeSeq = seq
      reads[key] = entry
    }
  }
  func connect(_ model:SineSession,sourceId:String,targetId:String,targetBot:String) {
    inspectedRoute = nil
    formEdgeId = ""
    formEdgeRevision = 0
    formRouteAction = .inspect
    formSource = canonicalCardId(sourceId)
    formTarget = canonicalCardId(targetId)
    formBot = targetBot
    clearRounds(cardId: formTarget.isEmpty ? formSource : formTarget)

    formInspectSeq &+= 1
    collaborationOpen = true
  }
  func inspectRoute(_ model: SineSession, route: SineItem, action: WireInspectAction = .inspect) {
    routeInspectSeq &+= 1
    let reqSeq = routeInspectSeq
    let edgeId = route.id
    let requestedRev = route.count("revision")
    let sourceId = route["sourceId"]
    let targetId = route["targetId"]
    let sourceBot = route["sourceBot"]
    let targetBot = route["targetBot"]
    let projectId = route["projectId"]
    let live = edgeId.isEmpty ? nil : routes.first(where: { $0.id == edgeId })
    let baseKind = Self.routeKind(route)
    let resolvedKind: WireRouteKind
    if baseKind == .revoked || (!edgeId.isEmpty && live == nil && loaded) || (live.map { Self.routeKind($0) == .revoked } == true) {
      resolvedKind = .revoked
    } else {
      resolvedKind = baseKind
    }
    let inspected = InspectedRoute(
      requestId: reqSeq,
      edgeId: edgeId,
      revision: requestedRev,
      kind: resolvedKind,
      sourceId: sourceId,
      targetId: targetId,
      sourceBot: sourceBot,
      targetBot: targetBot,
      sourceShort: route["sourceShort"],
      targetShort: route["targetShort"],
      projectId: projectId,
      mode: route["mode"],
      status: live?["status"] ?? route["status"],
      autoSubmit: route.count("autoSubmit") == 1 || route.flag("autoSubmit"),
      pending: route.count("pending")
    )
    inspectedRoute = inspected

    switch resolvedKind {
    case .project:
      formEdgeId = ""
      formEdgeRevision = 0
      formRouteAction = .inspect
      formInspectSeq &+= 1
      openProject(model, root: projectId, anchor:edgeId, step:.edge(edgeId))
    case .reference:
      projectsOpen = false
      if action == .remove {
        guard !sourceId.isEmpty, !targetId.isEmpty else { return }
        formSource = sourceId
        formTarget = targetId
        formBot = targetBot
        formEdgeId = edgeId
        formEdgeRevision = requestedRev
        formRouteAction = .remove

        formInspectSeq &+= 1
        collaborationOpen = true
        return
      }
      collaborationOpen = false
      formEdgeId = ""
      formEdgeRevision = 0
      formRouteAction = .inspect
      let refTarget = targetId.isEmpty ? sourceId : targetId
      guard !refTarget.isEmpty else { return }
      if !targetBot.isEmpty && !lane(targetBot).contains(where: { $0.id == refTarget }) {
        loadTrack(model, targetBot, anchor: refTarget)
      }
      let existingReads = Set(reads.keys)
      openReference(model, route: route)
      tagRouteReads(since: existingReads, seq: reqSeq)
    case .trigger, .revoked:
      projectsOpen = false
      let canonicalSource = canonicalCardId(sourceId)
      let canonicalTarget = canonicalCardId(targetId)
      formSource = canonicalSource
      formTarget = canonicalTarget
      formBot = targetBot
      formEdgeId = edgeId
      formEdgeRevision = requestedRev
      formRouteAction = resolvedKind == .revoked ? .inspect : action
      let roundsTarget = !canonicalTarget.isEmpty ? canonicalTarget : canonicalSource
      clearRounds(cardId: roundsTarget)

      formInspectSeq &+= 1
      collaborationOpen = true
    }
  }
  func openReference(_ model: SineSession, route: SineItem, upstream: Bool = false) {
    let job = route[upstream ? "sourceJobId" : "targetJobId"]
    let bot = route[upstream ? "sourceBot" : "targetBot"]
    guard !job.isEmpty, !bot.isEmpty else { return }
    choose(bot)
    clearReader()
    exactHistoryJob = job
    target = job
    if layout.collapsed { layout.collapsed = false }
    send(model, "jobs.get", ["jobId": job])
  }

  func openFormJob(_ model:SineSession,jobId:String) {
    guard !jobId.isEmpty else { return }
    collaborationOpen = false
    clearReader(); exactHistoryJob = jobId; target = jobId
    send(model,"jobs.get",["jobId":jobId])
    let needsInbox = tickets.contains(where: { $0["jobId"] == jobId })
      || jobs.first(where: { $0.id == jobId })?["status"] == "needs_verification"
    model.showBotReader(needsInbox ? "botInbox" : "botJobs")
  }
  private func finishProjectRequest(_ model:SineSession, _ write:Write, _ data:SineItem) {
    let sameDraft = draftEpoch == write.draftEpoch
    let preview = data.child("preflight")
    if !preview["pin"].isEmpty && data["issue"].isEmpty && ["","preview"].contains(data["writeState"]) {
      guard sameDraft, projectRequest != nil else { return }
      // A new preview does not prove that an older, unanswered write will not commit.
      guard write.project == nil else {
        issue = "原申请仍待核对。请先检查最近项目和待核对请求。"
        invalidateProjectPreview()
        return
      }
      projectPreview = preview
      return
    }
    guard data["writeState"] == "committed", !data.id.isEmpty else {
      if data["writeState"] == "rejected" { write.project?.finish(committed:false) }
      if sameDraft { invalidateProjectPreview() }
      if write.project?.fresh == false { issue = "原申请仍待核对，请勿重新提交。"; return }
      issue = data["writeState"] == "rejected" || write.project == nil
        ? data["issue"].or("预检未完成，请检查当前项目。")
        : "项目申请结果待核对。请用原草稿核对，不要重新提交。"
      return
    }
    if let op = write.form, op.state == .syncing {
      projectSync[data.id] = op
    } else if write.form?.state == .saved { write.project?.finish(committed:true) }
    // A reset or an authorization change expires the pin, not the submitted
    // content. A truly newer draft must survive even if its text is identical.
    let submitted = write.submittedSequence == projectDraft.sequence
      && write.project?.slot == CollabKeyStore.fingerprint(projectDraft.fields.payload)
    if submitted { projectDraft.reset() }
    else if sameDraft && projectRequest?.key == write.project?.key { invalidateProjectPreview() }
    if write.visit == visit && projectsOpen && projectRoot.isEmpty && submitted {
      showProject(model,root:data.id)
    } else if projectRoot != data.id {
      submittedProject = data.id
    }
    if projectRoot == data.id && (!loaded || write.form?.state == .syncing) {
      issue = "已提交，页面同步中。"
    }
  }
  func send(_ model: SineSession, _ operation: String, _ fields: DeskObject = [:], draft: SentDraft? = nil, form: FormOperation? = nil, project: String = "") {
    let read = ["workbench.getProject","workbench.previewImage","workbench.listRounds","jobs.get","jobs.list","workbench.info","workbench.track","workbench.history","workbench.search",
      "harness.getTrial","harness.listTrials","skills.extractFromJob"].contains(operation)
    let resource = project.isEmpty ? resource(operation, fields, draft) : "project:" + project
    let upload = operation == "workbench.stageAttachment" ? (fields["key"] as? String ?? "") : ""
    func rejectUpload() {
      if !upload.isEmpty { composer.failActiveStaging(key: upload, message: "连接暂不可用，请恢复后重试。") }
    }
    guard (read || !pending(resource)), ((form == nil && operation != "workbench.startProject") || syncingForms.count < 32), model.online, !model.isAwaitingReconnectState, !model.app.pendingTerminate,
      !model.isAuthorizingOrConfirming else {
      if operation == "workbench.listRounds" && formRoundsLoading { formRoundsLoading = false }
      rejectUpload()
      form?.notSent()
      return
    }
    var body = fields
    var projectEntry: CollabKeyStore.Entry?
    var roundGeneration: UInt64 = 0
    if operation == "workbench.listRounds" {
      let reqCard = fields["cardId"] as? String ?? ""
      guard !reqCard.isEmpty, let reqOffset = TrackBrowser.strictInt(fields["offset"]), reqOffset >= 0 else {
        if formRoundsLoading { formRoundsLoading = false }
        return
      }
      if reqCard != formRoundsCardId {
        clearRounds(cardId: reqCard)
      }
      if !formRoundsLoading { formRoundsLoading = true }
      roundGeneration = roundsGeneration
    }
    if operation == "workbench.startProject" {
      guard let digest = CollabKeyStore.fingerprint(fields) else { return }
      let bucket = CollabKeyStore.projectBucket
      let slot = digest
      let pendingKey = CollabKeyStore.load(bucket: bucket, slot: slot)
      if let request = projectRequest, request.digest == digest, !projectPreview["pin"].isEmpty {
        let ready = projectPreview
        guard pendingKey == nil else {
          invalidateProjectPreview()
          issue = "上次申请结果待核对，不能重复提交。"
          return
        }
        guard let entry = CollabKeyStore.reserve(bucket:bucket,slot:slot,proposed:request.key) else {
          issue = "待核对的项目请求已满，请先处理待核对请求。"
          return
        }
        projectEntry = entry
        body["expected"] = ready["pin"]
      } else {
        projectPreview = SineItem()
        body["previewOnly"] = true
        if let pendingKey {
          projectEntry = CollabKeyStore.Entry(bucket:bucket,slot:slot,key:pendingKey,fresh:false)
        }
        let previous = projectRequest?.digest == digest ? projectRequest?.key : nil
        projectRequest = (digest, pendingKey ?? previous ?? UUID().uuidString.lowercased())
      }
      body["key"] = projectRequest?.key
    }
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
    let receipt = form ?? (operation == "workbench.startProject" && projectEntry != nil
      ? FormOperation([:], inspect:visit, reservation:projectEntry) : nil)
    let id = receipt?.id ?? UUID().uuidString.lowercased()
    let owner = fields["botId"] as? String ?? fields["jobId"] as? String ?? fields["cardId"] as? String ?? ""
    if read {
      reads = reads.filter { $0.value.method != operation || (operation == "workbench.track" && $0.value.owner != owner) }
      reads[id] = Read(method: operation, owner: owner, fields: fields, selection: selection, generation: roundGeneration, projectStream: projectionStream, projectVisit:visit)
    } else {
      if operation == "workbench.preferences" && !preferenceIssue.isEmpty { preferenceIssue = "" }
      writes[id] = Write(form: receipt, project:projectEntry, projectRoot:fields["root"] as? String ?? project, draftEpoch:draftEpoch, visit:visit, submittedSequence:projectEntry == nil ? nil : projectDraft.sequence, method: operation, owner: owner, resource: resource, draft: draft, uploadKey: upload, selection: selection, cardId: fields["cardId"] as? String ?? "")
      if !issue.isEmpty { issue = "" }
    }
    body["method"] = operation
    body["requestId"] = id
    if !model.send("bot", body) {
      if read {
        reads[id] = nil
        if operation == "workbench.listRounds" && roundGeneration == roundsGeneration && formRoundsLoading {
          formRoundsLoading = false
        }
        clearRead(operation, fields: fields)
      } else {
        writes[id] = nil
        projectEntry?.finish(committed:false)
        form?.notSent()
        rejectUpload()
      }
    }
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
    if !task["projectId"].isEmpty, projects.contains(where: { $0.id == task["projectId"] && $0.flag("paused") }) { return true }
    return bots.contains { $0.id == task["botId"] && $0["status"] == "paused" }
  }
  func isAvailable(_ ticket: SineItem) -> Bool {
    !isPaused(ticket) && !jobBusy(ticket["jobId"]) && !ticket["ref"].isEmpty && ticket.date("expires") > Date()
      && tickets.contains { $0.id == ticket.id && $0["ref"] == ticket["ref"] }
  }
  func decide(_ model: SineSession, _ ticket: SineItem, _ decision: String) {
    guard isAvailable(ticket), ["approve", "reject"].contains(decision) else { return }
    send(model, "approvals.decide", ["ticketId":ticket.id, "ref":ticket["ref"], "decision":decision])
  }
}

extension SineItem {
  var inboxTitle: String { "对话待处理 · " + topicLabel.or("打开原话题") }
  var roundRowKey: String { BotSlice.roundRowKey(self) }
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
      SidebarFooterLink(title: "Needs You", symbol: "tray", badge: bots.projectNeeds.count + bots.tickets.count + bots.waiting.count + rooms.directory.inboxRooms.count) {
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
        let targetExec = bots.executionId(for: bots.target) ?? bots.target
        if !bots.ticketNotice.isEmpty { Text(verbatim: bots.ticketNotice).font(.callout).foregroundStyle(Ink.warning) }
        let conversations = rooms.directory.inboxRooms
        if !bots.projectNeeds.isEmpty {
          Text("项目决策").font(.headline)
          ForEach(bots.projectNeeds) { item in
            Button { bots.openProject(model, root: item.id, anchor:item.id) } label: {
              Label(item["stage"] + (item.count("waiting") > 0 ? " · 待接收" : "") + " · " + item["goal"], systemImage: "list.bullet.rectangle")
            }.buttonStyle(QuietButton())
          }
        }
        if bots.projectNeeds.isEmpty && bots.ticketNotice.isEmpty && conversations.isEmpty && bots.waiting.isEmpty && bots.tickets.isEmpty { Text("暂无待审批或待核对的任务。") }
        if let selected = bots.jobs.first(where: { $0.id == targetExec }),
           bots.tickets.contains(where: { $0["jobId"] == selected.id }) || selected["status"] == "needs_verification" {
          ConversationStream.botContext(model, selected)
        }
        if let selected = bots.tickets.first(where: { $0["jobId"] == targetExec }) {
          BotApprovalCard(model: model, bots: bots, ticket: selected)
        }
        if !bots.waiting.isEmpty { Text("结果核对").font(.headline) }
        ForEach(bots.waiting.sorted { $0.id == targetExec && $1.id != targetExec }) { job in
          VerificationCard(model: model, bots: bots, job: job).id(job.verificationKey)
        }
        if !bots.tickets.isEmpty { Text("动作审批").font(.headline) }
        ForEach(bots.tickets.filter { $0["jobId"] != targetExec }) { ticket in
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
        let targetExec = bots.executionId(for: bots.target) ?? bots.target
        JobPages(model: model, bots: bots)
        if bots.displayedJobs.isEmpty { Text(bots.page == nil ? "尚无任务。请在 Bots 中选择助手并手动派发。" : "此页没有任务。") }
        if let draft = bots.draft {
          BotSkillEditor(model: model, bots: bots, initial: draft).id(draft.jobId)
        }
        ForEach(bots.displayedJobs.sorted {
          let aHit = $0.id == bots.target || $0.id == targetExec || (!$0["cardId"].isEmpty && $0["cardId"] == bots.target)
          let bHit = $1.id == bots.target || $1.id == targetExec || (!$1["cardId"].isEmpty && $1["cardId"] == bots.target)
          return aHit && !bHit
        }) { job in
          let actionJobId = bots.executionId(for: job.id)
          let exactJob: SineItem = {
            guard let actionJobId, actionJobId != job.id else { return job }
            var fields = job.raw
            fields["id"] = actionJobId
            return SineItem(fields)
          }()
          let isSelected = job.id == bots.target || (actionJobId != nil && actionJobId == targetExec)
          VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: job["name"] + " · " + job["model"]).fontWeight(.medium)
            if isSelected {
              ConversationStream.botContext(model, exactJob)
              JobEvidence(model:model, bots:bots, job:exactJob)
            } else {
              Text(verbatim: job["prompt"]).lineLimit(3)
              Button("查看任务记录") {
                guard actionJobId != nil else { return }
                bots.readJob(model, exactJob)
              }.disabled(actionJobId == nil)
            }
            if bots.evidence(for:exactJob)?.items("actions").isEmpty != false || exactJob["status"] != "completed" {
              Text(verbatim: Self.statusLabel(exactJob)).foregroundStyle(Ink.sub)
              if !exactJob["receipt"].isEmpty { Text(verbatim: exactJob.receiptLabel) }
            }
            if !isSelected && !exactJob["reply"].isEmpty { Text(verbatim: exactJob["reply"]).textSelection(.enabled) }
            if !exactJob["projectId"].isEmpty {
              Button("查看项目与交付") { bots.openProject(model, root: exactJob["projectId"], anchor:exactJob.id) }
            }
            if exactJob["projectId"].isEmpty && exactJob["trialId"].isEmpty && exactJob["status"] == "completed" && !exactJob["reply"].isEmpty,
               let actionJobId {
              Button("提取技能草案") { bots.send(model, "skills.extractFromJob", ["jobId": actionJobId]) }
              if let gate = BotGate(rawValue:exactJob["effective"]), gate != .read {
                Button("将回复追加到记忆…") {
                  bots.send(model, "memory.propose", ["jobId": actionJobId, "addition": exactJob["reply"]])
                }.disabled(exactJob["reply"].utf16.count > 4096)
              }
            }
            if exactJob["projectId"].isEmpty && exactJob["trialId"].isEmpty && ["running","needs_approval"].contains(exactJob["status"]),
               actionJobId != nil {
              WorkerControls(model: model, bots: bots, job: exactJob)
            }
            if ["needs_approval","needs_verification"].contains(exactJob["status"]), let actionJobId {
              Button("前往核对") { bots.target = actionJobId; model.showBotReader("botInbox") }
            }
            if ["queued","running","needs_approval","blocked"].contains(exactJob["status"]),
               let actionJobId {
              if exactJob["trialId"].isEmpty && exactJob["projectId"].isEmpty {
                StopBranch(model: model, bots: bots, management: bots.management, jobId: actionJobId, finished: false)
                  .disabled(bots.jobBusy(actionJobId))
              } else if !exactJob["projectId"].isEmpty {
                // Open the authoritative scope first, even when invoked on a child task.
                Button("查看并取消整个项目…") {
                  bots.openProject(model, root:exactJob["projectId"], anchor:exactJob.id)
                }
              } else {
                StopTrial(model:model,bots:bots,id:exactJob["trialId"])
              }
            }
          }.frame(maxWidth: .infinity, alignment: .leading).card(Ink.chip).id(exactJob.id)
        }
      }
    }.disabled(!model.online)
  }
  static func statusLabel(_ job: SineItem) -> String {
    if job["status"] == "waiting" {
      if job["cardKind"] == "manual" { return "未启动草稿" }
      if job["cardKind"] == "receiver" { return "等待接收" }
      return "等待接收"
    }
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
