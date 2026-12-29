import AppKit
import Network
import SwiftUI

#if !SINE_CHECKS
  @main
#endif
@MainActor
struct Launcher {
  // The GUI deliberately strips arguments and most environment variables from
  // its child. Reject network overrides here before that could hide them.
  private static func allowsLaunch() -> Bool {
    func wildcard(_ text: String) -> Bool {
      let zero4 = #"(?:0{1,3}\.){3}0{1,3}"#
      let zero6 = #"(?:0{0,4}:){2,7}(?:0{0,4}|(?:ffff:)?\#(zero4)|ffff:0{1,4}:0{1,4})"#
      let any = #"^(?:\#(zero6)|(?:\*|\#(zero4)|\[\#(zero6)\])(?::\d+)?)$"#
      return text.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
        .range(of:any, options:.regularExpression) != nil
    }
    for arg in CommandLine.arguments.dropFirst() {
      let parts = arg.split(separator:"=",maxSplits:1,omittingEmptySubsequences:false)
      if ["--lan","--host","--bind","--listen","--tailscale-serve","--tailscale-serve-port"]
        .contains(parts.first?.lowercased() ?? "") || wildcard(String(parts.last ?? "")) { return false }
    }
    let prefix = #"^(?:SINE|T3CODE|DIVANO)(?:_(?:BOT|SERVER|REMOTE|REMOTE_APPROVAL))?_"#
    for (key,value) in ProcessInfo.processInfo.environment {
      if ["HOST","BIND","LISTEN","BIND_ADDRESS","LISTEN_ADDRESS"].contains(key), wildcard(value) { return false }
      if key == "T3CODE_BOOTSTRAP_FD" || key == "T3CODE_TAILSCALE_SERVE_PORT" { return false }
      if key == "LAN" || key.range(of:prefix + #"(?:LAN|TAILSCALE_SERVE|TAILSCALE_SERVE_ENABLED|REMOTE_ENABLED|REMOTE_APPROVAL|REMOTE_APPROVAL_ENABLED)$"#,options:.regularExpression) != nil {
        if !["","0","false","off","no"].contains(value.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()) { return false }
      }
      if key.range(of:prefix + #"(?:HOST|BIND|LISTEN|ADDRESS|BIND_ADDRESS|LISTEN_ADDRESS|BIND_HOST|LISTEN_HOST)$"#,options:.regularExpression) != nil, value != "127.0.0.1" { return false }
    }
    return true
  }

  static func main() {
    guard allowsLaunch() else {
      FileHandle.standardError.write(Data("网络设置不安全，已拒绝启动。请移除监听覆盖配置。\n".utf8))
      exit(1)
    }
    signal(SIGPIPE, SIG_IGN)
    let app = NSApplication.shared
    let delegate = Workbench()
    app.setActivationPolicy(.regular)
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
  }
}

@MainActor
final class Workbench: NSObject, NSApplicationDelegate, NSWindowDelegate {
  lazy var botNotifications = BotNotifications(self)
  let service = DeskService()
  let tickets = APITickets()
  var apiTasks: [String: Task<String, Error>] = [:]
  var editingConnection = false
  var privateForm: FormSession?
  lazy var computer = ComputerController(owner: self)
  lazy var computerStrip = ComputerStrip(self)
  var window: NSWindow!
  lazy var session = SineSession(self)
  var desk: NSHostingView<SineHome>!
  var busy = 0
  var paired = false
  private let network = NWPathMonitor()
  private var reachable: Bool?
  var waitingForView = false
  var online = true
  private var connectionFailed = false
  var pendingTerminate = false
  var terminateGeneration: UInt64 = 0
  var startupCheck: DispatchWorkItem?
  static let defaultFailureMessage = "本机服务连接已结束。请重新连接，已有任务不会自动重发。"
  private static let allowedFailureMessages: Set<String> = [
    defaultFailureMessage,
    "工作台尚未就绪。请重新连接，已有会话会保留。",
    "无法向本机服务发送指令。请重新连接，已有任务不会自动重发。",
    "旧的本机服务尚未完全退出，已停止本次启动。请稍后重新连接，已有任务不会自动重发。",
    "无法打开内置运行程序。请检查应用是否完整。",
    "收到无法识别的服务响应，已断开连接。",
    "连接失败，请重试。",
    "本机端口正被使用。请核对已打开的工作台。",
    "服务未就绪",
    "本机版本不符。请打开「工作台 → 应用体检与升级」查看详情。",
    "无法连接本机工作台，请重试。",
    "未找到开发工具或应用资源。请检查 Codex、Antigravity 和应用安装。",
    "本机服务连接超时，请重试。",
    "本机操作未完成，请检查连接和可用空间。没有自动重发。",
    "无法确认本机环境。",
    "对话目录已更改。",
    "本机服务身份发生变化。请先核对数据目录。",
    "原有记录校验不符，迁移已回滚。",
    "导入核对未通过，旧数据仍然保留。",
    "旧版目录发生变化，无法安全导入。",
    "旧版存储包含链接，已停止迁移。",
    "检测到重复的本机记录，请先核对旧版。",
  ]
  static func displayFailure(_ message: String) -> String {
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard allowedFailureMessages.contains(trimmed) else { return defaultFailureMessage }
    return trimmed
  }
  let body = NSView()
  let overlay = NSView()
  let spinner = NSProgressIndicator()
  let loading = label("正在连接本机工作台…", size: 15, weight: .medium)
  lazy var retry = iconButton(
    "重新连接", symbol: "arrow.clockwise", target: self, action: #selector(refresh))
  func applicationDidFinishLaunching(_ notification: Notification) {
    installMenu()
    botNotifications.install()
    let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let rect = NSRect(
      x: 0, y: 0, width: min(screen.width - 48, 1280), height: min(screen.height - 85, 860))
    window = WorkbenchWindow(
      contentRect: rect, styleMask: [.titled, .resizable, .closable, .miniaturizable],
      backing: .buffered, defer: false)
    window.title = "Sine"
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.isReleasedWhenClosed = false
    window.isRestorable = false
    window.delegate = self
    window.minSize = NSSize(width: 854, height: 594)
    window.tabbingMode = .disallowed
    updateComputerButton()
    window.contentView = body
    window.center()
    window.setFrameAutosaveName("DeskMain")
    desk = NSHostingView(rootView: SineHome(model: session))
    desk.sizingOptions = []
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(wake), name: NSWorkspace.didWakeNotification, object: nil)
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(willSleep), name: NSWorkspace.willSleepNotification, object: nil)
    network.pathUpdateHandler = { [weak self] path in
      let online = path.status == .satisfied
      Task { @MainActor in
        guard let self else { return }
        if self.paired && self.reachable != online {
          self.service.send(["op": "network", "online": online])
        }
        self.reachable = online
      }
    }
    network.start(queue: .main)
    layout()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    service.onComputer = { [weak self] request in
      guard let self, !self.connectionFailed else { return }
      self.computer.receive(request)
    }
    service.onStart = { [weak self] in self?.openLocal() }
    service.onDesktop = { [weak self] event, data in
      guard let self, !self.connectionFailed else { return }
      self.session.receive(event, data)
    }
    service.onFailure = { [weak self] message in self?.failed(message) }
    service.onConnection = { [weak self] value in
      guard let self else { return }
      if value && (self.connectionFailed || (!self.paired && !self.waitingForView)) { return }
      self.online = value
      if !value {
        self.waitingForView = false
        self.startupCheck?.cancel()
        self.startupCheck = nil
        self.session.disconnect()
        self.releaseIntegrations(keepingDenials: true)
      }
      self.updateGuide()
    }
    reconnect()
  }

  private func layout() {
    body.addSubview(computerStrip)
    desk.translatesAutoresizingMaskIntoConstraints = false
    body.addSubview(desk)
    NSLayoutConstraint.activate([
      computerStrip.topAnchor.constraint(equalTo: body.topAnchor),
      computerStrip.leadingAnchor.constraint(equalTo: body.leadingAnchor),
      computerStrip.trailingAnchor.constraint(equalTo: body.trailingAnchor),
      desk.topAnchor.constraint(equalTo: computerStrip.bottomAnchor),
      desk.leadingAnchor.constraint(equalTo: body.leadingAnchor),
      desk.trailingAnchor.constraint(equalTo: body.trailingAnchor),
      desk.bottomAnchor.constraint(equalTo: body.bottomAnchor),
    ])
    pin(overlay, in: body)
    overlay.wantsLayer = true
    overlay.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
    let logo = NSImageView()
    logo.image = NSApp.applicationIconImage
    logo.imageScaling = .scaleProportionallyUpOrDown
    logo.heightAnchor.constraint(equalToConstant: 80).isActive = true
    spinner.style = .spinning
    spinner.controlSize = .small
    spinner.isDisplayedWhenStopped = false
    let stack = NSStackView(views: [
      logo, label("Sine", size: 23, weight: .bold), loading, spinner, retry,
    ])
    stack.orientation = .vertical
    stack.alignment = .centerX
    stack.spacing = 13
    stack.translatesAutoresizingMaskIntoConstraints = false
    overlay.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
      stack.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
    ])
  }

  @objc func reconnect() {
    failPendingTerminate(reason: "正在重新连接本机工作台，退出已取消。")
    connectionFailed = false
    releaseIntegrations(keepingDenials: true)
    startupCheck?.cancel()
    startupCheck = nil
    waitingForView = false
    loading.stringValue = "正在连接本机工作台…"
    retry.isHidden = true
    spinner.startAnimation(nil)
    overlay.isHidden = false
    paired = false
    online = false
    session.disconnect()
    service.launch()
  }

  @objc func willSleep() { computer.prepareForSleep() }
  @objc func wake() { if paired { service.send(["op": "wake"]) } }

  func openLocal() {
    guard !connectionFailed else { return }
    if online {
      online = false
      session.disconnect()
    }
    paired = false
    loading.stringValue = "正在载入工作台和助手状态…"
    waitingForView = true
    updateGuide()
    session.hello()
    startupCheck?.cancel()
    let check = DispatchWorkItem { [weak self] in
      if self?.waitingForView == true { self?.failed("工作台尚未就绪。请重新连接，已有会话会保留。") }
    }
    startupCheck = check
    DispatchQueue.main.asyncAfter(deadline: .now() + 45, execute: check)
  }

  func failed(_ message: String) {
    connectionFailed = true
    startupCheck?.cancel()
    startupCheck = nil
    waitingForView = false
    paired = false
    online = false
    service.stop()
    session.disconnect()
    releaseIntegrations(keepingDenials: true)
    loading.stringValue = Self.displayFailure(message)
    retry.isHidden = false
    spinner.stopAnimation(nil)
    overlay.isHidden = false
    updateGuide()
  }

  func connected() {
    guard !connectionFailed else { return }
    startupCheck?.cancel()
    startupCheck = nil
    waitingForView = false
    paired = true
    online = true
    if reachable == false { service.send(["op": "network", "online": false]) }
    overlay.isHidden = true
    spinner.stopAnimation(nil)
    updateGuide()
    botNotifications.openIfReady()
  }

  func updateGuide() {
    session.online = online && paired
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool
  {
    window.makeKeyAndOrderFront(nil)
    return true
  }

  private func showUnsavedDraftAlert(reason: String, canRetry: Bool) -> NSApplication.ModalResponse
  {
    window?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    let dialog = NSAlert()
    dialog.messageText = "草稿尚未确认保存"
    dialog.informativeText =
      reason + "\n\n当前文字已保留。你可以返回窗口保留内容、重试保存并退出，或明确放弃未保存内容并退出。"
    dialog.addButton(withTitle: "保留并返回")
    let retryButton = dialog.addButton(withTitle: "重试保存并退出")
    retryButton.isEnabled = canRetry
    dialog.addButton(withTitle: "放弃未保存并退出")
    return dialog.runModal()
  }

  private var resolvingOfflineDraft = false

  @discardableResult
  func resolveOfflineDraftConflict(
    for roomId: String,
    alert: ((String, String, Bool) -> NSApplication.ModalResponse)? = nil
  ) -> Bool {
    guard !resolvingOfflineDraft,
      let snapshot = session.offlineDraftSnapshot(for: roomId)
    else { return false }
    resolvingOfflineDraft = true
    defer { resolvingOfflineDraft = false }
    let title = session.offlineDraftDisplayTitle(for: roomId)
    let message = "发现尚未恢复的离线草稿"
    let detail =
      snapshot.canRestore
      ? "「\(title)」有一份离线草稿。恢复会替换当前输入框，放弃会清除此份离线草稿，两种操作都不会发送。"
      : "「\(title)」有一份离线草稿，当前无法直接恢复。你可以放弃此份离线草稿，它不会发送，也不会改动当前输入框。"
    let response: NSApplication.ModalResponse
    if let alert {
      response = alert(message, detail, snapshot.canRestore)
    } else {
      window?.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
      let dialog = NSAlert()
      dialog.messageText = message
      dialog.informativeText = detail
      dialog.addButton(withTitle: "暂不处理")
      let restoreButton = dialog.addButton(withTitle: "恢复离线草稿")
      restoreButton.isEnabled = snapshot.canRestore
      dialog.addButton(withTitle: "放弃离线草稿")
      response = dialog.runModal()
    }
    switch response {
    case .alertSecondButtonReturn where snapshot.canRestore:
      guard session.restoreOfflineDraft(for: roomId, matching: snapshot) else {
        session.note("状态已变化，未恢复离线草稿，当前内容和离线草稿均已保留。")
        return false
      }
      return true
    case .alertThirdButtonReturn:
      guard session.discardOfflineDraft(for: roomId, matching: snapshot) else {
        session.note("状态已变化，未放弃离线草稿，请重新核对。")
        return false
      }
      return true
    default:
      return false
    }
  }

  @discardableResult
  func resolveTerminateFlush(
    generation: UInt64,
    outcome: SineSession.DraftFlushOutcome,
    alert: ((String, Bool) -> NSApplication.ModalResponse)? = nil,
    reply: ((Bool) -> Void)? = nil
  ) -> Bool {
    guard pendingTerminate, terminateGeneration == generation else { return false }
    let effectiveOutcome: SineSession.DraftFlushOutcome
    if case .flushed = outcome, session.hasUnconfirmedDraft {
      effectiveOutcome = .failed("草稿在等待退出期间发生变化，尚未确认保存。")
    } else {
      effectiveOutcome = outcome
    }
    let showAlert =
      alert ?? { [weak self] reason, canRetry in
        self?.showUnsavedDraftAlert(reason: reason, canRetry: canRetry) ?? .alertFirstButtonReturn
      }
    let sendReply = reply ?? { NSApp.reply(toApplicationShouldTerminate: $0) }
    switch effectiveOutcome {
    case .flushed:
      pendingTerminate = false
      terminateGeneration &+= 1
      sendReply(true)
      return true
    case .failed(let reason):
      let response = showAlert(reason, session.canFlushDraft)
      guard pendingTerminate, terminateGeneration == generation else { return false }
      switch response {
      case .alertSecondButtonReturn where session.canFlushDraft:
        beginTerminateFlush()
        return true
      case .alertThirdButtonReturn:
        pendingTerminate = false
        terminateGeneration &+= 1
        sendReply(true)
        return true
      default:
        pendingTerminate = false
        terminateGeneration &+= 1
        session.note(reason)
        sendReply(false)
        return true
      }
    }
  }

  func beginTerminateFlush() {
    pendingTerminate = true
    terminateGeneration &+= 1
    let currentGeneration = terminateGeneration
    session.flushDraftForTerminate { [weak self] outcome in
      DispatchQueue.main.async {
        guard let self else { return }
        _ = self.resolveTerminateFlush(generation: currentGeneration, outcome: outcome)
      }
    }
  }

  private func failPendingTerminate(reason: String) {
    session.cancelDraftFlush()
    guard pendingTerminate else { return }
    pendingTerminate = false
    terminateGeneration &+= 1
    session.note(reason)
    NSApp.reply(toApplicationShouldTerminate: false)
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    if pendingTerminate { return .terminateLater }
    let bots = session.botSlice
    if bots.projectDraft.hasUnsavedWork {
      let dialog = NSAlert()
      dialog.messageText = "项目草稿仅在本次会话保留"
      dialog.informativeText = "退出将丢失未提交的分工和目标。已提交的申请和待核对记录不会撤销。"
      dialog.addButton(withTitle: "继续使用")
      dialog.addButton(withTitle: "放弃草稿并退出")
      guard dialog.runModal() == .alertSecondButtonReturn else { return .terminateCancel }
    }
    while !bots.composer.flush() {
      let dialog = NSAlert()
      dialog.messageText = "Bot 草稿尚未保存"
      dialog.informativeText = bots.composer.issue
      dialog.addButton(withTitle:"返回继续编辑")
      dialog.addButton(withTitle:"重试保存")
      dialog.addButton(withTitle:"放弃未保存的修改")
      let result = dialog.runModal()
      if result == .alertThirdButtonReturn { break }
      if result != .alertSecondButtonReturn { return .terminateCancel }
    }
    if (busy > 0 && service.ownsServer) || !apiTasks.isEmpty || bots.busy || bots.unfinishedCount > 0 {
      let dialog = NSAlert()
      dialog.messageText = "还有任务在执行或等待审批"
      dialog.informativeText = "未完成的 Bot 任务共 \(bots.unfinishedCount) 个。" +
        (bots.busy ? "有操作正在提交，请先核对结果。" : "") +
        (bots.resident ? "常驻服务仍将继续运行。" : "退出可能中断任务。关闭窗口可以让工作台继续运行。")
      dialog.addButton(withTitle: "继续运行")
      dialog.addButton(withTitle: "退出应用")
      if dialog.runModal() != .alertSecondButtonReturn { return .terminateCancel }
    }
    guard session.hasUnconfirmedDraft else { return .terminateNow }
    if session.canFlushDraft {
      beginTerminateFlush()
      return .terminateLater
    }
    let reason: String
    if session.isDraftOverLimit {
      reason = session.draftOverLimitMessage
    } else if session.hasUnconfirmedOfflineDrafts {
      let hasCurrent = session.hasOfflineDraft(for: session.state.id)
      let hasOther = session.offlineDrafts.keys.contains { $0 != session.state.id }
      if !session.offlineConflicts.isEmpty {
        reason = "有离线未确认草稿与较新保存内容冲突，尚未处理。"
      } else if hasCurrent && hasOther {
        reason = "当前对话及其他对话有离线未确认草稿尚未处理。"
      } else if hasCurrent {
        reason = "当前对话有离线未确认草稿尚未处理。"
      } else {
        reason = "有其他对话的离线未确认草稿尚未处理。"
      }
    } else if !session.nonce.isEmpty {
      reason = "当前有待确认的发送请求，草稿尚未确认保存。"
    } else if session.isSwitching {
      reason = "正在切换对话，当前草稿尚未确认保存。"
    } else if !session.online {
      reason = "当前未连接本机服务，草稿尚未确认保存。"
    } else {
      reason = "当前状态无法确认保存草稿。"
    }
    let response = showUnsavedDraftAlert(reason: reason, canRetry: false)
    if response == .alertThirdButtonReturn { return .terminateNow }
    session.note(reason)
    return .terminateCancel
  }

  func applicationWillTerminate(_ notification: Notification) {
    network.cancel()
    pendingTerminate = false
    terminateGeneration &+= 1
    session.cancelDraftFlush()
    NSWorkspace.shared.notificationCenter.removeObserver(self)
    releaseIntegrations(keepingDenials: true)
    service.stop()
  }
}
