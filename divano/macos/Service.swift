import Foundation

enum DeskPaths {
  #if DESK_QA
    static let port = 42973
  #else
    static let port = 41873
  #endif
  static let base = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/Divano Desk T3", isDirectory: true)
  static let resources = Bundle.main.resourceURL!

}

@MainActor
final class DeskService {
  private struct RetiringProcess {
    let process: Process
    var terminated = false
  }
  private var process: Process?
  private var input: Pipe?
  private var writeQueue: DispatchQueue?
  private var buffer = Data()
  private var awaitingSnapshot = false
  private(set) var ownsServer = false
  var isRunning: Bool { process?.isRunning == true && !done }
  private var done = false
  private var generation: UInt64 = 0
  private var retiring: [RetiringProcess] = []
  private var pendingLaunchGeneration: UInt64?
  private var retireTimeout: DispatchWorkItem?
  var onComputer: ((DeskObject) -> Void)?
  private func writePacket(
    _ data: Data, pipe: FileHandle, queue: DispatchQueue, task: Process, currentGeneration: UInt64
  ) {
    queue.async { [weak self, weak task] in
      do {
        try pipe.write(contentsOf: data)
      } catch {
        DispatchQueue.main.async {
          guard let self, let task,
            self.generation == currentGeneration,
            self.process === task,
            !self.done
          else { return }
          self.stop()
          self.onFailure?("无法向本机服务发送指令。请重新连接，已有任务不会自动重发。")
        }
      }
    }
  }
  func computerReply(id: String, phase: String, result: ComputerResult) {
    guard !done, let task = process, let pipe = input?.fileHandleForWriting,
      let queue = writeQueue
    else { return }
    var obj: DeskObject = [
      "type": "computerReply", "id": id, "phase": phase, "ok": result.ok, "text": result.text,
    ]
    if let image = result.image { obj["image"] = image }
    guard
      var bytes = try? JSONSerialization.data(
        withJSONObject: obj, options: [.withoutEscapingSlashes]), bytes.count <= 4_900_000
    else { return }
    bytes.append(10)
    writePacket(bytes, pipe: pipe, queue: queue, task: task, currentGeneration: generation)
  }
  var onStart: (() -> Void)?
  var onDesktop: ((String, DeskObject) -> Void)?
  @discardableResult func send(_ action: DeskObject) -> Bool {
    guard !done, let task = process, let pipe = input?.fileHandleForWriting,
      let queue = writeQueue,
      JSONSerialization.isValidJSONObject(action),
      var data = try? JSONSerialization.data(
        withJSONObject: ["type": "native", "action": action], options: [.withoutEscapingSlashes]),
      data.count < 15_900_000
    else { return false }
    data.append(10)
    writePacket(data, pipe: pipe, queue: queue, task: task, currentGeneration: generation)
    return true
  }
  var onFailure: ((String) -> Void)?
  var onConnection: ((Bool) -> Void)?

  private func requestTerminateIfNeeded(_ task: Process) {
    guard let index = retiring.firstIndex(where: { $0.process === task }),
      !retiring[index].terminated
    else { return }
    retiring[index].terminated = true
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak task] in
      guard let task, task.isRunning else { return }
      task.terminate()
    }
  }

  func stop() {
    done = true
    generation &+= 1
    ownsServer = false
    pendingLaunchGeneration = nil
    retireTimeout?.cancel()
    retireTimeout = nil
    let old = process
    process = nil
    let oldPipe = input?.fileHandleForWriting
    input = nil
    let oldQueue = writeQueue
    writeQueue = nil
    if let output = old?.standardOutput as? Pipe {
      output.fileHandleForReading.readabilityHandler = nil
    }
    buffer.removeAll()
    awaitingSnapshot = false
    if let old, old.isRunning {
      if !retiring.contains(where: { $0.process === old }) {
        retiring.append(RetiringProcess(process: old))
      }
      requestTerminateIfNeeded(old)
    }
    if let oldPipe {
      let closeQueue = oldQueue ?? DispatchQueue(label: "com.divano.desk.reply.close")
      closeQueue.async {
        try? oldPipe.close()
      }
    }
  }

  func launch() {
    stop()
    done = false
    let currentGeneration = generation
    if retiring.isEmpty {
      startProcess(for: currentGeneration)
      return
    }
    for entry in retiring {
      requestTerminateIfNeeded(entry.process)
    }
    pendingLaunchGeneration = currentGeneration
    let work = DispatchWorkItem { [weak self] in
      guard let self,
        self.pendingLaunchGeneration == currentGeneration,
        self.generation == currentGeneration,
        !self.done
      else { return }
      self.pendingLaunchGeneration = nil
      self.retireTimeout = nil
      if self.retiring.isEmpty {
        self.startProcess(for: currentGeneration)
        return
      }
      self.done = true
      self.onFailure?("旧的本机服务尚未完全退出，已停止本次启动。请稍后重新连接，已有任务不会自动重发。")
    }
    retireTimeout = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 8.5, execute: work)
  }

  private func drainPendingLaunch() {
    guard retiring.isEmpty,
      let targetGeneration = pendingLaunchGeneration,
      targetGeneration == generation,
      !done
    else { return }
    pendingLaunchGeneration = nil
    retireTimeout?.cancel()
    retireTimeout = nil
    startProcess(for: targetGeneration)
  }

  private func startProcess(for currentGeneration: UInt64) {
    guard generation == currentGeneration, !done else { return }
    let task = Process()
    let stdout = Pipe()
    let stdin = Pipe()
    let queue = DispatchQueue(label: "com.divano.desk.reply.\(currentGeneration)")
    let node = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/node")
    task.executableURL = node
    task.currentDirectoryURL = DeskPaths.resources
    task.arguments = [DeskPaths.resources.appendingPathComponent("divano/macos/host.mjs").path]
    let env = ProcessInfo.processInfo.environment
    let allowed = [
      "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "SSH_AUTH_SOCK",
      "LC_ALL", "__CF_USER_TEXT_ENCODING", "HTTP_PROXY", "HTTPS_PROXY",
      "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "AGY_UNIFIED_LOGIN",
    ]
    var clean = env.filter { allowed.contains($0.key) }
    // Keep the GUI host's executable search path fixed. Only the verified Gemini
    // resolver may inspect a caller's PATH. No shell or login profile is loaded.
    clean["SINE_GEMINI_PATH"] = env["PATH"]
    clean["GEMINI_API_KEY"] = env["GEMINI_API_KEY"]
    clean["PATH"] =
      node.deletingLastPathComponent().path
      + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    clean["NO_PROXY"] = "127.0.0.1,localhost"
    clean["no_proxy"] = "127.0.0.1,localhost"
    task.environment = clean
    task.standardOutput = stdout
    task.standardInput = stdin
    task.standardError = FileHandle.nullDevice
    task.terminationHandler = { [weak self, weak task] _ in
      DispatchQueue.main.async {
        guard let self, let task else { return }
        if let output = task.standardOutput as? Pipe {
          output.fileHandleForReading.readabilityHandler = nil
        }
        self.retiring.removeAll { $0.process === task }
        if self.process === task {
          let pendingPipe = self.input?.fileHandleForWriting
          let pendingQueue = self.writeQueue
          self.process = nil
          self.input = nil
          self.writeQueue = nil
          self.ownsServer = false
          if let pendingPipe {
            let closeQueue = pendingQueue ?? DispatchQueue(label: "com.divano.desk.reply.close")
            closeQueue.async {
              try? pendingPipe.close()
            }
          }
        }
        if self.generation == currentGeneration, !self.done {
          self.stop()
          self.onFailure?("本机服务连接已结束。请重新连接，已有任务不会自动重发。")
          return
        }
        self.drainPendingLaunch()
      }
    }
    process = task
    input = stdin
    writeQueue = queue
    stdout.fileHandleForReading.readabilityHandler = { [weak self, weak task] pipe in
      let data = pipe.availableData
      if data.isEmpty { pipe.readabilityHandler = nil }
      DispatchQueue.main.async {
        guard let self, let task,
          self.generation == currentGeneration,
          self.process === task,
          !self.done
        else { return }
        if data.isEmpty {
          self.stop()
          self.onFailure?("本机服务连接已结束。请重新连接，已有任务不会自动重发。")
          return
        }
        self.receive(data)
      }
    }
    do { try task.run() } catch {
      stdout.fileHandleForReading.readabilityHandler = nil
      process = nil
      input = nil
      writeQueue = nil
      queue.async {
        try? stdin.fileHandleForWriting.close()
      }
      stop()
      onFailure?("无法打开内置运行程序。请检查应用是否完整。")
    }
  }

  private func requestSnapshot() {
    guard !awaitingSnapshot else { return }
    awaitingSnapshot = true
    onDesktop?("snapshotLost", [:])
  }

  func receive(_ data: Data) {
    let currentGeneration = generation
    buffer.append(data)
    if buffer.count > 48_000_000 {
      stop()
      onFailure?("收到无法识别的服务响应，已断开连接。")
      return
    }
    while let newline = buffer.firstIndex(of: 10) {
      guard !done, generation == currentGeneration else { return }
      let line = buffer.prefix(upTo: newline)
      buffer.removeSubrange(...newline)
      guard let message = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else {
        requestSnapshot()
        continue
      }
      if let owns = message["owned"] as? Bool { ownsServer = owns }
      switch message["type"] as? String {
      case "computer":
        if ownsServer { onComputer?(message) }
      case "desktop":
        if let data = message["data"] as? DeskObject, let event = message["event"] as? String {
          if event == "state" { awaitingSnapshot = false }
          onDesktop?(event, data)
        } else {
          requestSnapshot()
        }
      case "open": onStart?()
      case "lost": onConnection?(false)
      case "restored": onConnection?(true)
      case "error":
        let reason = message["reason"] as? String ?? "连接失败，请重试。"
        stop()
        onFailure?(reason)
        return
      default: break
      }
    }
  }
}
