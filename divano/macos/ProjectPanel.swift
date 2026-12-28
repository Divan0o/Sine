import AppKit
import SwiftUI

/// The rack and Needs You share the same cursor. Only the visible project loads its detail.
struct ProjectPanel: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice

  var body: some View {
    VStack(spacing: 12) {
      HStack {
        Label("项目协作", systemImage: "square.stack.3d.up").font(.headline)
        Spacer()
        if bots.busy { ProgressView().controlSize(.small) }
        Button("返回") { bots.projectsOpen = false }
          .keyboardShortcut(.cancelAction).accessibilityIdentifier("closeProjectPanel")
      }
      if !bots.issue.isEmpty { Text(verbatim: bots.issue).foregroundStyle(Ink.warning) }
      Divider()
      HStack(alignment: .top, spacing: 14) {
        ScrollView {
          VStack(alignment: .leading, spacing: 10) {
            Button { bots.showProject(model, root: "") } label: {
              Label("新项目", systemImage: "plus")
            }.buttonStyle(QuietButton())
            ForEach(bots.projects) { p in
              Button { bots.showProject(model, root: p.id) } label: {
                VStack(alignment: .leading, spacing: 4) {
                  Text(verbatim: p["goal"]).lineLimit(2)
                  Text(p.flag("paused") ? "已暂停" : p["stage"]).font(.caption).foregroundStyle(Ink.sub)
                }.frame(maxWidth: .infinity, alignment: .leading).padding(8)
                  .background(p.id == bots.projectRoot ? Ink.chip : .clear, in: RoundedRectangle(cornerRadius: 7))
              }.buttonStyle(.plain)
            }
          }
        }.frame(width: 162)
        Divider()
        if bots.projectRoot.isEmpty {
          NewProject(model: model, bots: bots)
        } else {
          ProjectReader(model: model, bots: bots, root: bots.projectRoot, panel: true).id(bots.projectRoot)
        }
      }
    }.padding(18).frame(maxWidth: 780, minHeight: 420, maxHeight: 600)
      .onDisappear { bots.clearProject(bots.projectRoot) }
  }
}

func validProjectGoal(_ goal: String) -> Bool {
  let value = goal.trimmed
  return !value.isEmpty && value.utf16.count <= 480
}

private struct NewProject: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  @SineState private var owner = ""
  @SineState private var reviewer = ""
  @SineState private var goal = ""
  @SineState private var repo = ""
  @SineState private var check = "test"
  @SineState private var auto = false
  @SineState private var selected = [String: String]()

  private var active: [SineItem] {
    bots.bots.filter { $0["status"] == "active" && (repo.isEmpty || $0.trackGate != .read) }
  }
  private var authors: [SineItem] { active.filter { $0["role"] == "worker" && selected[$0.id] != nil } }
  private func files(_ id: String) -> [String] {
    repo.isEmpty ? [] : (selected[id] ?? "").components(separatedBy: .newlines).map(\.trimmed).filter { !$0.isEmpty }
  }
  private func pickFolder() {
    let dialog = NSOpenPanel()
    dialog.canChooseDirectories = true
    dialog.canChooseFiles = false
    dialog.allowsMultipleSelection = false
    dialog.prompt = "选定仓库"
    if dialog.runModal() == .OK, let url = dialog.url {
      repo = url.path
      selected.removeAll()
    }
  }
  private var draft: DeskObject {
    let team: [DeskObject] = authors.map { ["botId": $0.id, "files": files($0.id)] }
    return ["botId": owner, "goal": goal.trimmed,
      "repo": repo, "check": check, "reviewerId": reviewer, "auto": auto, "workers": team]
  }

  var body: some View {
    let leads = active.filter { $0["role"] == "standard" }
    let workers = active.filter { $0["role"] == "worker" }
    let reviewers = workers.filter { selected[$0.id] == nil }
    ScrollView {
      VStack(alignment: .leading, spacing: 13) {
        Picker("总控", selection: $owner) {
          Text("选择普通 Bot").tag("")
          ForEach(leads) { b in Text(verbatim: b["name"]).tag(b.id) }
        }
        TextField("项目目标与验收条件", text: $goal, axis: .vertical).lineLimit(2...5)
        HStack {
          Button(repo.isEmpty ? "选择 Git 仓库…" : URL(fileURLWithPath: repo).lastPathComponent) { pickFolder() }
          if !repo.isEmpty {
            Picker("隔离检查", selection: $check) {
              Text("测试").tag("test")
              Text("静态检查").tag("lint")
              Text("构建").tag("build")
            }
            Button("改为文本") { repo = ""; selected.removeAll() }
          } else { Text("文本协作").foregroundStyle(Ink.sub) }
        }
        Divider()
        Text("执行 Worker · 选 1–3 名，另留一名独立评审").fontWeight(.medium)
        if !repo.isEmpty {
          Text("仅限已有文本文件，每行一个仓库相对路径。各人分工不得重叠，合计最多 8 个文件。")
            .font(.caption).foregroundStyle(Ink.sub)
        }
        ForEach(selected.keys.filter { id in !workers.contains { $0.id == id } }.sorted(), id: \.self) { id in
          HStack {
            Text("已选 Worker 暂不可用，请重新选择。")
            Button("移除失效成员") {
              selected[id] = nil
              bots.invalidateProjectPreview()
            }
          }
        }
        ForEach(workers) { b in
          Toggle(b["name"] + (b.count("armed") == 1 ? " · ARM" : " · 手动接收"),
            isOn: Binding(get: { selected[b.id] != nil }, set: { selected[b.id] = $0 ? "" : nil }))
            .disabled(b.id == reviewer || (selected.count >= 3 && selected[b.id] == nil))
          if selected[b.id] != nil && !repo.isEmpty {
            TextField("相对路径", text: Binding(get: { selected[b.id] ?? "" }, set: { selected[b.id] = $0 }),
              axis: .vertical).lineLimit(1...8)
          }
        }
        Picker("独立评审", selection: $reviewer) {
          Text("选择其他 Worker").tag("")
          ForEach(reviewers) { b in Text(verbatim: b["name"]).tag(b.id) }
        }
        Toggle("确认计划后允许自动接收与一次 P1 定向整改", isOn: $auto)
        Text("自动接收还需开启对应 ARM。规划、执行和评审每次外发仍需批准。应用补丁、检查与合并分别审批。")
          .font(.caption).foregroundStyle(Ink.sub)
        terms(leads, reviewers)
      }.frame(maxWidth: .infinity, alignment: .leading).padding(5)
    }.onAppear { if leads.contains(where: { $0.id == bots.selectedBot }) { owner = bots.selectedBot } }
  }

  @ViewBuilder private func terms(_ leads: [SineItem], _ reviewers: [SineItem]) -> some View {
    let n = authors.count
    let fixed = repo.isEmpty ? 1 : 2
    let budget = leads.first(where: { $0.id == owner })?.count("fanout") ?? 0
    let valid = leads.contains(where: { $0.id == owner }) && n > 0 && selected.count == n && reviewers.contains(where: { $0.id == reviewer })
    if valid {
      Text("首轮外发 \(n + 2) 次 · 子任务预算 \(budget) · 首轮 \(n + fixed) · 单人整改累计 \(n + 2 * fixed + 1) · 全员整改累计 \(2 * (n + fixed))")
        .font(.callout).fontWeight(.medium)
      if budget < n + fixed { Text("总控预算不足，无法开始。").foregroundStyle(Ink.warning) }
    }
    let ready = bots.preflight(for: draft)
    if let ready {
      if !repo.isEmpty {
        Text(verbatim: "目标分支 " + ready["branch"] + " · 基线 " + ready["baseLabel"] + " · 材料 \(ready.count("bytes")) 字节")
          .fontWeight(.medium).textSelection(.enabled)
      }
      Text("评审共 3,500 个 UTF-16 单位，固定预留 \(ready.count("reviewFixed"))。首轮每人建议最多 \(ready.count("reviewChars"))，含证据标记。")
        .font(.callout)
      Text("整改历史最多预留 \(ready.count("reviewReserve"))，按上限每人余 \(ready.count("reviewAfterRepair"))。确认分工和整改时按实际长度重算。")
        .font(.callout)
      Text("预检完成 · 首轮外发 \(ready.count("sends")) 次，需 \(ready.count("first")) 个子任务。创建后仍须逐次审批。")
        .font(.callout)
    }
    Button(ready == nil ? "本机预检 · 不外发" : "申请规划 · Needs You") {
      bots.send(model, "workbench.startProject", draft)
    }
      .buttonStyle(QuietButton(prominent: true))
      .disabled(!valid || budget < n + fixed || (ready.map { $0.count("first") > $0.count("limit") } ?? false) || !validProjectGoal(goal) ||
        (!repo.isEmpty && authors.contains(where: { files($0.id).isEmpty })) || bots.busy)
  }
}

struct ProjectReader: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let root: String
  var panel = false
  @SineState private var cancel = false
  private var summary: SineItem? { bots.projects.first { $0.id == root } }
  private var visible: Bool { panel == bots.projectsOpen }
  private func decide(_ p: SineItem, _ choice: String) {
    let op = choice == "confirm" ? "confirmPlan" : ["pause","resume","cancel"].contains(choice) ? "setProjectState" : "resolveProject"
    bots.send(model, "workbench." + op, ["root": root, "key": UUID().uuidString.lowercased(),
      "revision": p.count("revision"), "choice": choice])
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        let p = bots.projectDetail
        if visible && p.id == root && p.count("revision") >= (summary?.count("revision") ?? 0) {
          detail(p)
        } else if visible {
          Button("重新读取项目") { bots.showProject(model, root: root) }
        }
      }.frame(maxWidth: .infinity, alignment: .leading).padding(10)
    }
    .onAppear { if visible && bots.projectDetail.id != root { bots.showProject(model, root: root) } }
    .onChange(of: bots.projectsOpen) { _, open in
      if !panel && !open { bots.showProject(model, root: root) }
    }
    .onDisappear { if !panel { bots.clearProject(root) } }
  }

  @ViewBuilder private func detail(_ p: SineItem) -> some View {
    let rows = p.items("rows")
    let ids = Set(rows.map { $0["job"] })
    Text(p.flag("paused") ? "项目已暂停" : p["stage"]).font(.headline)
    Text("第 \(p.count("round")) 轮 · 已收 \(p.count("received"))/\(p.count("total")) · 子任务 \(p.count("used"))/\(p.count("budget")) · 执行中 \(rows.filter { $0["status"] == "running" }.count)")
      .font(.callout).foregroundStyle(Ink.sub)
    if !p["issue"].isEmpty { Text(verbatim: p["issue"]).foregroundStyle(Ink.warning) }
    if panel && p["state"] == "attention" && p["action"].isEmpty && !p["issue"].isEmpty {
      Button("调整范围并新建项目…") { bots.showProject(model, root: "") }
      Text("原项目与证据保留。新项目需要重新预检和审批。").font(.caption).foregroundStyle(Ink.sub)
    }
    controls(p)
    Divider()
    Text("计划").fontWeight(.semibold)
    Text(verbatim: p["plan"]).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
    Divider()
    Text("结果与轮次").fontWeight(.semibold)
    ForEach(Array(rows.enumerated()), id: \.offset) { _, step in
      row(step, paused: p.flag("paused"))
    }
    if !p.items("notes").isEmpty {
      Text("评审与问题").fontWeight(.semibold)
      ForEach(Array(p.items("notes").enumerated()), id: \.offset) { _, note in
        Text(verbatim: "第 \(note.count("round")) 轮 · " + note["issue"] + " · " + note["severity"] + "\n" + note["finding"])
          .textSelection(.enabled)
      }
    }
    ForEach(bots.tickets.filter { ids.contains($0["jobId"]) }) { ticket in
      BotApprovalCard(model: model, bots: bots, ticket: ticket)
    }
  }
  @ViewBuilder private func controls(_ p: SineItem) -> some View {
    let labels = ["confirm":"确认计划与分工","repair":"申请整改","reissue":"重开合并票","retry":"重新申请外发","release":"回收已核验工作区"]
    HStack {
      if let title = labels[p["action"]] {
        Button(title) { decide(p, p["action"]) }.buttonStyle(QuietButton(prominent: true))
      }
      if !["completed","failed","cancelled"].contains(p["state"]) {
        Button(p.flag("paused") ? "恢复" : "暂停") { decide(p, p.flag("paused") ? "resume" : "pause") }
        Button("取消项目", role: .destructive) { cancel = true }
          .confirmationDialog("取消项目并停止全部关联连线？未执行的许可将撤销，已执行的动作仍需核对。", isPresented: $cancel) {
            Button("取消项目", role: .destructive) { decide(p, "cancel") }
          }
      }
    }.disabled(bots.busy)
  }
  @ViewBuilder private func row(_ s: SineItem, paused: Bool) -> some View {
    let role = ["R":"规划","V":"评审","I":"集成交付"][s["role"]] ?? s["role"]
    let status = ["waiting_review":"候选停驻","reused":"复用原结果","pending":"待接收","rejected":"已拒绝","revoked":"已撤销"][s["status"]] ?? BotPanel.statusLabel(s)
    VStack(alignment: .leading, spacing: 5) {
      Text(verbatim: "第 \(s.count("round")) 轮 · " + role + " · " + status)
      if s.count("retained") > 0 { Text("工作区已保留").font(.caption) }
      if !s["delivery"].isEmpty && !paused {
        HStack {
          Button("接收") { bots.send(model, "workbench.resolveForm", ["id":s["delivery"],"accept":true]) }
          Button("拒绝") { bots.send(model, "workbench.resolveForm", ["id":s["delivery"],"accept":false]) }
        }.disabled(bots.busy)
      }
      if !s["job"].isEmpty {
        Button("查看原始回执与产物") {
          bots.projectsOpen = false
          DispatchQueue.main.async { bots.openFormJob(model, jobId: s["job"]) }
        }.buttonStyle(.link)
      }
    }.frame(maxWidth: .infinity, alignment: .leading).card(Ink.chip)
  }
}
