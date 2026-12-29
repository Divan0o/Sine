import AppKit
import QuartzCore
import SwiftUI

enum TaskWireOffscreenSide {
  case left
  case right
  case above
  case below
}

@MainActor
protocol TaskWireLaneProviding: NSView {
  var wireBotId: String { get }
  var mountedWireCards: [String] { get }
  func wireCardWindowRect(for jobId: String) -> NSRect?
  func wireOffscreenSide(for jobId: String) -> TaskWireOffscreenSide?
  func wireHitCard(atWindowPoint point: NSPoint) -> String?
  func wireHitPort(atWindowPoint point: NSPoint) -> Bool
  func wireCoverageChanged()
  func wireLaneWindowRect() -> NSRect?
  func wireScrollHorizontallyIfNeeded(atWindowPoint point: NSPoint) -> Bool
  func wireDragDidChange(sourceJobId: String?, targetJobId: String?, targetBotId: String?)
}

extension TaskWireLaneProviding {
  func wireCoverageChanged() {}
  func wireHitPort(atWindowPoint point: NSPoint) -> Bool { false }
}

@MainActor
final class TaskWirePortView: NSView {
  enum Kind {
    case input
    case output
  }

  let kind: Kind
  var jobId = ""
  var botId = ""
  var tintColor: NSColor = .controlAccentColor { didSet { if !oldValue.isEqual(tintColor) { needsDisplay = true } } }
  var isHighlighted = false { didSet { if oldValue != isHighlighted { needsDisplay = true } } }
  var isHovered = false { didSet { if oldValue != isHovered { needsDisplay = true } } }
  var isDraggingSource = false { didSet { if oldValue != isDraggingSource { needsDisplay = true } } }
  var isConnected = false { didSet { if oldValue != isConnected { needsDisplay = true } } }
  weak var wireController: TaskWireController?

  private var trackingArea: NSTrackingArea?

  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { false }

  init(kind: Kind) {
    self.kind = kind
    super.init(frame: .zero)
    wantsLayer = false
    setAccessibilityElement(true)
    setAccessibilityRole(kind == .output ? .handle : .image)
    setAccessibilityLabel(kind == .output ? "输出连线端口" : "输入连线端口")
    setAccessibilityHelp(kind == .output ? "拖出连线到另一任务卡片或空轨道" : "接收来自其他任务的连线")
    toolTip = kind == .output ? "拖出连线到另一任务或空轨" : "输入端口"
  }

  required init?(coder: NSCoder) { nil }

  override func hitTest(_ point: NSPoint) -> NSView? {
    // Input port never steals clicks from the card's left edge.
    guard kind == .output, !isHidden, alphaValue > 0 else { return nil }
    let local = convert(point, from: superview)
    return bounds.contains(local) ? self : nil
  }

  override func resetCursorRects() {
    discardCursorRects()
    if kind == .output && !isHidden {
      addCursorRect(bounds, cursor: .crosshair)
    }
  }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let trackingArea { removeTrackingArea(trackingArea) }
    guard kind == .output else { trackingArea = nil; return }
    let area = NSTrackingArea(
      rect: bounds,
      options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
      owner: self,
      userInfo: nil
    )
    addTrackingArea(area)
    trackingArea = area
  }

  override func mouseEntered(with event: NSEvent) {
    isHovered = true
  }

  override func mouseExited(with event: NSEvent) {
    isHovered = false
  }

  override func mouseDown(with event: NSEvent) {
    guard kind == .output, event.buttonNumber == 0, !event.modifierFlags.contains(.control),
      let window, let wireController, !jobId.isEmpty, !botId.isEmpty
    else {
      super.mouseDown(with: event)
      return
    }
    wireController.trackWireDrag(
      sourceId: jobId,
      sourceBot: botId,
      window: window,
      sourceView: self,
      startWindowPoint: event.locationInWindow
    )
  }

  override func draw(_ dirtyRect: NSRect) {
    let active = isHighlighted || isHovered || isDraggingSource
    let radius: CGFloat = active ? 4.5 : 3.6
    let center = NSPoint(x: bounds.midX, y: bounds.midY)
    let dotRect = NSRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)

    if active {
      let halo = NSBezierPath(ovalIn: dotRect.insetBy(dx: -2.2, dy: -2.2))
      tintColor.withAlphaComponent(0.22).setFill()
      halo.fill()
    }

    let circle = NSBezierPath(ovalIn: dotRect)
    if kind == .output || isHighlighted {
      NSColor.windowBackgroundColor.setFill()
      circle.fill()
      let innerFill = active ? tintColor : (isConnected ? tintColor.withAlphaComponent(0.9) : tintColor.withAlphaComponent(0.2))
      innerFill.setFill()
      circle.fill()
      tintColor.withAlphaComponent(active ? 1.0 : 0.92).setStroke()
      circle.lineWidth = active ? 1.8 : 1.4
      circle.stroke()
    } else {
      NSColor.windowBackgroundColor.setFill()
      circle.fill()
      (isConnected ? tintColor.withAlphaComponent(0.18) : NSColor.clear).setFill()
      circle.fill()
      tintColor.withAlphaComponent(isConnected ? 0.9 : 0.72).setStroke()
      circle.lineWidth = isConnected ? 1.6 : 1.35
      circle.stroke()
    }
  }
}

private enum WirePalette {
  static let amber = TrackShared.amber
  static let red = TrackShared.red
  static let green = TrackShared.green
  static let pillFont = NSFont.monospacedSystemFont(ofSize: 10, weight: .semibold)
  static let countFont = NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .bold)
}

private struct WireGeometry {
  enum Kind {
    case curve(p0: NSPoint, cp1: NSPoint, cp2: NSPoint, p3: NSPoint)
    case polyline([NSPoint])
  }

  let kind: Kind
  let samples: [NSPoint]
  let endPoint: NSPoint
  let endTangent: NSPoint
  let midPoint: NSPoint
  let bounds: NSRect

  static func cubic(p0: NSPoint, cp1: NSPoint, cp2: NSPoint, p3: NSPoint, segments: Int = 28) -> WireGeometry {
    var pts = [NSPoint]()
    pts.reserveCapacity(segments + 1)
    var minX = CGFloat.greatestFiniteMagnitude
    var minY = CGFloat.greatestFiniteMagnitude
    var maxX = -CGFloat.greatestFiniteMagnitude
    var maxY = -CGFloat.greatestFiniteMagnitude
    for i in 0...segments {
      let t = CGFloat(i) / CGFloat(segments)
      let p = evalCubic(p0, cp1, cp2, p3, t: t)
      pts.append(p)
      if p.x < minX { minX = p.x }
      if p.y < minY { minY = p.y }
      if p.x > maxX { maxX = p.x }
      if p.y > maxY { maxY = p.y }
    }
    var tang = evalCubicTangent(p0, cp1, cp2, p3, t: 1)
    if hypot(tang.x, tang.y) < 0.001 {
      tang = NSPoint(x: p3.x - cp2.x, y: p3.y - cp2.y)
    }
    if hypot(tang.x, tang.y) < 0.001 {
      tang = NSPoint(x: p3.x - p0.x, y: p3.y - p0.y)
    }
    let mid = evalCubic(p0, cp1, cp2, p3, t: 0.5)
    let rect = NSRect(x: minX, y: minY, width: max(0, maxX - minX), height: max(0, maxY - minY))
    return WireGeometry(
      kind: .curve(p0: p0, cp1: cp1, cp2: cp2, p3: p3),
      samples: pts,
      endPoint: p3,
      endTangent: normalized(tang),
      midPoint: mid,
      bounds: rect
    )
  }

  static func routedBackward(from start: NSPoint, to end: NSPoint, stub: CGFloat, midY: CGFloat) -> WireGeometry {
    let exit = NSPoint(x: start.x + stub, y: start.y)
    let drop = NSPoint(x: exit.x, y: midY)
    let across = NSPoint(x: end.x - stub, y: midY)
    let approach = NSPoint(x: across.x, y: end.y)
    let raw = [start, exit, drop, across, approach, end]
    let rounded = buildRoundedPolyline(raw, radius: 10)
    var minX = CGFloat.greatestFiniteMagnitude
    var minY = CGFloat.greatestFiniteMagnitude
    var maxX = -CGFloat.greatestFiniteMagnitude
    var maxY = -CGFloat.greatestFiniteMagnitude
    for p in rounded {
      if p.x < minX { minX = p.x }
      if p.y < minY { minY = p.y }
      if p.x > maxX { maxX = p.x }
      if p.y > maxY { maxY = p.y }
    }
    let mid = NSPoint(x: (drop.x + across.x) * 0.5, y: midY)
    let rect = NSRect(x: minX, y: minY, width: max(0, maxX - minX), height: max(0, maxY - minY))
    return WireGeometry(
      kind: .polyline(rounded),
      samples: rounded,
      endPoint: end,
      endTangent: NSPoint(x: 1, y: 0),
      midPoint: mid,
      bounds: rect
    )
  }

  func makeCGPath() -> CGPath {
    let path = CGMutablePath()
    switch kind {
    case let .curve(p0, cp1, cp2, p3):
      path.move(to: p0)
      path.addCurve(to: p3, control1: cp1, control2: cp2)
    case let .polyline(pts):
      guard let first = pts.first else { return path }
      path.move(to: first)
      for p in pts.dropFirst() { path.addLine(to: p) }
    }
    return path
  }

  func makePath() -> NSBezierPath {
    let path = NSBezierPath()
    switch kind {
    case let .curve(p0, cp1, cp2, p3):
      path.move(to: p0)
      path.curve(to: p3, controlPoint1: cp1, controlPoint2: cp2)
    case let .polyline(pts):
      guard let first = pts.first else { return path }
      path.move(to: first)
      for p in pts.dropFirst() { path.line(to: p) }
    }
    return path
  }

  func hitTestPath(to point: NSPoint, tolerance: CGFloat = 5.0) -> Bool {
    let pad = tolerance + 3
    guard bounds.insetBy(dx: -pad, dy: -pad).contains(point) else { return false }
    let stroked = makeCGPath().copy(
      strokingWithWidth: tolerance * 2,
      lineCap: .round,
      lineJoin: .round,
      miterLimit: 1
    )
    return stroked.contains(point)
  }

  func pointAndTangent(atFraction u: CGFloat) -> (NSPoint, NSPoint) {
    let clamped = min(1, max(0, u))
    switch kind {
    case let .curve(p0, cp1, cp2, p3):
      let p = Self.evalCubic(p0, cp1, cp2, p3, t: clamped)
      var t = Self.evalCubicTangent(p0, cp1, cp2, p3, t: clamped)
      if hypot(t.x, t.y) < 0.001 { t = endTangent }
      return (p, Self.normalized(t))
    case .polyline:
      guard samples.count >= 2 else { return (endPoint, endTangent) }
      var total: CGFloat = 0
      var segLens = [CGFloat]()
      segLens.reserveCapacity(samples.count - 1)
      for i in 0..<(samples.count - 1) {
        let len = hypot(samples[i + 1].x - samples[i].x, samples[i + 1].y - samples[i].y)
        segLens.append(len)
        total += len
      }
      guard total > 0.001 else { return (endPoint, endTangent) }
      let target = total * clamped
      var acc: CGFloat = 0
      for i in 0..<segLens.count {
        let len = segLens[i]
        if acc + len >= target || i == segLens.count - 1 {
          let localT = len > 0.001 ? (target - acc) / len : 1
          let a = samples[i], b = samples[i + 1]
          let p = NSPoint(x: a.x + (b.x - a.x) * localT, y: a.y + (b.y - a.y) * localT)
          let d = Self.normalized(NSPoint(x: b.x - a.x, y: b.y - a.y))
          return (p, d)
        }
        acc += len
      }
      return (endPoint, endTangent)
    }
  }

  func minDistance(to point: NSPoint) -> CGFloat {
    guard bounds.insetBy(dx: -8, dy: -8).contains(point) else { return .greatestFiniteMagnitude }
    guard samples.count >= 2 else { return .greatestFiniteMagnitude }
    var best = CGFloat.greatestFiniteMagnitude
    for i in 0..<(samples.count - 1) {
      let d = Self.pointToSegmentDistance(point, samples[i], samples[i + 1])
      if d < best { best = d }
    }
    return best
  }

  private static func evalCubic(_ p0: NSPoint, _ p1: NSPoint, _ p2: NSPoint, _ p3: NSPoint, t: CGFloat) -> NSPoint {
    let mt = 1 - t
    let mt2 = mt * mt
    let t2 = t * t
    let a = mt2 * mt
    let b = 3 * mt2 * t
    let c = 3 * mt * t2
    let d = t2 * t
    return NSPoint(
      x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
      y: a * p0.y + b * p1.y + c * p2.y + d * p3.y
    )
  }

  private static func evalCubicTangent(_ p0: NSPoint, _ p1: NSPoint, _ p2: NSPoint, _ p3: NSPoint, t: CGFloat) -> NSPoint {
    let mt = 1 - t
    let a = 3 * mt * mt
    let b = 6 * mt * t
    let c = 3 * t * t
    return NSPoint(
      x: a * (p1.x - p0.x) + b * (p2.x - p1.x) + c * (p3.x - p2.x),
      y: a * (p1.y - p0.y) + b * (p2.y - p1.y) + c * (p3.y - p2.y)
    )
  }

  private static func normalized(_ v: NSPoint) -> NSPoint {
    let len = hypot(v.x, v.y)
    guard len > 0.0001 else { return NSPoint(x: 1, y: 0) }
    return NSPoint(x: v.x / len, y: v.y / len)
  }

  private static func pointToSegmentDistance(_ p: NSPoint, _ a: NSPoint, _ b: NSPoint) -> CGFloat {
    let vx = b.x - a.x, vy = b.y - a.y
    let lenSq = vx * vx + vy * vy
    guard lenSq > 0.0001 else { return hypot(p.x - a.x, p.y - a.y) }
    let t = min(1, max(0, ((p.x - a.x) * vx + (p.y - a.y) * vy) / lenSq))
    let projX = a.x + t * vx
    let projY = a.y + t * vy
    return hypot(p.x - projX, p.y - projY)
  }

  private static func buildRoundedPolyline(_ pts: [NSPoint], radius: CGFloat) -> [NSPoint] {
    guard pts.count >= 3 else { return pts }
    var out = [pts[0]]
    for i in 1..<(pts.count - 1) {
      let prev = pts[i - 1], cur = pts[i], next = pts[i + 1]
      let d1 = hypot(cur.x - prev.x, cur.y - prev.y)
      let d2 = hypot(next.x - cur.x, next.y - cur.y)
      guard d1 > 1, d2 > 1 else {
        out.append(cur)
        continue
      }
      let r = min(radius, d1 * 0.45, d2 * 0.45)
      let a = NSPoint(x: cur.x + (prev.x - cur.x) * (r / d1), y: cur.y + (prev.y - cur.y) * (r / d1))
      let b = NSPoint(x: cur.x + (next.x - cur.x) * (r / d2), y: cur.y + (next.y - cur.y) * (r / d2))
      out.append(a)
      for step in 1..<4 {
        let t = CGFloat(step) / 4.0
        let mt = 1 - t
        let q = NSPoint(
          x: mt * mt * a.x + 2 * mt * t * cur.x + t * t * b.x,
          y: mt * mt * a.y + 2 * mt * t * cur.y + t * t * b.y
        )
        out.append(q)
      }
      out.append(b)
    }
    out.append(pts.last!)
    return out
  }
}

private struct WirePill: Equatable {
  let rect: NSRect
  let label: String
  let symbol: String?
  let tint: NSColor
  let pendingCount: Int
  let isOffscreenChip: Bool

  static func == (lhs: WirePill, rhs: WirePill) -> Bool {
    lhs.rect == rhs.rect
      && lhs.label == rhs.label
      && lhs.symbol == rhs.symbol
      && lhs.pendingCount == rhs.pendingCount
      && lhs.isOffscreenChip == rhs.isOffscreenChip
      && lhs.tint.isEqual(rhs.tint)
  }
}

private struct ResolvedWire {
  let route: SineItem
  let kind: BotSlice.WireRouteKind
  let geometry: WireGeometry
  let isAuto: Bool
  let status: String
  let pendingCount: Int
  let color: NSColor
  let isRunning: Bool
  var isEmphasized: Bool
  let badge: WirePill?
  let offscreenPill: WirePill?
  let tooltip: String

  func visuallyMatches(_ other: ResolvedWire) -> Bool {
    route.id == other.route.id
      && kind == other.kind
      && route.count("revision") == other.route.count("revision")
      && route["projectId"] == other.route["projectId"]
      && route["sourceShort"] == other.route["sourceShort"]
      && route["targetShort"] == other.route["targetShort"]
      && (route.count("autoSubmit") == 1 || route.flag("autoSubmit")) == (other.route.count("autoSubmit") == 1 || other.route.flag("autoSubmit"))
      && isAuto == other.isAuto
      && status == other.status
      && pendingCount == other.pendingCount
      && isRunning == other.isRunning
      && isEmphasized == other.isEmphasized
      && geometry.endPoint == other.geometry.endPoint
      && geometry.bounds == other.geometry.bounds
      && geometry.midPoint == other.geometry.midPoint
      && color.isEqual(other.color)
      && badge == other.badge
      && offscreenPill == other.offscreenPill
      && route["mode"] == other.route["mode"]
  }
}

private struct DragPreviewState: Equatable {
  let sourceId: String
  let sourceBot: String
  let startPoint: NSPoint
  let currentPoint: NSPoint
  let targetCardRect: NSRect?
  let targetJobId: String?
  let targetBotId: String?
  let targetLaneRect: NSRect?
  let isValid: Bool

  var dirtyBounds: NSRect {
    let dx = max(24, min(120, abs(currentPoint.x - startPoint.x) * 0.45))
    var rect = NSRect(
      x: min(startPoint.x, currentPoint.x) - dx - 16,
      y: min(startPoint.y, currentPoint.y) - 24,
      width: abs(currentPoint.x - startPoint.x) + dx * 2 + 150,
      height: abs(currentPoint.y - startPoint.y) + 48
    )
    if let card = targetCardRect { rect = rect.union(card.insetBy(dx: -12, dy: -12)) }
    if let lane = targetLaneRect { rect = rect.union(lane.insetBy(dx: -8, dy: -8)) }
    return rect
  }
}

private final class WeakLaneBox {
  weak var lane: (any TaskWireLaneProviding)?
  init(_ lane: any TaskWireLaneProviding) { self.lane = lane }
}

private final class WireObservationTokens {
  var scrollObservers: [NSObjectProtocol] = []
  var windowObservers: [NSObjectProtocol] = []
  var dragObservers: [NSObjectProtocol] = []
  var animTimer: Timer?
  var autoscrollTimer: Timer?

  func invalidateAll() {
    TrackShared.removeObservers(&scrollObservers)
    TrackShared.removeObservers(&windowObservers)
    TrackShared.removeObservers(&dragObservers)
    animTimer?.invalidate()
    animTimer = nil
    autoscrollTimer?.invalidate()
    autoscrollTimer = nil
  }

  func invalidateDrag() {
    TrackShared.removeObservers(&dragObservers)
    autoscrollTimer?.invalidate()
    autoscrollTimer = nil
  }

  deinit {
    invalidateAll()
  }
}

@MainActor
final class TaskWireController: ObservableObject {
  #if SINE_CHECKS
  static var frames = 0
  static var resolutions = 0
  static var selectionRepaints = 0
  #endif
  private var lanes: [String: WeakLaneBox] = [:]
  private weak var overlay: TaskWireOverlayView?
  private weak var verticalScrollView: NSScrollView?
  private weak var observedWindow: NSWindow?
  private let tokens = WireObservationTokens()

  private weak var model: SineSession?
  private weak var bots: BotSlice?
  private var routes: [SineItem] = []
  private var connectedJobIds = Set<String>()
  private var selectedJobId = ""
  private var botOrderIds: [String] = []
  private var hostVisible = false
  private var reduceMotion = false
  private var isFiltering = false
  private var tintColor: NSColor = WirePalette.green

  private var hoveredRouteId: String?
  private var hoveredJobId: String?
  private var refreshQueued = false
  private(set) var covered = false
  private(set) var interactionEpoch: UInt64 = 0
  private var animationPhase: CGFloat = 0
  private var lastTickTime: CFTimeInterval = 0
  private var lastDirtyBounds: NSRect = .null

  private(set) var isDraggingWire = false
  private(set) var isAnimating = false
  private var dragSourceId = ""
  private var dragSourceBot = ""
  private var dragStartWindowPoint: NSPoint = .zero
  private var dragLastWindowPoint: NSPoint = .zero
  private var dragTargetJobId: String?
  private var dragTargetBotId: String?
  private var lastNotifiedSourceJobId: String?
  private var dragCancelled = false
  private var dragCursorPushed = false
  private var dragCursorState: Int = 0 // 0=crosshair, 1=link, 2=copy, 3=forbidden
  private weak var dragWindow: NSWindow?
  private weak var dragSourceView: TaskWirePortView?

  private var resolvedWires: [ResolvedWire] = []
  private var routeVersion: UInt64?
  private var routeIndices = [String:[Int]]()
  private var currentDragPreview: DragPreviewState?

  func configure(
    model: SineSession,
    bots: BotSlice,
    routes: [SineItem],
    selectedJobId: String,
    botOrderIds: [String],
    windowActive: Bool,
    reduceMotion: Bool,
    tint: NSColor,
    isFiltering: Bool,
    covered: Bool = false
  ) {
    let coverageChanged = self.covered != covered
    if coverageChanged {
      interactionEpoch &+= 1
      self.covered = covered
      if covered {
        stopAnimationTimer()
        cancelWireDrag()
        hoveredJobId = nil
        hoveredRouteId = nil
        resolvedWires.removeAll()
        currentDragPreview = nil
        overlay?.toolTip = nil
        overlay?.updateContent(wires: [], dragPreview: nil, phase: 0)
      }
      for box in lanes.values { box.lane?.wireCoverageChanged() }
    }
    // Only the inbox projection changes routes. Resize, hover and selection
    // are independent of the number of offscreen edges.
    let versionChanged = self.bots !== bots || routeVersion != bots.trackVersion
    routeVersion = bots.trackVersion
    let routesChanged = versionChanged && (self.bots !== bots || !Self.sameRoutes(self.routes, routes))
    let selectionChanged = self.selectedJobId != selectedJobId
    let stateChanged =
      self.model !== model
      || self.bots !== bots
      || routesChanged
      || self.botOrderIds != botOrderIds
      || self.hostVisible != windowActive
      || self.reduceMotion != reduceMotion
      || self.isFiltering != isFiltering
      || !self.tintColor.isEqual(tint)

    self.model = model
    self.bots = bots
    self.selectedJobId = selectedJobId
    self.botOrderIds = botOrderIds
    self.hostVisible = windowActive
    self.reduceMotion = reduceMotion
    self.isFiltering = isFiltering
    self.tintColor = tint

    if routesChanged {
      self.routes = routes
      var ids = Set<String>()
      ids.reserveCapacity(routes.count * 2)
      routeIndices.removeAll(keepingCapacity: true)
      for (index,r) in routes.enumerated() {
        routeIndices[r["sourceId"],default:[]].append(index)
        routeIndices[r["targetId"],default:[]].append(index)
        let s = r["sourceId"], t = r["targetId"]
        if !s.isEmpty { ids.insert(s) }
        if !t.isEmpty { ids.insert(t) }
      }
      connectedJobIds = ids
    }
    if stateChanged || coverageChanged {
      scheduleRefresh()
    } else if selectionChanged && !covered && !refreshQueued && !resolvedWires.isEmpty {
      // Selection alone only changes emphasis. Changes to geometry, clipping,
      // routes or coverage still invalidate the full layout through the lane.
      var changed = false
      for index in resolvedWires.indices {
        let marked = emphasized(resolvedWires[index].route)
        if resolvedWires[index].isEmphasized != marked {
          resolvedWires[index].isEmphasized = marked
          changed = true
        }
      }
      if changed {
        #if SINE_CHECKS
          Self.selectionRepaints += 1
        #endif
        overlay?.updateContent(wires: resolvedWires, dragPreview: currentDragPreview, phase: animationPhase)
      }
    }
  }

  private func emphasized(_ route: SineItem) -> Bool {
    let source = route["sourceId"], target = route["targetId"]
    return hoveredRouteId == route.id
      || (!selectedJobId.isEmpty && (source == selectedJobId || target == selectedJobId))
      || (hoveredJobId != nil && (source == hoveredJobId || target == hoveredJobId))
  }

  private static func sameRoutes(_ a: [SineItem], _ b: [SineItem]) -> Bool {
    if a.count != b.count { return false }
    if a.isEmpty { return true }
    for i in 0..<a.count {
      let x = a[i], y = b[i]
      if x.id != y.id
        || x.count("revision") != y.count("revision")
        || x.count("pending") != y.count("pending")
        || x["sourceId"] != y["sourceId"]
        || x["targetId"] != y["targetId"]
        || x["sourceBot"] != y["sourceBot"]
        || x["targetBot"] != y["targetBot"]
        || x["sourceShort"] != y["sourceShort"]
        || x["targetShort"] != y["targetShort"]
        || x["status"] != y["status"]
        || x["mode"] != y["mode"]
        || x["projectId"] != y["projectId"]
        || (x.count("autoSubmit") == 1 || x.flag("autoSubmit")) != (y.count("autoSubmit") == 1 || y.flag("autoSubmit"))
      {
        return false
      }
    }
    return true
  }

  func isJobConnected(_ jobId: String) -> Bool {
    !jobId.isEmpty && connectedJobIds.contains(jobId)
  }

  func register(lane: any TaskWireLaneProviding) {
    let id = lane.wireBotId
    guard !id.isEmpty else { return }
    let alreadyRegistered = lanes[id]?.lane === lane
    lanes[id] = WeakLaneBox(lane)
    if verticalScrollView == nil {
      attachVerticalScrollIfNeeded(from: lane)
    }
    if overlay?.window != nil {
      attachWindowObservers(overlay?.window)
    }
    if !alreadyRegistered {
      scheduleRefresh()
    }
  }

  func unregister(botId: String, lane: any TaskWireLaneProviding) {
    if lanes[botId]?.lane === lane {
      lanes.removeValue(forKey: botId)
      scheduleRefresh()
    }
  }

  func attachOverlay(_ view: TaskWireOverlayView) {
    guard overlay !== view else { return }
    overlay = view
    attachWindowObservers(view.window)
    scheduleRefresh()
  }

  func detachOverlay(_ view: TaskWireOverlayView) {
    guard overlay === view else { return }
    stopAnimationTimer()
    if isDraggingWire {
      cancelWireDrag()
    }
    overlay = nil
    resolvedWires = []
    currentDragPreview = nil
    lastDirtyBounds = .null
    attachWindowObservers(nil)
    TrackShared.removeObservers(&tokens.scrollObservers)
    verticalScrollView = nil
  }

  func overlayWindowChanged(_ window: NSWindow?) {
    attachWindowObservers(window)
    if window == nil {
      stopAnimationTimer()
      if isDraggingWire { cancelWireDrag() }
    } else {
      scheduleRefresh()
    }
  }

  func setHoveredJob(_ jobId: String?) {
    guard !covered else { return }
    let normalized = (jobId?.isEmpty == false) ? jobId : nil
    guard hoveredJobId != normalized else { return }
    hoveredJobId = normalized
    guard !routes.isEmpty || isDraggingWire else { return }
    scheduleRefresh()
  }

  func scheduleRefresh() {
    guard !covered else { return }
    guard !refreshQueued else { return }
    refreshQueued = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.refreshQueued = false
      self.refreshNow()
    }
  }

  func refreshNow() {
    guard !covered else { return }
    guard let overlay, overlay.window != nil else {
      resolvedWires = []
      currentDragPreview = nil
      stopAnimationTimer()
      return
    }
    pruneDeadLanes()
    if routes.isEmpty && !isDraggingWire && resolvedWires.isEmpty && currentDragPreview == nil {
      updateAnimationClock()
      return
    }
    if verticalScrollView == nil {
      for box in lanes.values {
        if let lane = box.lane, lane.window === overlay.window {
          attachVerticalScrollIfNeeded(from: lane)
          if verticalScrollView != nil { break }
        }
      }
    }
    #if SINE_CHECKS
      Self.resolutions += 1
    #endif
    let nextWires = resolveAllWires(in: overlay)
    resolvedWires = nextWires
    if isDraggingWire {
      currentDragPreview = resolveDragPreview(in: overlay, atWindowPoint: dragLastWindowPoint)
    } else {
      currentDragPreview = nil
    }
    overlay.updateContent(wires: nextWires, dragPreview: currentDragPreview, phase: animationPhase)
    updateAnimationClock()
  }

  func hitTestInteractive(localPoint: NSPoint, windowPoint: NSPoint) -> (route: SineItem, tooltip: String)? {
    hitTestAllInteractive(localPoint: localPoint, windowPoint: windowPoint).first
  }

  func hitTestAllInteractive(localPoint: NSPoint, windowPoint: NSPoint) -> [(route: SineItem, tooltip: String)] {
    guard !covered, !isDraggingWire else { return [] }
    // Never steal clicks from output wire drag ports.
    guard !isPointOverPort(windowPoint) else { return [] }
    var out = [(route: SineItem, tooltip: String)]()
    var seen = Set<String>()
    // Priority 1: off-screen endpoint pills and static status/pending badges.
    for wire in resolvedWires.reversed() {
      let hitPill = wire.offscreenPill?.rect.insetBy(dx: -2, dy: -2).contains(localPoint) == true
      let hitBadge = wire.badge?.rect.insetBy(dx: -2, dy: -2).contains(localPoint) == true
      if (hitPill || hitBadge), seen.insert(wire.route.id).inserted {
        out.append((wire.route, wire.tooltip))
      }
    }
    // Priority 2: wire curves themselves, strictly ONLY when not over any card or resize strip.
    guard !isPointOverCardOrResizeStrip(windowPoint) else { return out }
    var curveHits = [(wire: ResolvedWire, dist: CGFloat)]()
    for wire in resolvedWires {
      if seen.contains(wire.route.id) { continue }
      if wire.geometry.hitTestPath(to: localPoint, tolerance: 5.0) {
        let d = wire.geometry.minDistance(to: localPoint)
        curveHits.append((wire, d))
      }
    }
    curveHits.sort { $0.dist < $1.dist }
    for hit in curveHits where seen.insert(hit.wire.route.id).inserted {
      out.append((hit.wire.route, hit.wire.tooltip))
    }
    return out
  }

  func setHoveredRoute(_ routeId: String?) {
    guard !covered else { return }
    guard hoveredRouteId != routeId else { return }
    hoveredRouteId = routeId
    guard !resolvedWires.isEmpty else { return }
    refreshNow()
  }

  func isActiveSourceBot(_ botId: String) -> Bool {
    guard !botId.isEmpty, let bots else { return false }
    return !bots.isBotRetired(botId)
  }

  func inspectRoute(_ route: SineItem, action: BotSlice.WireInspectAction = .inspect) {
    guard let model, let bots else { return }
    bots.inspectRoute(model, route: route, action: action)
  }

  func inspectRouteDoubleClick(_ route: SineItem) {
    guard let model, let bots else { return }
    switch BotSlice.routeKind(route) {
    case .trigger:
      let action: BotSlice.WireInspectAction = bots.canEditTriggerRoute(route) ? .edit : .inspect
      bots.inspectRoute(model, route: route, action: action)
    case .project, .reference, .revoked:
      bots.inspectRoute(model, route: route, action: .inspect)
    }
  }

  func openTaskHistory(_ jobId: String) {
    guard let model, let bots, !jobId.isEmpty else { return }
    bots.openClip(model, jobId)
  }

  func accepts(_ route: SineItem, epoch: UInt64?) -> Bool {
    guard !covered, epoch == interactionEpoch, let bots, let live = bots.routes.first(where: { $0.id == route.id }),
          live.count("revision") == route.count("revision"),
          BotSlice.routeKind(live) == BotSlice.routeKind(route),
          ["sourceId","targetId","sourceJobId","targetJobId","projectId"].allSatisfy({ live[$0] == route[$0] })
    else { bots?.staleMenu(); return false }
    return true
  }

  func makeContextMenu(for route: SineItem) -> NSMenu {
    let menu = NSMenu()
    menu.autoenablesItems = false
    let kind = BotSlice.routeKind(route)
    let from = route["sourceShort"].or(route["sourceId"].isEmpty ? "上游" : String(route["sourceId"].suffix(8)))
    let to = route["targetShort"].or(route["targetId"].isEmpty ? "新任务" : String(route["targetId"].suffix(8)))
    let rev = route.count("revision")
    let online = model?.online == true

    func addHeader(_ text: String) {
      let item = NSMenuItem(title: text, action: nil, keyEquivalent: "")
      item.isEnabled = false
      menu.addItem(item)
    }
    let epoch = interactionEpoch
    func addItem(_ id:String, _ title: String, _ symbol: String, enabled: Bool = true, action: @escaping () -> Void) {
      let tip = enabled ? nil : (online ? "当前连线不可修改，请核对端点和版本。" : "连接恢复后可操作。")
      menu.addItem(WorkbenchMenuItem(
        id: "wire." + id,
        title: title,
        symbol: symbol,
        enabled: enabled,
        toolTip: tip
      ) { [weak self] in
        if self?.accepts(route, epoch: epoch) == true { action() }
      })
    }

    switch kind {
    case .revoked:
      addHeader("已失效 · \(from) → \(to) · rev \(rev)")
      menu.addItem(.separator())
      addItem("details", "查看连线详情", "info.circle") { [weak self] in self?.inspectRoute(route, action: .inspect) }
      if !route["sourceId"].isEmpty {
        addItem("sourceHistory", "查看上游历史", "clock.arrow.circlepath") { [weak self] in self?.openTaskHistory(route["sourceId"]) }
      }
      if !route["targetId"].isEmpty {
        addItem("targetHistory", "查看目标历史", "clock.arrow.circlepath") { [weak self] in self?.openTaskHistory(route["targetId"]) }
      }
    case .project:
      addHeader("项目边 · \(from) → \(to) · 由总控管理")
      menu.addItem(.separator())
      addItem("project", "打开项目与步骤", "square.stack.3d.up") { [weak self] in self?.inspectRoute(route, action: .inspect) }
      addItem("review", "查看状态 / 提出整改", "exclamationmark.bubble") { [weak self] in self?.inspectRoute(route, action: .inspect) }
      if !route["sourceId"].isEmpty || !route["targetId"].isEmpty {
        menu.addItem(.separator())
        if !route["sourceId"].isEmpty {
          addItem("source", "查看上游任务", "arrow.up.left") { [weak self] in self?.openTaskHistory(route["sourceId"]) }
        }
        if !route["targetId"].isEmpty {
          addItem("target", "查看下游任务", "arrow.down.right") { [weak self] in self?.openTaskHistory(route["targetId"]) }
        }
      }
    case .reference:
      addHeader("普通引用 · \(from) → \(to) · 不自动执行")
      menu.addItem(.separator())
      if !route["targetId"].isEmpty {
        addItem("targetHistory", "查看目标历史", "clock.arrow.circlepath") { [weak self] in self?.inspectRoute(route, action: .inspect) }
      }
      if !route["sourceId"].isEmpty {
        addItem("sourceHistory", "查看上游历史", "arrow.up.left") { [weak self] in
          guard let self, let model = self.model else { return }
          self.bots?.openReference(model, route: route, upstream: true)
        }
      }
      menu.addItem(.separator())
      let canUnlink = online && !route["sourceJobId"].isEmpty && !route["targetJobId"].isEmpty
      addItem("unlink", "解除引用…", "link.badge.plus", enabled: canUnlink) { [weak self] in
        self?.inspectRoute(route, action: .remove)
      }
    case .trigger:
      let autoSub = route.count("autoSubmit") == 1 || route.flag("autoSubmit")
      let targetBot = bots.flatMap { b in
        b.visibleBots.first(where: { $0.id == route["targetBot"] }) ?? b.bots.first(where: { $0.id == route["targetBot"] })
      }
      let armed = targetBot?.count("armed") == 1
      let recvText = route["mode"] == "auto"
        ? (armed ? "自动接收" : "自动模式·目标ARM关(待接收)")
        : "手动接收"
      let sourceRetired = bots?.isBotRetired(route["sourceBot"]) == true
      let canEdit = online && (bots?.canEditTriggerRoute(route) == true)
      addHeader("触发边 · \(from) → \(to) · rev \(rev)")
      addHeader("自动提交: \(autoSub ? "开" : "关") · \(recvText)")
      if sourceRetired {
        addHeader("来源已停用，禁止新增投递")
      }
      menu.addItem(.separator())
      addItem("details", "查看连线详情", "info.circle") { [weak self] in self?.inspectRoute(route, action: .inspect) }
      addItem("rounds", "查看轮次与投递", "list.bullet.rectangle") { [weak self] in self?.inspectRoute(route, action: .rounds) }
      menu.addItem(.separator())
      addItem("edit", "编辑连线…", "slider.horizontal.3", enabled: canEdit) { [weak self] in
        self?.inspectRoute(route, action: .edit)
      }
      addItem("disconnect", "断开连线…", "scissors", enabled: online) { [weak self] in
        self?.inspectRoute(route, action: .remove)
      }
    }
    return menu
  }

  func makeCandidatesMenu(
    for hits: [(route: SineItem, tooltip: String)],
    doubleClick: Bool = false, context: Bool = false
  ) -> NSMenu {
    let menu = NSMenu()
    let header = NSMenuItem(title: "重叠连线（选择一条）", action: nil, keyEquivalent: "")
    header.isEnabled = false
    menu.addItem(header)
    menu.addItem(.separator())
    let epoch = interactionEpoch
    for hit in hits {
      let r = hit.route
      let kindLabel: String
      switch BotSlice.routeKind(r) {
      case .project: kindLabel = "项目"
      case .reference: kindLabel = "引用"
      case .revoked: kindLabel = "已失效"
      case .trigger: kindLabel = r["mode"] == "auto" ? "自动触发" : "手动触发"
      }
      let from = r["sourceShort"].or(String(r["sourceId"].suffix(6)))
      let to = r["targetShort"].or(r["targetId"].isEmpty ? "新任务" : String(r["targetId"].suffix(6)))
      let rev = r.count("revision")
      let title = "[\(kindLabel)] \(from) → \(to) · rev \(rev)"
      if context {
        let candidate = NSMenuItem(title:title, action:nil, keyEquivalent:"")
        candidate.submenu = makeContextMenu(for: r)
        menu.addItem(candidate)
        continue
      }
      let item = WorkbenchMenuItem(title: title) { [weak self] in
        guard self?.accepts(r,epoch:epoch) == true else { return }
        if doubleClick {
          self?.inspectRouteDoubleClick(r)
        } else {
          self?.inspectRoute(r, action: .inspect)
        }
      }
      menu.addItem(item)
    }
    return menu
  }

  // MARK: - Drag to connect

  func trackWireDrag(
    sourceId: String,
    sourceBot: String,
    window: NSWindow,
    sourceView: TaskWirePortView,
    startWindowPoint: NSPoint
  ) {
    guard !covered, !isDraggingWire, !sourceId.isEmpty, !sourceBot.isEmpty else { return }
    var started = false
    var finished = false
    dragCancelled = false

    defer {
      if started && !finished {
        cancelWireDrag()
      }
    }

    window.trackEvents(
      matching: [.leftMouseDragged, .leftMouseUp, .keyDown, .flagsChanged],
      timeout: NSEvent.foreverDuration,
      mode: .eventTracking
    ) { [weak self] nextEvent, stop in
      guard let self, let nextEvent else {
        stop.pointee = true
        return
      }
      switch nextEvent.type {
      case .leftMouseDragged:
        if !started {
          let dist = hypot(
            nextEvent.locationInWindow.x - startWindowPoint.x,
            nextEvent.locationInWindow.y - startWindowPoint.y
          )
          guard dist >= 3 else { return }
          started = true
          self.beginWireDrag(
            sourceId: sourceId,
            sourceBot: sourceBot,
            window: window,
            sourceView: sourceView,
            startWindowPoint: startWindowPoint
          )
        }
        self.updateWireDrag(atWindowPoint: nextEvent.locationInWindow)
      case .keyDown:
        if nextEvent.keyCode == 53 {
          self.dragCancelled = true
          finished = true
          if started { self.cancelWireDrag() }
          stop.pointee = true
        }
      case .leftMouseUp:
        finished = true
        stop.pointee = true
        if started {
          let sameWindow = nextEvent.window === window
          self.finishWireDrag(commitAtWindowPoint: (!self.dragCancelled && sameWindow) ? nextEvent.locationInWindow : nil)
        }
      default:
        break
      }
    }
  }

  private func beginWireDrag(
    sourceId: String,
    sourceBot: String,
    window: NSWindow,
    sourceView: TaskWirePortView,
    startWindowPoint: NSPoint
  ) {
    isDraggingWire = true
    dragSourceId = sourceId
    dragSourceBot = sourceBot
    dragStartWindowPoint = startWindowPoint
    dragLastWindowPoint = startWindowPoint
    dragTargetJobId = nil
    dragTargetBotId = nil
    dragWindow = window
    dragSourceView = sourceView
    sourceView.isDraggingSource = true

    if !dragCursorPushed {
      NSCursor.crosshair.push()
      dragCursorPushed = true
      dragCursorState = 0
    }

    installDragObservers(for: window)
    notifyLaneDragHighlights(targetJobId: nil, targetBotId: nil, force: true)
    startDragAutoscrollTimer()
    refreshNow()
  }

  private func updateWireDrag(atWindowPoint point: NSPoint) {
    guard isDraggingWire, !dragCancelled else { return }
    dragLastWindowPoint = point
    guard let overlay else { return }
    let preview = resolveDragPreview(in: overlay, atWindowPoint: point)
    currentDragPreview = preview
    notifyLaneDragHighlights(targetJobId: preview?.targetJobId, targetBotId: preview?.targetBotId)
    if let preview {
      if !preview.isValid {
        setDragCursor(3)
      } else if preview.targetJobId != nil {
        setDragCursor(1)
      } else if preview.targetBotId != nil {
        setDragCursor(2)
      } else {
        setDragCursor(0)
      }
    } else {
      setDragCursor(3)
    }
    overlay.updateContent(wires: resolvedWires, dragPreview: preview, phase: animationPhase)
  }

  private func finishWireDrag(commitAtWindowPoint point: NSPoint?) {
    guard isDraggingWire else { return }
    var commit: (sourceId: String, targetId: String, targetBot: String)?
    if !dragCancelled, let point, let overlay, let model, model.online, isActiveSourceBot(dragSourceBot) {
      if let preview = resolveDragPreview(in: overlay, atWindowPoint: point),
        preview.isValid, let targetBot = preview.targetBotId, !targetBot.isEmpty, isActiveSourceBot(targetBot)
      {
        commit = (dragSourceId, preview.targetJobId ?? "", targetBot)
      }
    }
    teardownWireDrag()
    if let commit, let model, let bots {
      bots.connect(model, sourceId: commit.sourceId, targetId: commit.targetId, targetBot: commit.targetBot)
    }
  }

  private func cancelWireDrag() {
    guard isDraggingWire else { return }
    dragCancelled = true
    teardownWireDrag()
  }

  private func teardownWireDrag() {
    tokens.invalidateDrag()
    dragSourceView?.isDraggingSource = false
    dragSourceView = nil
    if dragCursorPushed {
      NSCursor.pop()
      dragCursorPushed = false
      dragCursorState = 0
    }
    isDraggingWire = false
    dragSourceId = ""
    dragSourceBot = ""
    notifyLaneDragHighlights(targetJobId: nil, targetBotId: nil, force: true)
    dragTargetJobId = nil
    dragTargetBotId = nil
    dragWindow = nil
    currentDragPreview = nil
    refreshNow()
  }

  private func notifyLaneDragHighlights(targetJobId: String?, targetBotId: String?, force: Bool = false) {
    let src = isDraggingWire ? dragSourceId : nil
    guard force || lastNotifiedSourceJobId != src || dragTargetJobId != targetJobId || dragTargetBotId != targetBotId else { return }
    lastNotifiedSourceJobId = src
    dragTargetJobId = targetJobId
    dragTargetBotId = targetBotId
    for box in lanes.values {
      guard let lane = box.lane else { continue }
      let laneTargetJob = (lane.wireBotId == targetBotId) ? targetJobId : nil
      lane.wireDragDidChange(sourceJobId: src, targetJobId: laneTargetJob, targetBotId: targetBotId)
    }
  }

  private func setDragCursor(_ state: Int) {
    guard dragCursorPushed, dragCursorState != state else { return }
    dragCursorState = state
    switch state {
    case 1: NSCursor.dragLink.set()
    case 2: NSCursor.dragCopy.set()
    case 3: NSCursor.operationNotAllowed.set()
    default: NSCursor.crosshair.set()
    }
  }

  private func installDragObservers(for window: NSWindow) {
    TrackShared.removeObservers(&tokens.dragObservers)
    tokens.dragObservers = TrackShared.observeResign(for: window) { [weak self] in
      self?.cancelWireDrag()
    }
  }

  private func startDragAutoscrollTimer() {
    tokens.autoscrollTimer?.invalidate()
    let timer = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.performDragAutoscrollTick() }
    }
    RunLoop.main.add(timer, forMode: .eventTracking)
    RunLoop.main.add(timer, forMode: .common)
    tokens.autoscrollTimer = timer
  }

  private func performDragAutoscrollTick() {
    guard isDraggingWire, !dragCancelled, let window = dragWindow, overlay != nil else { return }
    let point = window.mouseLocationOutsideOfEventStream
    var didScroll = false

    // Horizontal autoscroll for the lane currently under pointer.
    for box in lanes.values {
      guard let lane = box.lane, lane.window === window else { continue }
      if lane.wireScrollHorizontallyIfNeeded(atWindowPoint: point) {
        didScroll = true
      }
    }

    // Vertical autoscroll for the tracks scroll view.
    if let scroll = verticalScrollView, let doc = scroll.documentView {
      let clip = scroll.contentView
      let clipRectInWin = clip.convert(clip.bounds, to: nil)
      if point.x >= clipRectInWin.minX - 16 && point.x <= clipRectInWin.maxX + 16 {
        let deltaTowardBottom = -TrackShared.edgeScrollDelta(
          value: point.y,
          minBound: clipRectInWin.minY,
          maxBound: clipRectInWin.maxY,
          edge: 34,
          outsideAllowance: 8,
          baseSpeed: 4,
          extraSpeed: 14
        )
        if deltaTowardBottom != 0 {
          let signed = clip.isFlipped ? deltaTowardBottom : -deltaTowardBottom
          let minY = doc.frame.minY
          let maxY = max(minY, doc.frame.maxY - clip.bounds.height)
          let nextY = min(maxY, max(minY, clip.bounds.origin.y + signed))
          if abs(nextY - clip.bounds.origin.y) > 0.5 {
            clip.scroll(to: NSPoint(x: clip.bounds.origin.x, y: nextY))
            scroll.reflectScrolledClipView(clip)
            didScroll = true
          }
        }
      }
    }

    if didScroll {
      refreshNow()
    }
    updateWireDrag(atWindowPoint: point)
  }

  // MARK: - Single animation clock

  private func canAnimateWindow() -> Bool {
    guard !covered, hostVisible, !reduceMotion, let window = overlay?.window else { return false }
    return window.isVisible
      && !window.isMiniaturized
      && window.occlusionState.contains(.visible)
      && !NSApp.isHidden
  }

  private func updateAnimationClock() {
    let hasVisibleRunning = resolvedWires.contains { $0.isRunning }
    let shouldAnimate = hasVisibleRunning && canAnimateWindow()
    if shouldAnimate {
      if tokens.animTimer == nil {
        isAnimating = true
        lastTickTime = CACurrentMediaTime()
        let timer = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
          MainActor.assumeIsolated { self?.animationTick() }
        }
        RunLoop.main.add(timer, forMode: .common)
        tokens.animTimer = timer
      }
    } else {
      stopAnimationTimer()
    }
  }

  private func stopAnimationTimer() {
    if tokens.animTimer != nil {
      tokens.animTimer?.invalidate()
      tokens.animTimer = nil
    }
    if isAnimating {
      isAnimating = false
      lastDirtyBounds = .null
      overlay?.needsDisplay = true
    }
  }

  private func animationTick() {
    guard canAnimateWindow(), let overlay else {
      stopAnimationTimer()
      return
    }
    var dirty = NSRect.null
    var hasRunning = false
    for wire in resolvedWires where wire.isRunning {
      hasRunning = true
      let rect = wire.geometry.bounds.insetBy(dx: -14, dy: -14)
      dirty = dirty.isNull ? rect : dirty.union(rect)
    }
    guard hasRunning else {
      stopAnimationTimer()
      return
    }
    let now = CACurrentMediaTime()
    let dt = CGFloat(min(0.1, max(0, now - lastTickTime)))
    lastTickTime = now
    #if SINE_CHECKS
    Self.frames += 1
    #endif
    animationPhase = (animationPhase + dt * 0.85).truncatingRemainder(dividingBy: 1.0)
    overlay.animationPhase = animationPhase

    if !lastDirtyBounds.isNull {
      dirty = dirty.isNull ? lastDirtyBounds : dirty.union(lastDirtyBounds)
    }
    lastDirtyBounds = dirty
    if !dirty.isNull {
      overlay.setNeedsDisplay(dirty)
    }
  }

  // MARK: - Scroll & window observers

  private func attachVerticalScrollIfNeeded(from view: NSView) {
    var cursor: NSView? = view.enclosingScrollView?.superview
    while let node = cursor {
      if let scroll = node.enclosingScrollView, scroll !== view.enclosingScrollView,
        scroll.verticalScrollElasticity != .none
      {
        guard verticalScrollView !== scroll else { return }
        let nc = NotificationCenter.default
        tokens.scrollObservers.forEach { nc.removeObserver($0) }
        tokens.scrollObservers.removeAll()
        verticalScrollView = scroll
        scroll.contentView.postsBoundsChangedNotifications = true
        scroll.contentView.postsFrameChangedNotifications = true
        tokens.scrollObservers = [
          nc.addObserver(forName: NSView.boundsDidChangeNotification, object: scroll.contentView, queue: .main) {
            [weak self] _ in
            MainActor.assumeIsolated { self?.scheduleRefresh() }
          },
          nc.addObserver(forName: NSView.frameDidChangeNotification, object: scroll.contentView, queue: .main) {
            [weak self] _ in
            MainActor.assumeIsolated { self?.scheduleRefresh() }
          },
        ]
        return
      }
      cursor = node.superview
    }
  }

  private func attachWindowObservers(_ window: NSWindow?) {
    guard observedWindow !== window else { return }
    let nc = NotificationCenter.default
    tokens.windowObservers.forEach { nc.removeObserver($0) }
    tokens.windowObservers.removeAll()
    observedWindow = window
    guard let window else { return }
    tokens.windowObservers = [
      nc.addObserver(forName: NSWindow.didResizeNotification, object: window, queue: .main) {
        [weak self] _ in
        MainActor.assumeIsolated { self?.scheduleRefresh() }
      },
      nc.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main) {
        [weak self] _ in
        MainActor.assumeIsolated { self?.updateAnimationClock() }
      },
      nc.addObserver(forName: NSWindow.didMiniaturizeNotification, object: window, queue: .main) {
        [weak self] _ in
        MainActor.assumeIsolated { self?.updateAnimationClock() }
      },
      nc.addObserver(forName: NSWindow.didDeminiaturizeNotification, object: window, queue: .main) {
        [weak self] _ in
        MainActor.assumeIsolated { self?.scheduleRefresh() }
      },
      nc.addObserver(forName: NSApplication.didHideNotification, object: nil, queue: .main) {
        [weak self] _ in
        MainActor.assumeIsolated { self?.updateAnimationClock() }
      },
      nc.addObserver(forName: NSApplication.didUnhideNotification, object: nil, queue: .main) {
        [weak self] _ in
        MainActor.assumeIsolated { self?.scheduleRefresh() }
      },
    ]
  }

  // MARK: - Live geometry resolution (no permanent coordinates)

  private func pruneDeadLanes() {
    lanes = lanes.filter { $0.value.lane != nil }
  }

  private func isPointOverPort(_ windowPoint: NSPoint) -> Bool {
    guard let window = overlay?.window else { return false }
    for box in lanes.values {
      guard let lane = box.lane, lane.window === window else { continue }
      if lane.wireHitPort(atWindowPoint: windowPoint) { return true }
    }
    return false
  }

  private func isPointOverCardOrResizeStrip(_ windowPoint: NSPoint) -> Bool {
    guard let window = overlay?.window else { return false }
    for box in lanes.values {
      guard let lane = box.lane, lane.window === window else { continue }
      if lane.wireHitPort(atWindowPoint: windowPoint) { return true }
      if lane.wireHitCard(atWindowPoint: windowPoint) != nil { return true }
      if let laneRect = lane.wireLaneWindowRect() {
        let strip = NSRect(x: laneRect.minX, y: laneRect.minY, width: laneRect.width, height: 8)
        if strip.contains(windowPoint) { return true }
      }
    }
    return false
  }

  /// Resolves a horizontal Y channel for cross-track backward wires while avoiding
  /// every lane's bottom 8pt resize strip (in overlay flipped coordinates).
  nonisolated static func safeBackwardMidY(
    srcLane: NSRect,
    dstLane: NSRect,
    resizeStrips: [NSRect],
    clearance: CGFloat = 2.5,
    viewport: NSRect? = nil
  ) -> (y: CGFloat, avoidedAll: Bool) {
    let downward = dstLane.midY > srcLane.midY
    let preferred: CGFloat
    if downward {
      preferred = (srcLane.maxY + dstLane.minY) * 0.5
    } else {
      preferred = (dstLane.maxY + srcLane.minY) * 0.5
    }
    func isClear(_ y: CGFloat) -> Bool {
      if let vp = viewport, (y < vp.minY + clearance || y > vp.maxY - clearance) { return false }
      for strip in resizeStrips {
        if y >= strip.minY - clearance && y <= strip.maxY + clearance {
          return false
        }
      }
      return true
    }
    if isClear(preferred) { return (preferred, true) }
    var candidates = [CGFloat]()
    if downward {
      candidates.append(srcLane.maxY + clearance + 1)
      candidates.append(dstLane.minY - clearance - 1)
    } else {
      candidates.append(dstLane.maxY + clearance + 1)
      candidates.append(srcLane.minY - clearance - 1)
    }
    for strip in resizeStrips {
      candidates.append(strip.maxY + clearance + 1)
      candidates.append(strip.minY - clearance - 1)
    }
    for step in 1...8 {
      let delta = CGFloat(step) * 4
      candidates.append(preferred + delta)
      candidates.append(preferred - delta)
    }
    let valid = candidates.filter(isClear)
    if let best = valid.min(by: { abs($0 - preferred) < abs($1 - preferred) }) {
      return (best, true)
    }
    let clamped = viewport.map { min($0.maxY - clearance, max($0.minY + clearance, preferred)) } ?? preferred
    return (clamped, false)
  }

  private func liveCardRect(
    jobId: String, botId: String, in overlay: TaskWireOverlayView, viewportWindowRect: NSRect
  ) -> (localRect: NSRect, windowRect: NSRect, laneRect: NSRect)? {
    guard !jobId.isEmpty, let window = overlay.window else { return nil }
    func check(_ lane: any TaskWireLaneProviding) -> (NSRect, NSRect, NSRect)? {
      guard lane.window === window,
        let rawWin = lane.wireCardWindowRect(for: jobId),
        let laneWin = lane.wireLaneWindowRect()
      else { return nil }
      let visibleClip = laneWin.intersection(viewportWindowRect)
      guard !visibleClip.isNull, rawWin.intersects(visibleClip) else { return nil }
      return (overlay.convert(rawWin, from: nil), rawWin, overlay.convert(visibleClip, from: nil))
    }
    if !botId.isEmpty, let box = lanes[botId], let lane = box.lane, let hit = check(lane) {
      return hit
    }
    for box in lanes.values {
      if let lane = box.lane, let hit = check(lane) {
        return hit
      }
    }
    return nil
  }

  private func offscreenDirection(for jobId: String, botId: String, relativeTo anchorBot: String) -> TaskWireOffscreenSide {
    if !botId.isEmpty, let lane = lanes[botId]?.lane, lane.window === overlay?.window {
      if let side = lane.wireOffscreenSide(for: jobId) {
        return side
      }
    }
    for box in lanes.values {
      if let lane = box.lane, lane.window === overlay?.window, let side = lane.wireOffscreenSide(for: jobId) {
        return side
      }
    }
    if !botId.isEmpty, !anchorBot.isEmpty, botId != anchorBot,
      let targetIdx = botOrderIds.firstIndex(of: botId),
      let anchorIdx = botOrderIds.firstIndex(of: anchorBot)
    {
      return targetIdx < anchorIdx ? .above : .below
    }
    return .right
  }

  private func resolveDragPreview(in overlay: TaskWireOverlayView, atWindowPoint point: NSPoint) -> DragPreviewState? {
    guard isDraggingWire, let window = overlay.window else { return nil }
    let viewportWin = overlay.convert(overlay.bounds, to: nil)
    let startLocal: NSPoint
    if let src = liveCardRect(jobId: dragSourceId, botId: dragSourceBot, in: overlay, viewportWindowRect: viewportWin) {
      startLocal = NSPoint(x: src.localRect.maxX, y: src.localRect.midY)
    } else {
      startLocal = overlay.convert(dragStartWindowPoint, from: nil)
    }
    let currentLocal = overlay.convert(point, from: nil)
    let online = model?.online == true
    let sourceActive = isActiveSourceBot(dragSourceBot)

    guard viewportWin.contains(point), sourceActive else {
      return DragPreviewState(
        sourceId: dragSourceId, sourceBot: dragSourceBot,
        startPoint: startLocal, currentPoint: currentLocal,
        targetCardRect: nil, targetJobId: nil, targetBotId: nil, targetLaneRect: nil, isValid: false
      )
    }

    // First check direct card hit across visible lanes.
    for box in lanes.values {
      guard let lane = box.lane, lane.window === window,
        let laneWin = lane.wireLaneWindowRect(),
        laneWin.intersection(viewportWin).contains(point),
        let hitJob = lane.wireHitCard(atWindowPoint: point)
      else { continue }
      let sameBot = !dragSourceBot.isEmpty && lane.wireBotId == dragSourceBot
      let targetActive = isActiveSourceBot(lane.wireBotId)
      let valid = online && sourceActive && targetActive && !sameBot && hitJob != dragSourceId && !lane.wireBotId.isEmpty
      let cardLocal = valid ? lane.wireCardWindowRect(for: hitJob).map { overlay.convert($0, from: nil) } : nil
      return DragPreviewState(
        sourceId: dragSourceId, sourceBot: dragSourceBot,
        startPoint: startLocal, currentPoint: valid ? (cardLocal.map { NSPoint(x: $0.minX, y: $0.midY) } ?? currentLocal) : currentLocal,
        targetCardRect: cardLocal,
        targetJobId: valid ? hitJob : nil,
        targetBotId: valid ? lane.wireBotId : nil,
        targetLaneRect: nil,
        isValid: valid
      )
    }

    // Otherwise check empty lane drop region (excluding bottom 8pt resize handle strip).
    for box in lanes.values {
      guard let lane = box.lane, lane.window === window,
        let laneWin = lane.wireLaneWindowRect()
      else { continue }
      let clipped = laneWin.intersection(viewportWin)
      guard !clipped.isNull, clipped.height > 12 else { continue }
      let dropRect = NSRect(x: clipped.minX, y: clipped.minY + 8, width: clipped.width, height: clipped.height - 8)
      if dropRect.contains(point) {
        let sameBot = !dragSourceBot.isEmpty && lane.wireBotId == dragSourceBot
        let targetActive = isActiveSourceBot(lane.wireBotId)
        let valid = online && sourceActive && targetActive && !sameBot && !lane.wireBotId.isEmpty
        return DragPreviewState(
          sourceId: dragSourceId, sourceBot: dragSourceBot,
          startPoint: startLocal, currentPoint: currentLocal,
          targetCardRect: nil,
          targetJobId: nil,
          targetBotId: valid ? lane.wireBotId : nil,
          targetLaneRect: valid ? overlay.convert(clipped, from: nil) : nil,
          isValid: valid
        )
      }
    }

    return DragPreviewState(
      sourceId: dragSourceId, sourceBot: dragSourceBot,
      startPoint: startLocal, currentPoint: currentLocal,
      targetCardRect: nil, targetJobId: nil, targetBotId: nil, targetLaneRect: nil, isValid: false
    )
  }

  private func resolveAllWires(in overlay: TaskWireOverlayView) -> [ResolvedWire] {
    guard !routes.isEmpty, overlay.window != nil else { return [] }
    let viewportWin = overlay.convert(overlay.bounds, to: nil)
    let viewport = overlay.bounds
    guard viewport.width > 1, viewport.height > 1 else { return [] }

    var result = [ResolvedWire]()
    var visible = IndexSet()
    var resizeStrips = [NSRect]()
    for box in lanes.values {
      guard let lane = box.lane, lane.window === overlay.window else { continue }
      if let laneWin = lane.wireLaneWindowRect() {
        let laneLocal = overlay.convert(laneWin, from: nil)
        let stripH = min(8, laneLocal.height)
        resizeStrips.append(NSRect(x: laneLocal.minX, y: laneLocal.maxY - stripH, width: laneLocal.width, height: stripH))
      }
      for id in lane.mountedWireCards {
        if let connected = routeIndices[id] { for index in connected { visible.insert(index) } }
      }
    }
    result.reserveCapacity(visible.count)

    var edgeSlotCounts: [String: Int] = [:]
    var sameTrackArchSlot: [String: Int] = [:]

    func nextSlot(_ key: String) -> Int {
      let n = edgeSlotCounts[key, default: 0]
      edgeSlotCounts[key] = n + 1
      return n
    }

    for i in visible {
      let route = routes[i]
      let kind = BotSlice.routeKind(route)
      let sourceId = route["sourceId"]
      let targetId = route["targetId"]
      let sourceBot = route["sourceBot"]
      let targetBot = route["targetBot"]
      let mode = route["mode"]
      let status = route["status"]
      let pendingCount = kind == .trigger ? route.count("pending") : 0
      let isAuto = kind == .trigger && mode == "auto"
      let isRunning = (kind == .trigger || kind == .project) && status == "running"
      let isEmphasized = emphasized(route)
      let color = kind == .project
        ? NSColor.systemBlue.withAlphaComponent(0.85)
        : (kind == .revoked
          ? NSColor.tertiaryLabelColor
          : wireColor(status: status, pendingCount: pendingCount))
      let tooltip = makeTooltip(route: route, kind: kind, isAuto: isAuto, status: status, pendingCount: pendingCount)

      let srcHit = liveCardRect(jobId: sourceId, botId: sourceBot, in: overlay, viewportWindowRect: viewportWin)
      let dstHit = targetId.isEmpty
        ? nil
        : liveCardRect(jobId: targetId, botId: targetBot, in: overlay, viewportWindowRect: viewportWin)

      if srcHit == nil && dstHit == nil { continue }

      if let src = srcHit, let dst = dstHit {
        let start = NSPoint(x: src.localRect.maxX, y: src.localRect.midY)
        let end = NSPoint(x: dst.localRect.minX, y: dst.localRect.midY)
        let geom: WireGeometry
        var forceFallbackLabel = false

        if sourceId == targetId {
          let archH: CGFloat = 18
          geom = .cubic(
            p0: start,
            cp1: NSPoint(x: start.x + 22, y: start.y - archH * 1.4),
            cp2: NSPoint(x: end.x - 22, y: end.y - archH * 1.4),
            p3: end
          )
        } else if abs(end.y - start.y) < 10 {
          // Same track.
          let horizontalGap = end.x - start.x
          if horizontalGap >= 0 && horizontalGap <= 26 {
            geom = .cubic(
              p0: start,
              cp1: NSPoint(x: start.x + max(6, horizontalGap * 0.4), y: start.y),
              cp2: NSPoint(x: end.x - max(6, horizontalGap * 0.4), y: end.y),
              p3: end
            )
          } else {
            let key = "arch:\(sourceBot)"
            let slot = sameTrackArchSlot[key, default: 0]
            sameTrackArchSlot[key] = slot + 1
            let topEdge = min(src.localRect.minY, dst.localRect.minY)
            let lift = min(topEdge - src.laneRect.minY + 1, 7 + CGFloat(slot % 3) * 4)
            let archY = max(src.laneRect.minY + 2, topEdge - max(5, lift))
            geom = .cubic(
              p0: start,
              cp1: NSPoint(x: start.x + 18, y: archY),
              cp2: NSPoint(x: end.x - 18, y: archY),
              p3: end
            )
          }
        } else if end.x >= start.x + 12 {
          // Cross-track left-to-right S-curve.
          let dx = max(28, min(140, (end.x - start.x) * 0.45))
          geom = .cubic(
            p0: start,
            cp1: NSPoint(x: start.x + dx, y: start.y),
            cp2: NSPoint(x: end.x - dx, y: end.y),
            p3: end
          )
        } else {
          // Cross-track backward routing via inter-track gap, avoiding bottom 8pt resize strips.
          let stub: CGFloat = 22
          let channel = Self.safeBackwardMidY(
            srcLane: src.laneRect,
            dstLane: dst.laneRect,
            resizeStrips: resizeStrips,
            viewport: viewport
          )
          forceFallbackLabel = !channel.avoidedAll
          geom = .routedBackward(from: start, to: end, stub: stub, midY: channel.y)
        }

        let badge = makeStatusBadge(
          at: geom.midPoint, status: status, pendingCount: pendingCount, color: color
        )
        let fallbackPill: WirePill?
        if forceFallbackLabel {
          let from = route["sourceShort"].or(String(sourceId.suffix(4)))
          let to = route["targetShort"].or(targetId.isEmpty ? "新卡" : String(targetId.suffix(4)))
          let label = "\(from)→\(to)"
          let sz = measurePillSize(label: label, status: status, pendingCount: pendingCount)
          let px = min(viewport.maxX - sz.width - 4, max(viewport.minX + 4, geom.midPoint.x - sz.width * 0.5))
          let py = min(src.laneRect.maxY - 10 - sz.height, max(src.laneRect.minY + 2, src.localRect.minY - sz.height * 0.5))
          fallbackPill = WirePill(
            rect: NSRect(x: px, y: py, width: sz.width, height: sz.height),
            label: label,
            symbol: statusBadgeSymbol(status: status, pendingCount: pendingCount),
            tint: color, pendingCount: pendingCount, isOffscreenChip: true
          )
        } else {
          fallbackPill = nil
        }
        result.append(ResolvedWire(
          route: route, kind: kind, geometry: geom, isAuto: isAuto, status: status,
          pendingCount: pendingCount, color: color, isRunning: isRunning,
          isEmphasized: isEmphasized, badge: fallbackPill == nil ? badge : nil,
          offscreenPill: fallbackPill, tooltip: tooltip
        ))
      } else if let src = srcHit {
        // Source visible, target off-screen or missing.
        let side = targetId.isEmpty ? .right : offscreenDirection(for: targetId, botId: targetBot, relativeTo: sourceBot)
        let short = route["targetShort"].or(targetId.isEmpty ? "新任务" : "目标")
        let label = side == .left ? "← \(short)" : (side == .above ? "↑ \(short)" : (side == .below ? "↓ \(short)" : "\(short) →"))
        let size = measurePillSize(label: label, status: status, pendingCount: pendingCount)
        let start = NSPoint(x: src.localRect.maxX, y: src.localRect.midY)
        let slot = nextSlot("out:\(sourceId):\(side)")
        let stackOffset = CGFloat(slot) * (size.height + 3)

        let pillRect: NSRect
        let end: NSPoint
        let geom: WireGeometry

        switch side {
        case .above:
          let px = min(viewport.maxX - size.width - 8, max(src.laneRect.minX + 6, start.x + 12))
          let py = max(viewport.minY + 4, src.laneRect.minY - size.height - 6) + stackOffset
          pillRect = NSRect(x: px, y: min(viewport.maxY - size.height - 4, py), width: size.width, height: size.height)
          end = NSPoint(x: pillRect.midX, y: pillRect.maxY)
          geom = .cubic(p0: start, cp1: NSPoint(x: start.x + 20, y: start.y), cp2: NSPoint(x: end.x, y: end.y + 18), p3: end)
        case .below:
          let px = min(viewport.maxX - size.width - 8, max(src.laneRect.minX + 6, start.x + 12))
          let py = min(viewport.maxY - size.height - 4, src.laneRect.maxY + 6) - stackOffset
          pillRect = NSRect(x: px, y: max(viewport.minY + 4, py), width: size.width, height: size.height)
          end = NSPoint(x: pillRect.midX, y: pillRect.minY)
          geom = .cubic(p0: start, cp1: NSPoint(x: start.x + 20, y: start.y), cp2: NSPoint(x: end.x, y: end.y - 18), p3: end)
        case .left:
          let safeLaneBottom = max(src.laneRect.minY + size.height + 2, src.laneRect.maxY - 10)
          let px = max(viewport.minX + 6, src.laneRect.minX + 6)
          let py = min(safeLaneBottom - size.height, max(src.laneRect.minY + 2, src.localRect.midY - size.height * 0.5 + (slot == 0 ? -16 : stackOffset)))
          pillRect = NSRect(x: px, y: py, width: size.width, height: size.height)
          end = NSPoint(x: pillRect.maxX, y: pillRect.midY)
          let archY = max(src.laneRect.minY + 2, src.localRect.minY - 5)
          geom = .cubic(p0: start, cp1: NSPoint(x: start.x + 16, y: archY), cp2: NSPoint(x: end.x + 16, y: archY), p3: end)
        case .right:
          let safeLaneBottom = max(src.laneRect.minY + size.height + 2, src.laneRect.maxY - 10)
          let px = max(src.laneRect.minX + 6, src.laneRect.maxX - size.width - 6)
          let baseY = src.laneRect.minY + 2 + CGFloat(slot % 3) * (size.height + 2)
          let py = min(safeLaneBottom - size.height, max(src.laneRect.minY + 2, baseY))
          pillRect = NSRect(x: px, y: py, width: size.width, height: size.height)
          end = NSPoint(x: pillRect.minX, y: pillRect.midY)
          let archY = min(src.localRect.minY - 4, pillRect.midY)
          geom = .cubic(
            p0: start,
            cp1: NSPoint(x: start.x + 18, y: max(src.laneRect.minY + 2, archY)),
            cp2: NSPoint(x: end.x - 18, y: end.y),
            p3: end
          )
        }

        let pill = WirePill(
          rect: pillRect, label: label,
          symbol: statusBadgeSymbol(status: status, pendingCount: pendingCount),
          tint: color, pendingCount: pendingCount, isOffscreenChip: true
        )
        result.append(ResolvedWire(
          route: route, kind: kind, geometry: geom, isAuto: isAuto, status: status,
          pendingCount: pendingCount, color: color, isRunning: isRunning,
          isEmphasized: isEmphasized, badge: nil, offscreenPill: pill, tooltip: tooltip
        ))
      } else if let dst = dstHit {
        // Target visible, source off-screen.
        let side = offscreenDirection(for: sourceId, botId: sourceBot, relativeTo: targetBot)
        let short = route["sourceShort"].or("来源")
        let label = side == .above ? "↑ \(short)" : (side == .below ? "↓ \(short)" : "← \(short)")
        let size = measurePillSize(label: label, status: status, pendingCount: pendingCount)
        let end = NSPoint(x: dst.localRect.minX, y: dst.localRect.midY)
        let slot = nextSlot("in:\(targetId):\(side)")
        let stackOffset = CGFloat(slot) * (size.height + 3)

        let pillRect: NSRect
        let start: NSPoint
        let geom: WireGeometry

        switch side {
        case .above:
          let px = min(viewport.maxX - size.width - 8, max(dst.laneRect.minX + 6, end.x - size.width - 10))
          let py = max(viewport.minY + 4, dst.laneRect.minY - size.height - 6) + stackOffset
          pillRect = NSRect(x: px, y: min(viewport.maxY - size.height - 4, py), width: size.width, height: size.height)
          start = NSPoint(x: pillRect.midX, y: pillRect.maxY)
          geom = .cubic(p0: start, cp1: NSPoint(x: start.x, y: start.y + 18), cp2: NSPoint(x: end.x - 20, y: end.y), p3: end)
        case .below:
          let px = min(viewport.maxX - size.width - 8, max(dst.laneRect.minX + 6, end.x - size.width - 10))
          let py = min(viewport.maxY - size.height - 4, dst.laneRect.maxY + 6) - stackOffset
          pillRect = NSRect(x: px, y: max(viewport.minY + 4, py), width: size.width, height: size.height)
          start = NSPoint(x: pillRect.midX, y: pillRect.minY)
          geom = .cubic(p0: start, cp1: NSPoint(x: start.x, y: start.y - 18), cp2: NSPoint(x: end.x - 20, y: end.y), p3: end)
        case .left, .right:
          let safeLaneBottom = max(dst.laneRect.minY + size.height + 2, dst.laneRect.maxY - 10)
          let px = min(dst.laneRect.maxX - size.width - 6, dst.laneRect.minX + 6)
          let baseY = dst.laneRect.minY + 2 + CGFloat(slot % 3) * (size.height + 2)
          let py = min(safeLaneBottom - size.height, max(dst.laneRect.minY + 2, baseY))
          pillRect = NSRect(x: px, y: py, width: size.width, height: size.height)
          start = NSPoint(x: pillRect.maxX, y: pillRect.midY)
          let archY = min(dst.localRect.minY - 4, pillRect.midY)
          geom = .cubic(
            p0: start,
            cp1: NSPoint(x: start.x + 18, y: start.y),
            cp2: NSPoint(x: end.x - 18, y: max(dst.laneRect.minY + 2, archY)),
            p3: end
          )
        }

        let pill = WirePill(
          rect: pillRect, label: label,
          symbol: statusBadgeSymbol(status: status, pendingCount: pendingCount),
          tint: color, pendingCount: pendingCount, isOffscreenChip: true
        )
        result.append(ResolvedWire(
          route: route, kind: kind, geometry: geom, isAuto: isAuto, status: status,
          pendingCount: pendingCount, color: color, isRunning: isRunning,
          isEmphasized: isEmphasized, badge: nil, offscreenPill: pill, tooltip: tooltip
        ))
      }
    }
    return result
  }

  private func wireColor(status: String, pendingCount: Int) -> NSColor {
    if status == "needs_approval" || status == "needs_verification" || status == "pending" || pendingCount > 0 {
      return WirePalette.amber
    }
    switch status {
    case "running": return tintColor
    case "completed": return WirePalette.green.withAlphaComponent(0.78)
    case "failed": return WirePalette.red
    case "queued": return NSColor.secondaryLabelColor.withAlphaComponent(0.85)
    case "cancelled": return NSColor.tertiaryLabelColor
    default: return NSColor.secondaryLabelColor.withAlphaComponent(0.68)
    }
  }

  private func statusBadgeSymbol(status: String, pendingCount: Int) -> String? {
    switch status {
    case "needs_approval": return "exclamationmark.shield.fill"
    case "needs_verification": return "exclamationmark.triangle.fill"
    case "pending": return "clock.badge.exclamationmark"
    case "failed": return "xmark.octagon.fill"
    case "cancelled": return "slash.circle.fill"
    case "queued": return "clock.fill"
    default: return pendingCount > 0 ? "exclamationmark.circle.fill" : nil
    }
  }

  private func makeStatusBadge(at center: NSPoint, status: String, pendingCount: Int, color: NSColor) -> WirePill? {
    guard let symbol = statusBadgeSymbol(status: status, pendingCount: pendingCount) else { return nil }
    let hasCount = pendingCount > 0
    let w: CGFloat = hasCount ? 32 : 18
    let h: CGFloat = 17
    let rect = NSRect(x: center.x - w * 0.5, y: center.y - h * 0.5, width: w, height: h)
    return WirePill(
      rect: rect, label: hasCount ? "\(pendingCount)" : "", symbol: symbol,
      tint: color, pendingCount: pendingCount, isOffscreenChip: false
    )
  }

  private func measurePillSize(label: String, status: String, pendingCount: Int) -> NSSize {
    let textW = ceil((label as NSString).size(withAttributes: [.font: WirePalette.pillFont]).width)
    let iconW: CGFloat = statusBadgeSymbol(status: status, pendingCount: pendingCount) != nil ? 13 : 0
    let countW: CGFloat = pendingCount > 0
      ? ceil(("\(pendingCount)" as NSString).size(withAttributes: [.font: WirePalette.countFont]).width) + 4
      : 0
    return NSSize(width: max(36, textW + iconW + countW + 12), height: 18)
  }

  private func makeTooltip(
    route: SineItem, kind: BotSlice.WireRouteKind, isAuto: Bool, status: String, pendingCount: Int
  ) -> String {
    let from = route["sourceShort"].or(route["sourceId"])
    let to = route["targetShort"].or(route["targetId"].isEmpty ? "新任务" : route["targetId"])
    switch kind {
    case .reference:
      return "普通引用 · 不自动执行 · \(from) → \(to) · 点击查看目标历史"
    case .project:
      return "项目边 · 由总控管理 · \(from) → \(to) · 点击打开项目"
    case .revoked:
      return "已失效连线 · \(from) → \(to) · 点击查看详情"
    case .trigger:
      let modeText = isAuto ? "自动触发" : "手动接收"
      let autoSub = (route.count("autoSubmit") == 1 || route.flag("autoSubmit")) ? "自动提交开" : "自动提交关"
      let statusText: String
      switch status {
      case "running": statusText = "执行中"
      case "pending": statusText = "待处理"
      case "needs_approval": statusText = "待审批"
      case "needs_verification": statusText = "待核对"
      case "queued": statusText = "排队中"
      case "completed": statusText = "已完成"
      case "failed": statusText = "失败"
      case "cancelled": statusText = "已取消"
      default: statusText = "空闲"
      }
      let pendingSuffix = pendingCount > 0 ? " · 待处理 \(pendingCount)" : ""
      return "\(modeText) · \(autoSub) · \(statusText)\(pendingSuffix) · \(from) → \(to) · 点击查看，双击编辑"
    }
  }


}

@MainActor
final class WorkbenchMenuItem: NSMenuItem {
  private let handler: () -> Void
  init(title: String, handler: @escaping () -> Void) {
    self.handler = handler
    super.init(title: title, action: #selector(trigger), keyEquivalent: "")
    target = self
  }
  convenience init(
    id: String,
    title: String,
    symbol: String,
    enabled: Bool = true,
    toolTip: String? = nil,
    handler: @escaping () -> Void
  ) {
    self.init(title: title, handler: handler)
    identifier = .init(id)
    image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
    isEnabled = enabled
    if let toolTip { self.toolTip = toolTip }
  }
  required init(coder: NSCoder) {
    self.handler = {}
    super.init(coder: coder)
  }
  @objc private func trigger() { handler() }
}

private final class WireAXElement: NSAccessibilityElement {
  private let pressAction: @MainActor () -> Bool
  private let menuAction: @MainActor () -> Bool

  init(
    pressAction: @escaping @MainActor () -> Bool,
    menuAction: @escaping @MainActor () -> Bool
  ) {
    self.pressAction = pressAction
    self.menuAction = menuAction
    super.init()
  }

  override func accessibilityPerformPress() -> Bool {
    MainActor.assumeIsolated { pressAction() }
  }

  override func accessibilityPerformShowMenu() -> Bool {
    MainActor.assumeIsolated { menuAction() }
  }
}

@MainActor
final class TaskWireOverlayView: NSView {
  weak var controller: TaskWireController?
  var animationPhase: CGFloat = 0

  private var wires: [ResolvedWire] = []
  private var dragPreview: DragPreviewState?
  private var trackingArea: NSTrackingArea?
  private var symbolCache: [String: NSImage] = [:]
  private var cachedAXElements: [WireAXElement]?

  override var isFlipped: Bool { true }
  override var isOpaque: Bool { false }

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    layer?.masksToBounds = true
    setAccessibilityElement(false)
  }

  required init?(coder: NSCoder) { nil }

  fileprivate func updateContent(wires: [ResolvedWire], dragPreview: DragPreviewState?, phase: CGFloat) {
    if wires.isEmpty && self.wires.isEmpty && dragPreview == nil && self.dragPreview == nil {
      self.animationPhase = phase
      return
    }
    let wiresSame = wires.count == self.wires.count
      && zip(wires, self.wires).allSatisfy { $0.visuallyMatches($1) }
    let previewSame = dragPreview == self.dragPreview
    let phaseSame = phase == self.animationPhase
    if wiresSame && previewSame && phaseSame {
      return
    }
    let hitChanged = wires.count != self.wires.count
      || zip(wires, self.wires).contains { a, b in
        a.offscreenPill?.rect != b.offscreenPill?.rect || a.badge?.rect != b.badge?.rect
      }
    let oldPreview = self.dragPreview
    self.wires = wires
    self.dragPreview = dragPreview
    self.animationPhase = phase
    if !wiresSame {
      cachedAXElements = nil
    }
    if hitChanged {
      window?.invalidateCursorRects(for: self)
    }
    if wiresSame && phaseSame {
      var dirty = NSRect.null
      if let oldPreview { dirty = oldPreview.dirtyBounds }
      if let dragPreview {
        dirty = dirty.isNull ? dragPreview.dirtyBounds : dirty.union(dragPreview.dirtyBounds)
      }
      if !dirty.isNull {
        setNeedsDisplay(dirty)
      }
      return
    }
    needsDisplay = true
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    if window == nil { symbolCache.removeAll() }
    controller?.overlayWindowChanged(window)
  }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    symbolCache.removeAll()
  }

  override func setFrameSize(_ newSize: NSSize) {
    let changed = frame.size != newSize
    super.setFrameSize(newSize)
    if changed { controller?.scheduleRefresh() }
  }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let trackingArea { removeTrackingArea(trackingArea) }
    let area = NSTrackingArea(
      rect: bounds,
      options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
      owner: self,
      userInfo: nil
    )
    addTrackingArea(area)
    trackingArea = area
  }

  override func hitTest(_ point: NSPoint) -> NSView? {
    guard !isHidden, alphaValue > 0, let controller else { return nil }
    let local = convert(point, from: superview)
    guard bounds.contains(local) else { return nil }
    let winPt = convert(local, to: nil)
    if controller.hitTestInteractive(localPoint: local, windowPoint: winPt) != nil {
      return self
    }
    return nil
  }

  override func resetCursorRects() {
    discardCursorRects()
    for wire in wires {
      if let pill = wire.offscreenPill { addCursorRect(pill.rect, cursor: .pointingHand) }
      if let badge = wire.badge { addCursorRect(badge.rect, cursor: .pointingHand) }
    }
  }

  override func mouseMoved(with event: NSEvent) {
    guard let controller else { return }
    let local = convert(event.locationInWindow, from: nil)
    let hit = controller.hitTestInteractive(localPoint: local, windowPoint: event.locationInWindow)
    toolTip = hit?.tooltip
    controller.setHoveredRoute(hit?.route.id)
  }

  override func mouseExited(with event: NSEvent) {
    toolTip = nil
    controller?.setHoveredRoute(nil)
  }

  override func mouseDown(with event: NSEvent) {
    guard event.buttonNumber == 0, let controller else {
      super.mouseDown(with: event)
      return
    }
    let local = convert(event.locationInWindow, from: nil)
    let hits = controller.hitTestAllInteractive(localPoint: local, windowPoint: event.locationInWindow)
    guard !hits.isEmpty else { return }
    if hits.count > 1 {
      let menu = controller.makeCandidatesMenu(for: hits, doubleClick: event.clickCount >= 2)
      menu.popUp(positioning: nil, at: local, in: self)
      return
    }
    if event.clickCount >= 2 {
      controller.inspectRouteDoubleClick(hits[0].route)
    } else {
      controller.inspectRoute(hits[0].route, action: .inspect)
    }
  }

  override func rightMouseDown(with event: NSEvent) {
    guard let menu = menu(for: event) else {
      super.rightMouseDown(with: event)
      return
    }
    NSMenu.popUpContextMenu(menu, with: event, for: self)
  }

  override func menu(for event: NSEvent) -> NSMenu? {
    guard let controller else { return nil }
    let local = convert(event.locationInWindow, from: nil)
    let hits = controller.hitTestAllInteractive(localPoint: local, windowPoint: event.locationInWindow)
    guard !hits.isEmpty else { return nil }
    if hits.count > 1 {
      return controller.makeCandidatesMenu(for: hits, context: true)
    }
    return controller.makeContextMenu(for: hits[0].route)
  }

  override func accessibilityChildren() -> [Any]? {
    guard !wires.isEmpty, let window else { return nil }
    if let cachedAXElements { return cachedAXElements }
    var built = [WireAXElement]()
    built.reserveCapacity(wires.count)
    for wire in wires {
      let route = wire.route
      let localRect = wire.offscreenPill?.rect ?? wire.badge?.rect ?? wire.geometry.bounds.insetBy(dx: -4, dy: -4)
      let screenRect = window.convertToScreen(convert(localRect, to: nil))
      let from = route["sourceShort"].or(route["sourceId"].isEmpty ? "上游" : String(route["sourceId"].suffix(6)))
      let to = route["targetShort"].or(route["targetId"].isEmpty ? "新任务" : String(route["targetId"].suffix(6)))
      let rev = route.count("revision")
      let label: String
      let help: String
      switch wire.kind {
      case .project:
        label = "项目连线 \(from) 到 \(to)，由总控管理"
        help = "点击打开项目与步骤"
      case .reference:
        label = "普通引用 \(from) 到 \(to)，不自动执行"
        help = "点击查看目标历史，右键可解除引用"
      case .revoked:
        label = "已失效连线 \(from) 到 \(to)，rev \(rev)"
        help = "点击查看详情"
      case .trigger:
        let autoSub = (route.count("autoSubmit") == 1 || route.flag("autoSubmit")) ? "自动提交开" : "自动提交关"
        let modeText = wire.isAuto ? "自动触发" : "手动接收"
        let pendingText = wire.pendingCount > 0 ? "，待处理 \(wire.pendingCount)" : ""
        label = "触发连线 \(from) 到 \(to)，rev \(rev)，\(autoSub)，\(modeText)\(pendingText)"
        help = "点击查看连线详情，双击编辑，右键显示菜单"
      }
      let epoch = controller?.interactionEpoch
      let elem = WireAXElement(
        pressAction: { [weak self] in
          guard let controller = self?.controller, controller.accepts(route,epoch:epoch) else { return false }
          controller.inspectRoute(route, action: .inspect)
          return true
        },
        menuAction: { [weak self] in
          guard let self, let controller = self.controller, controller.accepts(route,epoch:epoch) else { return false }
          let menu = controller.makeContextMenu(for: route)
          menu.popUp(positioning: nil, at: NSPoint(x: localRect.midX, y: localRect.midY), in: self)
          return true
        }
      )
      elem.setAccessibilityParent(self)
      elem.setAccessibilityRole(.button)
      elem.setAccessibilityIdentifier("wire-\(route.id)")
      elem.setAccessibilityLabel(label)
      elem.setAccessibilityHelp(help)
      elem.setAccessibilityFrame(screenRect)
      built.append(elem)
    }
    cachedAXElements = built
    return built
  }

  override func draw(_ dirtyRect: NSRect) {
    let animate = controller?.isAnimating == true

    // Pass 1: normal wires, then emphasized wires on top.
    for pass in 0...1 {
      let drawEmphasized = (pass == 1)
      for wire in wires where wire.isEmphasized == drawEmphasized {
        let relevant = wire.geometry.bounds.insetBy(dx: -16, dy: -16).intersects(dirtyRect)
          || wire.offscreenPill.map { $0.rect.insetBy(dx: -4, dy: -4).intersects(dirtyRect) } == true
          || wire.badge.map { $0.rect.insetBy(dx: -4, dy: -4).intersects(dirtyRect) } == true
        guard relevant else { continue }
        drawWire(wire, animate: animate)
      }
    }

    // Pass 2: live drag preview & drop highlights.
    if let preview = dragPreview {
      drawDragPreview(preview)
    }
  }

  private func drawWire(_ wire: ResolvedWire, animate: Bool) {
    let alpha: CGFloat = wire.isEmphasized ? 0.96 : (wire.isRunning ? 0.92 : (wire.status == "cancelled" || wire.kind == .revoked ? 0.5 : 0.78))
    let reference = wire.kind == .reference
    let strokeColor = reference ? NSColor.secondaryLabelColor : wire.color.withAlphaComponent(alpha)
    let lineWidth: CGFloat = wire.isEmphasized ? 2.25 : (reference ? 1 : (wire.isRunning ? 2.0 : (wire.kind == .project ? 1.9 : 1.65)))

    let path = wire.geometry.makePath()
    path.lineCapStyle = .round
    path.lineJoinStyle = .round

    // Subtle soft casing for readability over card edges.
    if wire.isEmphasized || wire.isRunning {
      NSColor.windowBackgroundColor.withAlphaComponent(0.65).setStroke()
      path.lineWidth = lineWidth + 2.2
      path.stroke()
    }

    if !wire.isAuto {
      let dash: [CGFloat] = reference ? [1.5, 4] : [5.5, 4.0]
      path.setLineDash(dash, count: dash.count, phase: 0)
    }
    strokeColor.setStroke()
    path.lineWidth = lineWidth
    path.stroke()

    if wire.isRunning && animate {
      // Marching directional highlight along the curve.
      let pulsePath = wire.geometry.makePath()
      pulsePath.lineCapStyle = .round
      let pattern: [CGFloat] = [8, 16]
      let period = pattern[0] + pattern[1]
      pulsePath.setLineDash(pattern, count: 2, phase: -animationPhase * period)
      NSColor.white.withAlphaComponent(0.68).setStroke()
      pulsePath.lineWidth = max(1.2, lineWidth - 0.35)
      pulsePath.stroke()

      // Moving directional beads oriented source -> target.
      for k in 0..<2 {
        let u = (animationPhase + CGFloat(k) * 0.5).truncatingRemainder(dividingBy: 1.0)
        let (pt, dir) = wire.geometry.pointAndTangent(atFraction: u)
        drawArrowhead(at: pt, direction: dir, color: wire.color, length: 6.2, halfWidth: 3.1)
      }
    }

    // Endpoint arrowhead.
    drawArrowhead(
      at: wire.geometry.endPoint,
      direction: wire.geometry.endTangent,
      color: strokeColor,
      length: wire.isEmphasized ? 7.6 : 6.6,
      halfWidth: wire.isEmphasized ? 3.8 : 3.2
    )

    if let badge = wire.badge {
      drawPill(badge, emphasized: wire.isEmphasized)
    }
    if let pill = wire.offscreenPill {
      drawPill(pill, emphasized: wire.isEmphasized)
    }
  }

  private func drawDragPreview(_ preview: DragPreviewState) {
    let accent = preview.isValid ? WirePalette.green : NSColor.secondaryLabelColor

    if preview.isValid, let laneRect = preview.targetLaneRect {
      let band = NSBezierPath(roundedRect: laneRect.insetBy(dx: 1.5, dy: 1.5), xRadius: 7, yRadius: 7)
      accent.withAlphaComponent(0.08).setFill()
      band.fill()
      accent.withAlphaComponent(0.65).setStroke()
      band.lineWidth = 1.5
      let dash: [CGFloat] = [6, 4]
      band.setLineDash(dash, count: 2, phase: 0)
      band.stroke()
    }

    if preview.isValid, let cardRect = preview.targetCardRect {
      let outline = NSBezierPath(roundedRect: cardRect.insetBy(dx: -1, dy: -1), xRadius: 7, yRadius: 7)
      accent.withAlphaComponent(0.12).setFill()
      outline.fill()
      accent.withAlphaComponent(0.95).setStroke()
      outline.lineWidth = 2
      outline.stroke()

      let port = NSPoint(x: cardRect.minX, y: cardRect.midY)
      let dot = NSBezierPath(ovalIn: NSRect(x: port.x - 5.5, y: port.y - 5.5, width: 11, height: 11))
      NSColor.windowBackgroundColor.setFill()
      dot.fill()
      accent.setFill()
      dot.fill()
    }

    let start = preview.startPoint
    let end = preview.currentPoint
    let dx = max(24, min(120, abs(end.x - start.x) * 0.45))
    let geom = WireGeometry.cubic(
      p0: start,
      cp1: NSPoint(x: start.x + dx, y: start.y),
      cp2: NSPoint(x: end.x - dx, y: end.y),
      p3: end
    )
    let path = geom.makePath()
    path.lineCapStyle = .round
    let dash: [CGFloat] = [5, 4]
    path.setLineDash(dash, count: 2, phase: 0)
    accent.withAlphaComponent(0.9).setStroke()
    path.lineWidth = 2
    path.stroke()

    drawArrowhead(at: geom.endPoint, direction: geom.endTangent, color: accent.withAlphaComponent(0.95), length: 7.5, halfWidth: 3.6)

    // Small action hint near cursor for valid empty-track drop.
    if preview.isValid && preview.targetJobId == nil && preview.targetBotId != nil {
      let label = "新建连线任务"
      let textW = ceil((label as NSString).size(withAttributes: [.font: WirePalette.pillFont]).width)
      let chipRect = NSRect(x: end.x + 10, y: end.y - 9, width: textW + 14, height: 18)
      let chip = NSBezierPath(roundedRect: chipRect, xRadius: 9, yRadius: 9)
      NSColor.windowBackgroundColor.withAlphaComponent(0.96).setFill()
      chip.fill()
      accent.withAlphaComponent(0.8).setStroke()
      chip.lineWidth = 1
      chip.stroke()
      (label as NSString).draw(
        at: NSPoint(x: chipRect.minX + 7, y: chipRect.minY + 2.5),
        withAttributes: [.font: WirePalette.pillFont, .foregroundColor: accent]
      )
    }
  }

  private func drawArrowhead(
    at tip: NSPoint, direction: NSPoint, color: NSColor, length: CGFloat, halfWidth: CGFloat
  ) {
    let perp = NSPoint(x: -direction.y, y: direction.x)
    let base = NSPoint(x: tip.x - direction.x * length, y: tip.y - direction.y * length)
    let left = NSPoint(x: base.x + perp.x * halfWidth, y: base.y + perp.y * halfWidth)
    let right = NSPoint(x: base.x - perp.x * halfWidth, y: base.y - perp.y * halfWidth)
    let arrow = NSBezierPath()
    arrow.move(to: tip)
    arrow.line(to: left)
    arrow.line(to: right)
    arrow.close()
    color.setFill()
    arrow.fill()
  }

  private func drawPill(_ pill: WirePill, emphasized: Bool) {
    let radius = pill.rect.height * 0.5
    let shape = NSBezierPath(roundedRect: pill.rect, xRadius: radius, yRadius: radius)
    NSColor.controlBackgroundColor.withAlphaComponent(emphasized ? 1.0 : 0.96).setFill()
    shape.fill()
    pill.tint.withAlphaComponent(emphasized ? 0.95 : 0.65).setStroke()
    shape.lineWidth = emphasized ? 1.4 : 1.0
    shape.stroke()

    var x = pill.rect.minX + (pill.isOffscreenChip ? 6 : 4)
    if let symbol = pill.symbol, let icon = cachedSymbol(named: symbol, color: pill.tint) {
      let sz: CGFloat = 10.5
      let y = pill.rect.midY - sz * 0.5
      icon.draw(in: NSRect(x: x, y: y, width: sz, height: sz))
      x += sz + (pill.label.isEmpty ? 0 : 3)
    }
    if !pill.label.isEmpty {
      let font = pill.isOffscreenChip ? WirePalette.pillFont : WirePalette.countFont
      let attrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: pill.isOffscreenChip ? NSColor.labelColor : pill.tint,
      ]
      let textSize = (pill.label as NSString).size(withAttributes: attrs)
      (pill.label as NSString).draw(
        at: NSPoint(x: x, y: pill.rect.midY - textSize.height * 0.5 - 0.5),
        withAttributes: attrs
      )
      if pill.isOffscreenChip && pill.pendingCount > 0 {
        let countText = "\(pill.pendingCount)"
        let cAttrs: [NSAttributedString.Key: Any] = [.font: WirePalette.countFont, .foregroundColor: pill.tint]
        let cSize = (countText as NSString).size(withAttributes: cAttrs)
        (countText as NSString).draw(
          at: NSPoint(x: x + textSize.width + 3, y: pill.rect.midY - cSize.height * 0.5 - 0.5),
          withAttributes: cAttrs
        )
      }
    }
  }

  private func cachedSymbol(named name: String, color: NSColor) -> NSImage? {
    let appearance = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua])?.rawValue ?? ""
    var resolved = color
    effectiveAppearance.performAsCurrentDrawingAppearance {
      resolved = color.usingColorSpace(.sRGB) ?? color
    }
    let r = Int((resolved.redComponent * 255).rounded())
    let g = Int((resolved.greenComponent * 255).rounded())
    let b = Int((resolved.blueComponent * 255).rounded())
    let a = Int((resolved.alphaComponent * 255).rounded())
    let key = String(format: "%@|%02X%02X%02X%02X|%@", name, r, g, b, a, appearance)
    if let cached = symbolCache[key] { return cached }
    guard let base = NSImage(systemSymbolName: name, accessibilityDescription: nil) else { return nil }
    let cfg = NSImage.SymbolConfiguration(pointSize: 10, weight: .semibold)
      .applying(.init(paletteColors: [resolved]))
    let img = base.withSymbolConfiguration(cfg) ?? base
    if symbolCache.count >= 32 {
      symbolCache.removeAll(keepingCapacity: true)
    }
    symbolCache[key] = img
    return img
  }
}

struct TaskWireOverlayHost: NSViewRepresentable {
  let controller: TaskWireController

  func makeNSView(context: Context) -> TaskWireOverlayView {
    let view = TaskWireOverlayView(frame: .zero)
    view.controller = controller
    controller.attachOverlay(view)
    return view
  }

  func updateNSView(_ view: TaskWireOverlayView, context: Context) {
    view.controller = controller
    controller.attachOverlay(view)
  }

  static func dismantleNSView(_ view: TaskWireOverlayView, coordinator: ()) {
    view.controller?.detachOverlay(view)
    view.controller = nil
  }
}
