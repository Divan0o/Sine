import AppKit
import Combine
import SwiftUI

@MainActor
struct TaskLane: NSViewRepresentable {
  let model: SineSession
  let bots: BotSlice
  let bot: SineItem
  let groups: [BotStudio.GroupedClip]
  let selected: String
  let clipWidth: CGFloat
  let canReorder: Bool
  let filtering: Bool
  let more: Bool
  let tint: Color

  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeNSView(context: Context) -> NSScrollView {
    let scroll = NSScrollView()
    scroll.drawsBackground = false
    scroll.setContentCompressionResistancePriority(.defaultLow, for:.horizontal)
    scroll.borderType = .noBorder
    scroll.hasHorizontalScroller = false
    scroll.hasVerticalScroller = false
    scroll.horizontalScrollElasticity = .automatic
    scroll.verticalScrollElasticity = .none
    scroll.scrollerStyle = .overlay
    let doc = TaskLaneDocumentView(frame: NSRect(x: 0, y: 0, width: 1, height: TaskLaneDocumentView.height))
    scroll.documentView = doc
    scroll.contentView.postsBoundsChangedNotifications = true
    scroll.contentView.postsFrameChangedNotifications = true
    context.coordinator.observe(clipView: scroll.contentView, doc: doc)
    context.coordinator.listen(bots.layout.zoom, doc: doc)
    return scroll
  }

  func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
    CGSize(width: proposal.width ?? 1, height: 60)
  }

  func updateNSView(_ scroll: NSScrollView, context: Context) {
    guard let doc = scroll.documentView as? TaskLaneDocumentView else { return }
    doc.update(
      model: model, bots: bots, bot: bot, groups: groups, selected: selected,
      clipWidth: clipWidth, canReorder: canReorder, filtering: filtering, more: more,
      tint: NSColor(tint)
    )
  }

  static func dismantleNSView(_ scroll: NSScrollView, coordinator: Coordinator) {
    coordinator.stop()
  }

  @MainActor
  final class Coordinator {
    private var densityChange: AnyCancellable?
    fileprivate func listen(_ zoom: ClipDensity, doc: TaskLaneDocumentView) {
      densityChange = zoom.$value.dropFirst().sink { [weak doc] value in
        doc?.resizeClips(ClipDensity.width(value))
      }
    }
    private var tokens: [NSObjectProtocol] = []
    fileprivate func observe(clipView: NSClipView, doc: TaskLaneDocumentView) {
      let nc = NotificationCenter.default
      tokens = [
        nc.addObserver(forName: NSView.boundsDidChangeNotification, object: clipView, queue: .main) { [weak doc] _ in
          MainActor.assumeIsolated { doc?.viewportDidScroll() }
        },
        nc.addObserver(forName: NSView.frameDidChangeNotification, object: clipView, queue: .main) { [weak doc] _ in
          MainActor.assumeIsolated { doc?.viewportDidResize() }
        },
      ]
    }
    func stop() {
      let nc = NotificationCenter.default
      tokens.forEach { nc.removeObserver($0) }
      tokens.removeAll()
      densityChange = nil
    }
  }
}

private enum StripTone {
  static func dynamic(_ light: Int, _ dark: Int) -> NSColor {
    NSColor(name: nil) { appearance in
      let hex = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
      return NSColor(
        srgbRed: CGFloat((hex >> 16) & 0xFF) / 255,
        green: CGFloat((hex >> 8) & 0xFF) / 255,
        blue: CGFloat(hex & 0xFF) / 255,
        alpha: 1
      )
    }
  }
  static let amber = dynamic(0x9A4E00, 0xFFB85C)
  static let red = dynamic(0xB42318, 0xFF7A70)
  static let mono = NSFont.monospacedSystemFont(ofSize: 11, weight: .semibold)
  static let statusFont = NSFont.systemFont(ofSize: 11, weight: .semibold)
  static let bodyFont = NSFont.systemFont(ofSize: 12, weight: .regular)
  static let bodySelectedFont = NSFont.systemFont(ofSize: 12, weight: .medium)
  static let tailStyle: NSParagraphStyle = {
    let p = NSMutableParagraphStyle()
    p.lineBreakMode = .byTruncatingTail
    return p
  }()
}

@MainActor
private final class DropIndicatorView: NSView {
  var color: NSColor = .controlAccentColor { didSet { needsDisplay = true } }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
  override func draw(_ dirtyRect: NSRect) {
    color.setFill()
    NSBezierPath(roundedRect: bounds, xRadius: 1.5, yRadius: 1.5).fill()
  }
}

@MainActor
private final class TaskClipButton: NSButton {
  private(set) var jobId = ""
  private var statusLabel = ""
  private var symbolName = ""
  private var statusIcon: NSImage?
  private var shortId = ""
  private var summary = ""
  private var metaColor: NSColor = .secondaryLabelColor
  private var isSelectedClip = false
  private var isApproval = false
  private var canReorder = false
  var onClick: ((String) -> Void)?
  var onDragStart: ((TaskClipButton, NSEvent) -> Void)?
  var onKey: ((String, UInt16) -> Void)?
  var onMenu: ((String) -> NSMenu?)?

  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { true }

  override init(frame: NSRect) {
    super.init(frame: frame)
    isBordered = false
    title = ""
    focusRingType = .none
    setButtonType(.momentaryChange)
  }

  required init?(coder: NSCoder) { nil }

  func configure(
    job: SineItem, pending: Bool, selected: Bool, tint: NSColor, canReorder: Bool
  ) {
    self.canReorder = canReorder
    let status = job["status"]
    let approval = pending && status == "needs_approval"
    let meta = Self.statusMeta(status: status, approval: approval, tint: tint)
    let links = job.items("connections").map {
      ($0.count("input") == 1 ? "← " : "→ ") + $0["shortId"]
    }
    let nextSummary = links.isEmpty ? job["message"].or(job["prompt"]).or(job["name"]) : links.joined(separator: " ")
    let nextShort = job["shortId"]
    let changed =
      jobId != job.id || statusLabel != meta.0 || symbolName != meta.1 || shortId != nextShort
      || summary != nextSummary || isSelectedClip != selected || isApproval != approval
      || !metaColor.isEqual(meta.2)
    guard changed else { return }
    jobId = job.id
    statusLabel = meta.0
    if symbolName != meta.1 || !metaColor.isEqual(meta.2) {
      let base = NSImage(systemSymbolName: meta.1, accessibilityDescription: nil)
      let cfg = NSImage.SymbolConfiguration(pointSize: 10.5, weight: .semibold)
        .applying(.init(paletteColors: [meta.2]))
      statusIcon = base?.withSymbolConfiguration(cfg) ?? base
      symbolName = meta.1
    }
    shortId = nextShort
    summary = nextSummary
    metaColor = meta.2
    isSelectedClip = selected
    isApproval = approval
    setAccessibilityElement(true)
    setAccessibilityIdentifier("task-\(job.id)")
    cell?.setAccessibilityIdentifier("task-\(job.id)")
    cell?.setAccessibilityValue(selected ? "已选中" : "")
    setAccessibilityLabel("\(meta.0) \(nextShort) \(nextSummary)")
    setAccessibilityValue(selected ? "已选中" : "")
    setAccessibilitySelected(selected)
    setAccessibilityHelp("打开完整任务和审批记录")
    toolTip = "打开完整任务和审批记录"
    needsDisplay = true
  }

  private static func statusMeta(
    status: String, approval: Bool, tint: NSColor
  ) -> (String, String, NSColor) {
    if approval { return ("待审批", "exclamationmark.shield.fill", StripTone.amber) }
    switch status {
    case "running": return ("执行中", "play.circle.fill", tint)
    case "completed": return ("已完成", "checkmark.circle.fill", tint)
    case "cancelled": return ("已取消", "slash.circle.fill", .secondaryLabelColor)
    case "failed": return ("失败", "xmark.octagon.fill", StripTone.red)
    case "blocked": return ("受阻", "pause.circle.fill", StripTone.amber)
    case "expired": return ("已过期", "hourglass", StripTone.amber)
    case "needs_verification": return ("待核对", "exclamationmark.triangle.fill", StripTone.amber)
    case "queued": return ("排队中", "clock.fill", .secondaryLabelColor)
    default: return ("等待同步", "circle.dashed", .secondaryLabelColor)
    }
  }

  override func draw(_ dirtyRect: NSRect) {
    let lineW: CGFloat = isSelectedClip ? 2 : 1
    let shape = NSBezierPath(
      roundedRect: bounds.insetBy(dx: lineW * 0.5, dy: lineW * 0.5), xRadius: 6, yRadius: 6)
    metaColor.withAlphaComponent(isSelectedClip ? 0.22 : 0.12).setFill()
    shape.fill()
    if isApproval {
      NSGraphicsContext.saveGraphicsState()
      shape.addClip()
      let hatch = NSBezierPath()
      hatch.lineWidth = 3
      var x = -bounds.height
      while x < bounds.width {
        hatch.move(to: NSPoint(x: x, y: bounds.maxY))
        hatch.line(to: NSPoint(x: x + bounds.height, y: 0))
        x += 9
      }
      metaColor.withAlphaComponent(0.16).setStroke()
      hatch.stroke()
      NSGraphicsContext.restoreGraphicsState()
    }
    metaColor.withAlphaComponent(isSelectedClip ? 1 : (isApproval ? 0.85 : 0.5)).setStroke()
    shape.lineWidth = lineW
    shape.stroke()

    var tx: CGFloat = 9
    if let statusIcon {
      statusIcon.draw(in: NSRect(x: tx, y: 12.5, width: 13, height: 13))
      tx += 16
    }
    let idAttrs: [NSAttributedString.Key: Any] = [.font: StripTone.mono, .foregroundColor: metaColor]
    let idSize = (shortId as NSString).size(withAttributes: idAttrs)
    let idX = max(tx + 4, bounds.width - 9 - idSize.width)
    (shortId as NSString).draw(at: NSPoint(x: idX, y: 12), withAttributes: idAttrs)

    let statusAttrs: [NSAttributedString.Key: Any] = [
      .font: StripTone.statusFont, .foregroundColor: metaColor, .paragraphStyle: StripTone.tailStyle,
    ]
    (statusLabel as NSString).draw(
      in: NSRect(x: tx, y: 12, width: max(0, idX - tx - 4), height: 15),
      withAttributes: statusAttrs)

    let bodyAttrs: [NSAttributedString.Key: Any] = [
      .font: isSelectedClip ? StripTone.bodySelectedFont : StripTone.bodyFont,
      .foregroundColor: NSColor.labelColor,
      .paragraphStyle: StripTone.tailStyle,
    ]
    (summary as NSString).draw(
      in: NSRect(x: 9, y: 33, width: max(0, bounds.width - 18), height: 16),
      withAttributes: bodyAttrs)
  }

  private var down: NSEvent?
  override func mouseDown(with event: NSEvent) {
    window?.makeFirstResponder(self)
    down = event
  }
  override func mouseDragged(with event: NSEvent) {
    guard let initial = down, canReorder else { return }
    let from = initial.locationInWindow, to = event.locationInWindow
    if hypot(from.x - to.x, from.y - to.y) >= 4 {
      down = nil
      onDragStart?(self,event)
    }
  }
  override func mouseUp(with event: NSEvent) {
    defer { down = nil }
    guard down != nil, bounds.contains(convert(event.locationInWindow, from:nil)) else { return }
    onClick?(jobId)
  }

  override func menu(for event: NSEvent) -> NSMenu? { onMenu?(jobId) }

  override func keyDown(with event: NSEvent) {
    switch event.keyCode {
    case 123, 124, 115, 119, 36, 76, 49: onKey?(jobId, event.keyCode)
    default: super.keyDown(with: event)
    }
  }

  override func accessibilityPerformPress() -> Bool {
    onClick?(jobId)
    return true
  }

  func dragSnapshot() -> NSImage {
    guard let rep = bitmapImageRepForCachingDisplay(in: bounds) else {
      return NSImage(size: bounds.size)
    }
    cacheDisplay(in: bounds, to: rep)
    let img = NSImage(size: bounds.size)
    img.addRepresentation(rep)
    return img
  }
}

private final class MovePayload {
  let sourceId: String
  let beforeId: String?
  init(_ sourceId: String, _ beforeId: String?) {
    self.sourceId = sourceId
    self.beforeId = beforeId
  }
}

@MainActor
private final class TaskLaneDocumentView: NSView, NSDraggingSource {
  static let height: CGFloat = 60
  private static let gap: CGFloat = 8
  private static let padX: CGFloat = 8
  private static let endZone: CGFloat = 24
  static let pasteboardType = NSPasteboard.PasteboardType("com.divano.sine.task-strip-drag")

  private var model: SineSession?
  private var bots: BotSlice?
  private var bot: SineItem?
  private var groups: [BotStudio.GroupedClip] = []
  private var order: [String] = []
  private var selected = ""
  private var clipWidth: CGFloat = 155
  private var canReorder = false
  private var filtering = false
  private var more = false
  private var tintColor: NSColor = .controlAccentColor

  private var xs: [CGFloat] = []
  private var widths: [CGFloat] = []
  private var totalWidth: CGFloat = 0
  private var idToIndex: [String: Int] = [:]
  private var trialWidths: [String: CGFloat] = [:]

  private var anchorId: String?
  private var anchorOffset: CGFloat = 0
  private var isAdjustingScroll = false
  private var requestedMoreKey: String?
  private var pendingFocusId: String?
  private var isRelayoutingTrials = false

  private var buttonPool: [TaskClipButton] = []
  private var activeButtons: [String: TaskClipButton] = [:]
  private var activeTrials: [String: NSHostingView<TrialClips>] = [:]
  private let indicator = DropIndicatorView()

  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { true }

  override init(frame: NSRect) {
    super.init(frame: frame)
    registerForDraggedTypes([Self.pasteboardType])
    indicator.isHidden = true
    addSubview(indicator)
  }

  required init?(coder: NSCoder) { nil }

  func update(
    model: SineSession, bots: BotSlice, bot: SineItem, groups: [BotStudio.GroupedClip],
    selected: String, clipWidth: CGFloat, canReorder: Bool, filtering: Bool, more: Bool,
    tint: NSColor
  ) {
    let botChanged = self.bot?.id != bot.id
    let selectedChanged = self.selected != selected
    if !botChanged && anchorId == nil && !self.groups.isEmpty { captureAnchor() }
    if botChanged {
      anchorId = nil
      anchorOffset = 0
      requestedMoreKey = nil
      trialWidths.removeAll()
      activeTrials.values.forEach { $0.removeFromSuperview() }
      activeTrials.removeAll()
    }
    self.model = model
    self.bots = bots
    self.bot = bot
    self.groups = groups
    self.order = groups.map(\.id)
    self.selected = selected
    self.clipWidth = clipWidth
    self.canReorder = canReorder
    self.filtering = filtering
    self.more = more
    self.tintColor = tint
    indicator.color = tint
    if !more { requestedMoreKey = nil }

    recomputeLayout()
    restoreAnchor(reset: botChanged)
    if (selectedChanged || botChanged) && !selected.isEmpty { scrollIntoView(selected) }
    layoutVisible()
    if let fid = pendingFocusId, let btn = activeButtons[fid] {
      pendingFocusId = nil
      window?.makeFirstResponder(btn)
    }
  }

  func resizeClips(_ width: CGFloat) {
    guard width != clipWidth else { return }
    captureAnchor()
    clipWidth = width
    recomputeLayout()
    restoreAnchor(reset: false)
    layoutVisible()
  }

  private func recomputeLayout() {
    var x = Self.padX
    xs.removeAll(keepingCapacity: true)
    widths.removeAll(keepingCapacity: true)
    idToIndex.removeAll(keepingCapacity: true)
    for (i, g) in groups.enumerated() {
      let w = g.children.isEmpty ? clipWidth : (trialWidths[g.id] ?? clipWidth)
      xs.append(x)
      widths.append(w)
      idToIndex[g.id] = i
      x += w + Self.gap
    }
    let trailing: CGFloat = groups.isEmpty ? Self.padX : (canReorder ? Self.endZone : 0) + Self.padX - Self.gap
    totalWidth = max(x + trailing, Self.padX * 2)
    let clipW = enclosingScrollView?.contentView.bounds.width ?? 0
    let targetW = max(totalWidth, clipW)
    if abs(frame.width - targetW) > 0.5 || abs(frame.height - Self.height) > 0.5 {
      setFrameSize(NSSize(width: targetW, height: Self.height))
    }
  }

  private func leftmostIndex(at minX: CGFloat) -> Int? {
    guard !groups.isEmpty else { return nil }
    var lo = 0, hi = groups.count
    while lo < hi {
      let mid = (lo + hi) >> 1
      if xs[mid] + widths[mid] < minX { lo = mid + 1 } else { hi = mid }
    }
    return lo < groups.count ? lo : nil
  }

  private func captureAnchor() {
    guard let clip = enclosingScrollView?.contentView, let idx = leftmostIndex(at: clip.bounds.minX)
    else { return }
    anchorId = groups[idx].id
    anchorOffset = clip.bounds.minX - xs[idx]
  }

  private func restoreAnchor(reset: Bool) {
    guard let scroll = enclosingScrollView else { return }
    let clip = scroll.contentView
    let maxX = max(0, frame.width - clip.bounds.width)
    let nextX: CGFloat
    if reset {
      nextX = 0
    } else if let aid = anchorId, let idx = idToIndex[aid] {
      nextX = min(maxX, max(0, xs[idx] + anchorOffset))
    } else {
      nextX = min(maxX, max(0, clip.bounds.origin.x))
    }
    if abs(nextX - clip.bounds.origin.x) > 0.5 {
      setScrollX(nextX)
    }
  }

  private func setScrollX(_ x: CGFloat) {
    guard let scroll = enclosingScrollView else { return }
    isAdjustingScroll = true
    scroll.contentView.scroll(to: NSPoint(x: x, y: 0))
    scroll.reflectScrolledClipView(scroll.contentView)
    isAdjustingScroll = false
  }

  private func scrollIntoView(_ id: String) {
    guard let scroll = enclosingScrollView, let idx = idToIndex[id] else { return }
    let clip = scroll.contentView
    let vis = clip.bounds
    guard vis.width > 0 else { return }
    let left = xs[idx], right = left + widths[idx]
    let maxX = max(0, frame.width - vis.width)
    if left - Self.padX < vis.minX {
      setScrollX(min(maxX, max(0, left - Self.padX)))
      captureAnchor()
    } else if right + Self.padX > vis.maxX {
      setScrollX(min(maxX, max(0, right + Self.padX - vis.width)))
      captureAnchor()
    }
  }

  func viewportDidScroll() {
    guard !isAdjustingScroll else { return }
    captureAnchor()
    layoutVisible()
  }

  func viewportDidResize() {
    let clipW = enclosingScrollView?.contentView.bounds.width ?? 0
    let targetW = max(totalWidth, clipW)
    if abs(frame.width - targetW) > 0.5 {
      setFrameSize(NSSize(width: targetW, height: Self.height))
    }
    restoreAnchor(reset: false)
    layoutVisible()
  }

  private func layoutVisible() {
    guard let scroll = enclosingScrollView, let model, let bots, let bot else { return }
    let vis = scroll.contentView.bounds
    let start = leftmostIndex(at: vis.minX - clipWidth) ?? groups.count
    var end = start
    while end < groups.count && xs[end] <= vis.maxX + clipWidth { end += 1 }

    var wantedButtons = Set<String>()
    var wantedTrials = Set<String>()
    for i in start..<end {
      let g = groups[i]
      if g.children.isEmpty { wantedButtons.insert(g.id) } else { wantedTrials.insert(g.id) }
    }

    for (id, btn) in activeButtons where !wantedButtons.contains(id) {
      btn.removeFromSuperview()
      buttonPool.append(btn)
      activeButtons.removeValue(forKey: id)
    }
    for (id, host) in activeTrials where !wantedTrials.contains(id) {
      host.removeFromSuperview()
      activeTrials.removeValue(forKey: id)
    }

    var trialResized = false
    for i in start..<end {
      let g = groups[i]
      let f = NSRect(x: xs[i], y: 0, width: widths[i], height: Self.height)
      if g.children.isEmpty {
        let btn = activeButtons[g.id] ?? dequeueButton()
        if btn.superview !== self { addSubview(btn, positioned: .below, relativeTo: indicator) }
        btn.frame = f
        btn.configure(
          job: g.job, pending: bots.needsAttention(g.id), selected: selected == g.id,
          tint: tintColor, canReorder: canReorder)
        activeButtons[g.id] = btn
      } else {
        let root = TrialClips(model: model, bots: bots, bot: bot, root: g.job, children: g.children)
        let host: NSHostingView<TrialClips>
        if let existing = activeTrials[g.id] {
          existing.rootView = root
          host = existing
        } else {
          host = NSHostingView(rootView: root)
          activeTrials[g.id] = host
          addSubview(host, positioned: .below, relativeTo: indicator)
        }
        host.setAccessibilityIdentifier("task-\(g.id)")
        host.setAccessibilityValue(selected == g.id ? "已选中" : "")
        host.setAccessibilitySelected(selected == g.id)
        let measured = ceil(max(clipWidth, host.fittingSize.width))
        if abs((trialWidths[g.id] ?? clipWidth) - measured) > 1 {
          trialWidths[g.id] = measured
          trialResized = true
        }
        host.frame = NSRect(x: xs[i], y: 0, width: measured, height: Self.height)
      }
    }

    if trialResized && !isRelayoutingTrials {
      isRelayoutingTrials = true
      recomputeLayout()
      restoreAnchor(reset: false)
      layoutVisible()
      isRelayoutingTrials = false
      return
    }

    if !filtering && more && !groups.isEmpty && vis.width > 0
      && vis.maxX >= totalWidth - max(clipWidth * 3, 420)
    {
      let key = "\(bot.id)|\(groups.count)|\(groups.last?.id ?? "")"
      if requestedMoreKey != key {
        requestedMoreKey = key
        DispatchQueue.main.async { [weak self] in
          guard let self, self.requestedMoreKey == key else { return }
          bots.loadTrack(model, bot.id, more:true)
        }
      }
    }
  }

  private func dequeueButton() -> TaskClipButton {
    let btn = buttonPool.popLast() ?? TaskClipButton()
    btn.onClick = { [weak self] id in
      guard let self, let model = self.model, let bots = self.bots else { return }
      bots.openClip(model, id)
    }
    btn.onDragStart = { [weak self] b, event in self?.startDrag(from: b, event: event) }
    btn.onKey = { [weak self] id, code in self?.handleKey(from: id, keyCode: code) }
    btn.onMenu = { [weak self] id in self?.makeMenu(for: id) }
    return btn
  }

  override func keyDown(with event: NSEvent) {
    switch event.keyCode {
    case 123, 124, 115, 119, 36, 76, 49: handleKey(from: selected, keyCode: event.keyCode)
    default: super.keyDown(with: event)
    }
  }

  private func handleKey(from currentId: String, keyCode: UInt16) {
    guard !groups.isEmpty, let model, let bots else { return }
    let idx = idToIndex[currentId] ?? 0
    let targetIdx: Int
    switch keyCode {
    case 123: targetIdx = max(0, idx - 1)
    case 124: targetIdx = min(groups.count - 1, idx + 1)
    case 115: targetIdx = 0
    case 119: targetIdx = groups.count - 1
    case 36, 76, 49:
      bots.openClip(model, groups[idx].id)
      return
    default: return
    }
    let nextId = groups[targetIdx].id
    pendingFocusId = nextId
    scrollIntoView(nextId)
    layoutVisible()
    if let btn = activeButtons[nextId] {
      pendingFocusId = nil
      window?.makeFirstResponder(btn)
    }
    bots.openClip(model, nextId)
  }

  private func makeMenu(for jobId: String) -> NSMenu? {
    guard let idx = idToIndex[jobId] else { return nil }
    let menu = NSMenu()
    func add(_ title: String, _ symbol: String, before: String?) {
      let item = NSMenuItem(title: title, action: #selector(performMenuMove(_:)), keyEquivalent: "")
      item.target = self
      item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
      item.representedObject = MovePayload(jobId, before)
      item.isEnabled = canReorder && TaskMoveDrop.reordered(order, from: jobId, before: before) != nil
      menu.addItem(item)
    }
    add("向左移", "arrow.left", before: idx > 0 ? order[idx - 1] : jobId)
    let rightBefore: String? = idx + 2 < order.count ? order[idx + 2] : nil
    add("向右移", "arrow.right", before: idx + 1 < order.count ? rightBefore : jobId)
    add("移到末尾", "arrow.right.to.line", before: nil)
    return menu
  }

  @objc func performMenuMove(_ sender: NSMenuItem) {
    guard canReorder, let model, let bots, let bot,
      let p = sender.representedObject as? MovePayload,
      TaskMoveDrop.reordered(order, from: p.sourceId, before: p.beforeId) != nil
    else { return }
    bots.moveTask(model, bot.id, p.sourceId, p.beforeId)
  }

  private static func encodeDrag(botId: String, jobId: String) -> String {
    "\(botId.utf8.count):\(botId):\(jobId)"
  }

  private static func decodeDrag(_ raw: String) -> (botId: String, jobId: String)? {
    guard let colon = raw.firstIndex(of: ":"), let len = Int(raw[..<colon]), len > 0 else { return nil }
    let rest = raw.utf8.dropFirst(raw.utf8.distance(from: raw.startIndex, to: colon) + 1)
    guard rest.count > len + 1 else { return nil }
    let botSlice = rest.prefix(len)
    let sepIdx = rest.index(rest.startIndex, offsetBy: len)
    guard rest[sepIdx] == UInt8(ascii: ":") else { return nil }
    let jobSlice = rest.dropFirst(len + 1)
    guard let botId = String(bytes: botSlice, encoding: .utf8),
      let jobId = String(bytes: jobSlice, encoding: .utf8), !jobId.isEmpty
    else { return nil }
    return (botId, jobId)
  }

  private func startDrag(from button: TaskClipButton, event: NSEvent) {
    guard canReorder, let bot, !button.jobId.isEmpty else { return }
    let pb = NSPasteboardItem()
    pb.setString(Self.encodeDrag(botId: bot.id, jobId: button.jobId), forType: Self.pasteboardType)
    let item = NSDraggingItem(pasteboardWriter: pb)
    item.setDraggingFrame(button.frame, contents: button.dragSnapshot())
    beginDraggingSession(with: [item], event: event, source: self)
  }

  nonisolated func draggingSession(
    _ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext
  ) -> NSDragOperation {
    context == .withinApplication ? .move : []
  }

  private func resolveDrop(_ sender: NSDraggingInfo) -> (sourceId: String, beforeId: String?, x: CGFloat)? {
    guard canReorder, let bot, !groups.isEmpty, (sender.draggingSource as? TaskLaneDocumentView) === self,
      let raw = sender.draggingPasteboard.string(forType: Self.pasteboardType),
      let drag = Self.decodeDrag(raw), drag.botId == bot.id
    else { return nil }
    let px = convert(sender.draggingLocation, from: nil).x
    var insertIdx = groups.count
    for i in (leftmostIndex(at: px - clipWidth) ?? 0)..<groups.count {
      if px < xs[i] + widths[i] * 0.5 { insertIdx = i; break }
    }
    let beforeId = insertIdx < groups.count ? groups[insertIdx].id : nil
    guard TaskMoveDrop.reordered(order, from: drag.jobId, before: beforeId) != nil else { return nil }
    let ix = insertIdx < groups.count ? xs[insertIdx] - Self.gap * 0.5 : (xs.last! + widths.last!) + Self.gap * 0.5
    return (drag.jobId, beforeId, ix)
  }

  private func autoscroll(atWindowPoint p: NSPoint) {
    guard let scroll = enclosingScrollView else { return }
    let clip = scroll.contentView
    let lx = clip.convert(p, from: nil).x
    let edge: CGFloat = 28
    var dx: CGFloat = 0
    if lx < clip.bounds.minX + edge {
      dx = -ceil(4 + 14 * min(1, max(0, (clip.bounds.minX + edge - lx) / edge)))
    } else if lx > clip.bounds.maxX - edge {
      dx = ceil(4 + 14 * min(1, max(0, (lx - (clip.bounds.maxX - edge)) / edge)))
    }
    guard dx != 0 else { return }
    let maxX = max(0, frame.width - clip.bounds.width)
    let nextX = min(maxX, max(0, clip.bounds.origin.x + dx))
    if abs(nextX - clip.bounds.origin.x) > 0.5 {
      setScrollX(nextX)
      captureAnchor()
      layoutVisible()
    }
  }

  override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation { draggingUpdated(sender) }

  override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
    autoscroll(atWindowPoint: sender.draggingLocation)
    guard let drop = resolveDrop(sender) else {
      indicator.isHidden = true
      return []
    }
    indicator.frame = NSRect(x: drop.x - 1.5, y: 4, width: 3, height: Self.height - 8)
    indicator.isHidden = false
    return .move
  }

  override func draggingExited(_ sender: NSDraggingInfo?) { indicator.isHidden = true }

  override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
    indicator.isHidden = true
    guard let model, let bots, let bot, let drop = resolveDrop(sender) else { return false }
    bots.moveTask(model, bot.id, drop.sourceId, drop.beforeId)
    return true
  }

  override func concludeDragOperation(_ sender: NSDraggingInfo?) { indicator.isHidden = true }
}
