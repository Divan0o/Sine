import AppKit
import SwiftUI

extension Workbench {
  @objc func showPrivateForm() {
    guard window.attachedSheet == nil, privateForm == nil, computer.availableForForm else { return }
    computer.clearLastStep()
    reveal()
    let panel = NSPanel(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: true)
    panel.title = "安全表单"
    panel.titleVisibility = .hidden
    panel.titlebarAppearsTransparent = true
    panel.sharingType = .none
    panel.isReleasedWhenClosed = false
    let form = FormSession(self)
    privateForm = form
    form.close = { [weak self, weak panel] in if let panel { self?.window.endSheet(panel) } }
    panel.contentViewController = NSHostingController(rootView: PrivateForm(session: form))
    window.beginSheet(panel) { [weak self] _ in
      form.reset()
      self?.privateForm = nil
    }
  }
}

@MainActor final class FormSession: ObservableObject {
  enum Step: Equatable { case edit, selecting, confirm, done }
  weak var owner: Workbench?
  var close: () -> Void = {}
  @Published var kind: PrivateKind = .phone
  @Published var step: Step = .edit
  @Published var text = ""
  @Published var busy = false
  @Published var notice = ""
  @Published var programs: [NSRunningApplication] = []
  @Published var selected: pid_t = 0
  @Published var expires: Int?
  @Published var destination: PrivateDestination?
  private var started: Date?
  private var payload: SingleFill?
  private var operation: Task<Void, Never>?
  private var count: Task<Void, Never>?
  private var timer: Task<Void, Never>?
  private var closed = false
  var target: NSRunningApplication? { programs.first(where: { $0.processIdentifier == selected }) }
  var valid: Bool { (try? kind.validate(text)) != nil }

  init(_ owner: Workbench) {
    self.owner = owner
    refreshTargets()
  }

  func refreshTargets() {
    programs = NSWorkspace.shared.runningApplications.filter {
      $0.activationPolicy == .regular && !$0.isTerminated
        && PrivateDestination.allowed($0.bundleIdentifier ?? "")
    }.sorted { ($0.localizedName ?? "") < ($1.localizedName ?? "") }
    if target == nil { selected = 0 }
  }
  func choose(_ new: PrivateKind) {
    guard !busy, new != kind else { return }
    clear()
    kind = new
    notice = ""
  }
  func enter(_ input: String) {
    guard !busy, step == .edit, !closed else { return }
    text = String(input.prefix(300))
    if text.isEmpty {
      clear()
      return
    }
    if started == nil {
      started = Date()
      expires = Int(SingleFill.seconds)
      timer = Task { [weak self] in
        while !Task.isCancelled {
          try? await Task.sleep(nanoseconds: 500_000_000)
          guard !Task.isCancelled, let self, let start = self.started else { return }
          let seconds = Date().timeIntervalSince(start)
          if seconds < 0 || seconds >= SingleFill.seconds {
            self.cancel("临时资料已到期并清除。")
            return
          }
          self.expires = Int(ceil(SingleFill.seconds - seconds))
        }
      }
    }
  }

  private func clear() {
    timer?.cancel()
    timer = nil
    started = nil
    text = ""
    expires = nil
    destination = nil
    payload?.discard()
    payload = nil
  }
  func cancel(_ message: String = "") {
    operation?.cancel()
    operation = nil
    count?.cancel()
    count = nil
    busy = false
    clear()
    step = .edit
    notice = message
  }
  func loseFocus() {
    if step == .edit && !text.isEmpty { cancel("已离开安全表单，临时资料已清空。") }
    if step == .confirm && !busy { cancel("已离开核对窗口，请重新选择。") }
  }
  func returnToForm() {
    NSApp.activate(ignoringOtherApps: true)
    owner?.reveal()
    owner?.window.attachedSheet?.makeKeyAndOrderFront(nil)
  }
  func reset() {
    closed = true
    cancel()
  }
  private func validSession() throws {
    guard !Task.isCancelled, !closed, owner?.privateForm === self, owner?.window.isVisible == true,
      owner?.window.attachedSheet != nil
    else { throw DeskIssue.expired }
  }

  func perform(_ action: @escaping @MainActor () async throws -> Void) {
    guard !busy, !closed else { return }
    busy = true
    notice = ""
    operation = Task { [weak self] in
      guard let self else { return }
      do {
        try self.validSession()
        try await action()
      } catch {
        guard !Task.isCancelled, !self.closed else { return }
        self.clear()
        self.step = .edit
        self.notice = (error as? DeskIssue)?.message ?? "操作已停止，请核对目标。"
        if !NSApp.isActive { self.returnToForm() }
      }
      if !Task.isCancelled { self.busy = false }
    }
  }
  func chooseField() {
    guard valid, let app = target, !app.isTerminated else { return }
    guard MacControlAccess.permits(app.bundleIdentifier) else {
      cancel("请先在「电脑」中检查目标应用的控制权限。临时资料已清空。")
      return
    }
    perform { [self] in
      guard let start = started else { throw DeskIssue.expired }
      payload = try SingleFill(text, kind: kind, at: start)
      text = ""
      step = .selecting
      guard app.activate(options: []) else { throw PrivateDestination.changed }
      try await Task.sleep(nanoseconds: 8_000_000_000)
      try validSession()
      let selection = try await Task.detached { try PrivateDestination.capture(app) }.value
      try validSession()
      destination = selection
      step = .confirm
      returnToForm()
      count = Task { [weak self] in
        try? await Task.sleep(nanoseconds: 55_000_000_000)
        if !Task.isCancelled, self?.step == .confirm { self?.cancel("确认已超时，请重新选择输入框。") }
      }
    }
  }
  func deliver() {
    guard step == .confirm, let destination, payload != nil, let owner else { return }
    perform { [self] in
      try validSession()
      guard Date().timeIntervalSince(destination.window.date) < 55 else { throw DeskIssue.expired }
      count?.cancel()
      owner.computer.pause()
      guard destination.app.activate(options: []) else { throw PrivateDestination.changed }
      try await Task.sleep(nanoseconds: 360_000_000)
      try validSession()
      guard let payload else { throw DeskIssue.expired }
      defer { clear() }
      try destination.deliver(payload)
      step = .done
    }
  }
}

private struct PrivateForm: View {
  @ObservedObject var session: FormSession
  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      HStack(spacing: 10) {
        Image(systemName: "lock.shield.fill").font(.system(size: 25)).foregroundStyle(Ink.green)
        Text("安全表单").font(.system(size: 23, weight: .semibold))
        Spacer()
        Button("关闭") {
          session.reset()
          session.close()
        }
        .keyboardShortcut(.cancelAction)
        .disabled(session.busy && session.step != .selecting)
      }
      Divider()
      switch session.step {
      case .edit: editor
      case .selecting:
        ProgressView().controlSize(.small)
        Text("请在 8 秒内点选目标应用中的空白输入框。").font(.headline)
        Text("稍后会回到这里，核对后再填写。")
        Button("取消并清空") { session.cancel() }
      case .confirm:
        if let target = session.destination {
          Text("只填这一次").font(.title2.weight(.semibold))
          Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 17, verticalSpacing: 12) {
            row("资料", session.kind.rawValue)
            row("应用", (target.app.localizedName ?? "应用") + " · " + target.window.bundleId)
            if let url = target.document, let origin = try? PrivateDestination.origin(url) {
              row("网站", origin)
            }
            row("窗口", target.window.title.isEmpty ? "无标题窗口" : target.window.title)
            row("输入框", target.label)
          }
          Text("填写后，目标应用或网页就可以读取资料，也可能自动提交。请只填入你发起操作的可信页面。Sine 将暂停助手的电脑操作。")
            .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
          HStack {
            Button("取消并清空") { session.cancel() }
            Spacer()
            Button("确认填入") { session.deliver() }.buttonStyle(QuietButton(prominent: true))
          }
          .disabled(session.busy)
        } else {
          ProgressView("正在核对输入框…")
        }
      case .done:
        Label("已填写一次", systemImage: "checkmark.circle.fill").font(.title2).foregroundStyle(Ink.green)
        Text("电脑操作已暂停。请先清理或关闭含隐私资料的页面，再从「电脑」恢复询问。")
        Button("完成") {
          session.reset()
          session.close()
        }
      }
      if !session.notice.isEmpty {
        Text(session.notice).foregroundStyle(.secondary).fixedSize(
          horizontal: false, vertical: true)
      }
    }
    .font(.system(size: 15))
    .controlSize(.large)
    .padding(.horizontal, 28).padding(.vertical, 22)
    .frame(width: 550).tint(Ink.green)
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification))
    { _ in session.loseFocus() }
    .onReceive(
      NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.willSleepNotification)
    ) { _ in session.cancel("电脑即将休眠，已清空临时资料。") }
    .onReceive(
      NSWorkspace.shared.notificationCenter.publisher(
        for: NSWorkspace.sessionDidResignActiveNotification)
    ) { _ in session.cancel("已切换用户，临时资料已清空。") }
  }
  private func row(_ label: String, _ value: String) -> some View {
    GridRow {
      Text(label).foregroundStyle(.secondary)
      Text(verbatim: value).fontWeight(.medium).lineLimit(3).fixedSize(
        horizontal: false, vertical: true)
    }
  }

  @ViewBuilder private var editor: some View {
    VStack(alignment: .leading, spacing: 14) {
      Picker("资料类型", selection: Binding(get: { session.kind }, set: { session.choose($0) })) {
        ForEach(PrivateKind.allCases, id: \.self) { value in Text(value.rawValue).tag(value) }
      }.labelsHidden().pickerStyle(.segmented)
      SecureField(
        session.kind.hint, text: Binding(get: { session.text }, set: { session.enter($0) })
      )
      .textFieldStyle(.roundedBorder).privacySensitive().disableAutocorrection(true)
      HStack {
        Text("仅用一次，最长 5 分钟。原文不会发给助手。").foregroundStyle(.secondary)
        Spacer()
        if let seconds = session.expires {
          Text(String(format: "%d:%02d", seconds / 60, seconds % 60)).monospacedDigit()
            .foregroundStyle(.secondary)
        }
      }
      Divider()
      HStack {
        Picker("填入", selection: $session.selected) {
          Text("选择已打开的应用").tag(pid_t(0))
          ForEach(session.programs, id: \.processIdentifier) { app in
            Text(verbatim: (app.localizedName ?? "应用") + " · " + (app.bundleIdentifier ?? "")).tag(
              app.processIdentifier)
          }
        }
        Button {
          session.refreshTargets()
        } label: {
          Image(systemName: "arrow.clockwise")
        }.help("刷新应用")
      }
      Text("切换后有 8 秒点选空白输入框。回到 Sine 核对接收方，再决定是否填入。").foregroundStyle(.secondary).fixedSize(
        horizontal: false, vertical: true)
      HStack {
        Button("清空输入") { session.cancel() }.disabled(session.text.isEmpty)
        Spacer()
        Button("去选择输入框") { session.chooseField() }.buttonStyle(QuietButton(prominent: true)).disabled(
          !session.valid || session.target == nil)
      }
    }.disabled(session.busy)
  }
}
