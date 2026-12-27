import AppKit
import CoreGraphics
import CryptoKit
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers

enum DraftAttachmentLimits {
  static let maxCount = 6
  static let maxItemBytes = 8 * 1024 * 1024
  static let maxTotalBytes = 16 * 1024 * 1024
  static let maxTextBytes = 64 * 1024
  static let maxImagePixels: Int64 = 12_000_000
  static let maxImageDimension = 16_384
  static let maxFileNameUTF8Bytes = 120
  static let maxBase64Bytes = ((maxItemBytes + 2) / 3) * 4
  static let thumbnailMaxPixel: CGFloat = 72
}

enum DraftAttachmentMime {
  static let textPlain = "text/plain"
  static let imagePNG = "image/png"
  static let imageJPEG = "image/jpeg"
  static let allowed: Set<String> = [textPlain, imagePNG, imageJPEG]
  static let allowedImages: Set<String> = [imagePNG, imageJPEG]
}

struct DraftAttachment: Identifiable, Equatable, Codable, Sendable {
  let id: String
  let name: String
  let mime: String
  let digest: String
  let size: Int
  var originalSize: Int? = nil

  var isImage: Bool { DraftAttachmentMime.allowedImages.contains(mime) }
  var isText: Bool { mime == DraftAttachmentMime.textPlain }

  var sizeLabel: String {
    if size < 1024 { return "\(size) B" }
    if size < 1024 * 1024 {
      let kb = Double(size) / 1024.0
      return kb < 10 ? String(format: "%.1f KiB", kb) : "\(Int(kb.rounded())) KiB"
    }
    return String(format: "%.1f MiB", Double(size) / (1024.0 * 1024.0))
  }

  var isValidMetadata: Bool {
    guard UUID(uuidString: id) != nil,
      !name.isEmpty,
      name.utf8.count <= 256,
      DraftAttachmentMime.allowed.contains(mime),
      Self.isLowercaseHexSHA256(digest),
      (1...DraftAttachmentLimits.maxItemBytes).contains(originalSize ?? size),
      size > 0
    else { return false }
    if isText { return size <= DraftAttachmentLimits.maxTextBytes }
    return size <= DraftAttachmentLimits.maxItemBytes
  }

  static func isLowercaseHexSHA256(_ value: String) -> Bool {
    guard value.utf8.count == 64 else { return false }
    return value.utf8.allSatisfy { byte in
      (byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x66)
    }
  }
}

struct PreparedDraftAttachment: Sendable {
  let key: String
  let draftKey: String
  let name: String
  let mime: String
  let digest: String
  let size: Int
  let originalSize: Int
  let base64: String
  let thumbnailData: Data?

  var isImage: Bool { DraftAttachmentMime.allowedImages.contains(mime) }

  func rpcFields() -> DeskObject {
    [
      "key": key,
      "name": name,
      "mime": mime,
      "base64": base64,
    ]
  }
}

struct PendingDraftAttachment: Identifiable, Equatable, Sendable {
  enum Status: Equatable, Sendable {
    case sanitizing
    case queued
    case uploading
    case failed(String)
  }

  let id: String
  let draftKey: String
  let name: String
  let isImage: Bool
  let thumbnailData: Data?
  var estimatedSize: Int
  var status: Status
}

enum DraftAttachmentError: LocalizedError, Sendable {
  case invalidURL
  case pathTraversal
  case symlinkOrSpecialFile
  case forbiddenPath
  case credentialFile
  case unsupportedType
  case animatedOrMultiFrameImage
  case imageDimensionsExceeded
  case imageDecodeFailed
  case textEncodingInvalid
  case textContainsBinary
  case textContainsSecret
  case emptyFile
  case itemTooLarge(Int)
  case textTooLarge
  case totalTooLarge
  case tooManyAttachments
  case bodyOnlyConflict
  case readFailed
  case invalidServerReceipt

  var errorDescription: String? {
    switch self {
    case .invalidURL: return "无法读取该文件路径。"
    case .pathTraversal: return "已拒绝包含越界路径的附件。"
    case .symlinkOrSpecialFile: return "已拒绝符号链接、硬链接或特殊文件。"
    case .forbiddenPath: return "已拒绝受保护的系统路径。"
    case .credentialFile: return "已拒绝疑似凭证或密钥文件。"
    case .unsupportedType: return "仅支持单帧 PNG/JPEG 图片和 UTF-8 文本文件。"
    case .animatedOrMultiFrameImage: return "仅支持单帧 PNG/JPEG 图片，已拒绝动图或多帧图像。"
    case .imageDimensionsExceeded: return "图片分辨率超过 12MP 上限。"
    case .imageDecodeFailed: return "图片解码失败或内容已损坏。"
    case .textEncodingInvalid: return "文本文件不是有效的 UTF-8 编码。"
    case .textContainsBinary: return "文本文件包含二进制或非法控制字符。"
    case .textContainsSecret: return "已拒绝包含私钥或凭证内容的文本文件。"
    case .emptyFile: return "不能添加空文件。"
    case .itemTooLarge: return "单个附件不能超过 8 MiB。"
    case .textTooLarge: return "单个文本附件不能超过 64 KiB。"
    case .totalTooLarge: return "当前草稿附件总大小不能超过 16 MiB。"
    case .tooManyAttachments: return "每条草稿最多添加 6 个附件。"
    case .bodyOnlyConflict: return "仅发正文模式下不能添加附件。"
    case .readFailed: return "读取附件失败，请确认文件权限。"
    case .invalidServerReceipt: return "暂存回执校验失败，附件未添加。"
    }
  }
}

enum DraftAttachmentSanitizer {
  private static let pngSignature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
  private static let jpegSignature: [UInt8] = [0xFF, 0xD8, 0xFF]
  private static let utf8BOM: [UInt8] = [0xEF, 0xBB, 0xBF]

  private static let forbiddenPathPrefixes: [String] = [
    "/etc",
    "/private/etc",
    "/system",
    "/dev",
    "/proc",
    "/var/db",
    "/private/var/db",
    "/library/keychains",
  ]

  private static let credentialDirectoryNames: Set<String> = [
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".docker",
    ".azure",
    ".cargo",
    ".terraform.d",
    ".git",
    ".sine",
    "keychains",
    "keychain",
  ]

  private static let credentialFileNames: Set<String> = [
    ".env",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".git-credentials",
    ".pgpass",
    ".htpasswd",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "authorized_keys",
    "known_hosts",
    "credentials",
    "credentials.json",
    "credentials.yaml",
    "credentials.yml",
    "credentials.toml",
    "secrets",
    "secrets.json",
    "secrets.yaml",
    "secrets.yml",
    "secrets.toml",
    "kubeconfig",
    "shadow",
    "master.passwd",
    "token",
    "tokens.json",
    "cookies.sqlite",
    "login data",
    "auth.json",
  ]

  private static let credentialExtensions: Set<String> = [
    "pem", "key", "p12", "pfx", "jks", "keystore", "kdbx",
    "keychain", "keychain-db", "ppk", "ovpn", "age", "mobileprovision",
  ]

  private static let textExtensions: Set<String> = [
    "txt", "md", "markdown", "log", "json", "jsonl", "csv", "tsv",
    "yaml", "yml", "toml", "xml", "html", "htm", "css", "scss",
    "js", "mjs", "cjs", "ts", "tsx", "jsx", "swift", "py", "rb",
    "go", "rs", "c", "h", "cc", "cpp", "hpp", "m", "mm", "java",
    "kt", "kts", "sh", "zsh", "bash", "sql", "graphql", "ini",
    "cfg", "conf", "diff", "patch", "rst", "tex",
  ]

  private static let imageExtensions: Set<String> = ["png", "jpg", "jpeg"]

  private static let secretMarkers: [String] = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "-----BEGIN EC PRIVATE KEY-----",
    "-----BEGIN DSA PRIVATE KEY-----",
    "-----BEGIN PRIVATE KEY-----",
    "-----BEGIN ENCRYPTED PRIVATE KEY-----",
    "-----BEGIN PGP PRIVATE KEY BLOCK-----",
  ]

  static func isLikelyImageURL(_ url: URL) -> Bool {
    let ext = url.pathExtension.lowercased()
    if imageExtensions.contains(ext) { return true }
    if let type = UTType(filenameExtension: ext) {
      return type.conforms(to: .png) || type.conforms(to: .jpeg)
    }
    return false
  }

  static func sanitizeFileURL(
    _ url: URL,
    draftKey: String,
    key: String = UUID().uuidString.lowercased(),
    allowedRoot: URL? = nil
  ) -> Result<PreparedDraftAttachment, DraftAttachmentError> {
    guard url.isFileURL else { return .failure(.invalidURL) }
    let didAccess = url.startAccessingSecurityScopedResource()
    defer {
      if didAccess { url.stopAccessingSecurityScopedResource() }
    }

    let rawPath = url.path
    guard rawPath.hasPrefix("/"), rawPath != "/", !rawPath.contains("\0") else {
      return .failure(.invalidURL)
    }

    let rawParts = rawPath.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    if rawParts.contains("..") || rawParts.contains(".") {
      return .failure(.pathTraversal)
    }

    // Reject credential or system paths before touching the descriptor.
    if isCredentialPath(rawPath) { return .failure(.credentialFile) }
    if isForbiddenPath(rawPath) { return .failure(.forbiddenPath) }

    let normalizedPath = normalizeSystemRootPrefix(rawPath)
    if isCredentialPath(normalizedPath) { return .failure(.credentialFile) }
    if isForbiddenPath(normalizedPath) { return .failure(.forbiddenPath) }

    if let allowedRoot {
      guard allowedRoot.isFileURL else { return .failure(.invalidURL) }
      let rootPath = normalizeSystemRootPrefix(trimTrailingSlash(allowedRoot.path))
      guard normalizedPath.hasPrefix(rootPath + "/") else {
        return .failure(.pathTraversal)
      }
    }

    let declaredType: UTType? = {
      if let resourceType = try? url.resourceValues(forKeys: [.contentTypeKey]).contentType {
        return resourceType
      }
      let ext = url.pathExtension.lowercased()
      return ext.isEmpty ? nil : UTType(filenameExtension: ext)
    }()

    let isDeclaredImage = declaredType.map { $0.conforms(to: .png) || $0.conforms(to: .jpeg) } ?? false
    let isDeclaredText = isAllowedTextType(declaredType, pathExtension: url.pathExtension.lowercased())
    guard isDeclaredImage || isDeclaredText else {
      return .failure(.unsupportedType)
    }

    let openResult = openSafeRegularFile(normalizedPath)
    let fd: Int32
    let fileStat: stat
    switch openResult {
    case .success(let pair):
      fd = pair.0
      fileStat = pair.1
    case .failure(let error):
      return .failure(error)
    }
    defer { close(fd) }

    let fileSize = Int(fileStat.st_size)
    guard fileSize > 0 else { return .failure(.emptyFile) }

    let limit = isDeclaredImage ? DraftAttachmentLimits.maxItemBytes : DraftAttachmentLimits.maxTextBytes
    guard fileSize <= limit else {
      return .failure(isDeclaredImage ? .itemTooLarge(fileSize) : .textTooLarge)
    }

    guard let rawBytes = readBytes(fd, limit: limit) else {
      return .failure(.readFailed)
    }
    var after = stat()
    guard fstat(fd, &after) == 0, fileStat.st_dev == after.st_dev, fileStat.st_ino == after.st_ino,
      after.st_nlink == 1, fileStat.st_size == after.st_size, rawBytes.count == fileSize,
      fileStat.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec,
      fileStat.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec,
      fileStat.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec,
      fileStat.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec else { return .failure(.readFailed) }
    guard !rawBytes.isEmpty else { return .failure(.emptyFile) }
    guard rawBytes.count <= limit else {
      return .failure(isDeclaredImage ? .itemTooLarge(rawBytes.count) : .textTooLarge)
    }

    let displayName = url.lastPathComponent
    if isDeclaredImage {
      return sanitizeImageData(rawBytes, name: displayName, draftKey: draftKey, key: key, declaredType: declaredType)
    } else {
      return sanitizeTextData(rawBytes, name: displayName, draftKey: draftKey, key: key)
    }
  }

  static func sanitizeImageData(
    _ data: Data,
    name: String,
    draftKey: String,
    key: String = UUID().uuidString.lowercased(),
    declaredType: UTType? = nil
  ) -> Result<PreparedDraftAttachment, DraftAttachmentError> {
    guard !data.isEmpty else { return .failure(.emptyFile) }
    guard data.count <= DraftAttachmentLimits.maxItemBytes else {
      return .failure(.itemTooLarge(data.count))
    }

    let detectedMime: String
    if startsWith(data, pngSignature) {
      detectedMime = DraftAttachmentMime.imagePNG
    } else if startsWith(data, jpegSignature) {
      detectedMime = DraftAttachmentMime.imageJPEG
    } else {
      return .failure(.unsupportedType)
    }

    if let declaredType {
      if detectedMime == DraftAttachmentMime.imagePNG && !declaredType.conforms(to: .png) {
        return .failure(.unsupportedType)
      }
      if detectedMime == DraftAttachmentMime.imageJPEG && !declaredType.conforms(to: .jpeg) {
        return .failure(.unsupportedType)
      }
    }

    let sourceOptions: CFDictionary = [
      kCGImageSourceShouldCache: false,
    ] as CFDictionary
    guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions),
      let sourceTypeID = CGImageSourceGetType(source) as String?
    else {
      return .failure(.imageDecodeFailed)
    }

    let expectedTypeID = detectedMime == DraftAttachmentMime.imagePNG
      ? UTType.png.identifier
      : UTType.jpeg.identifier
    guard sourceTypeID == expectedTypeID else {
      return .failure(.unsupportedType)
    }

    guard CGImageSourceGetCount(source) == 1 else {
      return .failure(.animatedOrMultiFrameImage)
    }

    guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let rawWidth = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
      let rawHeight = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
      rawWidth > 0, rawHeight > 0
    else {
      return .failure(.imageDecodeFailed)
    }

    if rawWidth > DraftAttachmentLimits.maxImageDimension
      || rawHeight > DraftAttachmentLimits.maxImageDimension
      || Int64(rawWidth) * Int64(rawHeight) > DraftAttachmentLimits.maxImagePixels
    {
      return .failure(.imageDimensionsExceeded)
    }

    let orientation = (properties[kCGImagePropertyOrientation] as? NSNumber)?.uint32Value ?? 1
    let decodeOptions: CFDictionary = [
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceShouldAllowFloat: false,
    ] as CFDictionary
    guard let decoded = CGImageSourceCreateImageAtIndex(source, 0, decodeOptions) else {
      return .failure(.imageDecodeFailed)
    }

    guard let redrawn = redrawStrippingMetadata(
      decoded,
      orientation: orientation,
      preserveAlpha: detectedMime == DraftAttachmentMime.imagePNG
    ) else {
      return .failure(.imageDecodeFailed)
    }

    guard Int64(redrawn.width) * Int64(redrawn.height) <= DraftAttachmentLimits.maxImagePixels else {
      return .failure(.imageDimensionsExceeded)
    }

    let encodedData = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(
      encodedData,
      expectedTypeID as CFString,
      1,
      nil
    ) else {
      return .failure(.imageDecodeFailed)
    }

    let destinationProps: CFDictionary?
    if detectedMime == DraftAttachmentMime.imageJPEG {
      destinationProps = [kCGImageDestinationLossyCompressionQuality: 0.88] as CFDictionary
    } else {
      destinationProps = nil
    }
    CGImageDestinationAddImage(destination, redrawn, destinationProps)
    guard CGImageDestinationFinalize(destination) else {
      return .failure(.imageDecodeFailed)
    }

    guard let sanitizedData = pixelsOnly(encodedData as Data, mime: detectedMime) else {
      return .failure(.imageDecodeFailed)
    }
    guard !sanitizedData.isEmpty else { return .failure(.imageDecodeFailed) }
    guard sanitizedData.count <= DraftAttachmentLimits.maxItemBytes else {
      return .failure(.itemTooLarge(sanitizedData.count))
    }

    let safeName = sanitizeFileName(name, mime: detectedMime)
    let digest = sha256Hex(sanitizedData)
    let base64 = sanitizedData.base64EncodedString()
    guard base64.utf8.count <= DraftAttachmentLimits.maxBase64Bytes else {
      return .failure(.itemTooLarge(sanitizedData.count))
    }
    let thumb = makeThumbnailData(from: redrawn)

    return .success(
      PreparedDraftAttachment(
        key: key,
        draftKey: draftKey,
        name: safeName,
        mime: detectedMime,
        digest: digest,
        size: sanitizedData.count,
        originalSize: data.count,
        base64: base64,
        thumbnailData: thumb
      )
    )
  }

  // ImageIO writes a fresh Exif block even when the input is only a CGImage.
  // Strip metadata from the encoder output, never process untrusted input here.
  private static func pixelsOnly(_ bytes: Data, mime: String) -> Data? {
    if mime == DraftAttachmentMime.imagePNG {
      guard bytes.starts(with: pngSignature) else { return nil }
      var pos = 8, result = Data(bytes.prefix(8))
      let keep: Set<String> = ["IHDR","PLTE","tRNS","sRGB","gAMA","cHRM","IDAT","IEND"]
      while pos + 12 <= bytes.count {
        let count = bytes[pos..<(pos+4)].reduce(0) { $0 * 256 + Int($1) }
        let end = pos + count + 12
        guard end <= bytes.count else { return nil }
        let type = String(decoding: bytes[(pos+4)..<(pos+8)], as: UTF8.self)
        if keep.contains(type) { result.append(bytes[pos..<end]) }
        if type == "IEND" { return end == bytes.count ? result : nil }
        pos = end
      }
      return nil
    }
    guard bytes.starts(with: jpegSignature) else { return nil }
    var pos = 2, result = Data(bytes.prefix(2))
    while pos + 4 <= bytes.count {
      guard bytes[pos] == 0xff else { return nil }
      let marker = bytes[pos+1]
      if marker == 0xda {
        result.append(bytes[pos...])
        return result
      }
      let length = Int(bytes[pos+2]) * 256 + Int(bytes[pos+3])
      let end = pos + 2 + length
      guard length >= 2, end <= bytes.count else { return nil }
      if !(0xe1...0xef).contains(marker), marker != 0xfe { result.append(bytes[pos..<end]) }
      pos = end
    }
    return nil
  }

  static func sanitizeTextData(
    _ data: Data,
    name: String,
    draftKey: String,
    key: String = UUID().uuidString.lowercased()
  ) -> Result<PreparedDraftAttachment, DraftAttachmentError> {
    guard !data.isEmpty else { return .failure(.emptyFile) }
    guard data.count <= DraftAttachmentLimits.maxTextBytes else {
      return .failure(.textTooLarge)
    }

    var slice: Data
    if startsWith(data, utf8BOM) {
      slice = Data(data.dropFirst(3))
    } else {
      slice = data
    }
    guard !slice.isEmpty else { return .failure(.emptyFile) }

    // Reject NUL bytes and disallowed ASCII control bytes (binary disguised as text).
    for byte in slice {
      if byte == 0x00 { return .failure(.textContainsBinary) }
      if byte < 0x20 && byte != 0x09 && byte != 0x0A && byte != 0x0D {
        return .failure(.textContainsBinary)
      }
    }

    guard let rawText = String(data: slice, encoding: .utf8) else {
      return .failure(.textEncodingInvalid)
    }

    let normalized = rawText
      .replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")

    if containsSecretMarker(normalized) {
      return .failure(.textContainsSecret)
    }

    let sanitizedData = Data(normalized.utf8)
    guard !sanitizedData.isEmpty else { return .failure(.emptyFile) }
    guard sanitizedData.count <= DraftAttachmentLimits.maxTextBytes else {
      return .failure(.textTooLarge)
    }

    let safeName = sanitizeFileName(name, mime: DraftAttachmentMime.textPlain)
    let digest = sha256Hex(sanitizedData)
    let base64 = sanitizedData.base64EncodedString()

    return .success(
      PreparedDraftAttachment(
        key: key,
        draftKey: draftKey,
        name: safeName,
        mime: DraftAttachmentMime.textPlain,
        digest: digest,
        size: sanitizedData.count,
        originalSize: data.count,
        base64: base64,
        thumbnailData: nil
      )
    )
  }

  static func validateStagedReceipt(
    _ response: SineItem,
    against prepared: PreparedDraftAttachment
  ) -> DraftAttachment? {
    let id = response.id.lowercased()
    let name = response["name"]
    let mime = response["mime"]
    let digest = response["digest"].lowercased()
    let sizeNumber = response.raw["size"] as? NSNumber
    guard let sizeNumber,
      CFGetTypeID(sizeNumber) != CFBooleanGetTypeID(),
      sizeNumber.doubleValue == Double(sizeNumber.intValue)
    else { return nil }
    let size = sizeNumber.intValue

    guard UUID(uuidString: id) != nil,
      !name.isEmpty,
      name.utf8.count <= 256,
      !name.contains("/"),
      !name.contains("\\"),
      !name.contains("\0"),
      name == prepared.name, mime == prepared.mime,
      DraftAttachment.isLowercaseHexSHA256(digest),
      digest == prepared.digest,
      size == prepared.size
    else { return nil }

    let attachment = DraftAttachment(
      id: id,
      name: sanitizeFileName(name, mime: mime),
      mime: mime,
      digest: digest,
      size: size,
      originalSize: prepared.originalSize
    )
    return attachment.isValidMetadata ? attachment : nil
  }

  static func sanitizeFileName(_ raw: String, mime: String) -> String {
    let fallback: String
    switch mime {
    case DraftAttachmentMime.imagePNG: fallback = "image.png"
    case DraftAttachmentMime.imageJPEG: fallback = "image.jpg"
    default: fallback = "text.txt"
    }

    let leaf = raw.replacingOccurrences(of: "\\", with: "/")
      .split(separator: "/")
      .last
      .map(String.init) ?? ""

    var scalars: [UnicodeScalar] = []
    scalars.reserveCapacity(leaf.unicodeScalars.count)
    for scalar in leaf.unicodeScalars {
      let v = scalar.value
      // Strip control characters, path separators, colon, and bidi override controls.
      if v < 0x20 || v == 0x7F || v == 0x2F || v == 0x5C || v == 0x3A { continue }
      if (v >= 0x202A && v <= 0x202E) || (v >= 0x2066 && v <= 0x2069) || v == 0x200E || v == 0x200F {
        continue
      }
      scalars.append(scalar)
    }

    var cleaned = String(String.UnicodeScalarView(scalars))
      .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
      .replacingOccurrences(of: "..", with: "_")

    if cleaned.isEmpty { return fallback }

    let expectedExt: String? = {
      switch mime {
      case DraftAttachmentMime.imagePNG: return "png"
      case DraftAttachmentMime.imageJPEG: return "jpg"
      default: return nil
      }
    }()

    var base = cleaned
    var ext = ""
    if let dot = cleaned.lastIndex(of: "."), dot != cleaned.startIndex {
      base = String(cleaned[..<dot]).trimmingCharacters(in: CharacterSet(charactersIn: ". "))
      ext = String(cleaned[cleaned.index(after: dot)...]).lowercased()
    }

    if let expectedExt {
      if expectedExt == "jpg" && (ext == "jpg" || ext == "jpeg") {
        // Keep user's jpg/jpeg extension.
      } else {
        ext = expectedExt
      }
    } else if ext.isEmpty || !textExtensions.contains(ext) {
      ext = "txt"
    }

    if base.isEmpty { base = mime == DraftAttachmentMime.textPlain ? "text" : "image" }

    let suffix = ext.isEmpty ? "" : ".\(ext)"
    let maxBaseBytes = max(1, DraftAttachmentLimits.maxFileNameUTF8Bytes - suffix.utf8.count)
    cleaned = truncateUTF8(base, maxBytes: maxBaseBytes) + suffix
    return cleaned.isEmpty ? fallback : cleaned
  }

  static func isCredentialPath(_ path: String) -> Bool {
    let lower = path.lowercased()
    if lower.contains("/.config/gcloud/") || lower.hasSuffix("/.config/gcloud") {
      return true
    }
    let components = lower.split(separator: "/").map(String.init)
    guard !components.isEmpty else { return false }

    // Check every directory component except the leaf filename.
    for component in components.dropLast() {
      if credentialDirectoryNames.contains(component) { return true }
    }

    guard let leaf = components.last, !leaf.isEmpty else { return false }
    if credentialFileNames.contains(leaf) { return true }
    if leaf == ".env" || leaf.hasPrefix(".env.") || leaf.hasSuffix(".env") { return true }
    if leaf.hasPrefix("id_rsa") || leaf.hasPrefix("id_dsa") || leaf.hasPrefix("id_ecdsa") || leaf.hasPrefix("id_ed25519") {
      return true
    }
    if leaf.hasPrefix("service-account") && leaf.hasSuffix(".json") { return true }
    if leaf.hasPrefix("client_secret") && leaf.hasSuffix(".json") { return true }

    if let dot = leaf.lastIndex(of: ".") {
      let ext = String(leaf[leaf.index(after: dot)...])
      if credentialExtensions.contains(ext) { return true }
    }
    return false
  }

  static func isForbiddenPath(_ path: String) -> Bool {
    let lower = trimTrailingSlash(path).lowercased()
    let homeKeychains = trimTrailingSlash(FileManager.default.homeDirectoryForCurrentUser.path).lowercased()
      + "/library/keychains"
    if lower == homeKeychains || lower.hasPrefix(homeKeychains + "/") {
      return true
    }
    for prefix in forbiddenPathPrefixes {
      if lower == prefix || lower.hasPrefix(prefix + "/") { return true }
    }
    return false
  }

  private static func isAllowedTextType(_ type: UTType?, pathExtension: String) -> Bool {
    if textExtensions.contains(pathExtension) { return true }
    guard let type else { return false }
    let rejected: [UTType] = [.archive, .diskImage, .application, .executable, .pdf, .image, .audio, .movie]
    if rejected.contains(where: { type.conforms(to: $0) }) { return false }
    return type.conforms(to: .utf8PlainText)
      || type.conforms(to: .plainText)
      || type.conforms(to: .sourceCode)
      || type.conforms(to: .json)
      || type.conforms(to: .xml)
      || type.conforms(to: .commaSeparatedText)
      || (UTType(filenameExtension: "yaml").map { type.conforms(to: $0) } ?? false)
      || (UTType(filenameExtension: "log").map { type.conforms(to: $0) } ?? false)
      || type.conforms(to: .text)
  }

  private static func containsSecretMarker(_ text: String) -> Bool {
    let upper = text.uppercased()
    return secretMarkers.contains { upper.contains($0) }
  }

  private static func normalizeSystemRootPrefix(_ path: String) -> String {
    if path == "/tmp" || path.hasPrefix("/tmp/") {
      return "/private" + path
    }
    if path == "/var" || path.hasPrefix("/var/") {
      return "/private" + path
    }
    return path
  }

  private static func trimTrailingSlash(_ path: String) -> String {
    path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path
  }

  // Open every directory segment and the leaf file with O_NOFOLLOW so no
  // symlink or special file can be traversed at any level.
  private static func openSafeRegularFile(_ path: String) -> Result<(Int32, stat), DraftAttachmentError> {
    let components = path.split(separator: "/").map(String.init)
    guard components.count >= 1 else { return .failure(.invalidURL) }
    var dirFD = open("/", O_DIRECTORY | O_RDONLY | O_CLOEXEC)
    guard dirFD >= 0 else { return .failure(.readFailed) }

    for component in components.dropLast() {
      guard !component.isEmpty, component != ".", component != ".." else {
        close(dirFD)
        return .failure(.pathTraversal)
      }
      let nextFD = openat(dirFD, component, O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
      close(dirFD)
      if nextFD < 0 {
        if errno == ELOOP || errno == ENOTDIR { return .failure(.symlinkOrSpecialFile) }
        return .failure(.readFailed)
      }
      dirFD = nextFD
    }

    let leaf = components[components.count - 1]
    guard !leaf.isEmpty, leaf != ".", leaf != ".." else {
      close(dirFD)
      return .failure(.pathTraversal)
    }

    var pre = stat()
    if fstatat(dirFD, leaf, &pre, AT_SYMLINK_NOFOLLOW) != 0 {
      close(dirFD)
      return .failure(.readFailed)
    }
    guard pre.st_mode & S_IFMT == S_IFREG, pre.st_nlink == 1 else {
      close(dirFD)
      return .failure(.symlinkOrSpecialFile)
    }

    let fileFD = openat(dirFD, leaf, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
    close(dirFD)
    if fileFD < 0 {
      if errno == ELOOP { return .failure(.symlinkOrSpecialFile) }
      return .failure(.readFailed)
    }

    var post = stat()
    guard fstat(fileFD, &post) == 0,
      post.st_dev == pre.st_dev,
      post.st_ino == pre.st_ino,
      post.st_mode & S_IFMT == S_IFREG,
      post.st_nlink == 1,
      post.st_size >= 0
    else {
      close(fileFD)
      return .failure(.symlinkOrSpecialFile)
    }

    return .success((fileFD, post))
  }

  private static func readBytes(_ fd: Int32, limit: Int) -> Data? {
    var data = Data()
    var chunk = [UInt8](repeating: 0, count: 64 * 1024)
    while true {
      let want = min(chunk.count, (limit + 1) - data.count)
      let count = chunk.withUnsafeMutableBytes { raw in
        Darwin.read(fd, raw.baseAddress, want)
      }
      if count < 0 {
        if errno == EINTR { continue }
        return nil
      }
      if count == 0 { return data }
      data.append(contentsOf: chunk.prefix(count))
      if data.count > limit { return data }
    }
  }

  private static func redrawStrippingMetadata(
    _ image: CGImage,
    orientation: UInt32,
    preserveAlpha: Bool
  ) -> CGImage? {
    let rawW = image.width
    let rawH = image.height
    guard rawW > 0, rawH > 0 else { return nil }
    let swapsAxes = orientation >= 5 && orientation <= 8
    let outW = swapsAxes ? rawH : rawW
    let outH = swapsAxes ? rawW : rawH
    let w = CGFloat(rawW)
    let h = CGFloat(rawH)

    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
    let alphaInfo: CGImageAlphaInfo = preserveAlpha ? .premultipliedLast : .noneSkipLast
    guard let context = CGContext(
      data: nil,
      width: outW,
      height: outH,
      bitsPerComponent: 8,
      bytesPerRow: 0,
      space: colorSpace,
      bitmapInfo: alphaInfo.rawValue
    ) else { return nil }

    context.interpolationQuality = .high
    if !preserveAlpha {
      context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
      context.fill(CGRect(x: 0, y: 0, width: outW, height: outH))
    }

    var transform = CGAffineTransform.identity
    switch orientation {
    case 2:
      transform = transform.translatedBy(x: w, y: 0).scaledBy(x: -1, y: 1)
    case 3:
      transform = transform.translatedBy(x: w, y: h).rotated(by: .pi)
    case 4:
      transform = transform.translatedBy(x: 0, y: h).scaledBy(x: 1, y: -1)
    case 5:
      transform = transform.translatedBy(x: h, y: w).rotated(by: .pi / 2).scaledBy(x: -1, y: 1)
    case 6:
      transform = transform.translatedBy(x: 0, y: w).rotated(by: -.pi / 2)
    case 7:
      transform = transform.rotated(by: -.pi / 2).scaledBy(x: -1, y: 1)
    case 8:
      transform = transform.translatedBy(x: h, y: 0).rotated(by: .pi / 2)
    default:
      break
    }

    context.concatenate(transform)
    context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    return context.makeImage()
  }

  private static func makeThumbnailData(from image: CGImage) -> Data? {
    let maxSide = max(CGFloat(image.width), CGFloat(image.height))
    guard maxSide > 0 else { return nil }
    let scale = min(1.0, DraftAttachmentLimits.thumbnailMaxPixel / maxSide)
    let targetW = max(1, Int((CGFloat(image.width) * scale).rounded()))
    let targetH = max(1, Int((CGFloat(image.height) * scale).rounded()))
    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
      let context = CGContext(
        data: nil,
        width: targetW,
        height: targetH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
      )
    else { return nil }
    context.interpolationQuality = .medium
    context.draw(image, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
    guard let thumb = context.makeImage() else { return nil }
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
      return nil
    }
    CGImageDestinationAddImage(dest, thumb, nil)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return data as Data
  }

  private static func startsWith(_ data: Data, _ prefix: [UInt8]) -> Bool {
    guard data.count >= prefix.count else { return false }
    return data.prefix(prefix.count).elementsEqual(prefix)
  }

  private static func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  private static func truncateUTF8(_ string: String, maxBytes: Int) -> String {
    guard string.utf8.count > maxBytes else { return string }
    var result = ""
    var bytes = 0
    for ch in string {
      let cost = ch.utf8.count
      if bytes + cost > maxBytes { break }
      result.append(ch)
      bytes += cost
    }
    return result
  }
}
