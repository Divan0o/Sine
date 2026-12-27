import AppKit
import SwiftUI
import UniformTypeIdentifiers

extension SineSession {
  func loadProfiles(boot: Bool = false) {
    // A reconnect starts disabled until the selected directory is verified off the UI thread.
    let archiveStatus: DeskObject = ["enabled": false]
    do {
      profiles = try APIConnections.load()
      let publicList = try profiles.map { profile -> DeskObject in
        var info = try deskPublic(profile) as? DeskObject ?? [:]
        info["levels"] = profile.levels
        return info
      }
      send(boot ? "hello" : "profiles", ["profiles": publicList, "archive": archiveStatus])
    } catch {
      note("无法读取第三方连接，原有配置保持不变。")
      if boot { send("hello", ["profiles": [], "archive": archiveStatus]) }
    }
  }
  func hello() { send("hello", ["profiles": [], "archive": ["enabled": false]]) }
  func readInstallation(_ data: SineItem) {
    guard data["operation"] == InstallRead.operation, UUID(uuidString: data["token"]) != nil else {
      return
    }
    let token = data["token"]
    let target = data["target"]
    let version = data["recorded"]
    let path = DeskPaths.base
    Task {
      let value = await Task.detached {
        try? InstallRead.inspect(target, recorded: version, base: path)
      }.value
      self.send(
        "checkResult",
        ["target": target, "token": token, "ok": value != nil, "result": value ?? ""])
    }
  }
  func selectProject() {
    guard canEditBlankProject else { return }
    let originEpoch = epoch
    let originProject = project
    let picker = NSOpenPanel()
    picker.canChooseFiles = false
    picker.canChooseDirectories = true
    picker.allowsMultipleSelection = false
    picker.prompt = "使用此文件夹"
    picker.message = "此对话中的助手可在你选定的项目内工作。"
    picker.beginSheetModal(for: app.window) { [weak self] answer in
      guard let self, answer == .OK, let path = picker.url?.path else { return }
      guard self.canEditBlankProject, self.epoch == originEpoch,
        self.project == originProject
      else { return }
      self.send("folder", ["path": path])
    }
  }
  func exportFile(_ data: SineItem) {
    let save = NSSavePanel()
    let team = data["kind"] == "team"
    let omitted = team ? 0 : max(0, data.count("omitted"))
    save.nameFieldStringValue = team ? "Sine 团队.divanoteam" : "Sine 对话.divanodesk"
    if team {
      save.message = "只导出分工模板。"
    } else if omitted > 0 {
      save.message =
        "已排除 \(omitted) 轮结果未知（已人工处理）的记录，未将其标为成功。导出文件包含其余消息、任务引用、项目路径和你转交的原文，不含助手回复、审批或私有记忆。请选择保存或取消。"
    } else {
      save.message = "包含消息、任务引用、项目路径和你转交的原文。不会另附助手回复、审批或私有记忆。请妥善保管。"
    }
    if save.runModal() == .OK, let url = save.url {
      do { try data["text"].write(to: url, atomically: true, encoding: .utf8) } catch {
        note("导出未完成。")
      }
    }
  }
  func importFile(team: Bool) {
    let picker = NSOpenPanel()
    picker.canChooseDirectories = false
    picker.canChooseFiles = true
    picker.allowsMultipleSelection = false
    picker.allowedContentTypes = [
      UTType(filenameExtension: team ? "divanoteam" : "divanodesk") ?? .data
    ]
    guard picker.runModal() == .OK, let url = picker.url else { return }
    do {
      let limit = team ? 131072 : 4 * 1024 * 1024
      let handle = try FileHandle(forReadingFrom: url)
      defer { try? handle.close() }
      guard let data = try handle.read(upToCount: limit + 1), data.count <= limit,
        let text = String(data: data, encoding: .utf8)
      else { throw DeskIssue.invalid }
      if team { send("import", ["kind": "team", "text": text]) } else { importRoom(text) }
    } catch { note("无法读取，文件过大或格式不正确。") }
  }
  func jump(_ id: String) {
    if panel?.id == "archive" {
      if archiveDirty || archivePreparing {
        requestArchiveLeave(.jump(id))
        return
      }
      exitArchivePanel()
    }
    panel = nil
    performJump(id)
  }
  func performJump(_ id: String) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) { [weak self] in
      guard let self else { return }
      switch id {
      case "notes": self.app.showKnowledge()
      case "computer": self.app.showComputer()
      case "form": self.app.showPrivateForm()
      case "health": self.app.showMaintenance()
      default: break
      }
    }
  }
}
