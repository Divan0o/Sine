import AppKit
import SwiftUI

// Only the overlay observes the open state. No transient AppKit window or
// ordering transition stands between the first layout and a quick second click.
struct GearAnchor: PreferenceKey {
  static let defaultValue: Anchor<CGRect>? = nil
  static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) {
    value = nextValue() ?? value
  }
}

@MainActor final class WorkbenchMenuController: ObservableObject {
  struct Destination: Identifiable {
    let title, symbol, page, section: String
    var id: String { section.isEmpty ? page : section }
    init(_ title: String, _ symbol: String, page: String? = nil, section: String = "") {
      self.title = title
      self.symbol = symbol
      self.page = page ?? title
      self.section = section
    }
  }
  static let items = [
    Destination("设置", "gearshape", page: "通用"),
    Destination("模型连接", "point.3.connected.trianglepath.dotted"),
    Destination("工作目录", "folder"),
    Destination("Agent 控制", "switch.2", page: "安全与审批", section: "agent"),
    Destination("远程审批", "iphone", page: "安全与审批", section: "remote"),
    Destination("历史记录", "clock.arrow.circlepath"),
    Destination("帮助与诊断", "questionmark.circle"),
  ]
  // The seven destinations remain stable for Commands and the native checks.
  static let order = [0, 7, 1, 2, 3, 4, 5, 6]
  var anchorBotId: String?
  @Published private(set) var isOpen = false
  @Published private(set) var highlight = -1
  @Published private(set) var zoom = false
  private(set) weak var window: NSWindow?
  private weak var owner: BotSlice?
  private weak var session: SineSession?
  private weak var priorResponder: NSView?
  private var button: Int?
  private var monitor: Any?
  private var observers: [NSObjectProtocol] = []
  private var source: String?
  private var previous: NSPoint?
  private var corridor: Date?
  private var leave: DispatchWorkItem?
  private var keyboard = false
  private var movedEvents = false
  private let areas = NSMapTable<NSString, WorkbenchClick.HitArea>.strongToWeakObjects()
  #if SINE_CHECKS
    static var monitors = 0
    private(set) var choices = 0
  #endif
  var scaleStep: Int { session?.scaleStep ?? 10 }

  private var inlineZoom = false
  private var opensUp = false
  func register(_ area: WorkbenchClick.HitArea, inlineZoom: Bool, opensUp: Bool) {
    if area.key == "zoom" {
      self.inlineZoom = inlineZoom
      self.opensUp = opensUp
    }
    let key = area.key as NSString
    if areas.object(forKey: key) !== area { areas.setObject(area, forKey: key) }
  }
  func rect(_ id: String) -> CGRect? {
    guard let area = areas.object(forKey: id as NSString), area.window != nil,
      window == nil || area.window === window,
      area.key == id, !area.visibleRect.isEmpty
    else { return nil }
    // AppKit can report a hosting ancestor's entire visible rect here.
    let clipped = area.bounds.intersection(area.visibleRect)
    return clipped.isEmpty ? nil : area.convert(clipped, to: nil)
  }
  private func index(at p: NSPoint) -> Int {
    if zoom {
      for step in 10...15 where rect("scale-\(step)")?.contains(p) == true { return step }
      if rect("zoom-back")?.contains(p) == true { return 8 }
    }
    if rect("zoom")?.contains(p) == true { return 7 }
    for (i, item) in Self.items.enumerated() where rect(item.id)?.contains(p) == true { return i }
    return -1
  }

  private func canOpen(in window: NSWindow, bots: BotSlice, session: SineSession?) -> Bool {
    window.attachedSheet == nil && !bots.settingsNavigation.isOpen
      && session?.panel == nil && !bots.navigationBlocked
  }

  func toggle(
    in window: NSWindow?, bots: BotSlice, session: SineSession? = nil, keyboard: Bool = true
  ) {
    if isOpen {
      dismiss(restore: true)
      return
    }
    guard let window, canOpen(in: window, bots: bots, session: session) else { return }
    self.window = window
    priorResponder = window.firstResponder as? NSView
    self.session = session
    self.keyboard = keyboard
    owner = bots
    highlight = keyboard ? 0 : -1
    movedEvents = window.acceptsMouseMovedEvents
    window.acceptsMouseMovedEvents = true
    observers = TrackShared.observeResign(for: window) { [weak self] in self?.dismiss() }
    observers.append(
      NotificationCenter.default.addObserver(
        forName: NSWindow.willBeginSheetNotification, object: window, queue: .main
      ) { [weak self] _ in MainActor.assumeIsolated { self?.dismiss() } })
    monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .mouseMoved]) {
      [weak self] event in
      guard let self, let w = event.window, w === self.window else { return event }
      if w.attachedSheet != nil {
        self.dismiss()
        return event
      }
      if event.type == .mouseMoved {
        self.move(event.locationInWindow)
        return event
      }
      if (w.firstResponder as? NSTextInputClient)?.hasMarkedText() == true { return event }
      if WorkbenchWindow.PanelCommand.match(event.charactersIgnoringModifiers, flags: event.modifierFlags) != nil {
        return event
      }
      return self.key(event.keyCode, flags: event.modifierFlags, repeated: event.isARepeat)
        ? nil : event
    }
    #if SINE_CHECKS
      if monitor != nil { Self.monitors += 1 }
    #endif
    isOpen = true
  }

  @discardableResult func key(
    _ code: UInt16, flags: NSEvent.ModifierFlags = [], repeated: Bool = false
  ) -> Bool {
    guard isOpen else { return false }
    if !flags.intersection([.command, .control, .option]).isEmpty {
      // Input-source switching and app shortcuts stay with the system. The
      // covered text editor must not receive delete, paste, undo or movement.
      if code == 49 { return false }
      if flags.contains(.command) {
        // WorkbenchWindow already handled its panel shortcuts. Forward only
        // application commands, window management and system shortcuts.
        return ![4,12,13,24,27,29,40,43,44,45,46,48,50].contains(code)
      }
      return true
    }
    if flags.contains(.shift) { return true }
    keyboard = true
    cancelLeave()
    switch code {
    case 53:
      if !repeated { if zoom { collapse() } else { dismiss(restore: true) } }
    case 123: if zoom { collapse() }
    case 124: if highlight == 7 { expand(keyboard: true) }
    case 125, 126:
      let list = zoom ? (inlineZoom ? [8] : []) + Array(10...15)
        : (opensUp ? Array(Self.order.reversed()) : Self.order)
      let delta = code == 125 ? 1 : -1
      let start = list.firstIndex(of: highlight) ?? (delta == 1 ? -1 : 0)
      highlight = list[(start + delta + list.count) % list.count]
    case 36, 76, 49:
      if flags.contains(.function) && code == 49 { return false }
      if !repeated && highlight >= 0 { choose(highlight) }
    default: break  // No keystrokes reach a covered editor.
    }
    return true
  }

  func press(
    _ id: String, in window: NSWindow?, session: SineSession?, at point: NSPoint, button: Int
  ) {
    guard self.button == nil else { return }
    if id == "gear", let session {
      toggle(in: window, bots: session.botSlice, session: session, keyboard: false)
      if isOpen {
        source = id
        self.button = button
      }
      return
    }
    guard isOpen else { return }
    if id == "close-menu" {
      dismiss()
      return
    }
    previous = point
    self.button = button
    cancelLeave()
    source = id
    keyboard = false
    hover(index(at: point))
  }
  func release(at point: NSPoint, button: Int) {
    guard isOpen, self.button == button, let key = source else { return }
    self.button = nil
    source = nil
    if key == "gear", rect("gear")?.contains(point) == true { return }
    if key == "zoom", zoom, rect("zoom-back") != nil { return }
    let hit = index(at: point)
    guard hit != -1 else {
      dismiss()
      return
    }
    guard key == "gear" || rect(key)?.contains(point) == true else { return }
    choose(hit)
  }

  // Only protect movement towards the visible child. A click always wins immediately.
  private func aiming(_ p: NSPoint, from start: NSPoint) -> Bool {
    guard let a = rect("scale-10"), let b = rect("scale-15"), let parent = rect("zoom") else {
      return false
    }
    let child = a.union(b).insetBy(dx: 0, dy: -8)
    let x = child.midX < parent.midX ? child.maxX : child.minX
    let span = x - start.x
    guard abs(span) > 1 else { return false }
    let t = (p.x - start.x) / span
    guard t > 0, t <= 1 else { return false }
    let projected = start.y + (p.y - start.y) / t
    return projected >= child.minY && projected <= child.maxY
  }

  func move(_ p: NSPoint, button: Int? = nil) {
    guard isOpen, button == nil || button == self.button else { return }
    keyboard = false
    let next = index(at: p)
    if zoom && next < 7, let prev = previous, aiming(p, from: prev) {
      let started = corridor ?? Date()
      corridor = started
      let remaining = 0.18 - Date().timeIntervalSince(started)
      if remaining > 0 {
        leave?.cancel()
        let pending = DispatchWorkItem { [weak self] in self?.hover(next) }
        leave = pending
        DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: pending)
        return
      }
    }
    previous = p
    hover(next)
  }
  private func cancelLeave() {
    leave?.cancel()
    leave = nil
    corridor = nil
  }
  private func hover(_ next: Int) {
    cancelLeave()
    if next == 7 && !inlineZoom {
      expand(keyboard: false)
      return
    }
    if next < 7 && zoom { zoom = false }
    if highlight != next { highlight = next }
  }
  private func expand(keyboard: Bool) {
    if !zoom { zoom = true }
    let next = keyboard ? scaleStep : 7
    if highlight != next { highlight = next }
  }
  private func collapse() {
    zoom = false
    highlight = 7
  }
  func choose(_ index: Int) {
    guard isOpen else { return }
    guard let owner, let window, canOpen(in: window, bots: owner, session: session) else {
      dismiss()
      return
    }
    cancelLeave()
    if index == 7 {
      expand(keyboard: keyboard)
      return
    }
    if index == 8 {
      collapse()
      return
    }
    if zoom, (10...15).contains(index), let session {
      dismiss(restore: true)
      session.setScaleStep(index)
      return
    }
    guard Self.items.indices.contains(index) else { return }
    #if SINE_CHECKS
      choices += 1
    #endif
    let destination = Self.items[index]
    dismiss()
    owner.settingsNavigation.section = destination.section
    owner.settingsPage = destination.page
  }
  func dismiss(restore: Bool = false) {
    guard isOpen else { return }
    let current = window
    let responder = priorResponder
    priorResponder = nil
    button = nil
    cancelLeave()
    TrackShared.removeObservers(&observers)
    if let monitor {
      NSEvent.removeMonitor(monitor)
      #if SINE_CHECKS
        Self.monitors -= 1
      #endif
    }
    window?.acceptsMouseMovedEvents = movedEvents
    monitor = nil
    source = nil
    previous = nil
    window = nil
    session = nil
    owner = nil
    if zoom { zoom = false }
    isOpen = false
    if restore, let current, current.isKeyWindow, current.attachedSheet == nil,
      let responder, responder.window === current, !responder.isHiddenOrHasHiddenAncestor,
      responder.acceptsFirstResponder, responder !== current.firstResponder
    {
      current.makeFirstResponder(responder)
    }
  }
}

struct WorkbenchMenuOverlay: View {
  @ObservedObject var controller: WorkbenchMenuController
  let anchor: Anchor<CGRect>
  let scale: CGFloat

  var body: some View {
    let open = controller.isOpen
    GeometryReader { proxy in
      GearContents(controller: controller, button: proxy[anchor], size: proxy.size, scale: scale,
                   zoom: controller.zoom, highlight: controller.highlight)
        .equatable()
    }
    .opacity(open ? 1 : 0).allowsHitTesting(open).accessibilityHidden(!open)
  }
}

// Pressing the gear only uncovers an existing hit map. Changing selection,
// geometry or zoom still updates it synchronously, including on the first click.
private struct GearContents: View, Equatable {
  let controller: WorkbenchMenuController
  let button: CGRect
  let size: CGSize
  let scale: CGFloat
  let zoom: Bool
  let highlight: Int
  private var scaleStep: Int { SineSession.scaleStep(Double(scale)) }
  nonisolated static func == (a: Self, b: Self) -> Bool {
    a.controller === b.controller && a.button == b.button && a.size == b.size &&
      a.scale == b.scale && a.zoom == b.zoom && a.highlight == b.highlight
  }
  var body: some View {
    ZStack(alignment: .topLeading) {
      let width = min(238 * scale, max(1, size.width - 16))
      let sub = min(146 * scale, width)
      let row = 30 * scale
      let x = max(8, min(size.width - width - 8, button.maxX - width))
      let left = x >= size.width - x - width
      let inline = max(x, size.width - x - width) < sub + 12
      let height = row * 8 + 40
      let below = size.height - button.maxY - 12
      let up = below < height && button.minY - 12 > below
      let h = min(height, max(1, up ? button.minY - 12 : below))
      let y = up ? button.minY - h - 4 : button.maxY + 4
      WorkbenchClick(key: "close-menu", menu: controller) { _ in }
        .frame(maxWidth: .infinity, maxHeight: .infinity).accessibilityHidden(true)
      if inline && zoom {
        panel(width, min(h, row * 7 + 10), row * 7 + 10) { zoomRows(row, inline: true) }.offset(
          x: x, y: y)
      } else {
        panel(width, h, height) { entries(row, left: left, up: up, inline: inline) }.offset(x: x, y: y)
        if zoom {
          let childHeight = min(row * 6 + 10, size.height - 16)
          panel(sub, childHeight, row * 6 + 10) { zoomRows(row, inline: false) }
            .offset(
              x: left ? x - sub - 4 : x + width + 4,
              y: max(8, min(y + row, size.height - childHeight - 8)))
        }
      }
    }
  }

  private func panel<C: View>(
    _ width: CGFloat, _ height: CGFloat, _ total: CGFloat, @ViewBuilder content: @escaping () -> C
  ) -> some View {
    Group {
      if total > height {
        ScrollViewReader { reader in
          ScrollView { content() }.onChange(of: highlight) { _, i in reader.scrollTo(i) }
        }
      } else {
        content()
      }
    }
    .frame(width: width, height: height, alignment: .top)
    .background(Ink.page, in: RoundedRectangle(cornerRadius: 10))
    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Ink.border))
    .shadow(color: .black.opacity(0.16), radius: 9, y: 3)
  }

  private func entries(_ row: CGFloat, left: Bool, up: Bool, inline: Bool) -> some View {
    VStack(spacing: 0) {
      let order = WorkbenchMenuController.order
      ForEach(up ? Array(order.reversed()) : order, id: \.self) { index in
        if (up ? [7, 2, 4] : [1, 3, 5]).contains(index) { Divider().frame(height: 10) }
        if index == 7 {
          option(7, "zoom", "界面缩放", "textformat.size", row, inline: inline, up: up) {
            Text("\(scaleStep * 10)%")
            Image(systemName: left ? "chevron.left" : "chevron.right")
          }
        } else {
          let item = WorkbenchMenuController.items[index]
          option(index, item.id, item.title, item.symbol, row) {
            if index == 0 { Text("⌘,") }
          }
        }
      }
    }.padding(5)
  }
  private func zoomRows(_ row: CGFloat, inline: Bool) -> some View {
    VStack(spacing: 0) {
      if inline { option(8, "zoom-back", "返回", "chevron.left", row) { EmptyView() } }
      ForEach(10...15, id: \.self) { step in
        option(
          step, "scale-\(step)", "\(step * 10)%", step == scaleStep ? "checkmark" : "",
          row
        ) { EmptyView() }
      }
    }.padding(5)
  }
  private func option<T: View>(
    _ index: Int, _ key: String, _ title: String, _ symbol: String, _ row: CGFloat,
    inline: Bool = false, up: Bool = false, @ViewBuilder trailing: () -> T
  ) -> some View {
    let marked = highlight == index || (zoom && index == 7)
    return Button {
      controller.choose(index)
    } label: {
      HStack(spacing: 9) {
        Image(systemName: symbol.isEmpty ? "checkmark" : symbol).opacity(symbol.isEmpty ? 0 : 1)
          .font(.system(size: 15 * scale)).frame(width: 17 * scale)
        Text(verbatim: title).lineLimit(1)
        Spacer(minLength: 2)
        trailing().foregroundStyle(Ink.sub)
      }
      .font(.system(size: 13 * scale)).padding(.horizontal, 10).frame(height: row)
      .background(marked ? Ink.text.opacity(0.1) : .clear, in: RoundedRectangle(cornerRadius: 5))
      .contentShape(Rectangle())
    }.buttonStyle(.plain)
      .accessibilityIdentifier(index == 0 ? "settings" : "gear-" + key)
      .accessibilityLabel(Text(title))
      .accessibilityAddTraits(index == scaleStep ? .isSelected : [])
      .accessibilityHint(index == 0 ? "快捷键 Command 逗号" : index == 7 ? "向右展开缩放选项" : "")
      .accessibilityValue(
        Text(
          index == 7
            ? "子菜单 \(scaleStep * 10)%" : index == scaleStep ? "已选中" : "")
      )
      .overlay { WorkbenchClick(key: key, menu: controller, inlineZoom: inline, opensUp: up) { _ in }.accessibilityHidden(true) }
      .id(index)
  }
}
