// Standalone bridge fixture for native-attachments.test.mjs. No installed app or user files.
import AppKit
import Foundation

typealias DeskObject = [String: Any]
struct SineItem {
  let raw: DeskObject
  var id: String { self["id"] }
  subscript(_ field: String) -> String { raw[field] as? String ?? "" }
}

@main
struct CheckAttachment {
  static func main() throws {
    let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 60, pixelsHigh: 48,
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    memset(bitmap.bitmapData!, 100, bitmap.bytesPerRow * bitmap.pixelsHigh)
    var messages = [DeskObject]()
    for format in [NSBitmapImageRep.FileType.png, .jpeg] {
      let name = format == .png ? "sample.png" : "sample.jpg"
      let file = root.appendingPathComponent(name)
      try bitmap.representation(using: format, properties: [:])!.write(to: file)
      let item = try DraftAttachmentSanitizer.sanitizeFileURL(file, draftKey: "sample").get()
      let bytes = Data(base64Encoded: item.base64)!
      precondition(NSImage(data: bytes) != nil)
      precondition(bytes.range(of: Data("Exif\u{0}\u{0}".utf8)) == nil)
      precondition(bytes.range(of: Data("eXIf".utf8)) == nil)
      messages.append(item.rpcFields())
    }
    let note = root.appendingPathComponent("sample.md")
    try Data("仅离线查看".utf8).write(to: note)
    messages.append(try DraftAttachmentSanitizer.sanitizeFileURL(note, draftKey: "sample").get().rpcFields())
    let link = root.appendingPathComponent("link.md")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: note)
    if case .success = DraftAttachmentSanitizer.sanitizeFileURL(link, draftKey: "sample") {
      preconditionFailure("link accepted")
    }
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: messages))
  }
}
