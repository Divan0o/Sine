import AppKit
import SwiftUI

// Density changes resize the visible strips, not the entire workspace.
@MainActor final class ClipDensity: ObservableObject {
  static let minValue = -1
  static let maxValue = 2
  static let defaultValue = 1
  @Published fileprivate(set) var value: Int = ClipDensity.defaultValue
  static func width(_ value: Int) -> CGFloat {
    switch value {
    case ...(-1): return 96
    case 0: return 130
    case 1: return 155
    default: return 195
    }
  }
}

@MainActor
final class WorkbenchLayout: ObservableObject {
  static let minWidth: CGFloat = 216
  static let defaultMaxWidth: CGFloat = 294
  static let maxWidthCap: CGFloat = 520
  static let maxWidthFraction: CGFloat = 0.45
  static let minContentWidth: CGFloat = 480
  static let overlayThreshold: CGFloat = 696
  static let defaultFraction: CGFloat = 0.222

  nonisolated static let defaultTrackHeight: CGFloat = 60
  static let minTrackHeight: CGFloat = 60
  static let maxTrackHeight: CGFloat = 180
  static let minCardHeight: CGFloat = 44
  static let maxCardHeight: CGFloat = 66
  static let minTrackVerticalPadding: CGFloat = 8

  private enum Keys {
    static let collapsed = "workbench.sidebar.collapsed"
    static let density = "workbench.sidebar.density"
    static let width = "workbench.sidebar.width"
    static let trackHeightPrefix = "workbench.track.height."
  }

  private let defaults: UserDefaults
  #if SINE_CHECKS
    private let ephemeralSuite: String?
  #endif

  @Published var collapsed: Bool {
    didSet {
      defaults.set(collapsed, forKey: Keys.collapsed)
    }
  }

  let zoom = ClipDensity()
  var density: Int {
    get { zoom.value }
    set {
      let clamped = Self.clampDensity(newValue)
      guard zoom.value != clamped else { return }
      zoom.value = clamped
      defaults.set(clamped, forKey: Keys.density)
    }
  }

  @Published private(set) var storedWidth: CGFloat?
  @Published private(set) var trackHeights: [String: CGFloat] = [:]
  private var missingTrackHeights = Set<String>()
  var clipWidth: CGFloat { ClipDensity.width(density) }

  static func clampTrackHeight(_ value: CGFloat) -> CGFloat {
    guard value.isFinite else { return defaultTrackHeight }
    return min(maxTrackHeight, max(minTrackHeight, value))
  }

  static func cardHeight(for trackHeight: CGFloat) -> CGFloat {
    let safe = clampTrackHeight(trackHeight)
    return min(maxCardHeight, max(minCardHeight, safe - minTrackVerticalPadding * 2))
  }

  static func cardY(for trackHeight: CGFloat) -> CGFloat {
    let safe = clampTrackHeight(trackHeight)
    let cardH = cardHeight(for: safe)
    return floor(((safe - cardH) * 0.5) * 2) * 0.5
  }

  private static func trackHeightKey(for botId: String) -> String {
    Keys.trackHeightPrefix + botId
  }

  func trackHeight(for botId: String) -> CGFloat {
    guard !botId.isEmpty else { return Self.defaultTrackHeight }
    if let live = trackHeights[botId] {
      return Self.clampTrackHeight(live)
    }
    if missingTrackHeights.contains(botId) {
      return Self.defaultTrackHeight
    }
    if let number = defaults.object(forKey: Self.trackHeightKey(for: botId)) as? NSNumber {
      let saved = CGFloat(number.doubleValue)
      if saved.isFinite {
        return Self.clampTrackHeight(saved)
      }
    }
    missingTrackHeights.insert(botId)
    return Self.defaultTrackHeight
  }

  func hasLiveTrackHeight(for botId: String) -> Bool {
    trackHeights[botId] != nil
  }

  func setTrackHeight(_ height: CGFloat, for botId: String) {
    guard !botId.isEmpty, height.isFinite else { return }
    let clamped = Self.clampTrackHeight(height)
    missingTrackHeights.remove(botId)
    if trackHeights[botId] != clamped {
      trackHeights[botId] = clamped
    }
  }

  func commitTrackHeight(for botId: String) {
    guard !botId.isEmpty, let value = trackHeights[botId] else { return }
    let clamped = Self.clampTrackHeight(value)
    defaults.set(Double(clamped), forKey: Self.trackHeightKey(for: botId))
    missingTrackHeights.remove(botId)
  }

  func revertTrackHeight(for botId: String, to previous: CGFloat?) {
    guard !botId.isEmpty else { return }
    if let previous, previous.isFinite {
      let clamped = Self.clampTrackHeight(previous)
      missingTrackHeights.remove(botId)
      if trackHeights[botId] != clamped {
        trackHeights[botId] = clamped
      }
    } else {
      trackHeights.removeValue(forKey: botId)
    }
  }

  func resetTrackHeight(for botId: String) {
    guard !botId.isEmpty else { return }
    defaults.removeObject(forKey: Self.trackHeightKey(for: botId))
    missingTrackHeights.insert(botId)
    if trackHeights.removeValue(forKey: botId) == nil {
      objectWillChange.send()
    }
  }

  init(defaults: UserDefaults? = nil) {
    #if SINE_CHECKS
      if let defaults {
        self.defaults = defaults
        self.ephemeralSuite = nil
      } else {
        let suite = "com.divano.sine.workbench.checks.\(UUID().uuidString)"
        let store = UserDefaults(suiteName: suite) ?? .standard
        store.removePersistentDomain(forName: suite)
        self.defaults = store
        self.ephemeralSuite = suite
      }
    #else
      self.defaults = defaults ?? .standard
    #endif

    self.collapsed = (self.defaults.object(forKey: Keys.collapsed) as? Bool) ?? false
    if let rawDensity = self.defaults.object(forKey: Keys.density) as? Int {
      self.zoom.value = Self.clampDensity(rawDensity)
    } else {
      self.zoom.value = 1
    }
    if let number = self.defaults.object(forKey: Keys.width) as? NSNumber {
      let saved = CGFloat(number.doubleValue)
      self.storedWidth = saved.isFinite && saved > 0 ? saved : nil
    } else {
      self.storedWidth = nil
    }
  }

  #if SINE_CHECKS
    deinit {
      if let suite = ephemeralSuite {
        UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite)
      }
    }
  #endif

  func usesOverlay(_ available: CGFloat) -> Bool {
    available.isFinite && available < Self.overlayThreshold
  }

  func bounds(for available: CGFloat) -> ClosedRange<CGFloat> {
    let safe = available.isFinite ? max(0, available) : Self.overlayThreshold
    if safe < Self.overlayThreshold {
      let upper = min(Self.maxWidthCap, safe * Self.maxWidthFraction)
      let lower = min(Self.minWidth, upper)
      return lower...upper
    }
    let upper = min(Self.maxWidthCap, safe * Self.maxWidthFraction, safe - Self.minContentWidth)
    return Self.minWidth...max(Self.minWidth, upper)
  }

  func width(_ available: CGFloat) -> CGFloat {
    guard !collapsed else { return 0 }
    let range = bounds(for: available)
    let target = storedWidth ?? Self.defaultWidth(for: available)
    return Self.clamp(target, to: range)
  }

  func resize(_ width: CGFloat, available: CGFloat) {
    guard !collapsed, width.isFinite else { return }
    let clamped = Self.clamp(width, to: bounds(for: available))
    if storedWidth != clamped { storedWidth = clamped }
  }

  func commitWidth() {
    if let width = storedWidth, width.isFinite, width > 0 {
      defaults.set(Double(width), forKey: Keys.width)
    } else {
      defaults.removeObject(forKey: Keys.width)
    }
  }

  func resetWidth() {
    storedWidth = nil
    defaults.removeObject(forKey: Keys.width)
  }

  private static func defaultWidth(for available: CGFloat) -> CGFloat {
    guard available.isFinite, available > 0 else { return minWidth }
    return min(defaultMaxWidth, max(minWidth, available * defaultFraction))
  }

  private static func clampDensity(_ value: Int) -> Int {
    min(ClipDensity.maxValue, max(ClipDensity.minValue, value))
  }

  private static func clamp(_ value: CGFloat, to range: ClosedRange<CGFloat>) -> CGFloat {
    min(range.upperBound, max(range.lowerBound, value))
  }
}

// Only this non-destructive handle accepts the click that activates the window.
// Keep approval and send buttons on the normal first-click policy.
private struct SplitHandle: NSViewRepresentable {
  let layout: WorkbenchLayout
  let available: CGFloat
  let direction: CGFloat
  @Binding var dragging: Bool

  func makeNSView(context: Context) -> Handle { Handle(frame: .zero) }
  func updateNSView(_ view: Handle, context: Context) { view.owner = self }

  final class Handle: NSView {
    var owner: SplitHandle?
    private var start: (x: CGFloat, width: CGFloat)?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
      guard let owner, event.buttonNumber == 0 else { return }
      if event.clickCount == 2 {
        start = nil
        owner.layout.resetWidth()
      } else {
        start = (event.locationInWindow.x, owner.layout.width(owner.available))
      }
    }

    override func mouseDragged(with event: NSEvent) {
      guard let owner, let start else { return }
      let delta = event.locationInWindow.x - start.x
      if !owner.dragging {
        guard abs(delta) >= 2 else { return }
        owner.dragging = true
      }
      owner.layout.resize(start.width + owner.direction * delta, available: owner.available)
    }

    override func mouseUp(with event: NSEvent) {
      defer { start = nil }
      guard let owner, start != nil, owner.dragging else { return }
      mouseDragged(with: event)
      owner.dragging = false
      owner.layout.commitWidth()
    }
  }
}

struct WorkbenchSplit: View {
  @ObservedObject var layout: WorkbenchLayout
  let available: CGFloat

  @Environment(\.layoutDirection) private var layoutDirection
  @FocusState private var focused: Bool
  @SineState private var hovering = false
  @SineState private var dragging = false
  @SineState private var cursorPushed = false

  private static let hitWidth: CGFloat = 12
  private static let step: CGFloat = 16
  private static let largeStep: CGFloat = 48

  private var direction: CGFloat {
    layoutDirection == .rightToLeft ? 1 : -1
  }

  var body: some View {
    if !layout.collapsed {
      Rectangle()
        .fill(dragging ? Ink.sub : hovering ? Ink.sub.opacity(0.75) : Ink.hairline)
        .frame(width: 1)
        .frame(maxHeight: .infinity)
        .overlay {
          ZStack {
            if focused {
              Rectangle()
                .fill(Ink.green.opacity(0.85))
                .frame(width: 2)
            }
            SplitHandle(
              layout: layout, available: available, direction: direction, dragging: $dragging)
          }
          .frame(width: Self.hitWidth)
          .frame(maxHeight: .infinity)
          .contentShape(Rectangle())
          .onHover { inside in
            hovering = inside
            setCursor(active: inside || dragging)
          }
          .onChange(of: dragging) { _, active in setCursor(active: active || hovering) }
        }
        .focusable()
        .focused($focused)
        .focusEffectDisabled()
        .onKeyPress(keys: [.leftArrow, .rightArrow]) { press in
          let magnitude: CGFloat = press.modifiers.contains(.shift) ? Self.largeStep : Self.step
          let sign: CGFloat = press.key == .rightArrow ? 1 : -1
          nudge(sign * magnitude * direction)
          return .handled
        }
        .accessibilityElement(children: .ignore)
        .accessibilityIdentifier("splitter")
        .accessibilityLabel("侧栏宽度分隔条")
        .accessibilityValue("\(Int(layout.width(available).rounded())) pt")
        .accessibilityHint("左右拖动或使用方向键调整侧栏宽度，双击重置")
        .accessibilityAdjustableAction { action in
          switch action {
          case .increment: nudge(Self.step)
          case .decrement: nudge(-Self.step)
          @unknown default: break
          }
        }
        .accessibilityAction(named: Text("重置宽度")) {
          layout.resetWidth()
        }
        .onDisappear {
          finishActiveDragIfNeeded()
          setCursor(active: false)
        }
    }
  }

  private func nudge(_ delta: CGFloat) {
    let current = layout.width(available)
    layout.resize(current + delta, available: available)
    layout.commitWidth()
  }

  private func setCursor(active: Bool) {
    if active && !cursorPushed {
      NSCursor.resizeLeftRight.push()
      cursorPushed = true
    } else if !active && cursorPushed {
      NSCursor.pop()
      cursorPushed = false
    }
  }

  private func finishActiveDragIfNeeded() {
    guard dragging else { return }
    dragging = false
    layout.commitWidth()
  }
}

enum TaskMoveDrop {
  static func reordered(_ ids: [String], from: String, before target: String?) -> [String]? {
    guard !from.isEmpty,
      !ids.contains(""),
      Set(ids).count == ids.count,
      let sourceIndex = ids.firstIndex(of: from)
    else { return nil }

    var next = ids
    let item = next.remove(at: sourceIndex)

    if let target {
      guard !target.isEmpty,
        target != from,
        let targetIndex = next.firstIndex(of: target)
      else { return nil }
      next.insert(item, at: targetIndex)
    } else {
      next.append(item)
    }

    return next == ids ? nil : next
  }

  static func canMove(_ ids: [String], from: String, to target: String?) -> Bool {
    reordered(ids, from: from, before: target) != nil
  }
}
