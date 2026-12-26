import AppKit
import SwiftUI

struct SinePanels: View {
  @ObservedObject var model: SineSession
  private let titles = [
    "botInbox": "Needs You", "botJobs": "In Progress", "bots": "Bot 设置", "sourceRecord": "原始对话",
    "context": "上下文", "skills": "内置技能",
    "settings": "设置", "connections": "模型连接", "api": "添加第三方 API", "people": "我的助手",
    "assistant": "助手设置", "tasks": "任务进度", "goal": "持续目标", "repair": "接着做",
    "teams": "团队与流程", "team": "编辑团队", "grants": "项目授权", "archive": "七天归档", "memory": "助手记忆",
    "round": "协作", "confirm": "核对本轮", "recent": "全部话题", "archived": "已归档", "running": "进行中",
    "primaryTopic": "为小弦选择模型", "quickPerson": "新助手", "newGroup": "新群聊", "topics": "切换话题",
    "search": "搜索", "section": "调整分区",
    "oldDrafts": "旧版未发送的草稿", "steps": "本轮流程", "rename": "重命名",
  ]
  var id: String { model.panel?.id ?? "" }
  var back: String? {
    [
      "connections": "settings", "api": "connections", "people": "settings", "assistant": "people",
      "teams": "settings", "skills": "settings",
      "oldDrafts": "settings", "team": "teams", "grants": "settings", "archive": "settings",
    ][id]
  }
  var body: some View {
    let usable = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1100, height: 800)
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 7) {
        if let back { SineGlyph("chevron.left", "返回") { model.show(back) } }
        Text(
          (id == "round"
            ? model.roundSkill?.title : id == "context" ? model.context.skill?.title : nil)
            ?? titles[id] ?? "Sine"
        ).font(.system(size: 21, weight: .semibold))
        Spacer()
        SineGlyph("xmark", "关闭") { model.closePanel() }.keyboardShortcut(.cancelAction)
      }.padding(.horizontal, 21).padding(.vertical, 15)
      Divider()
      if !model.message.isEmpty || !model.notice.isEmpty {
        NoticeBar(model: model).padding(.horizontal, 24).padding(.top, 12)
      }
      if id == "context" {
        ContextPanel(model: model)
      } else if ["topics", "search", "running", "recent", "archived"].contains(id) {
        content.id(id).padding(24)
      } else {
        ScrollView {
          content.id(id).padding(24).frame(maxWidth: .infinity, alignment: .leading)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }.font(.system(size: 16)).foregroundStyle(Ink.text).background(Ink.page).tint(Ink.green)
      .frame(
        width: min(
          ["quickPerson", "newGroup", "section", "primaryTopic"].contains(id) ? 510 : 670,
          usable.width - 100),
        height: min(
          ["section", "primaryTopic"].contains(id)
            ? 276 : id == "quickPerson" ? 422 : id == "newGroup" ? 570 : 650,
          usable.height - 120)
      )
      .interactiveDismissDisabled(
        id == "confirm" || id == "context" || !model.nonce.isEmpty
          || (id == "archive" && (model.archiveDirty || model.archivePreparing)))
  }
  @ViewBuilder var content: some View {
    switch id {
    case "botInbox", "botJobs", "bots": BotPanel(model: model, bots: model.botSlice, mode: id)
    case "tasks": TaskPanel(model: model)
    case "goal": GoalEditor(model: model)
    case "repair": RepairEditor(model: model)
    case "sourceRecord": ConversationStream(model: model).id(model.state.id).frame(height: 480)
    case "settings": settings
    case "skills": SkillSettings(model: model)
    case "connections": ConnectionList(model: model)
    case "api": ConnectionEditor(model: model)
    case "round": CollaborationPanel(model: model)
    case "confirm": RoundReview(model: model)
    case "people": PersonList(model: model)
    case "assistant": PersonEditor(model: model)
    case "primaryTopic": PrimaryTopicPanel(model: model)
    case "quickPerson": QuickPersonPanel(model: model)
    case "newGroup": NewGroupPanel(model: model)
    case "section": ContactSectionEditor(model: model)
    case "topics", "search": TopicBrowser(model: model, scoped: id == "topics")
    case "teams": TeamList(model: model)
    case "team": TeamEditor(model: model)
    case "grants": grants
    case "archive": ArchivePanel(model: model)
    case "oldDrafts": oldDrafts
    case "memory": MemoryEditor(model: model)
    case "steps": steps
    case "running", "recent", "archived": ConversationList(model: model, mode: id)
    case "rename": RenamePanel(model: model)
    default: EmptyView()
    }
  }
  private var oldDrafts: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text("原始记录仍留在本机。标记已处理后，对应对话才会参与七天归档。").foregroundStyle(Ink.sub)
      if model.state.items("oldDrafts").isEmpty { Text("草稿均已处理。") }
      ForEach(model.state.items("oldDrafts")) { draft in
        VStack(alignment: .leading, spacing: 8) {
          Text(draft.topicLabel.or("旧版草稿")).fontWeight(.medium)
          if draft.flag("attachment") { Text("附件引用保留在旧版记录里。").foregroundStyle(Ink.warning) }
          if model.oldDraft.id == draft.id {
            Text(verbatim: model.oldDraft["text"]).textSelection(.enabled).fixedSize(
              horizontal: false, vertical: true)
            Button("标记已处理") {
              model.send("oldDraft", ["id": draft.id, "reviewed": true])
              model.oldDraft = SineItem()
            }
          } else {
            Button("查看草稿") { model.send("oldDraft", ["id": draft.id]) }
          }
        }.card()
      }
    }
  }
  private var settings: some View {
    VStack(alignment: .leading, spacing: 11) {
      panelLink("folder.badge.gearshape", "Bot 目录、Gemini CLI 与远程审批", "bots")
      let drafts = model.state.items("oldDrafts")
      if !drafts.isEmpty {
        panelLink("square.and.pencil", "旧版未发送的草稿", "oldDrafts", String(drafts.count))
      }
      panelLink("person.crop.circle", "我的助手", "people")
      panelLink("point.3.connected.trianglepath.dotted", "模型连接", "connections")
      panelLink("person.2", "团队与流程", "teams")
      panelLink("square.grid.2x2", "内置技能", "skills", "输入 / 打开")
      panelLink("checkmark.shield", "项目授权", "grants", String(model.state.items("grants").count))
      panelLink(
        "archivebox", "七天归档", "archive",
        model.archiveConsent == nil
          ? "关闭"
          : (model.archiveIsPaused ? "已暂停" : "已开启"))
      Divider().padding(.vertical, 4)
      panelLink(
        "cursorarrow.motionlines", "电脑操作与权限", "computer",
        model.computer == "电脑" ? "逐次询问" : model.computer)
      panelLink("lock.rectangle", "安全表单", "form")
      panelLink("books.vertical", "本地知识库", "notes")
      panelLink("waveform.path.ecg", "应用体检与升级", "health")
      HStack {
        Text(
          "Sine "
            + (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
              ?? "")
        )
        .font(.system(size: 14)).foregroundStyle(Ink.sub)
        Spacer()
        Button("导入对话…") { model.importFile(team: false) }.buttonStyle(QuietButton(hot: true))
        Button("使用说明") { model.app.manual() }.buttonStyle(QuietButton(hot: true))
      }.padding(.top, 6)
    }
  }
  func panelLink(_ icon: String, _ name: String, _ id: String, _ detail: String = "") -> some View {
    Button {
      if ["notes", "computer", "form", "health"].contains(id) {
        model.jump(id)
      } else {
        model.show(id)
      }
    } label: {
      HStack(spacing: 12) {
        Image(systemName: icon).font(.system(size: 17)).foregroundStyle(Ink.green).frame(width: 23)
        Text(name)
        Spacer()
        if !detail.isEmpty { Text(detail).foregroundStyle(Ink.sub).font(.system(size: 14)) }
        Image(systemName: "chevron.right").font(.system(size: 12)).foregroundStyle(Ink.sub)
      }.padding(.vertical, 8).padding(.horizontal, 9).contentShape(Rectangle())
    }.buttonStyle(.plain)
  }
  private var grants: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text("长期授权仅用于 Sine 的内置安装检查。服务商和 macOS 的授权仍在原处管理。").foregroundStyle(Ink.sub)
      if model.state.items("grants").isEmpty { Text("还没有长期授权。").card() }
      ForEach(model.state.items("grants")) { g in
        HStack {
          VStack(alignment: .leading, spacing: 6) {
            Text((Ink.letters[g["target"]] ?? "") + " 安装检查").fontWeight(.semibold)
            Text(g["assistant"] + " · " + (Ink.letters[g["member"]] ?? "") + " · " + g["project"])
            Text(g["path"]).font(.system(size: 14)).foregroundStyle(Ink.sub).textSelection(.enabled)
          }
          Spacer()
          Button("撤销") { model.send("revoke", ["grant": g.id]) }.buttonStyle(QuietButton(hot: true))
        }.card()
      }
    }
  }
  private var steps: some View {
    let book = model.state.child("book")
    let snapshot = model.state
    let checked = Set(snapshot.raw["checked"] as? [Int] ?? [])
    let editable = model.canToggleSteps
    return VStack(alignment: .leading, spacing: 16) {
      Text(book["name"]).font(.system(size: 19, weight: .semibold))
      if model.isAwaitingReconnectState {
        Text("正在等待重连后的首个有效快照，暂不可勾选。")
          .font(.system(size: 14))
          .foregroundStyle(Ink.warning)
      }
      ForEach(Array(book.strings("steps").enumerated()), id: \.offset) { i, name in
        Toggle(
          name,
          isOn: Binding(
            get: { checked.contains(i) },
            set: { on in
              _ = model.toggleStep(
                roomID: snapshot.id, index: i, on: on, bookVersion: snapshot["bookVersion"])
            })).disabled(!editable)
      }
      Text("验收标准").fontWeight(.semibold)
      Text(book["acceptance"]).textSelection(.enabled)
    }
  }
}

final class ListFilterCache: ObservableObject {
  private var contentVersion: UInt64 = 0
  private var contentIdentity: DirectoryIdentity?
  private var mode = ""
  private var query = ""
  private var entries: [SineItem] = []

  @MainActor func resolve(directory: TopicDirectory, mode: String, query: String) -> [SineItem] {
    if query.isEmpty { return directory.rooms(forMode: mode) }
    if contentIdentity === directory.contentIdentity
      && contentVersion == directory.contentVersion && self.mode == mode && self.query == query
    {
      return entries
    }
    #if SINE_CHECKS
      ConversationList.filterCount += 1
    #endif
    let filtered = directory.rooms(forMode: mode).filter { directory.matches($0, query: query) }
    contentVersion = directory.contentVersion
    contentIdentity = directory.contentIdentity
    self.mode = mode
    self.query = query
    entries = filtered
    return filtered
  }
}

struct ConversationList: View {
  #if SINE_CHECKS
    @MainActor static var filterCount = 0
  #endif
  let model: SineSession
  @ObservedObject private var dir: DirectorySlice
  let mode: String
  @SineState private var text = ""
  @StateObject private var filterCache = ListFilterCache()
  init(model: SineSession, mode: String) {
    self.model = model
    self.mode = mode
    _dir = ObservedObject(wrappedValue: model.directorySlice)
  }
  var body: some View {
    let directory = dir.directory
    let entries = filterCache.resolve(directory: directory, mode: mode, query: text.trimmed)
    VStack(alignment: .leading, spacing: 10) {
      TextField("搜索标题", text: $text).sineField()
      TopicScroller { native in
        if entries.isEmpty { Text("没有匹配的对话").foregroundStyle(Ink.sub).padding(.top, 20) }
        if !entries.isEmpty {
          TopicRows(
            model: model, rooms: entries, current: dir.selectedID, scale: dir.scale, native: native,
            directory: directory)
        }
        if mode == "recent" {
          let hidden = directory.hidden
          if !hidden.isEmpty {
            Divider()
            Text("已隐藏").foregroundStyle(Ink.sub)
            ForEach(hidden) { contact in
              HStack {
                ContactFace(contact: contact, size: 30)
                Text(verbatim: contact.name)
                Spacer()
                Button("恢复显示") { model.hideContact(contact) }.buttonStyle(QuietButton(hot: true))
              }
            }
          }
        }
      }
    }
  }
}
struct RenamePanel: View {
  @ObservedObject var model: SineSession
  @SineState private var text = ""
  private static let maxTitleUTF16Length = 100
  static func validationError(_ text: String) -> String? {
    SineRules.validateLabel(text, maxUTF16: maxTitleUTF16Length, allowEmpty: false, name: "对话名称")
  }
  static func acceptsTitle(_ text: String) -> Bool {
    validationError(text) == nil
  }
  var body: some View {
    let targetID = model.selectedRoom.id
    let locked = model.isRoomLockedForRename(targetID)
    let error = locked ? "已归档或只读的对话不能重命名。" : Self.validationError(text)
    let busy = model.isCreating
    VStack(alignment: .leading, spacing: 16) {
      TextField("对话名称", text: $text)
        .sineField()
        .disabled(locked || busy)
        .onChange(of: text) { _, value in
          model.saveRenameDraft(value, for: targetID)
        }
      if let error {
        Text(verbatim: error)
          .font(.system(size: 13))
          .foregroundStyle(Ink.warning)
          .fixedSize(horizontal: false, vertical: true)
      }
      Button("保存") {
        guard !locked, error == nil, model.online, !busy else { return }
        model.message = ""
        model.saveRenameDraft(text, for: targetID)
        _ = model.send("rename", ["id": targetID, "title": text])
      }
      .buttonStyle(QuietButton(prominent: true))
      .disabled(locked || busy || !model.online || error != nil)
      .keyboardShortcut(.defaultAction)
    }
    .onAppear { text = model.initialRenameDraft(for: model.selectedRoom) }
    .onChange(of: model.selectedRoom.id) { _, _ in
      text = model.initialRenameDraft(for: model.selectedRoom)
    }
  }
}

struct ArchivePanel: View {
  @ObservedObject var model: SineSession
  private static let genericBlockReason = "可能含敏感信息或附件，保留在本机。"
  private static let genericError = ArchiveFailure.other.message
  private static let blockReasons: Set<String> = Set(SineRules.shared.archiveReasons.values)
  private static let currentErrorMessages: Set<String> = Set(ArchiveFailure.allCases.map(\.message))
  private static let legacyErrorMappings: [String: String] = [
    "归档文件或目录权限已变化，请恢复为仅本人可读写（0600 或 0400）后重试。原对话已保留。":
      ArchiveFailure.permissions.message,
    "归档文件内容已被修改或与记录不一致，已停止覆盖。原对话已保留。":
      ArchiveFailure.changed.message,
    "归档未完成，原对话已保留。可在设置中重试。":
      ArchiveFailure.other.message,
  ]
  private var isPaused: Bool { model.archiveIsPaused }
  private var statusLabel: (String, Color) {
    if model.archivePreparing { return ("保存中（已暂停）", Ink.warning) }
    if model.archiveConsent == nil { return ("未开启", Ink.sub) }
    if isPaused { return ("已暂停", Ink.warning) }
    return ("已开启", Ink.green)
  }
  private static func displayReason(_ value: String) -> String {
    blockReasons.contains(value) ? value : genericBlockReason
  }
  static func displayError(_ value: String) -> String {
    if let failure = ArchiveFailure(rawValue: value) { return failure.message }
    if currentErrorMessages.contains(value) { return value }
    return legacyErrorMappings[value] ?? genericError
  }
  private func exclusionRow(_ r: SineItem) -> some View {
    let alreadyExcluded = r.flag("excluded")
    return HStack {
      VStack(alignment: .leading, spacing: 6) {
        Text(r.topicLabel.or("原对话")).lineLimit(2)
        if r.flag("blocked") {
          Text(Self.displayReason(r["reason"])).foregroundStyle(Ink.warning).font(
            .system(size: 14))
        }
        if !r["error"].isEmpty {
          Text(Self.displayError(r["error"])).foregroundStyle(Ink.warning).font(
            .system(size: 14))
        }
      }
      Spacer()
      Toggle(
        alreadyExcluded ? "已排除" : "排除",
        isOn: Binding(
          get: { alreadyExcluded || model.archiveExcludedDraft.contains(r.id) },
          set: { v in
            guard !alreadyExcluded else { return }
            model.setArchiveExcludedDraft(r.id, excluded: v)
          })
      )
      .toggleStyle(.checkbox)
      .disabled(alreadyExcluded || model.archivePreparing || model.choosingArchive)
    }.card()
  }
  private var statusExplanation: String? {
    if model.archivePreparing { return "正在复查设置，自动归档已暂停。" }
    if model.archiveDirty {
      if model.archiveConsent == nil { return "设置尚未保存，确认后可开启归档。" }
      return model.archiveCanRestoreOnDiscard
        ? "已暂停归档。放弃更改后将复查并恢复原设置。"
        : "放弃更改后仍会暂停。点「保存设置并复查」恢复归档。"
    }
    if model.archiveConsent != nil && isPaused {
      return "自动归档已暂停。点「保存设置并复查」恢复归档。"
    }
    return nil
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 17) {
      let badge = statusLabel
      HStack {
        Text("超过 168 小时无新消息或结果").font(.system(size: 18, weight: .semibold))
        Spacer()
        Text(badge.0).foregroundStyle(badge.1)
      }
      Text("只在本机写入 Markdown，回读成功才移出最近列表。置顶、私密、草稿和未结束的对话会跳过。").fixedSize(
        horizontal: false, vertical: true)
      if let statusExplanation {
        Text(statusExplanation)
          .foregroundStyle(Ink.warning)
          .font(.system(size: 14))
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
          .card()
      }
      if model.choosingArchive && !model.archivePreparing {
        ProgressView("核对知识库…")
      } else if let folder = model.archiveRoot {
        VStack(alignment: .leading, spacing: 8) {
          Text("仅可新增到下面的月份目录").fontWeight(.medium)
          Text(verbatim: folder.root + "/raw/inbox/Sine/YYYY-MM/").textSelection(.enabled).font(
            .system(size: 14))
          Text("笔记不自动加入助手记忆。其他获准读取此库的工具可以看到笔记。").foregroundStyle(Ink.warning).font(
            .system(size: 14)
          )
          .fixedSize(horizontal: false, vertical: true)
        }.frame(maxWidth: .infinity, alignment: .leading).card()
        VStack(alignment: .leading, spacing: 6) {
          Picker(
            "保存内容",
            selection: Binding(
              get: { model.archiveSummaryDraft },
              set: { model.setArchiveSummaryDraft($0) })
          ) {
            Text("脱敏问答与摘要").tag(false)
            Text("仅摘要").tag(true)
          }
          .pickerStyle(.segmented)
          .disabled(model.archivePreparing || model.choosingArchive)
          Text(model.archiveSummaryDraft ? "「仅摘要」仍会包含结论摘录，不保存完整问答。" : "会保存脱敏问答与摘要。")
            .font(.system(size: 13))
            .foregroundStyle(Ink.sub)
            .fixedSize(horizontal: false, vertical: true)
        }
        let candidates = model.state.items("candidates")
        Text("本次预览 · \(candidates.count) 段").font(.system(size: 17, weight: .semibold))
        if candidates.isEmpty { Text("现在没有到期的对话。").foregroundStyle(Ink.sub) }
        ForEach(candidates) { exclusionRow($0) }
        let hiddenExcluded = model.archiveHiddenExcludedRooms
        if !hiddenExcluded.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            Text("已勾选但本次不归档 · \(hiddenExcluded.count) 段")
              .font(.system(size: 16, weight: .semibold))
            Text("保存后仍会排除以下对话，取消勾选即可移除。")
              .font(.system(size: 13))
              .foregroundStyle(Ink.sub)
              .fixedSize(horizontal: false, vertical: true)
          }
          ForEach(hiddenExcluded) { exclusionRow($0) }
        }
        HStack {
          Button(model.archiveConsent == nil ? "授权并开启归档" : "保存设置并复查") {
            model.beginArchiveSave()
          }
          .buttonStyle(QuietButton(prominent: true, pad: 13))
          .disabled(model.archivePreparing || model.choosingArchive)
          if model.archiveDirty && !model.archivePreparing {
            Button("放弃更改") { model.discardArchiveChanges() }.buttonStyle(QuietButton())
          }
          if model.archiveConsent != nil {
            Button("重试归档") { model.retryArchive() }
              .buttonStyle(QuietButton(hot: true))
              .disabled(isPaused || model.choosingArchive)
          }
        }
      } else {
        Text("请先选择本地知识库文件夹，再核对归档权限。").foregroundStyle(Ink.sub)
        Button("打开本地知识库") { model.jump("notes") }.buttonStyle(QuietButton(hot: true))
      }
      if model.archiveConsent != nil {
        Button("关闭自动归档") { model.disableArchive() }.buttonStyle(QuietButton())
      }
    }
    .onAppear {
      if !model.archivePanelOpen { model.openArchivePanel() }
    }
    .onDisappear {
      if model.panel?.id != "archive" && model.archivePanelOpen {
        model.exitArchivePanel()
      }
    }
    .alert("归档设置尚未保存", isPresented: $model.archiveClosePrompt) {
      Button("继续编辑", role: .cancel) { model.cancelArchiveLeave() }
      Button("保持暂停并离开", role: .destructive) { model.confirmArchiveLeavePaused() }
    } message: {
      Text(
        model.archivePreparing
          ? "正在等待服务确认归档设置。离开会取消本次确认，自动归档保持暂停，不会按旧设置继续。"
          : "你修改了归档设置，自动归档已暂停。离开后不会按旧设置继续写入。")
    }
  }
}
