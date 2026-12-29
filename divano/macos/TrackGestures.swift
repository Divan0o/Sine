import AppKit
import SwiftUI

enum TrackShared {
  static func dynamicColor(_ light: Int, _ dark: Int) -> NSColor {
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

  static let amber = dynamicColor(0x9A4E00, 0xFFB85C)
  static let red = dynamicColor(0xB42318, 0xFF7A70)
  static let green = dynamicColor(0x00795D, 0x58D6AB)

  static func edgeScrollDelta(
    value: CGFloat,
    minBound: CGFloat,
    maxBound: CGFloat,
    edge: CGFloat,
    outsideAllowance: CGFloat = 8,
    baseSpeed: CGFloat = 4,
    extraSpeed: CGFloat = 14
  ) -> CGFloat {
    guard edge > 0, maxBound > minBound else { return 0 }
    if value < minBound + edge && value >= minBound - outsideAllowance {
      let factor = min(1, max(0, (minBound + edge - value) / edge))
      return -ceil(baseSpeed + extraSpeed * factor)
    }
    if value > maxBound - edge && value <= maxBound + outsideAllowance {
      let factor = min(1, max(0, (value - (maxBound - edge)) / edge))
      return ceil(baseSpeed + extraSpeed * factor)
    }
    return 0
  }

  @MainActor
  static func observeResign(
    for window: NSWindow,
    handler: @escaping @MainActor () -> Void
  ) -> [NSObjectProtocol] {
    let nc = NotificationCenter.default
    return [
      nc.addObserver(forName: NSWindow.didResignKeyNotification, object: window, queue: .main) { _ in
        MainActor.assumeIsolated { handler() }
      },
      nc.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { handler() }
      },
      nc.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { _ in
        MainActor.assumeIsolated { handler() }
      },
    ]
  }

  static func removeObservers(_ observers: inout [NSObjectProtocol]) {
    guard !observers.isEmpty else { return }
    let nc = NotificationCenter.default
    for token in observers { nc.removeObserver(token) }
    observers.removeAll()
  }
}

private final class WeakViewBox {
  weak var view: NSView?
  init(_ view: NSView) { self.view = view }
}

private final class TrackInsertionOverlayView: NSView {
  var color: NSColor = .controlAccentColor {
    didSet { if !oldValue.isEqual(color) { needsDisplay = true } }
  }
  var lineY: CGFloat = 0 {
    didSet { if oldValue != lineY { needsDisplay = true } }
  }
  var xMin: CGFloat = 0 {
    didSet { if oldValue != xMin { needsDisplay = true } }
  }
  var xMax: CGFloat = 0 {
    didSet { if oldValue != xMax { needsDisplay = true } }
  }

  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  override func draw(_ dirtyRect: NSRect) {
    let width = max(0, xMax - xMin)
    guard width > 0 else { return }
    let lineRect = NSRect(x: xMin, y: lineY - 1.5, width: width, height: 3)
    color.setFill()
    NSBezierPath(roundedRect: lineRect, xRadius: 1.5, yRadius: 1.5).fill()
    let capRect = NSRect(x: xMin - 3, y: lineY - 3.5, width: 7, height: 7)
    NSBezierPath(ovalIn: capRect).fill()
  }
}

private final class TrackReorderMenuItemPayload {
  let ids: [String]
  let original: [String]
  let generation: UInt64
  init(_ ids: [String], original: [String], generation:UInt64) {
    self.ids = ids
    self.original = original
    self.generation = generation
  }
}

private final class DragToken {
  var timer: Timer?
  var observers: [NSObjectProtocol] = []
  func invalidate() {
    timer?.invalidate()
    timer = nil
    TrackShared.removeObservers(&observers)
  }
  deinit {
    invalidate()
  }
}

@MainActor
final class TrackReorderController: ObservableObject {
  private var rows: [String: WeakViewBox] = [:]
  private weak var activeScrollView: NSScrollView?
  private var overlay: TrackInsertionOverlayView?
  private let dragToken = DragToken()

  private(set) var isDragging = false
  private(set) var draggingId: String?
  private(set) var currentInsertion: Int?
  private var dragOrderIds: [String] = []
  private var cancelledBySystem = false
  private var cursorPushed = false
  private var showingForbiddenCursor = false
  private weak var dragWindow: NSWindow?

  private var canReorder = false
  private var generation: UInt64 = 0
  private var onStale: (() -> Void)?
  private var latestOrderIds: [String] = []
  private var tintColor: NSColor = .controlAccentColor
  private var onCommit: (([String]) -> Void)?
  private var onDraggingChange: ((String?) -> Void)?

  func configure(
    canReorder: Bool,
    orderIds: [String],
    tint: NSColor,
    onStale: (() -> Void)? = nil,
    onCommit: @escaping ([String]) -> Void,
    onDraggingChange: @escaping (String?) -> Void
  ) {
    if self.canReorder != canReorder || latestOrderIds != orderIds { generation &+= 1 }
    self.onStale = onStale
    self.canReorder = canReorder
    self.latestOrderIds = orderIds
    self.tintColor = tint
    self.onCommit = onCommit
    self.onDraggingChange = onDraggingChange
    overlay?.color = tint
    if isDragging && (!canReorder || orderIds != dragOrderIds) {
      cancelDrag(notifyAsync: true)
    }
  }

  func register(botId: String, view: NSView) {
    guard !botId.isEmpty else { return }
    if rows[botId]?.view !== view {
      rows[botId] = WeakViewBox(view)
      if rows.count > max(32, latestOrderIds.count * 2) {
        rows = rows.filter { $0.value.view != nil }
      }
    }
    if activeScrollView?.window == nil,
      let scroll = view.enclosingScrollView, scroll.verticalScrollElasticity != .none
    {
      activeScrollView = scroll
    }
  }

  func unregister(botId: String, view: NSView) {
    if rows[botId]?.view === view {
      rows.removeValue(forKey: botId)
    }
  }

  private func resolveScrollView(from fallback: NSView?) -> NSScrollView? {
    if let activeScrollView, activeScrollView.window != nil {
      return activeScrollView
    }
    if let found = fallback?.enclosingScrollView {
      activeScrollView = found
      return found
    }
    for box in rows.values {
      if let view = box.view, view.window != nil, let found = view.enclosingScrollView {
        activeScrollView = found
        return found
      }
    }
    return nil
  }

  func makeContextMenu(for botId: String, orderIds: [String], canReorder: Bool) -> NSMenu {
    let menu = NSMenu()
    menu.autoenablesItems = false
    let index = orderIds.firstIndex(of: botId)

    let moveUp = NSMenuItem(title: "上移", action: #selector(handleMenuMove(_:)), keyEquivalent: "")
    moveUp.target = self
    moveUp.image = NSImage(systemSymbolName: "arrow.up", accessibilityDescription: nil)
    if canReorder, let next = BotDrop.movedStep(orderIds, id: botId, delta: -1) {
      moveUp.representedObject = TrackReorderMenuItemPayload(next, original: orderIds, generation:generation)
      moveUp.isEnabled = true
    } else {
      moveUp.isEnabled = false
    }
    moveUp.identifier = .init("track.up")
    if !moveUp.isEnabled { moveUp.toolTip = canReorder ? "已在首位" : "当前视图无法排序" }
    menu.addItem(moveUp)

    let moveDown = NSMenuItem(title: "下移", action: #selector(handleMenuMove(_:)), keyEquivalent: "")
    moveDown.target = self
    moveDown.image = NSImage(systemSymbolName: "arrow.down", accessibilityDescription: nil)
    if canReorder, let next = BotDrop.movedStep(orderIds, id: botId, delta: 1) {
      moveDown.representedObject = TrackReorderMenuItemPayload(next, original: orderIds, generation:generation)
      moveDown.isEnabled = true
    } else {
      moveDown.isEnabled = false
    }
    moveDown.identifier = .init("track.down")
    if !moveDown.isEnabled { moveDown.toolTip = canReorder ? "已在末位" : "当前视图无法排序" }
    menu.addItem(moveDown)

    if index == nil {
      moveUp.isEnabled = false
      moveDown.isEnabled = false
    }
    return menu
  }

  func accepts(_ original: [String]) -> Bool {
    canReorder && latestOrderIds == original
  }

  @objc private func handleMenuMove(_ sender: NSMenuItem) {
    guard let payload = sender.representedObject as? TrackReorderMenuItemPayload,
      payload.generation == generation, accepts(payload.original) else {
      onStale?()
      return
    }
    onCommit?(payload.ids)
  }

  func trackPointer(
    botId: String,
    window: NSWindow,
    sourceView: NSView,
    startPoint: NSPoint,
    clickCount: Int,
    onClick: (() -> Void)?,
    onDoubleClick: (() -> Void)?,
    onDragVisualChange: @escaping () -> Void
  ) {
    var startedDrag = false
    var cancelled = false
    var finished = false

    defer {
      if startedDrag && !finished {
        cancelDrag()
        onDragVisualChange()
      }
    }

    window.trackEvents(
      matching: [.leftMouseDragged, .leftMouseUp, .keyDown, .flagsChanged],
      timeout: NSEvent.foreverDuration,
      mode: .eventTracking
    ) { [weak self, weak weakSource = sourceView] nextEvent, stop in
      guard let self, let nextEvent else {
        stop.pointee = true
        return
      }
      switch nextEvent.type {
      case .leftMouseDragged:
        guard self.canReorder else { return }
        if !startedDrag {
          let dist = hypot(
            nextEvent.locationInWindow.x - startPoint.x,
            nextEvent.locationInWindow.y - startPoint.y
          )
          guard dist >= 4 else { return }
          startedDrag = true
          self.beginDrag(botId: botId, in: window, sourceView: weakSource)
          onDragVisualChange()
        }
        _ = self.updateDrag(atWindowPoint: nextEvent.locationInWindow)
      case .keyDown:
        if nextEvent.keyCode == 53 {
          cancelled = true
          finished = true
          if startedDrag {
            self.cancelDrag()
            onDragVisualChange()
          }
          stop.pointee = true
        }
      case .leftMouseUp:
        finished = true
        stop.pointee = true
        if startedDrag {
          if cancelled {
            self.cancelDrag()
          } else {
            let sameWindow = nextEvent.window === window
            self.finishDrag(commitAt: sameWindow ? nextEvent.locationInWindow : nil)
          }
          onDragVisualChange()
        } else if !cancelled, let source = weakSource {
          let local = source.convert(nextEvent.locationInWindow, from: nil)
          if source.bounds.contains(local) {
            if clickCount == 2 {
              onDoubleClick?()
            } else {
              onClick?()
            }
          }
        }
      default:
        break
      }
    }
  }

  func beginDrag(botId: String, in window: NSWindow, sourceView: NSView?) {
    guard canReorder, !isDragging, !latestOrderIds.isEmpty, latestOrderIds.contains(botId) else {
      return
    }
    isDragging = true
    draggingId = botId
    dragOrderIds = latestOrderIds
    currentInsertion = nil
    cancelledBySystem = false
    dragWindow = window
    _ = resolveScrollView(from: sourceView)

    if !cursorPushed {
      NSCursor.closedHand.push()
      cursorPushed = true
      showingForbiddenCursor = false
    }

    onDraggingChange?(botId)
    installResignObservers(for: window)
    startAutoscrollTimer()
  }

  func updateDrag(atWindowPoint point: NSPoint) -> Bool {
    guard isDragging, !cancelledBySystem, let window = dragWindow else {
      hideOverlay()
      currentInsertion = nil
      return false
    }
    let windowBounds = NSRect(origin: .zero, size: window.frame.size)
    guard windowBounds.contains(point), let scroll = resolveScrollView(from: nil) else {
      currentInsertion = nil
      hideOverlay()
      setForbiddenCursor(true)
      return false
    }
    let clip = scroll.contentView
    let clipRectInWin = clip.convert(clip.bounds, to: nil)
    guard clipRectInWin.insetBy(dx: -8, dy: -8).contains(point) else {
      currentInsertion = nil
      hideOverlay()
      setForbiddenCursor(true)
      return false
    }
    setForbiddenCursor(false)

    guard let draggingId, let target = computeInsertion(atWindowPoint: point, clipRectInWin: clipRectInWin, draggedId: draggingId) else {
      currentInsertion = nil
      hideOverlay()
      return false
    }
    currentInsertion = target.insertionIndex
    showOverlay(in: scroll, lineYInWin: target.lineYInWin, xMinInWin: target.xMinInWin, xMaxInWin: target.xMaxInWin)
    return true
  }

  func finishDrag(commitAt point: NSPoint?) {
    guard isDragging else { return }
    let didCancel = cancelledBySystem
    let draggedId = draggingId
    let startOrder = dragOrderIds
    let shouldCheckCommit = !didCancel && point != nil

    var commitOrder: [String]?
    if shouldCheckCommit, let point, let draggedId,
      canReorder, latestOrderIds == startOrder,
      updateDrag(atWindowPoint: point),
      let insertion = currentInsertion
    {
      commitOrder = BotDrop.orderedByIndex(startOrder, from: draggedId, insertionIndex: insertion)
    }

    teardownDrag()
    if let commitOrder {
      onCommit?(commitOrder)
    }
  }

  func cancelDrag(notifyAsync: Bool = false) {
    guard isDragging else { return }
    cancelledBySystem = true
    teardownDrag(notifyAsync: notifyAsync)
  }

  private func teardownDrag(notifyAsync: Bool = false) {
    dragToken.invalidate()
    hideOverlay()
    if cursorPushed {
      NSCursor.pop()
      cursorPushed = false
    }
    showingForbiddenCursor = false
    isDragging = false
    draggingId = nil
    dragOrderIds = []
    currentInsertion = nil
    dragWindow = nil
    if notifyAsync {
      let notify = onDraggingChange
      DispatchQueue.main.async { notify?(nil) }
    } else {
      onDraggingChange?(nil)
    }
  }

  private func setForbiddenCursor(_ forbidden: Bool) {
    guard cursorPushed, showingForbiddenCursor != forbidden else { return }
    showingForbiddenCursor = forbidden
    if forbidden {
      NSCursor.operationNotAllowed.set()
    } else {
      NSCursor.closedHand.set()
    }
  }

  private func computeInsertion(
    atWindowPoint point: NSPoint,
    clipRectInWin: NSRect,
    draggedId: String
  ) -> (insertionIndex: Int, lineYInWin: CGFloat, xMinInWin: CGFloat, xMaxInWin: CGFloat)? {
    var visible: [(index: Int, id: String, rect: NSRect)] = []
    visible.reserveCapacity(rows.count)
    for (index, id) in dragOrderIds.enumerated() {
      guard let view = rows[id]?.view, view.window === dragWindow, !view.isHidden else { continue }
      let rect = view.convert(view.bounds, to: nil)
      guard rect.height > 1, rect.intersects(clipRectInWin) else { continue }
      visible.append((index: index, id: id, rect: rect))
    }
    guard let first = visible.first, let last = visible.last else { return nil }

    var insertionIndex = last.index + 1
    var lineY = last.rect.minY - 4

    for (pos, entry) in visible.enumerated() {
      if point.y >= entry.rect.midY {
        insertionIndex = entry.index
        if pos > 0, visible[pos - 1].index == entry.index - 1 {
          lineY = (visible[pos - 1].rect.minY + entry.rect.maxY) * 0.5
        } else {
          lineY = entry.rect.maxY + 4
        }
        break
      }
    }

    guard BotDrop.orderedByIndex(dragOrderIds, from: draggedId, insertionIndex: insertionIndex) != nil
    else {
      return nil
    }

    let clampedY = min(clipRectInWin.maxY - 2, max(clipRectInWin.minY + 2, lineY))
    return (
      insertionIndex: insertionIndex,
      lineYInWin: clampedY,
      xMinInWin: max(clipRectInWin.minX + 6, first.rect.minX + 4),
      xMaxInWin: min(clipRectInWin.maxX - 6, first.rect.maxX - 4)
    )
  }

  private func showOverlay(in scroll: NSScrollView, lineYInWin: CGFloat, xMinInWin: CGFloat, xMaxInWin: CGFloat) {
    let view = overlay ?? TrackInsertionOverlayView()
    overlay = view
    if view.superview !== scroll {
      view.removeFromSuperview()
      scroll.addSubview(view, positioned: .above, relativeTo: nil)
    }
    if view.frame != scroll.bounds {
      view.frame = scroll.bounds
    }
    let pMin = view.convert(NSPoint(x: xMinInWin, y: lineYInWin), from: nil)
    let pMax = view.convert(NSPoint(x: xMaxInWin, y: lineYInWin), from: nil)
    view.color = tintColor
    view.xMin = pMin.x
    view.xMax = pMax.x
    view.lineY = pMin.y
    if view.isHidden { view.isHidden = false }
  }

  private func hideOverlay() {
    overlay?.isHidden = true
    overlay?.removeFromSuperview()
    if !isDragging { overlay = nil }
  }

  private func installResignObservers(for window: NSWindow) {
    TrackShared.removeObservers(&dragToken.observers)
    dragToken.observers = TrackShared.observeResign(for: window) { [weak self] in
      self?.cancelDrag()
    }
  }

  private func startAutoscrollTimer() {
    dragToken.timer?.invalidate()
    let timer = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.performAutoscrollTick() }
    }
    RunLoop.main.add(timer, forMode: .eventTracking)
    RunLoop.main.add(timer, forMode: .common)
    dragToken.timer = timer
  }

  private func performAutoscrollTick() {
    guard isDragging, !cancelledBySystem, let window = dragWindow else { return }
    let point = window.mouseLocationOutsideOfEventStream
    let windowBounds = NSRect(origin: .zero, size: window.frame.size)
    if !windowBounds.contains(point) {
      currentInsertion = nil
      hideOverlay()
      setForbiddenCursor(true)
      return
    }
    guard let scroll = resolveScrollView(from: nil), let doc = scroll.documentView else { return }
    let clip = scroll.contentView
    let clipRectInWin = clip.convert(clip.bounds, to: nil)
    if point.x >= clipRectInWin.minX - 16 && point.x <= clipRectInWin.maxX + 16 {
      let deltaTowardBottom = -TrackShared.edgeScrollDelta(
        value: point.y,
        minBound: clipRectInWin.minY,
        maxBound: clipRectInWin.maxY,
        edge: 36,
        outsideAllowance: 8,
        baseSpeed: 4,
        extraSpeed: 14
      )
      if deltaTowardBottom != 0 {
        let signedDelta = clip.isFlipped ? deltaTowardBottom : -deltaTowardBottom
        let minY = doc.frame.minY
        let maxY = max(minY, doc.frame.maxY - clip.bounds.height)
        let nextY = min(maxY, max(minY, clip.bounds.origin.y + signedDelta))
        if abs(nextY - clip.bounds.origin.y) > 0.5 {
          clip.scroll(to: NSPoint(x: clip.bounds.origin.x, y: nextY))
          scroll.reflectScrolledClipView(clip)
        }
      }
    }
    _ = updateDrag(atWindowPoint: point)
  }
}

struct TrackRowProbe: NSViewRepresentable {
  let botId: String
  let controller: TrackReorderController?

  func makeNSView(context: Context) -> ProbeView { ProbeView() }

  func updateNSView(_ view: ProbeView, context: Context) {
    view.update(botId: botId, controller: controller)
  }

  static func dismantleNSView(_ view: ProbeView, coordinator: ()) {
    view.detach()
  }

  final class ProbeView: NSView {
    private var botId = ""
    private weak var controller: TrackReorderController?

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func update(botId: String, controller: TrackReorderController?) {
      if self.botId != botId || self.controller !== controller {
        detach()
      }
      self.botId = botId
      self.controller = controller
      controller?.register(botId: botId, view: self)
    }

    func detach() {
      controller?.unregister(botId: botId, view: self)
    }

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      if window != nil {
        controller?.register(botId: botId, view: self)
      }
    }
  }
}

struct TrackReorderHandle: NSViewRepresentable {
  let botId: String
  let botName: String
  let orderIds: [String]
  let canReorder: Bool
  let tint: Color
  let controller: TrackReorderController?
  let onClick: () -> Void
  let onDoubleClick: () -> Void

  func makeNSView(context: Context) -> HandleView { HandleView() }

  func updateNSView(_ view: HandleView, context: Context) {
    view.botId = botId
    view.botName = botName
    view.orderIds = orderIds
    view.canReorder = canReorder
    view.tintColor = NSColor(tint)
    view.controller = controller
    view.onClick = onClick
    view.onDoubleClick = onDoubleClick
    view.syncAccessibility()
  }

  static func dismantleNSView(_ view: HandleView, coordinator: ()) {
    view.onClick = nil
    view.onDoubleClick = nil
    view.controller = nil
  }

  @MainActor
  final class HandleView: NSView {
    var botId = ""
    var botName = ""
    var orderIds: [String] = []
    var canReorder = false {
      didSet {
        if oldValue != canReorder {
          window?.invalidateCursorRects(for: self)
          needsDisplay = true
        }
      }
    }
    var tintColor: NSColor = .controlAccentColor {
      didSet { if !oldValue.isEqual(tintColor) { needsDisplay = true } }
    }
    weak var controller: TrackReorderController?
    var onClick: (() -> Void)?
    var onDoubleClick: (() -> Void)?

    private var hovering = false { didSet { if oldValue != hovering { needsDisplay = true } } }
    private var trackingArea: NSTrackingArea?
    private var lastAxBotId = ""
    private var lastAxName = ""
    private var lastAxCanReorder: Bool?
    private var lastAxOrderIds: [String] = []

    override var acceptsFirstResponder: Bool { true }
    // A transient menu can leave the visible workbench without keyboard focus.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      if window == nil { hovering = false }
    }

    override func resetCursorRects() {
      discardCursorRects()
      if canReorder {
        addCursorRect(bounds, cursor: .openHand)
      }
    }

    override func updateTrackingAreas() {
      super.updateTrackingAreas()
      if let trackingArea { removeTrackingArea(trackingArea) }
      let area = NSTrackingArea(
        rect: bounds,
        options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
        owner: self,
        userInfo: nil
      )
      addTrackingArea(area)
      trackingArea = area
    }

    override func mouseEntered(with event: NSEvent) { hovering = true }
    override func mouseExited(with event: NSEvent) { hovering = false }

    func syncAccessibility() {
      guard lastAxBotId != botId || lastAxName != botName
        || lastAxCanReorder != canReorder || lastAxOrderIds != orderIds
      else { return }
      lastAxBotId = botId
      lastAxName = botName
      lastAxCanReorder = canReorder
      lastAxOrderIds = orderIds

      setAccessibilityElement(true)
      setAccessibilityRole(.handle)
      setAccessibilityIdentifier("track-grip-\(botId)")
      setAccessibilityLabel("拖动排序 \(botName)")
      setAccessibilityEnabled(canReorder)
      setAccessibilityHelp(canReorder ? "上下拖动调整轨道顺序，或右键选择上移、下移" : "过滤或仅看单个 Bot 时暂不可排序")
      toolTip = canReorder ? "拖动调整轨道顺序" : "过滤或仅看单个 Bot 时不可排序"

      var actions: [NSAccessibilityCustomAction] = []
      if canReorder, BotDrop.movedStep(orderIds, id: botId, delta: -1) != nil {
        actions.append(
          NSAccessibilityCustomAction(name: "上移") { [weak self] in
            self?.performStep(-1) ?? false
          }
        )
      }
      if canReorder, BotDrop.movedStep(orderIds, id: botId, delta: 1) != nil {
        actions.append(
          NSAccessibilityCustomAction(name: "下移") { [weak self] in
            self?.performStep(1) ?? false
          }
        )
      }
      setAccessibilityCustomActions(actions)
    }

    private func performStep(_ delta: Int) -> Bool {
      guard canReorder,
        let controller,
        let menu = controller.makeContextMenu(for: botId, orderIds: orderIds, canReorder: canReorder)
          .item(at: delta < 0 ? 0 : 1),
        menu.isEnabled,
        let action = menu.action,
        let target = menu.target
      else { return false }
      return NSApp.sendAction(action, to: target, from: menu)
    }

    override func draw(_ dirtyRect: NSRect) {
      let dragging = controller?.isDragging == true && controller?.draggingId == botId
      let dotColor: NSColor
      if !canReorder {
        dotColor = .quaternaryLabelColor
      } else if dragging {
        dotColor = tintColor
      } else if hovering {
        dotColor = .secondaryLabelColor
      } else {
        dotColor = .tertiaryLabelColor
      }
      if dragging {
        tintColor.withAlphaComponent(0.14).setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 2), xRadius: 4, yRadius: 4).fill()
      }
      dotColor.setFill()
      let radius: CGFloat = 1.25
      let colSpacing: CGFloat = 4.5
      let rowSpacing: CGFloat = 4.5
      let startX = bounds.midX - colSpacing * 0.5
      let startY = bounds.midY - rowSpacing
      for row in 0..<3 {
        for col in 0..<2 {
          let cx = startX + CGFloat(col) * colSpacing
          let cy = startY + CGFloat(row) * rowSpacing
          let rect = NSRect(x: cx - radius, y: cy - radius, width: radius * 2, height: radius * 2)
          NSBezierPath(ovalIn: rect).fill()
        }
      }
    }

    override func menu(for event: NSEvent) -> NSMenu? {
      controller?.makeContextMenu(for: botId, orderIds: orderIds, canReorder: canReorder)
    }

    override func accessibilityPerformShowMenu() -> Bool {
      guard let menu = controller?.makeContextMenu(for: botId, orderIds: orderIds, canReorder: canReorder)
      else { return false }
      menu.popUp(positioning: nil, at: NSPoint(x: bounds.midX, y: bounds.midY), in: self)
      return true
    }

    override func mouseDown(with event: NSEvent) {
      guard event.buttonNumber == 0, let window else { return }
      if event.modifierFlags.contains(.control) {
        if let menu = menu(for: event) {
          NSMenu.popUpContextMenu(menu, with: event, for: self)
        }
        return
      }
      guard let controller else {
        if event.clickCount == 2 {
          onDoubleClick?()
        } else {
          onClick?()
        }
        return
      }
      controller.trackPointer(
        botId: botId,
        window: window,
        sourceView: self,
        startPoint: event.locationInWindow,
        clickCount: event.clickCount,
        onClick: onClick,
        onDoubleClick: onDoubleClick,
        onDragVisualChange: { [weak self] in self?.needsDisplay = true }
      )
    }
  }
}

struct TrackResizeHandle: NSViewRepresentable {
  let botId: String
  let layout: WorkbenchLayout
  let tint: Color
  let reorder: TrackReorderController?

  func makeNSView(context: Context) -> ResizeView { ResizeView() }

  func updateNSView(_ view: ResizeView, context: Context) {
    view.botId = botId
    view.layout = layout
    view.tintColor = NSColor(tint)
    view.reorder = reorder
    view.syncAccessibility()
  }

  static func dismantleNSView(_ view: ResizeView, coordinator: ()) {
    view.layout = nil
    view.reorder = nil
  }

  @MainActor
  final class ResizeView: NSView {
    var botId = ""
    weak var layout: WorkbenchLayout?
    weak var reorder: TrackReorderController?
    var tintColor: NSColor = .controlAccentColor {
      didSet { if !oldValue.isEqual(tintColor) { needsDisplay = true } }
    }

    private var hovering = false { didSet { if oldValue != hovering { needsDisplay = true } } }
    private var resizing = false { didSet { if oldValue != resizing { needsDisplay = true } } }
    private var trackingArea: NSTrackingArea?
    private var lastAxBotId = ""
    private var lastAxHeight: Int?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      if window == nil { hovering = false }
    }

    override func resetCursorRects() {
      discardCursorRects()
      addCursorRect(bounds, cursor: .resizeUpDown)
    }

    override func updateTrackingAreas() {
      super.updateTrackingAreas()
      if let trackingArea { removeTrackingArea(trackingArea) }
      let area = NSTrackingArea(
        rect: bounds,
        options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
        owner: self,
        userInfo: nil
      )
      addTrackingArea(area)
      trackingArea = area
    }

    override func mouseEntered(with event: NSEvent) { hovering = true }
    override func mouseExited(with event: NSEvent) { hovering = false }

    func syncAccessibility() {
      let currentHeight = layout.map { Int($0.trackHeight(for: botId).rounded()) }
      guard lastAxBotId != botId || lastAxHeight != currentHeight else { return }
      lastAxBotId = botId
      lastAxHeight = currentHeight

      setAccessibilityElement(true)
      setAccessibilityRole(.splitter)
      setAccessibilityIdentifier("track-resize-\(botId)")
      setAccessibilityLabel("轨道高度分隔条")
      if let currentHeight {
        setAccessibilityValue("\(currentHeight) pt")
      }
      setAccessibilityHelp("上下拖动调整轨道高度（60 至 180 pt），双击复位")
      setAccessibilityCustomActions([
        NSAccessibilityCustomAction(name: "复位高度") { [weak self] in
          guard let self, let layout = self.layout else { return false }
          layout.resetTrackHeight(for: self.botId)
          return true
        }
      ])
    }

    override func draw(_ dirtyRect: NSRect) {
      guard resizing || hovering else { return }
      let color = resizing ? tintColor.withAlphaComponent(0.75) : NSColor.secondaryLabelColor.withAlphaComponent(0.4)
      color.setFill()
      let h: CGFloat = resizing ? 2 : 1.5
      let rect = NSRect(x: 8, y: 1, width: max(0, bounds.width - 16), height: h)
      NSBezierPath(roundedRect: rect, xRadius: h * 0.5, yRadius: h * 0.5).fill()
    }

    override func mouseDown(with event: NSEvent) {
      guard event.buttonNumber == 0, let layout, let window else { return }
      if reorder?.isDragging == true { return }
      if event.clickCount == 2 {
        layout.resetTrackHeight(for: botId)
        syncAccessibility()
        return
      }

      let startY = event.locationInWindow.y
      let startHeight = layout.trackHeight(for: botId)
      let hadLiveOverride = layout.hasLiveTrackHeight(for: botId)
      var startedDrag = false
      var cursorPushed = false
      var cancelled = false
      var resignObservers = TrackShared.observeResign(for: window) { [weak self, weak window] in
        guard !cancelled else { return }
        cancelled = true
        if startedDrag, let self {
          layout.revertTrackHeight(for: self.botId, to: hadLiveOverride ? startHeight : nil)
        }
        if let window, let wake = NSEvent.otherEvent(
          with: .applicationDefined, location: .zero, modifierFlags: [],
          timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
          context: nil, subtype: 0, data1: 0, data2: 0)
        {
          NSApp.postEvent(wake, atStart: true)
        }
      }

      defer {
        TrackShared.removeObservers(&resignObservers)
        if cursorPushed {
          NSCursor.pop()
        }
        resizing = false
      }

      window.trackEvents(
        matching: [.leftMouseDragged, .leftMouseUp, .keyDown, .applicationDefined],
        timeout: NSEvent.foreverDuration,
        mode: .eventTracking
      ) { [weak self] nextEvent, stop in
        guard let self, let nextEvent else {
          stop.pointee = true
          return
        }
        switch nextEvent.type {
        case .applicationDefined:
          if cancelled { stop.pointee = true }
        case .leftMouseDragged:
          let delta = startY - nextEvent.locationInWindow.y
          if !startedDrag {
            guard abs(delta) >= 2 else { return }
            startedDrag = true
            self.resizing = true
            NSCursor.resizeUpDown.push()
            cursorPushed = true
          }
          layout.setTrackHeight(startHeight + delta, for: self.botId)
        case .keyDown:
          if nextEvent.keyCode == 53 {
            cancelled = true
            if startedDrag {
              layout.revertTrackHeight(for: self.botId, to: hadLiveOverride ? startHeight : nil)
            }
            stop.pointee = true
          }
        case .leftMouseUp:
          stop.pointee = true
          if startedDrag && !cancelled {
            let delta = startY - nextEvent.locationInWindow.y
            layout.setTrackHeight(startHeight + delta, for: self.botId)
            layout.commitTrackHeight(for: self.botId)
            self.syncAccessibility()
          }
        default:
          break
        }
      }
    }
  }
}
