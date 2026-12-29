import AppKit
import SwiftUI

func validProjectGoal(_ goal: String) -> Bool {
  let value = goal.trimmed
  return !value.isEmpty && value.utf16.count <= 480
}

enum ProjectColumns: Int {
  case compact = 1
  case split, full
  static func fit(_ width: CGFloat, scale: CGFloat, previous: Self? = nil) -> Self {
    let minimum = 460 * scale
    let wide = max(1100, minimum + 246 + 298 + 84)
    let split = max(980, minimum + 246 + 62)
    if width >= wide - (previous == .full ? 6 : 0) { return .full }
    if width >= split - (previous == .compact || previous == nil ? 0 : 6) { return .split }
    return .compact
  }
}

/// One host for the entire window. Resizing changes column visibility, not the current request.
struct ProjectPanel: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @SineState private var previous: ProjectColumns?
  @SineState private var browse = false
  @SineState private var reviewing = false
  @SineState private var section = ProjectSection.progress
  @SineState private var older = false
  @SineState private var expanded = Set<String>()

  var body: some View {
    GeometryReader { box in
      let mode = ProjectColumns.fit(box.size.width, scale: model.scale, previous: previous)
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          if mode == .compact {
            Button(browse ? "返回项目" : "项目列表") { browse.toggle() }
              .accessibilityIdentifier("project.browse")
          } else {
            Label("项目协作", systemImage: "square.stack.3d.up").font(.headline)
          }
          Spacer()
          if bots.creatingProject || bots.projectIsReading { ProgressView().controlSize(.small) }
          Button {
            select("")
          } label: {
            Label("新建项目", systemImage: "plus")
          }
          .buttonStyle(QuietButton()).accessibilityIdentifier("newProject")
          Button("返回") {
            if browse { browse = false } else { bots.closeProject(model) }
          }.keyboardShortcut(bots.projectsOpen ? .cancelAction : nil).accessibilityIdentifier(
            "closeProjectPanel")
        }
        if !bots.submittedProject.isEmpty {
          Button("查看已提交项目 · " + bots.submittedProject.prefix(8)) {
            select(bots.submittedProject)
          }.disabled(!model.online)
        }
        let syncing = bots.projectSync[bots.projectRoot] != nil
        if syncing || (!bots.issue.isEmpty && bots.issue != "已提交，页面同步中。") {
          HStack {
            Text(verbatim: syncing ? "已提交，页面同步中。" : bots.issue).foregroundStyle(
              Ink.warning
            ).lineLimit(2)
            Button("重新同步") { bots.send(model, "refresh") }.disabled(!model.online)
          }
        }
        PendingCollabRequests(
          bots: bots, entries: bots.pendingProjectEntries,
          canWrite: model.online && !model.isAwaitingReconnectState
            && !model.isAuthorizingOrConfirming && !bots.busy && !bots.formsWaiting
            && bots.projectSync.isEmpty, reviewKeys: $reviewing)
        Divider()
        HStack(alignment: .top, spacing: 12) {
          if mode != .compact || browse {
            projectList.frame(
              width: mode == .compact ? nil : min(246, max(204, box.size.width * 0.2)))
          }
          if mode != .compact { Divider() }
          let obscured = mode == .compact && browse
          ProjectWorkspace(
            model: model, bots: bots,
            layout: .init(wide: mode == .full, scale: model.scale, online: model.online),
            obscured: obscured,
            section: $section, older: $older, expanded: $expanded)
            .frame(width: obscured ? 0 : nil)
            .clipped().allowsHitTesting(!obscured).accessibilityHidden(obscured)
        }
      }
      .padding(.horizontal, 16).padding(.vertical, 12)
      .font(.system(size: 13 * model.scale))
      .background(Ink.page)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .onChange(of: mode, initial: true) { _, next in
        previous = next
        if next != .compact { browse = false }
      }
      .onChange(of: bots.projectsOpen) { _, open in
        if !open {
          browse = false
          reviewing = false
        }
      }
      .onChange(of: bots.projectRoot) { _, _ in
        section = .progress
        older = false
        expanded.removeAll()
      }
    }
  }

  private func select(_ root: String) {
    browse = false
    bots.showProject(model, root: root)
  }
  private var projectList: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 6) {
        Text("最近项目").font(.caption.bold()).foregroundStyle(Ink.sub)
        if bots.projects.isEmpty { Text("暂无项目，填写目标开始协作。").foregroundStyle(Ink.sub) }
        ForEach(bots.projects) { item in
          Button {
            select(item.id)
          } label: {
            VStack(alignment: .leading, spacing: 6) {
              Text(verbatim: item["goal"]).lineLimit(2)
              Text(item.flag("paused") ? "已暂停" : item["stage"]).font(.caption).foregroundStyle(
                Ink.sub)
            }.frame(maxWidth: .infinity, alignment: .leading).padding(10)
              .background(
                item.id == bots.projectRoot ? Ink.chip : .clear,
                in: RoundedRectangle(cornerRadius: 8)
              )
              .contentShape(Rectangle())
          }.buttonStyle(.plain)
        }
      }
    }.frame(maxWidth: .infinity)
  }
}

/// Task card, edge and execution IDs belong to distinct namespaces.
enum ProjectLocation: Equatable {
  case edge(String), card(String), job(String)

  func resolve(_ rows: [SineItem]) -> SineItem? {
    let field: String, id: String
    switch self {
    case .edge(let value): (field, id) = ("edgeId", value)
    case .card(let value): (field, id) = ("cardId", value)
    case .job(let value): (field, id) = ("job", value)
    }
    guard !id.isEmpty else { return nil }
    // The detail query is newest round first. Prefer the original execution
    // over a later reference to it, and a live edge over a replaced attempt.
    let matches = rows.filter { $0[field] == id }
    if field == "job" { return matches.first { $0["status"] != "reused" } ?? matches.first }
    return matches.first { $0["status"] != "superseded" } ?? matches.first
  }
}

enum ProjectAction {
  static func title(_ action: String) -> String? {
    [
      "confirm": "确认计划与分工", "repair": "申请整改", "reissue": "重开合并票", "retry": "重新申请外发",
      "release": "回收已核验工作区", "pause": "暂停项目", "resume": "恢复项目", "cancel": "取消整个项目",
    ][action]
  }
}

enum ProjectSection: String, CaseIterable {
  case progress = "分工与进度"
  case review = "评审记录"
  case output = "交付物"
}

extension SineItem {
  var projectStepID: String { "\(count("round"))/\(self["role"])/\(count("attempt"))" }
}

struct ProjectWorkspace: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let layout: ProjectEditor.Layout
  private var wide: Bool { layout.wide }
  let obscured: Bool
  @Binding var section: ProjectSection
  @Binding var older: Bool
  @Binding var expanded: Set<String>
  @SineState private var cancel: SineItem?
  @SineState private var hasEdited = false
  @SineState private var focusedVisit: UInt64?
  @SineState private var staleConfirmation = false

  // Keep the editor attached after the first visit. Removing and recreating
  // AppKit text inputs also installs new text-suggestion observers every time.
  var body: some View {
    let p = bots.projectDetail
    let editing = bots.projectsOpen && bots.projectRoot.isEmpty && !obscured
    let loaded = bots.projectsOpen && !bots.projectRoot.isEmpty && p.id == bots.projectRoot
    let rows = loaded ? p.items("rows") : []
    let ready = loaded && bots.canActOnProject(p) && layout.online
    ZStack(alignment: .topLeading) {
      HStack(alignment: .top, spacing: 12) {
        ScrollViewReader { reader in
          ScrollView {
            if loaded {
              details(p, rows, ready)
            } else if !bots.projectRoot.isEmpty && bots.projectsOpen {
              if !bots.projectReadError.isEmpty || !bots.projectIsReading {
                syncHint
              } else {
                ProgressView("正在读取项目…")
              }
            }
          }
          .onChange(of: focusedVisit) { _, visit in
            if let visit, visit == bots.projectVisit, let row = bots.projectFocus?.resolve(rows) {
              reader.scrollTo(row.projectStepID, anchor: .top)
            }
          }
        }
        if wide {
          Divider()
          ScrollView {
            if loaded { side(p, rows, ready).padding(8) }
          }.frame(width: 298)
        }
      }.buttonStyle(QuietButton()).accessibilityHidden(editing)
      if editing || hasEdited {
        WorkbenchSurface(
          page: ProjectEditor(model: model, bots: bots, layout: layout, draft: bots.projectDraft),
          visible: editing, layout: layout
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityHidden(!editing)
        .onAppear { hasEdited = true }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .onChange(of: bots.projectRoot) { _, _ in
      cancel = nil
      staleConfirmation = false
      if bots.projectFocus == nil { focusedVisit = nil }
    }
    .confirmationDialog(
      "取消整个项目？",
      isPresented: Binding(
        get: { cancel != nil }, set: { if !$0 { cancel = nil } }
      ), titleVisibility: .visible, presenting: cancel
    ) { original in
      Button("取消整个项目", role: .destructive) {
        guard bots.canActOnProject(original) else {
          staleConfirmation = true
          return
        }
        bots.decideProject(model, detail: original, choice: "cancel")
      }
      Button("保留运行", role: .cancel) {}
    } message: { original in
      Text(verbatim: cancelSummary(original))
    }
  }

  private func details(_ p: SineItem, _ rows: [SineItem], _ ready: Bool) -> some View {
    LazyVStack(alignment: .leading, spacing: 14) {
      Text(verbatim: p["goal"].or("项目协作")).font(.title3.weight(.semibold))
        .fixedSize(horizontal: false, vertical: true)
      Text(verbatim: (p.flag("paused") ? "已暂停 · " : "") + p["stage"] + " · 第 \(p.count("round")) 轮")
        .fontWeight(.semibold)
      if !ready || staleConfirmation { syncHint }
      if let focus = bots.projectFocus, focus.resolve(rows) == nil, !bots.projectIsReading {
        Text("该步骤不在当前结果中，请核对原任务或往轮记录。").foregroundStyle(Ink.sub)
      }
      if !wide { side(p, rows, ready) }
      HStack(spacing: 4) {
        ForEach(ProjectSection.allCases, id: \.rawValue) { tab in
          Button(tab.rawValue) { section = tab }
            .buttonStyle(QuietButton(hot: tab == section))
            .background(tab == section ? Ink.chip : .clear, in: RoundedRectangle(cornerRadius: 7))
            .accessibilityAddTraits(tab == section ? .isSelected : [])
        }
      }.accessibilityElement(children: .contain).accessibilityLabel("项目内容")
      switch section {
      case .progress:
        DisclosureGroup("计划与验收条件") {
          Text(verbatim: p["plan"]).textSelection(.enabled).fixedSize(
            horizontal: false, vertical: true)
        }
        if p.count("round") > 1 {
          Button {
            older.toggle()
          } label: {
            Label("查看往轮记录", systemImage: older ? "checkmark.square.fill" : "square")
          }.buttonStyle(QuietButton(hot: older)).accessibilityValue(older ? "已选中" : "未选中")
        }
        ForEach(rows.filter { older || $0.count("round") == p.count("round") }, id: \.projectStepID)
        { row in
          step(row, p, ready).id(row.projectStepID)
        }
      case .review:
        if p.items("notes").isEmpty { Text("尚无评审记录。").foregroundStyle(Ink.sub) }
        ForEach(p.items("notes"), id: \.findingID) { note in
          VStack(alignment: .leading, spacing: 6) {
            Text(
              verbatim: "第 \(note.count("round")) 轮 · " + note["issue"] + " · " + note["severity"]
                + (note["owner"].isEmpty ? "" : " · 执行 " + note["owner"])
            ).fontWeight(.medium)
            Text(verbatim: note["finding"]).textSelection(.enabled)
          }.frame(maxWidth: .infinity, alignment: .leading).card()
        }
      case .output:
        let deliveries = rows.filter {
          !$0["job"].isEmpty
            && ($0.count("retained") > 0
              || ["completed", "reused", "waiting_review"].contains($0["status"]))
        }
        if deliveries.isEmpty { Text("还没有可查看的交付结果。").foregroundStyle(Ink.sub) }
        ForEach(deliveries, id: \.projectStepID) { row in step(row, p, ready, output: true) }
      }
    }.padding(10).frame(maxWidth: .infinity, alignment: .leading)
      .onChange(of: bots.projectIsReading ? nil : bots.projectVisit, initial: true) { _, visit in
        guard let visit, visit != focusedVisit, let step = bots.projectFocus?.resolve(rows)
        else { return }
        focusedVisit = visit
        section = .progress
        older = step.count("round") != p.count("round")
        expanded.insert(step.projectStepID)
      }
  }

  private func cancelSummary(_ p: SineItem) -> String {
    let rows = p.items("rows")
    let scope = Set(rows.map { $0["job"] }.filter { !$0.isEmpty }).union([p.id])
    let count = bots.tickets.filter { scope.contains($0["jobId"]) }.count
    let origin = bots.projectFocus?.resolve(rows).map(role) ?? "项目详情"
    return
      "从\(origin)发起，取消「\(p["goal"])」第 \(p.count("round")) 轮及全部关联任务和连线。当前可见 \(scope.count) 项任务、\(count) 张待审批单，还包含其他关联任务。未执行的许可将撤销，已发出的动作无法撤回，结果不确定时仍需核对。"
  }

  private var syncHint: some View {
    HStack {
      Text(
        verbatim: staleConfirmation
          ? "范围已变化，请刷新后重新确认。"
          : bots.projectReadError.or(
            bots.hasUnresolvedDecision(bots.projectRoot) ? "决定待核对，请检查上方请求。" : "正在同步项目，操作暂不可用。"))
      Button("重新读取") {
        staleConfirmation = false
        if bots.loaded {
          bots.showProject(model, root: bots.projectRoot)
        } else {
          bots.send(model, "refresh")
        }
      }.disabled(!model.online || bots.projectIsReading)
    }.foregroundStyle(Ink.sub)
  }

  private func side(_ p: SineItem, _ rows: [SineItem], _ ready: Bool) -> some View {
    let ids = Set(rows.map { $0["job"] }.filter { !$0.isEmpty }).union([p.id])
    let pending = bots.tickets.filter { ids.contains($0["jobId"]) }
    let checks = bots.waiting.filter { ids.contains($0.id) }
    let deliveries = rows.filter { !$0["delivery"].isEmpty }
    return VStack(alignment: .leading, spacing: 12) {
      Text("当前待办").font(.headline)
      if !p["issue"].isEmpty { Text(verbatim: p["issue"]).foregroundStyle(Ink.warning) }
      if ready {
        ForEach(checks) { job in
          VerificationCard(model: model, bots: bots, job: job).id(job.verificationKey)
        }
        if !pending.isEmpty { Text("待审批 \(pending.count) 项").fontWeight(.medium) }
        ForEach(pending) { ticket in
          BotApprovalCard(model: model, bots: bots, ticket: ticket).id(ticket["ref"])
        }
        if !p.flag("paused") {
          ForEach(deliveries, id: \.projectStepID) { row in
            Text(verbatim: "待接收 · " + role(row))
            HStack {
              ForEach([true, false], id: \.self) { accept in
                Button(accept ? "接收" : "拒绝") {
                  bots.resolveProjectDelivery(
                    model, detail: p, delivery: row["delivery"], accept: accept)
                }
              }
            }
          }
        }
      }
      if checks.isEmpty && pending.isEmpty && deliveries.isEmpty && p["action"].isEmpty {
        Text("暂无待处理事项").foregroundStyle(Ink.sub)
      }
      controls(p).disabled(!ready)
      Divider()
      Text(
        "结果 \(p.count("received")) / \(p.count("total")) · 子任务 \(p.count("used")) / \(p.count("budget"))"
      )
      .font(.callout).foregroundStyle(Ink.sub)
    }.frame(maxWidth: .infinity, alignment: .leading).card()
  }

  @ViewBuilder private func controls(_ p: SineItem) -> some View {
    if let title = ProjectAction.title(p["action"]) {
      Button(title) { bots.decideProject(model, detail: p, choice: p["action"]) }.buttonStyle(
        QuietButton(prominent: true))
    }
    if p["state"] == "attention" && p["action"].isEmpty {
      Button("调整范围并新建项目…") { bots.showProject(model, root: "") }
      Text("原项目与证据保留。").font(.caption).foregroundStyle(Ink.sub)
    }
    if !["completed", "cancelled", "failed"].contains(p["state"]) {
      Button(p.flag("paused") ? "恢复项目" : "暂停项目") {
        bots.decideProject(model, detail: p, choice: p.flag("paused") ? "resume" : "pause")
      }
      Button("取消整个项目…", role: .destructive) { cancel = p }
    }
  }

  private func role(_ row: SineItem) -> String {
    let key = row["role"]
    let name = bots.bots.first(where: { $0.id == row["botId"] })?["name"] ?? ""
    return (["R": "总控规划", "V": "独立评审", "I": "集成交付"][key] ?? "执行 " + key)
      + (name.isEmpty ? "" : " · " + name)
  }
  private func step(_ row: SineItem, _ p: SineItem, _ ready: Bool, output: Bool = false)
    -> some View
  {
    let key = row.projectStepID
    let status =
      [
        "waiting_review": "候选停驻", "reused": "复用原结果", "pending": "待接收", "rejected": "已拒绝",
        "revoked": "已撤销", "superseded": "已替代",
      ][row["status"]] ?? BotPanel.statusLabel(row)
    let toggle = output ? "output/" + key : key
    return DisclosureGroup(
      isExpanded: Binding(
        get: { output != expanded.contains(toggle) },
        set: { value in
          if value != output { expanded.insert(toggle) } else { expanded.remove(toggle) }
        })
    ) {
      VStack(alignment: .leading, spacing: 6) {
        if row.count("retained") > 0 { Text("工作区已保留").font(.caption) }
        if !row["job"].isEmpty {
          Button("查看原始回执与产物") {
            guard bots.canActOnProject(p) else { return }
            bots.openFormJob(model, jobId: row["job"])
          }.buttonStyle(.link).disabled(!ready)
        }
      }.frame(maxWidth: .infinity, alignment: .leading)
    } label: {
      VStack(alignment: .leading, spacing: 5) {
        Text(verbatim: role(row)).fontWeight(.medium)
        Text(verbatim: "第 \(row.count("round")) 轮 · 尝试 \(row.count("attempt")) · \(status)")
          .foregroundStyle(Ink.sub)
      }
    }.card()
  }
}

extension SineItem {
  fileprivate var findingID: String {
    String(count("round")) + "/" + self["issue"]
  }
}
