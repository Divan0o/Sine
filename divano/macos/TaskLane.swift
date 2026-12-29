import AppKit
import Combine
import SwiftUI

@MainActor
struct TaskLane: NSViewRepresentable {
  #if SINE_CHECKS
    @MainActor static var cardClicks = 0
  #endif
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
  var trackHeight: CGFloat = WorkbenchLayout.defaultTrackHeight
  var wires: TaskWireController? = nil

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
    let initialHeight = WorkbenchLayout.clampTrackHeight(trackHeight)
    let doc = TaskLaneDocumentView(frame: NSRect(x: 0, y: 0, width: 1, height: initialHeight))
    scroll.documentView = doc
    scroll.contentView.postsBoundsChangedNotifications = true
    scroll.contentView.postsFrameChangedNotifications = true
    context.coordinator.observe(clipView: scroll.contentView, doc: doc)
    context.coordinator.listen(bots.layout.zoom, doc: doc)
    return scroll
  }

  func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
    CGSize(width: proposal.width ?? 1, height: WorkbenchLayout.clampTrackHeight(trackHeight))
  }

  func updateNSView(_ scroll: NSScrollView, context: Context) {
    guard let doc = scroll.documentView as? TaskLaneDocumentView else { return }
    context.coordinator.doc = doc
    context.coordinator.wires = wires
    doc.update(
      model: model, bots: bots, bot: bot, groups: groups, selected: selected,
      clipWidth: clipWidth, canReorder: canReorder, filtering: filtering, more: more,
      tint: NSColor(tint), trackHeight: WorkbenchLayout.clampTrackHeight(trackHeight),
      wires: wires
    )
  }

  static func dismantleNSView(_ scroll: NSScrollView, coordinator: Coordinator) {
    coordinator.stop()
  }

  @MainActor
  final class Coordinator {
    fileprivate weak var doc: TaskLaneDocumentView?
    fileprivate weak var wires: TaskWireController?
    private var densityChange: AnyCancellable?
    fileprivate func listen(_ zoom: ClipDensity, doc: TaskLaneDocumentView) {
      self.doc = doc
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
      if let doc {
        wires?.unregister(botId: doc.wireBotId, lane: doc)
        doc.detach()
      }
      doc = nil
      wires = nil
      TrackShared.removeObservers(&tokens)
      densityChange = nil
    }
  }
}

private enum StripTone {
  static let amber = TrackShared.amber
  static let red = TrackShared.red
  static let mono = NSFont.monospacedSystemFont(ofSize: 11, weight: .semibold)
  static let monoCompact = NSFont.monospacedSystemFont(ofSize: 10, weight: .semibold)
  static let statusFont = NSFont.systemFont(ofSize: 11, weight: .semibold)
  static let statusCompactFont = NSFont.systemFont(ofSize: 10, weight: .semibold)
  static let bodyFont = NSFont.systemFont(ofSize: 12, weight: .regular)
  static let bodySelectedFont = NSFont.systemFont(ofSize: 12, weight: .medium)
  static let bodyCompactFont = NSFont.systemFont(ofSize: 11, weight: .regular)
  static let bodyCompactSelectedFont = NSFont.systemFont(ofSize: 11, weight: .medium)
  static let tailStyle: NSParagraphStyle = {
    let p = NSMutableParagraphStyle()
    p.lineBreakMode = .byTruncatingTail
    return p
  }()
}

@MainActor
private final class DropIndicatorView: NSView {
  var color: NSColor = .controlAccentColor {
    didSet { if !oldValue.isEqual(color) { needsDisplay = true } }
  }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
  override func draw(_ dirtyRect: NSRect) {
    color.setFill()
    NSBezierPath(roundedRect: bounds, xRadius: 1.5, yRadius: 1.5).fill()
  }
}

@MainActor
private protocol TaskClipItem: NSView {
  var jobId: String { get }
  var interaction: TaskClipInteraction { get }
}

@MainActor
private final class TaskClipInteraction {
  var jobId = ""
  var canReorder = false
  var isSelectedClip = false
  var onClick: ((String) -> Void)?
  var onDragStart: ((any TaskClipItem, NSEvent) -> Void)?
  var onKey: ((String, UInt16) -> Void)?
  var onMenu: ((String) -> NSMenu?)?
  private var down: NSEvent?

  static func isMenuKey(_ event: NSEvent) -> Bool {
    event.keyCode == 110
      || (event.modifierFlags.contains(.control) && (event.keyCode == 36 || event.keyCode == 49))
  }

  func mouseDown(_ event: NSEvent, in view: NSView) {
    view.window?.makeFirstResponder(view)
    down = event
  }

  func mouseDragged(_ event: NSEvent, in item: any TaskClipItem) {
    guard let initial = down, canReorder else { return }
    let from = initial.locationInWindow, to = event.locationInWindow
    if hypot(from.x - to.x, from.y - to.y) >= 4 {
      down = nil
      onDragStart?(item, event)
    }
  }

  func mouseUp(_ event: NSEvent, in view: NSView) {
    defer { down = nil }
    guard down != nil, view.bounds.contains(view.convert(event.locationInWindow, from: nil)) else {
      return
    }
    onClick?(jobId)
  }

  func menu() -> NSMenu? { onMenu?(jobId) }

  func showMenu(in view: NSView) -> Bool {
    guard let menu = onMenu?(jobId), let window = view.window else { return false }
    window.makeFirstResponder(view)
    menu.popUp(
      positioning: nil,
      at: NSPoint(x: view.bounds.midX, y: view.bounds.midY),
      in: view
    )
    return true
  }

  func handleKeyDown(_ event: NSEvent, in view: NSView) -> Bool {
    if Self.isMenuKey(event) {
      return showMenu(in: view)
    }
    switch event.keyCode {
    case 123, 124, 115, 119, 36, 76, 49:
      onKey?(jobId, event.keyCode)
      return true
    default:
      return false
    }
  }

  func performPress() -> Bool {
    onClick?(jobId)
    return true
  }

  func applyAccessibility(to view: NSView, id: String, label: String, selected: Bool) {
    view.setAccessibilityElement(true)
    view.setAccessibilityIdentifier("task-\(id)")
    view.setAccessibilityLabel(label)
    view.setAccessibilityValue(selected ? "已选中" : "")
    view.setAccessibilitySelected(selected)
    view.setAccessibilityHelp("打开完整任务和审批记录")
    view.toolTip = "打开完整任务和审批记录"
  }

  func dragSnapshot(of view: NSView) -> NSImage {
    guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
      return NSImage(size: view.bounds.size)
    }
    view.cacheDisplay(in: view.bounds, to: rep)
    let img = NSImage(size: view.bounds.size)
    img.addRepresentation(rep)
    return img
  }
}

@MainActor
private final class ClipOutlineView: NSView {
  var color: NSColor = .controlAccentColor {
    didSet { if !oldValue.isEqual(color) { needsDisplay = true } }
  }
  var lineWidth: CGFloat = 0 {
    didSet { if oldValue != lineWidth { needsDisplay = true } }
  }

  override var isFlipped: Bool { true }

  override init(frame: NSRect) {
    super.init(frame: frame)
    setAccessibilityElement(false)
  }

  required init?(coder: NSCoder) { nil }

  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  override func draw(_ dirtyRect: NSRect) {
    guard lineWidth > 0 else { return }
    let shape = NSBezierPath(
      roundedRect: bounds.insetBy(dx: lineWidth * 0.5, dy: lineWidth * 0.5),
      xRadius: 6, yRadius: 6)
    color.setStroke()
    shape.lineWidth = lineWidth
    shape.stroke()
  }
}

@MainActor
private final class TaskClipButton: NSButton, TaskClipItem {
  let interaction = TaskClipInteraction()
  private var statusLabel = ""
  private var symbolName = ""
  private var statusIcon: NSImage?
  private var shortId = ""
  private var summary = ""
  private var metaColor: NSColor = .secondaryLabelColor
  private var isApproval = false

  var jobId: String { interaction.jobId }
  private var isFocused: Bool { window?.firstResponder === self }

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
    job: SineItem, pending: Bool, alert: String? = nil, projectStage: String? = nil, selected: Bool, tint: NSColor, canReorder: Bool
  ) {
    interaction.canReorder = canReorder
    let status = alert ?? job["status"]
    let approval = pending && status == "needs_approval"
    let meta = projectStage.map { ($0, "square.stack.3d.up", tint) }
      ?? Self.statusMeta(status: status, approval: approval, cardKind: job["cardKind"], tint: tint)
    let nextSummary: String
    if let rawLinks = job.raw["connections"] as? [DeskObject], !rawLinks.isEmpty {
      nextSummary = rawLinks.map {
        let item = SineItem($0)
        return (item.count("input") == 1 ? "← " : "→ ") + item["shortId"]
      }.joined(separator: " ")
    } else {
      nextSummary = job.cardDisplaySummary
    }
    let nextShort = job["shortId"]
    let changed =
      interaction.jobId != job.id || statusLabel != meta.0 || symbolName != meta.1 || shortId != nextShort
      || summary != nextSummary || interaction.isSelectedClip != selected || isApproval != approval
      || !metaColor.isEqual(meta.2)
    guard changed else { return }
    interaction.jobId = job.id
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
    interaction.isSelectedClip = selected
    isApproval = approval
    interaction.applyAccessibility(
      to: self, id: job.id, label: "\(meta.0) \(nextShort) \(nextSummary)", selected: selected)
    cell?.setAccessibilityIdentifier("task-\(job.id)")
    cell?.setAccessibilityValue(selected ? "已选中" : "")
    needsDisplay = true
  }

  private static func statusMeta(
    status: String, approval: Bool, cardKind: String, tint: NSColor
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
    case "waiting":
      if cardKind == "manual" { return ("草稿", "square.and.pencil", tint) }
      if cardKind == "receiver" { return ("待接收", "tray.and.arrow.down", .secondaryLabelColor) }
      return ("等待同步", "circle.dashed", .secondaryLabelColor)
    default: return ("等待同步", "circle.dashed", .secondaryLabelColor)
    }
  }

  override func draw(_ dirtyRect: NSRect) {
    let selected = interaction.isSelectedClip
    let focused = isFocused
    let lineW: CGFloat = (selected || focused) ? 2 : 1
    let shape = NSBezierPath(
      roundedRect: bounds.insetBy(dx: lineW * 0.5, dy: lineW * 0.5), xRadius: 6, yRadius: 6)
    metaColor.withAlphaComponent(selected ? 0.22 : 0.12).setFill()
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
    metaColor.withAlphaComponent(selected ? 1 : (focused || isApproval ? 0.85 : 0.5)).setStroke()
    shape.lineWidth = lineW
    shape.stroke()

    let h = bounds.height
    let compactW = bounds.width <= 104
    let padX: CGFloat = compactW ? 6 : 9
    let iconSize: CGFloat = compactW ? 12 : 13
    let iconGap: CGFloat = 3
    let row1H: CGFloat = compactW ? 14 : 15
    let row2H: CGFloat = compactW ? 15 : 16
    let rowGap = max(2, min(6, (h - row1H - row2H) * 0.28))
    let contentH = row1H + rowGap + row2H
    let row1Y = floor(((h - contentH) * 0.5) * 2) * 0.5
    let iconY = row1Y + (row1H - iconSize) * 0.5
    let row2Y = row1Y + row1H + rowGap

    var tx: CGFloat = padX
    if let statusIcon {
      statusIcon.draw(in: NSRect(x: tx, y: iconY, width: iconSize, height: iconSize))
      tx += iconSize + iconGap
    }
    let idAttrs: [NSAttributedString.Key: Any] = [
      .font: compactW ? StripTone.monoCompact : StripTone.mono,
      .foregroundColor: metaColor,
    ]
    let idSize = (shortId as NSString).size(withAttributes: idAttrs)
    let idGap: CGFloat = compactW ? 3 : 4
    let idX = max(tx + idGap, bounds.width - padX - idSize.width)
    (shortId as NSString).draw(at: NSPoint(x: idX, y: row1Y), withAttributes: idAttrs)

    let statusWidth = max(0, idX - tx - idGap)
    if statusWidth >= 8 {
      let statusAttrs: [NSAttributedString.Key: Any] = [
        .font: compactW ? StripTone.statusCompactFont : StripTone.statusFont,
        .foregroundColor: metaColor,
        .paragraphStyle: StripTone.tailStyle,
      ]
      (statusLabel as NSString).draw(
        in: NSRect(x: tx, y: row1Y, width: statusWidth, height: row1H),
        withAttributes: statusAttrs)
    }

    let bodyFont: NSFont
    if compactW {
      bodyFont = selected ? StripTone.bodyCompactSelectedFont : StripTone.bodyCompactFont
    } else {
      bodyFont = selected ? StripTone.bodySelectedFont : StripTone.bodyFont
    }
    let bodyAttrs: [NSAttributedString.Key: Any] = [
      .font: bodyFont,
      .foregroundColor: NSColor.labelColor,
      .paragraphStyle: StripTone.tailStyle,
    ]
    (summary as NSString).draw(
      in: NSRect(x: padX, y: row2Y, width: max(0, bounds.width - padX * 2), height: row2H),
      withAttributes: bodyAttrs)
  }

  override func becomeFirstResponder() -> Bool {
    let ok = super.becomeFirstResponder()
    if ok { needsDisplay = true }
    return ok
  }

  override func resignFirstResponder() -> Bool {
    let ok = super.resignFirstResponder()
    if ok { needsDisplay = true }
    return ok
  }

  override func mouseDown(with event: NSEvent) { interaction.mouseDown(event, in: self) }
  override func mouseDragged(with event: NSEvent) { interaction.mouseDragged(event, in: self) }
  override func mouseUp(with event: NSEvent) { interaction.mouseUp(event, in: self) }

  override func rightMouseDown(with event: NSEvent) {
    window?.makeFirstResponder(self)
    super.rightMouseDown(with: event)
  }

  override func menu(for event: NSEvent) -> NSMenu? { interaction.menu() }

  override func keyDown(with event: NSEvent) {
    if !interaction.handleKeyDown(event, in: self) {
      super.keyDown(with: event)
    }
  }

  override func accessibilityPerformPress() -> Bool { interaction.performPress() }
  override func accessibilityPerformShowMenu() -> Bool { interaction.showMenu(in: self) }
}

@MainActor
private final class TrialClipGroupView: NSView, TaskClipItem {
  let interaction = TaskClipInteraction()
  private let host: NSHostingView<TrialClips>
  private let outline = ClipOutlineView()
  private var currentLabel = ""
  private var tintColor: NSColor = .controlAccentColor
  private var lastRootKey = ""
  private var lastTrackVersion: UInt64 = .max
  private var measuredWidth: CGFloat?
  private var lastMeasureClipWidth: CGFloat = 0

  var jobId: String { interaction.jobId }
  func fittingContentWidth(for clipWidth: CGFloat) -> CGFloat {
    if let measuredWidth, abs(lastMeasureClipWidth - clipWidth) <= 0.25 {
      return measuredWidth
    }
    let width = ceil(max(clipWidth, host.fittingSize.width))
    measuredWidth = width
    lastMeasureClipWidth = clipWidth
    return width
  }
  private var isFocused: Bool { window?.firstResponder === self }

  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { true }

  init(rootView: TrialClips) {
    host = NSHostingView(rootView: rootView)
    super.init(frame: .zero)
    host.autoresizingMask = [.width, .height]
    outline.autoresizingMask = [.width, .height]
    addSubview(host)
    addSubview(outline)
    setAccessibilityRole(.group)
  }

  required init?(coder: NSCoder) { nil }

  func configure(
    rootView: TrialClips, job: SineItem, children: [SineItem], bot: SineItem,
    trackVersion: UInt64, selected: Bool, tint: NSColor, canReorder: Bool
  ) {
    var key = "\(bot.id)|\(bot["status"])|\(bot["provider"])|\(job.id)|\(job["status"])|\(job["shortId"])|\(job.number("updatedAt"))"
    for child in children {
      key += "|\(child.id):\(child["status"]):\(child["shortId"]):\(child.number("updatedAt"))"
    }
    if lastTrackVersion != trackVersion || lastRootKey != key || !tintColor.isEqual(tint) {
      lastTrackVersion = trackVersion
      lastRootKey = key
      host.rootView = rootView
      measuredWidth = nil
    }
    interaction.canReorder = canReorder
    let nextShort = job["shortId"]
    let label = nextShort.isEmpty ? "行为对照" : "行为对照 \(nextShort)"
    let changed =
      interaction.jobId != job.id || currentLabel != label
      || interaction.isSelectedClip != selected || !tintColor.isEqual(tint)
    guard changed else { return }
    interaction.jobId = job.id
    currentLabel = label
    interaction.isSelectedClip = selected
    tintColor = tint
    interaction.applyAccessibility(to: self, id: job.id, label: label, selected: selected)
    refreshOutline()
  }

  private func refreshOutline() {
    let focused = isFocused
    let selected = interaction.isSelectedClip
    outline.lineWidth = (selected || focused) ? 2 : 0
    outline.color = tintColor.withAlphaComponent(selected ? 1 : 0.85)
  }

  override func layout() {
    super.layout()
    host.frame = bounds
    outline.frame = bounds
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard !isHidden, alphaValue > 0, bounds.contains(convert(point, from: superview)) else {
      return nil
    }
    // Leave the child buttons with SwiftUI so hit testing, VoiceOver and
    // keyboard activation share the same action. The header drags the group.
    let local = convert(point, from: superview)
    if local.y > bounds.midY, NSApp.currentEvent?.type != .rightMouseDown,
       NSApp.currentEvent?.modifierFlags.contains(.control) != true {
      return super.hitTest(point)
    }
    return self
  }

  override func becomeFirstResponder() -> Bool {
    let ok = super.becomeFirstResponder()
    if ok { refreshOutline() }
    return ok
  }

  override func resignFirstResponder() -> Bool {
    let ok = super.resignFirstResponder()
    if ok { refreshOutline() }
    return ok
  }

  override func mouseDown(with event: NSEvent) { interaction.mouseDown(event, in: self) }
  override func mouseDragged(with event: NSEvent) { interaction.mouseDragged(event, in: self) }

  override func mouseUp(with event: NSEvent) { interaction.mouseUp(event, in:self) }

  override func rightMouseDown(with event: NSEvent) {
    window?.makeFirstResponder(self)
    super.rightMouseDown(with: event)
  }

  override func menu(for event: NSEvent) -> NSMenu? { interaction.menu() }

  override func keyDown(with event: NSEvent) {
    if !interaction.handleKeyDown(event, in: self) {
      super.keyDown(with: event)
    }
  }

  override func accessibilityChildren() -> [Any]? { host.accessibilityChildren() }
  override func accessibilityPerformPress() -> Bool { interaction.performPress() }
  override func accessibilityPerformShowMenu() -> Bool { interaction.showMenu(in: self) }
}

private final class LaneMenu: NSMenu {
  var epoch: UInt64?
}

private final class MovePayload {
  let sourceId: String
  let beforeId: String?
  let botId: String
  let revision: Int?
  init(_ sourceId: String, _ beforeId: String?, botId: String, revision: Int?) {
    self.botId = botId
    self.revision = revision
    self.sourceId = sourceId
    self.beforeId = beforeId
  }
}

@MainActor
private final class TaskLaneDocumentView: NSView, NSDraggingSource, TaskWireLaneProviding {
  static let height: CGFloat = 60
  private static let gap: CGFloat = 8
  private static let padX: CGFloat = 8
  private static let endZone: CGFloat = 24
  private static let portHitOutset: CGFloat = 8
  private static let portFrameSize = NSSize(width: 14, height: 18)
  private static let maxButtonPoolSize = 24
  static let pasteboardType = NSPasteboard.PasteboardType("com.divano.sine.task-strip-drag")

  private var model: SineSession?
  private var bots: BotSlice?
  private var bot: SineItem?
  private weak var wireController: TaskWireController?
  private var groups: [BotStudio.GroupedClip] = []
  private var order: [String] = []
  private var selected = ""
  private var clipWidth: CGFloat = 155
  private var trackHeight: CGFloat = WorkbenchLayout.defaultTrackHeight
  private var canReorder = false
  private var filtering = false
  private var more = false
  private var tintColor: NSColor = .controlAccentColor

  private var hoveredJobId: String?
  private var dragSourceJobId: String?
  private var dragTargetJobId: String?
  private var isCardDragging = false
  private var hoverTrackingArea: NSTrackingArea?
  private var resignObservers: [NSObjectProtocol] = []
  private var lastViewportSize: NSSize = .zero
  private var wantedButtons = Set<String>()
  private var wantedTrials = Set<String>()

  private var cardHeight: CGFloat { WorkbenchLayout.cardHeight(for: trackHeight) }
  private var cardY: CGFloat { WorkbenchLayout.cardY(for: trackHeight) }

  private var xs: [CGFloat] = []
  private var widths: [CGFloat] = []
  private var totalWidth: CGFloat = 0
  private var idToIndex: [String: Int] = [:]
  private var taskToGroupId: [String: String] = [:]
  private var trialWidths: [String: CGFloat] = [:]

  private var anchorId: String?
  private var anchorOffset: CGFloat = 0
  private var isAdjustingScroll = false
  private var requestedMoreKey: String?
  private var pendingFocusId: String?
  private var isRelayoutingTrials = false

  private var buttonPool: [TaskClipButton] = []
  private var activeButtons: [String: TaskClipButton] = [:]
  private var activeTrials: [String: TrialClipGroupView] = [:]
  private let indicator = DropIndicatorView()
  private let hoverInPort = TaskWirePortView(kind: .input)
  private let hoverOutPort = TaskWirePortView(kind: .output)
  private let selectedInPort = TaskWirePortView(kind: .input)
  private let selectedOutPort = TaskWirePortView(kind: .output)

  var wireBotId: String { bot?.id ?? "" }

  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { true }

  override init(frame: NSRect) {
    super.init(frame: frame)
    registerForDraggedTypes([Self.pasteboardType])
    indicator.isHidden = true
    addSubview(indicator)
    for port in [hoverInPort, hoverOutPort, selectedInPort, selectedOutPort] {
      port.isHidden = true
      addSubview(port, positioned: .below, relativeTo: indicator)
    }
  }

  required init?(coder: NSCoder) { nil }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let hoverTrackingArea { removeTrackingArea(hoverTrackingArea) }
    let area = NSTrackingArea(
      rect: bounds,
      options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
      owner: self,
      userInfo: nil
    )
    addTrackingArea(area)
    hoverTrackingArea = area
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    TrackShared.removeObservers(&resignObservers)
    if let window {
      resignObservers = TrackShared.observeResign(for: window) { [weak self] in
        self?.clearHoverOnBlur()
      }
      if !wireBotId.isEmpty {
        wireController?.register(lane: self)
      }
    } else {
      clearHoverOnBlur()
    }
  }

  private func clearHoverOnBlur() {
    if hoveredJobId != nil && dragSourceJobId == nil {
      hoveredJobId = nil
      syncPorts()
      wireController?.setHoveredJob(nil)
    }
  }

  func detach() {
    TrackShared.removeObservers(&resignObservers)
    if let hoverTrackingArea {
      removeTrackingArea(hoverTrackingArea)
      self.hoverTrackingArea = nil
    }
    for btn in activeButtons.values { btn.removeFromSuperview() }
    activeButtons.removeAll()
    for trial in activeTrials.values { trial.removeFromSuperview() }
    activeTrials.removeAll()
    buttonPool.removeAll()
    trialWidths.removeAll()
    wantedButtons.removeAll()
    wantedTrials.removeAll()
    groups.removeAll()
    order.removeAll()
    xs.removeAll()
    widths.removeAll()
    idToIndex.removeAll()
    taskToGroupId.removeAll()
    hoveredJobId = nil
    dragSourceJobId = nil
    dragTargetJobId = nil
    model = nil
    bots = nil
    bot = nil
    wireController = nil
  }

  override func mouseDown(with event: NSEvent) {
    guard wireController?.covered != true else { return }
    if event.buttonNumber == 0 && event.clickCount == 2 {
      let local = convert(event.locationInWindow, from: nil)
      if cardId(atLocalPoint: local, portMargin: Self.portHitOutset) == nil,
        let model, let bots, let bot {
        bots.beginCreateCard(model, botId: bot.id)
        return
      }
    }
    super.mouseDown(with: event)
  }

  override func menu(for event: NSEvent) -> NSMenu? {
    guard wireController?.covered != true else { return nil }
    let local = convert(event.locationInWindow, from: nil)
    guard cardId(atLocalPoint: local, portMargin: 0) == nil, let bot else {
      return super.menu(for: event)
    }
    let menu = LaneMenu()
    menu.epoch = wireController?.interactionEpoch
    menu.autoenablesItems = false
    menu.addItem(createItem(bot))
    if !BotChoice.providers.contains(bot["provider"]) {
      let history = NSMenuItem(title: "历史与清理…", action: #selector(performOpenHistory(_:)), keyEquivalent: "")
      history.identifier = .init("track.history")
      history.representedObject = bot.id
      history.target = self
      history.image = NSImage(systemSymbolName: "clock.arrow.circlepath", accessibilityDescription: nil)
      menu.addItem(history)
    }
    return menu
  }

  private func createItem(_ bot: SineItem) -> NSMenuItem {
    let item = NSMenuItem(title:CardDraftChoice.creationTitle(bot), action:#selector(performCreateCard(_:)), keyEquivalent:"")
    item.identifier = .init("card.create")
    item.target = self
    item.representedObject = bot.id
    item.toolTip = CardDraftChoice.creationHint(bot)
    item.image = NSImage(systemSymbolName:"plus.square", accessibilityDescription:nil)
    item.isEnabled = CardDraftChoice.isEligibleBot(bot)
    return item
  }

  private func currentMenu(_ sender:NSMenuItem) -> Bool {
    guard let menu = sender.menu as? LaneMenu, menu.epoch == wireController?.interactionEpoch,
      wireController?.covered != true else { bots?.staleMenu(); return false }
    return true
  }

  @objc private func performCreateCard(_ sender: NSMenuItem) {
    guard currentMenu(sender), let model, let bots, let bot,
          sender.representedObject as? String == bot.id, CardDraftChoice.isEligibleBot(bot)
    else { bots?.staleMenu(); return }
    bots.beginCreateCard(model, botId: bot.id)
  }

  @objc private func performOpenHistory(_ sender: NSMenuItem) {
    guard currentMenu(sender), let bot, sender.representedObject as? String == bot.id,
      !BotChoice.providers.contains(bot["provider"]) else { bots?.staleMenu(); return }
    bots?.settingsPage = "历史记录"
  }

  @objc private func performEditCard(_ sender: NSMenuItem) {
    guard let bots, let card = sender.representedObject as? (String,Int), let bot,
      CardDraftChoice.isEligibleBot(bot), currentMenu(sender),
      let group = groups.first(where: { $0.id == card.0 }), group.job.cardVersionInt == card.1
    else { bots?.staleMenu(); return }
    bots.beginEditCard(group.job)
  }

  override func mouseMoved(with event: NSEvent) {
    guard wireController?.covered != true else { return }
    let local = convert(event.locationInWindow, from: nil)
    let hit = cardId(atLocalPoint: local, portMargin: Self.portHitOutset)
    if hoveredJobId != hit {
      hoveredJobId = hit
      syncPorts()
      wireController?.setHoveredJob(hit)
    }
    super.mouseMoved(with: event)
  }

  override func mouseExited(with event: NSEvent) {
    clearHoverOnBlur()
    super.mouseExited(with: event)
  }

  private func cardId(atLocalPoint p: NSPoint, portMargin: CGFloat) -> String? {
    for (id, btn) in activeButtons where btn.frame.contains(p) { return id }
    for (id, trial) in activeTrials where trial.frame.contains(p) { return id }
    guard portMargin > 0 else { return nil }
    var best: (id: String, dist: CGFloat)?
    func consider(_ id: String, _ frame: NSRect) {
      guard frame.insetBy(dx: -portMargin, dy: 0).contains(p) else { return }
      let dx = max(0, max(frame.minX - p.x, p.x - frame.maxX))
      if best == nil || dx < best!.dist || (dx == best!.dist && id < best!.id) {
        best = (id, dx)
      }
    }
    for (id, btn) in activeButtons { consider(id, btn.frame) }
    for (id, trial) in activeTrials { consider(id, trial.frame) }
    return best?.id
  }

  func wireCoverageChanged() {
    hoveredJobId = nil
    syncPorts()
  }

  private func syncPorts() {
    guard wireController?.covered != true, let bot, !isCardDragging else {
      for p in [hoverInPort, hoverOutPort, selectedInPort, selectedOutPort] where !p.isHidden {
        p.isHidden = true
        p.isHovered = false
        if p.kind == .output { window?.invalidateCursorRects(for: p) }
      }
      return
    }
    let selectedGid = selected.isEmpty ? nil : groupId(for: selected)
    let primaryId: String? = selectedGid ?? dragTargetJobId
    let secondaryId: String?
    if let target = dragTargetJobId, target != primaryId {
      secondaryId = target
    } else if dragSourceJobId != nil {
      secondaryId = (dragSourceJobId != primaryId) ? dragSourceJobId : nil
    } else if let hovered = hoveredJobId, hovered != primaryId {
      secondaryId = hovered
    } else {
      secondaryId = nil
    }

    configurePortPair(
      inPort: selectedInPort, outPort: selectedOutPort,
      jobId: primaryId, botId: bot.id,
      highlightIn: primaryId != nil && primaryId == dragTargetJobId
    )
    configurePortPair(
      inPort: hoverInPort, outPort: hoverOutPort,
      jobId: secondaryId, botId: bot.id,
      highlightIn: secondaryId != nil && secondaryId == dragTargetJobId
    )
  }

  private func configurePortPair(
    inPort: TaskWirePortView,
    outPort: TaskWirePortView,
    jobId: String?,
    botId: String,
    highlightIn: Bool
  ) {
    guard let jobId, !jobId.isEmpty, let view = itemView(for: jobId), view.superview === self else {
      if !inPort.isHidden {
        inPort.isHidden = true
        inPort.isHovered = false
      }
      if !outPort.isHidden {
        outPort.isHidden = true
        outPort.isHovered = false
        window?.invalidateCursorRects(for: outPort)
      }
      return
    }
    let r = view.frame
    let sz = Self.portFrameSize
    let inFrame = NSRect(x: r.minX - sz.width * 0.5, y: r.midY - sz.height * 0.5, width: sz.width, height: sz.height)
    let outFrame = NSRect(x: r.maxX - sz.width * 0.5, y: r.midY - sz.height * 0.5, width: sz.width, height: sz.height)
    let connected = wireController?.isJobConnected(jobId) == true

    if inPort.jobId != jobId { inPort.isHovered = false }
    inPort.jobId = jobId
    inPort.botId = botId
    inPort.tintColor = tintColor
    inPort.wireController = wireController
    inPort.isConnected = connected
    inPort.isHighlighted = highlightIn
    if inPort.frame != inFrame { inPort.frame = inFrame }
    if inPort.isHidden { inPort.isHidden = false }

    let outMoved = outPort.frame != outFrame
    if outPort.jobId != jobId { outPort.isHovered = false }
    outPort.jobId = jobId
    outPort.botId = botId
    outPort.tintColor = tintColor
    outPort.wireController = wireController
    outPort.isConnected = connected
    outPort.isDraggingSource = (dragSourceJobId == jobId)
    let hideOut = (dragSourceJobId != nil && dragSourceJobId != jobId)
    if outMoved { outPort.frame = outFrame }
    if outPort.isHidden != hideOut {
      outPort.isHidden = hideOut
      if hideOut { outPort.isHovered = false }
      window?.invalidateCursorRects(for: outPort)
    } else if outMoved && !hideOut {
      window?.invalidateCursorRects(for: outPort)
    }
  }

  // MARK: - TaskWireLaneProviding

  var mountedWireCards: [String] { Array(activeButtons.keys) + Array(activeTrials.keys) }

  func wireCardWindowRect(for jobId: String) -> NSRect? {
    guard let gid = groupId(for: jobId), let view = itemView(for: gid), view.superview === self else {
      return nil
    }
    return view.convert(view.bounds, to: nil)
  }

  func wireOffscreenSide(for jobId: String) -> TaskWireOffscreenSide? {
    guard let scroll = enclosingScrollView, let gid = groupId(for: jobId), let idx = idToIndex[gid] else {
      return nil
    }
    let vis = scroll.contentView.bounds
    let left = xs[idx], right = left + widths[idx]
    if right < vis.minX { return .left }
    if left > vis.maxX { return .right }
    return nil
  }

  func wireHitCard(atWindowPoint point: NSPoint) -> String? {
    guard window != nil else { return nil }
    let local = convert(point, from: nil)
    return cardId(atLocalPoint: local, portMargin: 0)
  }

  func wireHitPort(atWindowPoint point: NSPoint) -> Bool {
    guard window != nil, !isCardDragging else { return false }
    for port in [hoverOutPort, selectedOutPort] where !port.isHidden && port.alphaValue > 0 {
      let local = port.convert(point, from: nil)
      if port.bounds.contains(local) { return true }
    }
    return false
  }

  func wireLaneWindowRect() -> NSRect? {
    guard let scroll = enclosingScrollView, window != nil else { return nil }
    let clip = scroll.contentView
    return clip.convert(clip.bounds, to: nil)
  }

  func wireScrollHorizontallyIfNeeded(atWindowPoint point: NSPoint) -> Bool {
    guard let scroll = enclosingScrollView else { return false }
    let clip = scroll.contentView
    let clipRectWin = clip.convert(clip.bounds, to: nil)
    guard point.y >= clipRectWin.minY - 8 && point.y <= clipRectWin.maxY + 8 else { return false }
    let lx = clip.convert(point, from: nil).x
    let dx = TrackShared.edgeScrollDelta(
      value: lx,
      minBound: clip.bounds.minX,
      maxBound: clip.bounds.maxX,
      edge: 28,
      outsideAllowance: 6,
      baseSpeed: 4,
      extraSpeed: 12
    )
    guard dx != 0 else { return false }
    let maxX = max(0, frame.width - clip.bounds.width)
    let nextX = min(maxX, max(0, clip.bounds.origin.x + dx))
    guard abs(nextX - clip.bounds.origin.x) > 0.5 else { return false }
    setScrollX(nextX)
    captureAnchor()
    layoutVisible()
    return true
  }

  func wireDragDidChange(sourceJobId: String?, targetJobId: String?, targetBotId: String?) {
    guard dragSourceJobId != sourceJobId || dragTargetJobId != targetJobId else { return }
    dragSourceJobId = sourceJobId
    dragTargetJobId = targetJobId
    syncPorts()
  }

  private static func groupsLayoutMatch(_ a: [BotStudio.GroupedClip], _ b: [BotStudio.GroupedClip]) -> Bool {
    guard a.count == b.count else { return false }
    for i in 0..<a.count {
      let x = a[i], y = b[i]
      if x.id != y.id || x.children.count != y.children.count { return false }
      for j in 0..<x.children.count where x.children[j].id != y.children[j].id { return false }
    }
    return true
  }

  func update(
    model: SineSession, bots: BotSlice, bot: SineItem, groups: [BotStudio.GroupedClip],
    selected: String, clipWidth: CGFloat, canReorder: Bool, filtering: Bool, more: Bool,
    tint: NSColor, trackHeight: CGFloat = WorkbenchLayout.defaultTrackHeight,
    wires: TaskWireController? = nil
  ) {
    let clampedHeight = WorkbenchLayout.clampTrackHeight(trackHeight)
    let oldBotId = self.bot?.id ?? ""
    let botChanged = oldBotId != bot.id
    let controllerChanged = self.wireController !== wires
    let heightChanged = abs(self.trackHeight - clampedHeight) > 0.25
    let clipWidthChanged = abs(self.clipWidth - clipWidth) > 0.25
    let canReorderChanged = self.canReorder != canReorder
    let layoutChanged = botChanged || heightChanged || clipWidthChanged || canReorderChanged
      || !Self.groupsLayoutMatch(self.groups, groups)
    // A long-range selection can arrive several pages before its clip.
    let selectedChanged = self.selected != selected || (!selected.isEmpty && groupId(for:selected) == nil)
    if !botChanged && (anchorId == nil || heightChanged) && !self.groups.isEmpty { captureAnchor() }
    if botChanged || controllerChanged {
      if !oldBotId.isEmpty {
        self.wireController?.unregister(botId: oldBotId, lane: self)
      }
    }
    if botChanged {
      anchorId = nil
      anchorOffset = 0
      requestedMoreKey = nil
      if hoveredJobId != nil {
        hoveredJobId = nil
        wireController?.setHoveredJob(nil)
      }
      dragSourceJobId = nil
      dragTargetJobId = nil
      trialWidths.removeAll()
      activeTrials.values.forEach { $0.removeFromSuperview() }
      activeTrials.removeAll()
    }
    self.model = model
    self.bots = bots
    self.bot = bot
    self.wireController = wires
    self.groups = groups
    if layoutChanged {
      self.order = groups.map(\.id)
    }
    self.selected = selected
    self.clipWidth = clipWidth
    self.trackHeight = clampedHeight
    self.canReorder = canReorder
    self.filtering = filtering
    self.more = more
    if !self.tintColor.isEqual(tint) {
      self.tintColor = tint
    }
    indicator.color = tint
    if !more { requestedMoreKey = nil }

    if layoutChanged {
      recomputeLayout()
      restoreAnchor(reset: botChanged)
    }
    if (selectedChanged || botChanged) && !selected.isEmpty { scrollIntoView(selected) }
    let didChangeVisible = layoutVisible()
    if (botChanged || controllerChanged), let wires, !bot.id.isEmpty {
      wires.register(lane: self)
    } else if didChangeVisible || selectedChanged || layoutChanged {
      wireController?.scheduleRefresh()
    }
    if let fid = pendingFocusId, let view = itemView(for: fid) {
      pendingFocusId = nil
      window?.makeFirstResponder(view)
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
    taskToGroupId.removeAll(keepingCapacity: true)
    for (i, g) in groups.enumerated() {
      let w = g.children.isEmpty ? clipWidth : (trialWidths[g.id] ?? clipWidth)
      xs.append(x)
      widths.append(w)
      idToIndex[g.id] = i
      for child in g.children { taskToGroupId[child.id] = g.id }
      x += w + Self.gap
    }
    let trailing: CGFloat = groups.isEmpty ? Self.padX : (canReorder ? Self.endZone : 0) + Self.padX - Self.gap
    totalWidth = max(x + trailing, Self.padX * 2)
    if trialWidths.count > max(32, groups.count) {
      trialWidths = trialWidths.filter { idToIndex[$0.key] != nil }
    }
    let clipW = enclosingScrollView?.contentView.bounds.width ?? 0
    let targetW = max(totalWidth, clipW)
    if abs(frame.width - targetW) > 0.5 || abs(frame.height - trackHeight) > 0.5 {
      setFrameSize(NSSize(width: targetW, height: trackHeight))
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

  private func groupId(for taskId: String) -> String? {
    if idToIndex[taskId] != nil { return taskId }
    return taskToGroupId[taskId]
  }

  private func itemView(for id: String) -> (any TaskClipItem)? {
    if let btn = activeButtons[id] { return btn }
    return activeTrials[id]
  }

  private func scrollIntoView(_ id: String) {
    guard let scroll = enclosingScrollView,
      let gid = groupId(for: id), let idx = idToIndex[gid]
    else { return }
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
    wireController?.scheduleRefresh()
  }

  func viewportDidResize() {
    let clipSize = enclosingScrollView?.contentView.bounds.size ?? .zero
    let targetW = max(totalWidth, clipSize.width)
    let frameNeedsResize = abs(frame.width - targetW) > 0.5 || abs(frame.height - trackHeight) > 0.5
    if !frameNeedsResize && clipSize == lastViewportSize { return }
    lastViewportSize = clipSize
    if frameNeedsResize {
      setFrameSize(NSSize(width: targetW, height: trackHeight))
    }
    restoreAnchor(reset: false)
    layoutVisible()
    wireController?.scheduleRefresh()
  }

  @discardableResult
  private func layoutVisible() -> Bool {
    guard let scroll = enclosingScrollView, let model, let bots, let bot else { return false }
    let vis = scroll.contentView.bounds
    lastViewportSize = vis.size
    let start = leftmostIndex(at: vis.minX - clipWidth) ?? groups.count
    var end = start
    while end < groups.count && xs[end] <= vis.maxX + clipWidth { end += 1 }

    wantedButtons.removeAll(keepingCapacity: true)
    wantedTrials.removeAll(keepingCapacity: true)
    for i in start..<end {
      let g = groups[i]
      if g.children.isEmpty { wantedButtons.insert(g.id) } else { wantedTrials.insert(g.id) }
    }

    var changedGeometry = false
    for (id, btn) in activeButtons where !wantedButtons.contains(id) {
      btn.removeFromSuperview()
      if buttonPool.count < Self.maxButtonPoolSize {
        buttonPool.append(btn)
      }
      activeButtons.removeValue(forKey: id)
      changedGeometry = true
    }
    for (id, host) in activeTrials where !wantedTrials.contains(id) {
      host.removeFromSuperview()
      activeTrials.removeValue(forKey: id)
      changedGeometry = true
    }

    let cy = cardY
    let ch = cardHeight
    var trialResized = false
    for i in start..<end {
      let g = groups[i]
      let f = NSRect(x: xs[i], y: cy, width: widths[i], height: ch)
      if g.children.isEmpty {
        let btn = activeButtons[g.id] ?? dequeueButton()
        if btn.superview !== self {
          addSubview(btn, positioned: .below, relativeTo: hoverInPort)
          changedGeometry = true
        }
        let sizeChanged = abs(btn.frame.width - f.width) > 0.25 || abs(btn.frame.height - f.height) > 0.25
        if btn.frame != f {
          btn.frame = f
          changedGeometry = true
        }
        btn.configure(
          job: g.job, pending: bots.needsAttention(g.id), alert: bots.cardAlerts[g.id], projectStage: bots.projectStages[g.id], selected: selected == g.id,
          tint: tintColor, canReorder: canReorder)
        if sizeChanged { btn.needsDisplay = true }
        activeButtons[g.id] = btn
      } else {
        let root = TrialClips(model: model, bots: bots, bot: bot, root: g.job, children: g.children)
        let groupView: TrialClipGroupView
        if let existing = activeTrials[g.id] {
          groupView = existing
        } else {
          groupView = TrialClipGroupView(rootView: root)
          bindItem(groupView)
          activeTrials[g.id] = groupView
          addSubview(groupView, positioned: .below, relativeTo: hoverInPort)
          changedGeometry = true
        }
        let isSelected = selected == g.id || taskToGroupId[selected] == g.id
        groupView.configure(
          rootView: root, job: g.job, children: g.children, bot: bot,
          trackVersion: bots.trackVersion, selected: isSelected, tint: tintColor, canReorder: canReorder)
        let measured = groupView.fittingContentWidth(for: clipWidth)
        if abs((trialWidths[g.id] ?? clipWidth) - measured) > 1 {
          trialWidths[g.id] = measured
          trialResized = true
        }
        let tf = NSRect(x: xs[i], y: cy, width: measured, height: ch)
        if groupView.frame != tf {
          groupView.frame = tf
          changedGeometry = true
        }
      }
    }

    if trialResized && !isRelayoutingTrials {
      isRelayoutingTrials = true
      recomputeLayout()
      restoreAnchor(reset: false)
      let nested = layoutVisible()
      isRelayoutingTrials = false
      return changedGeometry || nested
    }

    if let hovered = hoveredJobId, idToIndex[hovered] == nil {
      hoveredJobId = nil
      wireController?.setHoveredJob(nil)
    }
    syncPorts()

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
    return changedGeometry
  }

  private func bindItem(_ item: any TaskClipItem) {
    item.interaction.onClick = { [weak self] id in
      guard let self, self.wireController?.covered != true, let model = self.model, let bots = self.bots else { return }
      #if SINE_CHECKS
        TaskLane.cardClicks += 1
      #endif
      bots.openClip(model, id)
    }
    item.interaction.onDragStart = { [weak self] source, event in
      self?.startDrag(from: source, event: event)
    }
    item.interaction.onKey = { [weak self] id, code in self?.handleKey(from: id, keyCode: code) }
    item.interaction.onMenu = { [weak self] id in self?.makeMenu(for: id) }
  }

  private func dequeueButton() -> TaskClipButton {
    let btn = buttonPool.popLast() ?? TaskClipButton()
    bindItem(btn)
    return btn
  }

  override func keyDown(with event: NSEvent) {
    if TaskClipInteraction.isMenuKey(event),
      let gid = groupId(for: selected), let item = itemView(for: gid),
      item.interaction.showMenu(in: item)
    {
      return
    }
    switch event.keyCode {
    case 123, 124, 115, 119, 36, 76, 49: handleKey(from: selected, keyCode: event.keyCode)
    default: super.keyDown(with: event)
    }
  }

  private func handleKey(from currentId: String, keyCode: UInt16) {
    guard wireController?.covered != true else { return }
    guard !groups.isEmpty, let model, let bots else { return }
    let idx = groupId(for: currentId).flatMap { idToIndex[$0] } ?? 0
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
    if let view = itemView(for: nextId) {
      pendingFocusId = nil
      window?.makeFirstResponder(view)
    }
    bots.openClip(model, nextId)
  }

  private func makeMenu(for jobId: String) -> NSMenu? {
    guard wireController?.covered != true, let idx = idToIndex[jobId], groups.indices.contains(idx) else { return nil }
    let menu = LaneMenu()
    menu.epoch = wireController?.interactionEpoch
    menu.autoenablesItems = false
    let epoch = menu.epoch
    func add(_ id:String, _ title: String, _ symbol: String, before: String?) {
      let item = NSMenuItem(title: title, action: #selector(performMenuMove(_:)), keyEquivalent: "")
      item.target = self
      item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
      let owner = bot?.id ?? ""
      item.identifier = NSUserInterfaceItemIdentifier("card." + id)
      item.representedObject = MovePayload(jobId, before, botId:owner, revision:bots?.browser.lanes[owner]?.revision)
      item.isEnabled = canReorder && TaskMoveDrop.reordered(order, from: jobId, before: before) != nil
      if !item.isEnabled { item.toolTip = canReorder ? "没有可移动的相邻位置，请核对分页。" : "当前视图无法排序。" }
      menu.addItem(item)
    }
    let owner = bot?.id
    let cardVersion = groups[idx].job.cardVersionInt
    let concrete = bots?.executionId(for: jobId)
    func action(_ id: String, _ title: String, _ symbol: String,
                _ execute: @escaping (BotSlice, SineSession) -> Void) {
      let item = WorkbenchMenuItem(title:title) { [weak self] in
        guard let self, let bots = self.bots, let model = self.model,
              self.wireController?.covered != true, self.wireController?.interactionEpoch == epoch
        else { self?.bots?.staleMenu(); return }
        guard owner == self.bot?.id, let index = self.idToIndex[jobId],
              self.groups[index].job.cardVersionInt == cardVersion,
              bots.executionId(for: jobId) == concrete
        else { bots.staleMenu(); return }
        execute(bots,model)
      }
      item.identifier = .init("card." + id)
      item.image = NSImage(systemSymbolName:symbol, accessibilityDescription:nil)
      menu.addItem(item)
    }
    action("open", "打开对话", "bubble.left") { bots,model in bots.openClip(model, jobId) }
    if groups[idx].job["trialId"].isEmpty {
      action("routes", "连线与轮次…", "point.3.connected.trianglepath.dotted") { bots,model in
        bots.connect(model, sourceId:jobId, targetId:"", targetBot:"")
      }
    }
    action("copy","复制任务卡 ID","doc.on.doc") { _,_ in
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(jobId, forType:.string)
    }
    menu.addItem(.separator())
    add("left","向左移", "arrow.left", before: idx > 0 ? order[idx - 1] : jobId)
    let rightBefore: String? = idx + 2 < order.count ? order[idx + 2] : nil
    // nil is an absolute end-of-track operation. Never infer the adjacent
    // position past the last loaded clip while another page remains.
    let canStepRight = idx + 1 < order.count && (!more || rightBefore != nil)
    add("right","向右移", "arrow.right", before: canStepRight ? rightBefore : jobId)
    add("end","移到末尾", "arrow.right.to.line", before: nil)
    if let bot {
      menu.addItem(.separator())
      if let group = groups.first(where: { $0.id == jobId }),
        group.job.isIndependentCard,
        group.job.cardVersionInt != nil,
        CardDraftChoice.isEligibleBot(bot) {
        let edit = NSMenuItem(title: "编辑标题与目标…", action: #selector(performEditCard(_:)), keyEquivalent: "")
        edit.target = self
        edit.image = NSImage(systemSymbolName: "pencil", accessibilityDescription: nil)
        edit.identifier = .init("card.edit")
        edit.representedObject = (jobId, group.job.cardVersionInt ?? -1)
        menu.addItem(edit)
      }
      menu.addItem(createItem(bot))
    }
    return menu
  }

  @objc func performMenuMove(_ sender: NSMenuItem) {
    guard canReorder, let model, let bots, let bot,
      let p = sender.representedObject as? MovePayload,
      currentMenu(sender), p.botId == bot.id, p.revision != nil,
      p.revision == bots.browser.lanes[bot.id]?.revision, idToIndex[p.sourceId] != nil,
      TaskMoveDrop.reordered(order, from: p.sourceId, before: p.beforeId) != nil
    else { bots?.staleMenu(); return }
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

  private func startDrag(from source: any TaskClipItem, event: NSEvent) {
    guard wireController?.covered != true, canReorder, let bot, !source.jobId.isEmpty, idToIndex[source.jobId] != nil else { return }
    isCardDragging = true
    syncPorts()
    let pb = NSPasteboardItem()
    pb.setString(Self.encodeDrag(botId: bot.id, jobId: source.jobId), forType: Self.pasteboardType)
    let item = NSDraggingItem(pasteboardWriter: pb)
    item.setDraggingFrame(source.frame, contents: source.interaction.dragSnapshot(of: source))
    beginDraggingSession(with: [item], event: event, source: self)
  }

  nonisolated func draggingSession(
    _ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext
  ) -> NSDragOperation {
    context == .withinApplication ? .move : []
  }

  nonisolated func draggingSession(
    _ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation
  ) {
    Task { @MainActor [weak self] in
      guard let self else { return }
      self.isCardDragging = false
      self.syncPorts()
      self.wireController?.scheduleRefresh()
    }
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
    guard beforeId != nil || !more, idToIndex[drag.jobId] != nil,
      TaskMoveDrop.reordered(order, from: drag.jobId, before: beforeId) != nil
    else { return nil }
    let ix = insertIdx < groups.count ? xs[insertIdx] - Self.gap * 0.5 : (xs.last! + widths.last!) + Self.gap * 0.5
    return (drag.jobId, beforeId, ix)
  }

  private func autoscroll(atWindowPoint p: NSPoint) {
    guard let scroll = enclosingScrollView else { return }
    let clip = scroll.contentView
    let lx = clip.convert(p, from: nil).x
    let dx = TrackShared.edgeScrollDelta(
      value: lx,
      minBound: clip.bounds.minX,
      maxBound: clip.bounds.maxX,
      edge: 28,
      outsideAllowance: 8,
      baseSpeed: 4,
      extraSpeed: 14
    )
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
    indicator.frame = NSRect(x: drop.x - 1.5, y: cardY, width: 3, height: cardHeight)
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

#if SINE_CHECKS
extension TaskLane {
  // Exercise the actual recycled card and port ordering at each density.
  static func checkPortHits(model: SineSession, bots: BotSlice, bot: SineItem, job: SineItem) {
    let scroll = NSScrollView(frame: NSRect(x:0,y:0,width:600,height:150))
    let lane = TaskLaneDocumentView(frame:scroll.bounds)
    scroll.documentView = lane
    for width: CGFloat in [90, 155, 235] {
      lane.update(model:model, bots:bots, bot:bot, groups:BotStudio.clipGroups([job]),
                  selected:job.id, clipWidth:width, canReorder:true, filtering:false,
                  more:false, tint:.labelColor)
      lane.viewportDidResize()
      let port = lane.subviews.compactMap { $0 as? TaskWirePortView }
        .first { $0.kind == .output && !$0.isHidden }!
      func hit(_ dx: CGFloat) -> NSView? {
        let local = NSPoint(x:port.frame.midX + dx, y:port.frame.midY)
        return lane.hitTest(lane.convert(local, to:lane.superview))
      }
      for dx: CGFloat in [-6,-3,0,3,6] { precondition(hit(dx) === port) }
      precondition(hit(-22) is TaskClipButton)
    }
    print("PASS wire port and card hit regions at three zoom levels")
  }
}
#endif
