import AppKit

// Reserve only native panel shortcuts. Text editing stays with the first responder.
@MainActor final class WorkbenchWindow: NSWindow {
  enum PanelCommand: String {
    case bot = "n"
    case form = "f"
    case computer = "c"
    case notes = "k"
    case maintenance = "u"
    case pause = "."
    static func match(_ text: String?, flags: NSEvent.ModifierFlags) -> Self? {
      let mods = flags.intersection([.command, .option, .control, .shift, .function])
      guard let key = text?.lowercased(), let command = Self(rawValue: key) else { return nil }
      let expected: NSEvent.ModifierFlags =
        command == .pause ? [.command, .option] : [.command, .shift]
      return mods == expected ? command : nil
    }
  }
  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    guard event.type == .keyDown, let desk = delegate as? Workbench,
      let command = PanelCommand.match(
        event.charactersIgnoringModifiers, flags: event.modifierFlags),
      (firstResponder as? NSTextInputClient)?.hasMarkedText() != true,
      (attachedSheet == nil && desk.session.panel == nil && !desk.session.botSlice.projectsOpen &&
        !desk.session.botSlice.cardCreatorOpen && desk.session.botSlice.editingCard == nil) || command == .pause
    else { return super.performKeyEquivalent(with: event) }
    if event.isARepeat { return true }
    desk.session.botSlice.gear.dismiss()
    switch command {
    case .bot: desk.createBot()
    case .form: desk.showPrivateForm()
    case .computer: desk.showComputer()
    case .notes: desk.showKnowledge()
    case .maintenance: desk.showMaintenance()
    case .pause: desk.stopComputer()
    }
    return true
  }
}

extension Workbench {
  func installMenu() {
    let main = NSMenu()
    func menu(_ title: String) -> NSMenu {
      let item = main.addItem(withTitle: title, action: nil, keyEquivalent: "")
      let sub = NSMenu(title: title)
      item.submenu = sub
      return sub
    }
    let info = menu("Sine")
    info.addItem(withTitle: "关于 Sine", action: #selector(about), keyEquivalent: "").target =
      self
    info.addItem(.separator())
    info.addItem(withTitle: "设置…", action: #selector(settings), keyEquivalent: ",").target = self
    info.addItem(.separator())
    info.addItem(
      withTitle: "隐藏 Sine", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
    info.addItem(
      withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)),
      keyEquivalent: "h"
    ).keyEquivalentModifierMask = [.command, .option]
    info.addItem(
      withTitle: "显示全部", action: #selector(NSApplication.unhideAllApplications(_:)),
      keyEquivalent: "")
    info.addItem(.separator())
    info.addItem(
      withTitle: "退出 Sine", action: #selector(NSApplication.terminate(_:)),
      keyEquivalent: "q")
    let work = menu("工作台")
    for (title, action, key) in [
      ("新任务", #selector(startTask), "n"), ("搜索 Bot 或任务…", #selector(searchTasks), "k"),
      ("放大文字", #selector(magnify), "="), ("缩小文字", #selector(reduce), "-"),
      ("还原字号", #selector(resetScale), "0"),
    ] { work.addItem(withTitle: title, action: action, keyEquivalent: key).target = self }
    let bot = work.addItem(withTitle: "新建 Bot…", action: #selector(createBot), keyEquivalent: "n")
    bot.keyEquivalentModifierMask = [.command, .shift]
    bot.target = self
    work.addItem(.separator())
    let form = work.addItem(
      withTitle: "安全表单…", action: #selector(showPrivateForm), keyEquivalent: "f")
    form.keyEquivalentModifierMask = [.command, .shift]
    form.target = self
    let cpu = work.addItem(
      withTitle: "电脑操作与权限…", action: #selector(showComputer), keyEquivalent: "c")
    cpu.keyEquivalentModifierMask = [.command, .shift]
    cpu.target = self
    let stop = work.addItem(
      withTitle: "暂停所有电脑操作", action: #selector(stopComputer), keyEquivalent: ".")
    stop.keyEquivalentModifierMask = [.command, .option]
    stop.target = self
    let library = work.addItem(
      withTitle: "本地知识库…", action: #selector(showKnowledge), keyEquivalent: "k")
    library.keyEquivalentModifierMask = [.command, .shift]
    library.target = self
    let health = work.addItem(
      withTitle: "应用体检与升级…", action: #selector(showMaintenance), keyEquivalent: "u")
    health.keyEquivalentModifierMask = [.command, .shift]
    health.target = self
    work.addItem(withTitle: "刷新当前对话", action: #selector(refresh), keyEquivalent: "r").target = self
    work.addItem(withTitle: "重启本机连接…", action: #selector(restart), keyEquivalent: "").target = self
    work.addItem(
      withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    let edit = menu("编辑")
    for (name, command, key) in [
      ("撤销", "undo:", "z"), ("重做", "redo:", "Z"), ("剪切", "cut:", "x"),
      ("复制", "copy:", "c"), ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a"),
    ] { edit.addItem(withTitle: name, action: NSSelectorFromString(command), keyEquivalent: key) }
    let windows = menu("窗口")
    windows.addItem(
      withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
    windows.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
    windows.addItem(withTitle: "显示工作台", action: #selector(reveal), keyEquivalent: "").target = self
    NSApp.windowsMenu = windows
    let helpMenu = menu("帮助")
    helpMenu.addItem(withTitle: "协作指南", action: #selector(help), keyEquivalent: "?").target = self
    helpMenu.addItem(withTitle: "打开使用说明", action: #selector(manual), keyEquivalent: "").target =
      self
    NSApp.mainMenu = main
  }

  @objc func reveal() { window.makeKeyAndOrderFront(nil) }
  @objc func about() {
    NSApp.orderFrontStandardAboutPanel(options: [
      .applicationName: "Sine",
      .credits: NSAttributedString(
        string:
          "原生 Mac 工作台 · 由 Sine 独立维护\nSine 原创部分采用 MITNC-1.0\n复用 T3 Code 会话等源码 · MIT\n点名识别来自 OpenMausBot · Apache-2.0"
      ),
    ])
  }
  @objc func manual() {
    NSWorkspace.shared.open(DeskPaths.resources.appendingPathComponent("使用说明.md"))
  }
  @objc func help() {
    tell(
      "使用 Sine 工作台",
      """
      ⇧⌘N 新建 Bot。创建时选定厂商和模型，之后可以调整每条任务的思考强度。
      ⌘N 在当前轨道新建任务。完成后可在同一任务上续聊。
      ⌘K 搜索任务。拖动对话栏边缘调整宽度，双击恢复默认。
      ⌘, 打开设置。旧会话与草稿保留在「历史记录」中。
      """)
  }

  private func scale(_ step:Int) {
    session.botSlice.gear.dismiss()
    session.setScaleStep(step)
  }
  @objc func magnify() { scale(session.scaleStep + 1) }
  @objc func reduce() { scale(session.scaleStep - 1) }
  @objc func resetScale() { scale(10) }
  private var canNavigate: Bool {
    window?.attachedSheet == nil && session.panel == nil && !session.botSlice.projectsOpen &&
      !session.botSlice.cardCreatorOpen && session.botSlice.editingCard == nil &&
      (window?.firstResponder as? NSTextInputClient)?.hasMarkedText() != true
  }
  @objc func startTask() {
    guard canNavigate else { return }
    session.botSlice.gear.dismiss()
    reveal()
    let bots = session.botSlice
    bots.settingsPage = nil
    bots.beginCreateCard(session, botId: "")
  }
  @objc func searchTasks() {
    guard canNavigate else { return }
    session.botSlice.gear.dismiss()
    reveal()
    session.botSlice.settingsPage = nil
    session.botSlice.searchFocus &+= 1
  }
  @objc func createBot() {
    guard canNavigate else { return }
    session.botSlice.gear.dismiss()
    reveal()
    session.botSlice.settingsPage = nil
    session.botSlice.creating = true
  }
  @objc func settings() {
    guard canNavigate else { return }
    session.botSlice.gear.dismiss()
    reveal()
    session.botSlice.settingsPage = "通用"
  }
  enum ConnectionAction { case wait, refresh, launch, confirmRestart }
  static func connectionAction(
    waiting: Bool, running: Bool, busy: Bool, force: Bool = false
  ) -> ConnectionAction {
    if waiting { return .wait }
    if running && !force { return .refresh }
    return (running || busy) ? .confirmRestart : .launch
  }

  @objc func refresh() { requestReconnect() }
  @objc func restart() { requestReconnect(force: true) }

  private func requestReconnect(force: Bool = false) {
    let bots = session.botSlice
    let active = busy > 0 || !apiTasks.isEmpty || bots.busy || bots.unfinishedCount > 0
    switch Self.connectionAction(
      waiting: waitingForView, running: service.isRunning, busy: active, force: force)
    {
    case .wait: return
    case .refresh:
      if !service.send(["op": "refresh"]) {
        session.note("刷新未发送，请从工作台菜单重启本机连接。")
      } else if !online {
        session.note("正在恢复原连接，不会重发任务或代为审批。", temporary: true)
      }
    case .launch: if session.botSlice.composer.flush() { reconnect() } else { tell("草稿尚未保存", session.botSlice.composer.issue) }
    case .confirmRestart:
      let title = active ? "仍有任务进行或等待审批" : "重启本机连接？"
      let detail =
        active
        ? "重启可能中断任务。不会重发任务或代为审批，请先核对当前进度。"
        : "请先核对未提交的内容。现有任务不会自动重发。"
      if confirm(title, detail, choice: "重启连接") {
        if bots.composer.flush() { reconnect() } else { tell("草稿尚未保存", bots.composer.issue) }
      }
    }
  }

  func tell(_ title: String, _ text: String) {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = text
    alert.addButton(withTitle: "知道了")
    alert.beginSheetModal(for: window)
  }

  func confirm(_ title: String, _ text: String, choice: String) -> Bool {
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = text
    alert.addButton(withTitle: "取消")
    alert.addButton(withTitle: choice)
    return alert.runModal() == .alertSecondButtonReturn
  }
}
