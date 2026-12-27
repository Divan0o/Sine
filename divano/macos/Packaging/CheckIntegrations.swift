import AppKit
import Foundation

// Offline only. No Mac permissions, Keychain, workspace or provider required.
@main @MainActor struct CheckIntegrations {
  static func rejects(_ work: () throws -> Void) {
    do {
      try work()
      fatalError("expected a refusal")
    } catch {}
  }
  static func toolBatch(_ wire: APIWire, _ inputs: [DeskObject]) throws -> DeskObject {
    let blocks: [DeskObject] = try inputs.enumerated().map { index, input in
      let id = "step-\(index)"
      let args = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
      switch wire {
      case .chat:
        return [
          "id": id, "type": "function",
          "function": ["name": "computer_use", "arguments": args],
        ]
      case .responses:
        return ["type": "function_call", "name": "computer_use", "call_id": id, "arguments": args]
      case .messages:
        return ["type": "tool_use", "name": "computer_use", "id": id, "input": input]
      }
    }
    switch wire {
    case .chat: return ["choices": [["message": ["tool_calls": blocks]]]]
    case .responses: return ["output": blocks]
    case .messages: return ["content": blocks]
    }
  }
  static func verifyBatch(_ api: APIExchange) throws {
    let inspect: DeskObject = ["action": "inspect", "app": "Demo"]
    let open: DeskObject = ["action": "open", "app": "Demo"]
    let press: DeskObject = ["action": "press", "element": 1, "observation": UUID().uuidString]
    let wire = api.target.protocol
    for batch in [[open, inspect], [open, press], [inspect, press, inspect]] {
      var copy = api
      let raw = try toolBatch(wire, batch)
      rejects { _ = try copy.read(raw) }
    }
    for batch in [[inspect, ["action": "press"]], Array(repeating: inspect, count: 5)] {
      var copy = api
      let raw = try toolBatch(wire, batch)
      rejects { _ = try copy.read(raw) }
    }
    for batch in [[inspect, inspect], [open], [inspect, open], [press]] {
      var copy = api
      guard case .calls(let calls) = try copy.read(toolBatch(wire, batch)),
        calls.count == batch.count
      else { fatalError("lost valid tool request") }
    }
  }
  static func verifyActivity(permission: ComputerPermission) async throws {
    let thread = UUID().uuidString
    var people = ComputerOperators()
    let row: DeskObject = ["alias": "界面设计", "thread": thread, "product": "codex"]
    people.replace([row])
    let actor = people.label(thread: thread, product: "codex")
    precondition(
      actor == "界面设计 · Codex"
        && people.label(thread: thread, product: "antigravity") == "Antigravity")
    for (name, valid) in [
      ("👩🏽‍💻研发", true), ("🏳️‍🌈测试", true), ("👨‍👩‍👧‍👧设计", true),
      ("\u{200D}伪造", false), ("A\u{200D}B", false), ("👩\u{200D}", false),
      ("👩\u{200D}\u{200D}💻", false), ("伪造\u{202E}标题", false),
    ] {
      people.replace([["alias": name, "thread": thread, "product": "codex"]])
      let label = people.label(thread: thread, product: "codex")
      let step = ComputerActivity(id: thread, actor: label, applicationName: "本机测试", action: .type)
      precondition(step.actor == (valid ? name + " · Codex" : "Codex"))
    }
    people.replace([row, row])
    precondition(people.label(thread: thread, product: "codex") == "Codex")
    people.replace([["alias": "伪造\n标题", "thread": thread, "product": "codex"]])
    precondition(people.label(thread: thread, product: "codex") == "Codex")
    let id = UUID().uuidString
    var state = ComputerActivity(id: id, actor: actor, applicationName: "Sine 操作练习", action: .type)
    precondition(!state.transition(id: "another", to: .working))
    precondition(!state.transition(id: id, to: .done))
    precondition(state.transition(id: id, to: .asking))
    precondition(state.transition(id: id, to: .ready))
    precondition(state.transition(id: id, to: .working))
    precondition(state.text.contains("输入文字") && state.text.contains("Sine 操作练习"))
    let filtered = ComputerActivity(
      id: id, actor: "wrong\nname", applicationName: "/Users/example/not-a-name", action: .inspect)
    precondition(!filtered.text.contains("example") && !filtered.text.contains("wrong"))
    var blocked = state
    precondition(blocked.transition(id: id, to: .protected))
    precondition(!blocked.transition(id: id, to: .done))
    var last = state
    precondition(last.transition(id: id, to: .done))
    precondition(!last.transition(id: id, to: .denied))
    let desk = Workbench()
    desk.computer = ComputerController(owner: desk, permission: permission)
    let strip = ComputerStrip(desk, menuBar: nil)
    desk.computerStrip = strip
    let root = NSView(frame: NSRect(x: 0, y: 0, width: 920, height: 44))
    root.addSubview(strip)
    NSLayoutConstraint.activate([
      strip.leadingAnchor.constraint(equalTo: root.leadingAnchor),
      strip.trailingAnchor.constraint(equalTo: root.trailingAnchor),
      strip.topAnchor.constraint(equalTo: root.topAnchor),
    ])
    strip.show(state)
    root.layoutSubtreeIfNeeded()
    let controls = (strip.subviews.first as! NSStackView).arrangedSubviews
    let takeover = controls.compactMap { $0 as? NSButton }.first { $0.title == "我来接管" }!
    precondition(!strip.isHidden && !takeover.isHidden && strip.frame.height == 44)
    precondition(
      controls.compactMap { $0 as? NSTextField }.contains { $0.stringValue == state.subtitle })
    if let output = ProcessInfo.processInfo.environment["DIVANO_EVIDENCE_DIR"] {
      let url = URL(fileURLWithPath: output, isDirectory: true).appendingPathComponent(
        "电脑操作状态条.png")
      if let bitmap = root.bitmapImageRepForCachingDisplay(in: root.bounds) {
        root.cacheDisplay(in: root.bounds, to: bitmap)
        try bitmap.representation(using: .png, properties: [:])?.write(to: url)
      }
    }
    precondition(permission.enable(confirmed: true, revision: permission.revision))
    let ticket = permission.revision
    var chunks = 0
    do {
      try await ComputerInput.typeChunks(String(repeating: "练习", count: 45)) { _ in
        guard permission.permitsExecution(revision: ticket, confirmedOnce: false) else {
          throw DeskIssue.expired
        }
        chunks += 1
        takeover.performClick(nil)
      }
      fatalError("a takeover must cancel the next batch")
    } catch is DeskIssue {}
    precondition(chunks == 1 && desk.computer.paused)
    precondition(state.transition(id: id, to: .stopped))
    precondition(!state.transition(id: id, to: .done))
    strip.show(state)
    precondition(takeover.isHidden)
    desk.computer.resume()
    precondition(!desk.computer.continuous && strip.isHidden)
    precondition(!permission.permitsExecution(revision: ticket, confirmedOnce: true))
    var visible = ""
    let text = String(repeating: "示例😀", count: 19)
    try await ComputerInput.typeChunks(text) { visible += String(decoding: $0, as: UTF16.self) }
    precondition(text == visible)
    print(
      "PASS operator alias isolation, protected takeover, late completion, native stop during multi-chunk typing, permission revision and UTF-16 boundaries"
    )
  }
  static func checkDesktopContract() throws {
    struct Matrix: Decodable {
      struct Path: Decodable {
        let path: String
        let allowed: Bool
      }
      struct Failure: Decodable {
        let kind, message, sample: String
        let accepted: [Int]
      }
      let paths: [Path]
      let api: [Failure]
    }
    let input = Data(CommandLine.arguments[3].utf8)
    let matrix = try JSONDecoder().decode(Matrix.self, from: input)
    let values = try JSONSerialization.jsonObject(with: input) as! DeskObject
    let allowed = values["actions"] as! [DeskObject]
    let denied = values["denied"] as! [DeskObject]
    for action in allowed { _ = try ComputerActionRequest.parse(action) }
    for action in denied { rejects { _ = try ComputerActionRequest.parse(action) } }
    print(
      "PASS \(allowed.count) minimum computer actions, \(denied.count) missing or invalid field cases agree"
    )
    for row in matrix.paths {
      precondition(BuiltInSkill.isAllowedPath(row.path) == row.allowed, row.path)
    }
    for path in ["/cafe\u{301}/plan.md", "/か\u{3099}.dev/run", "/tmp"] {
      precondition(BuiltInSkill.isAllowedPath(path))
    }
    for command in ["/goal，", "/context.dev/run", "/unknown", "/.."] {
      precondition(!BuiltInSkill.isAllowedPath(command))
    }
    for row in matrix.api {
      guard let kind = APIFailureKind(rawValue: row.kind) else { fatalError(row.kind) }
      let accepted = (99...600).filter { APIFailure.isAllowedStatus($0, for: kind) }
      precondition(accepted == row.accepted)
      precondition(APIFailure(kind).message == row.message)
      precondition(APIFailure(kind, status: accepted.first).message == row.sample)
    }
    print(
      "PASS \(matrix.paths.count) path spellings, \(502 * matrix.api.count) HTTP status combinations and safe messages agree"
    )
  }

  static func main() async throws {
    try checkDesktopContract()
    try CheckArchive.run()
    typealias Shortcut = WorkbenchWindow.PanelCommand
    precondition(Shortcut.match("F", flags: [.command, .shift]) == .form)
    precondition(Shortcut.match("f", flags: [.command, .shift, .capsLock]) == .form)
    precondition(Shortcut.match("f", flags: [.command]) == nil)
    precondition(Shortcut.match("F", flags: [.command, .shift, .control]) == nil)
    precondition(Shortcut.match("F", flags: [.shift]) == nil)
    precondition(Shortcut.match("P", flags: [.command, .shift]) == nil)
    precondition(Shortcut.match("c", flags: [.command]) == nil)
    precondition(Shortcut.match("C", flags: [.command, .shift]) == .computer)
    precondition(Shortcut.match("K", flags: [.command, .shift]) == .notes)
    precondition(Shortcut.match("N", flags: [.command, .shift]) == .bot)
    precondition(Shortcut.match("n", flags: [.command, .shift, .capsLock]) == .bot)
    precondition(Shortcut.match("n", flags: [.command]) == nil)
    precondition(Shortcut.match("k", flags: [.command]) == nil)
    precondition(Shortcut.match("U", flags: [.command, .shift]) == .maintenance)
    precondition(Shortcut.match(".", flags: [.command, .option]) == .pause)
    print("PASS native panel shortcuts and editing keys remain distinct")
    let port = Int(CommandLine.arguments[1])!
    let base = "http://127.0.0.1:\(port)"
    let schema =
      try JSONSerialization.jsonObject(
        with: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2]))) as! DeskObject
    let values =
      ((schema["properties"] as! DeskObject)["action"] as! DeskObject)["enum"] as! [String]
    let obs = UUID().uuidString
    // The cross-runtime contract above exercises each action with its exact required fields.
    let mixed: DeskObject = [
      "action": "inspect", "app": "Demo App", "x": 0, "y": 1000, "toX": 500, "toY": 700,
      "key": "cmd+f", "text": "测试文字", "observation": obs, "element": 5, "delta": 2,
    ]
    rejects { _ = try ComputerActionRequest.parse(mixed) }
    for invalid in [
      ["action": "shell"], ["action": "execute"], ["action": "open", "app": "../Fake"],
      ["action": "private_form"], ["action": "apps", "password": "invalid"],
      ["action": "type", "text": "x\n", "observation": obs],
      ["action": "key", "key": "cmd+v", "observation": obs],
      ["action": "click", "x": 345, "y": 9999, "observation": obs],
      ["action": "scroll", "x": 1, "y": 2, "delta": 0, "observation": obs],
      ["action": "click", "x": 1, "y": 2], ["action": "press", "element": -1, "observation": obs],
    ] as [DeskObject] { rejects { _ = try ComputerActionRequest.parse(invalid) } }
    precondition(!ComputerController.permitted("com.divano.desk.mac"))
    precondition(!ComputerController.permitted("com.apple.systempreferences"))
    precondition(!ComputerController.permitted("com.apple.keychainaccess"))
    precondition(!ComputerController.permitted("com.apple.Terminal"))
    print(
      "PASS \(values.count) computer operations, malformed input, protected apps and no private-form tool"
    )

    let domain = "local.sine.fixture." + UUID().uuidString
    let defaults = UserDefaults(suiteName: domain)!
    defer { defaults.removePersistentDomain(forName: domain) }
    func restored() -> ComputerPermission { ComputerPermission(defaults: defaults, domain: domain) }
    let permission = restored()
    let initial = permission.revision
    precondition(permission.mode == .ask)
    precondition(!permission.permitsExecution(revision: initial, confirmedOnce: false))
    precondition(permission.permitsExecution(revision: initial, confirmedOnce: true))
    precondition(!permission.enable(confirmed: false, revision: initial))
    precondition(restored().mode == .ask)
    precondition(permission.enable(confirmed: true, revision: initial))
    let authorized = permission.revision
    precondition(!permission.permitsExecution(revision: initial, confirmedOnce: true))
    precondition(restored().mode == .full)
    for _ in values {
      precondition(permission.permitsExecution(revision: authorized, confirmedOnce: false))
    }
    permission.pause()
    precondition(!permission.permitsExecution(revision: authorized, confirmedOnce: true))
    precondition(!permission.enable(confirmed: true, revision: authorized))
    let paused = restored()
    precondition(paused.mode == .paused)
    precondition(!paused.permitsExecution(revision: paused.revision, confirmedOnce: true))
    paused.ask()
    precondition(restored().mode == .ask)
    let staleRevision = paused.revision
    paused.pause()
    paused.ask()
    precondition(!paused.enable(confirmed: true, revision: staleRevision))
    precondition(paused.enable(confirmed: true, revision: paused.revision))
    paused.ask()
    precondition(!paused.permitsExecution(revision: paused.revision, confirmedOnce: false))
    precondition(restored().mode == .ask)
    for _ in 0..<20 {
      let active = restored()
      precondition(active.enable(confirmed: true, revision: active.revision))
      let id = UUID().uuidString
      precondition(active.beginAction(id, revision: active.revision))
      precondition(!active.beginAction(id, revision: active.revision))
      active.acknowledge(UUID().uuidString)
      precondition(active.pending == id)
      // Simulate death between executing a click and its receipt in full mode.
      let restarted = restored()
      precondition(restarted.needsCheck && restarted.mode == .paused)
      restarted.ask()
      restarted.acknowledge(id)
      precondition(!restarted.permitsExecution(revision: restarted.revision, confirmedOnce: true))
      precondition(!restarted.enable(confirmed: true, revision: restarted.revision))
      restarted.ask(checked: true)
      precondition(restored().mode == .ask)
      let next = UUID().uuidString
      precondition(restarted.beginAction(next, revision: restarted.revision))
      restarted.acknowledge(next)
      precondition(!restored().needsCheck && restored().mode == .ask)
    }
    let run = UUID().uuidString
    let thread = UUID().uuidString
    let revision = UUID()
    // No AX reads. Use our own application element as an opaque identity.
    let testElement = AXUIElementCreateApplication(getpid())
    func scope(
      _ kind: ComputerAction = .inspect, _ window: String = "one", actor: String = run,
      origin: String = thread, grant: UUID = revision, appID: String = "local.sine.actionlab"
    ) -> ComputerWindowGrant? {
      let view = ObservedWindow(
        run: actor, pid: getpid(), bundleId: appID, panel: testElement,
        bounds: .zero, elements: [], focus: nil, title: window)
      return ComputerWindowGrant(kind, view, run: actor, thread: origin, revision: grant, now: 100)
    }
    let grant = scope()!
    precondition(grant.covers(scope()!, now: 699))
    precondition(!grant.covers(scope()!, now: 700))
    precondition(!grant.covers(scope(.screenshot)!, now: 101))
    precondition(!grant.covers(scope(.inspect, "two")!, now: 101))
    precondition(!grant.covers(scope(actor: UUID().uuidString)!, now: 101))
    precondition(!grant.covers(scope(origin: UUID().uuidString)!, now: 101))
    precondition(!grant.covers(scope(grant: UUID())!, now: 101))
    precondition(!grant.covers(scope(appID: "other")!, now: 101))
    precondition(scope(.click) == nil && scope(.type) == nil && scope(.key) == nil)
    precondition(scope(actor: "") == nil && scope(origin: "") == nil)
    print("PASS 20 uncertain computer restarts, stale receipt, narrow window scope and expiration")
    precondition(ComputerController.permitted("local.sine.actionlab"))
    precondition(!ComputerController.permitted("com.apple.SecurityAgent"))
    precondition(!ComputerController.permitted("com.apple.CoreAuthUI"))
    precondition(!ComputerController.permitted("com.apple.systempreferences.Privacy"))
    precondition(!ComputerController.permitted("com.apple.Passwords"))
    print(
      "PASS private permission fixture: default, cancel, explicit opt-in, restart, 13 decisions, pause, stale consent and revoke"
    )

    precondition(MacControlAccess.classify(any: false, all: false) == .unavailable)
    precondition(MacControlAccess.classify(any: true, all: false) == .limited)
    precondition(MacControlAccess.classify(any: true, all: true) == .all)
    precondition(!MacControlAccess.permits(nil) && !MacControlAccess.permits(""))
    // Exercise the actual owner controls with a simulated system grant, never TCC.
    _ = NSApplication.shared.setActivationPolicy(.prohibited)
    try await CheckArchive.session()
    try await verifyActivity(permission: restored())
    let enable = NSButton()
    var access = MacControlAccess.unavailable
    var recording = false
    let panel = MacAccessView(enable: enable, readControl: { access }, readRecording: { recording })
    func contains(_ text: String) -> Bool {
      panel.subviews.compactMap { $0 as? NSTextField }.contains { $0.stringValue == text }
    }
    precondition(!enable.isEnabled && contains(MacControlAccess.unavailable.label))
    access = .limited
    panel.recheck()
    precondition(enable.isEnabled && contains(MacControlAccess.limited.label))
    access = .all
    recording = true
    panel.recheck()
    precondition(enable.isEnabled && contains(MacControlAccess.all.label) && contains("已授权"))
    access = .unavailable
    panel.recheck()
    precondition(!enable.isEnabled && contains("已授权"))
    print(
      "PASS control panel refresh tracks absent, scoped, all and revoked access independently of capture"
    )

    let fixed = Date(timeIntervalSinceReferenceDate: 3000)
    for (kind, value) in [
      (PrivateKind.phone, "+1 202 555 0100"), (.mail, "test@example.invalid"), (.code, "A1234"),
      (.name, "测试员"), (.address, "示例地址"),
    ] {
      let fill = try SingleFill(value, kind: kind, at: fixed, uptime: 1)
      let alias = fill
      let used = try fill.take(at: fixed.addingTimeInterval(5), uptime: 6)
      precondition(used == value)
      rejects { _ = try alias.take(at: fixed, uptime: 2) }
      let expired = try SingleFill(value, kind: kind, at: fixed, uptime: 1)
      rejects { _ = try expired.take(at: fixed.addingTimeInterval(300), uptime: 5) }
      rejects { _ = try expired.take(at: fixed, uptime: 2) }
      let clock = try SingleFill(value, kind: kind, at: fixed, uptime: 1)
      rejects { _ = try clock.take(at: fixed.addingTimeInterval(6), uptime: 302) }
      let closed = try SingleFill(value, kind: kind)
      closed.discard()
      rejects { _ = try closed.take() }
    }
    for invalid in ["123", "1234\n", "text1234\u{200E}"] {
      rejects { _ = try SingleFill(invalid, kind: .code) }
    }
    for url in [
      "https://x@invalid.example", "http://example.com", "file:///etc", "https://xn--xyz.test",
    ] {
      rejects { _ = try PrivateDestination.origin(URL(string: url)!) }
    }
    let shown = try PrivateDestination.origin(
      URL(string: "https://example.invalid:8443/secret?private=123")!)
    precondition(shown == "https://example.invalid:8443")
    print(
      "PASS all private values consumed once, cancellation, expiry, invalid input and host-only preview"
    )
    func focus(_ pid: pid_t = 23, _ path: String = "fill") -> PrivateFieldContext {
      PrivateFieldContext(
        pid: pid, bundle: "com.example.qa", bounds: .zero, title: "mock", label: "test",
        rect: .zero, document: URL(string: "https://example.invalid/" + path))
    }
    let selected = focus()
    try selected.validate(focus(), sameWindow: true, sameField: true, samePage: true)
    for flags in [(false, true, true), (true, false, true), (true, true, false)] {
      rejects {
        try selected.validate(focus(), sameWindow: flags.0, sameField: flags.1, samePage: flags.2)
      }
    }
    for changed in [focus(24), focus(23, "changed")] {
      rejects { try selected.validate(changed, sameWindow: true, sameField: true, samePage: true) }
    }
    print("PASS changes to the application, field, window or web document invalidate the selection")
    let schemaData = try JSONSerialization.data(withJSONObject: schema)
    precondition(!String(decoding: schemaData, as: UTF8.self).contains("private_form"))

    func profile(_ wire: String, _ url: String, _ tools: Bool = true, _ think: String = "default")
      throws -> APIProfile
    {
      try APIProfile.new([
        "protocol": wire, "base": url, "name": "Synthetic", "model": "mock-only", "thinking": think,
        "tools": tools, "vision": false,
      ])
    }
    func turn(_ p: APIProfile, effort: String? = nil, chair: Bool = false) -> APITurn {
      APITurn(
        id: UUID().uuidString, threadId: UUID().uuidString, profile: p.id, effort: effort,
        body: "mock request", history: chair ? [] : [.init(user: "user", assistant: "answer")],
        chair: chair)
    }
    for invalid in [
      "http://example.invalid", "http://localhost.invalid", "https://a:b@x.invalid",
      "https://x.invalid?key=y", "https://x.invalid/v1/messages", "https://x.invalid/%2e",
      "https://x.invalid/../y", "https://x.invalid/#secret", base + "@outside.invalid",
    ] {
      rejects { _ = try profile("chat", invalid) }
    }
    let p = try profile("chat", base)
    let t = turn(p)
    let tickets = APITickets()
    var clock = 1.0
    tickets.now = { clock }
    let token = try tickets.stage([t], profiles: [p])
    rejects { _ = try tickets.consume(token, id: t.id, profiles: [p]) }
    precondition(!tickets.decide(token, allow: false))
    rejects { _ = try tickets.consume(token, id: t.id, profiles: [p]) }
    let again = try tickets.stage([t], profiles: [p])
    precondition(tickets.decide(again, allow: true))
    _ = try tickets.consume(again, id: t.id, profiles: [p])
    rejects { _ = try tickets.consume(again, id: t.id, profiles: [p]) }
    let expired = try tickets.stage([t], profiles: [p])
    precondition(tickets.decide(expired, allow: true))
    clock += 36
    rejects { _ = try tickets.consume(expired, id: t.id, profiles: [p]) }
    let stale = try tickets.stage([t], profiles: [p])
    precondition(tickets.decide(stale, allow: true))
    rejects { _ = try tickets.consume(stale, id: t.id, profiles: [try profile("chat", base)]) }
    rejects { _ = try tickets.stage([t, t], profiles: [p]) }
    rejects { _ = try tickets.stage([turn(p, effort: "invalid")], profiles: [p]) }
    let head = try APIExchange(ConfirmedAPI(profile: p, turn: turn(p, chair: true)), schema: schema)
    precondition(head.body()["tools"] == nil)
    for wire in [APIWire.chat, .responses, .messages] {
      let model = try profile(wire.rawValue, base)
      let local = try APIExchange(ConfirmedAPI(profile: model, turn: turn(model)), schema: schema)
      try verifyBatch(local)
      precondition(local.body()["tool_choice"] == nil && local.body()["parallel_tool_calls"] == nil)
      let host = wire == .messages ? "api.anthropic.com" : "api.openai.com"
      let direct = try profile(wire.rawValue, "https://\(host)/v1")
      for chair in [false, true] {
        let job = ConfirmedAPI(profile: direct, turn: turn(direct, chair: chair))
        let body = try APIExchange(job, schema: schema).body()
        if chair {
          precondition(body["tool_choice"] == nil && body["parallel_tool_calls"] == nil)
        } else if wire == .messages {
          let choice = body["tool_choice"] as? DeskObject
          precondition(
            choice?["type"] as? String == "auto"
              && choice?["disable_parallel_tool_use"] as? Bool == true)
        } else {
          precondition(body["parallel_tool_calls"] as? Bool == false)
        }
      }
      print(
        "PASS \(wire) preflight blocks unsafe batches before execution, keeps safe calls and custom request fields"
      )
    }
    for (wire, thinking, effort) in [
      ("chat", "qwen", "enabled"), ("chat", "deepseek", "high"), ("responses", "openai", "high"),
      ("messages", "anthropic", "medium"),
    ] {
      let model = try profile(wire, base, true, thinking)
      let job = ConfirmedAPI(profile: model, turn: turn(model, effort: effort))
      var chat = try APIExchange(job, schema: schema)
      let result = try await APITransport.send(
        APITransport.request(model, key: "fixture", body: chat.body()))
      guard case .calls(let calls) = try chat.read(result), calls.count == 1,
        calls.first?.input["action"] as? String == "apps"
      else { fatalError("tool response") }
      var duplicate = chat
      rejects { _ = try duplicate.read(result) }
      rejects { try duplicate.results([(calls[0], ComputerResult.denied("denied"))]) }
      try chat.results([(calls[0], ComputerResult(text: "fixture-success"))])
      let answer = try await APITransport.send(
        APITransport.request(model, key: "fixture", body: chat.body()))
      guard case .answer(let reply) = try chat.read(answer), reply == "qa" else {
        fatalError("bad answer")
      }
      print("PASS \(wire) \(thinking) effort, turn history, tool round-trip and duplicate guard")
    }
    let errors: [(String, APIFailureKind, Int?, String)] = [
      ("redirect", .redirect, 307, "重定向"), ("unauthorized", .auth, 401, "拒绝认证"),
      ("ratelimit", .limited, 429, "限流"), ("check-400", .invalid, 400, "参数"),
      ("check-403", .auth, 403, "认证"), ("check-404", .invalid, 404, "参数"),
      ("check-422", .invalid, 422, "参数"), ("check-503", .unknown, 503, "计费"),
      ("check-malformed", .unknown, nil, "核对"), ("check-slow", .timeout, nil, "超时"),
    ]
    for (name, kind, status, fragment) in errors {
      let model = try profile("chat", base + "/" + name)
      do {
        var request = try APITransport.request(model, key: "fixture", body: ["model": "mock"])
        if name == "check-slow" { request.timeoutInterval = 0.38 }
        _ = try await APITransport.send(request)
        fatalError("unsafe reply accepted")
      } catch let issue as APIFailure {
        precondition(issue.kind == kind && issue.status == status, name)
        precondition(issue.message.contains(fragment), name)
        precondition(
          !issue.message.contains("fixture")
            && !issue.message.contains("internal-sensitive-response"))
      }
    }
    precondition(APIFailure(.auth, status: 429).status == nil)
    precondition(APIFailure(.partial, status: 401).message.contains("计费"))
    print(
      "PASS 10 loopback API failure paths, classified HTTP status, transport timeout and partial progress"
    )
    print(
      "PASS cancellation, stale/expired ticket, validation, 307 refusal, 401/429 redaction and no retry"
    )
  }
}
