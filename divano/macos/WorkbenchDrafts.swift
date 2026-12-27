import Combine
import CoreFoundation
import CryptoKit
import Darwin
import Foundation
import UniformTypeIdentifiers

@MainActor final class WorkbenchDrafts: ObservableObject {
  @Published var texts: [String: String] = [:] {
    didSet {
      guard !loading, texts != oldValue else { return }
      invalidateSubmissions(oldValue, texts)
      markDirty()
    }
  }
  @Published var efforts: [String: String] = [:] {
    didSet {
      guard !loading, efforts != oldValue else { return }
      invalidateSubmissions(oldValue, efforts)
      markDirty()
    }
  }
  @Published var bodyOnlyModes: [String: Bool] = [:] {
    didSet {
      guard !loading, bodyOnlyModes != oldValue else { return }
      invalidateSubmissions(oldValue, bodyOnlyModes)
      markDirty()
    }
  }
  @Published var attachments: [String: [DraftAttachment]] = [:] {
    didSet {
      guard !loading, attachments != oldValue else { return }
      invalidateSubmissions(oldValue, attachments)
      markDirty()
    }
  }
  @Published private(set) var pendingAttachments: [String: [PendingDraftAttachment]] = [:]
  @Published private(set) var attachmentThumbnails: [String: Data] = [:]
  @Published var attachmentIssues: [String: String] = [:]
  @Published private(set) var issue = ""
  @Published private(set) var hasUnsaved = false

  static let stagedAttachmentTTL: TimeInterval = 30 * 60
  static let expiredAttachmentMessage = "暂存附件已超过 30 分钟并失效，请移除旧附件或重新添加后再发送。"
  static let antigravityImageUnsupportedMessage = "Antigravity 暂不支持图片附件，请改用 UTF-8 文本文件。"

  private nonisolated static let coalesceInterval: TimeInterval = 0.4
  private nonisolated static let fileName = "drafts.json"
  private nonisolated static let maxFileBytes = 2 * 1024 * 1024
  private nonisolated static let unavailableDirectoryMessage = "无法确认草稿目录，当前草稿仅保留在内存中。"
  private nonisolated static let directoryIssue = "草稿目录权限或链接异常，已停止读取和写入。"
  private nonisolated static let unsafeFileIssue = "草稿文件权限或链接异常，未自动覆盖。"
  private nonisolated static let malformedIssue = "草稿文件格式异常，已保留原文件且未自动覆盖。"
  private nonisolated static let tooLargeIssue = "草稿内容过长，未写入本地文件。"
  private nonisolated static let writeIssue = "草稿未能写入本地文件，当前内容已保留。"

  private struct Payload: Codable, Sendable {
    var version: Int
    var newTasks: [String: String]
    var texts: [String: String]
    var efforts: [String: String]
    var submissions: [String: String]?
    var bodyOnly: [String: Bool]?
    var attachments: [String: [DraftAttachment]]?
    var attachmentStagedAt: [String: TimeInterval]?
  }

  private struct Snapshot: Sendable {
    let revision: UInt64
    let payload: Payload
  }

  private struct Failure: Error, Sendable {
    let message: String
    let permanent: Bool
    var missing = false
  }

  private enum LoadOutcome: Sendable {
    case loaded(Payload, modifiedAt: TimeInterval)
    case missing
    case failed(String)
  }

  private enum WriteOutcome: Sendable {
    case written
    case skipped
    case failed(String, permanent: Bool)
  }

  private struct FileIdentity: Equatable {
    let dev: dev_t
    let ino: ino_t
    let digest: SHA256.Digest
  }

  private final class Store: @unchecked Sendable {
    let directory: URL
    let defaultLayout: Bool
    private var blocked = false
    private var blockedMessage = ""
    private var lastIdentity: FileIdentity?
    private var highestWrittenRevision: UInt64 = 0
    private var lastWriteFailed = false

    init(directory: URL, defaultLayout: Bool) {
      self.directory = directory
      self.defaultLayout = defaultLayout
    }

    func canSkipWrite(for revision: UInt64) -> Bool {
      !blocked && !lastWriteFailed && highestWrittenRevision >= revision
    }

    func load() -> LoadOutcome {
      let dirFD: Int32
      switch Self.openDirectory(directory, defaultLayout: defaultLayout, create: false) {
      case .success(let fd):
        dirFD = fd
      case .failure(let failure):
        if failure.missing { return .missing }
        if failure.permanent {
          blocked = true
          blockedMessage = failure.message
        }
        return .failed(failure.message)
      }
      defer { close(dirFD) }
      switch Self.inspectAndRead(dirFD: dirFD) {
      case .success(let (payload, identity, modifiedAt)):
        lastIdentity = identity
        return .loaded(payload, modifiedAt: modifiedAt)
      case .failure(let failure):
        if failure.missing { return .missing }
        if failure.permanent {
          blocked = true
          blockedMessage = failure.message
        }
        return .failed(failure.message)
      }
    }

    func write(_ snapshot: Snapshot, retry: Bool = false) -> WriteOutcome {
      if blocked && !retry {
        lastWriteFailed = true
        return .failed(blockedMessage, permanent: true)
      }
      if snapshot.revision < highestWrittenRevision {
        return .skipped
      }
      if snapshot.revision == highestWrittenRevision && !lastWriteFailed {
        return .written
      }
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys]
      guard let data = try? encoder.encode(snapshot.payload), data.count <= WorkbenchDrafts.maxFileBytes
      else {
        lastWriteFailed = true
        return .failed(WorkbenchDrafts.tooLargeIssue, permanent: false)
      }
      let dirFD: Int32
      switch Self.openDirectory(directory, defaultLayout: defaultLayout, create: true) {
      case .success(let fd):
        dirFD = fd
      case .failure(let failure):
        lastWriteFailed = true
        if failure.permanent {
          blocked = true
          blockedMessage = failure.message
        }
        return .failed(failure.message, permanent: failure.permanent)
      }
      defer { close(dirFD) }

      if let failure = verifyExistingTarget(dirFD: dirFD) {
        lastWriteFailed = true
        if failure.permanent {
          blocked = true
          blockedMessage = failure.message
        }
        return .failed(failure.message, permanent: failure.permanent)
      }

      let tempName = ".drafts.tmp." + UUID().uuidString.lowercased()
      let tmpFD = openat(
        dirFD, tempName, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
      guard tmpFD >= 0 else {
        lastWriteFailed = true
        return .failed(WorkbenchDrafts.writeIssue, permanent: false)
      }
      var unlinked = false
      defer {
        if !unlinked { _ = unlinkat(dirFD, tempName, 0) }
      }
      var tmpInfo = stat()
      guard fchmod(tmpFD, 0o600) == 0,
        fstat(tmpFD, &tmpInfo) == 0,
        tmpInfo.st_mode & S_IFMT == S_IFREG,
        tmpInfo.st_uid == getuid(),
        tmpInfo.st_mode & 0o077 == 0,
        tmpInfo.st_nlink == 1,
        Self.writeAll(tmpFD, data),
        fsync(tmpFD) == 0
      else {
        close(tmpFD)
        lastWriteFailed = true
        return .failed(WorkbenchDrafts.writeIssue, permanent: false)
      }
      guard close(tmpFD) == 0 else {
        lastWriteFailed = true
        return .failed(WorkbenchDrafts.writeIssue, permanent: false)
      }
      if let failure = verifyExistingTarget(dirFD: dirFD) {
        lastWriteFailed = true
        if failure.permanent {
          blocked = true
          blockedMessage = failure.message
        }
        return .failed(failure.message, permanent: failure.permanent)
      }
      guard renameat(dirFD, tempName, dirFD, WorkbenchDrafts.fileName) == 0 else {
        lastWriteFailed = true
        return .failed(WorkbenchDrafts.writeIssue, permanent: false)
      }
      unlinked = true
      lastIdentity = FileIdentity(dev: tmpInfo.st_dev, ino: tmpInfo.st_ino, digest: SHA256.hash(data: data))
      guard fsync(dirFD) == 0 else {
        lastWriteFailed = true
        return .failed(WorkbenchDrafts.writeIssue, permanent: false)
      }
      blocked = false
      highestWrittenRevision = snapshot.revision
      lastWriteFailed = false
      return .written
    }

    private func verifyExistingTarget(dirFD: Int32) -> Failure? {
      // Retrying an unsafe target must never adopt another writer's file as
      // our own baseline. Check the content as well as the inode before rename.
      switch Self.inspectAndRead(dirFD: dirFD) {
      case .success(let (_, identity, _)) where identity == lastIdentity: return nil
      case .failure(let failure) where failure.missing && lastIdentity == nil: return nil
      case .failure(let failure) where !failure.missing: return failure
      default: return Failure(message: "草稿文件已被修改，已保留现有文件及内存草稿。", permanent: true)
      }
    }

    private static func isSharedRoot(_ path: String) -> Bool {
      let clean = path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path
      var forbidden: Set<String> = [
        "/", "/tmp", "/private/tmp", "/var", "/private/var", "/Users", "/Library",
        FileManager.default.homeDirectoryForCurrentUser.path,
      ]
      if let appSupport = FileManager.default.urls(
        for: .applicationSupportDirectory, in: .userDomainMask
      ).first {
        forbidden.insert(appSupport.path)
      }
      let tmp = NSTemporaryDirectory()
      let cleanTmp = tmp.hasSuffix("/") && tmp.count > 1 ? String(tmp.dropLast()) : tmp
      forbidden.insert(cleanTmp)
      forbidden.insert(URL(fileURLWithPath: cleanTmp).resolvingSymlinksInPath().path)
      return forbidden.contains(clean)
    }

    private static func openDirectory(
      _ url: URL, defaultLayout: Bool, create: Bool
    ) -> Result<Int32, Failure> {
      if defaultLayout {
        return openDefaultDirectory(url, create: create)
      }
      return openExplicitDirectory(url, create: create)
    }

    private static func openDefaultDirectory(_ url: URL, create: Bool) -> Result<Int32, Failure> {
      let appDir = url.deletingLastPathComponent()
      let supportDir = appDir.deletingLastPathComponent()
      let appSupportFD: Int32
      let first = open(supportDir.path, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
      if first >= 0 {
        appSupportFD = first
      } else if errno == ENOENT {
        guard create else { return .failure(Failure(message: "", permanent: false, missing: true)) }
        if mkdir(supportDir.path, 0o700) != 0 && errno != EEXIST {
          return .failure(Failure(message: WorkbenchDrafts.writeIssue, permanent: false))
        }
        let retry = open(supportDir.path, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        guard retry >= 0 else {
          return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
        }
        appSupportFD = retry
      } else {
        return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
      }
      defer { close(appSupportFD) }
      var supportInfo = stat()
      guard fstat(appSupportFD, &supportInfo) == 0,
        supportInfo.st_mode & S_IFMT == S_IFDIR,
        supportInfo.st_uid == getuid()
      else {
        return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
      }

      let appFD: Int32
      let second = openat(appSupportFD, appDir.lastPathComponent, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
      if second >= 0 {
        appFD = second
      } else if errno == ENOENT {
        guard create else { return .failure(Failure(message: "", permanent: false, missing: true)) }
        if mkdirat(appSupportFD, appDir.lastPathComponent, 0o700) != 0 && errno != EEXIST {
          return .failure(Failure(message: WorkbenchDrafts.writeIssue, permanent: false))
        }
        let retry = openat(appSupportFD, appDir.lastPathComponent, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        guard retry >= 0 else {
          return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
        }
        appFD = retry
      } else {
        return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
      }
      defer { close(appFD) }
      var appInfo = stat()
      guard fstat(appFD, &appInfo) == 0,
        appInfo.st_mode & S_IFMT == S_IFDIR,
        appInfo.st_uid == getuid()
      else {
        return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
      }

      let leafName = url.lastPathComponent
      let leafFD = openat(appFD, leafName, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
      if leafFD >= 0 {
        return verifyAndHardenDirectory(leafFD)
      }
      if errno == ENOENT {
        guard create else { return .failure(Failure(message: "", permanent: false, missing: true)) }
        if mkdirat(appFD, leafName, 0o700) != 0 && errno != EEXIST {
          return .failure(Failure(message: WorkbenchDrafts.writeIssue, permanent: false))
        }
        let retry = openat(appFD, leafName, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        guard retry >= 0 else {
          return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
        }
        return verifyAndHardenDirectory(retry)
      }
      return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
    }

    private static func openExplicitDirectory(_ url: URL, create: Bool) -> Result<Int32, Failure> {
      guard url.isFileURL else {
        return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
      }
      let rawPath = url.path
      guard rawPath.hasPrefix("/"), rawPath != "/", !rawPath.contains("\0"), !isSharedRoot(rawPath)
      else {
        return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
      }
      let path = rawPath.hasSuffix("/") && rawPath.count > 1 ? String(rawPath.dropLast()) : rawPath
      let fd = open(path, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
      if fd >= 0 {
        return verifyAndHardenDirectory(fd)
      }
      guard errno == ENOENT else {
        return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
      }
      guard create else {
        return .failure(Failure(message: "", permanent: false, missing: true))
      }
      var missing: [String] = []
      var cursor = URL(fileURLWithPath: path, isDirectory: true)
      var parentFD: Int32 = -1
      while cursor.path != "/" {
        let leaf = cursor.lastPathComponent
        let parent = cursor.deletingLastPathComponent()
        guard !leaf.isEmpty, leaf != ".", leaf != "..", !leaf.contains("/"), !leaf.contains("\0")
        else {
          return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
        }
        missing.append(leaf)
        let probe = open(parent.path, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        if probe >= 0 {
          parentFD = probe
          break
        }
        if errno != ENOENT {
          return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
        }
        cursor = parent
      }
      guard parentFD >= 0, !missing.isEmpty else {
        return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
      }
      var currentFD = parentFD
      for (index, component) in missing.reversed().enumerated() {
        let isLeaf = index == missing.count - 1
        if mkdirat(currentFD, component, 0o700) != 0 && errno != EEXIST {
          close(currentFD)
          return .failure(Failure(message: WorkbenchDrafts.writeIssue, permanent: false))
        }
        let nextFD = openat(currentFD, component, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        close(currentFD)
        guard nextFD >= 0 else {
          return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
        }
        if isLeaf {
          return verifyAndHardenDirectory(nextFD)
        }
        var info = stat()
        guard fstat(nextFD, &info) == 0,
          info.st_mode & S_IFMT == S_IFDIR,
          info.st_uid == getuid()
        else {
          close(nextFD)
          return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
        }
        currentFD = nextFD
      }
      close(currentFD)
      return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
    }

    private static func verifyAndHardenDirectory(_ fd: Int32) -> Result<Int32, Failure> {
      var info = stat()
      guard fstat(fd, &info) == 0,
        info.st_mode & S_IFMT == S_IFDIR,
        info.st_uid == getuid()
      else {
        close(fd)
        return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
      }
      if info.st_mode & 0o077 != 0 {
        guard fchmod(fd, 0o700) == 0,
          fstat(fd, &info) == 0,
          info.st_mode & 0o077 == 0
        else {
          close(fd)
          return .failure(Failure(message: WorkbenchDrafts.directoryIssue, permanent: true))
        }
      }
      return .success(fd)
    }

    private static func inspectAndRead(dirFD: Int32) -> Result<(Payload, FileIdentity, TimeInterval), Failure> {
      var pre = stat()
      if fstatat(dirFD, WorkbenchDrafts.fileName, &pre, AT_SYMLINK_NOFOLLOW) != 0 {
        if errno == ENOENT {
          return .failure(Failure(message: "", permanent: false, missing: true))
        }
        return .failure(Failure(message: WorkbenchDrafts.unsafeFileIssue, permanent: true))
      }
      guard pre.st_mode & S_IFMT == S_IFREG,
        pre.st_uid == getuid(),
        pre.st_mode & 0o077 == 0,
        pre.st_nlink == 1,
        pre.st_size >= 0,
        pre.st_size <= WorkbenchDrafts.maxFileBytes
      else {
        return .failure(Failure(message: WorkbenchDrafts.unsafeFileIssue, permanent: true))
      }
      let fd = openat(dirFD, WorkbenchDrafts.fileName, O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW)
      guard fd >= 0 else {
        return .failure(Failure(message: WorkbenchDrafts.unsafeFileIssue, permanent: true))
      }
      defer { close(fd) }
      var post = stat()
      guard fstat(fd, &post) == 0,
        post.st_dev == pre.st_dev,
        post.st_ino == pre.st_ino,
        post.st_mode & S_IFMT == S_IFREG,
        post.st_uid == getuid(),
        post.st_mode & 0o077 == 0,
        post.st_nlink == 1,
        post.st_size >= 0,
        post.st_size <= WorkbenchDrafts.maxFileBytes,
        let data = readBytes(fd, limit: WorkbenchDrafts.maxFileBytes),
        let payload = decodePayload(data)
      else {
        return .failure(Failure(message: WorkbenchDrafts.malformedIssue, permanent: true))
      }
      let modifiedAt =
        TimeInterval(post.st_mtimespec.tv_sec)
        + TimeInterval(post.st_mtimespec.tv_nsec) / 1_000_000_000
      return .success((
        payload,
        FileIdentity(dev: post.st_dev, ino: post.st_ino, digest: SHA256.hash(data: data)),
        modifiedAt
      ))
    }

    private static func decodePayload(_ data: Data) -> Payload? {
      guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return nil
      }
      let allowedKeys: Set<String> = [
        "version", "newTasks", "texts", "efforts", "submissions", "bodyOnly", "attachments",
        "attachmentStagedAt",
      ]
      guard object.keys.allSatisfy({ allowedKeys.contains($0) }),
        let versionNumber = object["version"] as? NSNumber,
        CFGetTypeID(versionNumber) != CFBooleanGetTypeID(),
        versionNumber.intValue == 1,
        versionNumber.doubleValue == 1,
        let newTasks = stringDictionary(object["newTasks"], requireUUID: true),
        let texts = stringDictionary(object["texts"], requireUUID: false),
        let efforts = stringDictionary(object["efforts"], requireUUID: false),
        let submissions = stringDictionary(object["submissions"] ?? [:], requireUUID: true),
        let bodyOnly = boolDictionary(object["bodyOnly"] ?? [:]),
        let attachments = attachmentDictionary(object["attachments"] ?? [:]),
        let attachmentStagedAt = timestampDictionary(object["attachmentStagedAt"] ?? [:])
      else { return nil }
      // Reject conflicting bodyOnly + attachments entries on disk.
      for (key, items) in attachments where !items.isEmpty && bodyOnly[key] == true {
        return nil
      }
      return Payload(
        version: 1,
        newTasks: newTasks,
        texts: texts,
        efforts: efforts,
        submissions: submissions,
        bodyOnly: bodyOnly.isEmpty ? nil : bodyOnly,
        attachments: attachments.isEmpty ? nil : attachments,
        attachmentStagedAt: attachmentStagedAt.isEmpty ? nil : attachmentStagedAt
      )
    }

    private static func timestampDictionary(_ value: Any?) -> [String: TimeInterval]? {
      guard let dict = value as? [String: Any] else { return nil }
      var result: [String: TimeInterval] = [:]
      result.reserveCapacity(dict.count)
      for (key, raw) in dict {
        guard !key.isEmpty,
          UUID(uuidString: key) != nil,
          let num = raw as? NSNumber,
          CFGetTypeID(num) != CFBooleanGetTypeID()
        else { return nil }
        let ts = num.doubleValue
        guard ts.isFinite, ts > 0 else { return nil }
        result[key] = ts
      }
      return result
    }

    private static func boolDictionary(_ value: Any?) -> [String: Bool]? {
      guard let dict = value as? [String: Any] else { return nil }
      var result: [String: Bool] = [:]
      result.reserveCapacity(dict.count)
      for (key, raw) in dict {
        guard !key.isEmpty,
          let num = raw as? NSNumber,
          CFGetTypeID(num) == CFBooleanGetTypeID()
        else { return nil }
        result[key] = num.boolValue
      }
      return result
    }

    private static func attachmentDictionary(_ value: Any?) -> [String: [DraftAttachment]]? {
      guard let dict = value as? [String: Any] else { return nil }
      let allowedFields: Set<String> = ["id", "name", "mime", "digest", "size"]
      var result: [String: [DraftAttachment]] = [:]
      result.reserveCapacity(dict.count)
      for (key, raw) in dict {
        guard !key.isEmpty, let list = raw as? [Any], list.count <= DraftAttachmentLimits.maxCount else {
          return nil
        }
        var items: [DraftAttachment] = []
        var total = 0
        var seen = Set<String>()
        for entry in list {
          guard let item = entry as? [String: Any],
            item.keys.allSatisfy({ allowedFields.contains($0) }),
            let id = item["id"] as? String,
            let name = item["name"] as? String,
            let mime = item["mime"] as? String,
            let digest = item["digest"] as? String,
            let sizeNumber = item["size"] as? NSNumber,
            CFGetTypeID(sizeNumber) != CFBooleanGetTypeID(),
            sizeNumber.doubleValue == Double(sizeNumber.intValue)
          else { return nil }
          let attachment = DraftAttachment(
            id: id,
            name: name,
            mime: mime,
            digest: digest,
            size: sizeNumber.intValue
          )
          guard attachment.isValidMetadata, seen.insert(id).inserted else { return nil }
          total += attachment.size
          guard total <= DraftAttachmentLimits.maxTotalBytes else { return nil }
          items.append(attachment)
        }
        if !items.isEmpty { result[key] = items }
      }
      return result
    }

    private static func stringDictionary(_ value: Any?, requireUUID: Bool) -> [String: String]? {
      guard let dict = value as? [String: Any] else { return nil }
      var result: [String: String] = [:]
      result.reserveCapacity(dict.count)
      for (key, raw) in dict {
        guard !key.isEmpty, let text = raw as? String else { return nil }
        if requireUUID && UUID(uuidString: text) == nil { return nil }
        result[key] = text
      }
      return result
    }

    private static func readBytes(_ fd: Int32, limit: Int) -> Data? {
      var data = Data()
      var chunk = [UInt8](repeating: 0, count: 16 * 1024)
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
        if data.count > limit { return nil }
      }
    }

    private static func writeAll(_ fd: Int32, _ data: Data) -> Bool {
      data.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return true }
        var written = 0
        while written < raw.count {
          let count = Darwin.write(fd, base.advanced(by: written), raw.count - written)
          if count < 0 {
            if errno == EINTR { continue }
            return false
          }
          if count == 0 { return false }
          written += count
        }
        return true
      }
    }
  }

  private let ioQueue = DispatchQueue(label: "com.sine.workbench-drafts.io", qos: .utility)
  private let store: Store?
  var selections: [String:NSRange] = [:]
  private var newTaskIds: [String: String] = [:]
  private var submissions = [String: String]()
  private var loading = false
  private var blocked = false
  private var revision: UInt64 = 0
  private var savedRevision: UInt64 = 0
  private var pendingWorkItem: DispatchWorkItem?
  private var uploadQueue: [String] = []
  private var preparedUploads: [String: PreparedDraftAttachment] = [:]
  private var cancelledUploadKeys = Set<String>()
  private var sanitizingUploadKeys = Set<String>()
  private var disallowedImageUploadKeys = Set<String>()
  private var attachmentStagedAt: [String: TimeInterval] = [:]
  private var activeUploadKey: String?
  private var activeStageDispatch: ((PreparedDraftAttachment) -> Void)?
  private var activeCanSend: (() -> Bool)?

  init(directory: URL? = nil) {
    let defaultLayout: Bool
    let resolved: URL?
    #if SINE_CHECKS
      resolved = directory
      defaultLayout = false
    #else
      if let directory {
        resolved = directory
        defaultLayout = false
      } else {
        resolved = Self.defaultDirectory()
        defaultLayout = true
      }
    #endif

    if let resolved {
      let store = Store(directory: resolved, defaultLayout: defaultLayout)
      self.store = store
      let outcome = ioQueue.sync { store.load() }
      switch outcome {
      case .loaded(let payload, let modifiedAt):
        loading = true
        newTaskIds = payload.newTasks
        texts = payload.texts
        efforts = payload.efforts
        submissions = payload.submissions ?? [:]
        bodyOnlyModes = payload.bodyOnly ?? [:]
        attachments = payload.attachments ?? [:]
        let now = Date()
        let fallbackTime = modifiedAt.isFinite && modifiedAt > 0 ? modifiedAt : 0
        let savedTimes = payload.attachmentStagedAt ?? [:]
        for (key, list) in attachments {
          var hasExpired = false
          for item in list {
            let stagedAt = savedTimes[item.id] ?? fallbackTime
            attachmentStagedAt[item.id] = stagedAt
            if stagedAt <= 0
              || !stagedAt.isFinite
              || now.timeIntervalSince1970 - stagedAt >= Self.stagedAttachmentTTL
            {
              hasExpired = true
            }
          }
          if hasExpired {
            attachmentIssues[key] = Self.expiredAttachmentMessage
            submissions.removeValue(forKey: key)
          }
        }
        loading = false
      case .missing:
        break
      case .failed(let message):
        blocked = true
        issue = message
      }
    } else {
      self.store = nil
      #if !SINE_CHECKS
        blocked = true
        issue = Self.unavailableDirectoryMessage
      #endif
    }
  }

  private static func defaultDirectory() -> URL? {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
      .appendingPathComponent("Sine", isDirectory: true)
      .appendingPathComponent("bot-drafts", isDirectory: true)
  }

  private static func newDraftKey(botId: String, id: String) -> String {
    "\(botId)/new:\(id)"
  }

  func key(_ botId: String, _ jobId: String) -> String {
    guard !botId.isEmpty else { return jobId.isEmpty ? "" : "/\(jobId)" }
    if !jobId.isEmpty { return "\(botId)/\(jobId)" }
    if let existing = newTaskIds[botId] {
      return Self.newDraftKey(botId: botId, id: existing)
    }
    let fresh = UUID().uuidString.lowercased()
    newTaskIds[botId] = fresh
    return Self.newDraftKey(botId: botId, id: fresh)
  }

  func savedDrafts(for botId: String) -> [String] {
    let prefix = botId + "/new:"
    let keys = Set(texts.keys).union(attachments.keys)
    return keys.filter {
      $0.hasPrefix(prefix)
        && ((texts[$0]?.isEmpty == false) || !(attachments[$0]?.isEmpty ?? true))
    }.sorted()
  }

  func selectDraft(_ key: String, for botId: String) {
    guard savedDrafts(for:botId).contains(key), let id = key.split(separator:":").last,
      UUID(uuidString:String(id)) != nil else { return }
    newTaskIds[botId] = String(id)
    markDirty()
  }

  @discardableResult
  func newTask(_ botId: String) -> String {
    guard !botId.isEmpty else { return "" }
    let fresh = UUID().uuidString.lowercased()
    newTaskIds[botId] = fresh
    markDirty()
    return Self.newDraftKey(botId: botId, id: fresh)
  }

  // Only keys with an outstanding intent need edit tracking. An edit followed
  // by undo must not let a late reply erase the newly typed version.
  private func invalidateSubmissions<V: Equatable>(_ before: [String: V], _ after: [String: V]) {
    for key in submissions.keys where before[key] != after[key] { submissions[key] = nil }
  }

  func isBodyOnly(_ key: String) -> Bool { bodyOnlyModes[key] == true }

  func attachmentList(_ key: String) -> [DraftAttachment] { attachments[key] ?? [] }

  func attachmentIDs(_ key: String) -> [String] { (attachments[key] ?? []).map(\.id) }

  func attachmentTotalBytes(_ key: String) -> Int {
    (attachments[key] ?? []).reduce(0) { $0 + $1.size }
  }

  func isAttachmentExpired(_ attachmentId: String, at now: Date = Date()) -> Bool {
    guard let stagedAt = attachmentStagedAt[attachmentId] else { return false }
    guard stagedAt.isFinite, stagedAt > 0 else { return true }
    return now.timeIntervalSince1970 - stagedAt >= Self.stagedAttachmentTTL
  }

  func expiredAttachments(for key: String, at now: Date = Date()) -> [DraftAttachment] {
    (attachments[key] ?? []).filter { isAttachmentExpired($0.id, at: now) }
  }

  func hasExpiredAttachments(_ key: String, at now: Date = Date()) -> Bool {
    (attachments[key] ?? []).contains { isAttachmentExpired($0.id, at: now) }
  }

  @discardableResult
  func refreshExpiredAttachmentIssues(for key: String, at now: Date = Date()) -> Bool {
    if hasExpiredAttachments(key, at: now) {
      if attachmentIssues[key] != Self.expiredAttachmentMessage {
        attachmentIssues[key] = Self.expiredAttachmentMessage
      }
      if submissions[key] != nil {
        submissions.removeValue(forKey: key)
        markDirty()
      }
      return true
    }
    if attachmentIssues[key] == Self.expiredAttachmentMessage {
      attachmentIssues[key] = nil
    }
    return false
  }

  func removeExpiredAttachments(for key: String, at now: Date = Date()) {
    guard var list = attachments[key] else { return }
    let expiredIDs = Set(list.filter { isAttachmentExpired($0.id, at: now) }.map(\.id))
    guard !expiredIDs.isEmpty else { return }
    list.removeAll { expiredIDs.contains($0.id) }
    if list.isEmpty {
      attachments.removeValue(forKey: key)
    } else {
      attachments[key] = list
    }
    for id in expiredIDs {
      attachmentThumbnails.removeValue(forKey: id)
      attachmentStagedAt.removeValue(forKey: id)
    }
    if attachmentIssues[key] == Self.expiredAttachmentMessage {
      attachmentIssues[key] = nil
    }
  }

  func pendingList(_ key: String) -> [PendingDraftAttachment] { pendingAttachments[key] ?? [] }

  func hasActivePendingAttachments(_ key: String) -> Bool {
    (pendingAttachments[key] ?? []).contains {
      if case .failed = $0.status { return false }
      return true
    }
  }

  func activePendingCount(_ key: String) -> Int {
    (pendingAttachments[key] ?? []).filter {
      if case .failed = $0.status { return false }
      return true
    }.count
  }

  private func reservedBytes(_ key: String) -> Int {
    let committed = attachmentList(key).reduce(0) { $0 + max($1.originalSize ?? 0,$1.size) }
    let pending = (pendingAttachments[key] ?? []).reduce(0) { sum, item in
      if case .failed = item.status { return sum }
      return sum + item.estimatedSize
    }
    return committed + pending
  }

  @discardableResult
  func setBodyOnly(_ enabled: Bool, for key: String) -> Bool {
    guard !key.isEmpty else { return false }
    if enabled && (!attachmentList(key).isEmpty || hasActivePendingAttachments(key)) {
      attachmentIssues[key] = "已添加附件，不能同时开启仅发正文。"
      return false
    }
    attachmentIssues[key] = nil
    if enabled {
      bodyOnlyModes[key] = true
    } else if bodyOnlyModes[key] != nil {
      bodyOnlyModes.removeValue(forKey: key)
    }
    return true
  }

  func removeAttachment(_ attachmentId: String, for key: String) {
    guard var list = attachments[key] else { return }
    let before = list.count
    list.removeAll { $0.id == attachmentId }
    guard list.count != before else { return }
    if list.isEmpty {
      attachments.removeValue(forKey: key)
    } else {
      attachments[key] = list
    }
    attachmentThumbnails.removeValue(forKey: attachmentId)
    attachmentStagedAt.removeValue(forKey: attachmentId)
    attachmentIssues[key] = hasExpiredAttachments(key) ? Self.expiredAttachmentMessage : nil
  }

  func removePendingAttachment(_ uploadKey: String, for draftKey: String) {
    let isSanitizing = sanitizingUploadKeys.contains(uploadKey)
    if isSanitizing {
      cancelledUploadKeys.insert(uploadKey)
    } else {
      cancelledUploadKeys.remove(uploadKey)
      disallowedImageUploadKeys.remove(uploadKey)
    }
    preparedUploads.removeValue(forKey: uploadKey)
    uploadQueue.removeAll { $0 == uploadKey }
    if var list = pendingAttachments[draftKey] {
      list.removeAll { $0.id == uploadKey }
      if list.isEmpty {
        pendingAttachments.removeValue(forKey: draftKey)
      } else {
        pendingAttachments[draftKey] = list
      }
    }
    if activeUploadKey == uploadKey {
      activeUploadKey = nil
      pumpUploadQueue()
    }
    attachmentIssues[draftKey] = hasExpiredAttachments(draftKey) ? Self.expiredAttachmentMessage : nil
  }

  private static let attachmentQueue = DispatchQueue(label:"sine.drafts.sanitize", qos:.userInitiated)

  func enqueueAttachmentURLs(
    _ urls: [URL],
    for draftKey: String,
    allowImages: Bool = true,
    canSend: @escaping () -> Bool,
    stage: @escaping (PreparedDraftAttachment) -> Void
  ) {
    guard !draftKey.isEmpty, !urls.isEmpty else { return }
    if isBodyOnly(draftKey) {
      attachmentIssues[draftKey] = DraftAttachmentError.bodyOnlyConflict.localizedDescription
      return
    }
    activeCanSend = canSend
    activeStageDispatch = stage
    attachmentIssues[draftKey] = hasExpiredAttachments(draftKey) ? Self.expiredAttachmentMessage : nil

    let remaining = DraftAttachmentLimits.maxCount
      - attachmentList(draftKey).count
      - activePendingCount(draftKey)
    if remaining <= 0 {
      attachmentIssues[draftKey] = DraftAttachmentError.tooManyAttachments.localizedDescription
      return
    }

    let accepted = Array(urls.prefix(remaining))
    if urls.count > accepted.count {
      attachmentIssues[draftKey] = DraftAttachmentError.tooManyAttachments.localizedDescription
    }

    for url in accepted {
      let uploadKey = UUID().uuidString.lowercased()
      let item = PendingDraftAttachment(
        id: uploadKey,
        draftKey: draftKey,
        name: url.lastPathComponent.or("attachment"),
        isImage: DraftAttachmentSanitizer.isLikelyImageURL(url),
        thumbnailData: nil,
        estimatedSize: 0,
        status: .sanitizing
      )
      sanitizingUploadKeys.insert(uploadKey)
      if !allowImages {
        disallowedImageUploadKeys.insert(uploadKey)
      }
      pendingAttachments[draftKey, default: []].append(item)
      Self.attachmentQueue.async { [weak self] in
        let result = DraftAttachmentSanitizer.sanitizeFileURL(url, draftKey: draftKey, key: uploadKey)
        DispatchQueue.main.async { [weak self] in
          self?.handleSanitizedResult(result, uploadKey: uploadKey, draftKey: draftKey)
        }
      }
    }
  }

  func enqueuePastedImage(
    _ data: Data,
    mime: String,
    for draftKey: String,
    canSend: @escaping () -> Bool,
    stage: @escaping (PreparedDraftAttachment) -> Void
  ) {
    guard !draftKey.isEmpty else { return }
    if isBodyOnly(draftKey) {
      attachmentIssues[draftKey] = DraftAttachmentError.bodyOnlyConflict.localizedDescription
      return
    }
    activeCanSend = canSend
    activeStageDispatch = stage
    attachmentIssues[draftKey] = hasExpiredAttachments(draftKey) ? Self.expiredAttachmentMessage : nil

    let remaining = DraftAttachmentLimits.maxCount
      - attachmentList(draftKey).count
      - activePendingCount(draftKey)
    guard remaining > 0 else {
      attachmentIssues[draftKey] = DraftAttachmentError.tooManyAttachments.localizedDescription
      return
    }

    let ext = mime == DraftAttachmentMime.imageJPEG ? "jpg" : "png"
    let formatter = DateFormatter()
    formatter.dateFormat = "HHmmss"
    let name = "screenshot-\(formatter.string(from: Date())).\(ext)"
    let uploadKey = UUID().uuidString.lowercased()
    let item = PendingDraftAttachment(
      id: uploadKey,
      draftKey: draftKey,
      name: name,
      isImage: true,
      thumbnailData: nil,
      estimatedSize: 0,
      status: .sanitizing
    )
    sanitizingUploadKeys.insert(uploadKey)
    pendingAttachments[draftKey, default: []].append(item)

    let declaredType: UTType? = mime == DraftAttachmentMime.imageJPEG ? .jpeg : .png
    Self.attachmentQueue.async { [weak self] in
      let result = DraftAttachmentSanitizer.sanitizeImageData(
        data,
        name: name,
        draftKey: draftKey,
        key: uploadKey,
        declaredType: declaredType
      )
      DispatchQueue.main.async { [weak self] in
        self?.handleSanitizedResult(result, uploadKey: uploadKey, draftKey: draftKey)
      }
    }
  }

  private func handleSanitizedResult(
    _ result: Result<PreparedDraftAttachment, DraftAttachmentError>,
    uploadKey: String,
    draftKey: String
  ) {
    sanitizingUploadKeys.remove(uploadKey)
    let disallowImages = disallowedImageUploadKeys.remove(uploadKey) != nil
    if cancelledUploadKeys.remove(uploadKey) != nil { return }
    switch result {
    case .failure(let error):
      markPendingFailed(uploadKey, draftKey: draftKey, message: error.localizedDescription)
    case .success(let prepared):
      if disallowImages && prepared.isImage {
        markPendingFailed(
          uploadKey,
          draftKey: draftKey,
          message: Self.antigravityImageUnsupportedMessage
        )
        return
      }
      if isBodyOnly(draftKey) {
        markPendingFailed(
          uploadKey,
          draftKey: draftKey,
          message: DraftAttachmentError.bodyOnlyConflict.localizedDescription
        )
        return
      }
      if reservedBytes(draftKey) + max(prepared.size,prepared.originalSize) > DraftAttachmentLimits.maxTotalBytes {
        markPendingFailed(
          uploadKey,
          draftKey: draftKey,
          message: DraftAttachmentError.totalTooLarge.localizedDescription
        )
        return
      }
      updatePending(uploadKey, draftKey: draftKey) { item in
        item = PendingDraftAttachment(
          id: uploadKey,
          draftKey: draftKey,
          name: prepared.name,
          isImage: prepared.isImage,
          thumbnailData: prepared.thumbnailData,
          estimatedSize: max(prepared.size,prepared.originalSize),
          status: .queued
        )
      }
      preparedUploads[uploadKey] = prepared
      uploadQueue.append(uploadKey)
      pumpUploadQueue()
    }
  }

  private func pumpUploadQueue() {
    guard activeUploadKey == nil else { return }
    while !uploadQueue.isEmpty {
      let nextKey = uploadQueue.removeFirst()
      guard let prepared = preparedUploads[nextKey], !cancelledUploadKeys.contains(nextKey) else {
        preparedUploads.removeValue(forKey: nextKey)
        cancelledUploadKeys.remove(nextKey)
        continue
      }
      guard activeCanSend?() == true else {
        preparedUploads.removeValue(forKey: nextKey)
        markPendingFailed(nextKey, draftKey: prepared.draftKey, message: "连接暂不可用，请恢复后重试。")
        continue
      }
      guard let dispatch = activeStageDispatch else {
        preparedUploads.removeValue(forKey: nextKey)
        markPendingFailed(nextKey, draftKey: prepared.draftKey, message: "暂存通道未就绪。")
        continue
      }
      activeUploadKey = nextKey
      updatePending(nextKey, draftKey: prepared.draftKey) { item in
        item.status = .uploading
      }
      dispatch(prepared)
      return
    }
  }

  @discardableResult
  func completeActiveStaging(response: SineItem) -> Bool {
    let uploadKey = response["key"]
    guard let prepared = takeActiveUpload(uploadKey) else { return false }
    defer { pumpUploadQueue() }
    guard let attachment = DraftAttachmentSanitizer.validateStagedReceipt(response, against: prepared) else {
      markPendingFailed(
        uploadKey,
        draftKey: prepared.draftKey,
        message: DraftAttachmentError.invalidServerReceipt.localizedDescription
      )
      return true
    }
    guard !isBodyOnly(prepared.draftKey) else {
      markPendingFailed(
        uploadKey,
        draftKey: prepared.draftKey,
        message: DraftAttachmentError.bodyOnlyConflict.localizedDescription
      )
      return true
    }
    let current = attachmentList(prepared.draftKey)
    let total = attachmentTotalBytes(prepared.draftKey)
    guard current.count < DraftAttachmentLimits.maxCount else {
      markPendingFailed(
        uploadKey,
        draftKey: prepared.draftKey,
        message: DraftAttachmentError.tooManyAttachments.localizedDescription
      )
      return true
    }
    guard total + attachment.size <= DraftAttachmentLimits.maxTotalBytes else {
      markPendingFailed(
        uploadKey,
        draftKey: prepared.draftKey,
        message: DraftAttachmentError.totalTooLarge.localizedDescription
      )
      return true
    }
    // Remove pending entry and commit validated metadata into the draft.
    if var list = pendingAttachments[prepared.draftKey] {
      list.removeAll { $0.id == uploadKey }
      if list.isEmpty {
        pendingAttachments.removeValue(forKey: prepared.draftKey)
      } else {
        pendingAttachments[prepared.draftKey] = list
      }
    }
    if !current.contains(where: { $0.id == attachment.id }) {
      attachmentStagedAt[attachment.id] = Date().timeIntervalSince1970
      attachments[prepared.draftKey, default: []].append(attachment)
      if let thumb = prepared.thumbnailData {
        attachmentThumbnails[attachment.id] = thumb
        if attachmentThumbnails.count > 48 {
          let keep = Set(attachments.values.flatMap { $0.map(\.id) })
          attachmentThumbnails = attachmentThumbnails.filter { keep.contains($0.key) }
        }
      }
    }
    attachmentIssues[prepared.draftKey] = hasExpiredAttachments(prepared.draftKey)
      ? Self.expiredAttachmentMessage
      : nil
    return true
  }

  // Only the dispatched key can consume a prepared payload. Cancelling it releases
  // its bytes immediately, so a late reply cannot dequeue a different draft.
  private func takeActiveUpload(_ key: String) -> PreparedDraftAttachment? {
    guard !key.isEmpty, key == activeUploadKey, let item = preparedUploads.removeValue(forKey: key)
      else { return nil }
    activeUploadKey = nil
    return item
  }

  @discardableResult
  func failActiveStaging(key: String, message: String) -> Bool {
    guard let prepared = takeActiveUpload(key) else { return false }
    defer { pumpUploadQueue() }
    markPendingFailed(
      key,
      draftKey: prepared.draftKey,
      message: message.isEmpty ? "附件暂存失败，请移除后重试。" : message
    )
    return true
  }

  func handleOnlineChanged(_ online: Bool) {
    guard !online else { return }
    if let uploadKey = activeUploadKey {
      activeUploadKey = nil
      if let prepared = preparedUploads.removeValue(forKey: uploadKey) {
        markPendingFailed(uploadKey, draftKey: prepared.draftKey, message: "连接已断开，附件未上传。")
      }
    }
    let queued = uploadQueue
    uploadQueue.removeAll()
    for uploadKey in queued {
      if let prepared = preparedUploads.removeValue(forKey: uploadKey) {
        markPendingFailed(uploadKey, draftKey: prepared.draftKey, message: "连接已断开，附件未上传。")
      }
    }
    if !preparedUploads.isEmpty {
      let leftovers = preparedUploads
      preparedUploads.removeAll()
      for (uploadKey, prepared) in leftovers {
        markPendingFailed(uploadKey, draftKey: prepared.draftKey, message: "连接已断开，附件未上传。")
      }
    }
    // Retain cancel markers only for sanitizations still running in the background.
    cancelledUploadKeys.formIntersection(sanitizingUploadKeys)
  }

  private func updatePending(
    _ uploadKey: String,
    draftKey: String,
    mutate: (inout PendingDraftAttachment) -> Void
  ) {
    guard var list = pendingAttachments[draftKey],
      let index = list.firstIndex(where: { $0.id == uploadKey })
    else { return }
    mutate(&list[index])
    pendingAttachments[draftKey] = list
  }

  private func markPendingFailed(_ uploadKey: String, draftKey: String, message: String) {
    updatePending(uploadKey, draftKey: draftKey) { item in
      item.estimatedSize = 0
      item.status = .failed(message)
    }
    attachmentIssues[draftKey] = message
  }

  func submissionKey(_ key: String, fields: Data) -> String? {
    if refreshExpiredAttachmentIssues(for: key) { return nil }
    if submissions[key] == nil {
      submissions[key] = UUID().uuidString.lowercased()
      markDirty()
    }
    guard let nonce = submissions[key], flush() else { return nil }
    // Persist the salt before handing off. On restart the daemon looks up this
    // exact intent in its transaction before deciding whether to enqueue.
    var bytes = Array(SHA256.hash(data: Data(nonce.utf8) + fields).prefix(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    return bytes.withUnsafeBytes { UUID(uuid: $0.loadUnaligned(as: uuid_t.self)).uuidString.lowercased() }
  }

  func submissionVersion(_ key: String) -> String? { submissions[key] }

  func clearIfUnchanged(_ key: String, text: String, effort: String) {
    clearIfUnchanged(key, text: text, effort: effort, attachmentIds: [], bodyOnly: false)
  }

  func clearIfUnchanged(
    _ key: String,
    text: String,
    effort: String,
    attachmentIds: [String],
    bodyOnly: Bool
  ) {
    let currentAttachmentIds = (attachments[key] ?? []).map(\.id)
    let currentBodyOnly = bodyOnlyModes[key] ?? false
    guard (texts[key] ?? "") == text,
      (efforts[key] ?? "") == effort,
      currentAttachmentIds == attachmentIds,
      currentBodyOnly == bodyOnly
    else { return }
    selections[key] = nil
    if texts[key] != nil { texts.removeValue(forKey: key) }
    if efforts[key] != nil { efforts.removeValue(forKey: key) }
    if attachments[key] != nil {
      if let removed = attachments.removeValue(forKey: key) {
        for item in removed {
          attachmentThumbnails.removeValue(forKey: item.id)
          attachmentStagedAt.removeValue(forKey: item.id)
        }
      }
    }
    if bodyOnlyModes[key] != nil { bodyOnlyModes.removeValue(forKey: key) }
    if submissions[key] != nil { submissions.removeValue(forKey: key) }
    attachmentIssues[key] = nil
  }

  func flush() -> Bool {
    pendingWorkItem?.cancel()
    pendingWorkItem = nil
    guard revision > savedRevision else { return true }
    guard let store else {
      if blocked {
        hasUnsaved = true
        return false
      }
      savedRevision = revision
      hasUnsaved = false
      issue = ""
      return true
    }
    let snapshot = makeSnapshot()
    let outcome = ioQueue.sync { store.write(snapshot, retry: true) }
    applyWriteOutcome(outcome, revision: snapshot.revision)
    return savedRevision >= revision
  }

  private func markDirty() {
    revision &+= 1
    hasUnsaved = true
    pendingWorkItem?.cancel()
    let targetRevision = revision
    let item = DispatchWorkItem { [weak self] in
      self?.performScheduledWrite(targetRevision: targetRevision)
    }
    pendingWorkItem = item
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.coalesceInterval, execute: item)
  }

  private func makeSnapshot() -> Snapshot {
    let compactTexts = texts.filter { !$0.key.isEmpty && !$0.value.isEmpty }
    let compactEfforts = efforts.filter { !$0.key.isEmpty && !$0.value.isEmpty }
    let compactTasks = newTaskIds.filter { !$0.key.isEmpty && UUID(uuidString: $0.value) != nil }
    let compactBodyOnly = bodyOnlyModes.filter { !$0.key.isEmpty && $0.value }
    let compactAttachments = attachments.filter { !$0.key.isEmpty && !$0.value.isEmpty }
    let activeAttachmentIDs = Set(compactAttachments.values.flatMap { $0.map(\.id) })
    let compactStagedAt = attachmentStagedAt.filter {
      activeAttachmentIDs.contains($0.key) && $0.value.isFinite && $0.value > 0
    }
    let compactSubmissions = submissions.filter {
      compactTexts[$0.key] != nil || compactAttachments[$0.key] != nil
    }
    return Snapshot(
      revision: revision,
      payload: Payload(
        version: 1,
        newTasks: compactTasks,
        texts: compactTexts,
        efforts: compactEfforts,
        submissions: compactSubmissions.isEmpty ? nil : compactSubmissions,
        bodyOnly: compactBodyOnly.isEmpty ? nil : compactBodyOnly,
        attachments: compactAttachments.isEmpty ? nil : compactAttachments,
        attachmentStagedAt: compactStagedAt.isEmpty ? nil : compactStagedAt
      ))
  }

  private func performScheduledWrite(targetRevision: UInt64) {
    pendingWorkItem = nil
    guard targetRevision == revision, revision > savedRevision else { return }
    guard let store else {
      if !blocked {
        savedRevision = revision
        hasUnsaved = false
        issue = ""
      }
      return
    }
    guard !blocked else {
      hasUnsaved = true
      return
    }
    let snapshot = makeSnapshot()
    ioQueue.async { [weak self] in
      let outcome = store.write(snapshot)
      Task { @MainActor [weak self] in
        self?.applyWriteOutcome(outcome, revision: snapshot.revision)
      }
    }
  }

  private func applyWriteOutcome(_ outcome: WriteOutcome, revision writtenRevision: UInt64) {
    guard writtenRevision > savedRevision else { return }
    switch outcome {
    case .written:
      blocked = false
      if writtenRevision > savedRevision { savedRevision = writtenRevision }
      hasUnsaved = revision > savedRevision
      if !blocked { issue = "" }
    case .skipped:
      hasUnsaved = revision > savedRevision
    case .failed(let message, let permanent):
      if permanent { blocked = true }
      if writtenRevision > savedRevision {
        hasUnsaved = true
        issue = message
      } else if permanent {
        issue = message
      }
    }
  }
}
