import AppKit
import SwiftUI

typealias SineState<Value> = SwiftUI.State<Value>

enum SineStyle {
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

  static func color(_ light:Int, _ dark:Int) -> Color {
    Color(nsColor:dynamicColor(light,dark))
  }
  // Keep the shared accent used by legacy rows adaptive in both appearances.
  static let green = color(0x000000, 0xFFFFFF)
  static let inverse = color(0xFFFFFF, 0x000000)
  static let sidebar = color(0xF6F6F6, 0x161616)
  static let page = color(0xFFFFFF, 0x101010)
  static let chip = color(0xEFEFEF, 0x262626)
  static let selected = color(0xDFDFDF, 0x383838)
  static let hairline = color(0xE0E0E0, 0x353535)
  static let border = color(0xC8C8C8, 0x545454)
  static let sub = color(0x505050, 0xC6C6C6)
  static let text = color(0x171717, 0xF2F2F2)
  static let warning = color(0x282828, 0xE2E2E2)
  static let shortMeter = color(0x626262, 0xABABAB)
  static let letters = ["codex": "Codex", "antigravity": "Antigravity", "api": "API"]
  static let faces = [
    ("fern", "主色"), ("tide", "灰阶 1"), ("ember", "灰阶 2"), ("iris", "灰阶 3"),
    ("honey", "灰阶 4"), ("berry", "灰阶 5"),
  ]
  static let waves = [
    ("sine", "正弦"), ("rounded", "圆角方波"), ("triangle", "三角"), ("saw", "锯齿"), ("square", "方波"),
    ("pulse", "脉冲"),
  ]
  static func pair(_ name: String) -> (Color, Color) {
    switch name {
    case "tide": return (color(0x252525, 0xDADADA), inverse)
    case "ember": return (color(0x414141, 0xBEBEBE), inverse)
    case "iris": return (color(0x626262, 0x9D9D9D), inverse)
    case "honey": return (color(0x969696, 0x696969), green)
    case "berry": return (color(0xB8B8B8, 0x474747), green)
    default: return (green, inverse)
    }
  }
  static func status(_ key: String) -> String {
    [
      "pending": "正在准备", "running": "正在工作", "queued": "已排队", "sending": "正在发送", "waiting": "等你确认",
      "preparing": "正在准备", "starting": "正在启动", "unverified": "待核实", "failed": "未完成",
      "interrupted": "已中断", "stopping": "正在停止",
      "cancelled": "已取消", "rolled_back": "已回退", "loading": "正在读取",
    ][key] ?? ""
  }
}
typealias Ink = SineStyle

struct WaveFace: View {
  let face: String
  let wave: String
  var size: CGFloat = 36
  var active = false
  @Environment(\.accessibilityReduceMotion) private var reduce
  var body: some View {
    let tone = Ink.pair(face)
    ZStack {
      Circle().fill(tone.0)
      if active && !reduce {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: false)) { ctx in
          let t = ctx.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 60)
          shape(phase: t * 0.95, amp: 0.84 + 0.17 * sin(t * 6.28), tint: tone.1)
        }
      } else {
        shape(phase: 0, amp: 1, tint: tone.1)
      }
    }.frame(width: size, height: size).accessibilityHidden(true)
  }
  private func shape(phase: Double, amp: Double, tint: Color) -> some View {
    Canvas { context, bounds in
      var line = Path()
      for i in 0...108 {
        let u = Double(i) / 108
        let x = (u + phase).truncatingRemainder(dividingBy: 1)
        let sine = sin(x * 2 * Double.pi)
        let sample: Double
        switch wave {
        case "rounded": sample = tanh(sine * 2.6)
        case "triangle": sample = asin(sine) * 2 / Double.pi
        case "saw": sample = 2 * ((x + 0.5).truncatingRemainder(dividingBy: 1)) - 1
        case "square": sample = sine >= 0 ? 0.93 : -0.93
        case "pulse": sample = x > 0.34 && x < 0.66 ? 0.93 : -0.93
        default: sample = sine
        }
        let point = CGPoint(
          x: (0.164 + u * 0.672) * bounds.width, y: (0.5 - 0.208 * sample * amp) * bounds.height)
        if i == 0 { line.move(to: point) } else { line.addLine(to: point) }
      }
      context.stroke(
        line, with: .color(tint),
        style: .init(lineWidth: max(1.6, size * 0.07), lineCap: .round, lineJoin: .round))
    }
  }
}
struct PersonFace: View {
  let person: SineItem
  var size: CGFloat = 36
  var active = false
  var body: some View {
    WaveFace(face: person["face"], wave: person["wave"], size: size, active: active)
  }
}

struct QuietButton: ButtonStyle {
  var hot = false
  var prominent = false
  var pad: CGFloat = 8
  func makeBody(configuration: Configuration) -> some View {
    Content(config: configuration, hot: hot, prominent: prominent, pad: pad)
  }
  private struct Content: View {
    let config: ButtonStyleConfiguration
    let hot, prominent: Bool
    let pad: CGFloat
    @SineState var hover = false
    @Environment(\.isEnabled) var enabled
    var body: some View {
      config.label.font(.system(size: 14, weight: .medium)).lineLimit(1)
        .foregroundStyle(prominent ? Ink.inverse : hot ? Ink.green : Ink.sub)
        .padding(.vertical, 6).padding(.horizontal, pad)
        .background(
          prominent ? Ink.green : hover ? Color.primary.opacity(0.06) : Color.clear,
          in: RoundedRectangle(cornerRadius: 8)
        )
        .contentShape(Rectangle())
        .opacity(enabled ? (config.isPressed ? 0.58 : 1) : (prominent ? 0.56 : 0.4))
        .onHover { hover = $0 }
    }
  }
}
struct SineGlyph: View {
  let name, label: String
  var size: CGFloat = 16
  let action: () -> Void
  init(_ symbol: String, _ title: String, size: CGFloat = 16, action: @escaping () -> Void) {
    name = symbol
    label = title
    self.size = size
    self.action = action
  }
  var body: some View {
    Button(action: action) {
      Image(systemName: name).font(.system(size: size, weight: .medium)).frame(
        width: size + 4, height: size + 4)
    }
    .buttonStyle(QuietButton(pad: 6)).help(label).accessibilityLabel(label)
  }
}
struct NoticeBar: View {
  @ObservedObject var model: SineSession
  var body: some View {
    let warning = !model.message.isEmpty
    if warning || !model.notice.isEmpty {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: warning ? "exclamationmark.circle" : "checkmark.circle")
        Text(verbatim: warning ? model.message : model.notice).textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading).fixedSize(
            horizontal: false, vertical: true)
        Button {
          model.message = ""
          model.notice = ""
        } label: {
          Image(systemName: "xmark")
        }
        .buttonStyle(.plain).accessibilityLabel("关闭提示")
      }.font(.system(size: 14)).foregroundStyle(warning ? Ink.warning : Ink.green)
        .padding(12).background(
          (warning ? Ink.warning : Ink.green).opacity(0.08), in: RoundedRectangle(cornerRadius: 12)
        )
    }
  }
}
extension View {
  func card(_ color: Color = Ink.chip) -> some View {
    padding(15).background(color, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
  }
  func sineField() -> some View {
    textFieldStyle(.plain).font(.system(size: 15)).padding(10)
      .background(Ink.page, in: RoundedRectangle(cornerRadius: 9))
      .overlay(RoundedRectangle(cornerRadius: 9).stroke(Ink.border, lineWidth: 1))
  }
}
