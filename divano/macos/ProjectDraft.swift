import AppKit
import SwiftUI

/// Only the current session retains the form. Assignment order defines A / B / C.
@MainActor final class ProjectDraft: ObservableObject {
  enum Field: Hashable {
    case goal, owner, members, reviewer, files(String)
  }
  struct Problem: Identifiable {
    let id: Field
    let message: String
  }
  struct Fields: Equatable {
    var goal = "", owner = "", reviewer = "", repo = "", check = "test"
    var auto = false
    var members: [String] = []
    var paths: [String: String] = [:]

    func files(_ id: String) -> [String] {
      repo.isEmpty
        ? []
        : (paths[id] ?? "").components(separatedBy: .newlines).map(\.trimmed).filter { !$0.isEmpty }
    }
    var payload: DeskObject {
      let workers: [DeskObject] = members.map { ["botId": $0, "files": files($0)] }
      return [
        "goal": goal.trimmed, "botId": owner, "reviewerId": reviewer, "auto": auto,
        "repo": repo, "check": repo.isEmpty ? "test" : check, "workers": workers,
      ]
    }
    func eligible(_ bot: SineItem) -> Bool {
      bot["status"] == "active" && (repo.isEmpty || bot.trackGate != .read)
    }
    func errors(_ bots: [SineItem]) -> [Problem] {
      var errors = [Problem]()
      func add(_ field: Field, _ message: String) {
        errors.append(Problem(id: field, message: message))
      }
      if !validProjectGoal(goal) { add(.goal, "填写目标与验收条件，最多 480 个 UTF-16 单位。") }
      if !bots.contains(where: { $0.id == owner && $0["role"] == "standard" && eligible($0) }) {
        add(.owner, owner.isEmpty ? "请选择总控。" : "总控已不可用，请重新选择。")
      }
      let ids = Set(bots.lazy.filter { $0["role"] == "worker" && eligible($0) }.map(\.id))
      if !(1...3).contains(members.count) || Set(members).count != members.count
        || !ids.isSuperset(of: members)
      {
        add(.members, "需选择 1–3 名可用的执行 Worker。")
      }
      if !ids.contains(reviewer) || members.contains(reviewer) {
        add(.reviewer, reviewer.isEmpty ? "请另选一名独立评审。" : "独立评审已不可用，请重新选择。")
      }
      if !repo.isEmpty, let first = members.first {
        if let missing = members.first(where: { files($0).isEmpty }) {
          add(.files(missing), "为每名执行者分配文件。")
          return errors
        }
        let all = members.flatMap(files).map {
          $0.precomposedStringWithCompatibilityMapping.lowercased()
        }
        if all.count > 8 {
          add(.files(first), "最多分配 8 个文件。")
        } else if all.contains(where: {
          $0.hasPrefix("/") || $0.split(separator: "/").contains("..")
        }) {
          add(.files(first), "请使用仓库内相对路径。")
        } else if Set(all).count != all.count
          || all.contains(where: { x in all.contains { $0.hasPrefix(x + "/") } })
        {
          add(.files(first), "文件范围重叠，请重新分配。")
        }
      }
      return errors
    }
  }

  private weak var bots: BotSlice?
  init(_ bots: BotSlice) { self.bots = bots }
  @Published var fields = Fields() {
    didSet {
      if oldValue != fields {
        sequence &+= 1
        bots?.invalidateProjectPreview()
      }
    }
  }
  private(set) var sequence: UInt64 = 0
  var hasUnsavedWork: Bool {
    !fields.goal.trimmed.isEmpty || !fields.members.isEmpty || !fields.reviewer.isEmpty ||
      !fields.repo.isEmpty || fields.auto
  }
  private var started = false
  func begin(_ selected: String) {
    guard !started, let bots else { return }
    started = true
    if bots.bots.contains(where: {
      $0.id == selected && $0["role"] == "standard" && fields.eligible($0)
    }) {
      fields.owner = selected
    }
  }
  func reset() {
    fields = Fields()
    started = false
    sequence &+= 1
    bots?.invalidateProjectPreview()
  }
  func changeRepo(_ next: String) {
    guard next != fields.repo else { return }
    var new = fields
    new.repo = next
    new.paths = [:]
    if next.isEmpty { new.check = "test" }
    fields = new
  }
  func select(_ id: String, _ on: Bool) {
    var f = fields
    if on {
      guard f.members.count < 3, id != f.reviewer, !f.members.contains(id) else { return }
      f.members.append(id)
    } else {
      f.members.removeAll { $0 == id }
      f.paths[id] = nil
    }
    fields = f
  }
  func authorization(_ rows: [SineItem]) -> [[String]] {
    let ids = Set(fields.members + [fields.owner, fields.reviewer])
    return rows.filter { ids.contains($0.id) }.map {
      [
        $0.id, $0["status"], $0["role"], $0["tier"], String($0.count("generation")),
        String($0.count("armed")), String($0.count("fanout")),
      ]
    }.sorted { $0[0] < $1[0] }
  }
}

struct ProjectEditor: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  struct Layout: Equatable {
    let wide: Bool
    let scale: CGFloat
    let online: Bool
  }
  let layout: Layout
  private var wide: Bool { layout.wide }
  @SineState var change: String?
  @SineState var discard = false
  @FocusState private var focus: ProjectDraft.Field?
  @SineState var showErrors = false
  @SineState var chooser: UUID?

  var body: some View {
    let errors = fields.errors(bots.bots)
    VStack(spacing: 0) {
      HStack(alignment: .top, spacing: 12) {
        ScrollViewReader { proxy in
          ScrollView { draftEditor(errors) }
            .onChange(of: showErrors) { _, opened in
              if opened, let first = errors.first {
                proxy.scrollTo(first.id, anchor: .center)
                focus = first.id
              }
            }
        }
        if wide {
          Divider()
          ScrollView { draftSummary }.frame(width: 298)
        }
      }
      Divider()
      draftFooter(errors)
    }
    .font(.system(size: 13 * layout.scale))
    .tint(Ink.green)
    .foregroundStyle(Ink.text)
    .background(Ink.page)
    .onChange(of: bots.projectsOpen && bots.projectRoot.isEmpty) { _, editing in
      if !editing {
        change = nil
        discard = false
        chooser = nil
      }
    }
  }
  @ObservedObject var draft: ProjectDraft
  private var fields: ProjectDraft.Fields { draft.fields }
  private func requestScope(_ next: String) {
    guard next != fields.repo else { return }
    if fields.paths.values.contains(where: { !$0.trimmed.isEmpty }) || !fields.members.isEmpty {
      change = next
    } else {
      draft.changeRepo(next)
    }
  }
  private func pick() {
    guard let window = model.app.window, window.attachedSheet == nil else { return }
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = "选定仓库"
    let id = UUID()
    let epoch = draft.sequence
    chooser = id
    panel.beginSheetModal(for: window) { response in
      guard chooser == id, draft.sequence == epoch, bots.projectsOpen, bots.projectRoot.isEmpty,
        response == .OK, let url = panel.url
      else { return }
      requestScope(url.path)
    }
  }

  @ViewBuilder private func draftEditor(_ errors: [ProjectDraft.Problem]) -> some View {
    VStack(alignment: .leading, spacing: 16) {
      if showErrors && !errors.isEmpty {
        VStack(alignment: .leading) {
          ForEach(errors) { error in
            Label(error.message, systemImage: "exclamationmark.circle")
          }
        }.font(.callout).foregroundStyle(Ink.warning).id("errors")
      }
      editor
      if !wide { terms(bots.projectPreview) }
    }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
      .disabled(bots.creatingProject)
      .onDisappear { chooser = nil }
      .confirmationDialog(
        "更改协作范围？", isPresented: Binding(get: { change != nil }, set: { if !$0 { change = nil } }),
        titleVisibility: .visible, presenting: change
      ) { next in
        Button("保留成员并更改范围") { draft.changeRepo(next) }
        Button("取消", role: .cancel) {}
      } message: { _ in
        Text(
          verbatim:
            "保留 \(fields.members.count) 名执行者，清空 \(fields.members.flatMap(fields.files).count) 个旧文件分配。成员权限将重新校验，旧预检失效。\n"
            + fields.members.flatMap(fields.files).prefix(8).map { String($0.prefix(80)) }.joined(
              separator: "\n"))
      }
      .confirmationDialog("放弃这份项目草稿？", isPresented: $discard, titleVisibility: .visible) {
        Button("放弃草稿", role: .destructive) { draft.reset() }
        Button("继续编辑", role: .cancel) {}
      } message: {
        Text("已发出的申请不会撤回，待核对记录继续保留。")
      }
  }

  var draftSummary: some View { terms(bots.projectPreview).padding(12) }

  private func draftFooter(_ errors: [ProjectDraft.Problem]) -> some View {
    let ready = bots.projectPreview
    return ViewThatFits(in: .horizontal) {
      HStack { actions(errors, ready) }
      VStack(alignment: .leading) { actions(errors, ready) }
    }.padding(10)
  }

  @ViewBuilder private func actions(_ errors: [ProjectDraft.Problem], _ ready: SineItem) -> some View {
    Button("放弃草稿…") { discard = true }.disabled(bots.creatingProject)
    Spacer(minLength: 4)
    if !errors.isEmpty {
      Button(showErrors ? "收起原因" : "\(errors.count) 项待补充") { showErrors.toggle() }
    }
    Button(ready["pin"].isEmpty ? "本机预检 · 不外发" : "申请规划 · Needs You") {
      guard fields.errors(bots.bots).isEmpty, ready["pin"] == bots.projectPreview["pin"],
        ready["pin"].isEmpty || bots.preflight(for: fields.payload) != nil
      else { return }
      bots.send(model, "workbench.startProject", fields.payload)
    }
    .accessibilityIdentifier("project.submit")
    .buttonStyle(QuietButton(prominent: true))
    .disabled(
      !layout.online || !errors.isEmpty || bots.creatingProject
        || (!ready["pin"].isEmpty && ready.count("first") > ready.count("limit")))
  }

  @ViewBuilder private var editor: some View {
    let form = $draft
    let active = bots.bots.filter(fields.eligible)
    let workers = active.filter { $0["role"] == "worker" }
    Text("目标与总控").font(.headline)
    TextField("项目目标与验收条件", text: form.fields.goal, axis: .vertical).lineLimit(2...5)
      .accessibilityIdentifier("project.goal")
      .focused($focus, equals: .goal).id(ProjectDraft.Field.goal)
    Text("\(fields.goal.trimmed.utf16.count) / 480 · 草稿仅本次会话保留").font(.caption).foregroundStyle(
      Ink.sub)
    Picker("总控", selection: form.fields.owner) {
      Text("选择普通 Bot").tag("")
      ForEach(active.filter { $0["role"] == "standard" }) { b in Text(verbatim: b["name"]).tag(b.id)
      }
      if !fields.owner.isEmpty
        && !active.contains(where: { $0.id == fields.owner && $0["role"] == "standard" })
      {
        Text("原总控不可用，请重选").tag(fields.owner)
      }
    }.focused($focus, equals: .owner).id(ProjectDraft.Field.owner)
    Divider()
    Text("协作范围").font(.headline)
    HStack {
      Button(
        fields.repo.isEmpty ? "选择 Git 仓库…" : URL(fileURLWithPath: fields.repo).lastPathComponent,
        action: pick)
      if fields.repo.isEmpty {
        Text("文本协作").foregroundStyle(Ink.sub)
      } else {
        Button("改为文本…") { requestScope("") }
      }
    }
    if !fields.repo.isEmpty {
      Picker("隔离检查", selection: form.fields.check) {
        Text("测试").tag("test")
        Text("静态检查").tag("lint")
        Text("构建").tag("build")
      }
      Text("每行一个仓库内已有文本文件的相对路径。分工不可重叠，最多 8 个文件。").font(.callout)
    }
    Divider()
    Text("执行 Worker · 1–3 名").font(.headline)
      .focusable().focused($focus, equals: .members).id(ProjectDraft.Field.members)
    ForEach(fields.members.filter { id in !workers.contains { $0.id == id } }, id: \.self) { id in
      Button("移除失效成员") { draft.select(id, false) }
    }
    ForEach(workers) { b in
      let position = fields.members.firstIndex(of: b.id)
      let selected = position != nil
      let assignment = position.flatMap { ["A · ", "B · ", "C · "].dropFirst($0).first } ?? ""
      Toggle(
        assignment + b["name"] + (b.count("armed") == 1 ? " · ARM" : " · 手动接收"),
        isOn: Binding(
          get: { fields.members.contains(b.id) }, set: { draft.select(b.id, $0) })
      )
      .disabled(b.id == fields.reviewer || (!selected && fields.members.count >= 3))
      if selected && !fields.repo.isEmpty {
        TextField(
          "文件相对路径",
          text: Binding(get: { fields.paths[b.id] ?? "" }, set: { draft.fields.paths[b.id] = $0 }),
          axis: .vertical
        ).lineLimit(1...8)
          .focused($focus, equals: .files(b.id)).id(ProjectDraft.Field.files(b.id))
      }
    }
    Picker("独立评审", selection: form.fields.reviewer) {
      Text("选择未参与执行的 Worker").tag("")
      ForEach(workers.filter { !fields.members.contains($0.id) }) { b in
        Text(verbatim: b["name"]).tag(b.id)
      }
      if !fields.reviewer.isEmpty && !workers.contains(where: { $0.id == fields.reviewer }) {
        Text("原评审不可用，请重选").tag(fields.reviewer)
      }
    }.focused($focus, equals: .reviewer).id(ProjectDraft.Field.reviewer)
    if !active.contains(where: { $0["role"] == "standard" }) { Text("缺少可用的普通 Bot 担任总控。") }
    if workers.count < 2 {
      Text("至少需要两名可用 Worker，分别负责执行和评审。")
    }
    if workers.count < 2 || !active.contains(where: { $0["role"] == "standard" }) {
      Button("新建 Bot…") { bots.creating = true }
    }
    Toggle("确认计划后允许自动接收与一次定向整改", isOn: form.fields.auto)
    Text("自动接收还需对应 ARM。每次模型外发、应用补丁、检查与合并仍须分别批准。")
      .font(.callout).foregroundStyle(Ink.sub)
  }

  private func terms(_ p: SineItem) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Label("预检与预算", systemImage: "checklist").font(.headline)
      if p["pin"].isEmpty {
        Text("先在本机核对分工、权限与预算。预检不调用模型。")
      } else {
        Text("本机预检已完成").font(.headline)
        Text("首轮外发 \(p.count("sends")) 次").fontWeight(.semibold)
        Text("子任务预算 \(p.count("limit")) · 首轮 \(p.count("first"))")
        Text("整改累计 · 单人 \(p.count("oneFix")) / 全员 \(p.count("allFix"))")
        if p.count("first") > p.count("limit") {
          Text("总控预算不足，无法申请规划。").foregroundStyle(Ink.warning)
        }
        if !fields.repo.isEmpty {
          Text(verbatim: "目标分支 " + p["branch"] + " · 基线 " + p["baseLabel"])
          Text("材料 \(p.count("bytes")) 字节")
        }
        DisclosureGroup("评审容量") {
          Text(
            "共 3,500 个 UTF-16 单位，固定预留 \(p.count("reviewFixed"))，整改历史最多预留 \(p.count("reviewReserve"))。首轮每人建议最多 \(p.count("reviewChars"))，整改时每人余 \(p.count("reviewAfterRepair"))。按实际长度重算。"
          )
        }
      }
    }.frame(maxWidth: .infinity, alignment: .leading).card()
  }
}
