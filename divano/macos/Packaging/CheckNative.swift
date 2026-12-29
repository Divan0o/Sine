import AppKit
import CoreImage
import SineCards
import Combine
import Foundation
import SwiftUI

// Exercise the actual studio and its visibility notifications without
// bringing a test window over the user's foreground application.
@MainActor private final class StudioWindow: NSWindow {
  var visibleForCheck = false
  override var isVisible: Bool { visibleForCheck }
  override var occlusionState: NSWindow.OcclusionState { visibleForCheck ? [.visible] : [] }
  func setVisibility(_ value: Bool) {
    visibleForCheck = value
    NotificationCenter.default.post(name:NSWindow.didChangeOcclusionStateNotification, object:self)
  }
}

// A real AppKit hosting surface with synthetic values. No live data or service launches.
@main @MainActor struct CheckNative {

  static func checkWorkbenchGrants(_ host: Workbench, state: DeskObject) {
    let model = SineSession(host, skillStore: nil)
    model.online = true
    model.setState(SineItem(state))
    var commands = [SineItem]()
    model.post = { raw in commands.append(SineItem(raw)); return true }
    let manager = WorkbenchManagement()
    precondition(!manager.enabled && manager.sessions.isEmpty)
    manager.refreshStatus(model)
    guard let action = commands.last else { preconditionFailure("missing local status query") }
    precondition(action["method"] == "workbench.manage" && action["op"] == "bot" && action["managementOp"] == "status")
    precondition(!manager.receive(SineItem(["requestId": UUID().uuidString.lowercased()])))
    precondition(manager.receive(SineItem(["requestId": action["requestId"], "management": ["enabled": false, "sessions": [], "requests": []] as DeskObject])))
    precondition(manager.loaded && !manager.enabled && !manager.agentBusy)
    let bot = SineItem(["id":"worker", "provider":"codex", "status":"active","role":"worker"])
    precondition(CardDraftChoice.isEligibleBot(bot) && CardDraftChoice.defaultKind(for:bot) == "receiver")
    precondition(!CardDraftChoice.isEligibleBot(SineItem(["status":"active","provider":"gemini"])))
    precondition(SineItem(["removed":true]).isRemoved && !SineItem(["removed":"true"]).isRemoved)
    precondition(SineItem(["cardVersion":"1"]).cardVersionInt == 1)
    for length in [80,81,120,121] {
      precondition(CardDraftChoice.validLabel(String(repeating:"测", count:length)) == (length <= 120))
    }
    precondition(CardDraftChoice.validLabel(String(repeating:"e\u{301}", count:60)))
    precondition(!CardDraftChoice.validLabel(String(repeating:"e\u{301}", count:61)))
    precondition(!CardDraftChoice.validLabel("  ") && CardDraftChoice.validLabel("",allowEmpty:true))
    let id = UUID().uuidString.lowercased()
    func grant(_ repo:String = "") -> Bool {
      manager.allowSession(model,id:id,code:"123456",botIds:["worker"],scopes:["read"],budget:1,repo:repo)
    }
    precondition(!grant("/tmp") && grant())
    let failed = manager.lastSentAllowRequestId
    precondition(manager.receive(SineItem(["requestId":failed,"issue":"短码已过期"])))
    precondition(manager.allowConfirmed.isEmpty && grant())
    let success = manager.lastSentAllowRequestId
    let response:DeskObject = ["enabled":true,"sessions":[["id":id,"active":true,"remaining":1,"botIds":"worker"] as DeskObject]]
    precondition(!manager.receive(SineItem(["requestId":failed,"management":response])))
    precondition(manager.allowConfirmed.isEmpty)
    precondition(manager.receive(SineItem(["requestId":success,"management":response])))
    precondition(manager.allowConfirmed == success)
    precondition(!CardDraftChoice.acceptsDraft(bot))
    for stop in [false,true] {
      manager.refreshStatus(model)
      let live: DeskObject = ["enabled":true, "sessions":[["id":id]],"requests":[["id":id]]]
      precondition(manager.receive(SineItem(["requestId":commands.last!["requestId"],"management":live])))
      manager.resolveRequest(model,id:id,approve:true)
      let late = commands.last!["requestId"]
      precondition(manager.agentBusy)
      if stop { manager.setEnabled(model,false) } else { manager.revokeSession(model,id:id) }
      let urgent = commands.last!
      precondition(urgent["managementOp"] == (stop ? "enable" : "revoke"))
      let closed: DeskObject = ["enabled":!stop,"sessions":[],"requests":[]]
      precondition(manager.receive(SineItem(["requestId":urgent["requestId"],"management":closed])))
      precondition(!manager.receive(SineItem(["requestId":late,"management":live])))
      precondition(!manager.agentBusy && manager.urgentControl.isEmpty && manager.enabled == !stop && manager.sessions.isEmpty)
    }
    manager.clear()
    precondition(!manager.loaded && !manager.enabled)
    print("PASS local management reply ownership, retired tracks and versioned card kinds")
  }

  static func checkEditingBoundaries(_ host: Workbench, state: DeskObject) {
    let model = SineSession(host, skillStore: nil)
    var calls = [SineItem]()
    var refused = ""
    model.post = { data in
      let action = SineItem(data)
      calls.append(action)
      return action["op"] != refused
    }
    model.online = true
    model.setState(SineItem(state))
    let original = "已有正文 🌿"
    model.refreshDraft(original)
    for staged in [false, true] {
      if staged {
        model.openSkill(.goal)
        model.stageGoal("临时文字", actor: "", checks: "保留", budget: "")
        precondition(calls.last?["op"] == "editing" && calls.last?.flag("active") == true)
        precondition(calls.last?.raw["text"] == nil)
      }
      let before = calls.count
      for _ in 0..<25 {
        for input in ["/rev ", "rev", "/rev.", "替换粘贴"] {
          model.editComposer("/")
          model.editComposer("/rev")
          model.editComposer(input, typed: input != "替换粘贴")
          precondition(model.handleSkillKey(53))
          precondition(model.draft == original)
          precondition(model.composerText == (staged ? "临时文字" : original))
        }
      }
      let emitted = calls[before...]
      if staged {
        precondition(emitted.isEmpty)
      } else {
        precondition(emitted.count == 200)
        for (offset, call) in emitted.enumerated() {
          precondition(call["op"] == "editing")
          precondition(call.id == state["id"] as? String)
          precondition(call.flag("active") == (offset % 2 == 0))
          precondition(call.raw["text"] == nil)
        }
      }
      model.clearStage()
    }
    for name in BuiltInSkill.allCases.map(\.id) + ["评审", "ctx"] {
      for separator in ["：", ":", "，", ",", "。", "？", "!", " ", "\n", "\t", "#", "（", "?", "💡"] {
        let value = "  /" + name + separator + "演示"
        model.editComposer(value, typed: false)
        model.sendMessage()
        precondition(model.nonce.isEmpty && model.draft == value)
        model.closePanel()
      }
    }
    for sample in ["/unregistered?", "/尚未配置！", "/review#ref", "/team（样例）"] {
      model.refreshDraft(sample)
      model.sendMessage()
      precondition(model.nonce.isEmpty && model.draft == sample)
      model.closePanel()
    }
    precondition(!calls.contains { $0["op"] == "begin" })
    model.context.choices["direct"] = SineItem(["id": "pending"])
    model.refreshDraft("/goal 检查")
    model.sendMessage()
    precondition(model.panel == nil && !model.context.direct.empty)
    model.dropContext()
    model.sendMessage()
    precondition(model.panel?.id == "goal")
    model.begin([
      "mode": "goal", "goalAction": "set", "text": "检查", "acceptance": "核对结果",
      "assistant": model.assistant,
    ])
    let active = model.nonce
    precondition(calls.last?["goalCommandDraft"] == model.draft)
    precondition(!active.isEmpty && calls.last?["draftRevision"] == model.draftRevision)
    model.receive("prepared", ["origin": model.state.id, "nonce": "other", "turns": []])
    model.receive("issue", ["op": "confirm", "nonce": "other", "text": "旧回执"])
    model.receive("sent", ["id": model.state.id, "nonce": "other", "text": model.draft])
    precondition(model.nonce == active && model.draft == "/goal 检查")
    model.abandon()
    model.closePanel()
    model.sendMessage()
    precondition(model.panel?.id == "goal")
    model.stageGoal("检查", actor: model.assistant, checks: "验证", budget: "")
    precondition(model.staged?.text == "检查")
    model.editStage()
    model.begin([
      "mode": "goal", "goalAction": "set", "text": "检查", "acceptance": "验证",
      "assistant": model.assistant,
    ])
    precondition(!model.nonce.isEmpty && calls.last?["goalCommandDraft"] == "/goal 检查")
    model.abandon()
    model.closePanel()
    model.clearStage()
    refused = "draft"
    model.refreshDraft(original)
    model.select("other")
    precondition(!model.isSwitching && !model.message.isEmpty && model.draft == original)
    refused = "select"
    model.select("other")
    let pending = calls.last!
    precondition(pending["op"] == "draft" && !pending["flushToken"].isEmpty)
    precondition(!model.isSwitching && model.hasUnconfirmedCurrentDraft && model.draft == original)
    model.receive(
      "draftFlushed",
      [
        "id": pending.id, "flushToken": pending["flushToken"],
        "draftRevision": pending["draftRevision"],
      ])
    precondition(calls.last?["op"] == "select" && !model.isSwitching && !model.message.isEmpty)
    precondition(model.draft == original && !model.hasUnconfirmedCurrentDraft)
    refused = ""
    model.select("other")
    let before = calls.count
    model.editComposer("早到按键")
    model.sendMessage()
    precondition(!model.appendCitation("引用文字", room: model.state.id))
    precondition(model.isSwitching && model.draft == original && calls.count == before)
    var next = state
    next["id"] = "other"
    next["draft"] = "另一个对话"
    model.setState(SineItem(next))
    precondition(!model.isSwitching && model.draft == "另一个对话")
    model.editComposer("编辑新会话")
    precondition(calls.last?["text"] == "编辑新会话" && calls.last?.id == "other")
    next["assistant"] = "custom"
    next["id"] = "member"
    next["people"] = [["id": "custom", "name": "A", "duty": "核对"]]
    model.setState(SineItem(next))
    model.openSkill(.goal)
    model.stageGoal("不丢失内容", actor: "", checks: "检查", budget: "")
    precondition(model.staged?.payload.recipients == ["custom"])
    next["people"] = [["id": "custom", "name": "A", "duty": "变更后"]]
    model.setState(SineItem(next))
    precondition(!model.validateStage() && model.staged?.text == "不丢失内容")
    model.context.choices["direct"] = SineItem(["id": "pending"])
    next["archived"] = true
    model.setState(SineItem(next))
    precondition(model.staged == nil && model.context.direct.empty && !model.canSend)
    // Temporary skillMenu without a draft acts as editing state across sync and archive gates.
    var idleRoom = state
    let idleID = state["id"] as! String
    idleRoom["draft"] = ""
    idleRoom["activity"] = "idle"
    idleRoom["rooms"] = [
      ["id": idleID, "title": "闲置对话", "state": "idle", "assistant": state["assistant"] ?? ""]
        as DeskObject,
      ["id": "other", "title": "另一个对话", "state": "idle", "assistant": state["assistant"] ?? ""]
        as DeskObject,
    ]
    model.setState(SineItem(idleRoom))
    model.refreshDraft("")
    let menuStart = calls.count
    precondition(!model.isEditing(idleID) && model.canArchiveRoom(idleID))
    model.editComposer("/")
    precondition(model.skillMenu != nil && model.isEditing(idleID) && !model.canArchiveRoom(idleID))
    precondition(calls.count == menuStart + 1)
    precondition(calls.last?["op"] == "editing" && calls.last?.id == idleID)
    precondition(calls.last?.flag("active") == true)
    // Updating query, toggling catalog, or moving selection must not resend editing.
    model.editComposer("/rev")
    model.toggleCatalog()
    precondition(model.handleSkillKey(125))
    precondition(calls.count == menuStart + 1)
    // Esc closes the menu and releases editing state.
    precondition(model.handleSkillKey(53))
    precondition(model.skillMenu == nil && !model.isEditing(idleID) && model.canArchiveRoom(idleID))
    precondition(calls.count == menuStart + 2)
    precondition(calls.last?["op"] == "editing" && calls.last?.id == idleID)
    precondition(calls.last?.flag("active") == false)
    // Menu cooperates with staged draft without duplicate toggles.
    model.openSkill(.goal)
    model.stageGoal("暂存目标", actor: "", checks: "检查", budget: "")
    let coopStart = calls.count
    precondition(model.isEditing(idleID) && !model.canArchiveRoom(idleID))
    model.toggleSkills()
    precondition(model.skillMenu != nil && calls.count == coopStart)
    precondition(model.handleSkillKey(53))
    precondition(model.skillMenu == nil && model.staged != nil && calls.count == coopStart)
    precondition(model.isEditing(idleID) && !model.canArchiveRoom(idleID))
    // Switching rooms while both menu and staged draft are active sends only one false for the old room.
    model.toggleSkills()
    let switchStart = calls.count
    var otherRoom = idleRoom
    otherRoom["id"] = "other"
    model.setState(SineItem(otherRoom))
    precondition(model.skillMenu == nil && model.staged == nil)
    precondition(calls.count == switchStart + 1)
    precondition(calls.last?["op"] == "editing" && calls.last?.id == idleID)
    precondition(calls.last?.flag("active") == false)
    // Disconnect clears the menu without sending editing while offline.
    model.editComposer("/")
    precondition(model.skillMenu != nil && calls.last?.flag("active") == true)
    let disconnectStart = calls.count
    model.disconnect()
    precondition(model.skillMenu == nil && calls.count == disconnectStart)
    model.online = true
    model.setState(SineItem(idleRoom))
    // Re-entrant editing panel reporting, archive room switch closing stale panels, and non-recursive sync.
    for panelID in ["goal", "context", "round", "confirm"] {
      let panelStart = calls.count
      model.panel = SinePanel(id: panelID)
      precondition(model.isEditing(idleID) && !model.canArchiveRoom(idleID))
      precondition(calls.count == panelStart + 1)
      precondition(
        calls.last?["op"] == "editing" && calls.last?.id == idleID
          && calls.last?.flag("active") == true && calls.last?.raw["text"] == nil)
      // Toggling skillMenu or setting the same panel must not send duplicate editing events.
      model.toggleSkills()
      model.panel = SinePanel(id: panelID)
      precondition(calls.count == panelStart + 1)
      model.cancelSkills()
      model.panel = nil
      precondition(calls.count == panelStart + 2)
      precondition(
        calls.last?["op"] == "editing" && calls.last?.id == idleID
          && calls.last?.flag("active") == false)
      // Switching to another room or blank room (e.g. archive switch) closes the panel and releases old room editing state.
      for destination in ["other", ""] {
        model.setState(SineItem(idleRoom))
        model.panel = SinePanel(id: panelID)
        let beforeSwitch = calls.count
        var target = idleRoom
        target["id"] = destination
        model.setState(SineItem(target))
        precondition(model.panel == nil, panelID + "->" + destination)
        precondition(calls.count == beforeSwitch + 1, panelID + "->" + destination)
        precondition(
          calls.last?["op"] == "editing" && calls.last?.id == idleID
            && calls.last?.flag("active") == false, panelID + "->" + destination)
      }
      model.setState(SineItem(idleRoom))
    }
    // Switching away while a room-scoped nonce is in flight must not mark the new room as editing.
    let originNonce = UUID().uuidString.lowercased()
    model.refreshDraft("在途请求")
    model.begin(["mode": "direct", "text": model.draft])
    precondition(!model.nonce.isEmpty)
    let beforeOriginSwitch = calls.count
    var switchTarget = idleRoom
    switchTarget["id"] = "other"
    model.setState(SineItem(switchTarget))
    precondition(model.panel == nil)
    precondition(
      calls.dropFirst(beforeOriginSwitch).filter { $0["op"] == "editing" }.allSatisfy {
        $0.id == idleID && $0.flag("active") == false
      })
    precondition(
      !calls.dropFirst(beforeOriginSwitch).contains {
        $0["op"] == "editing" && $0.id == "other" && $0.flag("active") == true
      })
    model.abandon()
    precondition(!originNonce.isEmpty)
    model.setState(SineItem(idleRoom))
    // Re-entrant post closing the panel during editing(true) must settle without recursion.
    let savedPost = model.post
    var reentered = false
    var reentrantOps = [SineItem]()
    model.post = { data in
      let item = SineItem(data)
      reentrantOps.append(item)
      if !reentered && item["op"] == "editing" && item.flag("active") == true {
        reentered = true
        model.panel = nil
      }
      return true
    }
    model.panel = SinePanel(id: "goal")
    model.post = savedPost
    precondition(
      reentered && model.panel == nil && reentrantOps.count == 2
        && reentrantOps[0]["op"] == "editing" && reentrantOps[0].flag("active") == true
        && reentrantOps[1]["op"] == "editing" && reentrantOps[1].flag("active") == false)
    // Fallback write failures must not clear unrelated in-flight nonce/context; response/checkDecision release only matching lock.
    let activeTurn = UUID().uuidString.lowercased()
    let staleTurn = UUID().uuidString.lowercased()
    let activeCtx = UUID().uuidString.lowercased()
    let staleCtx = UUID().uuidString.lowercased()
    model.nonce = activeTurn
    model.preview = SineItem(["nonce": activeTurn, "token": "tok-preview"])
    model.panel = SinePanel(id: "confirm")
    model.recordDispatchTickets(["job-active": "ticket-active"], for: activeTurn)
    model.ticketByJob["job-older"] = "ticket-older"
    model.context.saving = true
    model.context.loading = true
    model.context.locating = true
    model.context.request = activeCtx
    model.locks = ["tok-a", "tok-b", "chk-a", "chk-b"]
    var refuseOp = ""
    model.post = { data in
      let item = SineItem(data)
      calls.append(item)
      return item["op"] != refuseOp
    }
    for unrelated in ["rename", "flag", "stop", "resolve", "rebindGoal"] {
      refuseOp = unrelated
      precondition(!model.send(unrelated, ["id": idleID]))
      precondition(
        model.nonce == activeTurn && model.panel?.id == "confirm"
          && model.context.saving && model.context.loading && model.context.locating
          && model.context.request == activeCtx
          && model.ticketByJob["job-active"] == "ticket-active"
          && model.locks == ["tok-a", "tok-b", "chk-a", "chk-b"])
    }
    refuseOp = "context"
    precondition(!model.send("context", ["id": idleID, "nonce": staleCtx]))
    precondition(model.context.saving && model.context.request == activeCtx)
    refuseOp = "abandon"
    model.message = "keep-msg"
    precondition(!model.send("abandon", ["nonce": staleTurn]))
    precondition(model.nonce == activeTurn && model.panel?.id == "confirm" && model.message == "keep-msg")
    refuseOp = "dispatch"
    precondition(!model.send("dispatch", ["nonce": staleTurn, "token": "tok-stale"]))
    precondition(
      model.nonce == activeTurn && model.panel?.id == "confirm"
        && model.ticketByJob["job-active"] == "ticket-active")
    refuseOp = "response"
    precondition(!model.send("response", ["id": "other-room", "token": "tok-b"]))
    precondition(model.locks == ["tok-a", "tok-b", "chk-a", "chk-b"])
    precondition(!model.send("response", ["id": idleID, "token": "tok-a"]))
    precondition(
      model.locks == ["tok-b", "chk-a", "chk-b"]
        && model.nonce == activeTurn && model.context.saving && model.context.request == activeCtx)
    refuseOp = "checkDecision"
    precondition(!model.send("checkDecision", ["id": idleID, "token": "chk-a"]))
    precondition(
      model.locks == ["tok-b", "chk-b"]
        && model.nonce == activeTurn && model.context.saving && model.context.request == activeCtx)
    // Matching dispatch failure closes only the matching pending turn and revokes only its tickets.
    refuseOp = "dispatch"
    precondition(!model.send("dispatch", ["nonce": activeTurn, "token": "tok-deliv"]))
    precondition(
      model.nonce.isEmpty && model.panel == nil
        && model.ticketByJob["job-active"] == nil && model.ticketByJob["job-older"] == "ticket-older"
        && model.context.saving && model.context.request == activeCtx)
    // Matching confirm failure clears only the matching pending turn and closes confirm panel.
    let confirmTurn = UUID().uuidString.lowercased()
    model.nonce = confirmTurn
    model.preview = SineItem(["nonce": confirmTurn, "token": "tok-c"])
    model.panel = SinePanel(id: "confirm")
    refuseOp = "confirm"
    precondition(!model.send("confirm", ["nonce": confirmTurn, "token": "tok-c"]))
    precondition(
      model.nonce.isEmpty && model.panel == nil
        && model.context.saving && model.context.request == activeCtx)
    // Matching abandon failure clears matching turn without overwriting message.
    let abandonTurn = UUID().uuidString.lowercased()
    model.nonce = abandonTurn
    model.panel = SinePanel(id: "confirm")
    model.message = "保留提示"
    refuseOp = "abandon"
    precondition(!model.send("abandon", ["nonce": abandonTurn]))
    precondition(model.nonce.isEmpty && model.panel == nil && model.message == "保留提示")
    model.context = ContextSession()
    model.locks = []
    model.post = savedPost
    // ArchivePanel display whitelist supports current and legacy messages without 0600/0400 directory guidance.
    for failure in ArchiveFailure.allCases {
      precondition(ArchivePanel.displayError(failure.rawValue) == failure.message)
      precondition(ArchivePanel.displayError(failure.message) == failure.message)
      precondition(!failure.message.contains("0600") && !failure.message.contains("0400"))
    }
    precondition(
      ArchivePanel.displayError(
        "归档文件或目录权限已变化，请恢复为仅本人可读写（0600 或 0400）后重试。原对话已保留。")
        == ArchiveFailure.permissions.message)
    precondition(
      ArchivePanel.displayError("归档文件内容已被修改或与记录不一致，已停止覆盖。原对话已保留。")
        == ArchiveFailure.changed.message)
    precondition(
      ArchivePanel.displayError("归档未完成，原对话已保留。可在设置中重试。")
        == ArchiveFailure.other.message)
    precondition(
      ArchivePanel.displayError("/private/fixture/secret/path") == ArchiveFailure.other.message)
    print(
      "PASS 200 temporary searches, slash punctuation and aliases, goal origin, late events, switch and role edits"
    )
  }

  static func checkSkills(_ host: Workbench, state: DeskObject) {
    let domain = "sine.check." + UUID().uuidString
    let preferences = UserDefaults(suiteName: domain)!
    defer { preferences.removePersistentDomain(forName: domain) }
    let model = SineSession(host, skillStore: preferences)
    var calls = [SineItem]()
    model.post = {
      calls.append(SineItem($0))
      return true
    }
    model.online = true
    model.setState(SineItem(state))
    let route = model.modelID
    let previous = "已有草稿 🌿\n第二行 "
    model.refreshDraft(previous)
    model.toggleSkills()
    precondition(model.skillResults == [.context, .handoff, .kb, .team, .review, .goal])
    precondition(model.handleSkillKey(126) && model.activeSkill == .goal)
    precondition(model.handleSkillKey(125) && model.activeSkill == .context)
    model.toggleCatalog()
    precondition(
      model.skillResults.count == BuiltInSkill.allCases.count
        && Set(model.skillResults) == Set(BuiltInSkill.allCases))
    precondition(model.handleSkillKey(53) && model.skillMenu == nil && model.draft == previous)
    model.editComposer("/")
    model.editComposer("/sxw")
    precondition(model.activeSkill == .context && model.composerText == "/sxw")
    model.saveDraft()
    precondition(calls.last?["text"] == previous)
    model.cancelSkills()
    precondition(model.composerText == previous)
    model.editComposer("/")
    model.editComposer("")
    precondition(model.skillMenu == nil && model.composerText == previous)
    for plain in [
      "/Library/Example/src", "//files", "https://example.org/a", "解释 /kb", "> /fresh",
      String(repeating: "\u{60}", count: 3) + "\n/team", "/goal 记录结果",
    ] {
      model.editComposer(plain)
      precondition(model.skillMenu == nil && model.composerText == plain)
    }
    model.editComposer("/team", typed: false)
    precondition(model.skillMenu == nil)
    model.sendMessage()
    precondition(model.panel?.id == "round" && model.intent == "both")
    model.closePanel()
    model.refreshDraft(previous)
    for (query, skill) in [
      ("ctx", BuiltInSkill.context), ("交接", .handoff), ("zsk", .kb), ("团队", .team), ("HP", .review),
      ("mubiao", .goal), ("固定", .pin), ("精简", .compact), ("xk", .fresh),
    ] {
      model.editComposer("/" + query)
      precondition(model.activeSkill == skill)
      model.cancelSkills()
    }
    model.editComposer("/nosuchskill")
    model.sendMessage()
    precondition(model.skillResults.isEmpty && model.skillMenu != nil && model.draft == previous)
    model.cancelSkills()
    for entry in [BuiltInSkill.context, .pin, .fresh, .compact] {
      model.editComposer("/" + entry.rawValue)
      model.sendMessage()
      precondition(model.panel?.id == "context" && model.context.skill == entry)
      precondition(calls.last?["op"] == "context" && calls.last?["text"] == previous)
      model.closePanel()
    }
    model.editComposer("/handoff")
    model.sendMessage()
    precondition(
      model.panel?.id == "round" && model.roundSkill == .handoff && model.roundDraft == nil)
    model.closePanel()
    model.editComposer("/review")
    model.sendMessage()
    precondition(model.panel == nil && !model.notice.isEmpty)
    var team = state
    team["group"] = true
    team["rows"] = [["id": "result", "role": "assistant", "state": "completed", "body": "完成"]]
    model.setState(SineItem(team))
    model.editComposer("/review")
    model.sendMessage()
    precondition(model.panel?.id == "round" && model.intent == "review")
    model.closePanel()
    model.editComposer("/fresh")
    model.sendMessage()
    precondition(model.panel?.id == "round" && model.roundSkill == .fresh)
    model.closePanel()
    model.toggleSkills()
    model.openSkill(.goal)
    precondition(model.panel?.id == "goal" && model.goalSeed == previous)
    model.closePanel()
    precondition(model.modelID == route && model.draft == previous && model.nonce.isEmpty)
    let staged = SineRoundDraft(
      room: model.state.id, mode: "both", goal: "", template: "", chair: "", thinking: "",
      selected: ["codex"], tasks: [:], sources: [:], routes: [:], efforts: [:])
    model.round("both", skill: .handoff)
    model.roundDraft = staged
    precondition(!model.canStageHandoff(staged.selected))
    model.stageRound()
    precondition(model.staged == nil && model.panel?.id == "round")
    model.context.choices["codex"] = SineItem(["items": [["id": "s1"]]])
    precondition(model.canStageHandoff(staged.selected))
    precondition(!model.canStageHandoff([]) && !model.canStageHandoff(["antigravity"]))
    precondition(!model.canStageHandoff(["codex", "antigravity"]))
    model.stageRound()
    precondition(model.panel == nil && model.staged?.skill == .handoff)
    precondition(model.draft == previous && model.composerText.isEmpty)
    precondition(model.staged?.label == "交接给 Codex · 1 段")
    model.editComposer("修订交接")
    model.sendMessage()
    precondition(model.panel?.id == "round" && model.roundDraft?.goal == "修订交接")
    precondition(model.context.choices["codex"]?.items("items").count == 1)
    model.closePanel()
    model.clearStage()
    precondition(model.staged == nil && model.draft == previous && model.context.choices.isEmpty)
    model.openSkill(.goal)
    model.stageGoal("核对发布", actor: "codex", checks: "无重复", budget: "3000")
    model.sendMessage()
    precondition(model.panel?.id == "goal" && model.goalSeed == "核对发布")
    model.closePanel()
    precondition(model.staged?.skill == .goal)
    model.project = "changed"
    model.sendMessage()
    precondition(model.panel?.id == "goal" && model.staged?.needsRecheck == true)
    precondition(!model.validateStage() && model.staged?.text == "核对发布" && model.draft == previous)
    model.closePanel()
    model.clearStage()
    model.project = "scratch"
    model.openSkill(.goal)
    model.stageGoal("核对发布", actor: "codex", checks: "无重复", budget: "3000")
    model.chooseModel("codex:demo")
    model.sendMessage()
    precondition(model.panel?.id == "goal" && model.staged?.needsRecheck == true)
    precondition(!model.validateStage() && model.staged?.text == "核对发布" && model.draft == previous)
    model.closePanel()
    model.clearStage()
    model.openSkill(.goal)
    model.stageGoal("核对发布", actor: "codex", checks: "无重复", budget: "3000")
    model.editComposer("/team")
    team["id"] = "other"
    team["draft"] = "另一个对话"
    model.setState(SineItem(team))
    precondition(model.skillMenu == nil && model.staged == nil && model.composerText == "另一个对话")
    precondition(calls.allSatisfy { ["draft", "context", "editing"].contains($0["op"]) })
    print(
      "PASS built-in skills, keyboard wrap, paths, aliases, guarded routing, room isolation and no delivery"
    )
    model.skillPreferences.set(.pin, enabled: true)
    precondition(!model.skillPreferences.favorites.contains(.pin))
    model.skillPreferences.set(.goal, enabled: false)
    model.skillPreferences.set(.pin, enabled: true)
    model.skillPreferences.move(.pin, by: -1)
    model.skillPreferences.history = 3
    model.skillPreferences.reminder = 80
    model.skillPreferences.showMeter = false
    let reopen = SineSession(host, skillStore: preferences)
    precondition(
      reopen.skillPreferences.favorites == [.context, .handoff, .kb, .team, .pin, .review])
    precondition(!reopen.skillPreferences.showMeter && reopen.skillPreferences.history == 3)
    precondition(!reopen.skillPreferences.warns(SineItem(["used": 99])))
    precondition(reopen.skillPreferences.warns(SineItem(["percent": 80])))
    for item in BuiltInSkill.allCases { model.skillPreferences.set(item, enabled: false) }
    precondition(model.skillPreferences.favorites.count == 1)
    model.refreshDraft("测试历史偏好")
    model.begin(["mode": "both", "text": model.draft])
    precondition(calls.last?["op"] == "begin" && calls.last?.count("historyLimit") == 3)
    print("PASS local skill preferences, persisted ordering, limits and unknown quota")
  }

  static func checkMemoryEditor() {
    let codex = SineItem([
      "id": "codex:demo", "member": "codex", "model": "demo", "name": "Codex", "service": "Codex",
    ])
    let ag = SineItem([
      "id": "antigravity:gemini-test", "member": "antigravity", "model": "gemini-test",
      "name": "Antigravity", "service": "Antigravity",
    ])
    let allModels = [codex, ag]
    let missingOwner = SineItem([
      "id": "custom-missing", "name": "旧助手", "member": "api", "model": "gone/model",
    ])

    let badExplicit = MemoryEditorLogic.initialRoute(
      explicitRoute: "api:gone/model", fallbackModelID: codex.id, owner: "codex",
      currentAssistant: "primary", people: [], models: allModels)
    precondition(badExplicit.route.isEmpty && !badExplicit.remember)

    let badOwner = MemoryEditorLogic.initialRoute(
      explicitRoute: "", fallbackModelID: codex.id, owner: missingOwner.id,
      currentAssistant: "primary", people: [missingOwner], models: allModels)
    precondition(badOwner.route.isEmpty && !badOwner.remember)

    let badFallback = MemoryEditorLogic.initialRoute(
      explicitRoute: "", fallbackModelID: "api:gone/model", owner: "primary",
      currentAssistant: "primary", people: [], models: allModels)
    precondition(badFallback.route.isEmpty && !badFallback.remember)

    let validExplicit = MemoryEditorLogic.initialRoute(
      explicitRoute: ag.id, fallbackModelID: codex.id, owner: "primary",
      currentAssistant: "primary", people: [], models: allModels)
    precondition(validExplicit.route == ag.id && validExplicit.remember)

    var draft = MemoryEditorDraft(
      owner: "primary", note: "note-a", text: "编辑中的 A", remember: true, route: codex.id)
    precondition(MemoryEditorLogic.canSave(draft: draft, version: "v1", models: allModels))
    MemoryEditorLogic.sanitizeRoute(&draft, models: [ag])
    precondition(draft.route.isEmpty)
    precondition(!MemoryEditorLogic.canSave(draft: draft, version: "v1", models: [ag]))
    draft.remember = false
    precondition(MemoryEditorLogic.canSave(draft: draft, version: "v1", models: [ag]))
    draft.remember = true
    MemoryEditorLogic.sanitizeRoute(&draft, models: [ag])
    precondition(draft.route.isEmpty)
    precondition(!MemoryEditorLogic.canSave(draft: draft, version: "v1", models: [ag]))

    // Bounds validation
    var invalidDraft = MemoryEditorDraft(
      owner: "primary", note: "", text: "   \n ", remember: false, route: "")
    precondition(!MemoryEditorLogic.canSave(draft: invalidDraft, version: "v1", models: allModels))
    invalidDraft.text = String(repeating: "a", count: 2001)
    precondition(!MemoryEditorLogic.canSave(draft: invalidDraft, version: "v1", models: allModels))
    invalidDraft.text = "合法正文"
    precondition(!MemoryEditorLogic.canSave(draft: invalidDraft, version: "", models: allModels))

    // Buffer protection: refresh, stale/wrong-owner/wrong-id save receipts, and edits in flight
    draft = MemoryEditorDraft(
      owner: "primary", note: "note-a", text: "编辑中的 A", remember: true, route: codex.id)
    var pendingSave: MemorySaveRequest? = MemorySaveRequest(requestId: "save-1", snapshot: draft)
    var pendingDeletes = [String: MemoryDeleteRequest]()
    let noteA: DeskObject = ["id": "note-a", "text": "旧 A"]
    let noteB: DeskObject = ["id": "note-b", "text": "B"]

    MemoryEditorLogic.applyReceipt(
      SineItem(["op": "memory", "owner": "primary", "version": "v2", "notes": [noteA, noteB]]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(draft.note == "note-a" && draft.text == "编辑中的 A" && pendingSave != nil)

    MemoryEditorLogic.applyReceipt(
      SineItem([
        "op": "saveMemory", "owner": "primary", "requestId": "old-save",
        "version": "v2", "notes": [noteA],
      ]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(
      draft.note == "note-a" && draft.text == "编辑中的 A" && pendingSave?.requestId == "save-1")

    MemoryEditorLogic.applyReceipt(
      SineItem([
        "op": "saveMemory", "owner": "other", "requestId": "save-1",
        "version": "v2", "notes": [noteA],
      ]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(
      draft.note == "note-a" && draft.text == "编辑中的 A" && pendingSave?.requestId == "save-1")

    // Deleting B while editing A must not clear A
    pendingDeletes["del-b"] = MemoryDeleteRequest(
      requestId: "del-b", owner: "primary", noteId: "note-b")
    MemoryEditorLogic.applyReceipt(
      SineItem([
        "op": "dropMemory", "owner": "primary", "requestId": "del-b",
        "version": "v3", "notes": [noteA],
      ]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(
      draft.note == "note-a" && draft.text == "编辑中的 A" && draft.remember
        && draft.route == codex.id && pendingDeletes.isEmpty)

    // Matching save receipt after user changed text must NOT clear new text
    draft.text = "编辑中的 A（继续修改）"
    MemoryEditorLogic.applyReceipt(
      SineItem([
        "op": "saveMemory", "owner": "primary", "requestId": "save-1",
        "version": "v4", "notes": [noteA],
      ]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(draft.note == "note-a" && draft.text == "编辑中的 A（继续修改）" && pendingSave == nil)

    // Exact matching save receipt clears the buffer
    pendingSave = MemorySaveRequest(requestId: "save-2", snapshot: draft)
    MemoryEditorLogic.applyReceipt(
      SineItem([
        "op": "saveMemory", "owner": "primary", "requestId": "save-2",
        "version": "v5", "notes": [noteA],
      ]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(draft.note.isEmpty && draft.text.isEmpty && pendingSave == nil)

    // A catalog refresh is not an edit, even when the removed model returns.
    for catalog in [[ag], allModels] {
      for edited in [false, true] {
        draft = MemoryEditorDraft(
          owner: "primary", note: "note-a", text: "保存文本", remember: true, route: codex.id)
        pendingSave = MemorySaveRequest(requestId: "catalog", snapshot: draft)
        MemoryEditorLogic.sanitizeRoute(&draft, models: [ag])
        if edited { draft.text = "另一段文本" }
        MemoryEditorLogic.applyReceipt(
          SineItem(["op": "saveMemory", "owner": "primary", "requestId": "catalog"]),
          draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: catalog
        )
        precondition(draft.route.isEmpty && pendingSave == nil)
        precondition(draft.text == (edited ? "另一段文本" : ""))
        precondition(draft.note == (edited ? "note-a" : ""))
      }

    }
    draft = MemoryEditorDraft(
      owner: "primary", note: "note-a", text: "保留改动", remember: true, route: codex.id)
    pendingSave = MemorySaveRequest(requestId: "reselected", snapshot: draft)
    MemoryEditorLogic.sanitizeRoute(&draft, models: [ag])
    draft.route = ag.id
    MemoryEditorLogic.applyReceipt(
      SineItem(["op": "saveMemory", "owner": "primary", "requestId": "reselected"]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(draft.route == ag.id && draft.text == "保留改动" && pendingSave == nil)

    // Unsaved new text survives refresh and unrelated delete receipts
    draft = MemoryEditorDraft(
      owner: "primary", note: "", text: "尚未提交的新文本", remember: true, route: codex.id)
    MemoryEditorLogic.applyReceipt(
      SineItem(["op": "memory", "owner": "primary", "version": "v6", "notes": [noteA]]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(draft.text == "尚未提交的新文本" && draft.note.isEmpty)

    // Actively deleting the note currently being edited preserves text as unbound new entry
    draft = MemoryEditorDraft(
      owner: "primary", note: "note-a", text: "保留这段文字", remember: true, route: codex.id)
    pendingSave = MemorySaveRequest(requestId: "save-a", snapshot: draft)
    pendingDeletes["del-a"] = MemoryDeleteRequest(
      requestId: "del-a", owner: "primary", noteId: "note-a")
    // Wrong owner or stale receipt still containing note-a must not detach
    MemoryEditorLogic.applyReceipt(
      SineItem([
        "op": "dropMemory", "owner": "other", "requestId": "del-a",
        "version": "v7", "notes": [],
      ]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(draft.note == "note-a" && pendingDeletes["del-a"] != nil)
    MemoryEditorLogic.applyReceipt(
      SineItem([
        "op": "dropMemory", "owner": "primary", "requestId": "del-a",
        "version": "v7", "notes": [noteA],
      ]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(draft.note == "note-a" && draft.text == "保留这段文字" && draft.remember)
    pendingDeletes["del-a"] = MemoryDeleteRequest(
      requestId: "del-a", owner: "primary", noteId: "note-a")
    pendingSave = MemorySaveRequest(requestId: "save-a", snapshot: draft)
    MemoryEditorLogic.applyReceipt(
      SineItem([
        "op": "dropMemory", "owner": "primary", "requestId": "del-a",
        "version": "v7", "notes": [],
      ]),
      draft: &draft, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes, models: allModels)
    precondition(
      draft.note.isEmpty && draft.text == "保留这段文字" && !draft.remember
        && draft.route.isEmpty && pendingSave == nil && pendingDeletes.isEmpty)
    precondition(MemoryEditorLogic.canSave(draft: draft, version: "v7", models: allModels))
    pendingSave = MemorySaveRequest(requestId: "fresh", snapshot: draft)
    precondition(
      !MemoryEditorLogic.canSave(
        draft: draft, version: "v7", models: allModels, pendingSave: pendingSave))
    for requestId in ["", "stale", "fresh"] {
      MemoryEditorLogic.applyFailure(
        SineItem(["op": "saveMemory", "owner": draft.owner, "requestId": requestId]),
        owner: draft.owner, pendingSave: &pendingSave, pendingDeletes: &pendingDeletes)
      precondition((pendingSave == nil) == (requestId == "fresh"))
    }
    precondition(draft.text == "保留这段文字")

    print(
      "PASS memory editor route clearing, receipt matching, edit buffer protection and active delete detach"
    )
  }

  static func checkLifecycleAndFlush(_ state: DeskObject) {
    // 1. Draft flush verification: enqueue success, stale state, bogus/late/text receipts, issue, edit, disconnect
    let flushHost = Workbench()
    let session = flushHost.session
    var sent = [DeskObject]()
    var allowPost = true
    session.post = { data in
      if allowPost { sent.append(data) }
      return allowPost
    }
    session.online = true
    session.setState(SineItem(state))
    precondition(!session.hasUnconfirmedDraft)

    // Edit draft -> enqueue returns true, but draft is NOT yet durably confirmed
    session.refreshDraft("等待退出确认的草稿")
    precondition(session.hasUnconfirmedDraft)
    precondition(session.canFlushDraft)

    // Stale read state publish for the same room must NOT confirm the draft
    var staleState = state
    staleState["draft"] = "旧草稿"
    staleState["draftRevision"] = UUID().uuidString.lowercased()
    session.setState(SineItem(staleState))
    precondition(session.hasUnconfirmedDraft)
    precondition(session.draft == "等待退出确认的草稿")

    var outcome: SineSession.DraftFlushOutcome?
    let firstSentCount = sent.count
    session.flushDraftForTerminate(timeout: 5.0) { outcome = $0 }
    precondition(sent.count == firstSentCount + 1)
    let flushAction = sent.last!
    let token = flushAction["flushToken"] as? String ?? ""
    let revision = flushAction["draftRevision"] as? String ?? ""
    let roomId = flushAction["id"] as? String ?? ""
    precondition(UUID(uuidString: token) != nil && UUID(uuidString: revision) != nil)
    precondition(roomId == session.state.id)
    precondition(outcome == nil)

    // Bogus receipts must all be ignored
    session.receive(
      "draftFlushed", ["flushToken": "wrong", "id": roomId, "draftRevision": revision])
    session.receive(
      "draftFlushed", ["flushToken": token, "id": "other", "draftRevision": revision])
    session.receive(
      "draftFlushed",
      ["flushToken": token, "id": roomId, "draftRevision": UUID().uuidString.lowercased()])
    session.receive(
      "draftFlushed",
      ["flushToken": token, "id": roomId, "draftRevision": revision, "text": "forbidden"])
    precondition(outcome == nil && session.hasUnconfirmedDraft)

    // Exact valid receipt completes flush
    session.receive("draftFlushed", ["flushToken": token, "id": roomId, "draftRevision": revision])
    precondition(outcome == .flushed && !session.hasUnconfirmedDraft)

    // Draft clear also requires flush confirmation
    session.refreshDraft("")
    precondition(session.hasUnconfirmedDraft)
    outcome = nil
    session.flushDraftForTerminate(timeout: 5.0) { outcome = $0 }
    let clearAction = sent.last!
    let clearToken = clearAction["flushToken"] as! String
    let clearRevision = clearAction["draftRevision"] as! String
    precondition(clearAction["text"] as? String == "")
    session.receive(
      "draftFlushed", ["flushToken": clearToken, "id": roomId, "draftRevision": clearRevision])
    precondition(outcome == .flushed && !session.hasUnconfirmedDraft)

    // Server issue for op=draft fails pending flush and preserves draft text
    session.refreshDraft("写盘报错保留文字")
    outcome = nil
    session.flushDraftForTerminate(timeout: 5.0) { outcome = $0 }
    let errRev = sent.last!["draftRevision"] as! String
    session.receive(
      "issue", ["op": "draft", "id": roomId, "draftRevision": errRev, "text": "保存失败"])
    if case .failed = outcome {} else { preconditionFailure("Expected failure on draft issue") }
    precondition(session.draft == "写盘报错保留文字" && session.hasUnconfirmedDraft)

    // Editing during flush cancels the pending flush and rejects late receipt
    outcome = nil
    session.flushDraftForTerminate(timeout: 5.0) { outcome = $0 }
    let editFlushToken = sent.last!["flushToken"] as! String
    let editFlushRev = sent.last!["draftRevision"] as! String
    session.refreshDraft("又改了")
    if case .failed = outcome {
    } else {
      preconditionFailure("Expected failure after concurrent edit")
    }
    session.receive(
      "draftFlushed", ["flushToken": editFlushToken, "id": roomId, "draftRevision": editFlushRev])
    precondition(session.draft == "又改了" && session.hasUnconfirmedDraft)

    // Failed enqueue fails immediately without hanging
    allowPost = false
    outcome = nil
    session.flushDraftForTerminate(timeout: 5.0) { outcome = $0 }
    if case .failed = outcome {
    } else {
      preconditionFailure("Expected failure when post returns false")
    }
    precondition(session.draft == "又改了" && session.hasUnconfirmedDraft)
    allowPost = true

    // Disconnect (epoch change) fails pending flush, preserves draft, and never writes old draft to another room
    outcome = nil
    session.flushDraftForTerminate(timeout: 5.0) { outcome = $0 }
    let oldEpochToken = sent.last!["flushToken"] as! String
    let oldEpochRev = sent.last!["draftRevision"] as! String
    flushHost.paired = true
    flushHost.online = true
    flushHost.waitingForView = false
    flushHost.overlay.isHidden = true
    session.openSkill(.goal)
    session.stageGoal("暂存", actor: "", checks: "核对", budget: "")
    session.nonce = UUID().uuidString.lowercased()
    session.locks = ["lock-1"]
    session.ticketByJob["job-1"] = "ticket-1"
    session.panel = SinePanel(id: "confirm")
    let beforeFail = sent.count
    flushHost.failed("本机服务连接已结束。请重新连接，已有任务不会自动重发。")
    if case .failed = outcome {} else { preconditionFailure("Expected failure on host.failed") }
    precondition(!flushHost.paired && !flushHost.online && !flushHost.waitingForView)
    precondition(!flushHost.overlay.isHidden && !flushHost.retry.isHidden)
    precondition(
      flushHost.loading.stringValue == "本机服务连接已结束。请重新连接，已有任务不会自动重发。")
    precondition(session.nonce.isEmpty && session.staged == nil && session.panel == nil)
    precondition(session.locks.isEmpty && session.ticketByJob.isEmpty)
    precondition(session.draft == "又改了" && session.hasUnconfirmedDraft)
    precondition(sent.count == beforeFail)

    // Late open, restored, and connected must not revive the failed session
    flushHost.openLocal()
    flushHost.connected()
    precondition(!flushHost.paired && !flushHost.online && !flushHost.overlay.isHidden)
    session.receive(
      "draftFlushed", ["flushToken": oldEpochToken, "id": roomId, "draftRevision": oldEpochRev])
    precondition(session.hasUnconfirmedDraft)

    // Switching to another room after reconnect must NOT overwrite the other room with the old draft
    var otherRoom = state
    otherRoom["id"] = "room-other"
    otherRoom["draft"] = "另一个房间的原草稿"
    otherRoom["draftRevision"] = UUID().uuidString.lowercased()
    session.setState(SineItem(otherRoom))
    precondition(session.draft == "另一个房间的原草稿")
    precondition(
      !sent[beforeFail...].contains {
        $0["op"] as? String == "draft" && $0["id"] as? String == "room-other"
      })

    // Archived room has no unconfirmed flush path and does not send draft
    var archivedRoom = otherRoom
    archivedRoom["archived"] = true
    session.online = true
    session.setState(SineItem(archivedRoom))
    precondition(!session.canFlushDraft)

    // Unsafe failure strings are replaced by the fixed local failure message
    flushHost.failed("error /private/secret/path\nline2")
    precondition(flushHost.loading.stringValue == Workbench.defaultFailureMessage)

    // Release integrations keeping denials is safe and callable
    flushHost.releaseIntegrations(keepingDenials: true)

    print(
      "PASS paired failure overlay, late open/restore guard, draft preservation, epoch revocation and draftFlushed checks"
    )
  }

  static func checkOfflineDraftAndTerminateGuard(_ state: DeskObject) {
    let roomAId = state["id"] as! String
    let roomBId = "room-b-offline"
    let revA = UUID().uuidString.lowercased()
    let revB = UUID().uuidString.lowercased()
    let revNewer = UUID().uuidString.lowercased()
    let projA: DeskObject = ["id": "proj-a", "name": "项目 A"]
    let projB: DeskObject = ["id": "proj-b", "name": "项目 B"]
    var roomA = state
    roomA["draft"] = "old"
    roomA["draftRevision"] = revA
    roomA["project"] = "proj-a"
    roomA["projects"] = [projA, projB]
    roomA["rooms"] = [
      ["id": roomAId, "title": "原房间 A", "state": "idle", "assistant": state["assistant"] ?? ""]
        as DeskObject,
      ["id": roomBId, "title": "房间 B", "state": "idle", "assistant": state["assistant"] ?? ""]
        as DeskObject,
    ]
    var roomB = roomA
    roomB["id"] = roomBId
    roomB["title"] = "房间 B"
    roomB["draft"] = "room-b-draft"
    roomB["draftRevision"] = revB
    roomB["project"] = "proj-b"
    roomB["route"] = ["member": "antigravity", "model": "gemini-test"] as DeskObject

    let host = Workbench()
    let session = host.session
    var sent = [DeskObject]()
    var allowPost = true
    session.post = { data in
      if allowPost { sent.append(data) }
      return allowPost
    }
    session.online = true
    session.setState(SineItem(roomA))
    precondition(!session.hasUnconfirmedDraft && session.offlineDrafts.isEmpty)

    // 1. Normal switch from clean room does not copy rooms into offlineDrafts.
    session.select(roomBId)
    session.setState(SineItem(roomB))
    precondition(session.offlineDrafts.isEmpty)
    session.select(roomAId)
    session.setState(SineItem(roomA))
    precondition(session.offlineDrafts.isEmpty)

    // 2. Edit unsaved in A (plus route change only), fail save, disconnect -> B -> A restores unsaved + route without overwriting B or A's project.
    allowPost = false
    session.refreshDraft("unsaved")
    let revU = session.draftRevision
    session.chooseModel("codex:demo")
    let revAfterRoute = session.draftRevision
    let beforeDisconnect = sent.count
    host.failed("本机服务连接已结束。请重新连接，已有任务不会自动重发。")
    precondition(session.hasUnconfirmedOfflineDrafts && session.hasUnconfirmedDraft)
    precondition(!session.canFlushDraft)
    allowPost = true
    // Reconnect lands in B first: B keeps its own text/project/route and receives no draft/dispatch ops.
    session.online = true
    session.setState(SineItem(roomB))
    precondition(
      session.draft == "room-b-draft" && session.project == "proj-b"
        && session.modelID == "antigravity:gemini-test")
    precondition(
      session.hasUnconfirmedOfflineDrafts && session.hasUnconfirmedDraft && !session.canFlushDraft)
    let saveFailMessage = "草稿保存失败，当前文字已保留，请检查本机服务连接后重试。"
    precondition(session.message == saveFailMessage)
    precondition(session.offlineDraftRoomIDs == [roomAId])
    precondition(session.hasOfflineDraft(for: roomAId) && !session.hasOfflineDraft(for: roomBId))
    precondition(session.offlineDraftStatusText == "有 1 份离线草稿")
    session.message = ""
    session.setState(SineItem(roomB))
    precondition(session.message.isEmpty && session.offlineDraftStatusText == "有 1 份离线草稿")
    precondition(
      !sent[beforeDisconnect...].contains {
        ["draft", "begin", "dispatch", "confirm"].contains($0["op"] as? String ?? "")
      })
    // Returning to A while server still has baseline restores unsaved draft and changed route only, unconfirmed, without sending.
    session.setState(SineItem(roomA))
    precondition(
      session.draft == "unsaved" && session.draftRevision == revAfterRoute && revAfterRoute != revU)
    precondition(session.modelID == "codex:demo" && session.project == "proj-a")
    precondition(session.hasUnconfirmedDraft && !session.hasUnconfirmedOfflineDrafts)
    precondition(session.offlineDraftRoomIDs.isEmpty && session.offlineDraftStatusText.isEmpty)
    precondition(session.message.isEmpty && session.notice == "已恢复离线草稿，尚未保存。")
    precondition(session.canFlushDraft)
    precondition(
      !sent[beforeDisconnect...].contains {
        ["draft", "begin", "dispatch", "confirm"].contains($0["op"] as? String ?? "")
      })

    // 3. Disconnect -> B -> A where server already persisted matching revision/text drops offline draft cleanly.
    session.setState(SineItem(roomA))
    session.refreshDraft("already-persisted")
    let revSaved = session.draftRevision
    session.disconnect()
    session.setState(SineItem(roomB))
    var roomASaved = roomA
    roomASaved["draft"] = "already-persisted"
    roomASaved["draftRevision"] = revSaved
    // A complete receipt includes the model chosen in step 2. A text-only ACK is
    // exercised separately for a third-party route in checkSwitchAndReconnect.
    roomASaved["route"] = sent.last!["route"]
    precondition(SineItem(roomASaved).child("route").routeID == "codex:demo")
    session.online = true
    session.setState(SineItem(roomASaved))
    precondition(
      session.draft == "already-persisted" && !session.hasUnconfirmedDraft
        && !session.hasUnconfirmedOfflineDrafts)

    // 4. Draft clear across disconnect -> B -> A (still old restores clear; already cleared accepts cleanly).
    session.setState(SineItem(roomB))
    session.setState(SineItem(roomA))
    precondition(session.draft == "old" && session.draftRevision == revA)
    allowPost = false
    session.refreshDraft("")
    session.disconnect()
    allowPost = true
    session.setState(SineItem(roomB))
    precondition(session.draft == "room-b-draft" && session.hasUnconfirmedOfflineDrafts)
    session.online = true
    session.setState(SineItem(roomA))
    precondition(
      session.draft.isEmpty && session.hasUnconfirmedDraft && !session.hasUnconfirmedOfflineDrafts)
    session.disconnect()
    session.setState(SineItem(roomB))
    var roomACleared = roomA
    roomACleared["draft"] = ""
    roomACleared["draftRevision"] = ""
    session.online = true
    session.setState(SineItem(roomACleared))
    precondition(
      session.draft.isEmpty && !session.hasUnconfirmedDraft && !session.hasUnconfirmedOfflineDrafts)

    // 5. Post-send clear disconnect -> B -> A restores clear and never restores sent text or redispatches.
    session.setState(SineItem(roomB))
    session.setState(SineItem(roomA))
    precondition(session.draft == "old" && session.draftRevision == revA)
    session.refreshDraft("发送后应清空")
    let sentRev = session.draftRevision
    session.sendMessage()
    let sentNonce = session.nonce
    precondition(!sentNonce.isEmpty)
    allowPost = false
    session.receive("sent", ["id": roomAId, "nonce": sentNonce, "text": "发送后应清空"])
    precondition(session.draft.isEmpty && session.hasUnconfirmedDraft)
    session.disconnect()
    allowPost = true
    let beforeSendReconnect = sent.count
    session.setState(SineItem(roomB))
    var roomAWithSentDraft = roomA
    roomAWithSentDraft["draft"] = "发送后应清空"
    roomAWithSentDraft["draftRevision"] = sentRev
    session.online = true
    session.setState(SineItem(roomAWithSentDraft))
    precondition(
      session.draft.isEmpty && session.hasUnconfirmedDraft && !session.hasUnconfirmedOfflineDrafts)
    precondition(
      !sent[beforeSendReconnect...].contains {
        ["draft", "begin", "dispatch", "confirm"].contains($0["op"] as? String ?? "")
      })

    // 6. Newer server draft on reconnect triggers explicit conflict without silently overwriting server or dropping offline draft.
    session.setState(SineItem(roomB))
    session.setState(SineItem(roomA))
    precondition(session.draft == "old" && session.draftRevision == revA)
    allowPost = false
    session.refreshDraft("local-unsaved")
    session.disconnect()
    allowPost = true
    session.setState(SineItem(roomB))
    var roomANewer = roomA
    roomANewer["draft"] = "server-newer"
    roomANewer["draftRevision"] = revNewer
    session.online = true
    session.setState(SineItem(roomANewer))
    precondition(session.draft == "server-newer")
    precondition(
      session.offlineConflicts.contains(roomAId) && session.hasUnconfirmedOfflineDrafts
        && session.hasUnconfirmedDraft && !session.canFlushDraft)
    precondition(session.message == saveFailMessage)
    precondition(session.offlineDraftRoomIDs == [roomAId])
    precondition(session.hasOfflineDraft(for: roomAId))
    precondition(session.offlineDraftStatusText == "有两个版本的草稿")
    session.message = ""
    session.notice = ""
    session.setState(SineItem(roomB))
    session.setState(SineItem(roomANewer))
    precondition(session.message.isEmpty && session.offlineConflicts.contains(roomAId))
    precondition(session.offlineDraftRoomIDs == [roomAId])
    precondition(session.offlineDraftStatusText == "有两个版本的草稿")
    let beforeRestore = sent.count
    precondition(session.restoreOfflineDraft(for: roomAId))
    precondition(
      session.draft == "local-unsaved" && session.offlineConflicts.isEmpty
        && !session.hasUnconfirmedOfflineDrafts && session.hasUnconfirmedDraft)
    precondition(session.offlineDraftStatusText.isEmpty && session.message.isEmpty)
    precondition(session.notice == "已恢复离线草稿，尚未保存。")
    precondition(
      !sent[beforeRestore...].contains {
        ["draft", "begin", "dispatch", "confirm"].contains($0["op"] as? String ?? "")
      })

    // 7. Archived room on reconnect preserves offline draft as conflict and refuses restore.
    session.disconnect()
    var roomAArchived = roomA
    roomAArchived["archived"] = true
    session.online = true
    session.setState(SineItem(roomAArchived))
    precondition(
      session.offlineConflicts.contains(roomAId) && session.hasUnconfirmedOfflineDrafts
        && !session.canFlushDraft && !session.restoreOfflineDraft(for: roomAId))
    precondition(session.message.isEmpty && session.offlineDraftStatusText == "当前对话已归档，有离线草稿")
    session.discardOfflineDraft(for: roomAId)
    precondition(!session.hasUnconfirmedOfflineDrafts && session.offlineDraftStatusText.isEmpty)

    // 8. Nonce non-empty does not bypass unconfirmed draft guard, and pendingTerminate rejects stale or dirty callbacks.
    let termHost = Workbench()
    let termSession = termHost.session
    termSession.post = { _ in true }
    termSession.online = true
    termSession.setState(SineItem(roomA))
    termSession.refreshDraft("有nonce未确认")
    termSession.nonce = UUID().uuidString.lowercased()
    precondition(
      !termSession.draftDirty && !termSession.draftSaveFailed && termSession.hasUnconfirmedDraft
        && !termSession.canFlushDraft)
    termSession.nonce = ""

    var replies = [Bool]()
    var alerts = 0
    termHost.pendingTerminate = true
    termHost.terminateGeneration = 1
    termHost.terminateGeneration = 2
    precondition(
      !termHost.resolveTerminateFlush(
        generation: 1, outcome: .flushed,
        alert: { _, _ in
          alerts += 1
          return .alertFirstButtonReturn
        },
        reply: { replies.append($0) }))
    precondition(replies.isEmpty && alerts == 0)
    precondition(
      termHost.resolveTerminateFlush(
        generation: 2, outcome: .flushed,
        alert: { _, _ in
          alerts += 1
          return .alertFirstButtonReturn
        },
        reply: { replies.append($0) }))
    precondition(alerts == 1 && replies == [false])
    termSession.setState(SineItem(roomB))
    precondition(!termSession.hasUnconfirmedDraft)
    termHost.pendingTerminate = true
    termHost.terminateGeneration = 10
    precondition(
      termHost.resolveTerminateFlush(
        generation: 10, outcome: .flushed,
        alert: { _, _ in
          alerts += 1
          return .alertFirstButtonReturn
        },
        reply: { replies.append($0) }))
    precondition(alerts == 1 && replies == [false, true])

    // 9. Workbench.displayFailure exact-match allowlist blocks forged/unknown messages while keeping known static ones.
    let allowed = [
      Workbench.defaultFailureMessage,
      "工作台尚未就绪。请重新连接，已有会话会保留。",
      "本机端口正被使用。请核对已打开的工作台。",
      "本机版本不符。请打开「工作台 → 应用体检与升级」查看详情。",
      "本机服务连接超时，请重试。",
      "未找到开发工具或应用资源。请检查 Codex、Antigravity 和应用安装。",
      "原有记录校验不符，迁移已回滚。",
    ]
    for msg in allowed {
      precondition(Workbench.displayFailure(msg) == msg)
    }
    let blocked = [
      "本机端口正常。虚构私人字串",
      "本机版本不符 12345",
      "543210",
      "secret",
      "error /private/secret/path\nline2",
      "   ",
    ]
    for msg in blocked {
      precondition(Workbench.displayFailure(msg) == Workbench.defaultFailureMessage)
    }

    print(
      "PASS offline draft disconnect->B->A restore/isolation/clear/conflict, terminate nonce/race guard and exact displayFailure allowlist"
    )
  }

  static func checkOfflineDraftEntryBaselineAndArchiveGate(_ state: DeskObject) {
    guard let roomAId = state["id"] as? String else {
      preconditionFailure("Missing room id in test state")
    }
    let roomBId = "room-b-gate"
    let rev1 = UUID().uuidString.lowercased()
    let revNewer = UUID().uuidString.lowercased()
    let revB = UUID().uuidString.lowercased()
    let assistantId = state["assistant"] as? String ?? ""
    var roomA = state
    roomA["title"] = "原房间 A"
    roomA["draft"] = "old"
    roomA["draftRevision"] = rev1
    roomA["project"] = "proj-a"
    roomA["projects"] = [
      ["id": "proj-a", "name": "项目 A"] as DeskObject,
      ["id": "proj-b", "name": "项目 B"] as DeskObject,
    ]
    roomA["rooms"] = [
      [
        "id": roomAId, "title": "原房间 A", "state": "idle", "draft": false,
        "assistant": assistantId,
      ] as DeskObject,
      [
        "id": roomBId, "title": "房间 B", "state": "idle", "draft": false,
        "assistant": assistantId,
      ] as DeskObject,
    ]
    var roomB = roomA
    roomB["id"] = roomBId
    roomB["title"] = "房间 B"
    roomB["draft"] = ""
    roomB["draftRevision"] = ""
    roomB["project"] = "proj-b"
    roomB["route"] = ["member": "antigravity", "model": "gemini-test"] as DeskObject

    var roomNew = roomA
    roomNew["id"] = ""
    roomNew["title"] = ""
    roomNew["draft"] = ""
    roomNew["draftRevision"] = ""

    let host = Workbench()
    let session = host.session
    var sent = [DeskObject]()
    var allowPost = true
    session.post = { data in
      if allowPost { sent.append(data) }
      return allowPost
    }
    var changes = 0
    let cancellable = session.objectWillChange.sink { _ in changes += 1 }
    defer { cancellable.cancel() }

    // 1. Resolve entry, observability, wording, non-leakage, and stale-alert safety guards.
    session.online = true
    session.setState(SineItem(roomA))
    let secret = "秘密离线正文-不可出现在提示里"
    allowPost = false
    session.refreshDraft(secret)
    session.disconnect()
    allowPost = true
    let beforeConflict = changes
    var roomANewer = roomA
    roomANewer["draft"] = "server-newer"
    roomANewer["draftRevision"] = revNewer
    session.online = true
    session.setState(SineItem(roomANewer))
    precondition(changes > beforeConflict)
    let saveFailMessage = "草稿保存失败，当前文字已保留，请检查本机服务连接后重试。"
    precondition(session.message == saveFailMessage)
    precondition(session.offlineConflicts.contains(roomAId))
    precondition(session.hasOfflineDraft(for: roomAId))
    precondition(session.offlineDraftStatusText == "有两个版本的草稿")
    precondition(session.offlineDraftTitle(for: roomAId) == "原房间 A")
    precondition(session.offlineDraftTitle(for: "") == "新对话")
    precondition(session.offlineDraftTitle(for: "missing-room") == "原对话")

    // Real non-draft error is preserved across conflict, bar entry remains reachable.
    let keptConflict = host.resolveOfflineDraftConflict(for: roomAId) { title, detail, canRestore in
      precondition(
        !title.isEmpty && canRestore
          && !detail.contains("；") && !detail.contains(";")
          && detail.contains("恢复会替换当前输入框")
          && detail.contains("放弃会清除此份离线草稿")
          && detail.contains("都不会发送")
          && !detail.contains(secret) && !detail.contains(roomAId))
      return .alertFirstButtonReturn
    }
    precondition(!keptConflict && session.message == saveFailMessage)
    precondition(
      session.offlineConflicts.contains(roomAId) && session.hasOfflineDraft(for: roomAId))

    // Closing notice must NOT hide offline draft entry.
    session.message = ""
    session.notice = ""
    precondition(session.hasOfflineDraft(for: roomAId))
    precondition(session.offlineDraftRoomIDs == [roomAId])
    precondition(session.offlineDraftStatusText == "有两个版本的草稿")

    // Default choice "暂不处理" preserves both current text and offline draft, without leaking body.
    var sawWording = false
    let deferred = host.resolveOfflineDraftConflict(for: roomAId) { title, detail, canRestore in
      sawWording =
        !title.isEmpty && canRestore
        && !detail.contains("；") && !detail.contains(";")
        && detail.contains("恢复会替换当前输入框")
        && detail.contains("放弃会清除此份离线草稿")
        && detail.contains("都不会发送")
        && !detail.contains(secret) && !title.contains(secret)
        && !detail.contains(roomAId) && !title.contains(roomAId)
      return .alertFirstButtonReturn
    }
    precondition(!deferred && sawWording)
    precondition(session.draft == "server-newer" && session.hasOfflineDraft(for: roomAId))
    precondition(!session.message.contains(secret) && !session.notice.contains(secret))

    // During a conflict neither typing nor pasting a citation may replace either copy.
    session.refreshDraft("冲突中输入")
    precondition(!session.appendCitation("临时引用", room: roomAId))
    precondition(session.draft == "server-newer" && session.offlineDrafts[roomAId]?.text == secret)
    session.disconnect()
    session.online = true
    session.setState(SineItem(roomANewer))
    precondition(session.draft == "server-newer" && session.offlineDrafts[roomAId]?.text == secret)

    // A programmatic replacement must still invalidate the sheet snapshot.
    let editRejected = host.resolveOfflineDraftConflict(for: roomAId) { _, _, canRestore in
      precondition(canRestore)
      session.draft = "alert期间继续输入"
      return .alertSecondButtonReturn
    }
    precondition(!editRejected)
    precondition(session.draft == "alert期间继续输入" && session.hasOfflineDraft(for: roomAId))

    // Stale alert after nonce becomes non-empty or confirm panel opens must NOT overwrite/clear.
    let nonceRejected = host.resolveOfflineDraftConflict(for: roomAId) { _, _, _ in
      session.nonce = UUID().uuidString.lowercased()
      return .alertSecondButtonReturn
    }
    precondition(!nonceRejected && session.hasOfflineDraft(for: roomAId))
    session.nonce = ""

    let confirmRejected = host.resolveOfflineDraftConflict(for: roomAId) { _, _, _ in
      session.panel = SinePanel(id: "confirm")
      return .alertSecondButtonReturn
    }
    precondition(!confirmRejected && session.hasOfflineDraft(for: roomAId))
    session.panel = nil

    // Stale alert after room becomes archived/readonly must NOT restore or discard.
    var roomAArchived = roomANewer
    roomAArchived["archived"] = true
    let archiveRejected = host.resolveOfflineDraftConflict(for: roomAId) { _, _, _ in
      session.setState(SineItem(roomAArchived))
      return .alertThirdButtonReturn
    }
    precondition(!archiveRejected && session.hasOfflineDraft(for: roomAId))
    // Restore editable room A state before next checks.
    session.setState(SineItem(roomANewer))
    // Also test stale alert when switching to another room during alert.
    let switchRejected = host.resolveOfflineDraftConflict(for: roomAId) { _, _, _ in
      session.setState(SineItem(roomB))
      return .alertThirdButtonReturn
    }
    precondition(
      !switchRejected && session.state.id == roomBId && session.hasOfflineDraft(for: roomAId))
    precondition(session.draft.isEmpty)

    // While in room B, restore for A must be disabled; forged second-button return is ignored.
    precondition(!session.canArchiveRoom(roomAId))
    let forgedRestore = host.resolveOfflineDraftConflict(for: roomAId) { _, _, canRestore in
      precondition(!canRestore)
      return .alertSecondButtonReturn
    }
    precondition(!forgedRestore && session.hasOfflineDraft(for: roomAId) && session.draft.isEmpty)

    // Stale alert after disconnect must NOT clear offline draft.
    let disconnectRejected = host.resolveOfflineDraftConflict(for: roomAId) { _, _, _ in
      session.disconnect()
      return .alertThirdButtonReturn
    }
    precondition(!disconnectRejected && session.hasOfflineDraft(for: roomAId))
    session.online = true
    session.setState(SineItem(roomANewer))

    // Valid restore replaces composer with offline draft, without sending.
    let beforeRestore = sent.count
    let restored = host.resolveOfflineDraftConflict(for: roomAId) { _, _, canRestore in
      precondition(canRestore)
      return .alertSecondButtonReturn
    }
    precondition(restored && session.draft == secret && !session.hasOfflineDraft(for: roomAId))
    precondition(session.hasUnconfirmedDraft)
    precondition(
      !sent[beforeRestore...].contains {
        ["draft", "begin", "dispatch", "confirm"].contains($0["op"] as? String ?? "")
      })

    // Empty-string new-chat offline draft can be resolved and discarded cleanly.
    session.setState(SineItem(roomNew))
    allowPost = false
    session.refreshDraft("新对话离线草稿")
    session.disconnect()
    allowPost = true
    session.online = true
    session.setState(SineItem(roomB))
    precondition(session.hasOfflineDraft(for: ""))
    precondition(session.offlineDraftRoomIDs == [""])
    let discardedNew = host.resolveOfflineDraftConflict(for: "") { _, detail, canRestore in
      precondition(!canRestore && detail.contains("新对话"))
      return .alertThirdButtonReturn
    }
    precondition(discardedNew && !session.hasOfflineDraft(for: ""))

    // 2. Same-room baseline update on matching normal state (without acting as flush receipt).
    session.setState(SineItem(roomA))
    precondition(session.draft == "old" && session.draftRevision == rev1)
    session.refreshDraft("saved now")
    let rev2 = session.draftRevision
    var roomASaved2 = roomA
    roomASaved2["draft"] = "saved now"
    roomASaved2["draftRevision"] = rev2
    // Normal matching state updates disconnect baseline, NOT lastConfirmedDraftRevision.
    session.setState(SineItem(roomASaved2))
    precondition(session.hasUnconfirmedDraft)

    var flushOutcome: SineSession.DraftFlushOutcome?
    session.flushDraftForTerminate(timeout: 5.0) { flushOutcome = $0 }
    let flushToken = sent.last?["flushToken"] as? String ?? ""
    precondition(!flushToken.isEmpty)
    // Normal state publish must NOT satisfy pending flushToken.
    session.setState(SineItem(roomASaved2))
    precondition(flushOutcome == nil && session.hasUnconfirmedDraft)
    session.receive(
      "draftFlushed", ["flushToken": flushToken, "id": roomAId, "draftRevision": rev2])
    precondition(flushOutcome == .flushed && !session.hasUnconfirmedDraft)

    // Repro: rev1 -> refreshDraft("saved now") rev2 -> normal state rev2 -> refreshDraft("saved now plus current changes") rev3 -> disconnect -> reconnect rev2.
    session.setState(SineItem(roomB))
    session.setState(SineItem(roomA))
    precondition(session.draft == "old" && session.draftRevision == rev1)
    session.refreshDraft("saved now")
    let r2 = session.draftRevision
    var stateR2 = roomA
    stateR2["draft"] = "saved now"
    stateR2["draftRevision"] = r2
    session.setState(SineItem(stateR2))
    session.refreshDraft("saved now plus current changes")
    let r3 = session.draftRevision
    let beforeRepro = sent.count
    session.disconnect()
    session.online = true
    session.setState(SineItem(stateR2))
    precondition(session.draft == "saved now plus current changes" && session.draftRevision == r3)
    precondition(session.offlineConflicts.isEmpty && session.offlineDrafts.isEmpty)
    precondition(session.hasUnconfirmedDraft)
    precondition(
      !sent[beforeRepro...].contains {
        ["draft", "begin", "dispatch", "confirm"].contains($0["op"] as? String ?? "")
      })

    // Clearing a new draft after matching normal state rev2 must restore empty draft without conflict.
    session.setState(SineItem(roomB))
    session.setState(SineItem(roomA))
    precondition(session.draft == "old" && session.draftRevision == rev1)
    session.refreshDraft("saved now")
    let clearBaseRev = session.draftRevision
    var clearBaseState = roomA
    clearBaseState["draft"] = "saved now"
    clearBaseState["draftRevision"] = clearBaseRev
    session.setState(SineItem(clearBaseState))
    session.refreshDraft("")
    let clearRev = session.draftRevision
    session.disconnect()
    session.online = true
    session.setState(SineItem(clearBaseState))
    precondition(session.draft.isEmpty && session.draftRevision == clearRev)
    precondition(session.offlineConflicts.isEmpty && session.offlineDrafts.isEmpty)
    precondition(session.hasUnconfirmedDraft)

    // Stale/out-of-order state while local is at newer rev3 must NOT advance baseline to rev2.
    session.setState(SineItem(roomB))
    session.setState(SineItem(roomA))
    precondition(session.draft == "old" && session.draftRevision == rev1)
    session.refreshDraft("saved now")
    let staleRev = session.draftRevision
    var staleState = roomA
    staleState["draft"] = "saved now"
    staleState["draftRevision"] = staleRev
    session.refreshDraft("local newer rev3")
    session.setState(SineItem(staleState))
    session.disconnect()
    session.online = true
    session.setState(SineItem(staleState))
    precondition(session.offlineConflicts.contains(roomAId))
    precondition(session.draft == "saved now")
    session.discardOfflineDraft(for: roomAId)

    // Mismatched text with same rev must NOT advance baseline.
    session.setState(SineItem(roomB))
    session.setState(SineItem(roomA))
    precondition(session.draft == "old" && session.draftRevision == rev1)
    session.refreshDraft("local text")
    let sameRev = session.draftRevision
    var wrongText = roomA
    wrongText["draft"] = "different text"
    wrongText["draftRevision"] = sameRev
    session.setState(SineItem(wrongText))
    session.refreshDraft("local text 2")
    session.disconnect()
    var sameTextServer = roomA
    sameTextServer["draft"] = "local text"
    sameTextServer["draftRevision"] = sameRev
    session.online = true
    session.setState(SineItem(sameTextServer))
    precondition(session.offlineConflicts.contains(roomAId))
    session.discardOfflineDraft(for: roomAId)

    // Empty server rev must NOT advance baseline for a local non-empty clear rev.
    session.setState(SineItem(roomB))
    session.setState(SineItem(roomA))
    precondition(session.draft == "old" && session.draftRevision == rev1)
    session.refreshDraft("")
    var emptyServer = roomA
    emptyServer["draft"] = ""
    emptyServer["draftRevision"] = ""
    session.setState(SineItem(emptyServer))
    session.refreshDraft("typed after clear")
    session.disconnect()
    session.online = true
    session.setState(SineItem(emptyServer))
    precondition(session.offlineConflicts.contains(roomAId))
    session.discardOfflineDraft(for: roomAId)

    // 3. SineLocal.canArchiveRoom protects unselected rooms with offlineDrafts (including cleared-but-pending).
    var cleanA = roomA
    cleanA["draft"] = ""
    cleanA["draftRevision"] = ""
    var cleanB = roomB
    cleanB["draft"] = ""
    cleanB["draftRevision"] = revB
    session.setState(SineItem(cleanB))
    precondition(session.canArchiveRoom(roomAId) && session.canArchiveRoom(roomBId))
    session.setState(SineItem(cleanA))
    allowPost = false
    session.refreshDraft("未选中房间离线稿")
    session.disconnect()
    allowPost = true
    session.online = true
    session.setState(SineItem(cleanB))
    precondition(session.state.id == roomBId)
    precondition(!session.canArchiveRoom(roomAId) && session.canArchiveRoom(roomBId))
    let beforeArchiveDiscard = changes
    let discardedA = host.resolveOfflineDraftConflict(for: roomAId) { _, _, canRestore in
      precondition(!canRestore)
      return .alertThirdButtonReturn
    }
    precondition(discardedA && changes > beforeArchiveDiscard)
    precondition(session.canArchiveRoom(roomAId))

    // Cleared-but-pending offline draft in unselected room A also blocks archiving.
    session.setState(SineItem(roomA))
    precondition(session.draft == "old" && session.draftRevision == rev1)
    allowPost = false
    session.refreshDraft("")
    session.disconnect()
    allowPost = true
    session.online = true
    session.setState(SineItem(cleanB))
    precondition(session.offlineDrafts[roomAId]?.text == "")
    precondition(!session.canArchiveRoom(roomAId))
    precondition(session.discardOfflineDraft(for: roomAId))
    precondition(session.canArchiveRoom(roomAId))

    // 4. Multiple offline drafts sorting, concise bar status, readonly state, and single-line title truncation.
    let longTitleRoomId = "room-long-title"
    let longRawTitle = "超长对话标题第一行\n第二行用于检验单行省略与不泄露路径或ID的情况继续加长"
    var multiRoom = roomA
    multiRoom["rooms"] = [
      [
        "id": roomAId, "title": "原房间 A", "state": "idle", "draft": false,
        "assistant": assistantId,
      ] as DeskObject,
      [
        "id": roomBId, "title": "房间 B", "state": "idle", "draft": false,
        "assistant": assistantId,
      ] as DeskObject,
      [
        "id": longTitleRoomId, "title": longRawTitle, "state": "idle", "draft": false,
        "assistant": assistantId,
      ] as DeskObject,
    ]
    var longRoom = multiRoom
    longRoom["id"] = longTitleRoomId
    longRoom["title"] = longRawTitle
    longRoom["draft"] = ""
    longRoom["draftRevision"] = ""
    session.setState(SineItem(longRoom))
    allowPost = false
    session.refreshDraft("长标题房间未保存正文")
    session.disconnect()
    allowPost = true
    session.online = true
    var newMulti = multiRoom
    newMulti["id"] = ""
    newMulti["title"] = ""
    newMulti["draft"] = ""
    newMulti["draftRevision"] = ""
    session.setState(SineItem(newMulti))
    allowPost = false
    session.refreshDraft("新对话未保存正文")
    session.disconnect()
    allowPost = true
    session.online = true
    var bMulti = multiRoom
    bMulti["id"] = roomBId
    bMulti["title"] = "房间 B"
    bMulti["draft"] = ""
    bMulti["draftRevision"] = ""
    session.setState(SineItem(bMulti))
    precondition(session.offlineDraftRoomIDs == ["", longTitleRoomId])
    precondition(session.offlineDraftStatusText == "有 2 份离线草稿")
    let shortTitle = session.offlineDraftDisplayTitle(for: longTitleRoomId)
    precondition(!shortTitle.contains("\n") && shortTitle.hasSuffix("…") && shortTitle.count == 24)
    var sawUnavailableWording = false
    _ = host.resolveOfflineDraftConflict(for: longTitleRoomId) { _, detail, canRestore in
      sawUnavailableWording =
        !canRestore
        && !detail.contains("；") && !detail.contains(";")
        && !detail.contains("\n")
        && detail.contains(shortTitle)
        && detail.contains("当前无法直接恢复")
        && detail.contains("它不会发送")
        && !detail.contains("长标题房间未保存正文")
        && !detail.contains(longTitleRoomId)
      return .alertFirstButtonReturn
    }
    precondition(sawUnavailableWording)
    // Current room "" always sorts ahead of non-empty IDs.
    var newMultiConflict = newMulti
    newMultiConflict["draft"] = "server-new-chat"
    newMultiConflict["draftRevision"] = UUID().uuidString.lowercased()
    session.setState(SineItem(newMultiConflict))
    precondition(session.offlineDraftRoomIDs == ["", longTitleRoomId])
    precondition(session.offlineDraftStatusText == "有两个版本的草稿")
    // Readonly room with offline draft shows concise readonly bar status without overwriting real error.
    let readonlyError = "未连接本机服务，请重新连接。"
    session.message = readonlyError
    var longReadonly = longRoom
    longReadonly["readonly"] = true
    session.setState(SineItem(longReadonly))
    precondition(session.offlineDraftRoomIDs.first == longTitleRoomId)
    precondition(session.offlineDraftStatusText == "当前对话为只读，有离线草稿")
    precondition(session.message == readonlyError)
    precondition(session.discardOfflineDraft(for: longTitleRoomId))
    precondition(session.discardOfflineDraft(for: ""))
    precondition(session.offlineDraftRoomIDs.isEmpty && session.offlineDraftStatusText.isEmpty)

    print(
      "PASS offline draft UI entry/alert guards, same-room baseline update without flush bypass, and archive gate for unselected/cleared offline drafts"
    )
  }

  static func checkSwitchAndReconnect(_ host: Workbench) {
    let boundary = String(repeating: "🌊", count: 50)
    precondition(RenamePanel.acceptsTitle(boundary))
    for invalid in [boundary + "字", "", "  ", "a\nb", "a\0b", "a\rb"] {
      precondition(!RenamePanel.acceptsTitle(invalid))
    }
    for room in ["a", ""] {
      let revision = UUID().uuidString.lowercased()
      let state: DeskObject = [
        "id": room, "ready": true, "draft": "base", "draftRevision": revision,
        "route": ["member": "codex", "model": "example"],
      ]
      var sent = [SineItem]()
      func start() -> SineSession {
        let model = SineSession(host, skillStore: nil)
        sent.removeAll()
        model.post = {
          sent.append(SineItem($0))
          return true
        }
        model.online = true
        model.setState(SineItem(state))
        return model
      }
      func reconnect(_ model: SineSession, _ current: DeskObject) {
        model.disconnect()
        model.online = true
        model.setState(SineItem(current))
      }
      let codex: DeskObject = ["id": "codex:example", "member": "codex", "model": "example"]
      let api: DeskObject = ["id": "api:p1/m1", "member": "api", "model": "p1/m1"]
      var full = state
      full["models"] = [codex, api]
      full["projects"] = [["id": "scratch"]]
      full["project"] = "scratch"
      var missing = full
      missing["models"] = [codex]
      for available in [false, true] {
        let route = start()
        route.setState(SineItem(full))
        route.refreshDraft("only for the selected model")
        route.chooseModel("api:p1/m1")
        route.chooseEffort("high")
        route.disconnect()
        // An incomplete catalog arriving before the handshake cannot consume the draft.
        route.receive("state", missing)
        precondition(route.offlineDrafts[room]?.modelID == "api:p1/m1")
        var received = available ? full : missing
        received["draft"] = "only for the selected model"
        received["draftRevision"] = route.offlineDrafts[room]!.draftRevision
        route.online = true
        route.receive("state", received)
        precondition(route.modelID == "api:p1/m1" && route.effort == "high")
        precondition(route.hasUnconfirmedCurrentDraft && !route.hasCurrentOfflineConflict)
        precondition(route.draft == "only for the selected model")
        precondition(route.canSend == available)
        if !available {
          route.sendMessage()
          route.select("b")
          let pending = sent.last!
          precondition(pending["op"] == "draft" && pending.child("route").routeID == "api:p1/m1")
          route.receive(
            "draftFlushed",
            [
              "id": room, "draftRevision": pending["draftRevision"],
              "flushToken": pending["flushToken"], "routeSaved": false,
            ])
          precondition(!route.isSwitching && route.hasUnconfirmedCurrentDraft)
          route.chooseModel("codex:example")
          precondition(route.canSend && route.effort.isEmpty)
        }
        precondition(
          !sent.contains { ["begin", "dispatch", "confirm", "select"].contains($0["op"]) })
      }
      let locked = start()
      locked.panel = SinePanel(id: "context")
      locked.context.saving = true
      locked.newRoom()
      locked.show("settings")
      locked.closePanel()
      precondition(locked.panel?.id == "context" && !locked.isSwitching)
      if room.isEmpty {
        precondition(sent.isEmpty)
      } else {
        precondition(
          sent.count == 1 && sent[0]["op"] == "editing" && sent[0].id == room
            && sent[0].flag("active") == true && sent[0].raw["text"] == nil)
      }
      locked.context.request = "stale"
      locked.receive("snapshotLost", [:])
      precondition(!locked.context.saving && locked.context.request.isEmpty)
      locked.receive("contextApplied", ["id": room, "nonce": "stale"])
      precondition(locked.panel?.id == "context")
      if room.isEmpty {
        precondition(sent.map { $0["op"] } == ["snapshot"])
      } else {
        precondition(sent.map { $0["op"] } == ["editing", "snapshot"])
      }
      sent.removeAll()
      locked.panel = nil
      let nonce = UUID().uuidString.lowercased()
      locked.nonce = nonce
      locked.show("settings")
      precondition(locked.panel == nil && locked.nonce == nonce)
      locked.receive("preview", ["origin": room, "nonce": nonce, "id": room])
      locked.show("settings")
      locked.newRoom()
      locked.receive("snapshotLost", [:])
      precondition(locked.panel?.id == "confirm" && !locked.isSwitching && locked.nonce == nonce)
      if room.isEmpty {
        precondition(sent.map { $0["op"] } == ["snapshot"])
      } else {
        precondition(
          sent.map { $0["op"] } == ["editing", "editing", "snapshot"]
            && sent[0].id == room && sent[0].flag("active") == false
            && sent[1].id == room && sent[1].flag("active") == true)
      }
      locked.closePanel()
      precondition(locked.nonce.isEmpty && locked.panel == nil)
      let delayed = start()
      delayed.refreshDraft("unsaved")
      delayed.newRoom()
      let pending = sent.last!
      delayed.panel = SinePanel(id: "context")
      delayed.context.saving = true
      delayed.receive(
        "draftFlushed",
        [
          "id": room, "draftRevision": pending["draftRevision"],
          "flushToken": pending["flushToken"],
        ])
      precondition(!delayed.isSwitching && !sent.contains { $0["op"] == "select" })
      precondition(!delayed.hasUnconfirmedCurrentDraft)
      if !room.isEmpty {
        delayed.receive("issue", ["op": "draft", "id": "", "text": "new room only"])
        precondition(!delayed.hasUnconfirmedCurrentDraft && delayed.message != "new room only")
      }
      let conflict = start()
      reconnect(conflict, state)
      conflict.refreshDraft("newest local")
      var changed = state
      changed["draft"] = "remote"
      changed["draftRevision"] = UUID().uuidString.lowercased()
      for _ in 0..<3 {
        reconnect(conflict, changed)
        conflict.refreshDraft("stale edit")
        precondition(!conflict.canEditDraft && conflict.draft == "remote")
        precondition(conflict.offlineDrafts[room]?.text == "newest local")
      }
      precondition(conflict.restoreOfflineDraft(for: room))
      precondition(conflict.draft == "newest local" && conflict.canEditDraft)
      let expected = start()
      reconnect(expected, state)
      expected.refreshDraft("newest local")
      reconnect(expected, state)
      precondition(expected.offlineConflicts.isEmpty && expected.draft == "newest local")

      let held = start()
      let limit = String(repeating: "🌱", count: 50_000)
      held.refreshDraft(limit + "字")
      held.select("b")
      held.restoreRoom("b")
      held.importRoom("reference")
      precondition(!held.isSwitching && held.isDraftOverLimit && sent.isEmpty)
      held.refreshDraft(limit)
      held.select("b")
      let save = sent.last!
      precondition(!held.isSwitching && !save["flushToken"].isEmpty)
      var ack: DeskObject = [
        "draftRevision": save["draftRevision"], "flushToken": save["flushToken"],
      ]
      held.receive("draftFlushed", ack)
      precondition(!held.isSwitching)
      ack["id"] = room
      held.refreshDraft("another edit")
      held.receive("draftFlushed", ack)
      precondition(!held.isSwitching && held.draft == "another edit")
      held.select("b")
      let latest = sent.last!
      ack["draftRevision"] = latest["draftRevision"]
      ack["flushToken"] = latest["flushToken"]
      held.receive("draftFlushed", ack)
      held.receive("draftFlushed", ack)
      precondition(held.isSwitching && sent.filter { $0["op"] == "select" }.count == 1)
      precondition(
        !sent.contains { ["restore", "import", "begin", "dispatch"].contains($0["op"]) })
    }
    print(
      "PASS draft limit, repeated reconnect, protected conflict, switch after exact receipt only")
  }

  @MainActor
  static func checkRecoveryAndIdentity(_ host: Workbench) {
    var sent = [SineItem]()
    let m = SineSession(host, skillStore: nil)
    m.post = {
      sent.append(SineItem($0))
      return true
    }
    let local: DeskObject = [
      "id": "codex:a", "member": "codex", "model": "a", "name": "甲",
    ]
    let recommended: DeskObject = [
      "id": "codex:b", "member": "codex", "model": "b", "name": "乙", "recommended": true,
    ]
    var seed: DeskObject = [
      "id": "room", "ready": true, "route": local, "models": [local, recommended],
      "contacts": [["id": "group:g", "name": "演示"]],
      "rooms": [["id": "room", "contact": "group:g", "pending": 1] as DeskObject],
      "rows": [["id": "row", "state": "waiting"]], "project": "scratch",
    ]
    m.online = true
    m.setState(SineItem(seed))
    m.show("search")
    m.openAttention(m.directory.all[0])
    precondition(m.panel == nil && m.focusReply == "row")
    for active in [false, true] {
      precondition(Workbench.connectionAction(waiting: true, running: true, busy: active) == .wait)
      precondition(
        Workbench.connectionAction(waiting: false, running: true, busy: active) == .refresh)
      precondition(
        Workbench.connectionAction(
          waiting: false, running: true, busy: active, force: true) == .confirmRestart)
      precondition(
        Workbench.connectionAction(
          waiting: false, running: false, busy: active) == (active ? .confirmRestart : .launch))
    }
    let assistant = SineItem(["id": m.assistant, "member": "codex", "model": "a"])
    m.modelID = "codex:b"
    precondition(m.roundCaption(assistant) == "本轮 甲 · 直聊 乙")
    let draft = SineRoundDraft(
      room: "room", mode: "both", goal: "核对", template: "", chair: "", thinking: "",
      selected: ["codex"], tasks: [:], sources: [:], routes: [:], efforts: [:])
    let payload = SkillDraft.Payload.round(draft, [:])
    let explicit = SkillDraft.Payload.round(
      SineRoundDraft(
        room: "room", mode: "both", goal: "核对", template: "", chair: "", thinking: "",
        selected: ["codex"], tasks: [:], sources: [:], routes: ["codex": "codex:b"], efforts: [:]),
      [:])
    seed["roster"] = [["id": "other", "member": "codex", "model": "b"]]
    m.setState(SineItem(seed))
    let custom = SkillDraft.Payload.round(
      SineRoundDraft(
        room: "room", mode: "both", goal: "核对", template: "", chair: "", thinking: "",
        selected: ["other"], tasks: [:], sources: [:], routes: [:], efforts: [:]), [:])
    let direct = SkillDraft.Payload.goal(actor: "other", checks: "", budget: "")
    let customScope = m.skillScope(custom)
    let directScope = m.skillScope(direct)
    precondition(
      directScope.assistantSources.contains { $0.source == "directGoal" && $0.route == "codex:b" })
    let chosen = m.skillScope(explicit)
    var changed = recommended
    changed["levels"] = [["id": "high"]]
    seed["models"] = [local, changed]
    m.setState(SineItem(seed))
    precondition(m.skillScope(explicit).members != chosen.members)
    precondition(m.skillScope(custom).members != customScope.members)
    precondition(m.skillScope(direct).assistantSources != directScope.assistantSources)
    changed = recommended
    changed["goals"] = true
    seed["models"] = [local, changed]
    m.setState(SineItem(seed))
    precondition(m.skillScope(direct).assistantSources != directScope.assistantSources)
    changed = recommended
    changed["recommended"] = false
    seed["models"] = [local, changed]
    m.setState(SineItem(seed))
    precondition(m.skillScope(explicit).members == chosen.members)
    seed["models"] = [local, recommended]
    m.setState(SineItem(seed))
    m.staged = SkillDraft(skill: .team, scope: chosen, text: "测试", payload: explicit)
    let before = m.skillScope(payload)
    precondition(before.members.first?.sources.contains { $0.route == "codex:b" } == true)
    seed["models"] = [local]
    m.setState(SineItem(seed))
    precondition(m.skillScope(payload).members != before.members)
    precondition(m.skillScope(custom).members != customScope.members)
    precondition(m.skillScope(direct).assistantSources != directScope.assistantSources)
    seed.removeValue(forKey: "roster")
    m.refreshStageValidity()
    precondition(m.skillScope(explicit).members != chosen.members && m.staged?.needsRecheck == true)
    m.staged = nil
    seed["models"] = [local, recommended]
    seed["memberRoutes"] = ["codex": ["member": "codex", "model": "a", "effort": "high"]]
    m.setState(SineItem(seed))
    let panel = CollaborationPanel(model: m)
    let agent = m.builtInMembers[0]
    precondition(panel.pick(agent) == "codex:a" && panel.effectiveEffort("codex") == "high")
    let fields = panel.fieldsFor(agent)["codex"]!
    precondition(fields["model"] as? String == "a" && fields["effort"] == nil)
    precondition(
      m.skillScope(payload).members.first?.sources.contains {
        $0.source == "memberRoute" && $0.route == "codex:a" && $0.effort == "high"
      } == true)
    precondition(!sent.contains { ["dispatch", "respond", "begin", "confirm"].contains($0["op"]) })
    print("PASS same-topic attention, safe reconnect, applied routes and recommended model drift")

    let book: DeskObject = ["name": "工作组"]
    for incident in ["close", "snapshot", "disconnect"] {
      m.show("team")
      m.saveTeam(book)
      let first = sent.last!
      let identity = first["creationId"]
      precondition(UUID(uuidString: identity) != nil)
      let start = sent.count
      m.saveTeam(book)
      precondition(sent.count == start)
      switch incident {
      case "snapshot": m.receive("snapshotLost", [:])
      case "disconnect":
        m.disconnect()
        m.online = true
        m.setState(SineItem(seed))
      default: m.closePanel()
      }
      m.show("team")
      precondition(m.teamCreationDraft?.creationId == identity)
      precondition(!sent.dropFirst(start).contains { $0["op"] == "team" })
      m.saveTeam(book)
      let attempt = sent.last!["requestId"]
      precondition(sent.last!["creationId"] == identity && attempt != first["requestId"])
      func receipt(_ req: String, _ id: String) -> DeskObject {
        ["op": "team", "creationId": identity, "id": id, "requestId": req]
      }
      m.receive("saved", receipt(first["requestId"], identity))
      m.receive("issue", receipt(first["requestId"], identity))
      m.receive("saved", receipt(attempt, "unrelated"))
      precondition(m.isCreating && m.panel?.id == "team")
      m.receive("saved", receipt(attempt, identity))
      precondition(m.panel?.id == "teams" && m.teamCreationDraft == nil && !m.isCreating)
    }
    m.show("team")
    m.saveTeam(book)
    let published = sent.last!["creationId"]
    m.receive("snapshotLost", [:])
    seed["teams"] = [["id": published, "book": book] as DeskObject]
    m.setState(SineItem(seed))
    precondition(m.createdTeam?.id == published)
    let n = sent.count
    m.saveTeam(book)
    precondition(sent.count == n)
    print("PASS same team identity after editor close, dropped frames, reconnect and late receipts")

    func request(_ op: String, _ owner: String, _ version: String) -> DeskObject {
      ["op": op, "owner": owner, "version": version, "requestId": UUID().uuidString.lowercased()]
    }
    func answer(_ req: SineItem, _ version: String) -> DeskObject {
      ["op": req["op"], "owner": req["owner"], "version": version, "requestId": req["requestId"]]
    }
    m.saveMemory("codex")
    let old = sent.last!
    m.saveMemory("antigravity")
    let latest = sent.last!
    m.receive("memory", answer(old, "stale"))
    precondition(m.memory["version"].isEmpty && m.memory["owner"] == "antigravity")
    m.receive("memory", answer(latest, "v1"))
    let save = request("saveMemory", "antigravity", "v1")
    let drop = request("dropMemory", "antigravity", "v1")
    precondition(m.send("saveMemory", save))
    precondition(!m.send("saveMemory", save) && !m.send("dropMemory", drop))
    m.receive("memory", answer(latest, "stale"))
    m.receive("issue", ["op": "saveMemory", "owner": "antigravity"])
    var other = save
    other["owner"] = "codex"
    m.receive("memory", other)
    m.receive("issue", other)
    precondition(!m.send("dropMemory", drop) && m.memory["version"] == "v1")
    m.receive("issue", save)
    precondition(m.memoryIssueCounter == 1 && m.send("dropMemory", drop))
    m.receive("memory", answer(SineItem(save), "stale"))
    precondition(m.memory["version"] == "v1" && !m.send("saveMemory", save))
    m.receive("memory", answer(SineItem(drop), "v2"))
    precondition(m.memory["version"] == "v2" && !m.send("saveMemory", save))
    let pending = request("saveMemory", "antigravity", "v2")
    precondition(m.send("saveMemory", pending))
    let count = sent.count
    m.receive("snapshotLost", [:])
    m.receive("memory", answer(SineItem(pending), "late"))
    precondition(m.memory["version"].isEmpty && m.memoryIssueCounter == 2)
    m.reloadMemory()
    precondition(sent.dropFirst(count).map { $0["op"] } == ["snapshot", "memory"])
    m.closePanel()
    m.receive("memory", answer(sent.last!, "stale"))
    precondition(m.memory["version"].isEmpty)
    print(
      "PASS memory single write, owner/operation/request matching, manual read after lost frame")
  }

  static func checkChoiceReceipts(_ host: Workbench) {
    let room = UUID().uuidString.lowercased()
    let codex: DeskObject = ["id": "codex:demo", "member": "codex", "model": "demo"]
    let missing = SineItem([
      "id": UUID().uuidString.lowercased(), "member": "api", "model": "old/m", "effort": "high",
    ])
    func state(_ id: String) -> SineItem {
      SineItem([
        "id": id, "ready": true, "draft": "", "models": [codex], "route": codex,
        "people": [missing.raw], "project": "original",
        "contacts": [["id": "person:" + missing.id, "assistant": missing.id, "name": "离线助手"]],
        "projects": [["id": "original"], ["id": "manual"], ["id": "late"]],
        "rooms": [["id": room, "title": "原对话"]],
      ])
    }
    var sent = [SineItem]()
    func start(_ id: String = "") -> SineSession {
      let client = SineSession(host, skillStore: nil)
      sent.removeAll()
      client.post = {
        sent.append(SineItem($0))
        return true
      }
      client.online = true
      client.setState(state(id))
      return client
    }
    func request(_ client: SineSession, _ op: String) -> String {
      precondition(client.send(op))
      let token = sent.last!["requestId"]
      precondition(UUID(uuidString: token) != nil)
      return token
    }
    func acknowledge(_ client: SineSession) {
      let req = sent.last!
      precondition(req["op"] == "draft" && !req["flushToken"].isEmpty)
      client.receive(
        "draftFlushed",
        [
          "id": req.id, "draftRevision": req["draftRevision"],
          "flushToken": req["flushToken"], "routeSaved": false,
        ])
    }
    // One picker response, never another room or a later manual choice.
    for step in ["accept", "existing", "manual", "archive", "context", "disconnect"] {
      let m = start()
      let reply: DeskObject = ["id": "late", "requestId": request(m, "folder")]
      switch step {
      case "existing": m.setState(state(room))
      case "manual": m.chooseProject("manual")
      case "archive":
        m.panel = SinePanel(id: "archive")
        m.archiveDirty = true
      case "context": m.context.saving = true
      case "disconnect":
        m.disconnect()
        m.online = true
        m.setState(state(""))
      default: break
      }
      m.context.choices["direct"] = SineItem(["id": "keep"])
      let n = sent.count
      m.receive("folder", reply)
      if step == "accept" {
        precondition(m.project == "late" && sent.last?["op"] == "draft")
      } else {
        precondition(
          m.project == (step == "manual" ? "manual" : "original") && sent.count == n
            && m.context.direct.id == "keep")
      }
    }
    for op in ["savePerson", "deletePerson", "team"] {
      let edit = op == "team" ? "team" : "assistant"
      let m = start()
      m.show(edit)
      let old: DeskObject = ["op": op, "id": "first", "requestId": request(m, op)]
      let n = sent.count
      precondition(m.isCreating && !m.send(op) && sent.count == n)
      if op != "team" {
        precondition(!m.send(op == "savePerson" ? "deletePerson" : "savePerson") && sent.count == n)
      }
      m.closePanel()
      m.show(edit)
      let fresh: DeskObject = ["op": op, "id": "current", "requestId": request(m, op)]
      m.receive("saved", old)
      precondition(m.panel?.id == edit)
      m.receive("saved", fresh)
      precondition(m.panel?.id == (op == "team" ? "teams" : "people"))
      m.show(edit)
      let late: DeskObject = ["op": op, "id": "late", "requestId": request(m, op)]
      m.panel = SinePanel(id: "archive")
      m.archiveDirty = true
      m.receive("saved", late)
      precondition(m.panel?.id == "archive" && !m.archiveClosePrompt)
    }
    do {
      let m = start(room)
      m.openContact(m.directory.byId["person:" + missing.id]!)
      let req = sent.last!
      precondition(req["op"] == "newTopic" && req["assistant"] == missing.id)
      var next = state(req.id).raw
      next["route"] = missing.raw
      next["assistant"] = missing.id
      m.setState(SineItem(next))
      precondition(m.modelID == missing.routeID && m.hasUnavailableSelectedModel && !m.canSend)
    }
    for mode in ["select", "quit", "nonempty"] {
      let m = start()
      if mode == "nonempty" { m.refreshDraft("still mine") }
      m.choosePerson(missing)
      precondition(!m.isSwitching && m.state.id.isEmpty && m.assistant == missing.id)
      if mode == "nonempty" { precondition(m.draft == "still mine") }
      precondition(!m.canSend && m.modelID == missing.routeID)
      if mode == "quit" {
        var exited = false
        m.flushDraftForTerminate { if case .flushed = $0 { exited = true } }
        acknowledge(m)
        precondition(exited)
      } else {
        m.select(room)
        acknowledge(m)
        if mode == "nonempty" {
          precondition(!m.isSwitching && m.hasUnconfirmedDraft && m.draft == "still mine")
        } else {
          precondition(m.isSwitching && sent.last?["op"] == "select")
        }
      }
      precondition(!sent.contains { ["begin", "dispatch"].contains($0["op"]) })
    }
    print(
      "PASS delayed project and editor receipts, unavailable model with empty and non-empty drafts")
  }

  static func contactSample(_ state: DeskObject) -> DeskObject {
    var s = state
    let main = state["primary"] as! String
    let room = state["id"] as! String
    let a: DeskObject = [
      "id": "test-a", "name": "界面设计", "model": "demo", "member": "codex", "face": "iris",
      "wave": "triangle", "duty": "核对体验", "effort": "high",
    ]
    let b: DeskObject = [
      "id": "test-b", "name": "回归测试", "member": "codex", "model": "demo", "face": "tide",
      "wave": "square",
    ]
    let c: DeskObject = [
      "id": "test-c", "name": "开发助手", "member": "antigravity", "model": "gemini-test",
      "face": "ember", "wave": "saw",
    ]
    s["people"] = [a, b, c]
    s["contacts"] =
      [
        ["id": "person:" + main, "assistant": main, "name": "小弦", "pinned": true, "visited": 10],
        [
          "id": "group:design", "name": "Sine 设计组", "group": true, "pinned": true,
          "members": [a, b], "visited": 12, "last": "qa",
        ],
        [
          "id": "person:test-a", "name": "界面设计", "assistant": "test-a", "last": "other",
          "visited": 8,
        ],
        ["id": "person:test-b", "name": "回归测试", "assistant": "test-b", "visited": 7],
        ["id": "person:test-c", "name": "开发助手", "assistant": "test-c", "visited": 6],
      ] as [DeskObject]
    s["rooms"] =
      [
        [
          "id": room, "title": "检查开发环境", "contact": "person:" + main, "assistant": main, "time": 10,
        ],
        ["id": "other", "contact": "person:test-a", "title": "新建助手的布局", "draft": true, "time": 2],
        ["id": "later", "contact": "person:test-a", "title": "字体大小", "time": 9],
        [
          "id": "qa", "contact": "group:design", "title": "确认分工", "group": true, "pending": 1,
          "state": "waiting", "time": 12,
        ],
        ["id": "test", "contact": "person:test-b", "title": "断线后恢复", "time": 6],
        [
          "id": "private", "contact": "person:test-c", "title": "私密标题样本", "private": true,
          "time": 4,
        ],
      ] as [DeskObject]
    return s
  }

  static func checkDirectoryEdges(_ host: Workbench, state: DeskObject) {
    let custom: DeskObject = [
      "member": "api", "model": "local/demo", "id": "api:local/demo",
      "name": "代测接口", "service": "演示", "endpoint": "https://example.invalid",
    ]
    let local: DeskObject = ["member": "codex", "model": "demo", "id": "codex:demo", "name": "测试"]
    var data = contactSample(state)
    data["id"] = "other"
    data["assistant"] = "test-a"
    data["models"] = [custom, local]
    data["route"] = custom
    data["primaryRoute"] = local
    data["project"] = "scratch"
    data["projects"] = [["id": "scratch"], ["id": "folder"]]
    data["provisional"] = true
    data["draft"] = ""
    var sent = [SineItem]()
    func session(_ seed: DeskObject) -> SineSession {
      let m = SineSession(host, skillStore: nil)
      sent = []
      m.post = {
        sent.append(SineItem($0))
        return true
      }
      m.online = true
      m.setState(SineItem(seed))
      return m
    }
    for id in ["", "other"] {
      var base = data
      base["id"] = id
      base["provisional"] = !id.isEmpty
      var missing = base
      missing["projects"] = [["id": "scratch"]]
      var restored = missing
      restored["draft"] = "目录已失效"
      restored["project"] = ""
      let stale = session(restored)
      precondition(!stale.canSend && stale.message == SineSession.projectLostMessage)
      // The failure can also arrive online, immediately before disconnection.
      for scenario in ["clean", "empty", "text", "conflict"] {
        let m = session(base)
        let localText = ["clean", "empty"].contains(scenario) ? "" : "保留原工作目标"
        m.chooseProject("folder")
        m.refreshDraft(localText)
        if scenario != "clean" {
          m.receive("issue", ["op": "draft", "id": id, "text": "项目已变化"])
        }
        m.setState(SineItem(missing))
        precondition(m.project.isEmpty && !m.canSend)
        m.disconnect()
        var resynced = missing
        if scenario == "conflict" {
          resynced["draft"] = "另一份草稿"
          resynced["draftRevision"] = UUID().uuidString.lowercased()
        }
        m.online = true
        m.setState(SineItem(resynced))
        if scenario == "conflict" { precondition(m.restoreOfflineDraft(for: id)) }
        precondition(m.draft == localText && m.project.isEmpty && !m.canSend)
        precondition(m.message == SineSession.projectLostMessage)
        m.chooseProject("scratch")
        precondition(m.message != SineSession.projectLostMessage && m.canSend == !localText.isEmpty)
      }
      for sameRevision in [false, true] {
        let m = session(base)
        m.chooseProject("folder")
        m.refreshDraft("断线前未确认")
        let pending = sent.last!
        precondition(pending["project"] == "folder" && pending["text"] == m.draft)
        var reconnect = missing
        if sameRevision {
          reconnect["draft"] = m.draft
          reconnect["draftRevision"] = pending["draftRevision"]
        }
        m.disconnect()
        m.online = true
        m.setState(SineItem(reconnect))
        precondition(m.draft == "断线前未确认" && m.project.isEmpty && !m.canSend)
        precondition(m.message == SineSession.projectLostMessage)
        let n = sent.count
        m.begin(["mode": "direct", "text": m.draft])
        precondition(sent.count == n)
        var flushed = false
        m.flushDraftForTerminate { if case .flushed = $0 { flushed = true } }
        let payload = sent.last!
        precondition(
          !payload["flushToken"].isEmpty && payload["project"].isEmpty && payload["text"] == m.draft
        )
        m.receive(
          "draftFlushed",
          [
            "id": id, "flushToken": payload["flushToken"],
            "draftRevision": payload["draftRevision"],
          ])
        precondition(flushed && !m.canSend)
        m.chooseProject("scratch")
        precondition(m.canSend && m.message != SineSession.projectLostMessage)
      }
    }
    do {
      var blank = data
      blank["id"] = ""
      blank["assistant"] = data["primary"]
      blank["provisional"] = false
      blank["models"] = [custom]
      blank["primaryRoute"] = nil
      let m = session(blank)
      m.newDirectTopic(m.primary)
      precondition(m.panel?.id == "primaryTopic" && sent.isEmpty)
      blank["id"] = "other"
      blank["blankDraft"] = true
      let recent = session(blank)
      precondition(
        recent.directory.byId["person:" + recent.primary]?.last?.id == state["id"] as? String)
    }
    do {
      let id = UUID().uuidString.lowercased()
      var archive = data
      archive["rooms"] = [["id": id, "title": "已设为私密的标题", "private": true] as DeskObject]
      archive["candidates"] = [DeskObject]()
      let m = session(archive)
      m.archiveExcludedDraft = [id]
      precondition(m.archiveHiddenExcludedRooms.first?.topicLabel == "私密话题")
    }
    do {
      let m = session(data)
      precondition(m.modelID == "api:local/demo")
      m.newDirectTopic(m.primary)
      precondition(sent.last?.child("route").routeID == "codex:demo")
      m.receive("snapshotLost", [:])
      m.setState(SineItem(data))
      precondition(!m.isSwitching && sent.last?["op"] == "snapshot")
      for editor in [
        "memory", "team", "api", "goal", "round", "repair", "context", "rename", "newGroup",
        "section", "quickPerson",
      ] {
        m.panel = SinePanel(id: editor)
        let n = sent.count
        m.newRoom()
        precondition(m.panel?.id == editor && n == sent.count)
      }
    }
    do {
      var missing = data
      missing["route"] = ["member": "api", "model": "gone/one"]
      missing["archived"] = true
      let m = session(missing)
      precondition(m.model.empty && !m.models.isEmpty)
      precondition(m.groupChoices.contains { $0.id == m.primary && !$0.flag("unbound") })
      m.show("newGroup")
      m.createGroup(name: "小组", members: [m.primary, "codex"])
      precondition(sent.isEmpty && m.panel?.id == "newGroup")
      m.createGroup(name: "小组", members: [m.primary, "codex"], primaryModel: "codex:demo")
      precondition(sent.count == 1 && sent.last?.child("route").routeID == "codex:demo")
    }
    do {
      var other = data
      other["models"] = [custom]
      let m = session(other)
      m.newDirectTopic(m.primary)
      precondition(m.panel?.id == "primaryTopic" && sent.isEmpty)
    }
    do {
      let m = session(data)
      m.chooseProject("folder")
      m.refreshDraft("保留的项目草稿")
      m.receive("issue", ["op": "draft", "id": "other", "text": "项目已变化"])
      var removed = data
      removed["projects"] = [["id": "scratch"]]
      m.setState(SineItem(removed))
      precondition(m.draft == "保留的项目草稿" && m.project.isEmpty && !m.canSend)
      let before = sent.count
      m.begin(["mode": "both", "text": "不应发送"])
      precondition(sent.count == before)
      m.select("next")
      let flush = sent.last!
      precondition(
        flush["op"] == "draft" && flush["project"] != "folder" && flush["text"] == m.draft)
      m.receive(
        "draftFlushed",
        ["id": "other", "draftRevision": flush["draftRevision"], "flushToken": flush["flushToken"]])
      precondition(sent.last?["op"] == "select" && sent.last?.id == "next")
    }
    do {
      var privateData = data
      privateData["id"] = "private"
      privateData["title"] = "私密标题样本"
      privateData["group"] = true
      let m = session(privateData)
      precondition(m.currentTopicLabel == "私密话题" && m.offlineDraftTitle(for: "private") == "私密话题")
      precondition(!m.canPickBlankAssistant && !m.canUseMemory("deleted"))
      m.saveMemory("deleted")
      precondition(m.panel == nil && sent.isEmpty)
      let contact = m.contacts[0]
      m.editSection(contact)
      let update: DeskObject = ["key": "section", "contact": contact.id, "value": "新分区"]
      precondition(m.send("contact", update))
      precondition(m.isCreating && !m.send("contact", update))
      let req = sent.last!
      m.receive("saved", ["op": "contact", "id": contact.id, "requestId": "old"])
      precondition(m.panel?.id == "section")
      m.receive("issue", ["op": "contact", "requestId": req["requestId"], "text": "拒绝"])
      precondition(m.panel?.id == "section" && !m.isCreating)
      precondition(m.send("contact", ["key": "section", "contact": contact.id, "value": "另一区"]))
      m.receive("saved", ["op": "contact", "id": contact.id, "requestId": sent.last!["requestId"]])
      precondition(m.panel == nil)
    }
    print(
      "PASS independent primary route, explicit group model, project loss, private titles, editor and snapshot guards, section receipt"
    )
  }

  static func checkDirectoryCache(_ host: Workbench, state: DeskObject) {
    let people: [DeskObject] = [
      ["id": "a", "name": "助手甲", "member": "codex", "model": "demo"],
      ["id": "b", "name": "助手乙", "member": "codex", "model": "demo"],
      ["id": "c", "name": "助手丙", "member": "codex", "model": "demo"],
    ]
    let peopleItems = people.map(SineItem.init)
    func makeRooms(
      rA1Title: String = "话题 A1",
      rA1Pending: Int = 0,
      rA1State: String = "idle"
    ) -> [DeskObject] {
      [
        [
          "id": "rA1", "title": rA1Title, "contact": "person:a", "time": 30,
          "pending": rA1Pending, "state": rA1State,
        ] as DeskObject,
        ["id": "rA2", "title": "话题 A2", "contact": "person:a", "time": 10] as DeskObject,
        ["id": "rB1", "title": "话题 B1", "contact": "person:b", "time": 20] as DeskObject,
        ["id": "rB2", "title": "话题 B2", "contact": "person:b", "time": 15] as DeskObject,
        ["id": "rC1", "title": "话题 C1", "contact": "person:c", "time": 5] as DeskObject,
      ]
    }
    func makeContact(
      _ cid: String, name: String, assistant: String, last: String, visited: Double,
      pinned: Bool = false, hidden: Bool = false, section: String = ""
    ) -> DeskObject {
      [
        "id": cid, "name": name, "assistant": assistant, "last": last, "visited": visited,
        "pinned": pinned, "hidden": hidden, "section": section,
      ]
    }
    func makeState(
      selected: String,
      rooms: [DeskObject],
      contacts: [DeskObject],
      peopleList: [DeskObject] = people,
      summariesHash: String? = "s1",
      contactsHash: String? = "c1"
    ) -> SineItem {
      var raw: DeskObject = [
        "id": selected, "ready": true, "rooms": rooms, "contacts": contacts,
        "people": peopleList, "primary": "p",
      ]
      if let summariesHash { raw["summariesHash"] = summariesHash }
      if let contactsHash { raw["contactsHash"] = contactsHash }
      return SineItem(raw)
    }

    let baseContacts: [DeskObject] = [
      makeContact("person:a", name: "助手甲", assistant: "a", last: "rA1", visited: 10),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB1", visited: 10),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 5),
    ]
    let d0 = TopicDirectory(
      state: makeState(selected: "rA1", rooms: makeRooms(), contacts: baseContacts),
      people: peopleItems)
    precondition(d0.all.map(\.id) == ["person:a", "person:b", "person:c"])
    precondition(d0.byId["person:b"]?.last?.id == "rB1")

    // 1. Dynamic contactsHash with visit-only last/visited change preserves contentVersion and re-sorts.
    let visitContacts: [DeskObject] = [
      makeContact("person:a", name: "助手甲", assistant: "a", last: "rA1", visited: 10),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB2", visited: 100),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 5),
    ]
    let d1 = d0.updating(
      state: makeState(
        selected: "rA1", rooms: makeRooms(), contacts: visitContacts, contactsHash: "c2"),
      people: peopleItems)
    precondition(d1.contentVersion == d0.contentVersion && d1.contentIdentity === d0.contentIdentity)
    precondition(d1.version == d0.version &+ 1 && d1.versionIdentity !== d0.versionIdentity)
    precondition(d1.all.map(\.id) == ["person:b", "person:a", "person:c"])
    precondition(d1.visible.map(\.id) == ["person:b", "person:a", "person:c"])
    precondition(d1.sections.first?.contacts.map(\.id) == ["person:b", "person:a", "person:c"])
    precondition(d1.byId["person:b"]?.last?.id == "rB2" && d1.byId["person:b"]?.recent == 100)

    // 2. Updating last/visited on the currently selected contact updates defaultLast for later switch.
    let dSel = d1.updating(
      state: makeState(
        selected: "rA2", rooms: makeRooms(), contacts: visitContacts, contactsHash: "c2"),
      people: peopleItems)
    precondition(dSel.contentVersion == d0.contentVersion && dSel.byId["person:a"]?.last?.id == "rA2")
    let selectedVisitContacts: [DeskObject] = [
      makeContact("person:a", name: "助手甲", assistant: "a", last: "rA2", visited: 20),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB2", visited: 100),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 5),
    ]
    let d2 = dSel.updating(
      state: makeState(
        selected: "rA2", rooms: makeRooms(), contacts: selectedVisitContacts, contactsHash: "c3"),
      people: peopleItems)
    precondition(d2.contentVersion == d0.contentVersion && d2.version == dSel.version &+ 1)
    let d3 = d2.updating(
      state: makeState(
        selected: "rB1", rooms: makeRooms(), contacts: selectedVisitContacts, contactsHash: "c3"),
      people: peopleItems)
    precondition(d3.contentVersion == d0.contentVersion && d3.byId["person:a"]?.last?.id == "rA2")
    precondition(d3.byId["person:b"]?.last?.id == "rB1")

    // 3. TopicFilterCache reorders matching contacts on visit reorder without re-running search.
    let cache = TopicFilterCache()
    TopicBrowser.filterCount = 0
    let search0 = cache.resolve(directory: d0, scoped: false, contactID: "", query: "助手")
    precondition(TopicBrowser.filterCount == 1)
    precondition(search0.contacts.map(\.id) == ["person:a", "person:b", "person:c"])
    let searchRepeat = cache.resolve(directory: d0, scoped: false, contactID: "", query: "助手")
    precondition(TopicBrowser.filterCount == 1 && searchRepeat.contacts.map(\.id) == ["person:a", "person:b", "person:c"])
    let search1 = cache.resolve(directory: d1, scoped: false, contactID: "", query: "助手")
    precondition(TopicBrowser.filterCount == 1)
    precondition(search1.contacts.map(\.id) == ["person:b", "person:a", "person:c"])
    precondition(search1.contacts[0].last?.id == "rB2")
    let scopedSearch = cache.resolve(directory: d0, scoped: true, contactID: "person:a", query: "话题")
    precondition(TopicBrowser.filterCount == 2 && scopedSearch.topics.count == 2)
    let scopedHit = cache.resolve(directory: d1, scoped: true, contactID: "person:a", query: "话题")
    precondition(TopicBrowser.filterCount == 2 && scopedHit.topics.count == 2)

    // 4. Zero-change dynamic contactsHash refreshes hash cache without bumping version or contentVersion.
    let dNoopHash = d3.updating(
      state: makeState(
        selected: "rB1", rooms: makeRooms(), contacts: selectedVisitContacts, contactsHash: "c4"),
      people: peopleItems)
    precondition(dNoopHash.version == d3.version && dNoopHash.contentVersion == d3.contentVersion)

    // 5. No-hash mode handles visit-only, selection-only and unchanged updates without bumping contentVersion.
    let noHashBase = TopicDirectory(
      state: makeState(
        selected: "rA1", rooms: makeRooms(), contacts: baseContacts,
        summariesHash: nil, contactsHash: nil),
      people: peopleItems)
    let noHashVisitContacts: [DeskObject] = [
      makeContact("person:a", name: "助手甲", assistant: "a", last: "rA1", visited: 10),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB1", visited: 10),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 200),
    ]
    let noHashVisit = noHashBase.updating(
      state: makeState(
        selected: "rA1", rooms: makeRooms(), contacts: noHashVisitContacts,
        summariesHash: nil, contactsHash: nil),
      people: peopleItems)
    precondition(noHashVisit.contentVersion == noHashBase.contentVersion)
    precondition(noHashVisit.version == noHashBase.version &+ 1)
    precondition(noHashVisit.all.map(\.id) == ["person:c", "person:a", "person:b"])
    let noHashSame = noHashVisit.updating(
      state: makeState(
        selected: "rA1", rooms: makeRooms(), contacts: noHashVisitContacts,
        summariesHash: nil, contactsHash: nil),
      people: peopleItems)
    precondition(noHashSame.version == noHashVisit.version && noHashSame.contentVersion == noHashVisit.contentVersion)
    let noHashSel = noHashVisit.updating(
      state: makeState(
        selected: "rB2", rooms: makeRooms(), contacts: noHashVisitContacts,
        summariesHash: nil, contactsHash: nil),
      people: peopleItems)
    precondition(noHashSel.contentVersion == noHashBase.contentVersion && noHashSel.byId["person:b"]?.last?.id == "rB2")

    // 6. Equal-recent tie-breaking matches fresh buildContacts order.
    let tiedContacts: [DeskObject] = [
      makeContact("person:a", name: "助手甲", assistant: "a", last: "rA1", visited: 500),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB1", visited: 500),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 500),
    ]
    let dTied = noHashVisit.updating(
      state: makeState(
        selected: "rA1", rooms: makeRooms(), contacts: tiedContacts,
        summariesHash: nil, contactsHash: nil),
      people: peopleItems)
    let dFreshTied = TopicDirectory(
      state: makeState(
        selected: "rA1", rooms: makeRooms(), contacts: tiedContacts,
        summariesHash: nil, contactsHash: nil),
      people: peopleItems)
    precondition(dTied.all.map(\.id) == dFreshTied.all.map(\.id))
    precondition(dTied.contentVersion == noHashVisit.contentVersion)

    // 7. Combined visit + selection update keeps contentVersion unchanged.
    let dBoth = d1.updating(
      state: makeState(
        selected: "rC1", rooms: makeRooms(), contacts: selectedVisitContacts, contactsHash: "c5"),
      people: peopleItems)
    precondition(dBoth.contentVersion == d1.contentVersion && dBoth.version == d1.version &+ 1)
    precondition(dBoth.byId["person:a"]?.last?.id == "rA2" && dBoth.byId["person:c"]?.last?.id == "rC1")

    // 8. Pinned & hidden transitions bump contentVersion; visit updates inside pinned/hidden preserve sections.
    let pinnedContacts: [DeskObject] = [
      makeContact("person:a", name: "助手甲", assistant: "a", last: "rA1", visited: 10),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB2", visited: 100),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 5, pinned: true),
    ]
    let dPinned = d1.updating(
      state: makeState(
        selected: "rA1", rooms: makeRooms(), contacts: pinnedContacts, contactsHash: "c6"),
      people: peopleItems)
    precondition(dPinned.contentVersion == d1.contentVersion &+ 1)
    precondition(dPinned.sections.first?.id == "pinned")
    precondition(dPinned.sections.first?.contacts.map(\.id) == ["person:c"])
    let pinnedVisit: [DeskObject] = [
      makeContact("person:a", name: "助手甲", assistant: "a", last: "rA1", visited: 150),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB2", visited: 100),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 5, pinned: true),
    ]
    let dPinnedVisit = dPinned.updating(
      state: makeState(
        selected: "rA1", rooms: makeRooms(), contacts: pinnedVisit, contactsHash: "c7"),
      people: peopleItems)
    precondition(dPinnedVisit.contentVersion == dPinned.contentVersion)
    precondition(dPinnedVisit.sections.first?.contacts.map(\.id) == ["person:c"])
    precondition(dPinnedVisit.sections[1].contacts.map(\.id) == ["person:a", "person:b"])

    let hiddenContacts: [DeskObject] = [
      makeContact("person:a", name: "助手甲", assistant: "a", last: "rA1", visited: 150, hidden: true),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB2", visited: 100),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 5, pinned: true),
    ]
    let dHidden = dPinnedVisit.updating(
      state: makeState(
        selected: "rA1", rooms: makeRooms(), contacts: hiddenContacts, contactsHash: "c8"),
      people: peopleItems)
    precondition(dHidden.contentVersion == dPinnedVisit.contentVersion &+ 1)
    precondition(dHidden.hidden.map(\.id) == ["person:a"] && !dHidden.visible.contains { $0.id == "person:a" })
    let hiddenVisit: [DeskObject] = [
      makeContact("person:a", name: "助手甲", assistant: "a", last: "rA2", visited: 300, hidden: true),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB2", visited: 100),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 5, pinned: true),
    ]
    let dHiddenVisit = dHidden.updating(
      state: makeState(
        selected: "rA1", rooms: makeRooms(), contacts: hiddenVisit, contactsHash: "c9"),
      people: peopleItems)
    precondition(dHiddenVisit.contentVersion == dHidden.contentVersion)
    precondition(dHiddenVisit.hidden.map(\.id) == ["person:a"] && dHiddenVisit.hidden[0].recent == 300)

    // 9. Real changes: pending approval unhides contact; contact rename, section edit, room rename, people change and invalid visit type all bump contentVersion.
    let dPending = dHiddenVisit.updating(
      state: makeState(
        selected: "rA1",
        rooms: makeRooms(rA1Pending: 1, rA1State: "waiting"),
        contacts: hiddenVisit,
        summariesHash: "s2",
        contactsHash: "c9"),
      people: peopleItems)
    precondition(dPending.contentVersion == dHiddenVisit.contentVersion &+ 1)
    precondition(dPending.busyCount > 0 && dPending.byId["person:a"]?.attention?.id == "rA1")
    precondition(dPending.byId["person:a"]?.hidden == false && dPending.byId["person:a"]?.canHide == false)
    precondition(dPending.visible.contains { $0.id == "person:a" })

    let renamedContacts: [DeskObject] = [
      makeContact("person:a", name: "改名甲", assistant: "a", last: "rA2", visited: 300, hidden: true),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB2", visited: 100),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 5, pinned: true),
    ]
    let dRenamed = dPending.updating(
      state: makeState(
        selected: "rA1",
        rooms: makeRooms(rA1Pending: 1, rA1State: "waiting"),
        contacts: renamedContacts,
        summariesHash: "s2",
        contactsHash: "c10"),
      people: peopleItems)
    precondition(dRenamed.contentVersion == dPending.contentVersion &+ 1)
    precondition(dRenamed.contentIdentity !== dPending.contentIdentity)
    precondition(dRenamed.byId["person:a"]?.name == "改名甲")
    let searchAfterRename = cache.resolve(directory: dRenamed, scoped: false, contactID: "", query: "助手")
    precondition(TopicBrowser.filterCount == 3)
    precondition(searchAfterRename.contacts.map(\.id) == ["person:b", "person:c"])

    let sectionedContacts: [DeskObject] = [
      makeContact("person:a", name: "改名甲", assistant: "a", last: "rA2", visited: 300, section: "重点"),
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB2", visited: 100),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 5, pinned: true),
    ]
    let dSection = dRenamed.updating(
      state: makeState(
        selected: "rA1",
        rooms: makeRooms(rA1Pending: 1, rA1State: "waiting"),
        contacts: sectionedContacts,
        summariesHash: "s2",
        contactsHash: "c11"),
      people: peopleItems)
    precondition(dSection.contentVersion == dRenamed.contentVersion &+ 1)
    precondition(dSection.sections.contains { $0.title == "重点" })

    let dRoomRename = dSection.updating(
      state: makeState(
        selected: "rA1",
        rooms: makeRooms(rA1Title: "新标题 A1", rA1Pending: 1, rA1State: "waiting"),
        contacts: sectionedContacts,
        summariesHash: "s3",
        contactsHash: "c11"),
      people: peopleItems)
    precondition(dRoomRename.contentVersion == dSection.contentVersion &+ 1)
    precondition(dRoomRename.rawRoomById["rA1"]?["title"] == "新标题 A1")

    let invalidVisitContacts: [DeskObject] = [
      [
        "id": "person:a", "name": "改名甲", "assistant": "a", "last": "rA2", "visited": true,
        "pinned": false, "hidden": false, "section": "重点",
      ] as DeskObject,
      makeContact("person:b", name: "助手乙", assistant: "b", last: "rB2", visited: 100),
      makeContact("person:c", name: "助手丙", assistant: "c", last: "rC1", visited: 5, pinned: true),
    ]
    let dInvalid = dRoomRename.updating(
      state: makeState(
        selected: "rA1",
        rooms: makeRooms(rA1Title: "新标题 A1", rA1Pending: 1, rA1State: "waiting"),
        contacts: invalidVisitContacts,
        summariesHash: "s3",
        contactsHash: "c12"),
      people: peopleItems)
    precondition(dInvalid.contentVersion == dRoomRename.contentVersion &+ 1)

    let updatedPeople: [DeskObject] = [
      ["id": "a", "name": "改名甲", "member": "codex", "model": "demo"],
      ["id": "b", "name": "助手乙", "member": "codex", "model": "demo"],
      ["id": "c", "name": "助手丙", "member": "codex", "model": "demo"],
    ]
    let dPeople = dInvalid.updating(
      state: makeState(
        selected: "rA1",
        rooms: makeRooms(rA1Title: "新标题 A1", rA1Pending: 1, rA1State: "waiting"),
        contacts: invalidVisitContacts,
        peopleList: updatedPeople,
        summariesHash: "s3",
        contactsHash: "c12"),
      people: updatedPeople.map(SineItem.init))
    precondition(dPeople.contentVersion == dInvalid.contentVersion &+ 1)

    // 10. ListFilterCache checks contentIdentity so fresh directories at version 1 never reuse stale results.
    let listCache = ListFilterCache()
    ConversationList.filterCount = 0
    let list0 = listCache.resolve(directory: d0, mode: "recent", query: "话题")
    precondition(ConversationList.filterCount == 1 && list0.count == 5)
    let listVisitHit = listCache.resolve(directory: d1, mode: "recent", query: "话题")
    precondition(ConversationList.filterCount == 1 && listVisitHit.count == 5)
    let freshRooms: [DeskObject] = [
      ["id": "fresh-1", "title": "全新清单", "contact": "person:a", "time": 40] as DeskObject,
      ["id": "fresh-2", "title": "话题 X", "contact": "person:b", "time": 35] as DeskObject,
    ]
    let dFresh = TopicDirectory(
      state: makeState(selected: "fresh-1", rooms: freshRooms, contacts: baseContacts),
      people: peopleItems)
    precondition(dFresh.contentVersion == d0.contentVersion && dFresh.contentIdentity !== d0.contentIdentity)
    let listFresh = listCache.resolve(directory: dFresh, mode: "recent", query: "话题")
    precondition(ConversationList.filterCount == 2 && listFresh.map(\.id) == ["fresh-2"])

    print("PASS directory visit cache, dynamic/no-hash updates, tie-break, TopicFilterCache reorder, pinned/hidden, rename and pending approval")
  }

  static func checkContacts(_ host: Workbench, state: DeskObject) {
    let sample = contactSample(state)
    let m = SineSession(host, skillStore: nil)
    var sent = [SineItem]()
    m.post = {
      sent.append(SineItem($0))
      return true
    }
    m.online = true
    m.setState(SineItem(sample))
    precondition(m.contacts.count == 5 && m.activeContact?.name == "小弦")
    let first = m.directory.byId["person:test-a"]!
    precondition(first.last?.id == "other" && first.topics.count == 2)
    precondition(m.directory.byId["person:test-c"]!.subtitle == "私密话题")
    precondition(!m.directory.matches(m.directory.rooms.last!, query: "私密标题样本"))
    precondition(m.directory.matches(first.topics.first!, query: "界面设计"))
    precondition(!m.contacts.first!.canHide && m.contacts.first!.attention?.id == "qa")
    m.startPerson(copying: first.members[0])
    let seed = m.personSeed
    precondition(
      seed.id.isEmpty && seed["model"] == "demo" && seed["effort"] == "high"
        && seed["duty"] == "核对体验")
    precondition(seed["name"] != first.name && m.panel?.id == "quickPerson")
    func submit() {
      m.createPerson(
        name: "新助手", face: "tide", wave: "triangle", route: "codex:demo", effort: "high",
        duty: "仅测试")
    }
    submit()
    submit()
    let request = sent.last!
    precondition(
      sent.count == 1 && request["op"] == "savePerson" && request.child("person").id.isEmpty)
    precondition(
      Set(request.child("person").raw.keys)
        == Set(["name", "face", "wave", "member", "model", "effort", "duty"]))
    m.receive("saved", ["op": "savePerson", "requestId": "wrong", "id": "unrelated"])
    precondition(m.isCreating && sent.count == 1)
    m.closePanel()
    m.receive("saved", ["op": "savePerson", "requestId": request["requestId"], "id": "too-late"])
    precondition(!m.isSwitching && sent.count == 1)
    m.refreshDraft("旧话题的草稿")
    m.startPerson()
    submit()
    let next = sent.last!
    m.receive("saved", ["op": "savePerson", "id": "created", "requestId": next["requestId"]])
    let draft = sent.last!
    precondition(draft["op"] == "draft" && !draft["flushToken"].isEmpty && !m.isSwitching)
    m.receive(
      "issue",
      ["op": "draft", "id": draft.id, "draftRevision": draft["draftRevision"], "text": "模拟保存错误"])
    precondition(!m.isSwitching && m.draft == "旧话题的草稿" && !sent.contains { $0["op"] == "newTopic" })
    m.openContact(first)
    let flush = sent.last!
    m.receive(
      "draftFlushed",
      ["id": flush.id, "draftRevision": flush["draftRevision"], "flushToken": flush["flushToken"]])
    precondition(m.isSwitching && sent.last?["op"] == "select" && sent.last?.id == "other")
    var previouslyRead = sample
    previouslyRead["id"] = "other"
    previouslyRead["draft"] = "原来的话题"
    previouslyRead["assistant"] = "test-a"
    m.setState(SineItem(previouslyRead))
    precondition(m.activeContact?.id == first.id && m.draft == "原来的话题")
    m.startPerson()
    submit()
    m.receive("saved", ["op": "savePerson", "id": "created", "requestId": sent.last!["requestId"]])
    let open = sent.last!
    precondition(
      open["op"] == "newTopic" && open["origin"] == "other" && open["assistant"] == "created")
    m.receive("issue", ["op": "newTopic", "id": "obsolete", "text": "旧错误"])
    precondition(m.isSwitching)
    var created = sample
    created["id"] = open.id
    created["assistant"] = "created"
    created["provisional"] = true
    let oldFocus = m.focus
    m.setState(SineItem(created))
    precondition(m.panel == nil && m.draft.isEmpty && m.canPickProject && m.focus > oldFocus)
    m.show("newGroup")
    m.createGroup(name: "组", members: ["test-a", "test-b"])
    let rejected = sent.last!
    precondition(m.panel?.id == "newGroup" && m.isCreating)
    m.receive("issue", ["op": "newTopic", "id": rejected.id, "text": "群成员已变化。"])
    precondition(!m.isCreating && m.panel?.id == "newGroup" && m.message == "群成员已变化。")
    m.createGroup(name: "另一个名称", members: ["test-a", "test-b"])
    let group = sent.last!
    m.createGroup(name: "重复点击", members: ["test-a", "test-b"])
    precondition(group.id != rejected.id && sent.last!.id == group.id)
    precondition(group["op"] == "newTopic" && group.strings("members") == ["test-a", "test-b"])
    m.receive("issue", ["op": "newTopic", "id": rejected.id, "text": "迟到错误"])
    precondition(m.isCreating && m.panel?.id == "newGroup")
    var accepted = created
    accepted["id"] = group.id
    accepted["group"] = true
    m.setState(SineItem(accepted))
    precondition(m.panel == nil && !m.isCreating && m.message.isEmpty)
    precondition(
      group.strings("selected").isEmpty
        && !sent.contains { ["begin", "dispatch", "confirm"].contains($0["op"]) })
    print(
      "PASS contact identity, private search, quick create, duplicate/late receipts, draft failure, focus and zero dispatch"
    )
  }

  static let samples = [
    #""component":"Choice","title":"优先优化哪一项？","items":["更快切换话题，保留当前进度","提升滚动流畅度，优先处理长列表"]"#,
    #""component":"Form","title":"配置本轮验收","fields":[{"label":"项目名称","type":"text"},{"label":"测试轮数","type":"number"},{"label":"主题","type":"select","options":["浅色","深色"],"required":false}]"#,
    #""component":"Tasks","title":"选择验收项目","items":["核对切换后草稿","测试连续跨页滚动","验证恢复后不会重复派单"]"#,
  ]

  static func reply(_ properties: String) -> String {
    "可以先核对以下内容。\n```a2ui\n"
      + #"{"version":"1.0","createSurface":{"surfaceId":"reply","catalogId":"sine.cards.v1","components":[{"id":"root","#
      + properties + "}]}}\n```"
  }

  static func checkCards(_ host: Workbench, state: DeskObject) {
    let a = reply(samples[0]), b = reply(samples[1]), c = reply(samples[2])
    for (head, accepted) in SineRules.shared.slashExamples {
      precondition(BuiltInSkill.isAllowedPath(head) == accepted, head)
    }
    let cache = ReplyCache()
    for label in ["密码", "ＰＡＳＳＷＯＲＤ", "验 证 码", "动态码", "安全码", "PIN", "私钥", "api_key", "手机"] {
      for token in ["配置本轮验收", "主题", "浅色"] {
        let sample = b.replacingOccurrences(of: token, with: label)
        let parsed = cache.entry(SineItem(["id": "same", "body": sample]))
        precondition(parsed.blocked && parsed.card == nil)
      }
    }
    let cards = [a, b, c].compactMap(ReplyCard.init)
    precondition(cards.count == 3)
    precondition(cards[0].answer(selected: [0, 1], values: [:]) == nil)
    precondition(cards[0].answer(selected: [1], values: [:])?.contains("流畅度") == true)
    precondition(cards[2].answer(selected: [1, 0], values: [:])?.hasSuffix("跨页滚动") == true)
    precondition(cards[2].answer(selected: [-1], values: [:]) == nil)
    let field = cards[1].fields[0]
    for entry in ["a\tb", "a\nb", "\u{200f}", String(repeating: "👩🏽‍💻", count: 100)] {
      precondition(field.error(for: entry) != nil)
      precondition(cards[1].answer(selected: [], values: [0: entry, 1: "3"]) == nil)
    }
    // Requirement 2: ZWJ/ZWNJ emojis, forbidden controls, invisible-only, 240 chars & 1200 UTF-8 bytes.
    let profession = "👩🏽‍💻"
    precondition(profession.count == 1 && profession.utf8.count == 15)
    for allowed in [profession, "👨‍👩‍👧‍👦", "👩🏻‍🤝‍👨🏽", "👨‍⚖️", "🏳️‍🌈", "می\u{200C}خواهم"] {
      precondition(field.error(for: allowed) == nil, allowed)
      precondition(cards[1].answer(selected: [], values: [0: allowed, 1: "3"]) != nil, allowed)
    }
    let exact1200 = String(repeating: profession, count: 80)
    precondition(exact1200.count == 80 && exact1200.utf8.count == 1200)
    precondition(field.error(for: exact1200) == nil)
    precondition(cards[1].answer(selected: [], values: [0: exact1200, 1: "3"]) != nil)
    let over1200 = String(repeating: profession, count: 81)
    precondition(over1200.count == 81 && over1200.utf8.count == 1215)
    precondition(field.error(for: over1200) == "内容超过 1200 字节，请缩短")
    precondition(cards[1].answer(selected: [], values: [0: over1200, 1: "3"]) == nil)
    let exact240 = String(repeating: "a", count: 240)
    precondition(field.error(for: exact240) == nil)
    let over240 = String(repeating: "a", count: 241)
    precondition(field.error(for: over240) == "请缩短到 240 字以内")
    for rejected in [
      "\u{0000}", "\u{0007}", "\r", "\u{2028}", "\u{2029}", "\u{200B}", "\u{FEFF}", "\u{034F}",
      "\u{180E}", "\u{200E}", "\u{202A}", "\u{202E}", "\u{2066}", "\u{2069}", "\u{00AD}",
      "\u{2060}", "\u{200C}", "\u{200D}", "\u{200C}\u{200D}", "\u{FE0F}", "\u{0301}", "\u{3164}",
      "\u{200D}a", "a\u{200D}", "a\u{200D}\u{200D}b", "a \u{200D} b",
    ] {
      precondition(field.error(for: rejected) != nil, String(describing: rejected.unicodeScalars.map(\.value)))
      precondition(cards[1].answer(selected: [], values: [0: rejected, 1: "3"]) == nil)
    }
    let zwnjWord = "می\u{200C}خواهم"
    precondition(
      ReplyCard(
        reply(#""component":"Choice","title":"👩🏽‍💻 与 👨‍👩‍👧‍👦","items":["🏳️‍🌈 方案","\#(zwnjWord)"]"#))
        != nil)
    for badGlyph in ["\u{034F}", "\u{180E}", "\u{200B}", "\u{FEFF}", "\u{200C}", "\u{200D}"] {
      precondition(
        ReplyCard(reply(#""component":"Choice","title":"\#(badGlyph)","items":["甲","乙"]"#)) == nil)
    }
    for value in ["-3.2", "0", ".25", "10.00"] {
      precondition(cards[1].fields[1].error(for: value) == nil)
    }
    for number in ["", "NaN", "inf", "三", "3\nok", "1e9999", "0x1p3", "1e2"] {
      precondition(cards[1].answer(selected: [], values: [0: "验收", 1: number]) == nil)
    }
    precondition(cards[1].answer(selected: [], values: [0: "验收", 1: "3", 2: "其他"]) == nil)
    precondition(cards[1].answer(selected: [], values: [0: "验收", 1: "3"]) != nil)
    for invalid in [
      String(a.dropLast()), a + a, a + "说明",
      "引用" + a.replacingOccurrences(of: "可以先核对以下内容。\n", with: ""),
      b.replacingOccurrences(of: "主题", with: "项目名称"),
      a.replacingOccurrences(of: "1.0", with: "v0.9"),
      a.replacingOccurrences(of: "Choice", with: "Button"),
      a.replacingOccurrences(of: "sine.cards.v1", with: "other"),
      reply(samples[0] + #","action":"send""#),
      a.replacingOccurrences(of: "\"surfaceId\"", with: "\"sendDataModel\":true,\"surfaceId\""),
      String(repeating: "a", count: 16500) + b,
    ] { precondition(ReplyCard(invalid) == nil) }

    let model = SineSession(host, skillStore: nil)
    var calls = [String]()
    model.post = {
      calls.append(SineItem($0)["op"]); return true
    }
    model.online = true
    var snapshot = state
    var row: DeskObject = [
      "id": "ui-1", "role": "assistant", "state": "completed", "replyCard": true, "body": c,
      "owner": state["assistant"]!, "member": "antigravity", "model": "gemini-test",
    ]
    snapshot["rows"] = [row]
    model.setState(SineItem(snapshot))
    let source = CardSource(model, SineItem(row))!
    model.refreshDraft("已有草稿")
    precondition(!model.useCard(source, selected: [1], values: [:]) && model.draft == "已有草稿")
    model.refreshDraft("")
    model.editComposer("/ui")
    precondition(model.activeSkill == .ui && model.interceptSkill() && model.draft.contains("交互卡片"))
    model.refreshDraft("")
    precondition(model.useCard(source, selected: [2], values: [:]))
    precondition(model.draft.hasSuffix("重复派单") && !calls.contains("begin"))
    model.refreshDraft("")
    for key in ["partial", "stale", "localOnly"] {
      row[key] = true
      precondition(CardSource(model, SineItem(row)) == nil)
      row[key] = nil
    }
    row["body"] = a
    snapshot["rows"] = [row]
    model.setState(SineItem(snapshot))
    precondition(!model.useCard(source, selected: [0], values: [:]) && model.draft.isEmpty)
    precondition(model.replyToCard.isEmpty)
    let count = model.replyCache.parseCount
    for _ in 0..<30 { precondition(model.replyCache.entry(SineItem(row)).card != nil) }
    precondition(model.replyCache.parseCount == count + 1)
    var recorded = [SineItem]()
    func session(_ data: DeskObject) -> SineSession {
      let test = SineSession(host, skillStore: nil)
      test.post = { recorded.append(SineItem($0)); return true }
      test.online = true
      test.setState(SineItem(data))
      return test
    }
    let switcher = session(snapshot)
    let original = CardSource(switcher, SineItem(row))!
    switcher.chooseModel("codex:demo")
    precondition(!switcher.useCard(original, selected: [0], values: [:]))
    let rebound = CardSource(switcher, SineItem(row))!
    precondition(rebound.redirect && !switcher.useCard(rebound, selected: [0], values: [:]))
    precondition(switcher.useCard(rebound, selected: [0], values: [:], confirmed: true))
    precondition(!switcher.useCard(rebound, selected: [1], values: [:], confirmed: true))
    precondition(recorded.last?["replyToCard"] == rebound.message)
    switcher.sendMessage()
    precondition(recorded.last?["op"] == "begin" && recorded.last?.flag("preview") == true)
    precondition(recorded.last?["replyToCard"] == rebound.message)
    let editor = session(snapshot)
    precondition(editor.useCard(original, selected: [1], values: [:]))
    editor.chooseModel("codex:demo")
    editor.refreshDraft(editor.draft + "，补充说明")
    editor.sendMessage()
    precondition(recorded.last?["replyToCard"] == original.message && recorded.last?.flag("preview") == true)
    var prior = snapshot
    var previous = row
    previous["previousCard"] = true
    prior["rows"] = [previous]
    let history = session(prior)
    let past = CardSource(history, SineItem(previous))!
    precondition(!history.useCard(past, selected: [1], values: [:]))
    precondition(history.useCard(past, selected: [1], values: [:], confirmed: true))
    prior["archived"] = true
    precondition(CardSource(session(prior), SineItem(previous)) == nil)
    let same = session(snapshot)
    same.context.choices["direct"] = SineItem(["id":"keep"])
    same.show("recent")
    let posted = recorded.count
    same.select(same.state.id)
    precondition(!same.context.direct.empty && same.panel == nil && recorded.count == posted)
    let staged = session(snapshot)
    staged.show("goal")
    staged.stageGoal("保留我", actor:staged.assistant, checks:"验证", budget:"2")
    staged.select(staged.state.id)
    precondition(staged.staged?.text == "保留我" && !staged.isSwitching)
    // Item 1: quote only lines containing @, fullwidth ＠, 【Codex】 or 【Antigravity】 without pseudo-escaping @.
    var mentionSnap = snapshot
    let mentionChoice = reply(
      #""component":"Choice","title":"选择 @ops 方案","items":["联系 【codex】 和 ＠bob","普通方案"]"#
    )
    var mentionRow = row
    mentionRow["id"] = "ui-mention"
    mentionRow["name"] = "小弦"
    mentionRow["body"] = mentionChoice
    mentionSnap["rows"] = [mentionRow]
    let mentionSession = session(mentionSnap)
    let mentionSource = CardSource(mentionSession, SineItem(mentionRow))!
    precondition(mentionSession.useCard(mentionSource, selected: [0], values: [:]))
    precondition(
      mentionSession.draft == "> 回复「小弦」的「选择 @ops 方案」\n> 我选择的方案是「联系 【codex】 和 ＠bob」。")
    mentionSession.refreshDraft("")
    precondition(mentionSession.useCard(mentionSource, selected: [1], values: [:]))
    precondition(
      mentionSession.draft == "> 回复「小弦」的「选择 @ops 方案」\n我选择的方案是「普通方案」。")
    var taskMentionRow = mentionRow
    taskMentionRow["id"] = "ui-task-mention"
    taskMentionRow["body"] = reply(
      #""component":"Tasks","title":"选择验收项目","items":["检查 @ops","普通任务","同步 【Antigravity】"]"#
    )
    mentionSnap["rows"] = [taskMentionRow]
    mentionSession.setState(SineItem(mentionSnap))
    let taskMentionSource = CardSource(mentionSession, SineItem(taskMentionRow))!
    mentionSession.refreshDraft("")
    precondition(mentionSession.useCard(taskMentionSource, selected: [0, 1, 2], values: [:]))
    precondition(
      mentionSession.draft
        == "回复「小弦」的「选择验收项目」\n我选中的任务如下\n> • 检查 @ops\n• 普通任务\n> • 同步 【Antigravity】")
    var formMentionRow = mentionRow
    formMentionRow["id"] = "ui-form-mention"
    formMentionRow["body"] = b
    mentionSnap["rows"] = [formMentionRow]
    mentionSession.setState(SineItem(mentionSnap))
    let formMentionSource = CardSource(mentionSession, SineItem(formMentionRow))!
    mentionSession.refreshDraft("")
    precondition(
      mentionSession.useCard(formMentionSource, selected: [], values: [0: "@alice", 1: "2"]))
    precondition(
      mentionSession.draft
        == "回复「小弦」的「配置本轮验收」\n我填写的参数如下\n> • 项目名称  @alice\n• 测试轮数  2")
    precondition(
      SineSession.quoteCardDraft("> 回复「小弦」的「@a」") == "> 回复「小弦」的「@a」")
    // Item 2: card draft isolation across direct, group both, split, skills, /ui, and goal/recovery.
    let directCard = session(snapshot)
    let directSource = CardSource(directCard, SineItem(row))!
    precondition(directCard.useCard(directSource, selected: [0], values: [:]))
    directCard.refreshDraft("  " + directCard.draft + "  ")
    let spacedDirect = directCard.draft
    for blockedSkill in [BuiltInSkill.ui, .team, .goal, .context, .handoff, .pin, .compact, .fresh]
    {
      precondition(!directCard.openSkill(blockedSkill))
      precondition(
        directCard.draft == spacedDirect && directCard.replyToCard == directSource.message
          && directCard.notice == SineSession.cardDraftBusyMessage)
      directCard.notice = ""
    }
    precondition(!directCard.openSkill(.kb, clearDraft: true))
    precondition(directCard.draft == spacedDirect && directCard.replyToCard == directSource.message)
    directCard.notice = ""
    directCard.round("both")
    precondition(directCard.panel == nil && directCard.notice == SineSession.cardDraftBusyMessage)
    directCard.round("split")
    precondition(directCard.panel == nil)
    directCard.round("review", source: SineItem(row))
    precondition(directCard.panel == nil)
    let beforeBlocked = recorded.count
    directCard.begin(["mode": "split", "text": spacedDirect, "selected": ["codex"]])
    directCard.begin(["mode": "both", "text": spacedDirect, "selected": ["codex"]])
    directCard.begin(["mode": "goal", "goalAction": "set", "text": "新目标"])
    directCard.begin(["mode": "direct", "text": spacedDirect.trimmed])
    directCard.begin(["mode": "direct", "text": spacedDirect + "x"])
    precondition(
      recorded.count == beforeBlocked && directCard.nonce.isEmpty
        && directCard.draft == spacedDirect && directCard.replyToCard == directSource.message
        && directCard.message == SineSession.cardDraftBusyMessage)
    directCard.begin([
      "mode": "goal", "goalAction": "pause", "thread": "t", "goalKey": "k", "text": "",
    ])
    precondition(
      !directCard.nonce.isEmpty && recorded.last?["op"] == "begin"
        && recorded.last?.raw["replyToCard"] == nil)
    directCard.abandon()
    directCard.begin(["mode": "direct", "text": spacedDirect])
    precondition(
      recorded.last?["op"] == "begin" && recorded.last?["replyToCard"] == directSource.message
        && recorded.last?.flag("preview") == true && recorded.last?["text"] == spacedDirect)
    directCard.abandon()
    directCard.refreshDraft("/goal 尝试替换")
    directCard.sendMessage()
    precondition(
      directCard.panel == nil && directCard.replyToCard == directSource.message
        && directCard.notice == SineSession.cardDraftBusyMessage)
    var groupSnap = snapshot
    groupSnap["group"] = true
    let groupCard = session(groupSnap)
    let groupSource = CardSource(groupCard, SineItem(row))!
    precondition(groupCard.useCard(groupSource, selected: [0], values: [:]))
    groupCard.refreshDraft("  " + groupCard.draft + "  ")
    let spacedGroup = groupCard.draft
    groupCard.round("split")
    precondition(groupCard.panel == nil)
    groupCard.round("both", skill: .team)
    precondition(groupCard.panel == nil)
    groupCard.round("both")
    precondition(groupCard.panel?.id == "round" && groupCard.intent == "both")
    groupCard.roundSkill = .team
    groupCard.roundDraft = SineRoundDraft(
      room: groupCard.state.id, mode: "both", goal: spacedGroup, template: "", chair: "",
      thinking: "", selected: ["codex"], tasks: [:], sources: [:], routes: [:], efforts: [:])
    groupCard.stageRound()
    precondition(
      groupCard.staged == nil && groupCard.notice == SineSession.cardDraftBusyMessage)
    groupCard.panel = SinePanel(id: "goal")
    groupCard.stageGoal("目标", actor: "codex", checks: "无", budget: "")
    precondition(groupCard.staged == nil)
    groupCard.panel = SinePanel(id: "round")
    let groupBefore = recorded.count
    groupCard.begin(["mode": "split", "text": spacedGroup, "selected": ["codex"]])
    groupCard.begin(["mode": "both", "text": "改后的分工文案", "selected": ["codex"]])
    groupCard.begin(["mode": "both", "text": spacedGroup.trimmed, "selected": ["codex"]])
    precondition(
      recorded.count == groupBefore && groupCard.nonce.isEmpty
        && groupCard.draft == spacedGroup && groupCard.replyToCard == groupSource.message)
    groupCard.begin(["mode": "both", "text": spacedGroup, "selected": ["codex"]])
    precondition(
      recorded.last?["op"] == "begin" && recorded.last?["mode"] == "both"
        && recorded.last?["replyToCard"] == groupSource.message
        && recorded.last?.flag("preview") == true && recorded.last?["text"] == spacedGroup
        && recorded.last?.raw["requestCard"] == nil)
    // Item 4: same-topic reselect includes ready + empty id unsent drafts without affecting navigation or creation.
    var blankSnapshot = snapshot
    blankSnapshot["id"] = ""
    let blank = session(blankSnapshot)
    blank.show("goal")
    blank.stageGoal("保留空白草稿", actor: blank.assistant, checks: "验证", budget: "2")
    blank.context.choices["direct"] = SineItem(["id": "keep"])
    blank.show("recent")
    let blankFocus = blank.focus
    let blankPosted = recorded.count
    blank.select("")
    precondition(!blank.context.direct.empty && blank.staged?.text == "保留空白草稿")
    precondition(
      blank.panel == nil && !blank.isSwitching && blank.focus > blankFocus
        && recorded.count == blankPosted)
    blank.select("other")
    precondition(
      blank.isSwitching && recorded.last?["op"] == "select" && recorded.last?.id == "other")
    let blankCreate = session(blankSnapshot)
    blankCreate.createLocalTopic(["assistant": blankCreate.assistant])
    precondition(
      recorded.last?["op"] == "newTopic" && recorded.last?["origin"] == "")
    // Item 5: CardSource.identity binds only room, message and exact body UTF-8 bytes.
    let idCheck = session(snapshot)
    let idBase = CardSource(idCheck, SineItem(row))!
    idCheck.chooseModel("codex:demo")
    let idRoute = CardSource(idCheck, SineItem(row))!
    precondition(idBase.identity == idRoute.identity && idBase != idRoute)
    var idMeta = snapshot
    var idMetaRow = row
    idMetaRow["previousCard"] = true
    idMetaRow["owner"] = "other-owner"
    idMetaRow["member"] = "codex"
    idMetaRow["model"] = "other-model"
    idMeta["group"] = true
    idMeta["rows"] = [idMetaRow]
    idCheck.setState(SineItem(idMeta))
    let idMetaSource = CardSource(idCheck, SineItem(idMetaRow))!
    precondition(idBase.identity == idMetaSource.identity && idBase != idMetaSource)
    var idRoom = snapshot
    idRoom["id"] = "other-room"
    idCheck.setState(SineItem(idRoom))
    precondition(idBase.identity != CardSource(idCheck, SineItem(row))!.identity)
    var idMessage = row
    idMessage["id"] = "other-msg"
    idCheck.setState(SineItem(snapshot))
    precondition(idBase.identity != CardSource(idCheck, SineItem(idMessage))!.identity)
    var idBody = row
    idBody["body"] = a + " "
    precondition(idBase.identity != CardSource(idCheck, SineItem(idBody))!.identity)
    // Item 7: Token budget and iPhone adaptation stay allowed; credential/contact words stay blocked.
    for allowed in ["Token 预算", "token预算", "每轮 Token 预算", "Token budget", "iPhone 适配", "iPhone 16"]
    {
      precondition(!SineRules.isPrivateLabel(allowed), allowed)
      let form = b.replacingOccurrences(of: "主题", with: allowed)
      let parsed = cache.entry(SineItem(["id": "ok-" + allowed, "body": form]))
      precondition(!parsed.blocked && parsed.card != nil, allowed)
    }
    for blocked in [
      "token", "Token", "t-o-k-e-n", "t o k e n", "Ｔｏｋｅｎ", "Access Token", "access_token",
      "API Token 预算", "Auth-Token 预算", "Token 预算与 Token", "t-o-k-e-n 预算", "输入 Token",
      "Token 值", "phone", "Phone", "p_h_o_n_e", "p-h-o-n-e", "Ｐｈｏｎｅ", "Phone Number",
      "手机号", "手机", "PIN", "P-I-N", "ＰＩＮ", "OTP", "O-T-P", "ＯＴＰ",
    ] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
    }
    // Item 1 regression: built-in /pin and dependency pinning stay allowed; restored English credentials and strict PIN variants stay blocked.
    for allowed in ["内置技能 /pin", "使用 /pin 固定边界", "/pin", "pin 依赖版本", "是否 pin 依赖版本"] {
      precondition(!SineRules.isPrivateLabel(allowed), allowed)
      let form = b.replacingOccurrences(of: "主题", with: allowed)
      let parsed = cache.entry(SineItem(["id": "ok-" + allowed, "body": form]))
      precondition(!parsed.blocked && parsed.card != nil, allowed)
    }
    for blocked in [
      "email", "E-mail", "passphrase", "credential", "one-time code", "verification code",
      "recovery code", "backup code", "mnemonic", "seed phrase", "cvc", "C-V-C",
      "pin", "Pin", "PIN 依赖版本", "ｐｉｎ 依赖版本", "p-i-n 依赖版本",
      "pin 码", "/pin 码", "/pin 1234", "/PIN", "／pin", "api/pin", "pin 依赖版本与 PIN",
    ] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
      let form = b.replacingOccurrences(of: "主题", with: blocked)
      let parsed = cache.entry(SineItem(["id": "block-" + blocked, "body": form]))
      precondition(parsed.blocked && parsed.card == nil, blocked)
    }
    // Requirement 3 regression: avoid folded false positives while keeping strict short Latin & phone/privacy guards.
    for allowed in [
      "Step 2: Fast", "Option 2: False", "Stage 2 Fallback", "OpenCV C++", "OpenCV Version",
      "手机端适配方案",
    ] {
      precondition(!SineRules.isPrivateLabel(allowed), allowed)
      let form = b.replacingOccurrences(of: "主题", with: allowed)
      let parsed = cache.entry(SineItem(["id": "ok-r3-" + allowed, "body": form]))
      precondition(!parsed.blocked && parsed.card != nil, allowed)
    }
    let mobileIntroCard =
      "以下是手机端适配方案，请核对后选择。\n```a2ui\n"
      + #"{"version":"1.0","createSurface":{"surfaceId":"reply","catalogId":"sine.cards.v1","components":[{"id":"root","component":"Choice","title":"手机端适配方案","items":["Step 2: Fast","OpenCV C++"]}]}}"#
      + "\n```"
    let mobileParsed = cache.entry(SineItem(["id": "ok-mobile-intro", "body": mobileIntroCard]))
    precondition(!mobileParsed.blocked && mobileParsed.card != nil)
    for blocked in [
      "2FA", "２ＦＡ", "2-F-A", "2 F A", "2_F_A", "2.F.A", "2/F/A", "2·F·A", "2FA码", "12FA",
      "CVC", "ＣＶＣ", "C-V-C", "C V C", "C_V_C", "C.V.C", "C/V/C", "C·V·C", "CVC2", "3CVC",
      "CVV", "ＣＶＶ", "C-V-V", "C V V", "C_V_V", "C.V.V", "C/V/V", "C·V·V", "CVV2", "4CVV",
      "手机号", "请输入手机", "手 机", "手-机-端", "手机端与手机", "手机端号", "手机端码", "手机端尾号",
      "OTP", "O-T-P", "ＯＴＰ", "PIN", "P-I-N", "ＰＩＮ",
    ] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
      let form = b.replacingOccurrences(of: "主题", with: blocked)
      let parsed = cache.entry(SineItem(["id": "block-r3-" + blocked, "body": form]))
      precondition(parsed.blocked && parsed.card == nil, blocked)
    }
    // Diacritic and combining-mark folding in isPrivateLabel; keep strict safe exceptions.
    for blocked in [
      "Pásswörd", "Pa\u{0301}sswo\u{0308}rd", "Tókén", "To\u{0301}ken", "tòken 用量",
      "to\u{0301}ken 用量", "token\u{0301} 用量", "Token 预算与 tòken", "à token 预算",
      "a\u{0300} token 预算", "PÍN", "P\u{0301}IN", "P\u{0130}N", "pìn", "pi\u{0300}n",
      "/pìn", "/pi\u{0301}n", "pìn 依赖版本", "p\u{0301}in 依赖版本", "ÓTP", "o\u{0301}tp",
      "émáil", "e\u{0301}mail", "phóné", "pho\u{0301}ne", "pássphrásé", "passphra\u{0301}se",
      "crédéntíál", "crede\u{0301}ntial", "2fá", "2f\u{0301}a", "ĆVC", "c\u{0301}vc",
      "CVV\u{0301}", "手\u{0301}机端适配", "手机\u{0301}端适配",
    ] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
      let form = b.replacingOccurrences(of: "主题", with: blocked)
      let parsed = cache.entry(SineItem(["id": "block-diac-" + blocked, "body": form]))
      precondition(parsed.blocked && parsed.card == nil, blocked)
    }
    for allowed in [
      "Step 2: Fast", "OpenCV Version", "手机端适配", "/pin", "pin 依赖版本", "token 用量",
      "每轮 Token 预算",
    ] {
      precondition(!SineRules.isPrivateLabel(allowed), allowed)
    }
    // ZWJ/ZWNJ and space bypass guards for token, /pin and mobile exceptions; keep legit emojis allowed.
    for blocked in [
      "API\u{200D}Token 预算", "Auth\u{200C}Token limit", "API \u{200D} Token 预算",
      "API\u{3000}Token 预算", "API\u{00A0}Token 预算", "token\u{200D}预算",
      "/pin\u{200D}1234", "/pin\u{200C}1234", "/pin\u{3000}1234", "/pin\u{00A0}1234",
      "/pin\u{200D}code", "api\u{200D}/pin", "api\u{200C}/pin", "api\u{200D}pin 依赖版本",
      "手机端\u{200D}号", "手机端\u{200C}尾号", "手机端 尾号", "手机端\u{3000}尾号",
      "手机端\u{00A0}号", "手机\u{200D}端适配方案",
    ] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
      let form = b.replacingOccurrences(of: "主题", with: blocked)
      let parsed = cache.entry(SineItem(["id": "block-zwj-" + blocked, "body": form]))
      if blocked == "API \u{200D} Token 预算" {
        precondition(parsed.card == nil, blocked)
      } else {
        precondition(parsed.blocked && parsed.card == nil, blocked)
      }
    }
    for allowed in [
      "token 预算", "/pin", "手机端适配方案", "Step 2: Fast", "OpenCV Version",
      "👩🏽‍💻 Token 预算", "👨‍👩‍👧‍👦 /pin", "手机端适配方案 🏳️‍🌈", "می\u{200C}خواهم",
      "می\u{200C}خواهم Token 预算",
    ] {
      precondition(!SineRules.isPrivateLabel(allowed), allowed)
      let form = b.replacingOccurrences(of: "主题", with: allowed)
      let parsed = cache.entry(SineItem(["id": "ok-zwj-" + allowed, "body": form]))
      precondition(!parsed.blocked && parsed.card != nil, allowed)
    }
    // Connectors inside private words and invisible format/combining separators stay blocked.
    for blocked in [
      "手\u{200D}机端适配方案", "手\u{200C}机端适配方案", "手机\u{200C}端适配方案",
      "t\u{200D}o\u{200C}k\u{200D}e\u{200C}n 预算", "p\u{200D}i\u{200C}n 依赖版本",
    ] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
      let form = b.replacingOccurrences(of: "主题", with: blocked)
      let parsed = cache.entry(SineItem(["id": "block-inner-zwj-" + blocked, "body": form]))
      precondition(parsed.blocked && parsed.card == nil, blocked)
    }
    for blocked in ["API\u{034F}Token 预算", "手机\u{034F}端适配方案", "API\u{180E}Token 预算"] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
    }
    // Requirement 1 regression: high-confidence English compound and plural fields stay blocked; safe terms stay allowed.
    for blocked in [
      "phoneNumber", "mobilePhone", "cellPhone", "authToken", "apiToken", "sessionToken",
      "csrfToken", "accessToken", "pinCode", "otpCode", "2faCode", "cardCVV", "cardCVC",
      "API Tokens", "Tokens", "Phones", "PINs", "OTPs", "CVCs", "CVVs", "phoneNumbers",
      "mobile_phone", "cell-phone", "auth_tokens", "session_token", "csrf-token",
      "pin_code", "otp_code", "2fa_code", "card_cvv", "card_cvc",
      "API\u{034F}Tokens", "ph\u{0301}one\u{200D}Number", "t\u{200D}o\u{200D}k\u{200D}e\u{200D}n\u{200D}s",
      "card\u{0301}CVV", "2\u{200D}fa\u{0301}Code", "P\u{0130}NCode", "cell\u{200C}Phones",
    ] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
      let form = b.replacingOccurrences(of: "主题", with: blocked)
      let parsed = cache.entry(SineItem(["id": "block-r1-" + blocked, "body": form]))
      if blocked == "API\u{034F}Tokens" {
        precondition(ReplyCard(form) == nil && parsed.card == nil, blocked)
      } else {
        precondition(parsed.blocked && parsed.card == nil, blocked)
      }
    }
    for allowed in [
      "OpenCV C++", "OpenCV Version", "Step 2: Fast", "手机端适配", "每轮 Token 预算",
      "/pin", "pin 依赖", "iPhones", "headphones", "Token 预算",
    ] {
      precondition(!SineRules.isPrivateLabel(allowed), allowed)
      let form = b.replacingOccurrences(of: "主题", with: allowed)
      let parsed = cache.entry(SineItem(["id": "ok-r1-" + allowed, "body": form]))
      precondition(!parsed.blocked && parsed.card != nil, allowed)
    }
    // Requirement 4 regression: openContext and useCard are mutually exclusive across direct and group chats without polluting state.
    let directCtx = session(snapshot)
    let directCtxSource = CardSource(directCtx, SineItem(row))!
    precondition(directCtx.useCard(directCtxSource, selected: [0], values: [:]))
    let ctxCountBefore = recorded.count
    directCtx.openContext()
    directCtx.openContext(owner: "codex")
    directCtx.show("context")
    precondition(
      directCtx.panel == nil && directCtx.notice == SineSession.cardDraftBusyMessage
        && !recorded[ctxCountBefore...].contains { $0["op"] == "context" })
    directCtx.context.choices["direct"] = SineItem(["mode": "empty"])
    directCtx.begin(["mode": "direct", "text": directCtx.draft])
    precondition(
      directCtx.nonce.isEmpty && !recorded[ctxCountBefore...].contains { $0["op"] == "begin" })
    let directConflict = session(snapshot)
    let directConflictSource = CardSource(directConflict, SineItem(row))!
    directConflict.context.choices["codex"] = SineItem(["items": [["id": "s1"]]])
    precondition(directConflict.cardBlockReason == "请先核对或取消本轮交接")
    precondition(!directConflict.useCard(directConflictSource, selected: [0], values: [:]))
    precondition(directConflict.draft.isEmpty && directConflict.replyToCard.isEmpty)
    directConflict.context.choices.removeAll()
    directConflict.context.choices["direct"] = SineItem(["items": [["id": "s1"]]])
    directConflict.openContext(owner: "codex")
    precondition(
      directConflict.panel == nil && directConflict.context.slot == "direct"
        && directConflict.context.direct.items("items").count == 1)
    let groupCtx = session(groupSnap)
    let groupCtxSource = CardSource(groupCtx, SineItem(row))!
    groupCtx.context.choices["codex"] = SineItem(["items": [["id": "s1"]]])
    precondition(groupCtx.cardBlockReason == "请先核对或取消本轮交接")
    precondition(!groupCtx.useCard(groupCtxSource, selected: [0], values: [:]))
    precondition(groupCtx.draft.isEmpty && groupCtx.replyToCard.isEmpty)
    groupCtx.context.choices.removeAll()
    precondition(groupCtx.useCard(groupCtxSource, selected: [0], values: [:]))
    groupCtx.panel = SinePanel(id: "round")
    groupCtx.context.slot = "keep-slot"
    groupCtx.context.query = ["keep": "1"]
    let groupCtxBefore = recorded.count
    groupCtx.openContext(owner: "codex")
    precondition(
      groupCtx.panel?.id == "round" && groupCtx.context.slot == "keep-slot"
        && groupCtx.context.query["keep"] as? String == "1"
        && !recorded[groupCtxBefore...].contains { $0["op"] == "context" })
    groupCtx.context.choices["codex"] = SineItem(["items": [["id": "s1"]]])
    groupCtx.begin(["mode": "both", "text": groupCtx.draft, "selected": ["codex"]])
    precondition(
      groupCtx.nonce.isEmpty && !recorded[groupCtxBefore...].contains { $0["op"] == "begin" })
    // Early guards prevent openContext from polluting context/message while switching or editing archive.
    let guardedCtx = session(snapshot)
    guardedCtx.context.slot = "saved-slot"
    guardedCtx.context.query = ["saved": "yes"]
    guardedCtx.context.choices["codex"] = SineItem(["items": [["id": "keep"]]])
    guardedCtx.message = "keep-message"
    guardedCtx.panel = SinePanel(id: "archive")
    guardedCtx.archiveDirty = true
    let archiveCtxBefore = recorded.count
    guardedCtx.openContext(owner: "codex")
    precondition(
      guardedCtx.panel?.id == "archive" && !guardedCtx.archiveClosePrompt
        && guardedCtx.context.slot == "saved-slot"
        && guardedCtx.context.query["saved"] as? String == "yes"
        && guardedCtx.context.choices["codex"]?.items("items").count == 1
        && guardedCtx.message == "keep-message"
        && !recorded[archiveCtxBefore...].contains { $0["op"] == "context" })
    guardedCtx.archiveDirty = false
    guardedCtx.panel = nil
    guardedCtx.select("other")
    precondition(guardedCtx.isSwitching)
    let switchCtxBefore = recorded.count
    guardedCtx.openContext(owner: "codex")
    precondition(
      guardedCtx.panel == nil && guardedCtx.context.slot == "saved-slot"
        && guardedCtx.context.query["saved"] as? String == "yes"
        && guardedCtx.context.choices["codex"]?.items("items").count == 1
        && guardedCtx.message == "keep-message"
        && !recorded[switchCtxBefore...].contains { $0["op"] == "context" })
    // Requirement 5 regression: card intent false positives and true positives in Swift.
    precondition(!SineRules.requestsCardPrompt("请用交互卡片呈现的原理是什么"))
    precondition(!SineRules.requestsCardPrompt("请用交互卡片呈现，不要用卡片"))
    precondition(SineRules.requestsCardPrompt("请用交互卡片呈现三种选项"))
    precondition(SineRules.requestsCardPrompt("请用交互卡片呈现 三种方案"))
    precondition(SineRules.requestsCardPrompt("请用交互卡片呈现"))
    precondition(SineRules.requestsCardPrompt("请用交互卡片呈现三种选项，不要包含密码字段"))
    // Scalar newline splitting in isBlockedCardText aligns LF, CRLF and CR with JS.
    for sep in ["\n", "\r\n", "\r"] {
      let okNote = "请用交互卡片呈现三种选项" + sep + "不要说明原理"
      let okField = "请用交互卡片呈现" + sep + "不要包含密码字段"
      precondition(!SineRules.isBlockedCardText(okNote), okNote)
      precondition(SineRules.requestsCardPrompt(okNote), okNote)
      precondition(!SineRules.isBlockedCardText(okField), okField)
      precondition(SineRules.requestsCardPrompt(okField), okField)
      let badNeg = "请用交互卡片呈现三种选项" + sep + "不要用卡片"
      let badMeta = "请用交互卡片呈现的原理" + sep + "三种选项"
      precondition(SineRules.isBlockedCardText(badNeg), badNeg)
      precondition(!SineRules.requestsCardPrompt(badNeg), badNeg)
      precondition(SineRules.isBlockedCardText(badMeta), badMeta)
      precondition(!SineRules.requestsCardPrompt(badMeta), badMeta)
    }
    precondition(SineRules.isBlockedCardText("，\n请用交互卡片呈现"))
    let intentCheck = session(snapshot)
    for (prompt, expected) in [
      ("请用交互卡片呈现的原理是什么", false),
      ("请用交互卡片呈现，不要用卡片", false),
      ("请用交互卡片呈现三种选项", true),
    ] {
      intentCheck.refreshDraft(prompt)
      intentCheck.begin(["mode": "direct", "text": prompt])
      precondition(recorded.last?.flag("requestCard") == expected, prompt)
      if !expected { precondition(recorded.last?.raw["requestCard"] == nil, prompt) }
      intentCheck.abandon()
    }
    // Item 4 regression: detachCardDraft honors editability guards, preserves text, rotates revision and never sends.
    let detach = session(snapshot)
    let detachSource = CardSource(detach, SineItem(row))!
    precondition(detach.useCard(detachSource, selected: [0], values: [:]))
    let detachText = detach.draft
    let detachRev = detach.draftRevision
    detach.online = false
    precondition(!detach.detachCardDraft() && detach.replyToCard == detachSource.message)
    detach.online = true
    detach.nonce = "sending"
    precondition(!detach.detachCardDraft() && detach.replyToCard == detachSource.message)
    detach.nonce = ""
    var readonlySnap = snapshot
    readonlySnap["readonly"] = true
    let readonlyCard = session(readonlySnap)
    readonlyCard.replyToCard = detachSource.message
    precondition(!readonlyCard.detachCardDraft() && readonlyCard.replyToCard == detachSource.message)
    let conflictCard = session(snapshot)
    let conflictSource = CardSource(conflictCard, SineItem(row))!
    precondition(conflictCard.useCard(conflictSource, selected: [0], values: [:]))
    conflictCard.disconnect()
    conflictCard.online = true
    var conflictServer = snapshot
    conflictServer["draft"] = "远端冲突稿"
    conflictServer["draftRevision"] = "rev-other"
    conflictServer["replyToCard"] = conflictSource.message
    conflictCard.setState(SineItem(conflictServer))
    let conflictBefore = recorded.count
    precondition(
      conflictCard.hasCurrentOfflineConflict && !conflictCard.detachCardDraft()
        && conflictCard.replyToCard == conflictSource.message && recorded.count == conflictBefore)
    let detachBefore = recorded.count
    precondition(detach.detachCardDraft())
    precondition(
      detach.replyToCard.isEmpty && detach.draft == detachText && detach.draftRevision != detachRev
        && recorded.count == detachBefore + 1 && recorded.last?["op"] == "draft"
        && recorded.last?.raw["replyToCard"] == nil && recorded.last?["text"] == detachText)
    detach.sendMessage()
    precondition(
      recorded.last?["op"] == "begin" && recorded.last?.raw["replyToCard"] == nil
        && recorded.last?["mode"] == "direct")
    // Shared rules.json vectors for compound credentials/codes/contact, Hangul fillers, Korean, emojis and Token quota.
    precondition(!SineRules.shared.privateLabelExamples.isEmpty)
    for (label, expected) in SineRules.shared.privateLabelExamples {
      precondition(SineRules.isPrivateLabel(label) == expected, label)
    }
    for blocked in ["githubToken", "userPin", "homePhone", "密·码"] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
    }
    // Compound boundaries avoid false positives like capital key / pinCodec while keeping strict card-label pin/token guards.
    for blocked in [
      "pin codec", "valid token budget", "invalid token count",
      "pin code", "pinCode", "idToken", "userIdToken", "myPinCode", "myBankPin",
      "pinCodeString", "银行卡", "银行卡号",
    ] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
    }
    for allowed in ["capital key", "pinCodec", "pinCodecs", "/pin codec", "Σ Token 预算"] {
      precondition(!SineRules.isPrivateLabel(allowed), allowed)
    }
    for blocked in [
      "\u{017F}msOtp", "\u{017F}essionToken", "idToken\u{017F}", "手\u{09F4}机", "p\u{09F4}i\u{09F4}n",
      "j/w/t/T/o/k/e/n", "j|w|t|T|o|k|e|n", "i/d/T/o/k/e/n", "s/m/s/O/t/p",
      "w/o/r/k/P/h/o/n/e", "b/a/n/k/P/i/n", "p/i/n/C/o/d/e",
      "pin\u{0301} 依赖", "/pin\n1234", "/pin\u{00A0}CODE", "Σ pin", "token s", "token s 预算",
      "Token 预算与 pin",
    ] {
      precondition(SineRules.isPrivateLabel(blocked), blocked)
    }
    for badLabel in [
      "a\u{3164}b", "a\u{115F}b", "a\u{1160}b", "a\u{FFA0}b", "密\u{3164}码",
      "\u{115F}", "\u{1160}", "\u{FFA0}", "a\u{FE0F}", " \u{FE0F}", "❤️\u{FE0F}", "\u{200D}\u{FE0F}",
    ] {
      precondition(field.error(for: badLabel) != nil, badLabel)
      precondition(
        ReplyCard(reply(#""component":"Choice","title":"\#(badLabel)","items":["甲","乙"]"#)) == nil,
        badLabel)
    }
    for badIntro in ["\u{3164}", "\u{115F}", "\u{202E}说明", "a\u{3164}b", "a\u{FE0F}"] {
      let sample = badIntro + "\n```a2ui\n"
        + #"{"version":"1.0","createSurface":{"surfaceId":"reply","catalogId":"sine.cards.v1","components":[{"id":"root","#
        + samples[0] + "}]}}\n```"
      precondition(ReplyCard(sample) == nil, badIntro)
    }
    for goodLabel in ["한글 제목", "안녕하세요", "❤️", "1️⃣", "👩🏽‍💻", "👨‍⚖️", "🏳️‍🌈", "می\u{200C}خواهم"] {
      precondition(field.error(for: goodLabel) == nil, goodLabel)
      precondition(
        ReplyCard(reply(#""component":"Choice","title":"\#(goodLabel)","items":["甲","乙"]"#)) != nil,
        goodLabel)
    }
    print("PASS source routing, privacy, cache, history, staged goal and same-topic handoff")
    print("PASS A2UI 1.0 choice, form, tasks, invalid envelopes, stale response, draft isolation")
  }

  static func checkSine0152Regressions(_ host: Workbench, state: DeskObject) {
    let roomID = state["id"] as! String
    let assistant = state["assistant"] as! String
    let profA = UUID().uuidString.lowercased()
    let profB = UUID().uuidString.lowercased()
    let deletedProf = UUID().uuidString.lowercased()
    let models: [DeskObject] = [
      [
        "id": "codex:demo", "member": "codex", "model": "demo", "name": "Codex",
        "service": "Codex", "levels": [["id": "high", "name": "高"]],
      ],
      [
        "id": "api:\(profA)/demo", "member": "api", "model": "\(profA)/demo",
        "name": "demo", "service": "华东网关",
        "endpoint": "https://user:pass@east.example:8443/v1?api_key=sk-eastsecret123",
      ],
      [
        "id": "api:\(profB)/demo", "member": "api", "model": "\(profB)/demo",
        "name": "demo", "service": "华北网关",
        "endpoint": "https://north.example/v1?token=sk-northsecret456",
      ],
    ]
    var cardARow: DeskObject = [
      "id": "card-a", "role": "assistant", "state": "completed", "replyCard": true,
      "previousCard": true, "body": reply(samples[0]), "name": "小弦",
      "owner": assistant, "member": "api", "model": "\(profA)/demo",
    ]
    let cardBRow: DeskObject = [
      "id": "card-b", "role": "assistant", "state": "completed", "replyCard": true,
      "body": reply(samples[1]), "name": "小弦",
      "owner": assistant, "member": "api", "model": "\(profB)/demo",
    ]
    var seed = state
    seed["draft"] = ""
    seed["activity"] = "idle"
    seed["models"] = models
    seed["route"] = ["member": "api", "model": "\(profB)/demo"] as DeskObject
    seed["rows"] = [cardARow, cardBRow]
    seed["book"] = ["name": "发布流程", "steps": ["检查", "验收"], "acceptance": "通过"] as DeskObject
    seed["bookVersion"] = "bv1"
    seed["checked"] = [Int]()
    seed["rooms"] = [
      ["id": roomID, "title": "原名称", "state": "idle", "assistant": assistant] as DeskObject,
      ["id": "room-b", "title": "另一房间", "state": "idle", "assistant": assistant] as DeskObject,
    ]
    seed["contacts"] = [
      ["id": "person:" + assistant, "assistant": assistant, "name": "小弦", "section": "原区"]
        as DeskObject
    ]

    let m = SineSession(host, skillStore: nil)
    var calls = [SineItem]()
    m.post = {
      calls.append(SineItem($0))
      return true
    }
    m.online = true
    m.setState(SineItem(seed))
    let srcA = CardSource(m, SineItem(cardARow))!
    let srcB = CardSource(m, SineItem(cardBRow))!
    let idA = srcA.identity
    let idB = srcB.identity

    // 1. Multi-card concurrent protection via editing IPC, zero form value leakage, blocker cancels dialog.
    let editStart = calls.count
    m.setCardSelected(srcA, selected: [0])
    precondition(m.hasActiveCardEdits(in: roomID))
    precondition(
      calls.count == editStart + 1 && calls.last?["op"] == "editing"
        && calls.last?.id == roomID && calls.last?.flag("active") == true
        && Set(calls.last!.raw.keys) == Set(["op", "id", "active"]))
    m.setCardFieldValue(srcB, index: 0, value: "不可外泄的表单值")
    precondition(calls.count == editStart + 1)
    precondition(!calls.dropFirst(editStart).contains { "\($0.raw)".contains("不可外泄的表单值") })
    m.clearCardDraft(idA)
    precondition(m.hasActiveCardEdits(in: roomID) && calls.count == editStart + 1)
    m.setCardSelected(srcA, selected: [0])
    m.setCardConfirming(srcA, active: true)
    precondition(m.cardDraft(for: idA).confirmingSource == srcA)
    // Action blocker (non-empty draft) cancels open card confirmation dialog without dropping choices.
    m.refreshDraft("临时草稿")
    precondition(m.cardBlockReason != nil && m.cardDraft(for: idA).confirmingSource == nil)
    precondition(m.cardDraft(for: idA).selected == [0])
    precondition(m.cardDraft(for: idB).values[0] == "不可外泄的表单值")
    m.refreshDraft("")
    m.clearCardDraft(idB)
    precondition(m.hasActiveCardEdits(in: roomID))
    precondition(m.useCard(srcA, selected: [0], values: [:], confirmed: true))
    precondition(!m.hasActiveCardEdits(in: roomID))
    precondition(calls.last?["op"] == "editing" && calls.last?.flag("active") == false)
    m.refreshDraft("")
    // Editing issue only resets matching room.
    m.setCardSelected(srcA, selected: [1])
    let afterReselect = calls.count
    m.receive("issue", ["op": "editing", "id": "other-room", "text": "忽略"])
    m.setCardFieldValue(srcB, index: 0, value: "继续")
    precondition(calls.count == afterReselect)
    m.receive("issue", ["op": "editing", "id": roomID, "text": "重置"])
    m.setCardSelected(srcA, selected: [0])
    precondition(calls.count == afterReselect + 1 && calls.last?.flag("active") == true)
    // Disconnect keeps card draft input, clears confirming, blocks edits until first valid ready snapshot.
    m.setCardConfirming(srcA, active: true)
    precondition(m.cardDraft(for: idA).confirmingSource == srcA)
    m.disconnect()
    precondition(m.isAwaitingReconnectState && !m.cardSlice.isEditable)
    precondition(m.cardDraft(for: idA).confirmingSource == nil)
    precondition(m.cardDraft(for: idA).selected == [0])
    precondition(!m.canToggleSteps && !m.toggleStep(roomID: roomID, index: 0, on: true, bookVersion: "bv1"))
    m.online = true
    var unready = seed
    unready["ready"] = false
    m.setState(SineItem(unready))
    precondition(m.isAwaitingReconnectState && !m.cardSlice.isEditable && !m.canToggleSteps)
    m.setState(SineItem(seed))
    precondition(!m.isAwaitingReconnectState && m.cardSlice.isEditable && m.canToggleSteps)
    precondition(m.toggleStep(roomID: roomID, index: 0, on: true, bookVersion: "bv1"))
    precondition(!m.toggleStep(roomID: roomID, index: 0, on: true, bookVersion: "stale"))
    precondition(!m.toggleStep(roomID: roomID, index: 9, on: true, bookVersion: "bv1"))
    // Changed body prunes stale card draft; room switch & lock release card drafts and close room panels.
    cardARow["body"] = reply(samples[2])
    var changedBody = seed
    changedBody["rows"] = [cardARow, cardBRow]
    m.setState(SineItem(changedBody))
    precondition(m.cardDraft(for: idA).isEmpty && m.cardDraft(for: idB).values[0] == "继续")
    m.clearCardDraft(idB)
    precondition(!m.hasActiveCardEdits(in: roomID))
    for panelID in ["steps", "repair", "tasks"] {
      m.show(panelID)
      precondition(m.panel?.id == panelID)
      precondition(calls.last?["op"] == "editing" && calls.last?.flag("active") == true)
      m.recoverySource = SineItem(["id": "rec"])
      var lockedSeed = changedBody
      lockedSeed["archived"] = true
      m.setState(SineItem(lockedSeed))
      precondition(m.panel == nil && m.recoverySource.empty && !m.hasActiveCardEdits(in: roomID))
      precondition(calls.last?["op"] == "editing" && calls.last?.flag("active") == false)
      m.setState(SineItem(changedBody))
    }
    var switched = changedBody
    switched["id"] = "room-b"
    m.setCardFieldValue(srcB, index: 0, value: "切走释放")
    m.show("repair")
    m.setState(SineItem(switched))
    precondition(m.panel == nil && !m.hasActiveCardEdits(in: roomID))
    m.setState(SineItem(seed))

    // 2. Rename & section validation, archived/readonly rename block, receipts & draft survival.
    let okTitle = String(repeating: "🌊", count: 50)
    precondition(RenamePanel.acceptsTitle(okTitle))
    precondition(SineSession.sectionValidationError("") == nil)
    precondition(SineSession.sectionValidationError(String(repeating: "🌊", count: 12)) == nil)
    for bad in [
      "   ", "\u{3164}", "a\u{3164}b", "a\u{115F}b", "a\u{1160}b", "a\u{FFA0}b",
      "\u{200B}", "\u{034F}", "\u{180E}", "\u{2060}", "\u{FEFF}", "\u{00AD}",
      "\u{200E}a", "a\u{200F}", "\u{202A}a", "\u{202E}a", "\u{2066}a", "\u{2069}a",
      "\u{061C}a", "a\u{2028}b", "a\u{2029}b", "a\nb", "a\rb", "a\tb", "a\0b",
      "a\u{0007}b", "a\u{0085}b", "\u{200D}", "a\u{200D}", "a\u{200D}\u{200D}b",
      "\u{FE0F}", "a\u{FE0F}", "❤️\u{FE0F}", "\u{0301}",
    ] {
      precondition(RenamePanel.validationError(bad) != nil, bad)
      precondition(SineSession.sectionValidationError(bad) != nil, bad)
    }
    precondition(RenamePanel.validationError("") != nil)
    precondition(RenamePanel.validationError(okTitle + "字") != nil)
    precondition(SineSession.sectionValidationError(String(repeating: "🌊", count: 12) + "字") != nil)
    precondition(SineSession.sectionValidationError("置顶") != nil)
    // Archived & readonly rename rejected (real directory state, non-current room, and stale selectedRoom).
    var archivedState = seed
    archivedState["archived"] = true
    archivedState["rooms"] = [
      ["id": roomID, "title": "原名称", "state": "idle", "assistant": assistant, "archived": true]
        as DeskObject,
      ["id": "room-b", "title": "另一房间", "state": "idle", "assistant": assistant] as DeskObject,
    ]
    m.setState(SineItem(archivedState))
    m.selectedRoom = SineItem(["id": roomID, "title": "原名称", "archived": true])
    m.show("rename")
    precondition(m.panel == nil && !m.send("rename", ["id": roomID, "title": "不应改名"]))
    var readonlyState = seed
    readonlyState["readonly"] = true
    readonlyState["rooms"] = [
      ["id": roomID, "title": "原名称", "state": "idle", "assistant": assistant, "readonly": true]
        as DeskObject,
      ["id": "room-b", "title": "另一房间", "state": "idle", "assistant": assistant] as DeskObject,
    ]
    m.setState(SineItem(readonlyState))
    m.selectedRoom = SineItem(["id": roomID, "title": "原名称", "readonly": true])
    m.show("rename")
    precondition(m.panel == nil && !m.send("rename", ["id": roomID, "title": "不应改名"]))
    var otherLocked = seed
    otherLocked["rooms"] = [
      ["id": roomID, "title": "原名称", "state": "idle", "assistant": assistant] as DeskObject,
      ["id": "room-b", "title": "另一房间", "state": "idle", "assistant": assistant, "archived": true]
        as DeskObject,
    ]
    m.setState(SineItem(otherLocked))
    m.selectedRoom = SineItem(["id": "room-b", "title": "另一房间", "archived": true])
    m.show("rename")
    precondition(m.panel == nil && !m.send("rename", ["id": "room-b", "title": "不应改名"]))
    otherLocked["rooms"] = [
      ["id": roomID, "title": "原名称", "state": "idle", "assistant": assistant] as DeskObject,
      ["id": "room-b", "title": "另一房间", "state": "idle", "assistant": assistant, "readonly": true]
        as DeskObject,
    ]
    m.setState(SineItem(otherLocked))
    m.selectedRoom = SineItem(["id": "room-b", "title": "另一房间", "readonly": true])
    m.show("rename")
    precondition(m.panel == nil && !m.send("rename", ["id": "room-b", "title": "不应改名"]))
    // Stale selectedRoom marked archived/readonly also fails closed against editable directory state.
    m.setState(SineItem(seed))
    m.selectedRoom = SineItem(["id": roomID, "title": "原名称", "archived": true])
    m.show("rename")
    precondition(m.panel == nil && !m.send("rename", ["id": roomID, "title": "不应改名"]))
    m.selectedRoom = SineItem(["id": roomID, "title": "原名称", "readonly": true])
    m.show("rename")
    precondition(m.panel == nil && !m.send("rename", ["id": roomID, "title": "不应改名"]))
    // Rename receipt, failure preservation, disconnect preservation and late receipt isolation.
    let editableRoom = SineItem(["id": roomID, "title": "原名称"])
    m.selectedRoom = editableRoom
    m.show("rename")
    precondition(m.panel?.id == "rename")
    precondition(!m.send("rename", ["id": "wrong-room", "title": "错房"]))
    m.saveRenameDraft("新名称", for: roomID)
    precondition(m.send("rename", ["id": roomID, "title": "新名称"]))
    let renameReq = calls.last!["requestId"]
    precondition(m.isCreating && UUID(uuidString: renameReq) != nil)
    m.receive("saved", ["op": "rename", "id": roomID, "requestId": "wrong"])
    precondition(m.panel?.id == "rename")
    m.receive("issue", ["op": "rename", "id": roomID, "requestId": renameReq, "text": "拒绝改名"])
    precondition(m.panel?.id == "rename" && !m.isCreating)
    precondition(m.initialRenameDraft(for: editableRoom) == "新名称")
    m.disconnect()
    precondition(m.panel == nil && m.initialRenameDraft(for: editableRoom) == "新名称")
    m.online = true
    m.setState(SineItem(seed))
    m.selectedRoom = editableRoom
    m.show("rename")
    precondition(m.send("rename", ["id": roomID, "title": "新名称"]))
    let renameReq2 = calls.last!["requestId"]
    // Late receipt after switching to section form must not close section form.
    let contact = m.contacts[0]
    m.editSection(contact)
    m.saveSectionDraft("新分区", for: contact.id)
    m.receive("saved", ["op": "rename", "id": roomID, "requestId": renameReq2])
    precondition(m.panel?.id == "section" && m.initialSectionDraft(for: contact) == "新分区")
    precondition(m.send("contact", ["contact": contact.id, "key": "section", "value": "新分区"]))
    let secReq = calls.last!["requestId"]
    m.receive("issue", ["op": "contact", "requestId": secReq, "text": "拒绝分区"])
    precondition(m.panel?.id == "section" && m.initialSectionDraft(for: contact) == "新分区")
    precondition(m.send("contact", ["contact": contact.id, "key": "section", "value": "新分区"]))
    m.receive("saved", ["op": "contact", "id": contact.id, "requestId": calls.last!["requestId"]])
    precondition(m.panel == nil && m.initialSectionDraft(for: contact) == "原区")
    m.show("rename")
    precondition(m.send("rename", ["id": roomID, "title": "最终名称"]))
    m.receive("saved", ["op": "rename", "id": roomID, "requestId": calls.last!["requestId"]])
    precondition(m.panel == nil && m.initialRenameDraft(for: editableRoom) == "原名称")

    // 2b. NewGroupPanel name validation (60 UTF-16 max, ZWJ/ZWNJ allowed, forbidden controls rejected).
    let okGroupName = String(repeating: "🌊", count: 30)
    precondition(NewGroupPanel.acceptsName(okGroupName))
    for goodGroup in [
      "设计组", "👩🏽‍💻 开发组", "👨‍👩‍👧‍👦 家庭", "🏳️‍🌈 讨论", "می\u{200C}خواهم",
      "👨‍⚖️", "بِ\u{200C}خوبی", "café", "a\u{0301}b", "1️⃣",
    ] {
      precondition(NewGroupPanel.acceptsName(goodGroup), goodGroup)
      precondition(NewGroupPanel.validationError(goodGroup) == nil, goodGroup)
    }
    for badGroup in [
      "", "   ", okGroupName + "字", "\u{3164}", "a\u{3164}b", "a\u{200B}b",
      "a\u{202E}b", "a\nb", "a\rb", "a\tb", "a\0b", "\u{200D}", "a\u{200D}",
      "❤️\u{FE0F}", "\u{0301}",
      "小\u{200D}弦", "小\u{200C}弦", "a\u{200D}b", "a\u{200C}b", "小\u{0301}\u{200D}弦",
      "a\u{0301}\u{200D}b", "한\u{200D}글", "می\u{200D}خواهم", "👨\u{200C}👩", "۱\u{200C}۲",
      "👩🏽‍💻 小\u{200D}弦",
    ] {
      precondition(!NewGroupPanel.acceptsName(badGroup), badGroup)
      precondition(NewGroupPanel.validationError(badGroup) != nil, badGroup)
    }

    // 2c. 100 UTF-16 manual title round-trips into RenamePanel without truncation to 64.
    let title100 = String(repeating: "🌊", count: 50)
    precondition(title100.utf16.count == 100 && RenamePanel.acceptsTitle(title100))
    precondition(!RenamePanel.acceptsTitle(title100 + "字"))
    let title100Item = SineItem(["id": roomID, "title": title100])
    var title100Seed = seed
    title100Seed["title"] = title100
    title100Seed["rooms"] = [
      ["id": roomID, "title": title100, "state": "idle", "assistant": assistant] as DeskObject,
      ["id": "room-b", "title": "另一房间", "state": "idle", "assistant": assistant] as DeskObject,
    ]
    m.setState(SineItem(title100Seed))
    m.selectedRoom = title100Item
    m.show("rename")
    precondition(m.panel?.id == "rename" && m.initialRenameDraft(for: m.selectedRoom) == title100)
    m.saveRenameDraft(title100, for: roomID)
    precondition(m.send("rename", ["id": roomID, "title": title100]))
    precondition(calls.last?["title"] == title100)
    m.receive("saved", ["op": "rename", "id": roomID, "requestId": calls.last!["requestId"]])
    precondition(m.panel == nil)
    m.show("rename")
    precondition(m.initialRenameDraft(for: m.selectedRoom) == title100)
    m.closePanel()
    m.setState(SineItem(seed))

    // 3. API same-model multi-connection distinction & sanitization & deleted connection.
    let modelItems = models.map(SineItem.init)
    let sumA = ReplyCardView.endpointSummary(
      displayName: "小弦", member: "api", model: "\(profA)/demo",
      route: "api:\(profA)/demo", models: modelItems)
    let sumB = ReplyCardView.endpointSummary(
      displayName: "小弦", member: "api", model: "\(profB)/demo",
      route: "api:\(profB)/demo", models: modelItems)
    precondition(sumA != sumB)
    precondition(sumA.contains("华东网关") && sumA.contains("demo") && sumA.contains("east.example:8443"))
    precondition(sumB.contains("华北网关") && sumB.contains("demo") && sumB.contains("north.example"))
    for secret in [profA, profB, "user:pass", "/v1", "sk-eastsecret123", "sk-northsecret456"] {
      precondition(!sumA.contains(secret) && !sumB.contains(secret), secret)
    }
    let deletedSum = ReplyCardView.endpointSummary(
      displayName: "小弦", member: "api", model: "\(deletedProf)/demo",
      route: "api:\(deletedProf)/demo", models: modelItems)
    precondition(deletedSum.contains("原连接已删除，无法核实") && deletedSum.contains("demo"))
    precondition(!deletedSum.contains(deletedProf))
    precondition(ReplyCardView.sanitizeEndpoint("http://[::1]:8080/v1") == "[::1]:8080")
    precondition(ReplyCardView.sanitizeEndpoint("https://api.example.com:443/v1?k=1") == "api.example.com")
    precondition(ReplyCardView.sanitizeEndpoint("https://\(deletedProf)/v1") == nil)

    // 3b. Same-host endpoint disambiguation, changed-profile vs deleted-profile route description, and subdomain secret sanitization.
    let sameHostModels = [
      SineItem([
        "id": "api:\(profA)/demo-v2", "member": "api", "model": "\(profA)/demo-v2",
        "name": "demo-v2", "service": "华东网关",
        "endpoint": "https://same.example:8443/v1?api_key=sk-eastsecret123",
      ]),
      SineItem([
        "id": "api:\(profB)/demo", "member": "api", "model": "\(profB)/demo",
        "name": "demo", "service": "华北网关",
        "endpoint": "https://same.example:8443/v1?token=sk-northsecret456",
      ]),
    ]
    let sameA = ReplyCardView.endpointSummary(
      displayName: "小弦", member: "api", model: "\(profA)/demo-v2",
      route: "api:\(profA)/demo-v2", models: sameHostModels)
    let sameB = ReplyCardView.endpointSummary(
      displayName: "小弦", member: "api", model: "\(profB)/demo",
      route: "api:\(profB)/demo", models: sameHostModels)
    precondition(sameA != sameB && sameA.contains("华东网关") && sameB.contains("华北网关"))
    precondition(sameA.contains("same.example:8443") && sameB.contains("same.example:8443"))
    precondition(!sameA.contains(profA) && !sameB.contains(profB))
    let changedDesc = ReplyCardView.describeRoute(
      member: "api", model: "\(profA)/demo",
      route: "api:\(profA)/demo", models: sameHostModels)
    precondition(changedDesc.missingConnection)
    precondition(
      changedDesc.routeLabel.contains("原连接已变更，无法核实")
        && changedDesc.routeLabel.contains("华东网关")
        && changedDesc.routeLabel.contains("demo")
        && changedDesc.routeLabel.contains("same.example:8443"))
    precondition(
      !changedDesc.routeLabel.contains("原连接已删除")
        && !changedDesc.routeLabel.contains("demo-v2")
        && !changedDesc.routeLabel.contains(profA)
        && !changedDesc.routeLabel.contains("sk-eastsecret123")
        && !changedDesc.routeLabel.contains("/v1"))
    let deletedDesc = ReplyCardView.describeRoute(
      member: "api", model: "\(deletedProf)/demo",
      route: "api:\(deletedProf)/demo", models: sameHostModels)
    precondition(
      deletedDesc.missingConnection
        && deletedDesc.routeLabel.contains("原连接已删除，无法核实")
        && !deletedDesc.routeLabel.contains(deletedProf))
    let secretEndpointModels = [
      SineItem([
        "id": "api:\(profA)/demo-v2", "member": "api", "model": "\(profA)/demo-v2",
        "name": "demo-v2", "service": "华东网关",
        "endpoint": "https://api.sk-abcde.example/v1",
      ])
    ]
    let secretChangedDesc = ReplyCardView.describeRoute(
      member: "api", model: "\(profA)/demo",
      route: "api:\(profA)/demo", models: secretEndpointModels)
    precondition(
      secretChangedDesc.missingConnection
        && secretChangedDesc.routeLabel.contains("原连接已变更，无法核实")
        && !secretChangedDesc.routeLabel.contains("sk-abcde"))
    for badEndpoint in [
      "https://api.sk-abcde.example/v1",
      "api.sk-abcde.example",
      "http://a.b.rk-12.example:8080/v1",
      "https://api.ghp_abc.example",
      "https://api.github_pat_abc.example",
      "https://api.AIza123.example",
      "https://api.AKIA123.example",
      "https://api.xoxb-123.example",
      "https://sk-abcde.example",
      "https://proxy-sk-abcde.example",
      "https://user:pass@api.sk-abcde.example/v1",
    ] {
      precondition(ReplyCardView.sanitizeEndpoint(badEndpoint) == nil, badEndpoint)
    }
    precondition(
      ReplyCardView.sanitizeEndpoint("https://desk-api.example:8443/v1?api_key=sk-secret123")
        == "desk-api.example:8443")

    // 4. Strict preview origin/id & sentOriginRoom binding + blank session preservation.
    m.refreshDraft("测试绑定")
    m.begin(["mode": "direct", "text": m.draft, "preview": true])
    let n = m.nonce
    precondition(!n.isEmpty)
    for badPreview: DeskObject in [
      ["nonce": n, "id": roomID, "origin": "", "token": "t"],
      ["nonce": n, "id": "", "origin": roomID, "token": "t"],
      ["nonce": n, "id": roomID, "origin": "room-b", "token": "t"],
      ["nonce": n, "origin": roomID, "token": "t"],
      ["nonce": n, "id": roomID, "origin": NSNull(), "token": "t"],
    ] {
      m.receive("preview", badPreview)
      precondition(m.panel == nil && m.preview.empty)
    }
    m.receive("preview", ["nonce": n, "id": roomID, "origin": roomID, "token": "ok"])
    precondition(m.panel?.id == "confirm")
    m.abandon()
    // Cross-room switch rejects preview even if id/origin match the new room.
    m.refreshDraft("跨房绑定")
    m.begin(["mode": "direct", "text": m.draft, "preview": true])
    let crossNonce = m.nonce
    var roomB = seed
    roomB["id"] = "room-b"
    m.setState(SineItem(roomB))
    m.receive("preview", ["nonce": crossNonce, "id": "room-b", "origin": "room-b", "token": "t"])
    precondition(m.panel == nil && m.preview.empty)
    m.abandon()
    // Legal blank session preview/confirm/dispatch preserved.
    var blank = seed
    blank["id"] = ""
    blank["draft"] = ""
    m.setState(SineItem(blank))
    m.refreshDraft("空白会话首条")
    m.begin(["mode": "direct", "text": m.draft, "preview": true])
    let bn = m.nonce
    m.receive("preview", ["nonce": bn, "id": "", "origin": "", "token": "bt"])
    precondition(m.panel?.id == "confirm")
    m.acceptPreview([:])
    precondition(calls.last?["op"] == "confirm")
    m.receive("prepared", ["nonce": bn, "origin": "", "token": "bd", "turns": []])
    precondition(calls.last?["op"] == "dispatch")
    m.abandon()

    // 5. Async locate token guard never clears newer target or other room.
    m.setState(SineItem(seed))
    m.focusReply = "msg-1"
    let t1 = m.focusReplyToken
    m.focusReply = "msg-2"
    let t2 = m.focusReplyToken
    precondition(!m.consumeFocusReply("msg-1", roomID: roomID, token: t1) && m.focusReply == "msg-2")
    precondition(!m.consumeFocusReply("msg-2", roomID: "room-b", token: t2) && m.focusReply == "msg-2")
    m.focusReply = "msg-2"
    let t3 = m.focusReplyToken
    precondition(t3 != t2 && !m.consumeFocusReply("msg-2", roomID: roomID, token: t2))
    precondition(m.consumeFocusReply("msg-2", roomID: roomID, token: t3) && m.focusReply.isEmpty)

    // 6. Group implicit unavailable route omission and empty-draft routeSaved=false handling.
    final class RouteLog {
      var items = [SineItem]()
    }
    func makeRouteSession(_ seedObj: DeskObject) -> (SineSession, RouteLog) {
      let log = RouteLog()
      let s = SineSession(host, skillStore: nil)
      s.post = {
        log.items.append(SineItem($0))
        return true
      }
      s.online = true
      s.setState(SineItem(seedObj))
      return (s, log)
    }
    var groupDeadSeed = seed
    groupDeadSeed["group"] = true
    groupDeadSeed["route"] = ["member": "api", "model": "\(deletedProf)/demo"] as DeskObject
    let (groupDead, groupDeadLog) = makeRouteSession(groupDeadSeed)
    precondition(groupDead.modelID == "api:\(deletedProf)/demo")
    // Non-empty group draft omits implicit single-chat route and still fails closed on routeSaved=false.
    groupDead.refreshDraft("群聊草稿")
    let groupDraftReq = groupDeadLog.items.last!
    precondition(groupDraftReq["op"] == "draft" && groupDraftReq.raw["route"] == nil)
    precondition(groupDead.modelID == "api:\(deletedProf)/demo")
    groupDead.select("room-b")
    let groupNonEmptyFlush = groupDeadLog.items.last!
    precondition(groupNonEmptyFlush["op"] == "draft" && groupNonEmptyFlush.raw["route"] == nil)
    groupDead.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": groupNonEmptyFlush["draftRevision"],
        "flushToken": groupNonEmptyFlush["flushToken"], "routeSaved": false,
      ])
    precondition(
      !groupDead.isSwitching && groupDead.hasUnconfirmedCurrentDraft && groupDead.draft == "群聊草稿")
    // Empty group draft with dead implicit route ignores bogus receipts and completes switch on matching receipt.
    groupDead.refreshDraft("")
    groupDead.select("room-b")
    let groupEmptyFlush = groupDeadLog.items.last!
    precondition(groupEmptyFlush["op"] == "draft" && groupEmptyFlush.raw["route"] == nil)
    groupDead.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": groupEmptyFlush["draftRevision"],
        "flushToken": "wrong", "routeSaved": false,
      ])
    groupDead.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": UUID().uuidString.lowercased(),
        "flushToken": groupEmptyFlush["flushToken"], "routeSaved": false,
      ])
    groupDead.receive(
      "draftFlushed",
      [
        "id": "room-b", "draftRevision": groupEmptyFlush["draftRevision"],
        "flushToken": groupEmptyFlush["flushToken"], "routeSaved": false,
      ])
    groupDead.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": groupEmptyFlush["draftRevision"],
        "flushToken": groupEmptyFlush["flushToken"], "routeSaved": false, "text": "bad",
      ])
    precondition(!groupDead.isSwitching && groupDead.hasUnconfirmedCurrentDraft)
    groupDead.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": groupEmptyFlush["draftRevision"],
        "flushToken": groupEmptyFlush["flushToken"], "routeSaved": false,
      ])
    precondition(
      groupDead.isSwitching && groupDeadLog.items.last?["op"] == "select"
        && groupDead.modelID == "api:\(deletedProf)/demo"
        && !groupDeadLog.items.contains { ["begin", "dispatch"].contains($0["op"]) })
    // Group terminate flush with dead implicit route.
    let (groupQuitSession, groupQuitLog) = makeRouteSession(groupDeadSeed)
    groupQuitSession.refreshDraft("临时")
    groupQuitSession.refreshDraft("")
    var groupQuit: SineSession.DraftFlushOutcome?
    groupQuitSession.flushDraftForTerminate { groupQuit = $0 }
    let groupQuitReq = groupQuitLog.items.last!
    precondition(groupQuitReq["op"] == "draft" && groupQuitReq.raw["route"] == nil)
    groupQuitSession.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": groupQuitReq["draftRevision"],
        "flushToken": groupQuitReq["flushToken"], "routeSaved": false,
      ])
    precondition(groupQuit == .flushed && groupQuitSession.modelID == "api:\(deletedProf)/demo")
    // Group with explicit valid route rejected must NOT be swallowed.
    let (groupValid, groupValidLog) = makeRouteSession(groupDeadSeed)
    groupValid.chooseModel("codex:demo")
    groupValid.select("room-b")
    let groupValidReq = groupValidLog.items.last!
    precondition(groupValidReq.child("route").routeID == "codex:demo")
    groupValid.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": groupValidReq["draftRevision"],
        "flushToken": groupValidReq["flushToken"], "routeSaved": false,
      ])
    precondition(!groupValid.isSwitching && groupValid.hasUnconfirmedCurrentDraft)
    // Group with explicit invalid route and empty draft releases without auto-switching.
    let (groupExpDead, groupExpDeadLog) = makeRouteSession(groupDeadSeed)
    groupExpDead.chooseModel("api:\(deletedProf)/demo")
    groupExpDead.refreshDraft("临时")
    groupExpDead.refreshDraft("")
    groupExpDead.select("room-b")
    let groupExpDeadReq = groupExpDeadLog.items.last!
    precondition(groupExpDeadReq.child("route").routeID == "api:\(deletedProf)/demo")
    groupExpDead.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": groupExpDeadReq["draftRevision"],
        "flushToken": groupExpDeadReq["flushToken"], "routeSaved": false,
      ])
    precondition(
      groupExpDead.isSwitching && groupExpDeadLog.items.last?["op"] == "select"
        && groupExpDead.modelID == "api:\(deletedProf)/demo")
    // Direct chat with valid model but invalid effort: non-empty fails; empty passes without auto-switching.
    var badEffortSeed = seed
    badEffortSeed["route"] = ["member": "codex", "model": "demo", "effort": "max"] as DeskObject
    let (badEffort, badEffortLog) = makeRouteSession(badEffortSeed)
    precondition(
      badEffort.modelID == "codex:demo" && !badEffort.model.empty && badEffort.effort == "max")
    badEffort.refreshDraft("保留正文")
    badEffort.select("room-b")
    let effortNonEmpty = badEffortLog.items.last!
    badEffort.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": effortNonEmpty["draftRevision"],
        "flushToken": effortNonEmpty["flushToken"], "routeSaved": false,
      ])
    precondition(
      !badEffort.isSwitching && badEffort.hasUnconfirmedCurrentDraft && badEffort.draft == "保留正文")
    badEffort.refreshDraft("")
    badEffort.select("room-b")
    let effortEmpty = badEffortLog.items.last!
    badEffort.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": effortEmpty["draftRevision"],
        "flushToken": effortEmpty["flushToken"], "routeSaved": false,
      ])
    precondition(
      badEffort.isSwitching && badEffortLog.items.last?["op"] == "select"
        && badEffort.modelID == "codex:demo" && badEffort.effort == "max"
        && !badEffortLog.items.contains { ["begin", "dispatch"].contains($0["op"]) })
    // Direct chat invalid effort terminate flush (including empty levels list).
    var emptyLevelsSeed = seed
    emptyLevelsSeed["models"] = [
      ["id": "codex:demo", "member": "codex", "model": "demo", "levels": [DeskObject]()]
        as DeskObject
    ]
    emptyLevelsSeed["route"] = ["member": "codex", "model": "demo", "effort": "high"] as DeskObject
    let (effortQuitSession, effortQuitLog) = makeRouteSession(emptyLevelsSeed)
    effortQuitSession.refreshDraft("临时")
    effortQuitSession.refreshDraft("")
    var effortQuit: SineSession.DraftFlushOutcome?
    effortQuitSession.flushDraftForTerminate { effortQuit = $0 }
    let effortQuitReq = effortQuitLog.items.last!
    effortQuitSession.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": effortQuitReq["draftRevision"],
        "flushToken": effortQuitReq["flushToken"], "routeSaved": false,
      ])
    precondition(
      effortQuit == .flushed && effortQuitSession.modelID == "codex:demo"
        && effortQuitSession.effort == "high")
    // Valid direct route + valid effort rejected must NOT be swallowed.
    let (validEffort, validEffortLog) = makeRouteSession(badEffortSeed)
    validEffort.chooseEffort("high")
    validEffort.select("room-b")
    let validEffortReq = validEffortLog.items.last!
    validEffort.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": validEffortReq["draftRevision"],
        "flushToken": validEffortReq["flushToken"], "routeSaved": false,
      ])
    precondition(!validEffort.isSwitching && validEffort.hasUnconfirmedCurrentDraft)
    // Direct chat with empty modelID rejected must NOT be swallowed.
    var noModelSeed = seed
    noModelSeed["route"] = [:] as DeskObject
    noModelSeed["models"] = [DeskObject]()
    let (noModel, noModelLog) = makeRouteSession(noModelSeed)
    noModel.refreshDraft("临时")
    noModel.refreshDraft("")
    noModel.select("room-b")
    let noModelReq = noModelLog.items.last!
    noModel.receive(
      "draftFlushed",
      [
        "id": roomID, "draftRevision": noModelReq["draftRevision"],
        "flushToken": noModelReq["flushToken"], "routeSaved": false,
      ])
    precondition(!noModel.isSwitching && noModel.hasUnconfirmedCurrentDraft)

    print("PASS Sine 0.15.2 card edit protection, room panels, steps reconnect guard, rename/section validation & receipts, multi-API disambiguation, strict preview binding, focus token")
  }

  static func checkConfirmationTimeout(_ host: Workbench, state: DeskObject) {
    final class CallLog {
      var items = [SineItem]()
    }
    func freshSession() -> (session: SineSession, calls: CallLog) {
      let log = CallLog()
      let test = SineSession(host, skillStore: nil)
      test.post = {
        log.items.append(SineItem($0))
        return true
      }
      test.online = true
      test.setState(SineItem(state))
      return (test, log)
    }
    // 1. Undispatched (before preview confirmation): timeout abandons once and ignores late events.
    let (s1, calls1) = freshSession()
    s1.refreshDraft("未派单超时")
    s1.sendMessage()
    let n1 = s1.nonce
    precondition(!n1.isEmpty)
    precondition(s1.handleConfirmationTimeout(for: n1))
    precondition(
      s1.nonce.isEmpty && s1.panel == nil && s1.message == "本轮确认已超时。请核对对话，未自动重发。")
    precondition(calls1.items.filter { $0["op"] == "abandon" && $0["nonce"] == n1 }.count == 1)
    s1.receive("preview", ["id": s1.state.id, "nonce": n1, "token": "late"])
    s1.receive("prepared", ["origin": s1.state.id, "nonce": n1, "token": "late", "turns": []])
    s1.receive("sent", ["id": s1.state.id, "nonce": n1, "text": "未派单超时"])
    precondition(
      s1.panel == nil && s1.draft == "未派单超时" && !calls1.items.contains { $0["op"] == "dispatch" })
    // 2. Confirmed preview but still undispatched: timeout abandons and blocks late prepared.
    let (s2, calls2) = freshSession()
    s2.refreshDraft("确认后未派单")
    s2.begin(["mode": "direct", "text": s2.draft, "preview": true])
    let n2 = s2.nonce
    s2.receive("preview", ["id": s2.state.id, "nonce": n2, "token": "tok2"])
    precondition(s2.panel?.id == "confirm")
    s2.acceptPreview([:])
    precondition(s2.handleConfirmationTimeout(for: n2))
    precondition(
      s2.nonce.isEmpty && s2.panel == nil && s2.message == "本轮确认已超时。请核对对话，未自动重发。")
    precondition(calls2.items.filter { $0["op"] == "abandon" && $0["nonce"] == n2 }.count == 1)
    s2.receive("prepared", ["origin": s2.state.id, "nonce": n2, "token": "deliv2", "turns": []])
    precondition(!calls2.items.contains { $0["op"] == "dispatch" })
    // 3. Dispatched with delayed sent receipt: timeout must preserve state, prevent duplicates, and process sent once.
    let (s3, calls3) = freshSession()
    s3.refreshDraft("已派单等回执")
    s3.begin(["mode": "direct", "text": s3.draft, "preview": true])
    let n3 = s3.nonce
    s3.receive("preview", ["id": s3.state.id, "nonce": n3, "token": "tok3"])
    s3.acceptPreview([:])
    s3.receive("prepared", ["origin": s3.state.id, "nonce": n3, "token": "deliv3", "turns": []])
    precondition(calls3.items.filter { $0["op"] == "dispatch" && $0["nonce"] == n3 }.count == 1)
    s3.message = ""
    let abandonBefore = calls3.items.filter { $0["op"] == "abandon" }.count
    let beginBefore = calls3.items.filter { $0["op"] == "begin" }.count
    let dispatchBefore = calls3.items.filter { $0["op"] == "dispatch" }.count
    precondition(!s3.handleConfirmationTimeout(for: n3))
    precondition(s3.nonce == n3 && s3.panel?.id == "confirm" && s3.message.isEmpty)
    precondition(calls3.items.filter { $0["op"] == "abandon" }.count == abandonBefore)
    precondition(
      calls3.items.filter {
        $0["op"] == "snapshot" && $0["nonce"] == n3 && $0["origin"] == s3.state.id
      }.count == 1)
    precondition(!s3.handleConfirmationTimeout(for: n3))
    precondition(
      calls3.items.filter {
        $0["op"] == "snapshot" && $0["nonce"] == n3 && $0["origin"] == s3.state.id
      }.count == 1)
    s3.sendMessage()
    s3.begin(["mode": "direct", "text": s3.draft])
    s3.acceptPreview([:])
    s3.receive("prepared", ["origin": s3.state.id, "nonce": n3, "token": "deliv3", "turns": []])
    precondition(calls3.items.filter { $0["op"] == "begin" }.count == beginBefore)
    precondition(calls3.items.filter { $0["op"] == "dispatch" }.count == dispatchBefore)
    let focusBefore = s3.focus
    let scrollBefore = s3.scrollRequest
    let draftSavesBefore = calls3.items.filter { $0["op"] == "draft" }.count
    s3.receive("sent", ["id": s3.state.id, "nonce": n3, "text": "已派单等回执"])
    precondition(s3.nonce.isEmpty && s3.panel == nil && s3.draft.isEmpty)
    precondition(s3.focus == focusBefore + 1 && s3.scrollRequest == scrollBefore + 1)
    precondition(calls3.items.filter { $0["op"] == "draft" }.count == draftSavesBefore + 1)
    // Duplicate late sent is ignored.
    s3.receive("sent", ["id": s3.state.id, "nonce": n3, "text": "已派单等回执"])
    precondition(s3.focus == focusBefore + 1 && s3.scrollRequest == scrollBefore + 1)
    precondition(calls3.items.filter { $0["op"] == "draft" }.count == draftSavesBefore + 1)
    // 4. Stale / empty nonce & existing cancel protection.
    let (s4, calls4) = freshSession()
    s4.refreshDraft("新回合")
    s4.sendMessage()
    let n4 = s4.nonce
    s4.message = ""
    precondition(!s4.handleConfirmationTimeout(for: ""))
    precondition(!s4.handleConfirmationTimeout(for: UUID().uuidString))
    precondition(
      s4.nonce == n4 && s4.message.isEmpty && !calls4.items.contains { $0["op"] == "abandon" })
    s4.abandon()
    let afterCancel = calls4.items.filter { $0["op"] == "abandon" }.count
    precondition(afterCancel == 1 && s4.nonce.isEmpty)
    precondition(!s4.handleConfirmationTimeout(for: n4))
    precondition(
      calls4.items.filter { $0["op"] == "abandon" }.count == afterCancel && s4.message.isEmpty)
    s4.receive("preview", ["id": s4.state.id, "nonce": n4, "token": "late"])
    s4.receive("prepared", ["origin": s4.state.id, "nonce": n4, "token": "late", "turns": []])
    s4.receive("sent", ["id": s4.state.id, "nonce": n4, "text": "新回合"])
    precondition(s4.panel == nil && s4.draft == "新回合" && !calls4.items.contains { $0["op"] == "dispatch" })
    // 5. Explicit dispatch failures revoke only unconsumed tickets for the failed nonce.
    let (s5, _) = freshSession()
    var allowDispatch = false
    s5.post = { payload in
      if payload["op"] as? String == "dispatch" { return allowDispatch }
      return true
    }
    s5.ticketByJob["older-job"] = "older-ticket"
    let failSendNonce = UUID().uuidString.lowercased()
    s5.nonce = failSendNonce
    s5.recordDispatchTickets(["job-fail-send": "t-fail-send"], for: failSendNonce)
    precondition(!s5.send("dispatch", ["nonce": failSendNonce, "token": "tok-a"]))
    precondition(s5.ticketByJob["job-fail-send"] == nil && s5.ticketByJob["older-job"] == "older-ticket")
    allowDispatch = true
    let failIssueNonce = UUID().uuidString.lowercased()
    s5.nonce = failIssueNonce
    s5.recordDispatchTickets(["job-fail-issue": "t-fail-issue", "job-replaced": "t-old"], for: failIssueNonce)
    s5.ticketByJob["job-replaced"] = "t-new"
    s5.receive("issue", ["op": "dispatch", "nonce": "stale-nonce", "text": "忽略"])
    precondition(s5.ticketByJob["job-fail-issue"] == "t-fail-issue")
    s5.receive("issue", ["op": "confirm", "nonce": failIssueNonce, "text": "非派单错误"])
    precondition(s5.ticketByJob["job-fail-issue"] == "t-fail-issue")
    s5.nonce = failIssueNonce
    s5.recordDispatchTickets(["job-fail-issue": "t-fail-issue", "job-replaced": "t-old"], for: failIssueNonce)
    s5.ticketByJob["job-replaced"] = "t-new"
    s5.receive("issue", ["op": "dispatch", "nonce": failIssueNonce, "text": "派单失败"])
    precondition(
      s5.ticketByJob["job-fail-issue"] == nil && s5.ticketByJob["job-replaced"] == "t-new"
        && s5.ticketByJob["older-job"] == "older-ticket")
    let sentNonce = UUID().uuidString.lowercased()
    s5.nonce = sentNonce
    s5.recordDispatchTickets(["job-sent": "t-sent"], for: sentNonce)
    precondition(s5.send("dispatch", ["nonce": sentNonce, "token": "tok-b"]))
    s5.receive("sent", ["id": s5.state.id, "nonce": sentNonce, "text": "ok"])
    s5.receive("issue", ["op": "dispatch", "nonce": sentNonce, "text": "迟到错误"])
    allowDispatch = false
    precondition(!s5.send("dispatch", ["nonce": sentNonce, "token": "tok-b"]))
    precondition(s5.ticketByJob["job-sent"] == "t-sent" && s5.ticketByJob["older-job"] == "older-ticket")
    // 6. Real lost sent -> snapshotLost -> bound read-only snapshot -> recovered sent -> duplicate sent without resend.
    let (s6, calls6) = freshSession()
    let room6 = s6.state.id
    s6.refreshDraft("丢回执恢复")
    let rev6 = s6.draftRevision
    s6.begin(["mode": "direct", "text": s6.draft, "preview": true])
    let n6 = s6.nonce
    s6.receive("preview", ["id": room6, "nonce": n6, "token": "tok6"])
    s6.acceptPreview([:])
    s6.receive("prepared", ["origin": room6, "nonce": n6, "token": "deliv6", "turns": []])
    precondition(calls6.items.filter { $0["op"] == "dispatch" && $0["nonce"] == n6 }.count == 1)
    let snapBefore6 = calls6.items.filter { $0["op"] == "snapshot" }.count
    s6.receive("snapshotLost", [:])
    precondition(s6.nonce == n6 && s6.panel?.id == "confirm" && s6.draft == "丢回执恢复")
    let snap6 = calls6.items.last!
    precondition(
      calls6.items.filter { $0["op"] == "snapshot" }.count == snapBefore6 + 1
        && snap6["op"] == "snapshot" && snap6["nonce"] == n6 && snap6["origin"] == room6)
    // Unbound or mismatched-origin no-text sent must be ignored.
    s6.receive("sent", ["id": room6, "origin": "wrong-origin", "nonce": n6])
    s6.receive("sent", ["id": room6, "nonce": n6])
    precondition(s6.nonce == n6 && s6.draft == "丢回执恢复")
    let focus6 = s6.focus
    let scroll6 = s6.scrollRequest
    let drafts6 = calls6.items.filter { $0["op"] == "draft" }.count
    s6.receive("sent", ["id": room6, "origin": room6, "nonce": n6])
    precondition(s6.nonce.isEmpty && s6.panel == nil && s6.draft.isEmpty && s6.draftRevision != rev6)
    precondition(s6.focus == focus6 + 1 && s6.scrollRequest == scroll6 + 1)
    precondition(calls6.items.filter { $0["op"] == "draft" }.count == drafts6 + 1)
    precondition(calls6.items.filter { $0["op"] == "dispatch" }.count == 1)
    precondition(calls6.items.filter { $0["op"] == "begin" }.count == 1)
    // Duplicate recovered and original sent frames are ignored.
    s6.receive("sent", ["id": room6, "origin": room6, "nonce": n6])
    s6.receive("sent", ["id": room6, "origin": room6, "nonce": n6, "text": "丢回执恢复"])
    precondition(s6.focus == focus6 + 1 && s6.scrollRequest == scroll6 + 1)
    precondition(calls6.items.filter { $0["op"] == "draft" }.count == drafts6 + 1)
    precondition(calls6.items.filter { $0["op"] == "dispatch" }.count == 1)
    // 7. Original sent arrives first, late recovered sent is ignored.
    let (s7, calls7) = freshSession()
    let room7 = s7.state.id
    s7.refreshDraft("先到原回执")
    s7.begin(["mode": "direct", "text": s7.draft, "preview": true])
    let n7 = s7.nonce
    s7.receive("preview", ["id": room7, "nonce": n7, "token": "tok7"])
    s7.acceptPreview([:])
    s7.receive("prepared", ["origin": room7, "nonce": n7, "token": "deliv7", "turns": []])
    let focus7 = s7.focus
    let drafts7 = calls7.items.filter { $0["op"] == "draft" }.count
    s7.receive("sent", ["id": room7, "origin": room7, "nonce": n7, "text": "先到原回执"])
    s7.receive("sent", ["id": room7, "origin": room7, "nonce": n7])
    precondition(s7.nonce.isEmpty && s7.draft.isEmpty && s7.focus == focus7 + 1)
    precondition(calls7.items.filter { $0["op"] == "draft" }.count == drafts7 + 1)
    precondition(calls7.items.filter { $0["op"] == "dispatch" }.count == 1)
    // 8. Recovered sent with empty text (draft not consumed) unlocks without clearing draft.
    let (s8, calls8) = freshSession()
    let room8 = s8.state.id
    s8.refreshDraft("未消费草稿")
    let rev8 = s8.draftRevision
    s8.begin(["mode": "direct", "text": s8.draft, "preview": true])
    let n8 = s8.nonce
    s8.receive("preview", ["id": room8, "nonce": n8, "token": "tok8"])
    s8.acceptPreview([:])
    s8.receive("prepared", ["origin": room8, "nonce": n8, "token": "deliv8", "turns": []])
    let drafts8 = calls8.items.filter { $0["op"] == "draft" }.count
    s8.receive("sent", ["id": room8, "origin": room8, "nonce": n8, "text": ""])
    precondition(
      s8.nonce.isEmpty && s8.panel == nil && s8.draft == "未消费草稿" && s8.draftRevision == rev8)
    precondition(calls8.items.filter { $0["op"] == "draft" }.count == drafts8)
    // 9. Explicit backend issue(op=dispatch) for absent pending dispatch unlocks, keeps draft and revokes ticket.
    let (s9, calls9) = freshSession()
    let room9 = s9.state.id
    s9.refreshDraft("未决不存在保留草稿")
    s9.begin(["mode": "direct", "text": s9.draft, "preview": true])
    let n9 = s9.nonce
    s9.receive("preview", ["id": room9, "nonce": n9, "token": "tok9"])
    s9.acceptPreview([:])
    s9.receive("prepared", ["origin": room9, "nonce": n9, "token": "deliv9", "turns": []])
    s9.recordDispatchTickets(["job-9": "ticket-9"], for: n9)
    let abandon9 = calls9.items.filter { $0["op"] == "abandon" }.count
    let drafts9 = calls9.items.filter { $0["op"] == "draft" }.count
    s9.receive("issue", ["op": "dispatch", "nonce": n9, "text": "未找到本次待确认的派单记录"])
    precondition(
      s9.nonce.isEmpty && s9.panel == nil && s9.draft == "未决不存在保留草稿"
        && s9.ticketByJob["job-9"] == nil && !s9.message.isEmpty)
    precondition(calls9.items.filter { $0["op"] == "abandon" }.count == abandon9)
    precondition(calls9.items.filter { $0["op"] == "draft" }.count == drafts9)
    precondition(calls9.items.filter { $0["op"] == "dispatch" }.count == 1)
    // 10. Blank-room origin "" transitioned to new room before recovered sent arrived: unlocks without extra draft save.
    let (s10, calls10) = freshSession()
    var blank10 = state
    blank10["id"] = ""
    blank10["draft"] = ""
    s10.setState(SineItem(blank10))
    s10.refreshDraft("新房间首条")
    s10.begin(["mode": "direct", "text": s10.draft, "preview": true])
    let n10 = s10.nonce
    s10.receive("preview", ["id": "", "nonce": n10, "token": "tok10"])
    s10.acceptPreview([:])
    s10.receive("prepared", ["origin": "", "nonce": n10, "token": "deliv10", "turns": []])
    var newRoom10 = state
    newRoom10["id"] = "room-created-10"
    newRoom10["draft"] = ""
    s10.setState(SineItem(newRoom10))
    s10.receive("snapshotLost", [:])
    let snap10 = calls10.items.last!
    precondition(snap10["op"] == "snapshot" && snap10["nonce"] == n10 && snap10["origin"] == "")
    let drafts10 = calls10.items.filter { $0["op"] == "draft" }.count
    s10.receive("sent", ["id": "room-created-10", "origin": "", "nonce": n10])
    precondition(s10.nonce.isEmpty && s10.panel == nil && s10.draft.isEmpty)
    precondition(calls10.items.filter { $0["op"] == "draft" }.count == drafts10)
    print("PASS confirmation timeout keeps dispatched turns, blocks duplicates, ignores stale/cancelled nonces and revokes only failed dispatch tickets")
  }

  static func checkPrivateApproval() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice, remote = bots.remote
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    precondition(!remote.enabled && remote.code.isEmpty && remote.image == nil)
    remote.send(model,.status)
    precondition(posted.last?["method"] == "remote.getStatus" && !bots.busy)
    model.receive("botResult",["requestId":remote.pending,"remote":["enabled":false]])
    let now = Date()
    let deadline = now.addingTimeInterval(120).timeIntervalSince1970 * 1000
    let code = "ABCD2345EFGH", id = UUID().uuidString.lowercased()
    var payload: DeskObject = ["enabled":true,"origin":"https://mac.demo.ts.net:41874",
      "pairExpiresAt":deadline,"code":code,"devices":[]]
    remote.send(model,.enable)
    precondition(posted.last?["method"] == "remote.createPairSession" && posted.last!.flag("enable"))
    model.receive("botResult",["requestId":UUID().uuidString,"remote":payload])
    precondition(!remote.enabled && remote.code.isEmpty)
    model.receive("botResult",["requestId":remote.pending,"remote":payload])
    precondition(remote.enabled && remote.image != nil && remote.code == code && remote.state["code"].isEmpty)
    let qr = remote.image!.cgImage(forProposedRect:nil,context:nil,hints:nil)!
    let detector = CIDetector(ofType:CIDetectorTypeQRCode,context:nil,options:nil)!
    let found = detector.features(in:CIImage(cgImage:qr)).first as? CIQRCodeFeature
    precondition(found?.messageString == "https://mac.demo.ts.net:41874/#pair=" + code)
    let view = NSHostingView(rootView:RemoteDevices(model:model,remote:remote).frame(width:506))
    precondition(view.fittingSize.height > 120)
    remote.send(model,.devices)
    payload["devices"] = [["id":id,"name":"iPhone","createdAt":deadline-110000,"expiresAt":deadline+790000]]
    payload["pairExpiresAt"] = nil
    model.receive("botResult",["requestId":remote.pending,"remote":payload])
    precondition(remote.code.isEmpty && remote.image == nil && remote.devices.first?.id == id)
    remote.send(model,.revoke(id))
    precondition(posted.last?["method"] == "remote.revokeDevice" && posted.last?["deviceId"] == id)
    payload["devices"] = []
    model.receive("botResult",["requestId":remote.pending,"remote":payload])
    for bad in ["ABCD2345EFG0","ABCD2345EFGI",code + "\n",code.lowercased(),code + "A",code] {
      remote.send(model,.renew)
      payload["pairExpiresAt"] = bad == code ? deadline + 1 : deadline
      payload["code"] = bad
      precondition(remote.receive(SineItem(["requestId":remote.pending,"remote":payload]),now:now))
      precondition(remote.code.isEmpty && remote.image == nil)
    }
    remote.send(model,.renew)
    payload["pairExpiresAt"] = deadline
    precondition(remote.receive(SineItem(["requestId":remote.pending,"remote":payload]),now:Date(timeIntervalSince1970:deadline/1000)))
    precondition(remote.code.isEmpty && remote.image == nil && remote.devices.isEmpty)
    remote.send(model,.stop)
    precondition(posted.last?.flag("all") == true)
    model.receive("botResult",["requestId":remote.pending,"remote":["enabled":false]])
    precondition(!remote.enabled)
    remote.send(model,.enable)
    let late = remote.pending
    bots.disconnected()
    model.receive("botResult",["requestId":late,"remote":payload])
    precondition(remote.state.empty && remote.image == nil && !bots.busy)
    print("PASS private approvals off by default, scannable one-use QR, expiry, device revoke, stop and stale receipts")
  }

  static func checkBotInbox() {
    let host = Workbench()
    let model = host.session
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    let job = UUID().uuidString.lowercased()
    let card = #"{"version":"1.0","createSurface":{"surfaceId":"approval","catalogId":"sine.cards.v1","components":[{"id":"root","component":"Choice","title":"将本次任务发送至指定模型？","items":["批准一次","拒绝"]}]}}"#
    var ticket: DeskObject = ["id":UUID().uuidString, "ref":UUID().uuidString,
      "jobId":job, "title":"将本次任务发送至指定模型？", "prompt":"只发送此正文",
      "model":"offline", "name":"示例", "card":card,
      "expires":Date().addingTimeInterval(120).timeIntervalSince1970 * 1000]
    let live = SineItem(ticket)
    let hidden = SineItem(["private":true, "title":"不展示的标题"])
    precondition(hidden.inboxTitle == "对话待处理 · 私密话题")
    precondition(SineItem(["title":"公开示例"]).inboxTitle == "对话待处理 · 公开示例")
    precondition(BotApprovalCard.preview(live) != nil)
    precondition(ReplyCard("```a2ui\n" + card + "\n```") == nil)
    ticket["card"] = card.replacingOccurrences(of:"批准一次",with:"立即执行")
    precondition(BotApprovalCard.preview(SineItem(ticket)) == nil)
    model.receive("botInbox", ["tickets":[live.raw]])
    let bots = model.botSlice
    precondition(bots.isAvailable(live))
    host.botNotifications.route(job)
    precondition(model.panel?.id == "botInbox" && bots.target == job)
    precondition(posted.count == 1 && posted[0]["method"] == "refresh")
    model.receive("botResult", ["requestId":posted.last!["requestId"]])
    let view = NSHostingView(rootView: BotPanel(model:model,bots:bots,mode:"botInbox").frame(width:480))
    precondition(view.fittingSize.height > 0)
    ticket["expires"] = 0
    bots.decide(model,SineItem(ticket),"approve")
    precondition(posted.count == 1)
    bots.decide(model,live,"approve")
    bots.decide(model,live,"approve")
    precondition(posted.count == 2 && posted.last?["method"] == "approvals.decide")
    precondition(posted.last?["ref"] == live["ref"] && posted.last?.raw["token"] == nil)
    model.receive("botResult", ["requestId":posted.last!["requestId"]])
    model.receive("botInbox", ["tickets":[],"jobs":[["id":job,"status":"needs_verification"]]])
    bots.decide(model,live,"approve")
    precondition(posted.count == 2 && bots.waiting.first?.id == job)
    model.receive("botInbox", ["tickets":[], "bots":[["id":"b","armed":1]], "routines":[["id":"r","enabled":true]],"resident":true])
    precondition(bots.resident && bots.bots.first?.count("armed") == 1 && bots.routines.first?.flag("enabled") == true)
    model.receive("botInbox", ["jobs":[["id":job,"status":"needs_approval","depth":1,"effective":"L0_READONLY","workspaceMode":"task_folder"]]])
    let workerPanel = NSHostingView(rootView: BotPanel(model:model,bots:bots,mode:"botJobs").frame(width:480))
    precondition(workerPanel.fittingSize.height > 0)
    bots.send(model, "jobs.grantCli", ["jobId":job])
    model.receive("botResult", ["requestId":posted.last!["requestId"],"id":job])
    precondition(bots.granted == job && posted.last?.raw["job_capability_token"] == nil)
    print("PASS worker actions render and CLI grant acknowledgement contains only the job reference")
    let draft = SkillDraft.BotSteps(SineItem(["jobId":job,"steps":"核对步骤","title":"离线技能","required_tools":["provider.send"]]))
    precondition(draft.canSave)
    precondition(!SkillDraft.BotSteps(SineItem(["jobId":job,"steps":"核对步骤","title":"离线技能","required_tools":["shell"]])).canSave)
    bots.disconnected()
    precondition(bots.tickets.isEmpty && bots.routines.isEmpty && !bots.resident && bots.granted.isEmpty)
    print("PASS bot notification opens inbox only, native approval preview, expiry, stale card and double click")
  }

  static func checkBotReader() {
    let host = Workbench()
    let model = host.session
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    let bots = model.botSlice
    let row: DeskObject = ["id":"attention","state":"waiting","role":"assistant"]
    model.state = SineItem(["id":"here","ready":true,"rows":[row]])
    model.show("botInbox")
    model.openOriginal("here",attention:true)
    precondition(model.panel?.id == "sourceRecord" && model.focusReply == "attention")
    model.show("botInbox")
    host.botNotifications.route("live")
    precondition(model.panel?.id == "botInbox" && bots.target == "live")
    model.receive("botResult",["requestId":posted.last!["requestId"]])
    let current: DeskObject = ["id":"live","status":"needs_verification","actionKind":"worktree.merge",
      "actionId":"action","execution":"outcome_unknown","attempt":2,"updatedAt":30]
    model.receive("botInbox",["jobs":[current],"blockedCount":56])
    let job = bots.waiting[0]
    precondition(bots.activeCount == 56 && job.completionLabel == "核验目标分支")
    precondition(job.verificationNotice.contains("目标分支") && !job.verificationNotice.contains("服务商"))
    precondition(SineItem(["actionKind":"sandbox.run"]).verificationNotice.contains("工作树"))
    precondition(SineItem(["actionKind":"provider.send"]).verificationNotice.contains("不会自动重发"))
    var old = current
    old["attempt"] = 1
    let count = posted.count
    bots.verify(model,SineItem(old),"resend")
    precondition(posted.count == count)
    bots.verify(model,job,"completed")
    precondition(posted.last?["method"] == "jobs.verifyUnknownAction" && posted.last?.count("attempt") == 2)
    precondition(posted.last?.raw["token"] == nil)
    model.receive("botResult",["requestId":posted.last!["requestId"]])
    bots.loadPage(model,blocked:true)
    precondition(posted.last?["method"] == "jobs.list" && posted.last?.flag("blocked") == true)
    let oldPage: DeskObject = ["id":"old","status":"blocked"]
    model.receive("botResult",["requestId":posted.last!["requestId"],"page":["jobs":[oldPage],"beforeId":"old"]])
    precondition(bots.displayedJobs.map(\.id) == ["old"] && bots.waiting.count == 1)
    bots.readJob(model,SineItem(oldPage))
    let pending = posted.last!["requestId"]
    model.receive("botInbox",["reset":true,"jobs":[current]])
    model.receive("botResult",["requestId":pending,"detail":["job":oldPage,"roomId":"other"]])
    precondition(bots.page == nil && bots.detail == nil)
    model.closePanel()
    model.show("botInbox")
    model.openOriginal("other",attention:true)
    precondition(model.panel?.id == "sourceRecord" && posted.last?["op"] == "select" && posted.last?["id"] == "other")
    print("PASS same-room, cross-room and notification routing, paged history, stale detail and action-attempt guards")
  }

  static func checkRoutineRenewal() {
    let bot = SineItem(["id":"current","status":"active","generation":3,"tier":"L1A_FILE_IO"])
    let revoked = SineItem(["id":"rule","generation":2,"botId":"current","paused_reason":"revoked",
                            "trigger_type":"fsevents","skillId":"old"])
    precondition(revoked.routineNotice.contains("授权"))
    precondition(revoked.renewedPlan(for:bot,skill:"old",prompt:"") == nil)
    precondition(revoked.renewedPlan(for:bot,skill:"",prompt:"") == nil)
    let plan = SineItem(revoked.renewedPlan(for:bot,skill:"fresh",prompt:"")!)
    precondition(plan.id == "rule" && plan.count("supersedes") == 2 && plan.count("generation") == 3)
    precondition(plan.raw["armed"] == nil && plan.raw["auto_trigger_enabled"] == nil)
    var readonly = bot.raw
    readonly["tier"] = "L0_READONLY"
    precondition(revoked.renewedPlan(for:SineItem(readonly),skill:"",prompt:"本机任务") == nil)
    for state in ["skipped","busy","deferred","rejected"] {
      precondition(!SineItem(["last_outcome":state]).routineNotice.isEmpty)
    }
    print("PASS explicit routine renewal, stale Skill rejection, immutable ARM choice and trigger notices")
  }

  static func studioFixture() -> DeskObject {
    let names = ["发布协调", "代码检查", "设计搭档", "知识整理", "研究助手", "周报助手"]
    let colors = ["#58D6AB","#7CB4FF","#C7A1FA","#FEB863","#FA829E","#75DBE6"]
    let shapes = ["sine","square","sawtooth","noise","sine","square"]
    let states = ["running","needs_approval","completed","needs_verification","failed","completed"]
    let prompts = ["汇总本轮发版任务","合并单元测试修订","核对界面文案","核对上次归档回执","整理调研笔记","汇总本周进展"]
    let time = 1_798_200_000_000.0
    var bots = [DeskObject](), jobs = [DeskObject]()
    for n in 0..<6 {
      let key = String(n)
      let visual: DeskObject = ["waveform":shapes[n],"track_order":n,"color":colors[n]]
      let bot: DeskObject = ["id":"b"+key,"name":names[n],"armed":n.isMultiple(of:2) ? 1 : 0,
        "status":n == 5 ? "paused" : "active","tier":"L1A_FILE_IO","model":"offline",
        "provider":"codex","generation":7,"thinking_level":"medium","fanout":4,"ui_synth_json":visual]
      bots.append(bot)
      for i in 0..<3 {
        let past = i > 0
        let stamp = time - Double(n*60+i*1800)*1000
        let task: DeskObject = ["id":"j"+key+"-"+String(i),"botId":"b"+key,"name":names[n],
          "status":past ? (i == 2 && n == 2 ? "cancelled" : "completed") : states[n],
          "shortId":String(format:"#T-%03d",n*3+i+1),"provider":"codex",
          "model":"offline","prompt":past ? (i == 1 ? "核对上次记录" : "准备任务清单") : prompts[n],
          "createdAt":stamp,"updatedAt":stamp,"routineId":n == 0 ? "r" : "",
          "reply": !past && states[n] == "completed" ? "整理完成，供你核对。" : "",
          "artifact": !past && states[n] == "completed" ? "result.md" : ""]
        jobs.append(task)
      }
    }
    let ticket: DeskObject = ["id":"approval","jobId":"j1-0","name":names[1],"title":"将改动合并到原分支？",
      "kind":"worktree.merge","prompt":"+ 添加输入为空时的单元测试。","ref":"local-reference","expires":Date().addingTimeInterval(180).timeIntervalSince1970*1000]
    let rule: DeskObject = ["id":"r","botId":"b0","trigger_type":"cron","name":"晨间检查",
      "expression":"0 9 * * 1-5","timezone":"Asia/Shanghai","enabled":true,"next":time+86400000]
    let edge: DeskObject = ["id":"h","fromBot":"b0","fromJob":"j0-0","toBot":"b1",
      "toJob":"j1-0","updatedAt":time,"status":"accepted"]
    return ["bots":bots,"jobs":jobs,"tickets":[ticket],"handoffs":[edge],"routines":[rule]]
  }
  static func harnessFixture() -> DeskObject {
    var data = studioFixture()
    var bots = data["bots"] as! [DeskObject]
    bots[0]["evo_enabled"] = 1
    data["bots"] = bots
    var jobs = data["jobs"] as! [DeskObject]
    jobs[0]["status"] = "completed"
    let time = 1_798_200_500_000.0
    for (role, name) in [("reference", "Ref"), ("domain", "领域"), ("coordinator", "行为对照"), ("general", "通用")] {
      let root = role == "coordinator"
      let job: DeskObject = ["id": role, "botId":"b0", "trialId":"trial", "variant":role,
        "prompt":name, "status":root ? "needs_approval" : "completed", "name":"发布协调",
        "model":"offline", "createdAt":time, "updatedAt":time, "depth":root ? 0 : 1,
        "reply":root ? "复核发版清单，采用组合修订" : "核对清单", "effective":"L0_READONLY"]
      jobs.insert(job, at:0)
    }
    data["jobs"] = jobs
    let report: DeskObject = ["id":"trial", "botId":"b0", "rootJobId":"coordinator", "status":"completed",
      "refJobId":"reference", "candidateIds":["general","domain"], "k":1, "mode":"parallel",
      "engine":"deterministic", "proposalStatus":"pending", "proposalKind":"experience.append",
      "adopted":"combined", "createdAt":time, "updatedAt":time]
    data["trials"] = [report]
    var tickets = data["tickets"] as! [DeskObject]
    let card = #"{"version":"1.0","createSurface":{"surfaceId":"approval","catalogId":"sine.cards.v1","components":[{"id":"root","component":"Choice","title":"将本次实测经验追加到 EXPERIENCE.md？","items":["批准一次","拒绝"]}]}}"#
    let ticket: DeskObject = ["id":"experience", "jobId":"coordinator", "kind":"experience.append",
      "title":"将本次实测经验追加到 EXPERIENCE.md？", "name":"发布协调", "card":card,
      "rationale":"仅写入当前 Bot 的隔离经验库。", "prompt":"Ref → 组合 · 重复 1→0，命中 0/1→1/1，补丁 0/0→0/0\n\n+ 删除同一清单内重复的条目，保留首次出现的位置。\n+ 仅用材料中的原句补齐遗漏的检查项。",
      "ref":"private-reference", "expires": Date().addingTimeInterval(300).timeIntervalSince1970 * 1000]
    tickets.insert(ticket, at:0)
    data["tickets"] = tickets
    return data
  }

  static func harnessReport() -> DeskObject {
    var detail = (harnessFixture()["trials"] as! [DeskObject])[0]
    detail["summary"] = """
      并行，k=1 · 复用已批准经验 否
      Ref（无额外步骤） · 命中 0/1，重复 1，补丁 0/0，原文保留，2 行
      通用（去重） · 命中 0/1，重复 0，补丁 0/0，原文保留，1 行
      领域（补漏） · 命中 1/1，重复 1，补丁 0/0，原文保留，3 行
      组合（本地组合修订） · 命中 1/1，重复 0，补丁 0/0，原文保留，2 行
      建议采用组合结果
      """
    let a = "- 核对发布清单", b = "\n- 记录回退步骤"
    detail["variants"] = [
      ["id":"reference", "output":a + "\n" + a], ["id":"general", "output":a],
      ["id":"domain", "output":a + "\n" + a + b], ["id":"combined", "output":a + b]]
    return detail
  }

  static func checkHarness() {
    let note = "例程内容已变更，未写入。"
    precondition(BotPanel.statusLabel(SineItem(["status":"blocked","statusNote":note])) == note)
    precondition(BotPanel.statusLabel(SineItem(["status":"completed","statusNote":note])) == "已完成")
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    model.receive("botInbox",studioFixture())
    let off = bots.bots[0]
    precondition(off.count("evo_enabled") == 0)
    let order = bots.bots.map(\.id)
    let moved = BotDrop.ordered(order,from:"b0",to:"b1")!
    precondition(moved[0] == "b1" && moved[1] == "b0" && BotDrop.ordered(order,from:"b0",to:"b0") == nil)
    precondition(BotDrop.orderedByIndex(order,from:"b0",insertionIndex:2) == moved)
    precondition(BotDrop.orderedByIndex(order,from:"b0",insertionIndex:1) == nil)
    bots.beginCreateCard(model,botId:"gone")
    precondition(!bots.cardCreatorOpen)
    bots.reorderTracks(model,moved,expected:Array(order.reversed()))
    precondition(posted.isEmpty)
    let handle = TrackReorderController()
    var emitted = [[String]]()
    func configure(_ ids:[String], _ allowed:Bool = true) {
      handle.configure(canReorder:allowed,orderIds:ids,tint:.labelColor,
                       onCommit:{emitted.append($0)},onDraggingChange:{_ in})
    }
    configure(order)
    let stale = handle.makeContextMenu(for:order[0],orderIds:order,canReorder:true)
    configure(moved)
    stale.performActionForItem(at:1)
    configure(order,false)
    stale.performActionForItem(at:1)
    precondition(emitted.isEmpty)
    configure(order)
    stale.performActionForItem(at:1)
    precondition(emitted.isEmpty)
    let current = handle.makeContextMenu(for:order[0],orderIds:order,canReorder:true)
    precondition(current.items.map { $0.identifier?.rawValue } == ["track.up","track.down"])
    current.performActionForItem(at:1)
    precondition(emitted == [moved])
    bots.reorderTracks(model,moved,expected:order)
    precondition(posted.first?.strings("expected_order") == order)
    precondition(posted.count == 1 && posted[0].strings("ids") == moved)
    model.receive("botResult",["requestId":posted.last!["requestId"]])
    var data = harnessFixture()
    model.receive("botInbox",data)
    precondition(bots.bots[0].count("evo_enabled") == 1 && bots.trials.first?.id == "trial")
    let groups = BotStudio.clipGroups(bots.jobs.filter { $0["botId"] == "b0" })
    precondition(groups.count == 4 && groups.first?.id == "coordinator")
    let children = groups[0].children
    precondition(children.map { TrialClips.label($0["variant"]) } == ["Ref","通用","领域"])
    let live = bots.tickets[0]
    precondition(bots.needsAttention(groups[0].id) && !bots.needsAttention(children[0].id))
    precondition(live["kind"] == "experience.append" && live["jobId"] == groups[0].id)
    precondition(BotApprovalCard.preview(live)?.title.contains("EXPERIENCE.md") == true)
    let window = StudioWindow(contentRect:NSRect(x:0,y:0,width:1340,height:900),
      styleMask:[.borderless],backing:.buffered,defer:false)
    host.window = window
    func render<V: View>(_ v: V, width: CGFloat, height: CGFloat, proof: String? = nil) {
      window.setContentSize(NSSize(width:width,height:height))
      let view = NSHostingView(rootView:v.frame(width:width,height:height))
      window.contentView = view
      RunLoop.main.run(until:Date().addingTimeInterval(0.06))
      window.layoutIfNeeded()
      view.layoutSubtreeIfNeeded()
      let image = view.bitmapImageRepForCachingDisplay(in:view.bounds)!
      view.cacheDisplay(in:view.bounds,to:image)
      precondition(image.pixelsWide >= Int(width) && image.pixelsHigh >= Int(height))
      if let proof, let path = ProcessInfo.processInfo.environment["DIVANO_EVIDENCE_DIR"] {
        let destination = URL(fileURLWithPath:path).appendingPathComponent(proof + ".png")
        try! image.representation(using:.png,properties:[:])!.write(to:destination,options:.atomic)
      }
    }
    window.setVisibility(true)
    ScopeView.frames = 0
    bots.selectedBot = "b2"
    bots.target = "j2-0"
    render(SineHome(model:model),width:1340,height:900,proof:"workbench")
    window.appearance = NSAppearance(named:.aqua)
    render(SineHome(model:model),width:900,height:640,proof:"workbench-compact")
    render(SineHome(model:model),width:854,height:640,proof:"workbench-minimum")
    render(SineHome(model:model),width:1125,height:740,proof:"workbench-standard")
    window.appearance = nil
    bots.choose("b0")
    precondition(bots.tracks(solo:"").count == 6 && ScopeView.frames == 0 && posted.count == 1)
    render(BotApprovalCard(model:model,bots:bots,ticket:live),width:540,height:440)
    print("PASS workbench entry, drag reorder, ordered Ref/general/domain clips, six idle tracks = 0 frames")
    bots.comparing = true
    let form: DeskObject = ["botId":"b0","generation":7,"once":true,"draft":"- 检查\n- 检查"]
    bots.send(model,"harness.startTrial",form)
    let key = posted.last!["key"]
    precondition(UUID(uuidString:key) != nil)
    model.receive("botResult",["requestId":posted.last!["requestId"], "issue":"操作未确认，请刷新核对。没有自动重发。"])
    precondition(posted.count == 2)
    bots.send(model,"harness.startTrial",form)
    precondition(posted.last?["key"] == key)
    model.receive("botResult",["requestId":posted.last!["requestId"], "id":"trial"])
    precondition(posted.last?["method"] == "harness.getTrial" && posted.last?["trialId"] == "trial")
    model.receive("botResult",["requestId":posted.last!["requestId"], "trial":["id":"old"]])
    precondition(bots.trial == nil)
    bots.send(model,"harness.getTrial",["trialId":"trial"])
    model.receive("botResult",["requestId":posted.last!["requestId"], "trial":harnessReport()])
    precondition(bots.trial?.items("variants").map(\.id) == ["reference","general","domain","combined"])
    let history: [DeskObject] = (0..<32).map {
      ["id":"trial\($0)","botId":"b0","status":"completed","k":1,"engine":"deterministic",
       "createdAt":1_798_200_000_000 - $0 * 3600000]
    }
    bots.send(model,"harness.listTrials",["botId":"b0"])
    model.receive("botResult",["requestId":posted.last!["requestId"],"trialHistory":history])
    precondition(bots.trialHistory.count == 32 && bots.nextTrial == "trial31")
    bots.send(model,"harness.listTrials",["botId":"b0","beforeId":bots.nextTrial])
    model.receive("botResult",["requestId":posted.last!["requestId"],"trialHistory":[["id":"older","botId":"b0"]]])
    precondition(bots.trialHistory.count == 33 && bots.nextTrial.isEmpty)
    render(HarnessSheet(model:model,bots:bots,botId:"b0"),width:836,height:604,proof:"harness-offline")

    let offline = HarnessEngine.deterministic, online = HarnessEngine.model
    precondition(offline.cost(2,readOnly:false).contains("零额度") && offline.workers(2) == 3)
    precondition(online.cost(1,readOnly:false).contains("5–6") && online.workers(1) == 4)
    precondition(online.cost(2,readOnly:false).contains("10–11") && online.workers(2) == 8)
    precondition(online.cost(2,readOnly:true).contains("10 次"))
    let goal = "逐项整理发布清单"
    let input = online.input(goal,jobId:nil,adopt:"domain")
    precondition(input["goal"] as? String == goal && input["draft"] == nil)
    precondition(input["adopt"] as? String == "auto" && input["engine"] as? String == "model")
    precondition(offline.input(goal,jobId:nil,adopt:"domain")["draft"] as? String == goal)
    precondition(online.input(goal,jobId:"history",adopt:"auto")["goal"] == nil)
    let currentSource: DeskObject = [
      "id":"current", "botId":"b0", "status":"completed", "actionKind":"provider.send",
      "reply":"历史来源", "sourceStatus":"available"]
    precondition(SineItem(currentSource).usableTrialSource(for:"b0"))
    precondition(!SineItem(currentSource).usableTrialSource(for:"b1"))
    for state in ["stale","unverified",""] {
      var ineligible = currentSource
      ineligible["sourceStatus"] = state
      precondition(!SineItem(ineligible).usableTrialSource(for:"b0"))
    }
    let unknown = SineItem(["actionKind":"harness.model","trialId":"trial","attempt":1])
    precondition(unknown.verificationNotice.contains("不会自动重发"))
    var lanes = [groups[0].job]
    for round in 1...2 {
      for role in ["domain","analysis","reference","general"] {
        lanes.insert(SineItem(["botId":"b0","trialId":"trial","trialRound":round,
          "variant":role,"status":round == 1 ? "completed" : "queued","id":"\(role)\(round)"]),at:0)
      }
    }
    precondition(BotStudio.clipGroups(lanes)[0].children.map(\.id) == ["reference1","general1","domain1"])
    let lane = lanes.firstIndex { $0.id == "analysis2" }!
    lanes[lane] = SineItem(lanes[lane].raw.merging(["status":"running"]) { _, new in new })
    precondition(BotStudio.clipGroups(lanes)[0].children.map(\.id) == ["reference2","general2","domain2"])

    bots.clearTrials()
    var fixture = data, trial = harnessReport()
    trial["engine"] = "model"
    trial["authorizationStatus"] = "pending"
    trial["proposalStatus"] = nil
    trial["proposalKind"] = nil
    trial["status"] = "queued"
    let title = "批准将本轮对照输入和中间结果发送至指定模型？"
    var grant = live.raw
    grant["kind"] = "harness.authorize"
    grant["title"] = title
    grant["card"] = live["card"].replacingOccurrences(of:live["title"],with:title)
    grant["rationale"] = "仅授权本次模型对照，预计每轮消耗普通任务 3–4 倍额度。"
    grant["prompt"] = "L3 · 离线测试模型 · 1 轮 · 预计 5–6 次模型调用\n沿用原账号和模型，通过 Codex · OpenAI 单次请求发送，中断后不自动重发。\n临时只读沙箱（--sandbox read-only），禁用外网、搜索和全部工具。\n任务目标\n" + goal
    fixture["trials"] = [trial]
    fixture["tickets"] = [grant]
    model.receive("botInbox",fixture)
    precondition(bots.trials[0]["authorizationStatus"] == "pending")
    precondition(BotApprovalCard.preview(bots.tickets[0])?.title == title)
    render(HarnessSheet(model:model,bots:bots,botId:"b0"),width:836,height:604,proof:"harness-consent")
    render(BotApprovalCard(model:model,bots:bots,ticket:bots.tickets[0]),width:550,height:460)
    let baseLine = "核对发布清单"
    let full = baseLine + "\n记录回退步骤"
    let variants = [["id":"reference","output":baseLine],["id":"general","output":"- "+baseLine],
      ["id":"domain","output":full],["id":"combined","output":full]]
    var sample: DeskObject = ["round":1,"general":"将发布事项分条列出，逐项自检。",
      "domain":"对照发布材料，逐项检查回退步骤。","variants":variants,
      "adopted":"domain","rationale":"领域 · 对照材料补齐了基线漏掉的回退项。\n「记录回退步骤」"]
    trial["status"] = "completed"
    trial["authorizationStatus"] = "approved"
    trial["proposalKind"] = "experience.append"
    trial["proposalStatus"] = "pending"
    trial["adopted"] = "domain"
    trial["k"] = 2
    trial["lesson"] = "整理发布清单时，从材料中逐项核对回退步骤。"
    trial["summary"] = "模型对照 · 2 轮 · 采用领域"
    trial["variants"] = variants
    let firstRound = sample
    sample["round"] = 2
    sample["general"] = "按原始顺序复核全部材料，保留原句。"
    trial["rounds"] = [firstRound,sample]
    fixture["trials"] = [trial]
    fixture["tickets"] = [live.raw]
    model.receive("botInbox",fixture)
    bots.send(model,"harness.getTrial",["trialId":"trial"])
    model.receive("botResult",["requestId":posted.last!["requestId"], "trial":trial])
    precondition(bots.trial?.items("rounds").last?.items("variants").count == 4)
    precondition(bots.trials[0].trialPublication == "经验提案 · 待审批")
    render(HarnessSheet(model:model,bots:bots,botId:"b0"),width:836,height:604,proof:"harness-model")
    var retained = trial
    retained["selectedRound"] = 1
    retained["lesson"] = nil
    retained["proposalStatus"] = nil
    retained["proposalKind"] = nil
    retained["summary"] = "模型对照 · 2 轮 · 保留首轮领域\n首轮相对原始 Ref 有已核实改进。第二轮未保留首轮内容或未核实新增收益。未生成写入提案。"
    sample["adopted"] = "reference"
    sample["rationale"] = "未核实到有依据的净改进。"
    retained["rounds"] = [firstRound, sample]
    render(ModelTrialReport(report:SineItem(retained)).frame(width:480,height:412)
      .background(StudioInk.desk).preferredColorScheme(.dark),width:480,height:412,proof:"harness-retained")
    var interrupted: DeskObject = ["id":"trial","botId":"b0","engine":"model","status":"failed",
      "authorizationStatus":"approved", "k":1]
    let phases = ["propose","reference","general","domain","compose","reflect"]
    interrupted["progress"] = phases.map { phase -> DeskObject in
      var step: DeskObject = ["phase":phase,"round":1,
        "status":phase == "reflect" ? "outcome_unknown" : "confirmed_success"]
      if let answer = variants.first(where: { $0["id"] == phase }) { step["output"] = answer["output"] }
      return step
    }
    let progress = SineItem(interrupted)
    precondition(progress.hasTrialReport && !SineItem(["engine":"model","status":"running"]).hasTrialReport)
    precondition(progress.items("progress").map(InterruptedTrialReport.receipt) ==
      ["已确认","已确认","已确认","已确认","已确认","待核对"])
    precondition(progress["lesson"].isEmpty && progress["adopted"].isEmpty)
    render(InterruptedTrialReport(report:progress).frame(width:480,height:540)
      .background(StudioInk.desk).preferredColorScheme(.dark),width:480,height:540,proof:"harness-progress")
    print("PASS verified history selection, retained round and interrupted read-only progress")
    for (state, word) in [("reconfirm","需重审"),("applied","已生效"),("revoked","已撤销")] {
      trial["proposalStatus"] = state
      fixture["trials"] = [trial]
      if state != "reconfirm" { fixture["tickets"] = [DeskObject]() }
      model.receive("botInbox",fixture)
      precondition(bots.trials[0].trialPublication.contains(word))
      precondition(bots.needsAttention("coordinator") == (state == "reconfirm"))
    }
    precondition(ScopeView.frames == 0)
    model.receive("botInbox",data)
    print("PASS offline/model inputs, L3 consent, two round outputs, live proposal states and idle clocks")
    window.contentView = nil
    window.setVisibility(false)
    bots.comparing = false
    bots.clearTrials()
    bots.openClip(model,"general")
    precondition(model.panel == nil && posted.last?["jobId"] == "general")
    model.receive("botResult",["requestId":posted.last!["requestId"]])
    model.closePanel()
    bots.openClip(model,"coordinator")
    precondition(model.panel == nil && bots.target == "coordinator")
    bots.decide(model,live,"approve")
    precondition(posted.last?["method"] == "approvals.decide" && posted.last?["ref"] == live["ref"])
    precondition(posted.allSatisfy { $0.raw["token"] == nil && $0.raw["decision_token"] == nil })
    let count = posted.count
    model.receive("botResult",["requestId":posted.last!["requestId"]])
    data["tickets"] = [DeskObject]()
    model.receive("botInbox",data)
    bots.decide(model,live,"approve")
    precondition(posted.count == count && !bots.needsAttention("coordinator"))
    bots.comparing = true
    bots.send(model,"harness.listTrials",["botId":"b0"])
    model.receive("botInbox",["reset":true])
    model.receive("botResult",["requestId":posted.last!["requestId"],"trialHistory":history])
    precondition(!bots.comparing && bots.trials.isEmpty && bots.trialHistory.isEmpty && bots.trial == nil)
    print("PASS report pagination, ambiguous trial retry, EXPERIENCE.md card, private refs, revocation and reset")
  }

  static func checkStudioStartup() {
    let source = SineItem(studioFixture())
    var legacy = source.items("bots")[0].raw
    legacy["provider"] = "gemini"
    legacy["model"] = "gemini-2.5-pro"
    for state in ["syncing", "empty", "paused", "archived", "legacy"] {
      let host = Workbench()
      let model = host.session, bots = model.botSlice
      var posted = [SineItem]()
      model.post = { posted.append(SineItem($0)); return true }
      model.online = true
      var rows = [DeskObject]()
      if state == "legacy" { rows = [legacy] }
      if ["paused", "archived"].contains(state) {
        rows = source.items("bots").map { $0.raw.merging(["status":state]) { _, new in new } }
      }
      if state != "syncing" {
        model.receive("botInbox", ["bots":rows, "jobs":state == "legacy" ? [source.items("jobs")[1].raw] : []])
      }
      let window = StudioWindow(contentRect:NSRect(x:0,y:0,width:854,height:640),
        styleMask:[.borderless],backing:.buffered,defer:false)
      host.window = window
      let view = NSHostingView(rootView:SineHome(model:model).frame(width:854,height:640))
      window.contentView = view
      window.layoutIfNeeded()
      view.layoutSubtreeIfNeeded()
      RunLoop.main.run(until: Date().addingTimeInterval(0.05))
      precondition(view.bounds.width >= 854 && view.bounds.height >= 640)
      precondition(!posted.contains {
        ["workbench.create","bots.create","jobs.dispatch","workbench.send","harness.startTrial"].contains($0["method"])
      }, "Unexpected automatic creation or dispatch on \(state)")
      if state == "paused" {
        precondition(bots.tracks(solo:"").count == rows.count && bots.bots.allSatisfy { $0["status"] == "paused" })
      } else if state == "archived" {
        precondition(bots.tracks(solo:"").isEmpty)
      } else if state == "legacy" {
        precondition(bots.bots.first?["provider"] == "gemini" && bots.jobs.first?.id == "j0-1")
        let bot = bots.bots[0]
        bots.newTask(bot.id)
        let key = bots.draftKey(bot.id,"")
        bots.drafts[key] = "旧来源仅供查看"
        bots.sendTurn(model,bot:bot,previous:"",text:"旧来源仅供查看",draftKey:key)
        precondition(!posted.contains { $0["method"] == "workbench.send" } && bots.drafts[key] == "旧来源仅供查看")
      }
      window.contentView = nil
    }
    print("PASS syncing, empty, paused, archived and legacy workbenches never create a Bot or dispatch")
  }

  static func checkStudioLayout() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice, layout = bots.layout
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    model.receive("botInbox", studioFixture())
    bots.openClip(model, "j0-0")
    layout.collapsed = false
    layout.resetWidth()
    let sizes: [CGFloat] = [854,900,1125,1340]
    for size in sizes {
      precondition(abs(layout.width(size) - max(216, min(294, size * 0.222))) < 1)
      layout.resize(1, available:size)
      precondition(layout.width(size) == 216)
      layout.resize(900, available:size)
      precondition(abs(layout.width(size) - min(520, size * 0.45, size - 480)) < 1)
      layout.resetWidth()
    }
    layout.resize(512, available:1340)
    precondition(layout.width(854) == 374 && layout.width(1340) == 512)
    let initialDensity = layout.density
    for (density, width) in [CGFloat(130),155,195].enumerated() {
      layout.density = density
      precondition(layout.clipWidth == width)
    }
    layout.density = initialDensity
    layout.collapsed = true
    precondition(layout.width(1125) == 0)
    precondition(bots.target == "j0-0" && bots.selectedBot == "b0")
    bots.openClip(model, "j1-0")
    precondition(!layout.collapsed && layout.width(1340) == 512 && bots.target == "j1-0")
    layout.resetWidth()
    precondition(layout.width(1340) == 294 && posted.isEmpty)
    precondition(layout.usesOverlay(695) && !layout.usesOverlay(696))
    let domain = "sine.check.layout." + UUID().uuidString
    let preferences = UserDefaults(suiteName:domain)!
    defer { preferences.removePersistentDomain(forName:domain) }
    let editing = WorkbenchLayout(defaults:preferences)
    editing.resize(460, available:1125)
    editing.resize(480, available:1125)
    precondition(WorkbenchLayout(defaults:preferences).storedWidth == nil)
    editing.commitWidth()
    editing.density = -1
    precondition(editing.clipWidth == 96 && WorkbenchLayout.cardHeight(for: 60) == 44)
    editing.setTrackHeight(220, for:"track-A")
    precondition(editing.trackHeight(for:"track-A") == 180 && editing.trackHeight(for:"track-B") == 60)
    precondition(WorkbenchLayout(defaults: preferences).trackHeight(for:"track-A") == 60)
    editing.commitTrackHeight(for:"track-A")
    precondition(WorkbenchLayout(defaults: preferences).trackHeight(for:"track-A") == 180)
    editing.resetTrackHeight(for:"track-A")
    precondition(WorkbenchLayout(defaults: preferences).trackHeight(for:"track-A") == 60)
    editing.density = 2
    editing.collapsed = true
    let restored = WorkbenchLayout(defaults:preferences)
    precondition(restored.collapsed && restored.clipWidth == 195)
    restored.collapsed = false
    precondition(restored.width(854) == 374 && restored.width(1340) == 480)
    restored.resetWidth()
    precondition(WorkbenchLayout(defaults:preferences).width(1340) == 294)
    print("PASS local pane limits at four window widths, drag commit, preference restoration, collapse and clip density")
  }

  static func checkCollapsedTracks() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    model.receive("botInbox", studioFixture())
    func deliver(_ request: SineItem) {
      let row = bots.jobs.first { $0.id == request["jobId"] }!
      model.receive("botResult", ["requestId": request["requestId"], "history": [row.raw]])
    }
    bots.openClip(model, "j0-1")
    let late = posted.last!
    bots.openClip(model, "j1-1")
    deliver(posted.last!)
    let before = posted.count
    bots.layout.collapsed = true
    bots.selectTrack(model, "b2")
    precondition(bots.layout.collapsed && bots.target.isEmpty)
    bots.selectTrack(model, "b1")
    precondition(bots.layout.collapsed && bots.history.last?.id == "j1-1")
    bots.selectTrack(model, "b0")
    deliver(late)
    precondition(bots.layout.collapsed && bots.target == "j0-1" && bots.history.isEmpty)
    precondition(posted.count == before)
    bots.expandConversation(model)
    precondition(!bots.layout.collapsed && posted.count == before + 1)
    precondition(posted.last?["jobId"] == "j0-1")
    bots.layout.collapsed = true
    bots.expandConversation(model)
    precondition(posted.count == before + 1)
    deliver(posted.last!)
    precondition(bots.history.last?.id == "j0-1")
    bots.layout.collapsed = true
    bots.openClip(model, "j0-1")
    precondition(!bots.layout.collapsed && posted.count == before + 1)

    var published = [String]()
    let observer = bots.$history.dropFirst().sink { published.append($0.last?.id ?? "") }
    for _ in 0..<50 {
      bots.selectTrack(model, "b1")
      bots.selectTrack(model, "b1")
      bots.selectTrack(model, "b0")
    }
    observer.cancel()
    precondition(published == Array(repeating: ["j1-1", "j0-1"], count: 50).flatMap { $0 })
    precondition(posted.count == before + 1)
    print("PASS cached track switches publish one page each, without blank frames or extra reads")

    bots.layout.collapsed = true
    bots.newTask("b2")
    precondition(!bots.layout.collapsed && bots.target.isEmpty && bots.selectedBot == "b2")
    print("PASS collapsed track selection defers uncached history, preserves cache and reopens on explicit intent")
  }

  static func checkStudioReads() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    var data = studioFixture()
    model.receive("botInbox", data)
    func select(_ job: String, _ bot: String) {
      bots.openClip(model, job)
      precondition(bots.target == job && bots.selectedBot == bot && !bots.busy)
      precondition(bots.history.isEmpty || bots.history.last?.id == job)
      precondition(bots.detail == nil || bots.detail?.child("job").id == job)
    }
    func complete(_ request: SineItem, _ text: String) {
      let id = request["jobId"]
      var row = bots.jobs.first { $0.id == id }!.raw
      row["reply"] = text
      model.receive("botResult", ["requestId":request["requestId"], "history":[row]])
    }
    select("j0-1", "b0")
    select("j1-1", "b1")
    select("j2-1", "b2")
    precondition(posted.map { $0["jobId"] } == ["j0-1","j1-1","j2-1"])
    precondition(posted.allSatisfy { $0["method"] == "workbench.history" })
    complete(posted[1], "B")
    precondition(bots.target == "j2-1" && bots.history.isEmpty && posted.count == 3)
    precondition(posted[2]["method"] == "workbench.history" && posted[2]["jobId"] == "j2-1")
    precondition(Set(posted.map { $0["requestId"] }).count == 3)
    complete(posted[2], "C")
    complete(posted[0], "A")
    precondition(bots.history.last?["reply"] == "C" && bots.target == "j2-1" && bots.selectedBot == "b2")
    bots.choose("b0")
    precondition(bots.selectedBot == "b0" && bots.target == "j0-1")
    bots.choose("b2")
    precondition(bots.selectedBot == "b2" && bots.target == "j2-1")

    // Same ID, newer version. The first A must not supply either content or an error to the second A.
    select("j0-2","b0")
    let oldA = posted.last!
    precondition(oldA["jobId"] == "j0-2")
    select("j1-2","b1")
    let oldB = posted.last!
    precondition(oldB["jobId"] == "j1-2")
    var rows = data["jobs"] as! [DeskObject]
    let index = rows.firstIndex { $0["id"] as? String == "j0-2" }!
    rows[index]["updatedAt"] = 1_798_200_000_999.0
    data["jobs"] = rows
    model.receive("botInbox", data)
    select("j0-2","b0")
    model.receive("botResult", ["requestId":oldB["requestId"], "issue":"已离开的任务读取失败"])
    let newA = posted.last!
    precondition(newA["jobId"] == "j0-2" && newA["requestId"] != oldA["requestId"])
    complete(newA, "A2")
    complete(oldA, "A1")
    precondition(bots.issue.isEmpty && bots.target == "j0-2" && bots.selectedBot == "b0")
    precondition(bots.history.last?["reply"] == "A2")

    select("j3-1","b3")
    let prior = posted.last!
    precondition(prior["jobId"] == "j3-1")
    let live = bots.tickets[0]
    precondition(bots.isAvailable(live))
    bots.disconnected()
    precondition(!bots.isAvailable(live))
    model.receive("botInbox", data)
    select("j3-1","b3")
    let current = posted.last!
    precondition(current["jobId"] == "j3-1" && current["requestId"] != prior["requestId"])
    complete(current, "本次连接")
    complete(prior, "旧连接")
    precondition(bots.history.last?["reply"] == "本次连接" && bots.target == "j3-1")
    bots.send(model, "workbench.info", ["botId":"b0"])
    let first = posted.last!
    bots.send(model, "workbench.info", ["botId":"b1"])
    let second = posted.last!
    precondition(!bots.busy && first["botId"] == "b0" && second["botId"] == "b1")
    model.receive("botResult", ["requestId":second["requestId"], "info":["folder":"folder-B"]])
    model.receive("botResult", ["requestId":first["requestId"], "info":["folder":"folder-A"]])
    precondition(bots.info.id == "b1" && bots.info["folder"] == "folder-B" && bots.target == "j3-1")
    let start = posted.count
    select("j4-1", "b4")
    select("j4-1", "b4")
    let repeated = Array(posted.dropFirst(start))
    precondition(!repeated.isEmpty && repeated.allSatisfy { $0["method"] == "workbench.history" && $0["jobId"] == "j4-1" })
    complete(repeated.last!, "当前结果")
    for request in repeated.dropLast() { complete(request, "迟到结果") }
    precondition(bots.target == "j4-1" && bots.history.last?["reply"] == "当前结果")
    let readCount = posted.count
    bots.choose("b5")
    precondition(bots.history.isEmpty)
    bots.choose("b4")
    precondition(bots.history.last?["reply"] == "当前结果" && posted.count == readCount)
    bots.choose("b5")
    var changed = data["jobs"] as! [DeskObject]
    let changedIndex = changed.firstIndex { $0["id"] as? String == "j4-1" }!
    changed[changedIndex]["updatedAt"] = 1_798_200_001_999.0
    data["jobs"] = changed
    model.receive("botInbox", data)
    bots.choose("b4")
    precondition(bots.target == "j4-1" && bots.history.isEmpty)
    bots.openClip(model, "j4-1")
    precondition(posted.last?["jobId"] == "j4-1" && posted.count == readCount + 1)
    print("PASS transcript reuse scoped to completed owner, task, revision and connection")
    print("PASS repeated clicks, A-B-C, versioned A-B-A, per-Bot selection, reconnect and stale settings")
  }

  static func checkStudioDrafts() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    model.receive("botInbox", studioFixture())
    let a = bots.bots[0], b = bots.bots[1]
    bots.newTask(a.id)
    let exact = String(repeating:"🌊",count:30)
    precondition(BotChoice.validName(exact) && !BotChoice.validName(exact + "x"))
    let source = SineItem(["botId":a.id,"status":"completed","actionKind":"provider.send",
      "sourceStatus":"available","reply":"完成"])
    var owner = a.raw
    owner["fanout"] = 4
    precondition(source.canImprove(with:SineItem(owner)))
    for field in ["paused", "archived", "active"] {
      owner["status"] = field
      if field == "active" { owner["provider"] = "gemini" }
      precondition(!source.canImprove(with:SineItem(owner)))
    }
    let first = bots.draftKey(a.id, "")
    precondition(!first.isEmpty && first != a.id + "/")
    let text = "第一段\n第二段 👩🏽‍💻"
    bots.drafts[first] = text
    bots.composer.efforts[first] = "low"
    for _ in 0..<3 {
      bots.sendTurn(model,bot:a,previous:"",text:text,draftKey:first,thinking:"low")
    }
    precondition(posted.count == 1 && bots.busy)
    let sent = posted[0]
    precondition(sent["method"] == "workbench.send" && sent["botId"] == a.id && sent["previous"].isEmpty)
    precondition(sent["prompt"] == text && sent["thinking_level"] == "low")
    precondition(UUID(uuidString:sent["key"]) != nil && sent.count("generation") == 7)
    bots.newTask(b.id)
    let next = bots.draftKey(b.id, "")
    precondition(next != first && bots.selectedBot == b.id)
    bots.drafts[next] = "B 的输入"
    bots.choose(a.id)
    precondition(bots.draftKey(a.id, "") == first && bots.drafts[first] == text)
    bots.drafts[first] = "A 的新版本"
    bots.choose(b.id)
    model.receive("botResult", ["requestId":sent["requestId"], "id":"accepted-A"])
    precondition(bots.selectedBot == b.id && bots.target.isEmpty && !bots.busy)
    precondition(bots.drafts[first] == "A 的新版本" && bots.drafts[next] == "B 的输入" && posted.count == 1)

    bots.newTask(a.id)
    let second = bots.draftKey(a.id, "")
    precondition(second != first && bots.drafts[second, default:""].isEmpty)
    bots.drafts[second] = text
    func submit(_ effort: String) -> SineItem {
      let count = posted.count
      bots.composer.efforts[second] = effort
      bots.sendTurn(model,bot:a,previous:"",text:text,draftKey:second,thinking:effort)
      precondition(posted.count == count + 1 && posted.last?["method"] == "workbench.send")
      return posted.last!
    }
    let high = submit("high")
    precondition(high["thinking_level"] == "high" && high["key"] != sent["key"])
    model.receive("botResult", ["requestId":high["requestId"], "issue":"结果不明，请先核对"])
    precondition(bots.drafts[second] == text && posted.count == 2)
    let retry = submit("high")
    precondition(retry["key"] == high["key"] && retry["requestId"] != high["requestId"])
    model.receive("botResult", ["requestId":retry["requestId"], "issue":"未入队"])
    let changed = submit("low")
    precondition(changed["key"] != retry["key"] && changed["thinking_level"] == "low")
    bots.choose(b.id)
    model.receive("botResult", ["requestId":changed["requestId"], "id":"accepted-second"])
    precondition(bots.selectedBot == b.id && bots.drafts[second] == nil && bots.drafts[next] == "B 的输入")
    precondition(bots.drafts[first] == "A 的新版本")
    let before = posted.count
    bots.disconnected()
    model.online = false
    bots.drafts[next] = "离线补充"
    bots.sendTurn(model,bot:b,previous:"",text:"离线补充",draftKey:next)
    model.online = true
    model.receive("botInbox", studioFixture())
    model.receive("botResult", ["requestId":sent["requestId"], "id":"accepted-A"])
    precondition(posted.count == before && bots.drafts[next] == "离线补充" && bots.drafts[first] == "A 的新版本")
    bots.choose(a.id)
    bots.newTask(a.id)
    let activeKey = bots.draftKey(a.id, "")
    bots.drafts[activeKey] = text
    bots.sendTurn(model,bot:a,previous:"",text:text,draftKey:activeKey)
    let pendingA = posted.last!
    precondition(pendingA["thinking_level"] == "default" && bots.draftBusy(activeKey))
    bots.choose(b.id)
    bots.sendTurn(model,bot:b,previous:"",text:"离线补充",draftKey:next)
    let pendingB = posted.last!
    precondition(pendingA["requestId"] != pendingB["requestId"] && bots.draftBusy(next))
    bots.drafts[activeKey] = "另一个版本"
    bots.drafts[activeKey] = text
    model.receive("botResult", ["requestId":pendingB["requestId"], "id":"accepted-B"])
    precondition(!bots.draftBusy(next) && bots.draftBusy(activeKey) && bots.target == "accepted-B")
    model.receive("botResult", ["requestId":pendingA["requestId"], "id":"late-A"])
    precondition(!bots.busy && bots.drafts[activeKey] == text && bots.target == "accepted-B")
    print("PASS separate new drafts, rapid submit, late acknowledgements, frozen effort, retry keys and offline editing")
  }

  static func checkStudioMoves() {
    let ids = (1...65).map { "j\($0)" }
    let moved = TaskMoveDrop.reordered(ids,from:"j65",before:"j1")!
    precondition(moved == ["j65"] + ids.dropLast())
    precondition(TaskMoveDrop.reordered(moved,from:"j65",before:nil) == ids)
    let across = TaskMoveDrop.reordered(ids,from:"j4",before:"j35")!
    precondition(Array(across[31...34]) == ["j33","j34","j4","j35"])
    precondition(TaskMoveDrop.reordered(across,from:"j4",before:"j5") == ids)
    precondition(!TaskMoveDrop.canMove(ids,from:"other-track",to:"j2"))
    precondition(!TaskMoveDrop.canMove(ids,from:"j1",to:"other-track"))
    precondition(!TaskMoveDrop.canMove(ids + ["j1"],from:"j2",to:"j1"))
    precondition(!TaskMoveDrop.canMove(ids,from:"j1",to:"j1"))
    precondition(!TaskMoveDrop.canMove(ids,from:"j1",to:"j2"))
    precondition(!TaskMoveDrop.canMove(ids,from:"j65",to:nil))
    let roots = BotStudio.clipGroups(SineItem(harnessFixture()).items("jobs").filter { $0["botId"] == "b0" })
    let track = roots.map(\.id)
    precondition(!TaskMoveDrop.canMove(track,from:"general",to:track.last))
    precondition(TaskMoveDrop.reordered(track,from:"coordinator",before:nil)?.last == "coordinator")
    print("PASS two-way movement across 32-item boundaries, whole trial groups and invalid drops")
  }

  static func checkStudioCommands() {
    let host = Workbench()
    let menu = NSApp.mainMenu, windows = NSApp.windowsMenu
    defer { NSApp.windowsMenu = windows; NSApp.mainMenu = menu }
    host.installMenu()
    let items = NSApp.mainMenu!.items.flatMap { $0.submenu?.items ?? [] }
    func binding(_ key: String, _ flags: NSEvent.ModifierFlags) -> NSMenuItem {
      let matches = items.filter { $0.keyEquivalent.lowercased() == key && $0.keyEquivalentModifierMask == flags }
      precondition(matches.count == 1 && matches[0].target === host && matches[0].action != nil)
      return matches[0]
    }
    precondition(binding("n", [.command]).action == #selector(Workbench.startTask))
    precondition(binding("n", [.command,.shift]).action == #selector(Workbench.createBot))
    precondition(binding("k", [.command]).action == #selector(Workbench.searchTasks))
    precondition(binding(",", [.command]).action == #selector(Workbench.settings))
    precondition(!items.contains { item in
      ["新助手", "新群聊", "新话题", "团队与流程", "搜索助手"].contains { item.title.contains($0) }
    })
    precondition(Set(BotAppearanceChoice.waveforms.map(\.id)) == ["sine","square","sawtooth","noise"])
    precondition(Set(StudioInk.swatches.map(\.id)).count == 6)
    print("PASS native task, Bot, search and settings shortcuts without legacy dispatch menus")
  }

  static func checkStudioConsent() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    var data = studioFixture()
    model.receive("botInbox", data)
    let ticket = bots.tickets[0]
    bots.openClip(model,"j2-1")
    precondition(posted.count == 1 && posted[0]["method"] == "workbench.history")
    precondition(bots.isAvailable(ticket))
    bots.decide(model,ticket,"approve")
    bots.decide(model,ticket,"reject")
    precondition(posted.count == 2 && posted.last?["method"] == "approvals.decide")
    precondition(posted[1]["ref"] == ticket["ref"] && posted[1]["decision"] == "approve")
    precondition(posted[1].raw["token"] == nil && posted[1].raw["decision_token"] == nil)
    bots.openClip(model,"j0-0")
    precondition(bots.target == "j0-0" && bots.selectedBot == "b0")
    model.receive("botResult",["requestId":posted[0]["requestId"],"issue":"先前任务已失效"])
    precondition(bots.busy && !bots.isAvailable(ticket) && bots.issue.isEmpty)
    var replacement = ticket.raw
    replacement["id"] = "reissued"
    replacement["ref"] = "renewed-reference"
    data["tickets"] = [replacement]
    model.receive("botInbox",data)
    model.receive("botResult",["requestId":posted[1]["requestId"]])
    precondition(!bots.busy && bots.isAvailable(SineItem(replacement)) && !bots.isAvailable(ticket))
    bots.decide(model,ticket,"approve")
    precondition(posted.count == 2 && bots.target == "j0-0")
    precondition(bots.tickets[0].id == "reissued" && bots.tickets[0]["ref"] == "renewed-reference")
    print("PASS unblocked approval while reading, mutually exclusive decisions, replacement ticket and preserved focus")
  }

  static func checkStudioContinuation() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    var data = studioFixture()
    var jobs = data["jobs"] as! [DeskObject]
    jobs.append(SineItem(harnessFixture()).items("jobs").first { $0.id == "general" }!.raw)
    data["jobs"] = jobs
    model.receive("botInbox", data)
    let text = "待发送的内容"
    for id in ["j0-0", "j1-0", "j3-0", "general"] {
      let item = bots.jobs.first { $0.id == id }!
      let bot = bots.bots.first { $0.id == item["botId"] }!
      bots.openClip(model,id)
      let key = bots.draftKey(bot.id,id)
      bots.drafts[key] = text
      let before = posted.count
      for previous in ["",id] {
        bots.sendTurn(model,bot:bot,previous:previous,text:text,draftKey:key)
      }
      precondition(posted.count == before && bots.target == id && bots.drafts[key] == text)
    }
    let bot = bots.bots.first { $0.id == "b2" }!
    let job = bots.jobs.first { $0.id == "j2-0" }!
    bots.openClip(model,job.id)
    let read = posted.last!
    precondition(read["method"] == "workbench.history" && read["jobId"] == job.id)
    let key = bots.draftKey(bot.id,job.id)
    let body = String(repeating:"字",count:4094) + "🌊"
    bots.drafts[key] = body
    bots.composer.efforts[key] = "high"
    bots.sendTurn(model,bot:bot,previous:"",text:body,draftKey:key)
    precondition(posted.last?["requestId"] == read["requestId"] && bots.drafts[key] == body)
    model.receive("botResult", ["requestId":read["requestId"],"history":[job.raw]])
    bots.sendTurn(model,bot:bot,previous:job.id,text:body,draftKey:key,thinking:"high",bodyOnly:true)
    let write = posted.last!
    precondition(write["method"] == "workbench.send" && write.flag("bodyOnly"))
    precondition(write["previous"] == job.id && write["thinking_level"] == "high")
    precondition(write["prompt"].utf16.count == 4096 && write["prompt"] == body)
    model.receive("botResult", ["requestId":write["requestId"],"issue":"未完成发送"])
    precondition(bots.drafts[key] == body && bots.target == job.id)
    print("PASS locked continuation targets, explicit body-only choice and intact 4096-unit Unicode prompt")
  }

  static func checkStageOrdering() throws {
    let files = FileManager.default
    let dir = files.temporaryDirectory.appendingPathComponent("sine-uploads-" + UUID().uuidString)
    try files.createDirectory(at:dir, withIntermediateDirectories:false, attributes:[.posixPermissions:0o700])
    defer { try? files.removeItem(at:dir) }
    let drafts = WorkbenchDrafts(directory:dir)
    let key = drafts.newTask("b")
    drafts.texts[key] = "保留正文"
    let url = dir.appendingPathComponent("draft.txt")
    try Data("test".utf8).write(to:url)
    var staged = [PreparedDraftAttachment]()
    func next() -> PreparedDraftAttachment {
      let count = staged.count
      drafts.enqueueAttachmentURLs([url], for:key, canSend:{ true }, stage:{ staged.append($0) })
      let deadline = Date().addingTimeInterval(3)
      while staged.count == count && Date() < deadline { RunLoop.main.run(until:Date().addingTimeInterval(0.01)) }
      precondition(staged.count == count + 1)
      return staged.last!
    }
    func receipt(_ p:PreparedDraftAttachment) -> SineItem {
      SineItem(["key":p.key,"id":UUID().uuidString.lowercased(),"name":p.name,
                "mime":p.mime,"size":p.size,"digest":p.digest])
    }
    let a = next()
    drafts.removePendingAttachment(a.key, for:key)
    let b = next()
    precondition(!drafts.failActiveStaging(key:a.key, message:"过期"))
    precondition(!drafts.completeActiveStaging(response:receipt(a)))
    precondition(!drafts.completeActiveStaging(response:SineItem([:])))
    precondition(drafts.hasActivePendingAttachments(key) && drafts.attachmentIssues[key] == nil)
    precondition(drafts.completeActiveStaging(response:receipt(b)))
    precondition(drafts.attachmentList(key).count == 1 && !drafts.hasExpiredAttachments(key))
    let later = Date().addingTimeInterval(1801)
    precondition(drafts.refreshExpiredAttachmentIssues(for:key,at:later))
    drafts.removeExpiredAttachments(for:key,at:later)
    precondition(drafts.attachmentList(key).isEmpty && drafts.texts[key] == "保留正文")
    let c = next()
    drafts.handleOnlineChanged(false)
    drafts.handleOnlineChanged(true)
    precondition(!drafts.completeActiveStaging(response:receipt(c)))
    precondition(!drafts.hasActivePendingAttachments(key) && drafts.attachmentIDs(key).isEmpty)
    precondition(SineItem(["actionKind":"worktree.apply"]).completionLabel == "核验已应用的补丁")
    print("PASS cancelled, missing and disconnected attachment receipts, expiry and exact patch recovery")
  }

  static func checkStudioDraftStore() throws {
    let files = FileManager.default
    let directory = files.temporaryDirectory.appendingPathComponent("sine-check-" + UUID().uuidString, isDirectory:true)
    try files.createDirectory(at:directory, withIntermediateDirectories:false, attributes:[.posixPermissions:0o700])
    defer { try? files.removeItem(at:directory) }
    let path = directory.appendingPathComponent("drafts.json")
    let store = WorkbenchDrafts(directory:directory)
    let fresh = store.newTask("a"), reply = store.key("a","task"), other = store.newTask("b")
    precondition(Set([fresh,reply,other]).count == 3 && store.issue.isEmpty)
    store.texts[fresh] = "换行\n保留末尾空格 "
    store.efforts[fresh] = "high"
    store.texts[reply] = "续聊 🌊"
    store.efforts[reply] = "low"
    store.texts[other] = "另一个 Bot"
    precondition(store.hasUnsaved && store.flush() && !store.hasUnsaved)
    let info = try files.attributesOfItem(atPath:path.path)
    precondition((info[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    let restored = WorkbenchDrafts(directory:directory)
    precondition(restored.key("a","") == fresh && restored.key("a","task") == reply && restored.key("b","") == other)
    precondition(restored.texts == store.texts && restored.efforts == store.efforts && !restored.hasUnsaved)
    restored.clearIfUnchanged(fresh,text:store.texts[fresh]!,effort:"low")
    restored.clearIfUnchanged(reply,text:"旧版",effort:"low")
    precondition(restored.texts == store.texts && restored.efforts == store.efforts)
    restored.clearIfUnchanged(reply,text:"续聊 🌊",effort:"low")
    precondition(restored.flush())
    let clean = WorkbenchDrafts(directory:directory)
    precondition(clean.texts[reply] == nil && clean.efforts[reply] == nil && clean.texts[other] == store.texts[other])

    // A changed destination may contain a different user's draft. Leave both the file and memory intact.
    let saved = directory.appendingPathComponent("saved")
    let original = try Data(contentsOf:path)
    try files.moveItem(at:path,to:saved)
    try files.createSymbolicLink(at:path,withDestinationURL:saved)
    clean.texts[other] = "待重试"
    precondition(!clean.flush() && clean.hasUnsaved && clean.texts[other] == "待重试" && !clean.issue.isEmpty)
    let unsafe = WorkbenchDrafts(directory:directory)
    precondition(!unsafe.issue.isEmpty && unsafe.texts.isEmpty)
    let unchanged = try Data(contentsOf:saved)
    precondition(unchanged == original)
    unsafe.texts[other] = "重试保留"
    precondition(!unsafe.flush() && unsafe.hasUnsaved)
    try files.removeItem(at:path)
    precondition(unsafe.flush() && !unsafe.hasUnsaved && unsafe.issue.isEmpty)
    precondition(!clean.flush() && clean.hasUnsaved)
    let fields = Data("intent".utf8)
    let key = unsafe.submissionKey(other, fields:fields)
    let resumed = WorkbenchDrafts(directory:directory)
    precondition(resumed.texts[other] == "重试保留" && key != nil && resumed.submissionKey(other,fields:fields) == key)
    resumed.texts[other] = "新版本"
    resumed.texts[other] = "重试保留"
    precondition(resumed.submissionKey(other, fields:fields) != key)
    print("PASS private draft storage, interrupted edit protection, effort recovery and redirected file refusal")
  }

  static func checkStudioTrackBrowser() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    var bot = SineItem(studioFixture()).items("bots")[0].raw
    bot["orderRevision"] = 7
    let rows = (1...65).map { index -> DeskObject in
      ["id":"id-\(index)", "botId":"b0", "shortId":"#T-\(index)", "status":"completed",
       "createdAt":1000-index, "updatedAt":index.isMultiple(of:2) ? 10_800_000 : 3000]
    }
    var running = rows[1]
    running["status"] = "running"
    let initial: [DeskObject] = [rows[64], rows[9], running, rows[0]]
    model.receive("botInbox",["bots":[bot], "jobs":initial])
    precondition(bots.lane("b0").map(\.id) == ["id-1","id-2","id-10","id-65"])
    bots.loadTrack(model,"b0")
    let first = posted.last!
    precondition(first["method"] == "workbench.track" && first["botId"] == "b0" && first.count("limit") == 32)
    precondition(first.count("revision") == 7 && !bots.busy)
    func page(_ request: SineItem, _ range: Range<Int>, _ revision: Int, _ after: String) {
      let track: DeskObject = ["jobs":Array(rows[range]), "afterId":after, "revision":revision]
      model.receive("botResult",["requestId":request["requestId"], "track":track])
    }
    page(first, 0..<32, 7, "id-32")
    precondition(bots.lane("b0").count == 32 && bots.lane("b0")[1]["status"] == "running")
    do {
      let jump = Workbench()
      let session = jump.session, slice = session.botSlice
      var sent = [SineItem]()
      session.post = { sent.append(SineItem($0)); return true }
      session.online = true
      session.receive("botInbox", ["bots":[bot], "jobs":[rows[0]]])
      func deliver(_ range: Range<Int>, _ after: String) {
        let packet: DeskObject = ["jobs":Array(rows[range]), "afterId":after, "revision":7]
        session.receive("botResult",["requestId":sent.last!["requestId"], "track":packet])
      }
      slice.loadTrack(session,"b0")
      deliver(0..<32,"id-32")
      slice.loadTrack(session,"b0",anchor:"id-65")
      precondition(sent.last?["anchorId"] == "id-65")
      deliver(64..<65,"")
      precondition(slice.lane("b0").first?.id == "id-1" && slice.lane("b0").last?.id == "id-65")
      precondition(slice.browser.lanes["b0"]?.canMove == false)
      slice.loadTrack(session,"b0",more:true)
      precondition(sent.last?["afterId"] == "id-32")
      deliver(32..<64,"id-64")
      slice.loadTrack(session,"b0",more:true)
      if sent.last?["afterId"] == "id-64" { deliver(64..<65,"") }
      precondition(slice.lane("b0").map(\.id) == rows.map { $0["id"] as! String })
      print("PASS anchor jump preserves prefix, closes gaps and avoids duplicate cards")
    }
    bots.loadTrack(model,"b0",more:true)
    let failed = posted.last!
    model.receive("botResult",["requestId":failed["requestId"],"issue":"暂时不可用"])
    let count = posted.count
    for _ in 0..<3 { model.receive("botInbox",["bots":[bot],"jobs":initial + [rows[35]]]) }
    precondition(bots.browser.lanes["b0"]?.pageFailed == true && posted.count == count)
    precondition(bots.browser.lanes["b0"]?.offPage == 2 && bots.browser.lanes["b0"]?.canMove == false)
    precondition(bots.lane("b0").map(\.id) == rows.prefix(32).map { $0["id"] as! String })
    bots.loadTrack(model,"b0",more:true)
    let second = posted.last!
    precondition(second["afterId"] == "id-32" && second.count("revision") == 7)
    page(second, 32..<64, 7, "id-64")
    bots.loadTrack(model,"b0",more:true)
    let last = posted.last!
    precondition(last["afterId"] == "id-64")
    page(last, 64..<65, 7, "")
    let expected = rows.map { $0["id"] as! String }
    precondition(bots.lane("b0").map(\.id) == expected)
    precondition(bots.browser.lanes["b0"]?.offPage == 0 && bots.browser.lanes["b0"]?.canMove == true)
    model.receive("botInbox",["bots":[bot],"jobs":[rows[0],rows[64],rows[1],rows[9]]])
    precondition(bots.lane("b0").map(\.id) == expected && bots.lane("b0")[1]["status"] == "completed")
    bots.searchTracks(model,"#T-1")
    let old = posted.last!
    bots.searchTracks(model," #T-45 ")
    let search = posted.last!
    precondition(search["method"] == "workbench.search" && search["query"] == "#T-45")
    model.receive("botResult",["requestId":search["requestId"],"matches":[rows[44]]])
    model.receive("botResult",["requestId":old["requestId"],"matches":[rows[0]]])
    precondition(bots.matches.map(\.id) == ["id-45"])
    bots.searchTracks(model,"")
    precondition(bots.matches.isEmpty && bots.lane("b0").map(\.id) == expected)
    bots.moveTask(model,"b0","id-65","id-1")
    let move = posted.last!
    precondition(move["method"] == "workbench.move" && move["botId"] == "b0")
    precondition(move["jobId"] == "id-65" && move["beforeId"] == "id-1" && move.count("revision") == 7)
    precondition(move.raw["ids"] == nil && move.raw["generation"] == nil)
    model.receive("botResult",["requestId":move["requestId"]])
    bot["orderRevision"] = 8
    model.receive("botInbox",["bots":[bot],"jobs":initial])
    let reload = posted.last!
    precondition(reload["method"] == "workbench.track" && reload.count("revision") == 8)
    let reordered: DeskObject = ["jobs":[rows[64]] + Array(rows[0..<31]), "revision":8, "afterId":"id-31"]
    model.receive("botResult",["requestId":reload["requestId"],"track":reordered])
    page(second, 32..<64, 7, "id-64")
    precondition(bots.lane("b0").map(\.id) == ["id-65"] + expected.prefix(31))
    bots.selectedBot = "b0"; bots.target = "id-45"
    bots.detail = SineItem(["job":rows[44]])
    bot["orderRevision"] = 9
    model.receive("botInbox",["bots":[bot],"jobs":initial])
    let prefix = posted.last!
    precondition(prefix.count("revision") == 9 && prefix["anchorId"].isEmpty && prefix["afterId"].isEmpty)
    page(prefix, 0..<32, 9, "id-32")
    let reveal = posted.last!
    precondition(reveal["afterId"] == "id-32")
    page(reveal, 32..<64, 9, "id-64")
    precondition(bots.target == "id-45" && bots.lane("b0").map(\.id) == Array(expected.prefix(64)))
    print("PASS 65-item paging, stable completion order, stale search, anchor move and revision reload")
  }

  static func checkCardAndJobIdentity() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    let base = SineItem(studioFixture()).items("bots")
    var bot0 = base[0].raw
    var bot1 = base[1].raw
    bot0["orderRevision"] = 1
    bot1["orderRevision"] = 1
    let attempt1: DeskObject = [
      "id": "job-1", "botId": "b0", "cardId": "card-1", "cardLatest": "job-2",
      "cardShort": "#C-1", "cardName": "稳定卡", "shortId": "#T-1",
      "status": "completed", "attempt": 1, "createdAt": 1000, "updatedAt": 2000,
    ]
    let attempt2: DeskObject = [
      "id": "job-2", "botId": "b0", "cardId": "card-1", "cardLatest": "job-2",
      "cardShort": "#C-1", "cardName": "稳定卡", "shortId": "#T-2",
      "status": "completed", "attempt": 2, "createdAt": 1500, "updatedAt": 3000,
    ]
    let plainJob: DeskObject = [
      "id": "plain-1", "botId": "b0", "shortId": "#P-3",
      "status": "completed", "createdAt": 2000, "updatedAt": 3500,
    ]
    let emptyWaitCard: DeskObject = [
      "id": "card-wait", "botId": "b1", "shortId": "#W-1", "status": "waiting",
    ]
    model.receive("botInbox", [
      "bots": [bot0, bot1],
      "jobs": [attempt1, attempt2, plainJob, emptyWaitCard],
    ])
    precondition(bots.executionId(for: "") == nil)
    precondition(bots.executionId(for: "missing-id") == nil)
    precondition(bots.executionId(for: "card-1") == "job-2")
    precondition(bots.executionId(for: "job-2") == "job-2")
    precondition(bots.executionId(for: "job-1") == "job-1")
    precondition(bots.executionId(for: "plain-1") == "plain-1")
    precondition(bots.executionId(for: "card-wait") == nil)
    precondition(bots.canonicalCardId("") == "")
    precondition(bots.canonicalCardId("job-1") == "card-1")
    precondition(bots.canonicalCardId("job-2") == "card-1")
    precondition(bots.canonicalCardId("card-1") == "card-1")
    precondition(bots.canonicalCardId("plain-1") == "plain-1")
    precondition(bots.lane("b0").map(\.id) == ["card-1", "plain-1"])
    let projectedCard = bots.lane("b0")[0]
    precondition(
      projectedCard["latestJobId"] == "job-2"
        && projectedCard["shortId"] == "#C-1"
        && projectedCard["name"] == "稳定卡")
    let cachedCard = bots.cachedJob("card-1")
    precondition(
      cachedCard?.id == "card-1"
        && cachedCard?["latestJobId"] == "job-2"
        && cachedCard?["shortId"] == "#C-1"
        && cachedCard?["name"] == "稳定卡")
    precondition(bots.cachedJob("job-1")?.id == "job-1")
    bots.send(model, "jobs.cancel", ["jobId": "job-2"])
    let cancelReq = posted.last!
    precondition(
      bots.jobBusy("card-1") && bots.jobBusy("job-2")
        && !bots.jobBusy("job-1") && !bots.jobBusy("card-wait"))
    model.receive("botResult", ["requestId": cancelReq["requestId"]])
    precondition(!bots.jobBusy("card-1") && !bots.jobBusy("job-2"))
    bots.connect(model, sourceId: "job-2", targetId: "card-wait", targetBot: "b1")
    precondition(
      bots.collaborationOpen && bots.formSource == "card-1"
        && bots.formTarget == "card-wait" && bots.formBot == "b1")
    let waitDetail: DeskObject = [
      "id": "wait-exec", "botId": "b1", "cardId": "card-wait-detail", "status": "waiting",
    ]
    bots.detail = SineItem(["job": waitDetail])
    precondition(bots.executionId(for: "card-wait-detail") == nil)
    precondition(bots.executionId(for: "wait-exec") == nil)
    precondition(bots.canonicalCardId("wait-exec") == "card-wait-detail")
    bots.searchTracks(model, "#S-9")
    let searchReq = posted.last!
    let searchExec: DeskObject = [
      "id": "card-search", "botId": "b0", "latestJobId": "job-search-2", "status": "completed",
    ]
    let searchWait: DeskObject = [
      "id": "card-search-wait", "botId": "b1", "status": "waiting",
    ]
    model.receive("botResult", [
      "requestId": searchReq["requestId"],
      "matches": [searchExec, searchWait],
    ])
    precondition(bots.executionId(for: "card-search") == "job-search-2")
    precondition(bots.canonicalCardId("job-search-2") == "card-search")
    precondition(bots.executionId(for: "card-search-wait") == nil)
    print("PASS stable card, exact historical/latest job, empty waiting card and canonical identity resolution")
  }

  static func checkRoundRequestIsolation() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    let rowA1: DeskObject = [
      "id": "deliv-a1", "roundNo": 1, "attempt": 1, "jobId": "job-a1", "state": "pending",
    ]
    let rowB1: DeskObject = [
      "id": "deliv-b1", "roundNo": 1, "attempt": 1, "jobId": "job-b1", "state": "accepted",
    ]
    let rowB2: DeskObject = [
      "id": "deliv-b2", "roundNo": 2, "attempt": 1, "jobId": "job-b2", "state": "accepted",
    ]
    // Cross-card A slow, B fast: late A success must not pollute B.
    bots.loadRounds(model, cardId: "card-A", offset: 0)
    let reqA = posted.last!
    precondition(
      reqA["method"] == "workbench.listRounds" && reqA["cardId"] == "card-A"
        && reqA.count("offset") == 0 && bots.formRoundsCardId == "card-A" && bots.formRoundsLoading)
    bots.loadRounds(model, cardId: "card-B", offset: 0)
    let reqB = posted.last!
    precondition(
      reqB["requestId"] != reqA["requestId"] && reqB["cardId"] == "card-B"
        && bots.formRoundsCardId == "card-B" && bots.formRoundsLoading)
    model.receive("botResult", [
      "requestId": reqB["requestId"], "cardId": "card-B", "offset": 0,
      "more": true, "rounds": [rowB1],
    ])
    precondition(
      bots.formRoundsCardId == "card-B" && !bots.formRoundsLoading
        && bots.formMore && bots.formRows.map(\.id) == ["deliv-b1"])
    model.receive("botResult", [
      "requestId": reqA["requestId"], "cardId": "card-A", "offset": 0,
      "more": false, "rounds": [rowA1],
    ])
    precondition(
      bots.formRoundsCardId == "card-B" && !bots.formRoundsLoading
        && bots.formMore && bots.formRows.map(\.id) == ["deliv-b1"] && bots.issue.isEmpty)
    // Late A failure while B is loading must not set issue or stop B loading.
    bots.loadRounds(model, cardId: "card-A", offset: 0)
    let reqAErr = posted.last!
    bots.loadRounds(model, cardId: "card-B", offset: 0)
    let reqBLive = posted.last!
    model.receive("botResult", ["requestId": reqAErr["requestId"], "issue": "旧卡读取失败"])
    precondition(
      bots.formRoundsCardId == "card-B" && bots.formRoundsLoading && bots.issue.isEmpty)
    model.receive("botResult", [
      "requestId": reqBLive["requestId"], "cardId": "card-B", "offset": 0,
      "more": true, "rounds": [rowB1],
    ])
    precondition(
      bots.formRoundsCardId == "card-B" && !bots.formRoundsLoading
        && bots.formMore && bots.formRows.map(\.id) == ["deliv-b1"])
    // Mismatched cardId, offset, and Bool offset are rejected.
    bots.loadRounds(model, cardId: "card-B", offset: 1)
    let reqBadCard = posted.last!
    model.receive("botResult", [
      "requestId": reqBadCard["requestId"], "cardId": "card-A", "offset": 1,
      "more": false, "rounds": [rowA1],
    ])
    precondition(
      bots.formRoundsCardId == "card-B" && bots.formMore
        && bots.formRows.map(\.id) == ["deliv-b1"] && bots.formRoundsLoading)
    bots.loadRounds(model, cardId: "card-B", offset: 1)
    let reqBadOffset = posted.last!
    model.receive("botResult", [
      "requestId": reqBadOffset["requestId"], "cardId": "card-B", "offset": 0,
      "more": false, "rounds": [rowA1],
    ])
    precondition(bots.formMore && bots.formRows.map(\.id) == ["deliv-b1"] && bots.formRoundsLoading)
    bots.loadRounds(model, cardId: "card-B", offset: 1)
    let reqBoolOffset = posted.last!
    model.receive("botResult", [
      "requestId": reqBoolOffset["requestId"], "cardId": "card-B", "offset": true,
      "more": false, "rounds": [rowA1],
    ])
    precondition(bots.formMore && bots.formRows.map(\.id) == ["deliv-b1"] && bots.formRoundsLoading)
    // Same-card late page reply must not overwrite a newer offset-0 refresh.
    bots.loadRounds(model, cardId: "card-B", offset: 1)
    let reqOldPage = posted.last!
    bots.loadRounds(model, cardId: "card-B", offset: 0)
    let reqRefresh = posted.last!
    model.receive("botResult", [
      "requestId": reqRefresh["requestId"], "cardId": "card-B", "offset": 0,
      "more": false, "rounds": [rowB2],
    ])
    model.receive("botResult", [
      "requestId": reqOldPage["requestId"], "cardId": "card-B", "offset": 1,
      "more": true, "rounds": [rowB1],
    ])
    precondition(
      bots.formRows.map(\.id) == ["deliv-b2"] && !bots.formMore && !bots.formRoundsLoading)
    // clearRounds, disconnect, and empty cardId invalidate pending replies.
    bots.loadRounds(model, cardId: "card-C", offset: 0)
    let reqCleared = posted.last!
    bots.clearRounds(cardId: "card-D")
    model.receive("botResult", [
      "requestId": reqCleared["requestId"], "cardId": "card-C", "offset": 0,
      "more": true, "rounds": [rowA1],
    ])
    precondition(
      bots.formRoundsCardId == "card-D" && bots.formRows.isEmpty
        && !bots.formMore && !bots.formRoundsLoading)
    bots.loadRounds(model, cardId: "card-D", offset: 0)
    let reqDisc = posted.last!
    bots.disconnected()
    model.receive("botResult", [
      "requestId": reqDisc["requestId"], "cardId": "card-D", "offset": 0,
      "more": true, "rounds": [rowA1],
    ])
    precondition(
      bots.formRoundsCardId.isEmpty && bots.formRows.isEmpty
        && !bots.formMore && !bots.formRoundsLoading)
    let beforeEmpty = posted.count
    bots.loadRounds(model, cardId: "", offset: 0)
    precondition(posted.count == beforeEmpty && bots.formRoundsCardId.isEmpty)
    print("PASS cross-card A-slow/B-fast, late errors, mismatched card/offset, clearRounds and disconnect round isolation")
  }

  static func checkDeliveryAttemptIdentity() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    let attempt1: DeskObject = [
      "id": "deliv-same", "roundNo": 1, "attempt": 1, "jobId": "job-att-1",
      "state": "accepted", "status": "failed", "body": "投递正文", "reply": "失败回执",
    ]
    let attempt1Dup = attempt1
    let attempt2: DeskObject = [
      "id": "deliv-same", "roundNo": 1, "attempt": 2, "jobId": "job-att-2",
      "state": "accepted", "status": "completed", "body": "投递正文", "reply": "重试成功",
    ]
    let attempt2OtherJob: DeskObject = [
      "id": "deliv-same", "roundNo": 1, "attempt": 2, "jobId": "job-att-2b",
      "state": "accepted", "status": "completed",
    ]
    let attemptRound2: DeskObject = [
      "id": "deliv-same", "roundNo": 2, "attempt": 1, "jobId": "job-att-1",
      "state": "accepted", "status": "completed",
    ]
    let key1 = BotSlice.roundRowKey(SineItem(attempt1))
    let key1Dup = SineItem(attempt1Dup).roundRowKey
    let key2 = BotSlice.roundRowKey(SineItem(attempt2))
    let key2b = BotSlice.roundRowKey(SineItem(attempt2OtherJob))
    let keyRound2 = BotSlice.roundRowKey(SineItem(attemptRound2))
    precondition(key1 == key1Dup)
    precondition(Set([key1, key2, key2b, keyRound2]).count == 4)
    bots.loadRounds(model, cardId: "card-r", offset: 0)
    let req0 = posted.last!
    model.receive("botResult", [
      "requestId": req0["requestId"], "cardId": "card-r", "offset": 0,
      "more": true, "rounds": [attempt1],
    ])
    precondition(bots.formRows.count == 1 && bots.formMore)
    bots.loadRounds(model, cardId: "card-r", offset: 1)
    let req1 = posted.last!
    model.receive("botResult", [
      "requestId": req1["requestId"], "cardId": "card-r", "offset": 1,
      "more": false, "rounds": [attempt1Dup, attempt2],
    ])
    precondition(bots.formRows.count == 2 && !bots.formMore && !bots.formRoundsLoading)
    precondition(Set(bots.formRows.map(\.roundRowKey)) == Set([key1, key2]))
    precondition(bots.formRows.map { $0.count("attempt") } == [1, 2])
    precondition(bots.formRows.map { $0["jobId"] } == ["job-att-1", "job-att-2"])
    print("PASS distinct expansion keys for multiple attempts of the same delivery with exact-duplicate pagination dedup")
  }

  static func checkCreatePanelUnrelatedReceipts() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    model.receive("botInbox", studioFixture())
    bots.selectedBot = "b0"
    bots.layout.collapsed = true
    bots.creating = true
    // Unrelated preferences write + chained info read must not close creation panel.
    bots.send(model, "workbench.preferences", ["botId": ""])
    let prefReq = posted.last!
    model.receive("botResult", ["requestId": prefReq["requestId"]])
    let infoReq = posted.last!
    precondition(infoReq["method"] == "workbench.info")
    model.receive("botResult", ["requestId": infoReq["requestId"], "info": ["root": "/tmp"]])
    precondition(bots.creating && bots.selectedBot == "b0" && bots.layout.collapsed)
    // Unrelated rename (success/failure) and status update must not close creation panel.
    bots.send(model, "workbench.rename", ["botId": "b0", "name": "新名称"])
    model.receive("botResult", ["requestId": posted.last!["requestId"]])
    precondition(bots.creating && bots.selectedBot == "b0" && bots.layout.collapsed)
    bots.send(model, "workbench.rename", ["botId": "b0", "name": "失败名称"])
    model.receive("botResult", ["requestId": posted.last!["requestId"], "issue": "重命名失败"])
    precondition(bots.creating && bots.selectedBot == "b0" && bots.layout.collapsed)
    bots.send(model, "bots.setStatus", ["botId": "b0", "status": "paused"])
    model.receive("botResult", ["requestId": posted.last!["requestId"]])
    precondition(bots.creating && bots.selectedBot == "b0" && bots.layout.collapsed)
    // Form write receipts must not close creation panel.
    for op in ["workbench.configureTrigger", "workbench.submitForm", "workbench.resolveForm", "workbench.retryForm"] {
      let operation = FormOperation([:], inspect:0)
      bots.send(model, op, ["botId": "b0"],form:operation)
      let receipt = "rcpt-" + op
      model.receive("botResult", ["requestId": posted.last!["requestId"], "id": receipt,"writeState":"committed"])
      precondition(
        bots.creating && operation.result == receipt
          && bots.selectedBot == "b0" && bots.layout.collapsed)
    }
    // Unrelated bots.update and bots.create receipts must not close creation panel.
    bots.send(model, "bots.update", ["botId": "b1", "name": "更新"])
    model.receive("botResult", ["requestId": posted.last!["requestId"], "id": "b1"])
    precondition(bots.creating && bots.layout.collapsed)
    bots.send(model, "bots.create", ["name": "旧创建"])
    model.receive("botResult", ["requestId": posted.last!["requestId"], "id": "b-legacy"])
    precondition(bots.creating && bots.layout.collapsed)
    // Stale, failed, empty-id workbench.create receipts and snapshots must not close creation panel.
    bots.selectedBot = "b0"
    model.receive("botResult", ["requestId": "stale-create", "id": "ghost-bot"])
    precondition(bots.creating && bots.selectedBot == "b0" && bots.layout.collapsed)
    bots.send(model, "workbench.create", ["name": "失败创建"])
    model.receive("botResult", ["requestId": posted.last!["requestId"], "issue": "创建失败"])
    precondition(
      bots.creating && bots.selectedBot == "b0"
        && bots.layout.collapsed && bots.issue == "创建失败")
    bots.send(model, "workbench.create", ["name": "空回执"])
    model.receive("botResult", ["requestId": posted.last!["requestId"], "id": ""])
    precondition(bots.creating && bots.selectedBot == "b0" && bots.layout.collapsed)
    model.receive("botInbox", studioFixture())
    precondition(bots.creating && bots.selectedBot == "b0" && bots.layout.collapsed)
    // Matching non-empty workbench.create receipt closes creation panel and selects the new Bot.
    bots.send(model, "workbench.create", ["name": "新建 Bot"])
    model.receive("botResult", ["requestId": posted.last!["requestId"], "id": "b-created"])
    precondition(!bots.creating && bots.selectedBot == "b-created" && !bots.layout.collapsed)
    print("PASS unrelated write receipts, stale/failed/empty create replies and snapshots keep creation panel open")
  }

  @MainActor private final class WireLaneFixture: NSView, TaskWireLaneProviding {
    let wireBotId: String
    let cards: [String: NSRect]
    var events: [(sourceJobId: String?, targetJobId: String?, targetBotId: String?)] = []

    init(frame: NSRect, botId: String, cards: [String: NSRect]) {
      self.wireBotId = botId
      self.cards = cards
      super.init(frame: frame)
    }

    required init?(coder: NSCoder) { nil }

    var mountedWireCards: [String] { Array(cards.keys) }

    func wireCardWindowRect(for jobId: String) -> NSRect? {
      cards[jobId].map { convert($0, to: nil) }
    }

    func wireOffscreenSide(for jobId: String) -> TaskWireOffscreenSide? { nil }

    func wireHitCard(atWindowPoint point: NSPoint) -> String? {
      let local = convert(point, from: nil)
      return cards.first { $0.value.contains(local) }?.key
    }

    func wireLaneWindowRect() -> NSRect? {
      convert(bounds, to: nil)
    }

    func wireScrollHorizontallyIfNeeded(atWindowPoint point: NSPoint) -> Bool { false }

    func wireDragDidChange(sourceJobId: String?, targetJobId: String?, targetBotId: String?) {
      events.append((sourceJobId, targetJobId, targetBotId))
    }
  }

  static func checkSameBotWireSelection() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    model.receive("botInbox", studioFixture())
    let window = StudioWindow(
      contentRect: NSRect(x: 0, y: 0, width: 800, height: 300),
      styleMask: [.borderless], backing: .buffered, defer: false)
    host.window = window
    let container = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 300))
    window.contentView = container
    let laneA = WireLaneFixture(
      frame: NSRect(x: 0, y: 150, width: 800, height: 100),
      botId: "b0",
      cards: [
        "j0-0": NSRect(x: 20, y: 15, width: 140, height: 70),
        "j0-1": NSRect(x: 200, y: 15, width: 140, height: 70),
      ])
    let laneB = WireLaneFixture(
      frame: NSRect(x: 0, y: 20, width: 800, height: 100),
      botId: "b1",
      cards: ["j1-0": NSRect(x: 200, y: 15, width: 140, height: 70)])
    let overlay = TaskWireOverlayView(frame: container.bounds)
    container.addSubview(laneA)
    container.addSubview(laneB)
    container.addSubview(overlay)
    let controller = TaskWireController()
    let sourcePort = TaskWirePortView(kind: .output)
    defer {
      controller.detachOverlay(overlay)
      controller.unregister(botId: "b0", lane: laneA)
      controller.unregister(botId: "b1", lane: laneB)
      window.contentView = nil
    }
    controller.configure(
      model: model, bots: bots, routes: [], selectedJobId: "",
      botOrderIds: ["b0", "b1"], windowActive: true, reduceMotion: true,
      tint: .controlAccentColor, isFiltering: false)
    controller.attachOverlay(overlay)
    controller.register(lane: laneA)
    controller.register(lane: laneB)
    controller.refreshNow()

    TaskLane.checkPortHits(model:model, bots:bots, bot:bots.bots[0], job:bots.jobs[0])
    let cardA0 = laneA.wireCardWindowRect(for: "j0-0")!
    let cardA1 = laneA.wireCardWindowRect(for: "j0-1")!
    let cardB0 = laneB.wireCardWindowRect(for: "j1-0")!
    let start = NSPoint(x: cardA0.maxX, y: cardA0.midY)
    let emptyA = NSPoint(x: 500, y: 200)
    let emptyB = NSPoint(x: 500, y: 70)

    func drag(to target: NSPoint) {
      laneA.events.removeAll()
      laneB.events.removeAll()
      bots.collaborationOpen = false
      bots.formSource = ""
      bots.formTarget = ""
      bots.formBot = ""
      let stamp = ProcessInfo.processInfo.systemUptime
      let dragEvent = NSEvent.mouseEvent(
        with: .leftMouseDragged, location: target, modifierFlags: [], timestamp: stamp,
        windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!
      let upEvent = NSEvent.mouseEvent(
        with: .leftMouseUp, location: target, modifierFlags: [], timestamp: stamp,
        windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 0)!
      window.postEvent(dragEvent, atStart: false)
      window.postEvent(upEvent, atStart: false)
      controller.trackWireDrag(
        sourceId: "j0-0", sourceBot: "b0", window: window,
        sourceView: sourcePort, startWindowPoint: start)
      precondition(!controller.isDraggingWire)
    }

    // Same Bot sibling card, same card, and empty lane must all be rejected.
    for blocked in [
      NSPoint(x: cardA1.midX, y: cardA1.midY),
      NSPoint(x: cardA0.midX, y: cardA0.midY),
      emptyA,
    ] {
      drag(to: blocked)
      precondition(laneA.events.contains { $0.sourceJobId == "j0-0" })
      precondition(!laneA.events.contains { $0.targetJobId != nil || $0.targetBotId == "b0" })
      precondition(!laneB.events.contains { $0.targetJobId != nil || $0.targetBotId != nil })
      precondition(
        !bots.collaborationOpen && bots.formSource.isEmpty
          && bots.formTarget.isEmpty && bots.formBot.isEmpty)
    }
    // Cross-Bot card target and empty lane remain selectable.
    drag(to: NSPoint(x: cardB0.midX, y: cardB0.midY))
    precondition(
      laneB.events.contains {
        $0.sourceJobId == "j0-0" && $0.targetJobId == "j1-0" && $0.targetBotId == "b1"
      })
    precondition(
      bots.collaborationOpen && bots.formSource == "j0-0"
        && bots.formTarget == "j1-0" && bots.formBot == "b1")
    drag(to: emptyB)
    precondition(
      laneB.events.contains {
        $0.sourceJobId == "j0-0" && $0.targetJobId == nil && $0.targetBotId == "b1"
      })
    precondition(
      bots.collaborationOpen && bots.formSource == "j0-0"
        && bots.formTarget.isEmpty && bots.formBot == "b1")
    // Offline cross-Bot target is rejected.
    model.online = false
    drag(to: NSPoint(x: cardB0.midX, y: cardB0.midY))
    precondition(!laneB.events.contains { $0.targetJobId != nil || $0.targetBotId != nil })
    precondition(
      !bots.collaborationOpen && bots.formSource.isEmpty
        && bots.formTarget.isEmpty && bots.formBot.isEmpty)
    precondition(posted.isEmpty)
    print("PASS same-Bot card/self/lane wires rejected while cross-Bot online targets remain selectable")
  }

  static func checkStudioProgress() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    var data = studioFixture()
    var jobs = data["jobs"] as! [DeskObject]
    jobs[0]["attempt"] = 2
    data["jobs"] = jobs
    model.receive("botInbox",data)
    bots.openClip(model,"j0-0")
    func preview(_ id: String, _ attempt: Int, _ text: String) {
      model.receive("botPreview",["jobId":id,"attempt":attempt,"partial":text])
    }
    for i in 1...8 { preview("j0-0",2,"进度 \(i)") }
    preview("j1-0",2,"其他任务")
    preview("j0-0",1,"旧尝试")
    precondition(bots.preview == "进度 8" && posted.isEmpty && bots.tickets.count == 1)
    bots.layout.collapsed = true
    preview("j0-0",2,"折叠中")
    precondition(bots.preview != "折叠中")
    bots.layout.collapsed = false
    var invalidations = 0
    let observer = bots.objectWillChange.sink { _ in invalidations += 1 }
    for _ in 0..<100 {
      bots.settingsPage = "通用"
      preview("j0-0",2,"设置中")
      precondition(bots.preview != "设置中" && posted.isEmpty)
      bots.settingsPage = "历史记录"
      precondition(bots.settingsPage == "历史记录")
      bots.settingsPage = nil
    }
    observer.cancel()
    precondition(invalidations == 0 && bots.target == "j0-0")
    let menuWindow = NSWindow(contentRect:.init(x:0,y:0,width:800,height:600), styleMask:.borderless, backing:.buffered,defer:false)
    let menu = bots.gear
    menu.toggle(in:menuWindow,bots:bots,session:model,keyboard:false)
    precondition(menu.highlight == -1 && !menu.key(49,flags:.control) && !menu.key(49,flags:.option))
    precondition(menu.key(49) && menu.isOpen && bots.settingsPage == nil)
    for key: UInt16 in [6,7,8,9,51,117] {
      precondition(menu.key(key,flags:.command) && menu.key(key,flags:.option))
    }
    precondition(menu.key(36,flags:.command) && menu.key(36,flags:.control))
    precondition(!menu.key(43,flags:.command) && menu.isOpen && menu.highlight == -1)
    precondition(menu.key(125) && menu.highlight == 0)
    precondition(menu.key(125) && menu.highlight == 7)
    precondition(menu.key(124) && menu.zoom)
    precondition(menu.key(53) && !menu.zoom && menu.isOpen)
    precondition(menu.key(53) && !menu.isOpen && WorkbenchMenuController.monitors == 0)
    precondition(SineSession.scaleStep(1.3000000000000003) == 13 && SineSession.scaleStep(99) == 15)
    let destinations = WorkbenchMenuController.items
    precondition(destinations.map(\.id) == ["通用","模型连接","工作目录","agent","remote","历史记录","帮助与诊断"])
    for i in destinations.indices {
      menu.toggle(in:menuWindow,bots:bots)
      precondition(menu.isOpen && WorkbenchMenuController.monitors == 1)
      menu.choose(i)
      menu.choose(0)
      precondition(!menu.isOpen && WorkbenchMenuController.monitors == 0)
      precondition(bots.settingsPage == destinations[i].page && bots.settingsNavigation.section == destinations[i].section)
      bots.settingsPage = nil
      precondition(!bots.settingsNavigation.isOpen && bots.settingsNavigation.section.isEmpty)
    }
    precondition(posted.isEmpty && !menuWindow.isVisible)
    jobs[0]["status"] = "completed"
    jobs[0]["reply"] = "最终回执"
    data["jobs"] = jobs
    model.receive("botInbox",data)
    preview("j0-0",2,"迟到片段")
    precondition(bots.preview.isEmpty && bots.cachedJob("j0-0")?["reply"] == "最终回执")

    bots.openClip(model,"j2-0")
    let read = posted.last!
    precondition(read["method"] == "workbench.history" && read["jobId"] == "j2-0" && read["beforeId"].isEmpty)
    var recent: [DeskObject] = (1...19).map { ["id":"turn-\($0)", "message":"步骤 \($0)"] }
    recent.append(bots.cachedJob("j2-0")!.raw)
    model.receive("botResult",["requestId":read["requestId"],"history":recent])
    precondition(bots.canLoadOlder && bots.history.count == 20 && bots.history.last?.id == "j2-0")
    precondition(bots.history.allSatisfy { $0["botId"] == "b2" })
    bots.older(model)
    let earlier = posted.last!
    precondition(earlier["method"] == "workbench.history" && earlier["jobId"] == "j2-0" && earlier["beforeId"] == "turn-1")
    let page: [DeskObject] = [["id":"turn-0","botId":"b2"],recent[0]]
    model.receive("botResult",["requestId":earlier["requestId"],"history":page])
    precondition(!bots.canLoadOlder && bots.history.count == 21 && bots.history.first?.id == "turn-0")
    precondition(bots.history.last?.id == "j2-0" && bots.target == "j2-0")
    print("PASS selected-attempt preview without refresh, terminal precedence and deduplicated history pages")
  }

  static func checkStudioLifecycle() {
    let suite = "SineProjectLifecycle-" + UUID().uuidString
    let previous = CollabKeyStore.defaults
    let isolated = UserDefaults(suiteName:suite)!
    CollabKeyStore.defaults = isolated
    defer {
      CollabKeyStore.defaults = previous
      isolated.removePersistentDomain(forName:suite)
    }
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    let projectDraft: DeskObject = ["goal":"预检示例","workers":[["botId":"a","files":["input.txt"]]]]
    bots.send(model, "workbench.startProject", projectDraft)
    let previewRequest = posted.removeLast()
    precondition(previewRequest.flag("previewOnly") && previewRequest["expected"].isEmpty)
    let pin = String(repeating: "d", count: 64)
    model.receive("botResult",["requestId":previewRequest["requestId"],"preflight":["pin":pin,"limit":4,"first":3]])
    for length in [160,161,480,481] {
      precondition(validProjectGoal(String(repeating: "验", count: length)) == (length <= 480))
    }
    precondition(validProjectGoal(String(repeating: "🎹", count: 240)))
    precondition(!validProjectGoal(String(repeating: "🎹", count: 240) + "多"))
    precondition(!validProjectGoal("   "))
    precondition(bots.preflight(for: projectDraft)?["pin"] == pin && bots.preflight(for: ["goal":"已变化"]) == nil)
    bots.send(model, "workbench.startProject", projectDraft)
    let launch = posted.removeLast()
    precondition(!launch.flag("previewOnly") && launch["key"] == previewRequest["key"] && launch["expected"] == pin)
    // Simulate a lost acknowledgement and process-local state loss.
    let secondHost = Workbench()
    let next = secondHost.session
    next.online = true
    next.post = { posted.append(SineItem($0)); return true }
    next.botSlice.send(next, "workbench.startProject", projectDraft)
    let resumed = posted.removeLast()
    precondition(resumed.flag("previewOnly") && resumed["key"] == launch["key"])
    next.receive("botResult",["requestId":resumed["requestId"],"id":"p","writeState":"committed"])
    precondition(next.botSlice.pendingProjectEntries.count == 1)
    model.receive("botResult",["requestId":launch["requestId"],"id":"p","writeState":"committed","projectionId":"s","projectionSeq":1])
    precondition(bots.preflight(for: projectDraft) == nil)
    let project: DeskObject = ["id":"p","state":"confirming","stage":"待确认分工","revision":4,"goal":"离线协作"]
    model.receive("botInbox",["projects":[project]])
    precondition(bots.projectStages["p"] == "待确认分工" && bots.projectNeeds.map(\.id) == ["p"])
    bots.openProject(model, root: "p")
    for revision in [3,4] {
      precondition(posted.count == 1)
      let request = posted.removeLast()
      precondition(request["method"] == "workbench.getProject" && request["root"] == "p")
      model.receive("botResult",["requestId":request["requestId"], "project":["id":"p","revision":revision]])
      precondition((bots.projectDetail.id == "p") == (revision == 4))
    }
    model.showBotReader("botInbox")
    precondition(!bots.projectsOpen)
    model.closePanel()
    bots.clearProject("p")
    precondition(bots.projectDetail.id.isEmpty && bots.projectRoot.isEmpty)
    model.receive("botInbox",["projects":[["id":"p","state":"completed","stage":"已交付","revision":5]]])
    precondition(bots.projectNeeds.isEmpty && posted.isEmpty)
    print("PASS project decisions share the cursor, discard stale details and release on close")
    let waiting: DeskObject = ["id":"check","status":"needs_verification","actionId":"a","attempt":2]
    let pending: [DeskObject] = [
      ["id":"pending-1","jobId":"approve"], ["id":"pending-2","jobId":"approve"],
      ["id":"pending-3","jobId":"check"],
    ]
    let jobs: [DeskObject] = [
      ["id":"running","status":"running"], ["id":"queued","status":"queued"],
      ["id":"blocked","status":"blocked"], ["id":"approve","status":"needs_approval"], waiting,
    ]
    model.receive("botInbox",["jobs":jobs,"tickets":pending,"blockedCount":8,"resident":true])
    precondition(bots.resident && bots.unfinishedCount == 12)
    precondition(bots.tickets.allSatisfy { !bots.isAvailable($0) })
    for ticket in bots.tickets { bots.decide(model,ticket,"approve") }
    precondition(posted.isEmpty)
    bots.disconnected()
    precondition(!bots.loaded && bots.tickets.isEmpty && bots.unfinishedCount == 12 && bots.resident)
    model.receive("botInbox",["reset":true])
    precondition(!bots.resident && bots.unfinishedCount == 0 && bots.tickets.isEmpty)
    let draft = bots.draftKey("local","")
    bots.drafts[draft] = "退出前保留"
    precondition(bots.composer.hasUnsaved && !model.hasUnconfirmedDraft && !bots.busy)
    precondition(host.applicationShouldTerminate(NSApp) == .terminateNow)
    precondition(!bots.composer.hasUnsaved && bots.drafts[draft] == "退出前保留" && posted.isEmpty)
    print("PASS deduplicated quit risk including off-page blocks, missing references and draft flush before exit")
  }

  static func checkDraftInput() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    let route: DeskObject = ["id":"codex:offline","member":"codex","model":"offline","levels":[["id":"low"]]]
    model.state = SineItem(["models":[route]])
    model.receive("botInbox",studioFixture())
    let bot = bots.bots.first { $0.id == "b2" }!
    let first = bots.draftKey(bot.id,"j2-0"), second = bots.draftKey(bot.id,"j2-1")
    bots.drafts[second] = "第二项草稿"
    bots.openClip(model,"j2-0")
    let window = StudioWindow(contentRect:NSRect(x:0,y:0,width:294,height:700),
      styleMask:[.borderless],backing:.buffered,defer:false)
    host.window = window
    let view = NSHostingView(rootView:TaskConversation(model:model,bots:bots,bot:bot).frame(width:294,height:700))
    window.contentView = view
    defer { window.contentView = nil }
    func editor() -> DraftTextView {
      func find(_ node: NSView) -> DraftTextView? {
        if let input = node as? DraftTextView { return input }
        for child in node.subviews { if let input = find(child) { return input } }
        return nil
      }
      RunLoop.main.run(until:Date().addingTimeInterval(0.03))
      window.layoutIfNeeded()
      view.layoutSubtreeIfNeeded()
      return find(view)!
    }
    func enter(_ input: DraftTextView) -> Bool {
      let coordinator = input.delegate as! DraftInput.Coordinator
      return coordinator.textView(input,doCommandBy:#selector(NSResponder.insertNewline(_:)))
    }
    let input = editor()
    precondition(input.isEditable && !input.isRichText && Set(input.readablePasteboardTypes) == Set([.fileURL, .string, .png, NSPasteboard.PasteboardType("public.jpeg")]))
    input.insertText("首行",replacementRange:NSRange(location:0,length:0))
    input.insertNewlineIgnoringFieldEditor(nil)
    let marked = NSRange(location:NSNotFound,length:0)
    input.setMarkedText("zhong",selectedRange:NSRange(location:5,length:0),replacementRange:marked)
    precondition(input.hasMarkedText() && !enter(input) && bots.drafts[first] == "首行\n")
    input.insertText("中🌊",replacementRange:marked)
    precondition(!input.hasMarkedText() && input.string == "首行\n中🌊" && bots.drafts[first] == input.string)
    precondition(enter(input) && posted.allSatisfy { $0["method"] == "workbench.history" })
    let range = NSRange(location:4,length:2)
    input.setSelectedRange(range)
    bots.openClip(model,"j2-1")
    let other = editor()
    precondition(other.string == "第二项草稿" && other.selectedRange() == NSRange(location:5,length:0))
    other.setSelectedRange(NSRange(location:0,length:2))
    bots.openClip(model,"j2-0")
    let restored = editor()
    precondition(restored.string == "首行\n中🌊" && restored.selectedRange() == range)
    precondition(bots.composer.selections[second] == NSRange(location:0,length:2))
    let request = posted.last!
    precondition(request["method"] == "workbench.history" && request["jobId"] == "j2-0")
    bots.composer.efforts[first] = "xhigh"
    model.receive("botResult",["requestId":request["requestId"],"history":[bots.cachedJob("j2-0")!.raw]])
    let before = posted.count
    precondition(enter(editor()) && posted.count == before && bots.composer.efforts[first] == "xhigh")
    bots.composer.efforts[first] = "low"
    precondition(enter(editor()) && posted.count == before + 1)
    precondition(posted.last?["method"] == "workbench.send" && posted.last?["thinking_level"] == "low")
    precondition(posted.last?["prompt"] == "首行\n中🌊" && posted.last?["previous"] == "j2-0")
    print("PASS AppKit IME, newline, per-draft UTF-16 selections, missing history and unavailable effort guards")
  }

  static func checkNativeLane() {
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    var data = studioFixture()
    var tracks = data["bots"] as! [DeskObject]
    tracks[0]["orderRevision"] = 9
    data["bots"] = tracks
    model.receive("botInbox",data)
    let bot = bots.bots[0], groups = BotStudio.clipGroups(bots.lane("b0"))
    bots.moveTask(model,"b0",groups[0].id,groups[2].id)
    precondition(posted.isEmpty) // ordering is unsafe until the first authoritative page
    bots.loadTrack(model,"b0")
    let load = posted.removeLast()
    let page: DeskObject = ["revision":9,"jobs":groups.map { $0.job.raw },"afterId":""]
    model.receive("botResult",["requestId":load["requestId"],"track":page])
    precondition(groups.count == 3)
    let window = StudioWindow(contentRect:NSRect(x:0,y:0,width:720,height:60),
      styleMask:[.borderless],backing:.buffered,defer:false)
    host.window = window
    defer { window.contentView = nil }
    func menu(_ filtered: Bool, width: CGFloat) -> NSMenu {
      let lane = TaskLane(model:model,bots:bots,bot:bot,groups:groups,selected:groups[0].id,
        clipWidth:width,canReorder:!filtered,filtering:filtered,more:false,tint:.blue)
      let view = NSHostingView(rootView:lane.frame(width:720,height:60))
      window.contentView = view
      window.layoutIfNeeded()
      view.layoutSubtreeIfNeeded()
      func buttons(_ parent: NSView) -> [NSButton] {
        if let button = parent as? NSButton, button.accessibilityIdentifier().hasPrefix("task-") == true {
          return [button]
        }
        return parent.subviews.flatMap { buttons($0) }
      }
      let clips = buttons(view).sorted { $0.frame.minX < $1.frame.minX }
      precondition(clips.count == 3 && clips.allSatisfy { $0.frame.width == width })
      precondition(clips.map { $0.accessibilityIdentifier() } == groups.map { "task-" + $0.id })
      let event = NSEvent.mouseEvent(with:.rightMouseDown,location:.zero,modifierFlags:[],timestamp:0,
        windowNumber:window.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:1)!
      return clips[0].menu(for:event)!
    }
    let filtered = menu(true,width:130)
    let identifiers = ["open","routes","copy","left","right","end","create"].map { "card." + $0 }
    func menuIndex(_ menu: NSMenu, _ key: String) -> Int {
      let index = menu.items.firstIndex { $0.identifier?.rawValue == "card." + key }
      precondition(index != nil)
      return index!
    }
    func moveItems(_ menu: NSMenu) -> [NSMenuItem] {
      precondition(menu.items.compactMap { $0.identifier?.rawValue } == identifiers)
      let first = menuIndex(menu,"left")
      precondition(menu.items[first-1].isSeparatorItem && menu.items[first+3].isSeparatorItem)
      let create = menu.items[menuIndex(menu,"create")]
      precondition(create.title == "新建任务卡…" && create.isEnabled)
      return Array(menu.items[first...first+2])
    }
    precondition(moveItems(filtered).allSatisfy { !$0.isEnabled } && posted.isEmpty)
    let regular = menu(false,width:195)
    precondition(moveItems(regular).map(\.isEnabled) == [false,true,true] && regular.items.count == 9)
    regular.performActionForItem(at:menuIndex(regular,"right"))
    precondition(posted.count == 1 && posted[0]["method"] == "workbench.move" && posted[0].count("revision") == 9)
    precondition(posted[0]["jobId"] == groups[0].id && posted[0]["beforeId"] == groups[2].id)
    model.receive("botResult",["requestId":posted[0]["requestId"]])
    let reload = posted.last!
    precondition(reload["method"] == "workbench.track")
    model.receive("botResult",["requestId":reload["requestId"],"track":page])
    var root = groups[1].job.raw
    root["trialId"] = "trial"; root["variant"] = "coordinator"
    let children = ["domain","reference","general"].map { role -> SineItem in
      var child = root
      child["id"] = role; child["variant"] = role; child["trialRound"] = 1
      return SineItem(child)
    }
    let mixed = BotStudio.clipGroups([groups[0].job, SineItem(root)] + children + [groups[2].job])
    precondition(mixed[1].children.map(\.id) == ["reference","general","domain"])
    let trialLane = TaskLane(model:model,bots:bots,bot:bot,groups:mixed,selected:"general",
      clipWidth:130,canReorder:true,filtering:false,more:false,tint:.blue)
    let view = NSHostingView(rootView:trialLane.frame(width:720,height:60))
    window.contentView = view
    window.layoutIfNeeded()
    view.layoutSubtreeIfNeeded()
    func findGroup(_ view:NSView) -> NSView? {
      if view.accessibilityIdentifier() == "task-" + groups[1].id { return view }
      for child in view.subviews { if let found = findGroup(child) { return found } }
      return nil
    }
    let group = findGroup(view)!
    precondition(window.makeFirstResponder(group))
    let right = NSEvent.mouseEvent(with:.rightMouseDown,location:.zero,modifierFlags:[],timestamp:0,
      windowNumber:window.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:1)!
    let menuForGroup = group.menu(for:right)!
    precondition(menuForGroup.items.filter { !$0.isSeparatorItem }.allSatisfy(\.isEnabled))
    menuForGroup.performActionForItem(at:menuIndex(menuForGroup,"left"))
    precondition(posted.last?["jobId"] == groups[1].id && posted.last?["beforeId"] == groups[0].id)
    let key = NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:[],timestamp:0,
      windowNumber:window.windowNumber,context:nil,characters:"",charactersIgnoringModifiers:"",
      isARepeat:false,keyCode:124)!
    group.keyDown(with:key)
    precondition(bots.target == groups[2].id)
    print("PASS native equal widths, filtered lane menu guard, adjacent anchor and whole trial group menu and keyboard")
  }

  static func checkStudio() {
    let host = Workbench()
    let model = host.session
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0));return true }
    model.online = true
    var data = studioFixture()
    let bots = model.botSlice
    model.receive("botInbox",data)
    precondition(bots.tracks(solo:"").count == 6)
    precondition(bots.tracks(solo:"b2").map(\.id) == ["b2"] && posted.isEmpty)
    precondition(bots.handoffs.first?["toJob"] == "j1-0")
    precondition(bots.needsAttention("j1-0") && bots.needsAttention("j3-0"))
    let pending = bots.tickets[0]
    let bot = bots.bots[0]
    precondition(bot.synth["waveform"] == "sine")
    for name in ["sine","noise","square","sawtooth"] {
      let values = (0..<100).map { ScopeSignal.sample(name,at:Double($0)/100) }
      precondition(Set(values).count >= 2 && values.allSatisfy { (-1...1).contains($0) })
    }
    let window = StudioWindow(contentRect:NSRect(x:0,y:0,width:1340,height:900),
                          styleMask:[.borderless],backing:.buffered,defer:false)
    host.window = window
    let view = NSHostingView(rootView:BotStudio(model:model,bots:bots).frame(width:1340,height:900))
    window.contentView = view
    func draw() {
      RunLoop.main.run(until:Date().addingTimeInterval(0.05))
      window.layoutIfNeeded()
      view.layoutSubtreeIfNeeded()
      let bitmap = view.bitmapImageRepForCachingDisplay(in:view.bounds)!
      view.cacheDisplay(in:view.bounds,to:bitmap)
      precondition(bitmap.pixelsWide >= 1340 && bitmap.pixelsHigh >= 900)
    }
    let running = bots.jobs.map { item -> DeskObject in
      var raw = item.raw
      raw["status"] = "running"
      return raw
    }
    let six = running.filter { ($0["id"] as? String)?.hasSuffix("-0") == true }
    precondition(six.count == 6)
    data["tickets"] = [DeskObject]()
    data["jobs"] = six
    model.receive("botInbox",data)
    precondition(BotStudio.animate(visible:true,reduceMotion:false,jobs:bots.jobs))
    precondition(!BotStudio.animate(visible:false,reduceMotion:false,jobs:bots.jobs))
    precondition(!BotStudio.animate(visible:true,reduceMotion:true,jobs:bots.jobs))
    ScopeView.frames = 0
    draw()
    precondition(ScopeView.frames == 0 && !bots.isAvailable(pending))
    window.setVisibility(true)
    draw()
    precondition(ScopeView.frames > 0)
    let visibleFrames = ScopeView.frames
    window.setVisibility(false)
    draw()
    ScopeView.frames = 0
    draw()
    precondition(ScopeView.frames == 0)
    window.setVisibility(true)
    draw()
    precondition(ScopeView.frames > 0)
    print("PASS six live tracks render, stop on occlusion and resume", visibleFrames, ScopeView.frames)
    data["jobs"] = six.map { task -> DeskObject in
      var raw = task
      raw["status"] = "completed"
      return raw
    }
    model.receive("botInbox",data)
    precondition(!BotStudio.animate(visible:true,reduceMotion:false,jobs:bots.jobs))
    draw()
    ScopeView.frames = 0
    for row in bots.bots {
      bots.selectedBot = row.id
      draw()
    }
    precondition(ScopeView.frames == 0)
    print("PASS workbench, Bot selection, hidden running and idle waveform frames = 0")
    precondition(BotGate.allCases.map(\.title) == ["L0 只读","L1a 隔离文件","L1b 沙箱执行","L2 受控写入"])
    let elevated = RackChange(bot,gate:.sandbox)
    precondition(elevated.summary.contains("L1a 隔离文件 → L1b 沙箱执行"))
    precondition(elevated.summary.contains("test.mjs") && elevated.summary.contains("L3 审批"))
    precondition(elevated.fields["generation"] as? Int == 7 && elevated.fields["sandbox"] as? Bool == true)
    precondition(posted.isEmpty && !BotGate.allCases.contains { $0.rawValue.contains("L3") })
    bots.setTrack(model,bot,"paused")
    precondition(posted.last?["method"] == "bots.setStatus" && posted.last?["status"] == "paused")
    model.receive("botResult",["requestId":posted.last!["requestId"]])
    bots.armTrack(model,bot,false,"cancel_queued")
    precondition(posted.last?["method"] == "bots.setAutoTrigger" && posted.last?["queued_job_policy"] == "cancel_queued")
    model.receive("botResult",["requestId":posted.last!["requestId"]])
    bots.paint(model,bot,"waveform","noise")
    precondition(posted.last?["method"] == "bots.updateUiSynth" && posted.last?.raw["armed"] == nil)
    model.receive("botResult",["requestId":posted.last!["requestId"]])
    precondition(!bots.needsAttention("j1-0") && bots.tickets.isEmpty && bots.waiting.isEmpty)
    model.receive("botInbox",studioFixture())
    draw()
    bots.openClip(model,"j1-0")
    precondition(model.panel == nil && bots.target == "j1-0")
    model.closePanel()
    bots.openClip(model,"j2-0")
    precondition(model.panel == nil && bots.target == "j2-0" && posted.count == 4)
    precondition(posted.last?["method"] == "workbench.history" && posted.last?["jobId"] == "j2-0")
    let picked = bots.jobs.first { $0.id == "j2-0" }!
    model.receive("botResult", ["requestId":posted.last!["requestId"], "history":[picked.raw]])
    precondition(bots.history.last?.id == picked.id && bots.detail == nil)
    bots.readJob(model, picked)
    precondition(posted.count == 5 && posted.last?["method"] == "jobs.get" && posted.last?["jobId"] == picked.id)
    let mergePreview: DeskObject = ["kind":"worktree.merge", "status":"confirmed_success",
      "attempt":2,"receipt":"local","preview":"+ 附加行"]
    model.receive("botResult", ["requestId":posted.last!["requestId"], "detail":["job":picked.raw,"actions":[mergePreview]]])
    precondition(bots.detail?.items("actions").first?["preview"] == "+ 附加行")
    let detail = NSHostingView(rootView: BotPanel(model:model,bots:bots,mode:"botJobs").frame(width:540))
    precondition(detail.fittingSize.height > 0)
    model.receive("botInbox",["issue":"无法连接任务库，请核对本机服务。"])
    precondition(bots.jobs.isEmpty && bots.handoffs.isEmpty && !bots.needsAttention("j1-0"))
    precondition(bots.detail == nil && bots.page == nil)
    window.setVisibility(false)
    window.contentView = nil
    print("PASS Bot filter, pause, trigger policy, gate comparison, locked L3, shared Needs You and artifact routing")
  }
  static func checkProjectTimingGuards() {
    let suite = "ProjectTimingChecks-" + UUID().uuidString
    let previous = CollabKeyStore.defaults
    let defaults = UserDefaults(suiteName: suite)!
    CollabKeyStore.defaults = defaults
    defer {
      CollabKeyStore.defaults = previous
      defaults.removePersistentDomain(forName: suite)
    }
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    let member: (String, String) -> DeskObject = { id, role in
      ["id": id, "name": id, "role": role, "status": "active", "generation": 1, "tier": "L1A_FILE_IO"]
    }
    let members = [member("o", "standard"), member("a", "worker"), member("v", "worker")]
    func project(_ id: String, _ revision: Int) -> DeskObject {
      ["id": id, "revision": revision, "goal": "时序验收", "round": 1, "stage": "待确认",
       "state": "confirming", "action": "confirm",
       "rows": [["id": "j", "round": 1, "role": "R", "attempt": 1, "job": "j"]]]
    }
    func snap(_ stream: String, _ seq: Int, projects: [DeskObject]) {
      model.receive("botInbox", [
        "bots": members, "projects": projects, "projectionId": stream, "projectionSeq": seq,
      ])
    }
    func readProject(_ request: SineItem, _ rev: Int) {
      model.receive("botResult", [
        "requestId": request["requestId"], "project": project(request["root"], rev),
      ])
    }
    let pin = String(repeating: "c", count: 64)
    let draft = bots.projectDraft
    func fillDraft(_ goal: String) {
      draft.fields.goal = goal
      draft.fields.owner = "o"
      if !draft.fields.members.contains("a") { draft.select("a", true) }
      draft.fields.reviewer = "v"
    }

    // 1. Committed create across stream switch must not reconcile against pre-write stream.
    snap("stream-a", 10, projects: [project("p", 1), project("q", 1)])
    bots.openProject(model, root: "")
    fillDraft("跨流创建")
    bots.send(model, "workbench.startProject", draft.fields.payload)
    let pre1 = posted.removeLast()
    model.receive("botResult", ["requestId": pre1["requestId"], "writeState":"preview", "preflight": ["pin": pin]])
    bots.send(model, "workbench.startProject", draft.fields.payload)
    let create1 = posted.removeLast()
    model.receive("botResult", [
      "requestId": create1["requestId"], "id": "created", "writeState": "committed",
      "projectionId": "stream-b", "projectionSeq": 1,
    ])
    precondition(bots.projectSync["created"]?.state == .syncing && bots.formsWaiting)
    precondition(bots.projectRoot == "created" && bots.projectReadError == "已提交，页面同步中。")
    precondition(bots.issue == "已提交，页面同步中。" && draft.fields.goal.isEmpty)
    precondition(bots.pendingProjectEntries.count == 1)
    let staleGet = posted.removeLast()
    precondition(staleGet["method"] == "workbench.getProject" && staleGet["root"] == "created")
    model.receive("botResult", ["requestId": staleGet["requestId"], "issue": "暂不可读"])
    precondition(bots.projectReadError == "已提交，页面同步中。")
    // Stream switches to stream-b seq 1: sync completes and re-reads.
    snap("stream-b", 1, projects: [project("created", 1), project("p", 1), project("q", 1)])
    precondition(bots.projectSync.isEmpty && !bots.formsWaiting && bots.pendingProjectEntries.isEmpty)
    readProject(posted.removeLast(), 1)
    precondition(bots.canActOnProject(bots.projectDetail))
    // Out-of-order lower sequence on the same stream must not roll back projection.
    snap("stream-b", 2, projects: [project("created", 2), project("p", 1), project("q", 1)])
    snap("stream-b", 1, projects: [project("created", 1), project("p", 1), project("q", 1)])
    precondition(bots.projects.first(where: { $0.id == "created" })?.count("revision") == 2)
    readProject(posted.removeLast(), 2)

    precondition(bots.issue.isEmpty)
  }

  static func checkProjectWorkbench() {
    let suite = "ProjectChecks-" + UUID().uuidString
    let previous = CollabKeyStore.defaults
    let defaults = UserDefaults(suiteName:suite)!
    CollabKeyStore.defaults = defaults
    defer {
      CollabKeyStore.defaults = previous
      defaults.removePersistentDomain(forName:suite)
    }
    let host = Workbench()
    let model = host.session, bots = model.botSlice
    var posted = [SineItem]()
    model.post = { posted.append(SineItem($0)); return true }
    model.online = true
    let member: (String,String) -> DeskObject = { id,role in
      ["id":id,"name":id,"role":role,"status":"active","generation":1,"tier":"L1A_FILE_IO"]
    }
    let members = [member("o","standard"),member("a","worker"),member("v","worker")]
    func project(_ id:String,_ revision:Int) -> DeskObject {
      ["id":id,"revision":revision,"goal":"验收项目","round":1,"stage":"待确认","state":"confirming",
       "action":"confirm","rows":[["id":"j","round":1,"role":"R","attempt":1,"job":"j"]]]
    }
    func snap(_ n:Int, rev:Int = 1) {
      model.receive("botInbox",["bots":members,"projects":[project("p",rev),project("q",1)],"projectionId":"stream","projectionSeq":n])
    }
    func read(_ request:SineItem,_ rev:Int) {
      model.receive("botResult",["requestId":request["requestId"],"project":project(request["root"],rev)])
    }
    snap(1)
    let draft = bots.projectDraft
    draft.fields.goal = "保留输入"
    draft.fields.owner = "o"
    draft.select("a",true)
    draft.fields.reviewer = "v"
    draft.changeRepo("/fixture/one")
    draft.fields.paths["a"] = "a.txt"
    draft.changeRepo("/fixture/one")
    precondition(draft.fields.files("a") == ["a.txt"])
    draft.changeRepo("")
    precondition(draft.fields.members == ["a"] && draft.fields.paths.isEmpty && draft.fields.errors(bots.bots).isEmpty)
    var invalid = draft.fields
    invalid.reviewer = "a"
    precondition(invalid.errors(bots.bots).first?.id == .reviewer)
    invalid = draft.fields
    invalid.repo = "fixture"
    precondition(invalid.errors(bots.bots).first?.id == .files("a"))
    invalid.paths["a"] = "A.txt\na.txt"
    precondition(!invalid.errors(bots.bots).isEmpty)
    invalid.paths["a"] = (0...8).map { "\($0).txt" }.joined(separator:"\n")
    precondition(!invalid.errors(bots.bots).isEmpty)
    precondition(ProjectColumns.fit(979,scale:1) == .compact)
    precondition(ProjectColumns.fit(980,scale:1) == .split)
    precondition(ProjectColumns.fit(1099,scale:1) == .split)
    precondition(ProjectColumns.fit(1100,scale:1) == .full)
    precondition(ProjectColumns.fit(1100,scale:1.5) == .split)
    precondition(ProjectColumns.fit(1099,scale:1,previous:.full) == .full)
    bots.openProject(model,root:"p")
    bots.showProject(model,root:"q")
    bots.showProject(model,root:"p")
    let recent = posted.removeLast()
    let old = posted.removeLast(), first = posted.removeLast()
    read(first,3); read(old,4)
    precondition(bots.projectDetail.id.isEmpty)
    read(recent,1)
    let detail = bots.projectDetail
    precondition(bots.canActOnProject(detail))
    snap(2,rev:2)
    precondition(!bots.canActOnProject(detail) && bots.projectDetail.id == "p")
    bots.decideProject(model,detail:detail,choice:"cancel")
    precondition(posted.count == 1 && posted[0]["method"] == "workbench.getProject")
    read(posted.removeLast(),2)
    bots.decideProject(model,detail:bots.projectDetail,choice:"pause")
    bots.decideProject(model,detail:bots.projectDetail,choice:"cancel")
    precondition(posted.count == 1 && posted[0]["choice"] == "pause")
    let decision = posted.removeLast()
    precondition(decision.count("revision") == 2 && !decision["key"].isEmpty)
    model.receive("botInbox",["issue":"快照暂不可用。"])
    model.receive("botResult",["requestId":decision["requestId"],"id":"p","writeState":"committed",
      "issue":"刷新失败","projectionId":"stream","projectionSeq":3])
    precondition(bots.projectSync["p"]?.state == .syncing && posted.isEmpty)
    snap(3,rev:3)
    precondition(bots.projectSync.isEmpty && bots.pendingProjectEntries.isEmpty)
    read(posted.removeLast(),3)
    bots.decideProject(model,detail:bots.projectDetail,choice:"confirm")
    let lost = posted.removeLast()
    model.receive("botResult",["requestId":lost["requestId"],"writeState":"unknown","issue":"断线"])
    precondition(bots.hasUnresolvedDecision("p"))
    bots.decideProject(model,detail:bots.projectDetail,choice:"confirm")
    precondition(posted.isEmpty)
    bots.closeProject(model)
    bots.settingsPage = "通用"
    model.showBotReader("botInbox")
    precondition(!bots.settingsNavigation.isOpen && model.panel?.id == "botInbox")
    bots.openProject(model,root:"q",anchor:"q")
    precondition(!bots.projectsOpen && posted.isEmpty)
    bots.panelDismissed(model,wires:true)
    precondition(!bots.projectsOpen && posted.isEmpty)
    bots.panelDismissed(model)
    precondition(bots.projectsOpen && bots.projectRoot == "q")
    read(posted.removeLast(),1)
    precondition(bots.canActOnProject(bots.projectDetail))
    bots.closeProject(model)
    precondition(model.panel?.id == "botInbox" && bots.inboxAnchor == "q")
    model.closePanel()
    precondition(draft.fields.goal == "保留输入" && draft.fields.members == ["a"])
    let pin = String(repeating:"a",count:64)
    func preview() {
      bots.send(model,"workbench.startProject",draft.fields.payload)
      let r = posted.removeLast()
      precondition(r.flag("previewOnly"))
      model.receive("botResult",["requestId":r["requestId"],"preflight":["pin":pin]])
    }
    preview()
    bots.send(model,"workbench.startProject",draft.fields.payload)
    let create = posted.removeLast()
    precondition(!create.flag("previewOnly") && create["expected"] == pin)
    model.receive("botResult",["requestId":create["requestId"],"writeState":"unknown"])
    preview()
    precondition(bots.projectPreview.empty && bots.pendingProjectEntries.count == 2)
    bots.send(model,"workbench.startProject",draft.fields.payload)
    let again = posted.removeLast()
    precondition(again.flag("previewOnly") && again["key"] == create["key"])
    model.receive("botResult",["requestId":again["requestId"],"writeState":"committed","id":"created",
      "projectionId":"stream","projectionSeq":4])
    precondition(bots.pendingProjectEntries.count == 2 && draft.fields.goal.isEmpty)
    precondition(bots.submittedProject == "created")
    snap(4,rev:3)
    precondition(bots.pendingProjectEntries.count == 1 && bots.projectSync.isEmpty)
    draft.fields.goal = "旧输入"
    bots.send(model,"workbench.startProject",draft.fields.payload)
    let late = posted.removeLast()
    draft.fields.goal = "新输入"
    model.receive("botResult",["requestId":late["requestId"],"preflight":["pin":pin]])
    precondition(bots.projectPreview.empty && draft.fields.goal == "新输入")
    // A cursor replacement is not an edit. The recovered receipt must consume
    // precisely its submitted draft, even after the preview pin expired.
    let submittedFields = draft.fields
    for edited in [false, true] {
      draft.fields = submittedFields
      preview()
      bots.send(model,"workbench.startProject",draft.fields.payload)
      let submitting = posted.removeLast()
      precondition(!submitting.flag("previewOnly") && submitting["expected"] == pin)
      if edited {
        draft.fields.goal = "临时修改"
        draft.fields = submittedFields
      }
      let seq = edited ? 6 : 5
      model.receive("botInbox", ["reset":true, "bots":members, "projectionId":"stream", "projectionSeq":seq])
      model.receive("botResult", ["requestId":submitting["requestId"],"writeState":"committed",
        "id":"created","projectionId":"stream","projectionSeq":seq])
      precondition(bots.projectPreview.empty && bots.pendingProjectEntries.count == 1)
      precondition(edited ? draft.fields == submittedFields : draft.fields.goal.isEmpty)
    }
    let pending = SineItem(["round":2, "role":"A", "attempt":2, "edgeId":"e2", "cardId":"c", "delivery":"delivery"])
    let original = SineItem(["round":1,"role":"A","attempt":1,"job":"same","edgeId":"e1","cardId":"c"])
    let reused = SineItem(["round":2,"role":"B","attempt":1,"job":"same","status":"reused"])
    let steps = [pending,reused,original]
    precondition(ProjectLocation.card("c").resolve(steps)?.projectStepID == "2/A/2")
    precondition(ProjectLocation.edge("e1").resolve(steps)?.projectStepID == "1/A/1")
    precondition(ProjectLocation.job("same").resolve(steps)?.projectStepID == "1/A/1")
    precondition(ProjectLocation.edge("missing").resolve(steps) == nil)
    bots.openProject(model,root:"q",step:.edge("e1"))
    let firstVisit = bots.projectVisit
    let earlier = posted.removeLast()
    bots.openProject(model,root:"q",step:.edge("e2"))
    let current = posted.removeLast()
    read(earlier,99)
    precondition(bots.projectVisit != firstVisit && bots.projectFocus == .edge("e2") && bots.projectDetail.empty)
    var q = project("q",1)
    q["rows"] = steps.map(\.raw)
    model.receive("botResult",["requestId":current["requestId"],"project":q])
    for outcome in ["wrong","unknown","committed"] {
      let detail = bots.projectDetail
      bots.resolveProjectDelivery(model,detail:detail,delivery:"delivery",accept:true)
      bots.resolveProjectDelivery(model,detail:detail,delivery:"delivery",accept:false)
      precondition(posted.count == 1 && bots.hasUnresolvedDecision("q"))
      let send = posted.removeLast()
      model.receive("botResult",["requestId":send["requestId"],"id":outcome == "wrong" ? "other":"delivery",
        "writeState":outcome == "unknown" ? "unknown":"committed","projectionId":"stream","projectionSeq":7])
      precondition(bots.hasUnresolvedDecision("q") && !bots.canActOnProject(detail))
      if outcome == "committed" {
        snap(7)
        precondition(!bots.hasUnresolvedDecision("q"))
      } else {
        let entry = bots.pendingProjectEntries.first { $0.slot.contains(".delivery.") }!
        precondition(entry.label.contains("接收投递"))
        entry.finish(committed:true)
      }
    }
    bots.closeProject(model)
    bots.collaborationOpen = true
    bots.openProject(model,root:"q",anchor:"e2",step:.edge("e2"))
    bots.panelDismissed(model,wires:true)
    precondition(bots.projectsOpen && bots.projectFocus == .edge("e2"))
    bots.closeProject(model)
    precondition(bots.collaborationOpen && bots.wireAnchor == "e2")
    bots.collaborationOpen = false
    print("PASS scoped delivery reconciliation, exact project step navigation and reset-before-commit draft ownership")
    print("PASS responsive projects, preserved drafts, stale decisions, navigation sequencing and post-commit recovery")
  }

  static func checkWriteReceipts() {
    let fields: DeskObject = ["edgeId":"a","sourceId":"s","targetId":"t","mode":"auto","revision":4,"autoSubmit":true]
    let route = SineItem(["id":"a","sourceId":"s","targetId":"t","mode":"auto","revision":5,"autoSubmit":1])
    let op = FormOperation(fields, inspect: 1)
    let method = "workbench.configureTrigger"
    op.finish(SineItem(["requestId":"other","writeState":"rejected"]), method: method)
    precondition(op.state == .sending)
    op.finish(SineItem(["id":"a","requestId":op.id,"writeState":"committed","issue":"同步失败","projectionId":"p","projectionSeq":3]), method:method)
    op.reconcile(stream:"p",sequence:2,routes:[route])
    precondition(op.state == .syncing)
    op.reconcile(stream:"p",sequence:3,routes:[route])
    precondition(op.state == .saved)
    op.finish(SineItem(["requestId":op.id,"writeState":"rejected"]), method:method)
    precondition(op.state == .saved)
    let changed = FormOperation(fields, inspect: 2)
    changed.finish(SineItem(["id":"a","requestId":changed.id,"writeState":"committed","projectionId":"p","projectionSeq":6]), method:method)
    changed.reconcile(stream:"new",sequence:1,routes:[])
    precondition(changed.state == .changed)
    for state in ["rejected","unknown"] {
      let pending = FormOperation(fields, inspect: 3)
      pending.finish(SineItem(["requestId":pending.id,"writeState":state]), method:method)
      precondition(pending.state == (state == "rejected" ? .rejected : .unknown))
    }
    let decision = FormOperation(["id":"delivery","accept":false],inspect:1)
    decision.finish(SineItem(["requestId":decision.id,"writeState":"committed","id":"wrong","projectionId":"p","projectionSeq":7]),method:"workbench.resolveForm")
    precondition(decision.state == .changed)

    let suite = "SineChecks-" + UUID().uuidString
    let previous = CollabKeyStore.defaults
    let defaults = UserDefaults(suiteName:suite)!
    CollabKeyStore.defaults = defaults
    defer {
      CollabKeyStore.defaults = previous
      defaults.removePersistentDomain(forName:suite)
    }
    let receiver:DeskObject = ["sourceId":"s","botId":"worker","label":"同名","instruction":"样本","mode":"manual"]
    let first = CollabKeyStore.reserveReceiver(receiver)!
    let lost = FormOperation(receiver,inspect:1,reservation:first)
    lost.finish(SineItem(["requestId":lost.id,"writeState":"unknown"]),method:method)
    precondition(lost.state == .unknown && CollabKeyStore.reserveReceiver(receiver) == nil)
    precondition(CollabKeyStore.entries.count == 1 && !CollabKeyStore.entries[0].label.contains("同名"))
    CollabKeyStore.entries[0].finish(committed:true)
    let again = CollabKeyStore.reserveReceiver(receiver)!
    first.finish(committed:true)
    precondition(first.key != again.key && CollabKeyStore.reserveReceiver(receiver) == nil)
    let committed = FormOperation(receiver,inspect:2,reservation:again)
    committed.finish(SineItem(["requestId":committed.id,"writeState":"committed","id":"new","projectionId":"s","projectionSeq":10]),method:method)
    precondition(committed.state == .syncing && CollabKeyStore.reserveReceiver(receiver) == nil)
    committed.reconcile(stream:"after-reconnect",sequence:1,routes:[
      SineItem(["id":"new","sourceId":"s","targetBot":"worker","mode":"manual","revision":1])
    ])
    precondition(committed.state == .saved && CollabKeyStore.entries.isEmpty)
    for bucket in [CollabKeyStore.projectBucket,CollabKeyStore.decisionBucket,CollabKeyStore.submitBucket,CollabKeyStore.retryBucket] {
      let capacity = [CollabKeyStore.projectBucket,CollabKeyStore.decisionBucket].contains(bucket) ? 32 : 128
      for i in 0..<capacity {
        let slot = "slot-" + String(i)
        let entry = CollabKeyStore.reserve(bucket:bucket,slot:slot)!
        entry.finish(committed:false)
        precondition(CollabKeyStore.load(bucket:bucket,slot:slot) == nil)
        let original = CollabKeyStore.reserve(bucket:bucket,slot:slot)!
        let replay = CollabKeyStore.reserve(bucket:bucket,slot:slot)!
        replay.finish(committed:false)
        precondition(!replay.fresh && CollabKeyStore.load(bucket:bucket,slot:slot) == original.key)
      }
      precondition(CollabKeyStore.reserve(bucket:bucket,slot:"extra") == nil)
      let pending = CollabKeyStore.entries.filter { $0.bucket == bucket }
      precondition(pending.count == capacity)
      pending.first!.finish(committed:true)
      precondition(CollabKeyStore.reserve(bucket:bucket,slot:"extra") != nil)
    }
    print("PASS request-specific receipts, lost replies, receiver recovery and bounded slots")
  }
  static func main() throws {
    checkWriteReceipts()
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    let host = Workbench()
    precondition(SineRules.isLoaded)
    precondition(SineRules.shared.skills == Set(BuiltInSkill.allCases.map(\.id)))
    precondition(
      Set(SineRules.shared.archiveErrors.keys) == Set(ArchiveFailure.allCases.map(\.rawValue)))
    checkDraftInput()
    checkNativeLane()
    checkPrivateApproval()
    checkBotInbox()
    checkBotReader()
    checkRoutineRenewal()
    checkStudioStartup()
    checkStudioReads()
    checkCollapsedTracks()
    checkStudioConsent()
    checkProjectWorkbench()
    checkProjectTimingGuards()
    checkStudioLifecycle()
    checkStudioProgress()
    checkStudioContinuation()
    checkStudioDrafts()
    try checkStudioDraftStore()
    try checkStageOrdering()
    checkStudioLayout()
    checkStudioMoves()
    checkStudioTrackBrowser()
    checkCardAndJobIdentity()
    checkRoundRequestIsolation()
    checkDeliveryAttemptIdentity()
    checkCreatePanelUnrelatedReceipts()
    checkSameBotWireSelection()
    checkStudio()
    checkHarness()
    checkSwitchAndReconnect(host)
    checkChoiceReceipts(host)
    checkRecoveryAndIdentity(host)
    let client = host.session
    let service = DeskService()
    var snapshots = [String]()
    service.onDesktop = { event, data in
      if event == "state" { return }
      let session = SineSession(host, skillStore: nil)
      session.post = {
        snapshots.append(SineItem($0)["op"])
        return true
      }
      session.receive(event, data)
    }
    let damaged = Data(
      "{\"type\":\"desktop\",\"event\":\"state\",\"data\":{\"title\":\"\\ud800\"}}\n".utf8)
    let intact = Data(
      "{\"type\":\"desktop\",\"event\":\"state\",\"data\":{\"title\":\"正常🌊\"}}\n".utf8)
    service.receive(damaged + damaged + intact.prefix(15))
    precondition(snapshots == ["snapshot"])
    service.receive(intact.dropFirst(15) + damaged)
    precondition(snapshots == ["snapshot", "snapshot"])
    print("PASS malformed frames request only one local snapshot per incident, no task replay")
    let now = Date(timeIntervalSince1970: 1_792_000_000.123)
    let checked = (now.timeIntervalSince1970 * 1000).rounded()
    func cycle(_ period: String, _ value: Double) -> DeskObject {
      [
        "id": period, "period": period, "remaining": value, "value": "\(Int(value))%",
        "reset": checked + 10_800_000,
      ]
    }
    let week = cycle("每周", 74)
    let hour = cycle("5 小时", 48)
    let primary: DeskObject = [
      "id": "codex", "name": "Codex", "enabled": true, "checkedAt": checked,
      "groups": [["id": "account", "name": "", "windows": [week, hour]]],
    ]
    let secondary: DeskObject = [
      "id": "antigravity", "name": "Antigravity", "enabled": true, "checkedAt": checked,
      "groups": [
        ["id": "gemini", "name": "Gemini", "windows": [cycle("每周", 63)]],
        ["id": "thirdParty", "name": "Claude / GPT", "windows": [cycle("每周", 0)]],
      ],
    ]
    let two = QuotaReading(SineItem(primary), model: "", now: now)
    precondition(two.fraction(two.weekly) == 0.74 && two.fraction(two.hours) == 0.48)
    let before = QuotaReading(SineItem(primary), model: "", now: now.addingTimeInterval(899.999))
    precondition(!before.stale)
    let stale = QuotaReading(SineItem(primary), model: "", now: now.addingTimeInterval(900))
    precondition(stale.stale && stale.fraction(stale.hours) == nil)
    let one = QuotaReading(SineItem(secondary), model: "gemini-example", now: now)
    precondition(one.hours == nil && one.fraction(one.weekly) == 0.63)
    let empty = QuotaReading(SineItem(secondary), model: "claude-example", now: now)
    precondition(empty.fraction(empty.weekly) == 0 && empty.hours == nil)
    let unknown = QuotaReading(SineItem(secondary), model: "x", now: now)
    precondition(unknown.fraction(unknown.weekly) == nil && unknown.hours == nil)
    precondition(unknown.detailGroup("").id == "gemini" && unknown.group.empty)
    precondition(one.detailGroup("thirdParty").id == "thirdParty")
    var translated = secondary
    translated["groups"] = [
      ["id": "thirdParty", "name": "第三方", "windows": [cycle("每周", 32)]],
      ["id": "gemini", "name": "谷歌", "windows": [cycle("每周", 99)]],
    ]
    let reordered = QuotaReading(SineItem(translated), model: "gemini-example", now: now)
    precondition(reordered.detailGroup("thirdParty")["name"] == "第三方")
    precondition(reordered.detailGroup("missing").id == "gemini")
    precondition(reordered.fraction(reordered.weekly) == 0.99)
    print("PASS quota picker keeps stable IDs across labels, unknown models and reorder")
    print("PASS double, single, exhausted, unknown, expired and model-specific quota rings")
    let actual = Date().timeIntervalSince1970 * 1000
    var sampleA = primary
    var sampleB = secondary
    sampleA["checkedAt"] = actual
    sampleB["checkedAt"] = actual
    sampleA["groups"] = [
      [
        "id": "account", "name": "",
        "windows": [
          week.merging(["reset": actual + 10_800_000]) { _, b in b },
          hour.merging(["reset": actual + 10_800_000]) { _, b in b },
        ],
      ]
    ]
    sampleB["groups"] = [
      [
        "id": "gemini", "name": "Gemini",
        "windows": [cycle("每周", 63).merging(["reset": actual + 10_800_000]) { _, b in b }],
      ]
    ]
    let id = UUID().uuidString.lowercased()
    let assistant = client.primary
    let route: DeskObject = ["member": "antigravity", "model": "gemini-test"]
    let check: DeskObject = [
      "token": "demo", "label": "Antigravity", "project": "当前项目", "scope": "fixed",
      "member": "antigravity",
    ]
    let people: DeskObject = [
      "id": assistant, "name": "小弦", "face": "fern", "wave": "sine", "member": "antigravity",
      "model": "gemini-test",
    ]
    let models: [DeskObject] = [
      [
        "id": "codex:demo", "goals": true, "member": "codex", "model": "demo", "name": "Codex",
        "service": "Codex",
        "levels": [["id": "high", "name": "高"]],
      ],
      [
        "id": "antigravity:gemini-test", "member": "antigravity", "model": "gemini-test",
        "name": "Antigravity", "service": "Antigravity", "levels": [["id": "high", "name": "高"]],
      ],
    ]
    let rooms: [DeskObject] = [
      [
        "id": id, "title": "检查开发环境", "project": "当前项目", "state": "waiting", "pending": 1,
        "assistant": assistant,
      ],
      ["id": "other", "title": "整理发布清单", "state": "idle", "assistant": assistant],
      ["id": "another", "title": "采样库命名规则", "state": "idle", "assistant": assistant],
    ]
    let question: DeskObject = ["id": "a", "role": "user", "body": "帮我检查一下 Antigravity 的安装状态。"]
    var response: DeskObject = [
      "id": "b", "role": "assistant", "name": "小弦", "face": "fern", "wave": "sine",
      "state": "waiting",
      "localOnly": true, "localCheck": check, "body": "我会核对版本和签名，不会运行目标程序或修改文件。",
    ]
    var state: DeskObject = [
      "id": id, "primary": assistant, "ready": true, "models": models, "rooms": rooms,
      "quotas": [sampleA, sampleB],
      "rows": [question, response], "route": route, "person": people, "assistant": assistant,
      "title": "检查开发环境", "project": "scratch",
      "projects": [["id": "scratch", "name": "临时工作区", "scratch": true]], "activity": "waiting",
    ]
    checkContacts(host, state: state)
    checkDirectoryEdges(host, state: state)
    checkDirectoryCache(host, state: state)
    checkSkills(host, state: state)
    checkWorkbenchGrants(host, state: state)
    checkEditingBoundaries(host, state: state)
    checkCards(host, state: state)
    checkSine0152Regressions(host, state: state)
    checkConfirmationTimeout(host, state: state)
    checkMemoryEditor()
    checkLifecycleAndFlush(state)
    checkOfflineDraftAndTerminateGuard(state)
    checkOfflineDraftEntryBaselineAndArchiveGate(state)
    var sent = [DeskObject]()
    client.post = {
      sent.append($0)
      return true
    }
    client.online = true
    client.setState(SineItem(state))
    precondition(client.modelID == "antigravity:gemini-test")
    for input in ["/goal", "/goal pause", "/goal resume", "/goal clear", "/goal 整理清单"] {
      client.refreshDraft(input)
      client.sendMessage()
      precondition(!sent.contains { $0["op"] as? String == "begin" } && client.draft == input)
      client.closePanel()
      client.message = ""
    }
    let legacyClient = SineSession(host, skillStore: nil)
    var legacySent = [DeskObject]()
    legacyClient.post = {
      legacySent.append($0)
      return true
    }
    var noRevState = state
    noRevState["draft"] = "/goal 整理清单"
    noRevState["draftRevision"] = ""
    legacyClient.online = true
    legacyClient.setState(SineItem(noRevState))
    precondition(legacyClient.draft == "/goal 整理清单" && legacyClient.draftRevision.isEmpty)
    legacyClient.sendMessage()
    precondition(
      legacyClient.panel?.id == "goal"
        && UUID(uuidString: legacyClient.draftRevision) != nil
        && legacyClient.draftRevision == legacyClient.draftRevision.lowercased()
        && legacyClient.goalCommandRevision == legacyClient.draftRevision
        && legacyClient.goalCommandDraft == "/goal 整理清单"
        && !legacySent.contains { $0["op"] as? String == "begin" })
    client.closePanel()
    client.refreshDraft("")
    client.message = ""
    client.refreshDraft("保留草稿")
    let count = sent.count
    precondition(!client.appendCitation("不应加入", room: "other"))
    precondition(!client.appendCitation(String(repeating: "a", count: 24001), room: id))
    precondition(client.appendCitation("笔记引用　示例.md · 第 3 行\n> /goal pause", room: id))
    precondition(
      client.draft.hasPrefix("保留草稿") && sent.count == count + 1
        && sent.last?["op"] as? String == "draft")
    client.notice = ""
    client.refreshDraft("测试一次发送")
    client.sendMessage()
    let nonce = client.nonce
    client.sendMessage()
    precondition(!nonce.isEmpty && sent.filter { $0["op"] as? String == "begin" }.count == 1)
    client.receive("prepared", ["origin": id, "nonce": nonce, "token": "one", "turns": []])
    client.panel = SinePanel(id: "confirm")
    client.closePanel()
    precondition(client.nonce == nonce)
    client.receive("sent", ["id": id, "nonce": nonce, "text": "测试一次发送"])
    precondition(
      sent.filter { $0["op"] as? String == "dispatch" }.count == 1 && client.draft.isEmpty)
    client.receive("prepared", ["origin": id, "nonce": nonce, "token": "one", "turns": []])
    precondition(sent.filter { $0["op"] as? String == "dispatch" }.count == 1)
    client.roundDraft = SineRoundDraft(
      room: id, mode: "split", goal: "核对", template: "", chair: "", thinking: "",
      selected: ["codex"], tasks: ["codex": "任务"], sources: [:], routes: [:], efforts: [:])
    client.begin(["mode": "split", "text": "核对"])
    let reviewNonce = client.nonce
    client.receive("preview", ["id": id, "nonce": reviewNonce, "token": "split"])
    precondition(client.canEditRound)
    client.editRound()
    precondition(
      client.nonce.isEmpty && client.panel?.id == "round"
        && client.roundDraft?.tasks["codex"] == "任务")
    client.receive("prepared", ["origin": id, "nonce": reviewNonce, "token": "split", "turns": []])
    precondition(sent.filter { $0["op"] as? String == "dispatch" }.count == 1)
    client.closePanel()
    let start = sent.count
    client.openContext()
    let request = client.context.request
    precondition(sent.last?["op"] as? String == "context" && client.panel?.id == "context")
    client.receive("context", ["nonce": "stale", "id": id, "token": "ignore"])
    precondition(client.context.report.empty)
    let item: DeskObject = [
      "id": "source", "kind": "reply", "anchor": "b", "version": "v",
      "label": "第 1 轮 · 小弦 · 助手判断", "text": "输出中没有发现重复发送。",
    ]
    let usage: DeskObject = [
      "kind": "service", "used": 62400, "max": 80000, "percent": 78, "time": checked,
      "last": checked,
    ]
    var report: DeskObject = [
      "nonce": request, "id": id, "token": "checked", "service": "Codex", "model": "demo",
      "name": "小弦", "project": "临时工作区", "usage": usage, "pins": [["text": "只做评审，不改文件。"]],
      "items": [item], "earlier": 0, "notes": ["回复使用中文。"],
    ]
    client.receive("context", report)
    precondition(client.context.report["token"] == "checked")
    let choice: DeskObject = ["token": "checked", "mode": "fresh", "items": [item], "count": 1]
    client.applyContext(choice)
    precondition(sent.last?["op"] as? String == "applyContext")
    precondition(
      !sent[start...].contains { ["begin", "dispatch"].contains($0["op"] as? String ?? "") })
    client.receive("contextApplied", ["nonce": client.context.request, "id": id, "choice": choice])
    precondition(client.context.direct["mode"] == "fresh" && client.panel == nil)
    client.refreshDraft("验收交接")
    client.sendMessage()
    precondition(SineItem(sent.last!).child("contexts").child(client.assistant)["mode"] == "fresh")
    client.abandon()
    let other = client.modelID == "codex:demo" ? "antigravity:gemini-test" : "codex:demo"
    client.chooseModel(other)
    precondition(client.context.direct.empty && client.draft == "验收交接")
    client.refreshDraft("")
    client.notice = ""
    print(
      "PASS pending context, stale report, explicit handoff, no dispatch on apply, discard on model switch"
    )
    // Locate/save/pagination concurrency guards keep original token and preserve draft.
    client.refreshDraft("保留定位草稿")
    client.openContext()
    let pageToken = client.context.request
    precondition(!pageToken.isEmpty && client.context.loading && !client.context.locating)
    let beforeLocatePage = sent.count
    client.locateSource("distant-row")
    client.goToSource("distant-row")
    precondition(
      client.context.request == pageToken && client.context.loading && !client.context.locating
        && sent.count == beforeLocatePage)
    report["nonce"] = pageToken
    report["token"] = "page-checked"
    client.receive("context", report)
    precondition(!client.context.loading && client.context.request.isEmpty)
    precondition(client.context.report["token"] == "page-checked")
    client.readContext(offset: 6)
    let page2Token = client.context.request
    client.locateSource("distant-row")
    precondition(client.context.request == page2Token && client.context.loading)
    report["nonce"] = page2Token
    client.receive("context", report)
    precondition(!client.context.loading && client.context.request.isEmpty)
    let saveChoice: DeskObject = [
      "token": "page-checked", "mode": "fresh", "items": [item], "count": 1,
    ]
    client.applyContext(saveChoice)
    let saveToken = client.context.request
    precondition(!saveToken.isEmpty && client.context.saving && !client.context.locating)
    let beforeLocateSave = sent.count
    client.locateSource("distant-row")
    client.goToSource("distant-row")
    client.receive("contextLocated", ["id": id, "anchor": "distant-row", "nonce": saveToken])
    precondition(
      client.context.request == saveToken && client.context.saving && !client.context.locating
        && client.panel?.id == "context" && sent.count == beforeLocateSave)
    client.receive("contextApplied", ["nonce": saveToken, "id": id, "choice": saveChoice])
    precondition(
      !client.context.saving && client.context.request.isEmpty && client.panel == nil
        && client.context.direct["mode"] == "fresh" && client.draft == "保留定位草稿")
    client.locateSource("distant-row")
    let locateToken = client.context.request
    precondition(!locateToken.isEmpty && client.context.locating)
    client.readContext(offset: 6)
    client.applyContext(saveChoice)
    client.receive("issue", ["op": "locateContext", "id": id, "nonce": "stale", "text": "忽略"])
    precondition(client.context.request == locateToken && client.context.locating)
    client.receive("issue", ["op": "context", "id": id, "nonce": locateToken, "text": "错配"])
    precondition(client.context.request == locateToken && client.context.locating)
    client.receive(
      "issue", ["op": "locateContext", "id": id, "nonce": locateToken, "text": "定位失败"])
    precondition(
      !client.context.locating && client.context.request.isEmpty
        && client.context.direct["mode"] == "fresh" && client.draft == "保留定位草稿")
    let oldPost = client.post
    client.post = { _ in false }
    client.locateSource("distant-row")
    precondition(
      !client.context.locating && client.context.request.isEmpty
        && client.context.direct["mode"] == "fresh" && client.draft == "保留定位草稿")
    client.post = oldPost
    client.refreshDraft("")
    client.dropContext()
    client.message = ""
    print("PASS locateSource guards saving/pagination, cleans failures without dropping drafts")
    client.saveMemory(client.primary, text: "样例", route: "codex:old-model")
    precondition(client.memoryRoute == "codex:old-model" && client.memoryRoute != client.modelID)
    client.closePanel()
    client.message = ""
    print("PASS preserved split edits, stale send rejection and original model memory binding")
    print(
      "PASS composer selection, one send, stale approval refused, draft cleared on durable acknowledgement"
    )
    checkStudioCommands()
    guard CommandLine.arguments.count == 2 else { return }
    let output = URL(fileURLWithPath: CommandLine.arguments[1])
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1160, height: 770), styleMask: [.borderless],
      backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    host.window = window
    // Optional diagnostics keep exercising the standalone editor and source
    // transcript, without adding a second navigation mode to the shipping app.
    let view = NSHostingView(rootView: EditorFixture(model:client))
    view.sizingOptions = []
    window.contentView = view
    func draw(_ file: String, _ width: Int = 1160, _ height: Int = 770, dark: Bool = false) throws {
      window.setContentSize(NSSize(width: width, height: height))
      window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
      let limit = Date().addingTimeInterval(0.3)
      while Date() < limit { RunLoop.main.run(until: Date().addingTimeInterval(0.025)) }
      window.layoutIfNeeded()
      view.layoutSubtreeIfNeeded()
      let area = view.bounds
      guard let bitmap = view.bitmapImageRepForCachingDisplay(in: area) else {
        throw DeskIssue.invalid
      }
      view.cacheDisplay(in: area, to: bitmap)
      guard let image = bitmap.representation(using: .png, properties: [:]) else {
        throw DeskIssue.invalid
      }
      try image.write(to: output.appendingPathComponent(file + ".png"))
      print("PASS native render", file, width, height)
    }
    let priorRows = state["rows"]
    let priorActivity = state["activity"]
    state["activity"] = "completed"
    for (index, sample) in samples.enumerated() {
      var cardRow: DeskObject = [
        "role": "assistant", "state": "completed", "body": reply(sample),
        "replyCard": true, "id": "card-\(index)", "name": "小弦", "owner": assistant,
        "member": "antigravity", "model": "gemini-test",
      ]
      cardRow["wave"] = "sine"
      state["rows"] = [cardRow]
      client.setState(SineItem(state))
      try draw("card-\(index)", index == 2 ? 950 : 1160, 800, dark: index == 1)
    }
    state["rows"] = priorRows
    state["activity"] = priorActivity
    state["contexts"] = [
      ["id": assistant + ":" + client.modelID, "usage": usage, "count": 1] as DeskObject
    ]
    client.setState(SineItem(state))
    try draw("light")
    let directorySample = contactSample(state)
    client.setState(SineItem(directorySample))
    try draw("contacts")
    try draw("contacts-narrow", 854, 575, dark: true)
    client.setState(SineItem(state))

    func editor(in target: NSView) -> SineTextView? {
      if let found = target as? SineTextView { return found }
      for child in target.subviews {
        if let result = editor(in: child) { return result }
      }
      return nil
    }
    guard let text = editor(in: view) else { throw DeskIssue.invalid }
    let firstCall = sent.count
    let notFoundRange = NSRange(location: NSNotFound, length: 0)
    func key(_ code: UInt16, _ chars: String, repeatKey: Bool = false) {
      let event = NSEvent.keyEvent(
        with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
        windowNumber: window.windowNumber, context: nil, characters: chars,
        charactersIgnoringModifiers: chars,
        isARepeat: repeatKey, keyCode: code)!
      text.keyDown(with: event)
    }
    text.insertText("/", replacementRange: notFoundRange)
    precondition(client.activeSkill == .context && client.draft.isEmpty)
    key(125, "\u{F701}")
    precondition(client.activeSkill == .handoff)
    key(126, "\u{F700}")
    precondition(client.activeSkill == .context)
    text.setMarkedText(
      "ping", selectedRange: NSRange(location: 4, length: 0), replacementRange: notFoundRange)
    precondition(text.hasMarkedText() && client.activeSkill == .context)
    text.insertText("评审", replacementRange: notFoundRange)
    precondition(!text.hasMarkedText() && client.activeSkill == .review)
    key(36, "\r", repeatKey: true)
    precondition(client.activeSkill == .review)
    key(36, "\r")
    precondition(client.skillMenu == nil && client.panel == nil && !client.notice.isEmpty)
    client.notice = ""
    text.insertText("/", replacementRange: NSRange(location: 0, length: text.string.utf16.count))
    key(53, "\u{1b}")
    precondition(client.skillMenu == nil && client.draft.isEmpty)
    precondition(
      !sent[firstCall...].contains {
        ["begin", "dispatch", "confirm"].contains($0["op"] as? String ?? "")
      })
    print("PASS AppKit slash, IME marked text, arrows, Return repeat, no fallback and Escape")
    // Real text-system changes exercise the IME and selection callbacks that
    // direct session edits skip. Typing after Cmd+A must not replace the draft.
    func settleEditor() {
      RunLoop.main.run(until: Date().addingTimeInterval(0.08))
      window.layoutIfNeeded()
      view.layoutSubtreeIfNeeded()
    }
    func checkTransientSearch() {
      settleEditor()
      let original = text.string
      let originalRevision = client.draftRevision
      let saved = NSRange(location: 0, length: original.utf16.count)
      precondition(!original.isEmpty)
      for suffix in [" ", "，", "。", "：样例"] {
        text.setSelectedRange(saved)
        let first = sent.count
        for part in ["/", "rev", suffix] {
          text.insertText(part, replacementRange: notFoundRange)
        }
        key(53, "\u{1b}")
        settleEditor()
        precondition(client.skillMenu == nil && client.composerText == original)
        precondition(text.string == original && text.selectedRange() == saved)
        precondition(client.draftRevision == originalRevision)
        precondition(
          !sent[first...].contains {
            ["draft", "begin", "dispatch", "confirm"].contains($0["op"] as? String ?? "")
          })
      }
    }
    client.refreshDraft("我选中的草稿 🎧")
    checkTransientSearch()
    client.refreshDraft("")
    settleEditor()
    print("PASS AppKit transient skill search preserves selection, text and revision")
    client.editComposer("/")
    try draw("skills")
    client.toggleCatalog()
    try draw("catalog", 1030, 720, dark: true)
    client.toggleCatalog()
    client.scale = 1.4
    try draw("skills-narrow", 854, 575)
    client.editComposer("/评审")
    try draw("skills-search", 854, 575, dark: true)
    client.cancelSkills()
    client.round("both", skill: .handoff)
    client.roundDraft = SineRoundDraft(
      room: client.state.id, mode: "both", goal: "", template: "", chair: "", thinking: "",
      selected: ["antigravity"], tasks: [:], sources: [:], routes: [:], efforts: [:])
    client.context.choices["antigravity"] = SineItem(["items": [["id": "s1"], ["id": "s2"]]])
    client.stageRound()
    precondition(client.staged?.label == "交接给 Antigravity · 2 段")
    try draw("skill-draft", 854, 575)
    client.editComposer("保留这段交接说明")
    checkTransientSearch()
    client.clearStage()
    client.scale = 1
    try draw("dark", 1030, 680, dark: true)
    client.scale = 1.4
    try draw("narrow", 854, 575)
    client.scale = 1
    response["localOnly"] = false
    response.removeValue(forKey: "localCheck")
    response["requests"] =
      [
        [
          "id": "request", "token": "r", "title": "命令审批", "available": true,
          "text": "cat server/package.json",
          "options": [
            ["id": "accept", "label": "允许一次"],
            [
              "id": "acceptForSession", "label": "记住此选择", "scope": "Allow for this project",
              "warning": "请核对当前目录。",
            ], ["id": "decline", "label": "拒绝"],
          ],
        ]
      ] as [DeskObject]
    state["rows"] = [question, response]
    client.setState(SineItem(state))
    try draw("approval", 920, 640)
    var retry = state
    var pending = response
    pending["body"] = "读取项目配置需要你的确认。"
    pending["canStop"] = true
    pending["runId"] = "mock-run"
    pending["stopToken"] = "retry-stop"
    pending["error"] = "上次停止未生效，请核对任务后再次停止。"
    pending["requests"] = [
      [
        "id": "request", "token": "retry", "title": "命令审批", "available": true, "retry": true,
        "text": "cat server/package.json",
        "options": [["id": "accept", "label": "允许一次"], ["id": "decline", "label": "拒绝"]],
      ] as DeskObject
    ]
    retry["rows"] = [["id": "a", "role": "user", "body": "帮我检查一下开发环境。"], pending]
    client.setState(SineItem(retry))
    try draw("retry", 982, 810)
    try draw("retry-narrow", 860, 630, dark: true)
    var progress = state
    let result: DeskObject = [
      "id": "first", "role": "assistant", "batch": "batch", "name": "若水", "face": "tide",
      "wave": "triangle", "owner": "codex", "member": "codex", "model": "demo",
      "state": "completed",
      "body": "已修复空白页。两项导出测试均通过。", "checkedAt": actual,
      "evidence": [
        "changed": 2, "files": ["Export.swift", "ExportTests.swift"], "total": 1,
        "checks": [
          ["id": "test", "name": "swift test --filter ExportTests", "ok": true, "code": 0]
            as DeskObject
        ],
      ] as DeskObject,
    ]
    let missing: DeskObject = [
      "id": "second", "role": "assistant", "batch": "batch", "name": "小满", "face": "ember",
      "wave": "pulse", "owner": "antigravity", "member": "antigravity", "model": "gemini-test",
      "state": "interrupted", "partial": true, "body": "已复核单页导出，多页导出还需验证。",
      "checkedAt": actual, "issueToken": "mock", "problem": "中断", "canRepair": true,
    ]
    progress["rows"] = [
      ["id": "batch", "role": "user", "body": "修复导出空白页，再复核单页和多页导出。"] as DeskObject, result, missing,
    ]
    progress["rooms"] =
      [["id": id, "title": "修复导出空白页", "unresolved": 1, "state": "failed"] as DeskObject]
      + rooms.dropFirst()
    progress["title"] = "修复导出空白页"
    progress["summary"] = "1 中断 · 1 完成"
    progress["activity"] = "failed"
    progress["group"] = true
    client.setState(SineItem(progress))
    precondition(client.room.needsAttention && client.rows.last?.problemOpen == true)
    try draw("recovery", 1140, 820)
    try draw("recovery-narrow", 868, 610, dark: true)
    progress["goals"] = [
      [
        "id": "thread", "key": "key", "member": "codex", "owner": "codex", "name": "若水",
        "model": "demo", "verified": true, "canControl": true, "status": "paused", "used": 740,
        "budget": 3000,
        "text": "修复导出空白页\n\n验收标准\n单页和多页分别通过回归测试。",
      ] as DeskObject
    ]
    client.setState(SineItem(progress))
    try draw("goal", 1100, 785)
    print("PASS goal drafts, no chat fallback, interrupted member attention")
    state["id"] = ""
    state["rows"] = []
    state["title"] = ""
    state["activity"] = "idle"
    client.setState(SineItem(state))
    try draw("empty")
    let panels = NSHostingView(rootView: SinePanels(model: client))
    panels.sizingOptions = []
    window.contentView = panels
    window.setContentSize(NSSize(width: 670, height: 650))
    for sample in [
      "quickPerson", "newGroup", "search", "topics", "section",
      "assistant", "settings", "round", "connections", "goal", "repair", "tasks", "renewal",
      "context", "materials", "context-api", "context-group", "skills", "skill-handoff",
      "skill-fresh", "skill-compact", "skill-pin",
    ] {
      let key =
        sample == "renewal"
        ? "tasks"
        : sample == "context-group" || sample == "skill-handoff"
          ? "round"
          : sample == "materials" || sample == "context-api" || sample.hasPrefix("skill-")
            ? "context" : sample
      if ["quickPerson", "newGroup", "search", "topics", "section"].contains(key) {
        client.setState(SineItem(directorySample))
        client.contactSelection = "person:test-a"
        client.message = ""
        client.notice = ""
        if key == "quickPerson" { client.startPerson() }
      } else if key == "assistant" {
        client.personSeed = SineItem()
        client.setState(SineItem(state))
      }
      if key == "context" {
        client.setState(SineItem(progress))
        report["token"] = sample
        report["items"] = [
          item,
          [
            "id": "exit", "anchor": "b", "kind": "evidence", "label": "第 1 轮 · 小弦 · 回执摘录",
            "text": "检查 1 · 退出码 1 · 首错第 2 行\nFAIL expected one got two\n…\n9 passed, 1 failed",
            "time": checked,
          ] as DeskObject,
        ]
        client.context.anchor = sample == "materials" ? "b" : ""
        if sample.hasPrefix("skill-") {
          client.context = ContextSession()
          client.context.skill = BuiltInSkill(rawValue: String(sample.dropFirst(6)))
          report["items"] = [item.merging(["short": "输出中…无重复。"]) { _, value in value }]
          report["usage"] = usage
          report["service"] = "Codex"
        }
        if sample == "context-api" {
          report["usage"] =
            ["kind": "api", "included": 12, "omitted": 8, "last": checked] as DeskObject
          report["service"] = "第三方 API"
          window.appearance = NSAppearance(named: .darkAqua)
        }
        client.context.report = SineItem(report)
      }
      if sample == "context-group" {
        window.appearance = NSAppearance(named: .aqua)
        client.roundDraft = SineRoundDraft(
          room: client.state.id, mode: "split", goal: "验收并交接", template: "", chair: "",
          thinking: "",
          selected: ["codex", "antigravity"], tasks: ["codex": "核对记录", "antigravity": "仅做复审"],
          sources: [:], routes: [:], efforts: [:])
        client.context.choices["codex"] = SineItem(choice)
      }
      if sample == "skill-handoff" {
        client.roundSkill = .handoff
        client.roundDraft = SineRoundDraft(
          room: client.state.id, mode: "both", goal: "请根据选段复核，保持原文不变。", template: "", chair: "",
          thinking: "", selected: ["codex"], tasks: [:], sources: [:], routes: [:], efforts: [:])
      }
      if key == "goal" { client.chooseModel("codex:demo") }
      if key == "repair" || key == "tasks" {
        var preview = progress
        if sample == "renewal" {
          var goal = (progress["goals"] as! [DeskObject])[0]
          goal["verified"] = false
          goal["canControl"] = false
          goal["rebindToken"] = "mock-renewal"
          preview["goals"] = [goal]
        }
        client.setState(SineItem(preview))
        client.recoverySource = SineItem(missing)
      }
      client.panel = SinePanel(id: key)
      let end = Date().addingTimeInterval(0.12)
      while Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
      window.layoutIfNeeded()
      let area = panels.bounds
      guard let bitmap = panels.bitmapImageRepForCachingDisplay(in: area) else {
        throw DeskIssue.invalid
      }
      panels.cacheDisplay(in: area, to: bitmap)
      try bitmap.representation(using: .png, properties: [:])?.write(
        to: output.appendingPathComponent((sample == "skills" ? "skill-settings" : sample) + ".png")
      )
    }
    window.close()
  }
}

private struct EditorFixture: View {
  @ObservedObject var model: SineSession
  var body: some View {
    HStack(spacing:0) {
      SineSidebar(model:model).frame(width:245)
      VStack {
        ConversationStream(model:model).id(model.state.id)
          .overlay(alignment:.bottom) {
            if let menu = model.skillMenu, model.canBrowseSkills {
              SkillPalette(model:model,menu:menu,available:300)
            }
          }
        Composer(model:model,compact:false)
      }.padding().background(Ink.page)
    }
  }
}
