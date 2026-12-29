import AppKit
import SwiftUI
import simd

// In-process native UI benchmark. No desktop automation permissions, screen capture, service,
// model calls, clipboard changes or production data. See check-workbench.zsh for the build.
private func now() -> Double { CACurrentMediaTime() * 1000 }

@MainActor
private struct Element {
  let node: NSObject
  let window: NSWindow
  // SwiftUI nodes implement the AppKit accessors without declaring NSAccessibilityProtocol.
  func read(_ key: String) -> Any? {
    node.responds(to: NSSelectorFromString(key)) ? node.value(forKey: key) : nil
  }
  var id: String { read("accessibilityIdentifier") as? String ?? "" }
  var label: String { read("accessibilityLabel") as? String ?? "" }
  var value: String { read("accessibilityValue") as? String ?? "" }
  var enabled: Bool { read("isAccessibilityEnabled") as? Bool == true }
  var selected: Bool { value == "已选中" || read("isAccessibilitySelected") as? Bool == true }
  var rect: NSRect {
    if let view = node as? NSView { return view.convert(view.bounds, to: nil) }
    guard let frame = (read("accessibilityFrame") as? NSValue)?.rectValue else { return .zero }
    return window.convertFromScreen(frame)
  }
  var center: NSPoint { NSPoint(x: rect.midX, y: rect.midY) }
  // Asking SwiftUI for every child of an offscreen LazyVStack can instantiate
  // invisible rows and fire their pagination handlers. Avoid the track list
  // when verifying the conversation pane or the split handle.
  func pane(_ predicate: (Element) -> Bool) -> Element? {
    find(predicate, skippingTracks: true)
  }
  func find(_ predicate: (Element) -> Bool, skippingTracks: Bool = false, depth: Int = 0)
    -> Element?
  {
    if skippingTracks && node is NSScrollView && rect.minX < 300 { return nil }
    if predicate(self) { return self }
    guard depth < 20, let children = read("accessibilityChildren") as? [NSObject] else {
      return nil
    }
    for child in children {
      if let hit = Element(node: child, window: window).find(
        predicate, skippingTracks: skippingTracks, depth: depth + 1)
      {
        return hit
      }
    }
    return nil
  }
  func event(_ type: NSEvent.EventType, at point: NSPoint) {
    let event = NSEvent.mouseEvent(
      with: type, location: point, modifierFlags: [],
      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
      context: nil,
      eventNumber: 1, clickCount: 1, pressure: (type == .leftMouseUp || type == .rightMouseUp) ? 0 : 1)!
    if let isolated = window as? OffscreenWindow {
      isolated.deliver(event, at: point)
      return
    }
    // Queue and dequeue in this process so NSApp.currentEvent matches the
    // mouse action. Direct NSWindow dispatch leaves the previous event there.
    NSApp.postEvent(event, atStart: true)
    let mask = NSEvent.EventTypeMask(rawValue: 1 << type.rawValue)
    if let next = NSApp.nextEvent(
      matching: mask, until: Date().addingTimeInterval(0.05),
      inMode: .default, dequeue: true)
    {
      NSApp.sendEvent(next)
    }
  }
  func click() {
    // SwiftUI-only navigation controls require a key window for mouse
    // dispatch. Use the node's own accessibility action only to reset the
    // fixture, fold the pane or zoom. Task, track, gear and menu clicks
    // always go through the real hit-tested mouse handlers.
    if window is OffscreenWindow,
      ["back", "collapse-conversation", "expand-conversation", "zoom-in", "zoom-out"].contains(id)
    {
      _ = read("accessibilityPerformPress")
      return
    }
    let point = center
    event(.leftMouseDown, at: point)
    event(.leftMouseUp, at: point)
  }
}

// Background measurements are process-local layouts, never screen timings.
// Refuse even AppKit's implicit ordering and key-window promotion on mouse-down.
@MainActor
private final class OffscreenWindow: NSWindow {
  // Replay visibility notifications without ordering a real window. Keep a
  // separate check of AppKit's actual state for the entire test.
  enum Visibility { case idle, minimized, covered }
  private var simulation: Visibility?
  var actuallyVisible: Bool { super.isVisible }
  override var isVisible: Bool { simulation.map { $0 != .minimized } ?? super.isVisible }
  override var isMiniaturized: Bool { simulation == .minimized }
  override var occlusionState: NSWindow.OcclusionState { simulation == .idle ? [.visible] : [] }
  func simulate(_ state: Visibility) {
    simulation = state
    NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: self)
  }

  private weak var pressed: NSView?
  private weak var rightPressed: NSView?
  private(set) var firstRowHit = false
  private(set) var lastHitKey: String?
  func deliver(_ event: NSEvent, at point: NSPoint) {
    guard let host = contentView else { return }
    let local = host.superview?.convert(point, from: nil) ?? point
    switch event.type {
    case .leftMouseDown:
      let hit = host.hitTest(local)
      pressed = hit
      firstRowHit = hit != nil && hit === WorkbenchClick.HitArea.firstOption
      lastHitKey = (hit as? WorkbenchClick.HitArea)?.key
      hit?.mouseDown(with: event)
    case .leftMouseDragged:
      pressed?.mouseDragged(with: event)
    case .leftMouseUp:
      pressed?.mouseUp(with: event)
      pressed = nil
    case .rightMouseDown:
      let hit = host.hitTest(local)
      rightPressed = hit
      firstRowHit = hit != nil && hit === WorkbenchClick.HitArea.firstOption
      lastHitKey = (hit as? WorkbenchClick.HitArea)?.key
      hit?.rightMouseDown(with: event)
    case .rightMouseDragged:
      rightPressed?.rightMouseDragged(with: event)
    case .rightMouseUp:
      rightPressed?.rightMouseUp(with: event)
      rightPressed = nil
    default:
      break
    }
  }
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
  override func order(_ place: NSWindow.OrderingMode, relativeTo otherWin: Int) {
    if place == .out { super.order(place, relativeTo: otherWin) }
  }
  override func orderFrontRegardless() {}
  override func makeKeyAndOrderFront(_ sender: Any?) {}
}

@main @MainActor
private final class CheckWorkbench: NSObject {
  let app = Workbench()
  let window: NSWindow = {
    let rect = NSRect(x: 0, y: 0, width: CommandLine.arguments.contains("--narrow") ? 820 : 1125, height: 740)
    let mask: NSWindow.StyleMask = [.titled, .miniaturizable, .resizable]
    if CommandLine.arguments.contains("--foreground") {
      return WorkbenchWindow(contentRect: rect, styleMask: mask, backing: .buffered, defer: false)
    }
    return OffscreenWindow(contentRect: rect, styleMask: mask, backing: .buffered, defer: false)
  }()
  lazy var model = SineSession(app, skillStore: nil, libraryFile: URL(fileURLWithPath: "/dev/null"))
  var bots: BotSlice { model.botSlice }
  let args = CommandLine.arguments
  var foreground: Bool { args.contains("--foreground") }
  var background: Bool { !foreground }
  let jobs = Int(CommandLine.arguments.dropFirst().first ?? "") ?? 24
  var count: Int {
    if args.contains("--mixed") { return 11 }
    if args.contains("--links1000") || args.contains("--tracks12") { return 12 }
    return jobs == 5000 ? 20 : jobs == 500 ? 6 : 2
  }
  var records = [DeskObject]()
  var tracks = [DeskObject]()
  var root: Element { Element(node: window.contentView!, window: window) }
  var trackPageReads = 0
  var orderCommits = 0
  var outstanding = 0
  var slowPending = false
  var finished = 0.0

  func fixture() {
    tracks = (0..<count).map { i -> DeskObject in
      [
        "id": "B\(i)", "name": "Track-\(i)", "status": "active", "model": "bench",
        "provider": "codex",
        "generation": 1, "ui_synth_json": ["waveform": "sine", "color": "#58D6AB"],
      ]
    }
    if recent {
      for i in tracks.indices { tracks[i]["orderRevision"] = 0 }
    }
    records = (0..<jobs).map { i -> DeskObject in
      [
        "id": "J\(i)", "shortId": "S-\(i)", "botId": "B\(i % count)", "provider": "codex",
        "model": "bench",
        "status": "completed", "message": "Prompt-\(i)", "prompt": "Prompt-\(i)",
        "reply": "Summary-\(i)",
        "previousId": "P\(i)", "updatedAt": jobs - i, "createdAt": jobs - i,
      ]
    }
    if projectFixture {
      for i in tracks.indices {
        tracks[i]["role"] = i == 0 ? "standard" : "worker"
        tracks[i]["tier"] = "L1A_FILE_IO"
        tracks[i]["armed"] = 1
        tracks[i]["fanout"] = 4
      }
    }
    model.post = { [unowned self] payload in
      let request = SineItem(payload)
      if projectFixture && request["method"] == "workbench.getProject" {
        projectReads += 1
        let id = request["root"]
        model.receive("botResult",["requestId":request["requestId"],"project":fixtureDetail(id)])
        return true
      }
      if projectFixture && request["method"] == "workbench.startProject" {
        misses += 1
        return false
      }
      if request["method"] == "workbench.reorder" {
        let input = tracks.compactMap { $0["id"] as? String }
        let output = request.strings("ids")
        guard request.strings("expected_order") == input,
          output == BotDrop.movedStep(input, id: input[0], delta: 1) else { misses += 1; return false }
        tracks.swapAt(0,1)
        orderCommits += 1
        model.receive("botResult",["requestId":request["requestId"]])
        refresh()
        return true
      }
      if request["method"] == "workbench.info" {
        slowPending = true
        let start = now()
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [unowned self] in
          bots.receive(
            "botResult", SineItem(["requestId": request["requestId"], "info": DeskObject()]),
            model: model)
          slowPending = false
          add("background", now() - start)
        }
        return true
      }
      if request["method"] == "workbench.track" {
        guard let owner = Int(request["botId"].dropFirst()), owner >= 0, owner < count else {
          return false
        }
        trackPageReads += 1
        let ids = Array(stride(from: owner, to: jobs, by: count))
        let offset =
          (Int(request["afterId"].dropFirst()).flatMap { ids.firstIndex(of: $0) } ?? -1) + 1
        let page = ids.dropFirst(offset).prefix(32)
        let data: DeskObject = [
          "jobs": page.map { records[$0] }, "revision": 0,
          "afterId": offset + page.count < ids.count ? "J\(page.last!)" : "",
        ]
        DispatchQueue.main.async { [unowned self] in
          model.receive("botResult", ["requestId": request["requestId"], "track": data])
        }
        return true
      }
      guard request["op"] == "bot", ["jobs.get", "workbench.history"].contains(request["method"]),
        let i = Int(request["jobId"].dropFirst()), records.indices.contains(i)
      else { return false }
      let job = records[i]
      let prev: DeskObject = [
        "id": "P\(i)", "botId": "B\(i % count)", "status": "completed",
        "message": "Earlier-\(i)", "reply": "History-\(i)", "shortId": "P-\(i)",
      ]
      outstanding += 1
      DispatchQueue.main.asyncAfter(deadline: .now()) { [unowned self] in
        let response = SineItem([
          "requestId": request["requestId"], "detail": ["job": job], "history": [prev, job],
        ])
        bots.receive("botResult", response, model: model)
        outstanding -= 1
        finished = now()
      }
      return true
    }
    model.online = true
    refresh()
    bots.choose("B0")
    if args.contains("--mixed") {
      for i in 0..<count {
        bots.layout.setTrackHeight(CGFloat([60, 90, 120, 180][i % 4]), for: "B\(i)")
      }
    }
  }
  // Default stress case passes every record into the native slice. --recent reproduces
  // the recent-32 projection for these terminal jobs and serves older rows by track.
  var recent: Bool { args.contains("--recent") }
  func refresh() {
    let projected = recent ? Array(records.prefix(32)) : records
    var routes = [DeskObject]()
    if args.contains("--wires") || args.contains("--links1000") {
      let limit = args.contains("--links1000") ? 1001 : 500
      for i in 0..<(min(records.count,limit) - 1) {
        routes.append(["id":"wire-\(i)", "sourceId":"J\(i)", "targetId":"J\(i+1)",
          "sourceBot":"B\(i % count)", "targetBot":"B\((i+1) % count)",
          "status":records[i]["status"] as? String ?? "idle", "mode":i % 2 == 0 ? "auto" : "manual",
          "pending":0, "revision":1])
      }
    }
    var snapshot:DeskObject = ["jobs": projected, "bots": tracks, "routes":routes]
    if projectFixture {
      snapshot["projectionId"] = "fixture"
      snapshot["projectionSeq"] = 1
      snapshot["projects"] = ["P","Q"].map { ["id":$0,"goal":"协作项目 " + $0,"revision":2,"stage":"评审"] as DeskObject }
      snapshot["tickets"] = [1,2].map { i in
        ["ref":"t\(i)", "jobId":"J\(i)", "risk":"L3", "summary":"模型外发审批 \(i)", "status":"pending"]
      }
    }
    bots.receive("botInbox", SineItem(snapshot), model: model)
  }
  func backgroundIsolated() -> Bool {
    guard background else { return true }
    if NSApp.activationPolicy() != .prohibited || NSApp.isActive { return false }
    guard let isolated = window as? OffscreenWindow, !isolated.actuallyVisible,
      !window.isKeyWindow, !window.isMainWindow else { return false }
    if NSApp.windows.contains(where: { $0 !== window && ($0.isVisible || $0.isKeyWindow || $0.isMainWindow) }) {
      return false
    }
    if window.attachedSheet != nil { return false }
    return true
  }
  private func frameMetric(_ foregroundName: String, _ offscreenName: String) -> String {
    foreground ? foregroundName : offscreenName
  }
  func pump(until limit: Date) {
    repeat {
      autoreleasepool {
        if let event = NSApp.nextEvent(
          matching: .any, until: limit, inMode: .default, dequeue: true)
        {
          NSApp.sendEvent(event)
        }
        if foreground { NSApp.updateWindows() }
      }
    } while Date() < limit
  }
  func setup() {
    app.window = window
    window.title = "Sine UI benchmark"
    window.isRestorable = false
    window.isReleasedWhenClosed = false
    window.tabbingMode = .disallowed
    if foreground { window.center() }
    fixture()
    let host = NSHostingView(rootView: SineHome(model: model))
    host.sizingOptions = []
    if foreground {
      window.contentView = host
      window.makeKeyAndOrderFront(nil)
      window.orderFrontRegardless()
      pump(until: Date().addingTimeInterval(0.5))
    } else {
      // Use the configured window geometry for offscreen and onscreen tests alike.
      let size = window.contentLayoutRect.size
      host.frame = NSRect(origin: .zero, size: size)
      window.contentView = host
      host.layoutSubtreeIfNeeded()
      CATransaction.flush()
      pump(until: Date().addingTimeInterval(0.5))
      if !backgroundIsolated() {
        misses += 1
        failures += 1
      }
    }
  }
  var failures = 0
  func idle() {
    let isolated = window as? OffscreenWindow
    if let isolated {
      print("Simulated visibility, offscreen only")
      isolated.simulate(.idle)
    }
    let duration = args.contains("--smoke") ? 1.0 : 60.0
    func observe(_ name: String, _ condition: () -> Bool) {
      pump(until: Date().addingTimeInterval(1))
      ScopeView.frames = 0
      TaskWireController.frames = 0
      let cpuStart = clock()
      let start = now()
      var invalid = 0
      repeat {
        if !condition() || !backgroundIsolated() { invalid += 1 }
        pump(until: Date().addingTimeInterval(0.1))
      } while now() - start < duration * 1000
      if invalid != 0 || ScopeView.frames != 0 || TaskWireController.frames != 0 { failures += 1 }
      print(
        name, "ms", now() - start, "frames", ScopeView.frames, "wireFrames", TaskWireController.frames,
        "cpuPercent", Double(clock() - cpuStart) * 100000 / Double(CLOCKS_PER_SEC) / (now() - start), "invalid", invalid,
        window.occlusionState.rawValue, window.isVisible, window.isMiniaturized, bots.active.count)
      fflush(stdout)
    }
    func visible() -> Bool { window.occlusionState.contains(.visible) && window.isVisible }
    observe("idle") { visible() && bots.active.isEmpty }
    for i in 0..<count { records[i]["status"] = "running" }
    refresh()
    ScopeView.frames = 0
    pump(until: Date().addingTimeInterval(1))
    print("running.frames", ScopeView.frames, "wireFrames",TaskWireController.frames)
    if args.contains("--wires") && TaskWireController.frames == 0 { failures += 1 }
    if ScopeView.frames == 0 { failures += 1 }
    if let isolated {
      isolated.simulate(.minimized)
      observe("miniaturized") { window.isMiniaturized }
      isolated.simulate(.idle)
      pump(until: Date().addingTimeInterval(1))
      isolated.simulate(.covered)
      observe("occluded") { !visible() && window.isVisible && !window.isMiniaturized }
      isolated.simulate(.idle)
    } else {
      window.miniaturize(nil)
      observe("miniaturized") { window.isMiniaturized }
      window.deminiaturize(nil)
      pump(until: Date().addingTimeInterval(1))
      let cover = NSWindow(
        contentRect: window.frame.insetBy(dx: -20, dy: -20), styleMask: .borderless,
        backing: .buffered, defer: false)
      cover.backgroundColor = .windowBackgroundColor
      cover.isOpaque = true
      cover.level = .floating
      cover.hasShadow = false
      cover.contentView = NSView(frame: cover.frame)
      cover.contentView?.wantsLayer = true
      cover.contentView?.layer?.backgroundColor = NSColor.gray.cgColor
      cover.orderFrontRegardless()
      observe("occluded") { !visible() && window.isVisible && !window.isMiniaturized }
      cover.orderOut(nil)
    }
    // SwiftUI exposes the system value as read-only. Override only this test hosting tree.
    let host = NSHostingView(
      rootView: SineHome(model: model).environment(\._accessibilityReduceMotion, true))
    host.sizingOptions = []
    window.contentView = host
    observe("reduceMotion") { visible() && bots.active.count == count }
  }
  // The display-link observation is an upper bound for a validated AppKit update, not
  // a measurement of photons at the panel. Keep it separate from CPU and request timings.
  var tick = 0
  var lastTick = 0.0
  var tickSpacing = 0.0
  var lastBeat = 0.0
  var maxGap = 0.0
  var over100 = 0
  var misses = 0
  var samples = [String: [Double]]()
  var n: Int { args.contains("--retention") ? 800 : args.contains("--smoke") ? 4 : 100 }
  var baseline: Bool { args.contains("--baseline") }
  @objc func display(_ link: CADisplayLink) {
    tick += 1
    let stamp = link.timestamp * 1000
    tickSpacing = stamp - lastTick
    lastTick = stamp
  }
  @objc func heartbeat() {
    let stamp = now()
    let gap = stamp - lastBeat
    if lastBeat > 0 {
      maxGap = max(maxGap, gap)
      if gap > 100 { over100 += 1 }
    }
    lastBeat = stamp
  }
  func add(_ name: String, _ ms: Double) { samples[name, default: []].append(ms) }
  func report(_ scenario: String) {
    heartbeat()
    var result: DeskObject = [
      "scenario": scenario, "mode": foreground ? "foreground" : "background",
      "visibleFrames": foreground, "offscreenTiming": !foreground,
      "width": window.contentLayoutRect.width, "textScale": model.scale,
      "activationPolicy": NSApp.activationPolicy().rawValue,
      "jobs": jobs, "bots": count,
      "inboxJobs": recent ? min(32, jobs) : jobs, "trackPageReads": trackPageReads, "routes": bots.routes.count,
      "misses": misses, "mainGapMs": maxGap, "mainOver100": over100, "samples": samples,
    ]
    var summary = [String: DeskObject]()
    for (key, times) in samples {
      let sorted = times.sorted()
      func p(_ percent: Int) -> Double { sorted[(percent * sorted.count + 99) / 100 - 1] }
      summary[key] = ["n": sorted.count, "p50": p(50), "p95": p(95), "p99": p(99), "max": p(100)]
    }
    var exceeded = [String]()
    func check(_ key: String, _ limit: Double) {
      if let times = samples[key] {
        summary[key]?["overLimit"] = times.filter { $0 > limit }.count
        if let p95 = summary[key]?["p95"] as? Double, p95 > limit { exceeded.append(key) }
      }
    }
    if ["task", "bot", "slow", "stream"].contains(scenario) {
      check(frameMetric("highlightDisplay", "highlightOffscreen"), 50)
      check(frameMetric("historyDisplay", "historyOffscreen"), 100)
    }
    if ["settings", "settingsPage", "rapid"].contains(scenario) {
      check(frameMetric("gearMenuDisplay", "gearMenuOffscreen"), 50)
      check(frameMetric("settingsDisplay", "settingsOffscreen"), 100)
      check("generalControl", 100)
      check("coveredGrid", 100)
      check("coveredWorkspace", 100)
      check("coveredGeneral", 100)
      check("coveredGeneralControl", 100)
      check("returnCard", 100)
    }
    if scenario.hasPrefix("cycles-") {
      check("projectOpen",100)
      check("projectReturn",100)
    }
    if scenario.hasPrefix("gear-") {
      check("gearMenuOffscreen",50)
      for key in samples.keys where key.hasPrefix("open-") { check(key,100) }
    }
    if scenario == "collapsed" {
      check(frameMetric("collapsedSwitch", "collapsedSwitchOffscreen"), 50)
    }
    if scenario == "dense" {
      check(frameMetric("denseHistory", "denseHistoryOffscreen"), 100)
    }
    if ["scroll", "zoom", "drag", "height", "order"].contains(scenario) {
      check(frameMetric("displayInterval", "offscreenFlush"), 16.7)
      if scenario == "scroll" { check("offscreenScrollApplied", 16.7) }
      if over100 > 0 { exceeded.append("mainOver100") }
    }
    if !backgroundIsolated() {
      misses += 1
      exceeded.append("backgroundIsolation")
    }
    if args.contains("--narrow") && (window.contentLayoutRect.width != 820 || window.contentView?.bounds.width != 820) {
      exceeded.append("narrowGeometry")
    }
    result["misses"] = misses
    result["summary"] = summary
    result["exceeded"] = exceeded
    if !exceeded.isEmpty && args.contains("--strict") { failures += 1 }
    let bytes = try! JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    print(String(decoding: bytes, as: UTF8.self))
    fflush(stdout)
    if misses != 0 { failures += 1 }
    samples = [:]
    misses = 0
    maxGap = 0
    over100 = 0
    lastBeat = now()
  }
  @discardableResult
  func wait(_ seconds: Double = 1, for valid: () -> Bool) -> Bool {
    let deadline = now() + seconds * 1000
    while !valid() {
      if now() >= deadline { return false }
      pump(until: Date().addingTimeInterval(0.001))
    }
    return true
  }
  func nextDisplay() -> Bool {
    guard foreground else { return false }
    let start = tick
    return wait(2.5) { tick != start && self.window.occlusionState.contains(.visible) }
  }
  func settleFrame() -> Bool {
    if foreground { return nextDisplay() }
    let start = now()
    pump(until: Date().addingTimeInterval(0.001))
    window.contentView?.layoutSubtreeIfNeeded()
    CATransaction.flush()
    add("offscreenSettle", now() - start)
    guard backgroundIsolated() else {
      misses += 1
      return false
    }
    return true
  }
  func layout() {
    let start = now()
    window.contentView?.layoutSubtreeIfNeeded()
    if foreground { window.displayIfNeeded() }
    CATransaction.flush()
    add(foreground ? "layoutFlush" : "offscreenLayoutFlush", now() - start)
  }
  func task(_ index: Int) -> Element? {
    // AppKit can expose an NSButtonCell as the AX child while the identifier
    // lives on its owning NSButton. Locate that native view first.
    func button(in view: NSView) -> Element? {
      if let native = view as? NSButton, native.accessibilityIdentifier() == "task-J\(index)" {
        return Element(node: native, window: window)
      }
      for child in view.subviews {
        if let match = button(in: child) { return match }
      }
      return nil
    }
    if !baseline, let host = window.contentView, let result = button(in: host) { return result }
    return root.find {
      baseline ? $0.label.hasSuffix(", Prompt-\(index)") : $0.id == "task-J\(index)"
    }
  }
  func track(_ index: Int) -> Element? {
    root.find { baseline ? $0.value == "Track-\(index)" : $0.id == "bot-B\(index)" }
  }
  private func startInactive() {
    if foreground { NSApp.deactivate() }
    let inactive: () -> Bool = {
      self.foreground ? !self.window.isKeyWindow : (!self.window.isKeyWindow && !NSApp.isActive)
    }
    if !wait(for: inactive) { misses += 1 }
    add("startsInactive", inactive() ? 1 : 0)
  }
  func selection(_ scenario: String, bot: Bool = false) {
    if bot && args.contains("--inactive-title") { startInactive() }
    let slow = scenario == "slow"
    let stream = scenario == "stream"
    if stream {
      records[1]["status"] = "running"
      records[1]["reply"] = ""
      refresh()
    }
    var inputCount = 0
    func selectOne(_ step: Int) -> Bool {
      if slow && !slowPending {
        bots.send(model, "workbench.info", ["botId": "B0"])
        if !slowPending {
          misses += 1
          return false
        }
      }
      let index = bot ? (bots.selectedBot == "B0" ? 1 : 0) : (bots.target == "J0" ? count : 0)
      guard let button = bot ? track(index) : task(index) else {
        misses += 1
        return false
      }
      let target = bot ? "B\(index)" : "J\(index)"
      let layouts = TaskWireController.resolutions
      let highlights = TaskWireController.selectionRepaints
      func correct() -> Bool {
        bot ? bots.selectedBot == target : bots.target == target && bots.selectedBot == "B0"
      }
      finished = 0
      let start = now()
      button.click()
      if stream && step % 12 == 0 && inputCount < 8 {
        inputCount += 1
        records[1]["partial"] = "Progress-\(inputCount)"
        refresh()
      }
      if !correct() { _ = wait(slow ? 0.04 : 0.7, for: correct) }
      if !correct() {
        misses += 1
        return true
      }
      add("eventSelection", now() - start)
      layout()
      guard settleFrame(), correct() else {
        misses += 1
        return true
      }
      let shown = now() - start
      if args.contains("--links1000") {
        add("wireLayouts",Double(TaskWireController.resolutions - layouts))
        add("wireRepaints",Double(TaskWireController.selectionRepaints - highlights))
      }
      let marker =
        baseline
        ? root.pane { $0.label == (bot ? "Track-\(index)" : "S-\(index)") } != nil
        : (bot ? track(index) : task(index))?.selected == true
      if marker {
        add(
          frameMetric(
            baseline ? "headerDisplay" : "highlightDisplay",
            baseline ? "headerOffscreen" : "highlightOffscreen"), shown)
      } else {
        misses += 1
      }
      if !bot && !slow {
        let summary = root.pane { $0.value == "Summary-\(index)" }
        if summary != nil {
          add(frameMetric("summaryDisplay", "summaryOffscreen"), shown)
        } else {
          misses += 1
        }
        if root.pane({ $0.value.hasPrefix("History-") && $0.value != "History-\(index)" }) != nil {
          misses += 1
        }
        var history = shown
        if root.pane({ $0.value == "History-\(index)" }) == nil {
          _ = wait { outstanding == 0 }
          guard settleFrame() else {
            misses += 1
            return true
          }
          history = now() - start
        }
        if root.pane({ $0.value == "History-\(index)" }) != nil {
          add(frameMetric("historyDisplay", "historyOffscreen"), history)
        } else {
          misses += 1
        }
        if wait(for: { outstanding == 0 }), finished > start {
          add("requestsEnd", finished - start)
        } else if outstanding != 0 {
          misses += 1
        }
      }
      if !correct() { misses += 1 }
      return true
    }
    let retention = args.contains("--retention")
    for step in 0..<(scenario == "firstTask" ? 1 : n) {
      // A normal NSApplication event drains temporary AppKit objects on
      // return. This stress loop otherwise holds all 1,600 events at once.
      let proceed = retention ? autoreleasepool { selectOne(step) } : selectOne(step)
      if !proceed { break }
    }
    if slow { if !wait(3, for: { !slowPending }) { misses += 1 } }
    if stream {
      add("progressInputs", Double(inputCount))
      records[1]["status"] = "completed"
      records[1]["reply"] = "Summary-1"
      refresh()
    }
    report(scenario)
  }
  // Eight independent progress events through the real native receiver. The old bridge
  // delivered full inbox projections. The new bridge sends a per-attempt preview.
  // Service queries, durable writes and approval round trips require the service tests.
  func preview() {
    let original = records[1]
    records[1]["status"] = "running"
    records[1]["reply"] = ""
    records[1]["previousId"] = ""
    records[1]["attempt"] = 1
    refresh()
    guard settleFrame(), let button = task(1) else {
      misses += 1
      report("preview")
      return
    }
    button.click()
    guard wait(for: { bots.target == "J1" }), settleFrame() else {
      misses += 1
      report("preview")
      return
    }
    var updates = 0
    var inboxes = 0
    for i in 1...8 {
      let text = "Progress-\(i)"
      let start = now()
      if baseline {
        records[1]["partial"] = text
        refresh()
        inboxes += 1
      } else {
        bots.receive(
          "botPreview", SineItem(["jobId": "J1", "attempt": 1, "partial": text]), model: model)
      }
      var seen = false
      repeat {
        guard settleFrame() else { break }
        seen = root.pane({ $0.value == text }) != nil
      } while !seen && now() - start < 500
      if seen {
        updates += 1
        add(frameMetric("previewDisplay", "previewOffscreen"), now() - start)
      } else {
        misses += 1
      }
      let rest = 0.125 - (now() - start) / 1000
      if rest > 0 { pump(until: Date().addingTimeInterval(rest)) }
    }
    records[1] = original
    let start = now()
    refresh()
    if settleFrame(), root.pane({ $0.value == "Summary-1" }) != nil,
      root.pane({ $0.value.hasPrefix("Progress-") }) == nil
    {
      add(frameMetric("terminalDisplay", "terminalOffscreen"), now() - start)
    } else {
      misses += 1
    }
    add("previewPageUpdates", Double(updates))
    add("injectedInboxSnapshots", Double(inboxes))
    report("preview")
  }
  func menuOption() -> Element? {
    if foreground {
      // A native popover can own a separate AppKit window.
      for popup in NSApp.windows where popup.isVisible && popup !== window {
        if let view = popup.contentView,
          let option = Element(node: view, window: popup).find({ $0.id == "settings" && $0.enabled })
        {
          return option
        }
      }
    } else if NSApp.windows.contains(where: { $0.isVisible && $0 !== window }) {
      // Background QA expects an inline gear menu inside the host view with no popup window.
      misses += 1
      return nil
    }
    return root.find({ $0.id == "settings" && $0.enabled })
  }
  func panel() {
    for _ in 0..<n {
      let ok = autoreleasepool { settingsTrial() }
      if !ok {
        misses += 1
        break
      }
    }
    report("settings")
  }
  // Repeat the short intervals that dropped clicks during the old popover animation.
  func rapidMenu() {
    for _ in 0..<(args.contains("--rapid100") ? 100 : args.contains("--smoke") ? 1 : 5) {
      for delay in [95, 110, 130] {
        guard autoreleasepool(invoking: { settingsTrial(delay: delay) }) else {
          misses += 1
          bots.gear.dismiss()
          bots.settingsPage = nil
          _ = settleFrame()
          continue
        }
      }
    }
  }
  // Schedule independently of the AX lookup. Even a late menu must face the
  // second click. Preserve the original readiness deadline as a separate gate.
  private func scheduledClicks(_ delay:Int, gear:Element, point:NSPoint, isolated:OffscreenWindow) -> Bool {
    guard let row = WorkbenchClick.HitArea.firstOption, row.window === window else {
      add("unavailableAnchor",1)
      return false
    }
    let target = row.convert(NSPoint(x:row.bounds.midX,y:row.bounds.midY),to:nil)
    let before = bots.gear.choices, clips = TaskLane.cardClicks
    var fired: Double?, hit = false
    let start = now()
    add("scheduledMs",Double(delay))
    let click = DispatchWorkItem {
      fired = now()
      gear.event(.leftMouseDown,at:target)
      hit = isolated.firstRowHit
      gear.event(.leftMouseUp,at:target)
    }
    defer { click.cancel() }
    DispatchQueue.main.asyncAfter(deadline:.now() + .milliseconds(delay), execute:click)
    gear.event(.leftMouseDown,at:point)
    gear.event(.leftMouseUp,at:point)
    add("openDispatch",now()-start)
    var ready = false
    repeat {
      guard settleFrame(), fired == nil else { break }
      let lookup = now()
      let option = menuOption()
      add("optionAX",now()-lookup)
      if let option {
        ready = option.window === window && option.rect.contains(target) &&
          abs(point.y - option.center.y) < 3 * gear.rect.height
        break
      }
    } while now()-start < Double(delay)
    let elapsed = now()-start
    add("gearMenuOffscreen",elapsed)
    let onTime = ready && elapsed < Double(delay)
    add("readinessMiss",onTime ? 0 : 1)
    guard wait(2.5,for:{ fired != nil }), let sent = fired else {
      add("unsent",1)
      return false
    }
    add("clickDelay",sent-start)
    add("dispatchLag",max(0,sent-start-Double(delay)))
    add("hitFirstRow",hit ? 1 : 0)
    let count = bots.gear.choices - before
    add("choices",Double(count))
    add("passThrough",Double(TaskLane.cardClicks-clips))
    guard hit, count == 1, TaskLane.cardClicks == clips else { return false }
    let opened = finishSettings(sent)
    if !onTime && opened { add("lateSuccess",1) }
    return opened && onTime
  }

  func settingsTrial(delay: Int? = nil) -> Bool {
    guard let gear = root.find({ baseline ? $0.label == "设置" : $0.id == "gear" }) else {
      return false
    }
    // Reading the SwiftUI AX frame can instantiate offscreen rows. Let that
    // layout commit before injecting either click. Keep its cost visible and
    // preserve the original settings benchmark (which includes this work).
    let lookup = now()
    let point = gear.center
    if delay != nil {
      guard settleFrame() else { return false }
      add("locateGearAndLayout", now() - lookup)
    }
    if let delay, let isolated = window as? OffscreenWindow, !baseline {
      return scheduledClicks(delay,gear:gear,point:point,isolated:isolated)
    }
    var start = delay == nil ? lookup : now()
    gear.event(.leftMouseDown, at: point)
    gear.event(.leftMouseUp, at: point)
    if !baseline {
      var option: Element?
      repeat {
        guard settleFrame() else { break }
        option = menuOption()
      } while option == nil && now() - start < 1000
      guard let option else {
        return false
      }
      add(frameMetric("gearMenuDisplay", "gearMenuOffscreen"), now() - start)
      if let delay {
        let remaining = Double(delay) - (now() - start)
        let source = gear.window.convertPoint(toScreen: gear.center)
        let firstRow = option.window.convertPoint(toScreen: option.center)
        let menuPlaced =
          foreground
          ? option.window.isVisible
          : (option.window === window && backgroundIsolated())
        guard remaining > 0, menuPlaced,
          abs(source.y - firstRow.y) < 3 * gear.rect.height
        else { return false }
        pump(until: Date().addingTimeInterval(remaining / 1000))
        add("clickDelay", now() - start)
      }
      start = now()
      option.click()
    }
    return finishSettings(start)
  }

  // Compare the same page transition on revisions whose original popover
  // cannot be opened in the background. This is NOT a menu click test.
  func pageTransition() {
    for _ in 0..<n {
      let ok = autoreleasepool {
        let start = now()
        bots.settingsPage = "通用"
        return finishSettings(start)
      }
      if !ok { misses += 1; break }
    }
    report("settingsPage")
  }

  private func finishSettings(_ start: Double) -> Bool {
    var back: Element?
    repeat {
      guard settleFrame() else { break }
      let view: Element
      if baseline {
        guard let sheet = window.attachedSheet, let content = sheet.contentView else { continue }
        view = Element(node: content, window: sheet)
      } else {
        view = root
      }
      guard view.find({ $0.label.contains("模型连接") && $0.enabled }) != nil else { continue }
      back = view.find { (baseline ? $0.label == "关闭" : $0.id == "back") && $0.enabled }
    } while back == nil && now() - start < 2500
    guard let back, baseline || bots.settingsPage == "通用" else { return false }
    add(
      frameMetric(
        baseline ? "gearSheetDisplay" : "settingsDisplay",
        baseline ? "gearSheetOffscreen" : "settingsOffscreen"), now() - start)
    let checkControl = !baseline && args.contains("--controls")
    // Measure the first action on the page that just opened. When both flags
    // are set, the hit grid and two extra navigations are separate operations.
    func exerciseScale(_ metric:String, since began:Double) -> Bool {
      guard let slider = root.find({ $0.id == "general-scale" && $0.enabled && $0.rect.width > 0 }),
            !bots.gear.isOpen, WorkbenchMenuController.monitors == 0 else { return false }
      let scale = model.scale
      let up = NSSelectorFromString("accessibilityPerformIncrement")
      let down = NSSelectorFromString("accessibilityPerformDecrement")
      guard slider.node.responds(to:up), slider.node.responds(to:down) else { return false }
      _ = slider.node.perform(scale < 1.5 ? up : down)
      guard wait(for:{ model.scale != scale }) else { return false }
      add(metric,now() - began)
      guard settleFrame(), let reset = root.find({ $0.id == "general-scale" }) else { return false }
      _ = reset.node.perform(scale < 1.5 ? down : up)
      guard wait(for:{ model.scale == scale }), settleFrame() else { return false }
      return true
    }
    if checkControl && !exerciseScale("generalControl", since:start) { return false }
    if args.contains("--covered") {
      guard let host = window.contentView else { return false }
      // Hit-test a grid across the toolbar, lanes and composer, including gaps.
      let gridStart = now()
      var checked = 0
      for x in stride(from:20.0,to:Double(host.bounds.width),by:80) {
        for y in stride(from:20.0,to:Double(host.bounds.height),by:80) {
          let point = host.convert(NSPoint(x:x,y:y),to:host.superview)
          var hit = host.hitTest(point)
          while hit != nil && !(hit is WorkbenchSurface<WorkbenchSettings>.Container) { hit = hit?.superview }
          guard hit != nil else { add("leakedHitX",x); add("leakedHitY",y); return false }
          checked += 1
        }
      }
      add("coveredHits",Double(checked))
      add("coveredGrid",now() - gridStart)
      let frames = TaskWireController.frames
      let scopes = ScopeView.frames
      let resolutions = TaskWireController.resolutions
      let workspaceStart = now()
      bots.settingsPage = "工作目录"
      guard settleFrame() else { return false }
      add("coveredWorkspace",now() - workspaceStart)
      let generalStart = now()
      bots.settingsPage = "通用"
      guard settleFrame(), frames == TaskWireController.frames, scopes == ScopeView.frames,
            resolutions == TaskWireController.resolutions else { return false }
      add("coveredGeneral",now() - generalStart)
      add("hiddenResolutions",Double(TaskWireController.resolutions - resolutions))
      if checkControl {
        guard exerciseScale("coveredGeneralControl", since:generalStart) else { return false }
        add("controlAndCoverage",now() - start)
      }
    }
    let selected = bots.target
    let beforeReturn = TaskWireController.resolutions
    let returning = now()
    back.click()
    guard wait(2.5, for: {
      window.attachedSheet == nil && model.panel == nil && (baseline || bots.settingsPage == nil)
    }), settleFrame(), backgroundIsolated()
    else { return false }
    if args.contains("--covered") {
      let count = TaskWireController.resolutions - beforeReturn
      add("returnResolutions",Double(count))
      if count > 1 { return false }
    }
    if checkControl {
      let index = Int(selected.dropFirst()) ?? 0
      guard bots.target == selected, let first = task(index), first.enabled else { return false }
      let before = TaskLane.cardClicks
      first.click()
      guard bots.target == "J\(index)", TaskLane.cardClicks == before + 1 else { return false }
      add("returnCard", now() - returning)
    }
    return true
  }
  func collapsedTracks() -> Bool {
    // Visit two tasks first, so returning to a track can restore a real selection.
    for index in [0, 1] {
      guard let clip = task(index) else { return false }
      clip.click()
      guard wait(for: { bots.history.last?.id == "J\(index)" }), settleFrame() else { return false }
    }
    guard let hide = root.pane({ $0.id == "collapse-conversation" }) else { return false }
    hide.click()
    guard wait(for: { bots.layout.collapsed }), settleFrame() else { return false }
    for step in 0..<n {
      let index = step % 2
      guard let header = track(index) else { return false }
      let start = now()
      header.click()
      guard settleFrame(), bots.selectedBot == "B\(index)", bots.target == "J\(index)",
        bots.layout.collapsed, root.find({ $0.id == "expand-conversation" }) != nil
      else { return false }
      add(frameMetric("collapsedSwitch", "collapsedSwitchOffscreen"), now() - start)
    }
    guard let expand = root.find({ $0.id == "expand-conversation" }) else { return false }
    expand.click()
    guard settleFrame(), !bots.layout.collapsed,
      root.pane({ $0.value == "History-1" }) != nil,
      let hideAgain = root.pane({ $0.id == "collapse-conversation" })
    else { return false }
    hideAgain.click()
    guard settleFrame(), bots.layout.collapsed, let clip = task(0) else { return false }
    clip.click()
    return settleFrame() && !bots.layout.collapsed && bots.target == "J0"
      && root.pane({ $0.value == "History-0" }) != nil
  }
  // Inspect the real recycled buttons, not off-screen accessibility nodes.
  private func clips(_ lane: NSScrollView) -> [NSButton] {
    guard let doc = lane.documentView else { return [] }
    let buttons = doc.subviews.compactMap { $0 as? NSButton }
    return buttons
      .filter { $0.accessibilityIdentifier().hasPrefix("task-J") }
      .sorted { $0.frame.minX < $1.frame.minX }
  }

  private func visibleLanes(_ view: NSView) -> [NSScrollView] {
    if let lane = view as? NSScrollView, !clips(lane).isEmpty {
      return lane.visibleRect.height >= lane.bounds.height - 1 ? [lane] : []
    }
    return view.subviews.flatMap(visibleLanes)
  }

  private func checkLane(_ lane: NSScrollView, owner: Int) -> Bool {
    guard let doc = lane.documentView, let header = track(owner),
      abs(header.center.y - lane.convert(lane.bounds, to: nil).midY) < 1
    else { return false }
    let bot = "B\(owner)"
    let expected = Array(stride(from: owner, to: jobs, by: count))
    // Reach the end through the ordinary near-edge pagination trigger.
    while bots.lane(bot).count < expected.count {
      let before = doc.frame.width
      doc.scroll(NSPoint(x: before - lane.contentSize.width, y: 0))
      guard wait(for: { doc.frame.width > before }) else { return false }
    }
    guard bots.lane(bot).map(\.id) == expected.map({ "J\($0)" }) else { return false }
    for column in [0, (expected.count - 1) / 2, expected.count - 1] {
      let progress = CGFloat(column) / CGFloat(expected.count - 1)
      doc.scroll(NSPoint(x: progress * (doc.frame.width - lane.contentSize.width), y: 0))
      let index = expected[column]
      let target = "task-J\(index)"
      guard wait(for: { self.clips(lane).contains { $0.accessibilityIdentifier() == target } }),
        settleFrame()
      else { return false }
      let row = clips(lane)
      guard let slot = row.firstIndex(where: { $0.accessibilityIdentifier() == target }),
        row.count > 1, row[slot].frame.width > 0,
        row.count <= Int(ceil(lane.contentSize.width / row[slot].frame.width)) + 4
      else { return false }
      var lastX = -CGFloat.infinity
      for (position, button) in row.enumerated() {
        let ordinal = column + position - slot
        let frame = button.frame
        guard expected.indices.contains(ordinal),
          button.accessibilityIdentifier() == "task-J\(expected[ordinal])",
          frame.width > 0, frame.height > 0, frame.minX >= lastX,
          abs(frame.midY - row[slot].frame.midY) < 0.5
        else { return false }
        lastX = frame.maxX
      }
      let clip = Element(node: row[slot], window: window)
      guard lane.convert(lane.visibleRect, to: nil).contains(clip.center) else { return false }
      let start = now()
      clip.click()
      guard wait(for: { bots.target == "J\(index)" && bots.selectedBot == bot }),
        settleFrame(), clip.selected,
        wait(for: { self.root.pane { $0.value == "History-\(index)" } != nil }),
        root.pane({ $0.value == "Summary-\(index)" }) != nil
      else { return false }
      add(frameMetric("denseHistory", "denseHistoryOffscreen"), now() - start)
    }
    return true
  }

  private func denseTracks() -> Bool {
    guard let host = window.contentView, let first = visibleLanes(host).first,
      let stack = first.enclosingScrollView, let doc = stack.documentView
    else { return false }
    var seen = Set<Int>()
    for _ in 0..<count {
      let lanes = visibleLanes(host).sorted {
        $0.convert($0.bounds, to: nil).minY < $1.convert($1.bounds, to: nil).minY
      }
      var lastY = -CGFloat.infinity
      for lane in lanes {
        let rect = lane.convert(lane.bounds, to: nil)
        guard rect.minY >= lastY, let name = clips(lane).first?.accessibilityIdentifier(),
          let id = Int(name.dropFirst("task-J".count))
        else { return false }
        lastY = rect.maxY
        let owner = id % count
        if seen.insert(owner).inserted && !checkLane(lane, owner: owner) { return false }
      }
      if seen.count == count { return true }
      let visible = stack.documentVisibleRect
      let y = min(visible.minY + visible.height * 0.75, doc.frame.height - visible.height)
      guard y > visible.minY else { return false }
      doc.scroll(NSPoint(x: 0, y: y))
      guard settleFrame(), settleFrame() else { return false }
    }
    return false
  }
  func scroll(_ view: NSView) -> NSScrollView? {
    if let scroll = view as? NSScrollView, let doc = scroll.documentView,
      doc.frame.width > scroll.contentSize.width + 100, scroll.contentSize.height < 100
    {
      return scroll
    }
    for child in view.subviews { if let found = scroll(child) { return found } }
    return nil
  }
  // The native handles use a modal event tracking loop. Queue drag and release
  // before down so AppKit, not a direct call to the controller, routes all three.
  private func handle(_ id: String) -> Element? {
    func find(_ view: NSView) -> NSView? {
      if view.accessibilityIdentifier() == id { return view }
      for child in view.subviews { if let match = find(child) { return match } }
      return nil
    }
    guard let view = find(window.contentView!) else { return nil }
    return Element(node: view, window: window)
  }
  private func pull(_ source: Element, to pt: NSPoint) {
    for type in [NSEvent.EventType.leftMouseUp, .leftMouseDragged] {
      let ev = NSEvent.mouseEvent(with:type,location:pt,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,
        windowNumber:window.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:type == .leftMouseUp ? 0 : 1)!
      NSApp.postEvent(ev,atStart:true)
    }
    source.event(.leftMouseDown,at:source.center)
  }
  // Separate from timing samples. Drive cancellation, hit testing and the keyboard
  // menu through the same AppKit handles used by a normal window.
  func trackBoundaries() {
    defer { report("boundaries") }
    guard let grip = handle("track-grip-B0"), let lower = handle("track-grip-B1"),
          let resize = handle("track-resize-B0") else { misses += 1; return }
    let original = bots.tracks(solo: "").map(\.id)
    let orderStart = orderCommits
    func verify(_ condition: Bool, _ name: String) {
      if !condition { misses += 1; print("FAIL", name) }
      add(name, condition ? 1 : 0)
    }
    pull(grip, to: NSPoint(x: -10, y: lower.center.y))
    layout()
    verify(orderCommits == orderStart, "outsideWindow")
    let escape = NSEvent.keyEvent(with: .keyDown, location: lower.center, modifierFlags: [],
      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
      characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53)!
    NSApp.postEvent(escape, atStart: true)
    NSApp.postEvent(NSEvent.mouseEvent(with: .leftMouseDragged, location: lower.center,
      modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
      context: nil, eventNumber: 2, clickCount: 1, pressure: 1)!, atStart: true)
    grip.event(.leftMouseDown, at: grip.center)
    grip.event(.leftMouseUp, at: lower.center)
    layout()
    verify(orderCommits == orderStart && bots.tracks(solo: "").map(\.id) == original, "escape")
    pull(resize, to: NSPoint(x: resize.center.x, y: resize.center.y - 190))
    layout()
    verify(bots.layout.trackHeight(for: "B0") == 180 && bots.layout.trackHeight(for: "B1") == 60, "maxHeight")
    guard let reset = handle("track-resize-B0") else { misses += 1; return }
    let down = NSEvent.mouseEvent(with: .leftMouseDown, location: reset.center, modifierFlags: [],
      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
      eventNumber: 3, clickCount: 2, pressure: 1)!
    if let isolated = window as? OffscreenWindow {
      isolated.deliver(down, at: reset.center)
    } else {
      window.sendEvent(down)
    }
    reset.event(.leftMouseUp, at: reset.center)
    layout()
    verify(bots.layout.trackHeight(for: "B0") == 60 && orderCommits == orderStart, "reset")
    func move(_ id: String, _ index: Int) -> Bool {
      guard let button = handle("track-grip-" + id), let view = button.node as? NSView,
        let key = view.menu(for: down)?.item(at: index), key.isEnabled, let action = key.action
      else { return false }
      return NSApp.sendAction(action, to: key.target, from: key)
    }
    verify(move("B0", 1) && wait(for: { self.orderCommits == orderStart + 1 }), "moveDown")
    layout()
    verify(move("B0", 0) && wait(for: { self.orderCommits == orderStart + 2 })
      && bots.tracks(solo: "").map(\.id) == original, "moveUp")
  }

  // Exercise real cached sections, including repeated requests for an anchor.
  private func anchorVisible(_ name:String) -> Bool {
    func probe(_ view:NSView,_ name:String) -> NSView? {
      if view.identifier?.rawValue == "security-" + name { return view }
      for child in view.subviews { if let match = probe(child,name) { return match } }
      return nil
    }
    guard let host = window.contentView, let v = probe(host,name), !v.isHiddenOrHasHiddenAncestor else { return false }
    let frame = v.convert(v.bounds,to:nil)
    return frame.height > 0 && v.visibleRect.intersects(v.bounds) && host.bounds.contains(NSPoint(x:frame.midX,y:frame.midY))
  }

  private func checkAnchors() -> Bool {
    defer { bots.settingsPage = nil }
    for name in ["resident","agent","remote","resident"] {
      bots.settingsPage = "通用"
      guard settleFrame() else { return false }
      bots.settingsNavigation.section = name
      bots.settingsPage = "安全与审批"
      guard wait(for:{ anchorVisible(name) }) else { add("missing-" + name,1); return false }
      add("visible-" + name,1)
      bots.settingsPage = nil
      guard settleFrame() else { return false }
    }
    // The shortcut exercises a separate session without a mounted creation sheet.
    guard let isolated = window as? OffscreenWindow else { return false }
    let host = Workbench()
    host.window = isolated
    host.session.botSlice.settingsPage = "通用"
    host.createBot()
    guard host.session.botSlice.creating, host.session.botSlice.settingsPage == nil else { return false }
    add("shortcut",1)
    return backgroundIsolated()
  }

  private func collaboration() -> Bool {
    guard background, bots.routes.count == 1000, let content = window.contentView else { return false }
    var label:Binding<String>?
    TaskCollaboration.builtRows = 0
    TaskCollaboration.inspectEditor = { field,newCard,showAll in
      label = field
      newCard.wrappedValue = true
      showAll.wrappedValue = true
    }
    let host = NSHostingView(rootView:TaskCollaboration(model:model,bots:bots))
    host.frame = NSRect(x:0,y:0,width:680,height:620)
    content.addSubview(host)
    defer {
      TaskCollaboration.inspectEditor = nil
      host.removeFromSuperview()
    }
    func list(_ view:NSView) -> NSScrollView? {
      if let s = view as? NSScrollView, let doc = s.documentView, doc.bounds.height > 5000 { return s }
      for child in view.subviews { if let found = list(child) { return found } }
      return nil
    }
    guard settleFrame(), wait(2.5,for:{list(host) != nil}), let editor = label, let scroll = list(host) else { return false }
    let initial = TaskCollaboration.builtRows
    add("initialRows",Double(initial))
    for _ in 0..<100 {
      let start = now()
      editor.wrappedValue += "文"
      guard settleFrame() else { return false }
      add("inputLayout",now()-start)
    }
    add("inputRows",Double(TaskCollaboration.builtRows-initial))
    guard initial < 1000, editor.wrappedValue.count >= 100, let doc = scroll.documentView else { return false }
    for part in [0.5,1.0,0.0] {
      let start = now()
      scroll.contentView.scroll(to:NSPoint(x:0,y:(doc.bounds.height-scroll.contentSize.height)*part))
      scroll.reflectScrolledClipView(scroll.contentView)
      guard settleFrame(),settleFrame() else { return false }
      add("routeScroll",now()-start)
      add("offset",scroll.contentView.bounds.minY)
      if part > 0 && scroll.contentView.bounds.minY <= 0 { return false }
    }
    add("builtRows",Double(TaskCollaboration.builtRows))
    return TaskCollaboration.builtRows > initial && backgroundIsolated()
  }

  func checkWires() {
    defer { report("wires") }
    func verify(_ condition: Bool, _ name: String) {
      if !condition { misses += 1; print("FAIL", name) }
      add(name, condition ? 1 : 0)
    }
    let savedPost = model.post
    let savedTracks = tracks
    defer {
      model.post = savedPost
      tracks = savedTracks
      bots.collaborationOpen = false
      bots.projectsOpen = false
      refresh()
    }

    // Add a retired gemini track to verify retired source blocking.
    let retiredTrack: DeskObject = [
      "id": "B_RET", "name": "Retired", "status": "active", "model": "legacy",
      "provider": "gemini", "generation": 1, "ui_synth_json": ["waveform": "sine", "color": "#58D6AB"],
    ]
    tracks.append(retiredTrack)

    let triggerRoute = SineItem([
      "id": "edge-trig-1", "sourceId": "J0", "targetId": "J1",
      "sourceBot": "B0", "targetBot": "B1", "sourceShort": "S-0", "targetShort": "S-1",
      "mode": "auto", "autoSubmit": true, "status": "active", "revision": 3, "pending": 1,
    ])
    let retiredTrigger = SineItem([
      "id": "edge-trig-ret", "sourceId": "J_RET", "targetId": "J1",
      "sourceBot": "B_RET", "targetBot": "B1", "sourceShort": "S-R", "targetShort": "S-1",
      "mode": "manual", "autoSubmit": false, "status": "active", "revision": 1, "pending": 0,
    ])
    let projectRoute = SineItem([
      "id": "edge-proj-1", "sourceId": "J0", "targetId": "J1",
      "sourceBot": "B0", "targetBot": "B1", "sourceShort": "S-0", "targetShort": "S-1",
      "mode": "auto", "projectId": "PROJ-1", "status": "active", "revision": 2,
    ])
    let refRouteA = SineItem([
      "id": "edge-ref-a", "sourceId": "J0", "targetId": "J1", "sourceJobId": "J0", "targetJobId": "J_REF_A",
      "sourceBot": "B0", "targetBot": "B1", "sourceShort": "S-0", "targetShort": "S-RA",
      "mode": "reference", "status": "completed", "revision": 1,
    ])
    let refRouteB = SineItem([
      "id": "edge-ref-b", "sourceId": "J0", "targetId": "J1", "sourceJobId": "J0", "targetJobId": "J_REF_B",
      "sourceBot": "B0", "targetBot": "B1", "sourceShort": "S-0", "targetShort": "S-1",
      "mode": "reference", "status": "completed", "revision": 1,
    ])
    let removedRoute = SineItem([
      "id": "edge-rem-1", "sourceId": "J0", "targetId": "J1",
      "sourceBot": "B0", "targetBot": "B1", "sourceShort": "S-0", "targetShort": "S-1",
      "mode": "auto", "status": "removed", "revision": 4,
    ])
    let revokedRoute = SineItem([
      "id": "edge-rev-1", "sourceId": "J0", "targetId": "J1",
      "sourceBot": "B0", "targetBot": "B1", "sourceShort": "S-0", "targetShort": "S-1",
      "mode": "auto", "status": "revoked", "revision": 5,
    ])

    // 1. Typed classification
    verify(BotSlice.routeKind(triggerRoute) == .trigger, "kindTrigger")
    verify(BotSlice.routeKind(refRouteA) == .reference, "kindReference")
    verify(BotSlice.routeKind(projectRoute) == .project, "kindProject")
    verify(BotSlice.routeKind(removedRoute) == .revoked, "kindRemoved")
    verify(BotSlice.routeKind(revokedRoute) == .revoked, "kindRevoked")

    // Inject routes into live projection.
    bots.receive("botInbox", SineItem([
      "jobs": records, "bots": tracks,
      "routes": [triggerRoute.raw, retiredTrigger.raw, projectRoute.raw, refRouteA.raw, refRouteB.raw, removedRoute.raw],
    ]), model: model)

    // 2. Retired source blocking
    verify(bots.isBotRetired("B_RET"), "retiredDetected")
    verify(!bots.isBotRetired("B0"), "activeNotRetired")
    verify(!bots.canEditTriggerRoute(retiredTrigger), "retiredTriggerEditBlocked")
    verify(bots.canEditTriggerRoute(triggerRoute), "activeTriggerEditAllowed")

    let controller = TaskWireController()
    controller.configure(
      model: model, bots: bots, routes: bots.routes, selectedJobId: "J0",
      botOrderIds: tracks.compactMap { $0["id"] as? String },
      windowActive: true, reduceMotion: false, tint: .controlAccentColor, isFiltering: false
    )
    verify(!controller.isActiveSourceBot("B_RET"), "dragBlocksRetiredSource")
    verify(controller.isActiveSourceBot("B0"), "dragAllowsActiveSource")

    // 3. Trigger inspection preserves exact edge ID & revision
    bots.inspectRoute(model, route: triggerRoute, action: .inspect)
    verify(
      bots.collaborationOpen && !bots.projectsOpen
        && bots.inspectedRoute?.kind == .trigger
        && bots.inspectedRoute?.edgeId == "edge-trig-1"
        && bots.inspectedRoute?.revision == 3
        && bots.formEdgeId == "edge-trig-1"
        && bots.formEdgeRevision == 3
        && bots.formSource == "J0"
        && bots.formTarget == "J1",
      "triggerInspectExact"
    )

    // 4. Project edge routes read-only to ProjectPanel; never opens trigger editor
    for action: BotSlice.WireInspectAction in [.inspect, .edit, .remove] {
      let fromSheet = bots.collaborationOpen
      bots.inspectRoute(model, route: projectRoute, action: action)
      if fromSheet {
        verify(!bots.projectsOpen && !bots.collaborationOpen,"waitForProjectSheet")
        bots.panelDismissed(model,wires:true)
      }
      verify(
        bots.projectsOpen && bots.projectRoot == "PROJ-1" && !bots.collaborationOpen,
        "projectRouteReadOnly_\(action.rawValue)"
      )
    }

    // 5. Reference openClip + rapid click A->B drops late response for A
    var heldRefRequestId = ""
    model.post = { payload in
      let req = SineItem(payload)
      if req["method"] == "jobs.get" && req["jobId"] == "J_REF_A" {
        heldRefRequestId = req["requestId"]
        return true
      }
      return savedPost?(payload) ?? false
    }
    bots.projectsOpen = false
    bots.choose("B0")
    bots.target = "J0"
    bots.inspectRoute(model, route: refRouteA, action: .inspect)
    verify(!bots.collaborationOpen && bots.target == "J_REF_A" && !heldRefRequestId.isEmpty, "refAOpenedRawId")
    // Rapidly click reference B before A resolves.
    bots.inspectRoute(model, route: refRouteB, action: .inspect)
    let targetAfterB = bots.target
    verify(targetAfterB == "J_REF_B" && bots.executionId(for: targetAfterB) == "J_REF_B", "exactRoundHistory")
    // Deliver stale late response for A.
    bots.receive("botResult", SineItem([
      "requestId": heldRefRequestId,
      "detail": ["job": ["id": "J_REF_A", "botId": "B1", "status": "completed", "shortId": "S-RA"]],
    ]), model: model)
    verify(
      bots.target == targetAfterB && bots.inspectedRoute?.edgeId == "edge-ref-b",
      "refStaleResponseDropped"
    )

    // 6. Revoked edge inspection stays revoked
    bots.inspectRoute(model, route: removedRoute, action: .edit)
    verify(bots.inspectedRoute?.kind == .revoked && bots.formRouteAction == .inspect, "revokedReadOnly")

    // 7. Context menus respect typed permissions
    let revoked = controller.makeContextMenu(for:removedRoute)
    let identifiers = revoked.items.compactMap { $0.identifier?.rawValue }
    verify(identifiers.contains("wire.sourceHistory") && identifiers.contains("wire.targetHistory") &&
      Set(identifiers).count == identifiers.count, "revokedHistoryIDs")
    let savedEpoch = controller.interactionEpoch
    let lateMenu = controller.makeContextMenu(for:triggerRoute)
    let original = bots.inspectedRoute?.edgeId
    for covered in [true,false] {
      controller.configure(model:model,bots:bots,routes:bots.routes,selectedJobId:"J0",
        botOrderIds:tracks.compactMap { $0["id"] as? String },windowActive:!covered,
        reduceMotion:false,tint:.controlAccentColor,isFiltering:false,covered:covered)
      verify(!controller.accepts(triggerRoute,epoch:savedEpoch), "staleWireGeneration")
      if let i = lateMenu.items.firstIndex(where: { $0.identifier?.rawValue == "wire.details" }) {
        lateMenu.performActionForItem(at:i)
      } else { misses += 1 }
      verify(bots.inspectedRoute?.edgeId == original, "staleWireNoNavigation")
    }
    verify(controller.accepts(triggerRoute,epoch:controller.interactionEpoch),"newWireGeneration")
    let projMenu = controller.makeContextMenu(for: projectRoute)
    let projTitles = projMenu.items.map(\.title)
    verify(
      projTitles.contains("打开项目与步骤")
        && !projTitles.contains(where: { $0.contains("编辑") || $0.contains("断开") || $0.contains("移除") || $0.contains("提交") }),
      "projectMenuReadOnly"
    )
    let refMenu = controller.makeContextMenu(for: refRouteB)
    let refTitles = refMenu.items.map(\.title)
    verify(
      refTitles.contains("查看目标历史") && refTitles.contains("解除引用…")
        && !refTitles.contains(where: { $0.contains("编辑") }),
      "referenceMenuTyped"
    )
    let retMenu = controller.makeContextMenu(for: retiredTrigger)
    let retEdit = retMenu.items.first(where: { $0.title == "编辑连线…" })
    let retDisconnect = retMenu.items.first(where: { $0.title == "断开连线…" })
    verify(retEdit?.isEnabled == false && retDisconnect?.isEnabled == true, "retiredMenuEditDisabledDisconnectEnabled")
    let hits = [(route:triggerRoute,tooltip:"trigger"),(route:refRouteB,tooltip:"reference")]
    let options = controller.makeCandidatesMenu(for:hits)
    let contextual = controller.makeCandidatesMenu(for:hits,context:true)
    verify(options.items.count == 2 + hits.count && options.items.suffix(hits.count).allSatisfy {
      $0 is WorkbenchMenuItem && $0.target === $0 && $0.action != nil && $0.submenu == nil
    }, "directWireCandidate")
    // AppKit installs its own action and points the parent at its submenu.
    // Reject any application handler on the parent, even if a submenu exists.
    verify(contextual.items.count == 2 + hits.count && contextual.items.suffix(hits.count).allSatisfy { item in
      guard !(item is WorkbenchMenuItem), let child = item.submenu, child.supermenu === contextual,
            child.items.contains(where: { $0 is WorkbenchMenuItem }) else { return false }
      return item.target === child || (item.target == nil && item.action == nil)
    }, "contextualWireCandidate")
    let trigMenu = controller.makeContextMenu(for: triggerRoute)
    let trigEdit = trigMenu.items.first(where: { $0.title == "编辑连线…" })
    let trigTitles = trigMenu.items.map(\.title).joined(separator: " ")
    verify(
      trigEdit?.isEnabled == true && trigTitles.contains("自动提交") && (trigTitles.contains("自动接收") || trigTitles.contains("ARM")),
      "triggerMenuSeparated"
    )

    // 8. Cross-track backward routing avoids bottom 8pt resize strips across heights
    for (hA, hB) in [(CGFloat(60), CGFloat(60)), (100, 60), (140, 60), (140, 90), (180, 120)] {
      let topLane = NSRect(x: 0, y: 0, width: 800, height: hA)
      let botLane = NSRect(x: 0, y: hA + 8, width: 800, height: hB)
      let strips = [
        NSRect(x: 0, y: topLane.maxY - 8, width: 800, height: 8),
        NSRect(x: 0, y: botLane.maxY - 8, width: 800, height: 8),
      ]
      let down = TaskWireController.safeBackwardMidY(srcLane: topLane, dstLane: botLane, resizeStrips: strips)
      let up = TaskWireController.safeBackwardMidY(srcLane: botLane, dstLane: topLane, resizeStrips: strips)
      let downClear = down.avoidedAll && strips.allSatisfy { down.y < $0.minY || down.y > $0.maxY }
      let upClear = up.avoidedAll && strips.allSatisfy { up.y < $0.minY || up.y > $0.maxY }
      verify(downClear && upClear, "avoidStrip_\(Int(hA))x\(Int(hB))")
    }

    // 9. Reference/idle routes do not animate
    TaskWireController.frames = 0
    pump(until: Date().addingTimeInterval(0.2))
    verify(TaskWireController.frames == 0, "idleWireNoFrames")
  }

  func gesture(_ name: String) {
    if name == "order" && args.contains("--inactive-order") { startInactive() }
    for step in 0..<n {
      let even = step.isMultiple(of: 2)
      var action: () -> Void
      var changed: () -> Bool
      if name == "height" {
        guard let grip = handle("track-resize-B0") else { misses += 1; break }
        let to = NSPoint(x:grip.center.x,y:grip.center.y + (even ? -32 : 32))
        action = { self.pull(grip,to:to) }
        changed = { self.bots.layout.trackHeight(for:"B0") == (even ? 92 : 60) && self.bots.layout.trackHeight(for:"B1") == 60 }
      } else if name == "order" {
        let from = tracks[0]["id"] as! String, next = tracks[1]["id"] as! String
        guard let grip = handle("track-grip-" + from), let below = handle("track-grip-" + next)
          else { misses += 1; break }
        let to = NSPoint(x:grip.center.x,y:below.center.y - 14)
        let before = orderCommits
        action = { self.pull(grip,to:to) }
        changed = { self.orderCommits == before+1 && self.bots.tracks(solo:"").first?.id == next }
      } else if name == "scroll" {
        guard let view = scroll(window.contentView!),
          let cg = CGEvent(
            scrollWheelEvent2Source: nil,
            units: .pixel, wheelCount: 2, wheel1: 0, wheel2: even ? -48 : 48, wheel3: 0),
          let event = NSEvent(cgEvent: cg)
        else {
          misses += 1
          break
        }
        let x = view.contentView.bounds.minX
        action = { view.scrollWheel(with: event) }
        changed = {
          let dx = view.contentView.bounds.minX - x
          return even ? dx > 1 : dx < -1
        }
      } else if name == "zoom" {
        guard let zoom = root.find({ $0.id == (even ? "zoom-in" : "zoom-out") }),
          let width = task(0)?.rect.width
        else {
          misses += 1
          break
        }
        action = { zoom.click() }
        changed = { self.task(0).map { abs($0.rect.width - width) > 5 } ?? false }
      } else {
        guard let splitter = root.pane({ $0.id == "splitter" }) else {
          misses += 1
          break
        }
        let from = splitter.center
        let to = NSPoint(x: from.x + (even ? -20 : 20), y: from.y)
        action = {
          splitter.event(.leftMouseDown, at: from)
          splitter.event(.leftMouseDragged, at: to)
          splitter.event(.leftMouseUp, at: to)
        }
        changed = {
          self.root.pane({ $0.id == "splitter" }).map { abs($0.center.x - from.x) > 5 } ?? false
        }
      }
      let start = now()
      action()
      layout()
      add(foreground ? "eventFlush" : "offscreenFlush", now() - start)
      guard settleFrame() else {
        misses += 1
        break
      }
      if foreground { add("displayInterval", tickSpacing) }
      if name == "scroll" && !foreground {
        // AppKit may coalesce opposite wheel events within a display interval.
        // Keep the original flush cost, measure delivered movement as well,
        // and pace the next reversal without a display link or visible window.
        let applied = wait(0.1, for: changed)
        let elapsed = now() - start
        add("offscreenScrollApplied", elapsed)
        if !applied { misses += 1 }
        let remaining = 1.0 / 60.0 - elapsed / 1000
        if remaining > 0 { pump(until: Date().addingTimeInterval(remaining)) }
      } else if !changed() { misses += 1 }
    }
    report(name)
  }
  // A lazy accessibility element may report the new selection even if the visible
  // row was not invalidated. Probe the actual Sine hosting view separately, so
  // bitmap readback never enters the interaction timings. No desktop pixels.
  func paint() {
    guard foreground else {
      misses += 1
      report("paint")
      return
    }
    guard let host = window.contentView, let first = task(0), let second = task(count)
    else {
      misses += 1
      report("paint")
      return
    }
    let boxes = [first, second].map { host.convert($0.rect, from: nil) }
    func colors() -> [SIMD3<Double>] {
      guard let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return [] }
      host.cacheDisplay(in: host.bounds, to: bitmap)
      return boxes.compactMap { box in
        // Below the badge and well to the right of the short synthetic prompt.
        let x = box.maxX - 18
        let y = host.isFlipped ? box.maxY - 11 : host.bounds.maxY - box.minY - 11
        guard x > 0, x < host.bounds.width, y > 0, y < host.bounds.height,
          let color = bitmap.colorAt(
            x: Int(x * CGFloat(bitmap.pixelsWide) / host.bounds.width),
            y: Int(y * CGFloat(bitmap.pixelsHigh) / host.bounds.height))?.usingColorSpace(.sRGB)
        else { return nil }
        return SIMD3(
          Double(color.redComponent), Double(color.greenComponent), Double(color.blueComponent))
      }
    }
    var difference = [SIMD3<Double>]()
    for (index, button) in [(0, first), (count, second)] {
      button.click()
      pump(until: Date().addingTimeInterval(0.3))
      let pixels = colors()
      guard bots.target == "J\(index)", pixels.count == 2 else {
        misses += 1
        break
      }
      let delta = pixels[0] - pixels[1]
      difference.append(delta)
      if simd_length(delta) < 0.025 { misses += 1 }
    }
    if difference.count == 2, simd_dot(difference[0], difference[1]) >= 0 { misses += 1 }
    add("paintObservations", Double(difference.count))
    report("paint")
  }
  // Diagnostic only. Both targets belong to this isolated synthetic-data QA process.
  func compareFocus() {
    guard foreground else {
      failures += 1
      return
    }
    let aux = NSWindow(
      contentRect: NSRect(
        x: window.frame.minX + 35, y: window.frame.minY + 20, width: 120, height: 70),
      styleMask: [.titled], backing: .buffered, defer: false)
    aux.title = "QA"
    aux.isRestorable = false
    aux.isReleasedWhenClosed = false
    defer { aux.orderOut(nil) }
    for phase in ["main", "aux", "restored"] {
      let owner = phase == "aux" ? aux : window
      owner.makeKeyAndOrderFront(nil)
      pump(until: Date().addingTimeInterval(0.15))
      var mainBefore = 0
      var auxBefore = 0
      var mainAfter = 0
      var appActive = 0
      var visible = 0
      var moved = 0
      var resized = 0
      var hits = 0
      var xSamples = [CGFloat]()
      var widthSamples = [CGFloat]()
      var hitType = ""
      for step in 0..<n {
        if !owner.isKeyWindow {
          owner.makeKeyAndOrderFront(nil)
          pump(until: Date().addingTimeInterval(0.02))
        }
        guard let host = window.contentView, let split = root.pane({ $0.id == "splitter" }) else {
          print(phase, "missing splitter")
          failures += 1
          return
        }
        let from = split.center
        let hostPoint = host.superview?.convert(from, from: nil) ?? from
        if let hit = host.hitTest(hostPoint) {
          hits += 1
          if hitType.isEmpty { hitType = String(describing: type(of: hit)) }
        }
        let initial = bots.layout.width(host.bounds.width)
        let dx: CGFloat = step.isMultiple(of: 2) ? -20 : 20
        let to = NSPoint(x: from.x + dx, y: from.y)
        if window.isKeyWindow { mainBefore += 1 }
        if aux.isKeyWindow { auxBefore += 1 }
        if NSApp.isActive { appActive += 1 }
        if window.occlusionState.contains(.visible) { visible += 1 }
        split.event(.leftMouseDown, at: from)
        split.event(.leftMouseDragged, at: to)
        split.event(.leftMouseUp, at: to)
        layout()
        guard nextDisplay(), let after = root.pane({ $0.id == "splitter" }) else {
          print(phase, "missing display")
          failures += 1
          return
        }
        if window.isKeyWindow { mainAfter += 1 }
        let current = bots.layout.width(host.bounds.width)
        if abs(after.center.x - from.x - dx) < 1.0 { moved += 1 }
        if abs(current - initial + dx) < 1.0 { resized += 1 }
        if step == 0 {
          xSamples.append(from.x)
          widthSamples.append(initial)
        }
        if step < 2 {
          xSamples.append(after.center.x)
          widthSamples.append(current)
        }
      }
      print(
        phase, "n", n, "mainBefore", mainBefore, "auxBefore", auxBefore, "mainAfter", mainAfter,
        "active", appActive, "visible", visible)
      print(
        phase, "hit", hitType, hits, "moved", moved, "resized", resized, "x", xSamples, "width",
        widthSamples)
      if mainBefore + auxBefore != n || (phase == "aux" ? auxBefore : mainBefore) != n || moved != n
        || resized != n
      {
        failures += 1
      }
    }
  }
  private var projectReads = 0
  private var projectFixture:Bool {
    args.contains("--project-cycles") || args.contains("--draft-cycles") || args.contains("--project-widths")
  }
  private func fixtureDetail(_ id:String) -> DeskObject {
    var rows = [DeskObject]()
    for r in 1...2 {
      for (i,role) in ["R","A","B","V"].enumerated() {
        rows.append(["round":r,"role":role,"attempt":1,"botId":"B\(i)",
          "job":"J\(i+(2-r)*4)","status":r == 2 && i == 1 ? "needs_approval" : "completed",
          "retained":i == 1 ? 1 : 0])
      }
    }
    return ["id":id,"revision":2,"stage":"评审","round":2,"state":"reviewing",
      "goal":String(repeating:"多轮协作方案 Long bilingual project ",count:7),
      "plan":"核验第一轮结果，复用已确认步骤。","rows":rows,"used":6,"budget":8,
      "notes":[["round":1,"issue":"校验","severity":"需整改","finding":"补充边界检查。"]]]
  }

  private func projectTrial(draft:Bool) -> Bool {
    let before = projectReads
    let saved = bots.projectDraft.fields
    let start = now()
    bots.openProject(model,root:draft ? "" : "P")
    guard settleFrame(), bots.projectsOpen,
          let close = root.find({ $0.id == "closeProjectPanel" && $0.enabled }),
          close.rect.intersects(window.contentLayoutRect) else { return false }
    add("projectOpen",now()-start)
    if draft {
      bots.showProject(model,root:"Q")
      guard settleFrame(), bots.projectDetail.id == "Q" else { return false }
      bots.showProject(model,root:"")
      guard settleFrame(), bots.projectDraft.fields == saved else { return false }
    } else if bots.projectDetail.items("rows").count != 8 { return false }
    let end = now()
    _ = close.read("accessibilityPerformPress")
    guard settleFrame(), !bots.projectsOpen, bots.projectRoot.isEmpty,
          bots.projectDetail.empty, !bots.projectIsReading, projectReads == before+1,
          bots.projectDraft.fields == saved else {
      add("openAfterClose",bots.projectsOpen ? 1 : 0)
      add("projectReadDelta",Double(projectReads - before))
      add("draftChanged",bots.projectDraft.fields != saved ? 1 : 0)
      add("detailAfterClose",bots.projectDetail.empty ? 0 : 1)
      return false
    }
    add("projectReturn",now()-end)
    return backgroundIsolated()
  }

  private func projectWidths() -> Bool {
    guard background, let host = window.contentView else { return false }
    let widths:[CGFloat] = [620,854,979,980,981,1099,1100,1101,1280,1440]
    window.minSize = NSSize(width:320,height:320)
    func editor(in view: NSView) -> NSHostingView<ProjectEditor>? {
      if let page = view as? NSHostingView<ProjectEditor> { return page }
      for child in view.subviews { if let found = editor(in:child) { return found } }
      return nil
    }
    for page in ["","P","draft"] {
      if page == "draft" {
        prepareDraft()
        bots.projectDraft.fields.paths["B1"] = (1...8).map {
          String(repeating:"source/",count:12) + "file-\($0).swift"
        }.joined(separator:"\n")
      }
      let rootID = page == "P" ? "P" : ""
      bots.openProject(model,root:rootID)
      guard settleFrame() else { return false }
      let before = projectReads
      let original = bots.projectDraft.fields
      for scale:CGFloat in [1,1.3,1.5] {
        model.scale = scale
        for w in widths + widths.reversed() {
          window.setContentSize(NSSize(width:w,height:594))
          guard settleFrame(), settleFrame(), abs(host.bounds.width-w) < 1,
                let close = root.find({ $0.id == "closeProjectPanel" && $0.enabled }),
                close.rect.minX >= 0, close.rect.maxX <= w, close.rect.minY > 0,
                close.rect.maxY <= window.contentLayoutRect.height + 1,
                bots.projectDetail.id == rootID, projectReads == before, bots.projectDraft.fields == original
          else { add("clipped-"+page,Double(w)); return false }
          if page == "draft" {
            guard let view = editor(in:host), !view.isHiddenOrHasHiddenAncestor
            else { add("editorMissing",Double(w)); return false }
            let editorRoot = Element(node:view,window:window)
            guard view.rootView.layout.scale == scale, view.rootView.layout.online
            else { add("hostScale",Double(view.rootView.layout.scale)); return false }
            guard let submit = editorRoot.find({ $0.id == "project.submit" })
            else { add("missingSubmit",Double(w)); return false }
            guard submit.enabled, submit.rect.minY > 0, submit.rect.maxY < window.contentLayoutRect.height,
                  submit.rect.minX >= 0, submit.rect.maxX <= w + 1
            else {
              add("validation",Double(original.errors(bots.bots).count))
              add("enabled",submit.enabled ? 1 : 0)
              for edge in [submit.rect.minX,submit.rect.maxX,submit.rect.minY,submit.rect.maxY] { add("editorBounds", Double(edge)) }
              return false
            }
            if w == 620 {
              model.online = false
              guard settleFrame(), !view.rootView.layout.online,
                    editorRoot.find({ $0.id == "project.submit" && !$0.enabled }) != nil
              else { add("offline",Double(w)); return false }
              model.online = true
              guard settleFrame(), let browse = root.find({ $0.id == "project.browse" }) else { return false }
              _ = browse.read("accessibilityPerformPress")
              guard settleFrame(), view.isHiddenOrHasHiddenAncestor,
                    let back = root.find({ $0.id == "project.browse" }) else { add("browse",Double(w)); return false }
              _ = back.read("accessibilityPerformPress")
              guard settleFrame(), editor(in:host) === view, !view.isHiddenOrHasHiddenAncestor,
                    editorRoot.find({ $0.id == "project.submit" && $0.enabled }) != nil,
                    bots.projectDraft.fields == original else { add("restore",Double(w)); return false }
              add("reconnected",Double(scale))
            }
            add("editorScale",Double(view.rootView.layout.scale))
          }
          add("width-"+page,Double(w))
        }
      }
      bots.closeProject(model)
      guard settleFrame(), bots.projectDetail.empty else { return false }
    }
    return true
  }
  private func prepareDraft() {
    let draft = bots.projectDraft
    draft.begin("B0")
    draft.fields.goal = String(repeating:"保留用户输入和工作区。",count:20)
    draft.select("B1",true)
    draft.fields.reviewer = "B2"
    draft.changeRepo("/fixture/repo")
    draft.fields.paths["B1"] = "src/one.swift\nsrc/two.swift"
  }

  private enum GearButton: String, CaseIterable {
    case left, right
    var down: NSEvent.EventType { self == .left ? .leftMouseDown : .rightMouseDown }
    var dragged: NSEvent.EventType { self == .left ? .leftMouseDragged : .rightMouseDragged }
    var up: NSEvent.EventType { self == .left ? .leftMouseUp : .rightMouseUp }
  }

  private func gearTrial(_ index:Int,_ button:GearButton,delay:Int,round:Int) -> Bool {
    guard let isolated = window as? OffscreenWindow, backgroundIsolated(),
          let gear = root.find({ $0.id == "gear" }), settleFrame() else { return false }
    let menu = bots.gear
    let before = menu.choices, clips = TaskLane.cardClicks, selected = bots.target
    let key = index == 7 ? "zoom" : WorkbenchMenuController.items[index].id
    func point(_ name:String) -> NSPoint? {
      guard let r = menu.rect(name) else { return nil }
      return NSPoint(x:r.midX,y:r.midY)
    }
    let origin = gear.center
    let start = now()
    gear.event(button.down,at:origin)
    guard menu.isOpen, isolated.lastHitKey == "gear" else { return false }
    if delay > 0 { gear.event(button.up,at:origin) }
    guard menu.isOpen, settleFrame(), let target = point(key) else { return false }
    let ready = now()-start
    add("gearMenuOffscreen",ready)
    if delay > 0 {
      guard ready < Double(delay) else { return false }
      pump(until:Date().addingTimeInterval(max(0,Double(delay) - (now()-start))/1000))
      add("dispatchLag",now()-start-Double(delay))
      gear.event(.leftMouseDown,at:target)
      guard isolated.lastHitKey == key else { return false }
    } else {
      gear.event(button.dragged,at:target)
    }
    if index == 7 {
      if delay > 0 { gear.event(.leftMouseUp,at:target) }
      let step = delay == 0 ? 15 : 10 + round % 6
      guard menu.zoom, settleFrame(), let last = point("scale-\(step)") else { return false }
      for i in 1...12 {
        let t = CGFloat(i)/12
        let p = NSPoint(x:target.x+(last.x-target.x)*t,y:target.y+(last.y-target.y)*t)
        if delay == 0 { gear.event(button.dragged,at:p) } else { menu.move(p) }
        guard menu.zoom else { return false }
      }
      if delay > 0 { gear.event(.leftMouseDown,at:last) }
      gear.event(delay == 0 ? button.up : .leftMouseUp,at:last)
      guard model.scaleStep == step, menu.choices == before, settleFrame() else { return false }
    } else {
      let item = WorkbenchMenuController.items[index]
      let sent = now()
      gear.event(delay == 0 ? button.up : .leftMouseUp,at:target)
      guard menu.choices == before+1, bots.settingsPage == item.page, settleFrame(),
            bots.settingsNavigation.section == item.section,
            let back = root.find({ $0.id == "back" && $0.enabled }) else { return false }
      if !item.section.isEmpty {
        guard wait(for:{ anchorVisible(item.section) }) else {
          add("wrongSection",1)
          return false
        }
      }
      add("open-" + key,now() - sent)
      back.click()
      guard wait(for:{ bots.settingsPage == nil }), settleFrame() else { return false }
    }
    guard !menu.isOpen, WorkbenchMenuController.monitors == 0, bots.target == selected,
          TaskLane.cardClicks == clips, backgroundIsolated() else { return false }
    let i = Int(selected.dropFirst()) ?? 0
    guard let card = task(i), card.enabled else { return false }
    card.click()
    return bots.target == "J\(i)" && TaskLane.cardClicks == clips + 1
  }

  private struct AnchoredMenuProbe: View {
    let controller: WorkbenchMenuController
    let anchorPoint: CGPoint
    let scale: CGFloat
    var body: some View {
      Color.clear
        .overlay(alignment: .topLeading) {
          Color.clear
            .frame(width: 24, height: 24)
            .anchorPreference(key: GearAnchor.self, value: .bounds) { $0 }
            .padding(.leading, anchorPoint.x)
            .padding(.top, anchorPoint.y)
        }
        .overlayPreferenceValue(GearAnchor.self) { anchor in
          if let anchor {
            WorkbenchMenuOverlay(controller: controller, anchor: anchor, scale: scale)
          }
        }
    }
  }

  private func gearEdges() -> Bool {
    guard window is OffscreenWindow, let gear = root.find({ $0.id == "gear" }),
          let card = task(0), settleFrame() else { return false }
    let menu = bots.gear
    let clicks = TaskLane.cardClicks, choices = menu.choices
    let origin = gear.center, outside = card.center
    for button in GearButton.allCases {
      gear.event(button.down,at:origin)
      guard menu.isOpen, settleFrame() else { return false }
      gear.event(button.dragged,at:outside)
      gear.event(button.up,at:outside)
      guard !menu.isOpen, settleFrame() else { return false }
      gear.event(button.down,at:origin)
      gear.event(button.dragged,at:outside)
      gear.event(button.dragged,at:origin)
      gear.event(button.up,at:origin)
      guard menu.isOpen, settleFrame() else { return false }
      card.click()
      guard !menu.isOpen, settleFrame() else { return false }
      gear.event(button.down,at:origin)
      gear.event(button.up,at:origin)
      guard menu.isOpen, settleFrame(), let first = menu.rect("通用"), let second = menu.rect("工作目录") else { return false }
      gear.event(button.down,at:NSPoint(x:first.midX,y:first.midY))
      gear.event(button.up,at:NSPoint(x:second.midX,y:second.midY))
      guard menu.isOpen, bots.settingsPage == nil else { return false }
      gear.event(button.down,at:origin)
      gear.event(button.up,at:origin)
      guard !menu.isOpen, settleFrame() else { return false }
    }
    guard clicks == TaskLane.cardClicks, choices == menu.choices else { return false }
    let probeWindow = OffscreenWindow(contentRect:NSRect(x:0,y:0,width:750,height:520),
      styleMask:.borderless,backing:.buffered,defer:false)
    defer { probeWindow.contentView = nil }
    for (w,h,x,y) in [(750,520,30,14),(750,520,670,470),(376,218,280,16)] {
      let menu = WorkbenchMenuController()
      defer { menu.dismiss() }
      let probe = NSHostingView(rootView:AnchoredMenuProbe(controller:menu,
        anchorPoint:CGPoint(x:x,y:y),scale:1))
      probe.sizingOptions = []
      probeWindow.setContentSize(NSSize(width:w,height:h))
      probe.frame = NSRect(x:0,y:0,width:w,height:h)
      probeWindow.contentView = probe
      menu.toggle(in:probeWindow,bots:bots,session:model)
      guard menu.isOpen, settleFrame() else { return false }
      probe.layoutSubtreeIfNeeded()
      guard let parent = menu.rect("zoom"),let first = menu.rect("通用") else { return false }
      add("parentX",parent.midX)
      add("parentY",parent.midY)
      add("firstY",first.midY)
      if y > 400 {
        guard first.midY < parent.midY, menu.key(126), menu.highlight == 7 else { return false }
      }
      menu.move(NSPoint(x:parent.midX,y:parent.midY))
      if w < 400 {
        guard !menu.zoom, menu.highlight == 7, settleFrame(),
              let next = menu.rect("模型连接") else { return false }
        menu.move(NSPoint(x:next.midX,y:next.midY))
        guard !menu.zoom, menu.highlight == 1 else { return false }
        let p = NSPoint(x:parent.midX,y:parent.midY)
        menu.press("zoom",in:probeWindow,session:model,at:p,button:0)
        menu.release(at:p,button:0)
      }
      guard menu.zoom, settleFrame() else { return false }
      probe.layoutSubtreeIfNeeded()
      if w < 400 {
        guard menu.rect("zoom-back") != nil else { return false }
        _ = menu.key(126)
        guard settleFrame() else { return false }
      } else {
        guard let target = menu.rect("scale-15") else { return false }
        add("childX",target.midX)
        guard (target.midX < parent.midX) == (x > 400) else { return false }
      }
      menu.dismiss()
      probeWindow.contentView = nil
      guard settleFrame(), !probeWindow.actuallyVisible, WorkbenchMenuController.monitors == 0 else { return false }
      add("edgeWidth",Double(w))
    }
    return backgroundIsolated()
  }

  private func gearMatrix() {
    guard background else { misses += 1; return }
    let rounds = args.contains("--smoke") ? 1 : 100
    if args.contains("--links1000") && (bots.routes.count != 1000 || count != 12 || jobs != 5000) {
      failures += 1
      return
    }
    let subset = args.filter { $0.hasPrefix("--row=") }.compactMap { Int($0.dropFirst(6)) }
    for index in 0...7 where subset.isEmpty || subset.contains(index) {
      for button in GearButton.allCases {
        for delay in [0,95,110,130] {
          for i in 0..<(delay == 0 ? 1 : rounds) {
            guard autoreleasepool(invoking: { gearTrial(index,button,delay:delay,round:i) }) else {
              misses += 1
              add("failure-\(index)-\(button.rawValue)-\(delay)",Double(i))
              bots.gear.dismiss()
              bots.settingsPage = nil
              _ = settleFrame()
              break
            }
            add("\(index)-\(button.rawValue)-\(delay)",1)
          }
        }
      }
      report("gear-\(index)")
    }
  }

  func benchmark() {
    // Window-linked timestamps report display cadence, not GPU work duration.
    // A heartbeat gap measures main-run-loop unavailability, including modal tracking.

    var link: CADisplayLink?
    if foreground {
      let displayLink = window.displayLink(target: self, selector: #selector(display(_:)))
      displayLink.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 60, preferred: 60)
      displayLink.add(to: .main, forMode: .common)
      link = displayLink
    }
    let timer = Timer(
      timeInterval: 0.002, target: self, selector: #selector(heartbeat), userInfo: nil,
      repeats: true)
    RunLoop.main.add(timer, forMode: .common)
    defer {
      link?.invalidate()
      timer.invalidate()
    }
    if foreground {
      guard nextDisplay(), nextDisplay() else {
        misses += 1
        report("noDisplay")
        return
      }
      add("displayInterval", tickSpacing)
      add("screenMaxHz", Double(window.screen?.maximumFramesPerSecond ?? 0))
      if recent && !baseline && !wait(2.5, for: { trackPageReads > 0 }) { misses += 1 }
      report("display")
    } else {
      layout()
      guard settleFrame(), settleFrame() else {
        misses += 1
        report("offscreenSetupFailed")
        return
      }
      if recent && !baseline && !wait(2.5, for: { trackPageReads > 0 }) { misses += 1 }
      report("offscreenSetup")
    }
    if args.contains("--large-text") {
      model.scale = 1.5
      if !settleFrame() { misses += 1 }
    }
    if args.contains("--project-widths") {
      if !projectWidths() { misses += 1 }
      report("projectWidths")
      return
    }
    if args.contains("--gear-edges") {
      if !gearEdges() { misses += 1 }
      report("gearEdges")
      return
    }
    if args.contains("--gear-matrix") { gearMatrix(); return }
    if args.contains("--anchors") {
      if !checkAnchors() { misses += 1 }
      report("anchors")
      return
    }
    if args.contains("--collaboration") {
      if !collaboration() { misses += 1 }
      report("collaboration")
      return
    }
    if args.contains("--retention") || args.contains("--cycles") {
      func resident(_ label: String) {
        var info = mach_task_basic_info()
        var words = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size / MemoryLayout<integer_t>.size)
        let result = withUnsafeMutablePointer(to: &info) { ptr in
          ptr.withMemoryRebound(to: integer_t.self, capacity: Int(words)) {
            task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &words)
          }
        }
        if result != KERN_SUCCESS { misses += 1 }
        add(label, Double(info.resident_size))
      }
      if args.contains("--cycles") {
        let batches = args.contains("--soak10000") ? 100 : args.contains("--soak") ? 20 : 5
        var completed = 0
        let withDraft = args.contains("--draft-cycles")
        if withDraft { prepareDraft() }
        var warmRSS: Double?
        for batch in 0...batches {
          for _ in 0..<(projectFixture && args.contains("--smoke") ? 10 : batch == 0 ? 50 : 100) {
            guard autoreleasepool(invoking: { projectFixture ? projectTrial(draft:withDraft) : settingsTrial() }) else {
              misses += 1
              report("cycles")
              return
            }
          }
          completed += projectFixture && args.contains("--smoke") ? 10 : batch == 0 ? 50 : 100
          add("operations",Double(completed))
          pump(until: Date().addingTimeInterval(0.5))
          var usage = rusage()
          getrusage(RUSAGE_SELF, &usage)
          resident("rssBytes")
          if let rss = samples["rssBytes"]?.last {
            if let warmRSS {
              add("growthPercent",100 * (rss / warmRSS - 1))
              if (batch == 20 || batch == batches) && rss > warmRSS * 1.10 { misses += 1 }
            } else { warmRSS = rss }
          }
          var vm = task_vm_info_data_t()
          var words = mach_msg_type_number_t(MemoryLayout.size(ofValue:vm)/4)
          let rc = withUnsafeMutablePointer(to:&vm) { ptr in
            ptr.withMemoryRebound(to:integer_t.self,capacity:Int(words)) {
              task_info(mach_task_self_,task_flavor_t(TASK_VM_INFO),$0,&words)
            }
          }
          if rc != KERN_SUCCESS { misses += 1 }
          add("footprintBytes",Double(vm.phys_footprint))
          add("peakBytes",Double(usage.ru_maxrss))
          add("monitors",Double(WorkbenchMenuController.monitors))
          add("pending",Double(outstanding))
          if bots.gear.isOpen || WorkbenchMenuController.monitors != 0 || outstanding != 0 { misses += 1 }
          if projectFixture {
            add("projectReads",Double(projectReads))
            add("projectPending",Double(bots.projectReadCount))
            if bots.projectReadCount != 0 { misses += 1 }
            if bots.projectsOpen || !bots.projectDetail.empty || bots.projectIsReading || !bots.projectSync.isEmpty { misses += 1 }
          }
          autoreleasepool { report("cycles-" + String(batch)) }
          // An opt-in diagnostic harness can sample the same process between
          // batches. No suspension or debugger is needed for the normal run.
          if background && args.contains("--heap-samples") &&
              [50,450,1650,2050,5050,10050].contains(completed) {
            print("HEAP", completed, ProcessInfo.processInfo.processIdentifier)
            fflush(stdout)
            guard readLine() == "continue" else { failures += 1; return }
          }
        }
        return
      }
      // Same window and task selection harness as the latency tests.
      resident("initialBytes")
      selection("task")
      selection("bot", bot: true)
      pump(until: Date().addingTimeInterval(3))
      resident("beforePanelBytes")
      #if SINE_PROJECTS
      for _ in 0..<30 {
        autoreleasepool {
          bots.openProject(model)
          if !settleFrame() { misses += 1 }
          bots.projectsOpen = false
          if !settleFrame() { misses += 1 }
        }
      }
      if !bots.projectRoot.isEmpty || !bots.projectDetail.id.isEmpty { misses += 1 }
      #endif
      pump(until: Date().addingTimeInterval(3))
      var usage = rusage()
      getrusage(RUSAGE_SELF, &usage)
      if outstanding != 0 { misses += 1 }
      resident("rssBytes")
      add("peakBytes", Double(usage.ru_maxrss))
      add("pending", Double(outstanding))
      add("fds", Double((try? FileManager.default.contentsOfDirectory(atPath: "/dev/fd").count) ?? -1))
      report("retention")
      return
    }
    if args.contains("--focus") {
      guard foreground else {
        failures += 1
        return
      }
      // An accessory app may have a visible window without keyboard focus.
      // Start the 300 drags only after AppKit has activated this QA process.
      NSApp.activate(ignoringOtherApps: true)
      window.makeKeyAndOrderFront(nil)
      guard wait(2.5, for: { NSApp.isActive && window.isKeyWindow }) else {
        print("QA window did not acquire focus")
        failures += 1
        return
      }
      compareFocus()
      return
    }
    var ran = false
    for scenario in [
      "firstTask", "task", "bot", "slow", "stream", "settings", "scroll", "zoom", "drag", "preview",
      "paint", "rapid", "collapsed", "dense", "height", "order", "boundaries", "wires", "settingsPage",
    ] {
      // These tests need an untouched viewport. Run in a fresh process with --only.
      if ["rapid", "collapsed", "dense", "height", "order", "boundaries", "wires", "settingsPage"].contains(scenario) && !args.contains("--only") { continue }
      if baseline && ["zoom", "drag", "paint", "settingsPage"].contains(scenario) { continue }
      if !foreground && scenario == "paint" && !args.contains("--only") { continue }
      if args.contains("--only") && !args.contains(scenario) { continue }
      ran = true
      switch scenario {
      case "settingsPage": pageTransition()
      case "wires": checkWires()
      case "dense":
        if !denseTracks() { misses += 1 }
        report(scenario)
      case "rapid":
        rapidMenu()
        report(scenario)
      case "collapsed":
        if !collapsedTracks() { misses += 1 }
        report(scenario)
      case "boundaries": trackBoundaries()
      case "paint": paint()
      case "preview": preview()
      case "settings": panel()
      case "scroll", "zoom", "drag", "height", "order": gesture(scenario)
      default: selection(scenario, bot: scenario == "bot")
      }
    }
    if !ran { failures += 1 }
  }
  // The ordinary run reports the first click separately from warmed selections.
  // --cold repeats that first click in a fresh process, with independent SwiftUI state.
  func cold() throws {
    for _ in 0..<n {
      let child = Process()
      let output = Pipe()
      child.executableURL = URL(fileURLWithPath: args[0])
      child.arguments =
        [String(jobs), "--only", "firstTask"]
        + (foreground ? ["--foreground"] : [])
        + (baseline ? ["--baseline"] : []) + (recent ? ["--recent"] : [])
      child.standardOutput = output
      try child.run()
      let bytes = output.fileHandleForReading.readDataToEndOfFile()
      child.waitUntilExit()
      guard child.terminationStatus == 0, let row = bytes.split(separator: 10).last,
        let sample = try JSONSerialization.jsonObject(with: Data(row)) as? DeskObject,
        sample["scenario"] as? String == "firstTask",
        sample["visibleFrames"] as? Bool == foreground,
        sample["offscreenTiming"] as? Bool == !foreground,
        let values = sample["samples"] as? [String: [Double]],
        values["eventSelection"]?.count == 1,
        let gap = sample["mainGapMs"] as? Double, let stalls = sample["mainOver100"] as? Int
      else {
        misses += 1
        break
      }
      maxGap = max(maxGap, gap)
      over100 += stalls
      for (key, times) in values { samples[key, default: []] += times }
    }
    report("coldProcessFirstTask")
  }
  static func main() throws {
    let arguments = CommandLine.arguments
    let foreground = arguments.contains("--foreground")
    let requestedOnly = arguments.contains("--only")
    let requiresForeground =
      arguments.contains("--idle")
      || arguments.contains("--focus")
      || arguments.contains("--baseline")
      || (requestedOnly && arguments.dropFirst().contains("paint"))
    guard let raw = arguments.dropFirst().first, ["24", "500", "5000"].contains(raw),
      !arguments.contains("--idle") || raw == "500",
      !arguments.contains("--simulate-idle") || (raw == "500" && !foreground)
    else { exit(64) }
    if !foreground && requiresForeground {
      FileHandle.standardError.write(
        Data("此场景需要可见窗口，后台模式已拒绝运行。\n".utf8))
      exit(64)
    }
    let application = NSApplication.shared
    let policy: NSApplication.ActivationPolicy = foreground ? .accessory : .prohibited
    if application.activationPolicy() != policy { application.setActivationPolicy(policy) }
    guard application.activationPolicy() == policy else { exit(1) }
    application.finishLaunching()
    // Enable the local SwiftUI accessors in this test process only. No global AX requests.
    application.accessibilitySetValue(
      true, forAttribute: .init(rawValue: "AXEnhancedUserInterface"))
    let bench = CheckWorkbench()
    if bench.args.contains("--cold") {
      try bench.cold()
      exit(bench.failures == 0 ? 0 : 1)
    }
    bench.setup()
    if bench.args.contains("--idle") || bench.args.contains("--simulate-idle") {
      bench.idle()
      exit(bench.failures == 0 ? 0 : 1)
    }
    bench.benchmark()
    exit(bench.failures == 0 ? 0 : 1)
  }
}
