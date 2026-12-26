import AppKit
import UniformTypeIdentifiers
import ImageIO

enum PulseIcon {
    private static let pts: [(CGFloat, CGFloat)] = [(19, 52), (28, 52), (33, 46), (39, 58), (47, 22), (56, 78), (64, 46), (69, 52), (81, 52)]

    static let svg: String = {
        let d = pts.enumerated().map { ($0.offset == 0 ? "M" : "L") + "\(Int($0.element.0)) \(Int($0.element.1))" }.joined(separator: " ")
        return """
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">\
        <rect x="8" y="8" width="84" height="84" rx="19" fill="#000"/>\
        <path d="\(d)" fill="none" stroke="#fff" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round"/>\
        </svg>
        """
    }()

    static func draw(in rect: NSRect) {
        let s = min(rect.width, rect.height)
        guard s > 0 else { return }
        let u = s / 100, ox = rect.midX - s / 2, oy = rect.midY - s / 2
        let p: (CGFloat, CGFloat) -> NSPoint = { NSPoint(x: ox + $0 * u, y: oy + (100 - $1) * u) }
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSColor.black.setFill()
        NSBezierPath(roundedRect: NSRect(x: ox + 8 * u, y: oy + 8 * u, width: 84 * u, height: 84 * u), xRadius: 19 * u, yRadius: 19 * u).fill()
        let path = NSBezierPath()
        for (i, pt) in pts.enumerated() {
            if i == 0 { path.move(to: p(pt.0, pt.1)) } else { path.line(to: p(pt.0, pt.1)) }
        }
        path.lineWidth = max(1.0, 6.5 * u)
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        NSColor.white.setStroke()
        path.stroke()
    }
}

let output = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
func icon(_ side: Int) throws -> Data {
  guard let bitmap = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:side,pixelsHigh:side,
    bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0),
    let context = NSGraphicsContext(bitmapImageRep: bitmap) else { fatalError("图标生成失败。") }
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = context
  PulseIcon.draw(in:NSRect(x:0,y:0,width:side,height:side))
  NSGraphicsContext.restoreGraphicsState()
  guard let png = bitmap.representation(using:.png, properties:[:]) else { fatalError("图标写入失败。") }
  return png
}

for base in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let name = "icon_\(base)x\(base)" + (scale == 2 ? "@2x" : "") + ".png"
    try icon(base * scale).write(to: output.appendingPathComponent(name))
  }
}

// Developers may regenerate the public fallbacks when replacing the approved art.
if CommandLine.arguments.count == 4 {
  let web = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
  let brand = Data((PulseIcon.svg + "\n").utf8)
  try brand.write(to:web.appendingPathComponent("desk.svg"))
  try brand.write(to:URL(fileURLWithPath:CommandLine.arguments[3]))
  for (size, name) in [
    (16, "favicon-16x16"), (32, "favicon-32x32"), (180, "apple-touch-icon"),
    (192, "icon-192x192"), (512, "icon-512x512"),
  ] {
    try icon(size).write(to: web.appendingPathComponent(name + ".png"))
  }
  // ICO directory entry containing a single PNG.
  let png = try icon(32)
  var ico = Data([0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0])
  withUnsafeBytes(of: UInt32(png.count).littleEndian) { ico.append(contentsOf: $0) }
  ico.append(contentsOf: [22, 0, 0, 0])
  ico.append(png)
  try ico.write(to: web.appendingPathComponent("favicon.ico"))
}
