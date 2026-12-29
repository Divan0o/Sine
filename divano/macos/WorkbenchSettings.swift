import AppKit
import SwiftUI
import UniformTypeIdentifiers

private enum SettingsCategory: String, CaseIterable, Identifiable {
  case general = "通用"
  case connections = "模型连接"
  case workspace = "工作目录"
  case skillsAndKnowledge = "技能与知识库"
  case security = "安全与审批"
  case history = "历史记录"
  case diagnostics = "帮助与诊断"

  var id: String { rawValue }

  var symbol: String {
    switch self {
    case .general: return "slider.horizontal.3"
    case .connections: return "point.3.connected.trianglepath.dotted"
    case .workspace: return "folder.badge.gearshape"
    case .skillsAndKnowledge: return "books.vertical"
    case .security: return "checkmark.shield"
    case .history: return "clock.arrow.circlepath"
    case .diagnostics: return "waveform.path.ecg"
    }
  }

  var subtitle: String {
    switch self {
    case .general: return "外观缩放与工作台显示偏好"
    case .connections: return "Codex 与 Antigravity 登录状态、额度与只读模型清单"
    case .workspace: return "工作根目录与新 Bot 的专属目录"
    case .skillsAndKnowledge: return "常用内置技能、上下文偏好与本地知识库"
    case .security: return "常驻服务、远程审批、电脑权限与项目授权"
    case .history: return "只读检索旧对话与旧版未发送草稿"
    case .diagnostics: return "本机连接状态、诊断导出与使用说明"
    }
  }
}

// Retain just the lightweight General controls after the first actual visit.
// Leaving any other category tears down its tasks, previews and sensitive state.
struct SettingsLayer: View {
  let model: SineSession
  let bots: BotSlice
  @SineState private var keepGeneral = false

  var body: some View {
    let page = bots.settingsPage
    let visible = page != nil
    if visible || keepGeneral {
      WorkbenchSurface(page: WorkbenchSettings(model:model,bots:bots),visible:visible)
        .frame(maxWidth:.infinity,maxHeight:.infinity)
        .accessibilityHidden(!visible)
        .onChange(of: page, initial:true) { _, destination in
          if let destination { keepGeneral = destination == SettingsCategory.general.rawValue }
        }
    }
  }
}

// A single opaque hit target covers the lanes, including gaps between controls.
// A hidden cached page must never receive a mouse, key or accessibility event.
struct WorkbenchSurface<Page: View>: NSViewRepresentable {
  // Page inputs are stable session objects. The hosted page observes its own changes.
  let page: Page
  let visible:Bool
  var layout: ProjectEditor.Layout?
  var coversEditor = true

  final class Container: NSView {
    var layout: ProjectEditor.Layout?
    var coversEditor = true
    let page:NSHostingView<Page>
    init(page:Page) {
      self.page = NSHostingView(rootView:page)
      super.init(frame:.zero)
      self.page.sizingOptions = []
      self.page.autoresizingMask = [.width,.height]
      self.page.frame = bounds
      addSubview(self.page)
    }
    required init?(coder:NSCoder) { nil }
    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      if coversEditor && !page.isHidden { resignCoveredEditor(showing:true) }
    }
    func resignCoveredEditor(showing:Bool) {
      guard let window, let responder = window.firstResponder as? NSView,
        responder.window === window, responder.isDescendant(of:self) != showing else { return }
      window.makeFirstResponder(nil)
    }
    override func hitTest(_ point:NSPoint) -> NSView? {
      guard !page.isHidden, !isHidden, frame.contains(point) else { return nil }
      return super.hitTest(point) ?? self
    }
  }

  func makeNSView(context:Context) -> Container {
    let host = Container(page:page)
    host.layout = layout
    host.coversEditor = coversEditor
    return host
  }
  func updateNSView(_ container:Container, context:Context) {
    if container.layout != layout { container.layout = layout; container.page.rootView = page }
    guard container.page.isHidden == visible else { return }
    container.resignCoveredEditor(showing:visible)
    container.page.isHidden = !visible
  }
}

struct WorkbenchSettings: View {
  let model: SineSession
  let bots: BotSlice

  private var activePage: SettingsCategory {
    SettingsCategory(rawValue: bots.settingsPage ?? "") ?? .general
  }

  var body: some View {
    HStack(spacing: 0) {
      SettingsSidebar(model:model, bots:bots, activePage:activePage)
      Rectangle().fill(Ink.hairline).frame(width: 1)
      detailPane
    }
    .font(.system(size: 14))
    .foregroundStyle(Ink.text)
    .background(Ink.page)
    .tint(Ink.green)
    .onAppear {
      if let name = bots.settingsPage, SettingsCategory(rawValue: name) == nil {
        bots.settingsPage = SettingsCategory.general.rawValue
      }
    }
  }

  private var detailPane: some View {
    let page = activePage
    return VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .center, spacing: 12) {
        Image(systemName: page.symbol)
          .font(.system(size: 19, weight: .medium))
          .foregroundStyle(Ink.green)
          .frame(width: 26)
        VStack(alignment: .leading, spacing: 2) {
          Text(page.rawValue)
            .font(.system(size: 20, weight: .semibold))
          Text(page.subtitle)
            .font(.system(size: 13))
            .foregroundStyle(Ink.sub)
        }
        Spacer()
        SettingsActivity(bots:bots)
      }
      .padding(.horizontal, 28)
      .padding(.vertical, 18)

      Rectangle().fill(Ink.hairline).frame(height: 1)

      SettingsNotices(model:model)

      ScrollViewReader { reader in
        ScrollView {
          detailContent(for: page)
            .id(page)
            .padding(.horizontal, 28)
            .padding(.vertical, 22)
            .frame(maxWidth: 780, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .task(id: bots.settingsNavigation.jump) {
          let target = bots.settingsNavigation.section
          guard page == .security, !target.isEmpty else { return }
          await Task.yield()
          guard !Task.isCancelled, activePage == .security,
            bots.settingsNavigation.section == target else { return }
          reader.scrollTo(target, anchor:.top)
        }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .background(Ink.page)
  }

  @ViewBuilder
  private func detailContent(for page: SettingsCategory) -> some View {
    switch page {
    case .general:
      GeneralSettingsSection(model: model, bots: bots)
    case .connections:
      ConnectionsSettingsSection(model: model).task { if model.online { model.send("models") } }
    case .workspace:
      WorkspaceSettingsSection(model: model, bots: bots)
    case .skillsAndKnowledge:
      SkillsKnowledgeSection(model: model, bots: bots)
    case .security:
      SecuritySettingsSection(model: model, bots: bots)
    case .history:
      HistorySettingsSection(model: model, bots:bots)
    case .diagnostics:
      DiagnosticsSettingsSection(model: model, bots: bots)
    }
  }
}

private struct SettingsNotices: View {
  @ObservedObject var model: SineSession
  var body: some View {
    if model.botSlice.settingsNavigation.isOpen && (!model.message.isEmpty || !model.notice.isEmpty) {
      NoticeBar(model: model).padding(.horizontal, 28).padding(.top, 16)
    }
  }
}

private struct SettingsActivity: View {
  @ObservedObject var bots: BotSlice
  var body: some View {
    if bots.settingsNavigation.isOpen && bots.busy { ProgressView().controlSize(.small) }
  }
}

private struct SettingsSidebar: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  let activePage: SettingsCategory

  private var appVersion: String {
    let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    return short.isEmpty ? "Sine" : "Sine " + short
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Button {
          if !bots.settingsNavigation.historySelection.isEmpty {
            bots.settingsNavigation.historySelection = ""
          } else { bots.settingsPage = nil }
        } label: {
          HStack(spacing: 6) {
            Image(systemName: "chevron.left")
              .font(.system(size: 13, weight: .semibold))
            Text(bots.settingsNavigation.historySelection.isEmpty ? "返回工作台" : "返回记录列表")
              .font(.system(size: 14, weight: .medium))
          }
          .foregroundStyle(Ink.text)
          .padding(.vertical, 6)
          .padding(.horizontal, 8)
          .contentShape(Rectangle())
        }
        .buttonStyle(QuietButton(hot: true, pad: 4))
        .accessibilityIdentifier("back")
        .accessibilityLabel(bots.settingsNavigation.historySelection.isEmpty ? "返回工作台" : "返回记录列表")
        .keyboardShortcut(bots.settingsNavigation.isOpen ? .cancelAction : nil)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 12)
      .padding(.top, 14)
      .padding(.bottom, 10)

      Text("设置")
        .font(.system(size: 20, weight: .semibold))
        .padding(.horizontal, 20)
        .padding(.bottom, 12)

      ScrollView {
        VStack(alignment: .leading, spacing: 3) {
          ForEach(SettingsCategory.allCases) { item in
            SettingsNavRow(
              category: item,
              selected: item == activePage,
              badge: badge(for: item),
              attention: item == .diagnostics && (!model.online || !bots.issue.isEmpty || bots.residentRepair)
            ) {
              bots.settingsPage = item.rawValue
            }
          }
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 12)
      }

      Spacer(minLength: 4)
      Rectangle().fill(Ink.hairline).frame(height: 1).padding(.horizontal, 16)
      HStack(spacing: 8) {
        Circle()
          .fill(model.online ? Ink.green : Ink.warning)
          .frame(width: 7, height: 7)
        Text(verbatim: model.online ? appVersion : "本机连接已断开")
          .font(.system(size: 12))
          .foregroundStyle(Ink.sub)
        Spacer()
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 12)
    }
    .frame(width: 224)
    .background(Ink.sidebar)
  }

  private func badge(for category: SettingsCategory) -> Int {
    switch category {
    case .security: return model.state.items("grants").count
    case .history: return 0
    default: return 0
    }
  }
}

private struct SettingsNavRow: View {
  let category: SettingsCategory
  let selected: Bool
  let badge: Int
  let attention: Bool
  let action: () -> Void
  @SineState private var hover = false

  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        Image(systemName: category.symbol)
          .font(.system(size: 14, weight: .medium))
          .frame(width: 18)
          .foregroundStyle(selected ? Ink.green : Ink.sub)
        Text(category.rawValue)
          .font(.system(size: 14, weight: selected ? .semibold : .regular))
          .foregroundStyle(selected ? Ink.text : Ink.sub)
          .lineLimit(1)
        Spacer(minLength: 4)
        if attention {
          Circle()
            .fill(Ink.warning)
            .frame(width: 7, height: 7)
            .accessibilityLabel("需要关注")
        } else if badge > 0 {
          Text("\(badge)")
            .font(.system(size: 12))
            .monospacedDigit()
            .foregroundStyle(Ink.sub)
        }
      }
      .padding(.horizontal, 12)
      .frame(height: 36)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        selected ? Ink.selected : hover ? Ink.border.opacity(0.28) : Color.clear,
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hover = $0 }
    .accessibilityAddTraits(selected ? [.isSelected] : [])
  }
}

private struct SettingsSectionHeader: View {
  let title: String
  let detail: String?

  init(_ title: String, detail: String? = nil) {
    self.title = title
    self.detail = detail
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(title)
        .font(.system(size: 16, weight: .semibold))
      if let detail, !detail.isEmpty {
        Text(detail)
          .font(.system(size: 13))
          .foregroundStyle(Ink.sub)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

private struct GeneralSettingsSection: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice

  private var scaleBinding: Binding<Double> {
    Binding(
      get: { Double(model.scale) },
      set: { model.setScaleStep(SineSession.scaleStep($0)) }
    )
  }

  private var scalePercent: String {
    "\(Int((model.scale * 100).rounded()))%"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      VStack(alignment: .leading, spacing: 12) {
        SettingsSectionHeader("文字与界面缩放", detail: "实时应用于会话正文与阅读视图，也可使用 ⌘= / ⌘- / ⌘0。")
        HStack(spacing: 12) {
          Text("100%").font(.system(size: 12)).foregroundStyle(Ink.sub).monospacedDigit()
          Slider(value: scaleBinding, in: 1.0...1.5, step: 0.1).accessibilityIdentifier("general-scale")
          Text("150%").font(.system(size: 12)).foregroundStyle(Ink.sub).monospacedDigit()
          Text(verbatim: scalePercent)
            .font(.system(size: 14, weight: .medium))
            .monospacedDigit()
            .frame(width: 48, alignment: .trailing)
        }
        HStack {
          Text("示例文字：保持清晰易读，自动适配浅色与深色外观。")
            .font(.system(size: 14 * min(1.3, model.scale)))
            .foregroundStyle(Ink.sub)
          Spacer()
          Button("还原字号") {
            model.setScaleStep(10)
          }
          .buttonStyle(QuietButton(hot: true))
          .disabled(model.scale == 1)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()

      VStack(alignment: .leading, spacing: 10) {
        SettingsSectionHeader("外观与窗口")
        DensityPreferences(zoom:bots.layout.zoom, layout:bots.layout)
        Button("管理常驻服务…") {
          bots.settingsNavigation.section = "resident"
          bots.settingsPage = "安全与审批"
        }
        HStack {
          Text("色彩主题")
          Spacer()
          Text("跟随 macOS 系统外观")
            .foregroundStyle(Ink.sub)
        }
        Divider()
        HStack {
          Text("快捷键")
          Spacer()
          Text("Esc 返回工作台 · ⌘, 打开设置")
            .foregroundStyle(Ink.sub)
            .font(.system(size: 13))
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()

      VStack(alignment: .leading, spacing: 10) {
        SettingsSectionHeader("工作台状态")
        let activeBots = bots.bots.filter { $0["status"] == "active" }.count
        let pausedBots = bots.bots.filter { $0["status"] == "paused" }.count
        let archivedBots = bots.bots.filter { $0["status"] == "archived" }.count
        HStack {
          Text("本机连接")
          Spacer()
          Text(model.online ? "已连接" : "未连接")
            .foregroundStyle(model.online ? Ink.green : Ink.warning)
        }
        Divider()
        HStack {
          Text("Bot 概览")
          Spacer()
          Text("运行中 \(activeBots) · 已暂停 \(pausedBots) · 已归档 \(archivedBots)")
            .foregroundStyle(Ink.sub)
            .monospacedDigit()
        }
        Divider()
        HStack {
          Text("常驻服务")
          Spacer()
          Text(bots.resident ? "已启用" : bots.residentRepair ? "登录项需修复" : "随应用退出")
            .foregroundStyle(bots.residentRepair ? Ink.warning : Ink.sub)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()
    }
  }
}

private struct ConnectionsSettingsSection: View {
  @ObservedObject var model: SineSession

  private var providerQuotas: [SineItem] {
    model.state.items("quotas").filter { ["codex","antigravity"].contains($0.id) }
  }

  private var visibleModels: [SineItem] {
    model.models.filter { ["codex","antigravity"].contains($0["member"]) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      VStack(alignment: .leading, spacing: 12) {
        HStack(alignment: .center) {
          SettingsSectionHeader("Codex 与 Antigravity", detail: "登录授权在官方浏览器页面完成，额度由本机服务实时回报。")
          Spacer()
          Button("刷新模型") {
            model.send("models")
            model.note("正在更新模型列表…", temporary: true)
          }
          .buttonStyle(QuietButton(hot: true))
          .disabled(!model.online)
        }

        if providerQuotas.isEmpty {
          Text(model.online ? "暂未读取到 Codex 或 Antigravity 连接信息。" : "请先恢复本机连接后再核对模型登录状态。")
            .foregroundStyle(Ink.sub)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
        } else {
          ForEach(providerQuotas) { row in
            HStack(spacing: 12) {
              QuotaDial(read: QuotaReading(row, model: ""))
              VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: row["name"])
                  .font(.system(size: 15, weight: .semibold))
                Text(
                  verbatim: (row.flag("connected") ? "已连接" : "待连接")
                    + (row["version"].isEmpty ? "" : " · " + row["version"])
                )
                .font(.system(size: 13))
                .foregroundStyle(row.flag("connected") ? Ink.sub : Ink.warning)
              }
              Spacer()
              Button(row.flag("connected") ? "重新登录" : "登录") {
                model.send("login", ["member": row.id])
              }
              .buttonStyle(QuietButton(hot: true))
              .disabled(!model.online)
            }
            .card()
          }
        }
      }

      if !visibleModels.isEmpty {
        VStack(alignment: .leading, spacing: 10) {
          SettingsSectionHeader("可用模型清单（只读）", detail: "当前共 \(visibleModels.count) 个可用模型。")
          ForEach(visibleModels) { item in
            HStack(spacing: 10) {
              Text(verbatim: Ink.letters[item["member"]] ?? item["member"])
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .foregroundStyle(Ink.sub)
                .frame(width: 88, alignment: .leading)
              VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: item["name"].or(item["model"]))
                  .font(.system(size: 14, weight: .medium))
                let meta = [item["service"], item["endpoint"]]
                  .filter { !$0.isEmpty && $0 != item["name"] }
                  .joined(separator: " · ")
                if !meta.isEmpty {
                  Text(verbatim: meta)
                    .font(.system(size: 12))
                    .foregroundStyle(Ink.sub)
                    .lineLimit(1)
                    .truncationMode(.middle)
                }
              }
              Spacer()
            }
            .padding(.vertical, 6)
            if item.id != visibleModels.last?.id {
              Divider()
            }
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
      }

    }
  }
}

private struct WorkspaceSettingsSection: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      WorkbenchPreferences(model: model, bots: bots)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()

      let projects = model.state.items("projects")
      if !projects.isEmpty {
        VStack(alignment: .leading, spacing: 10) {
          SettingsSectionHeader("已登记的项目目录（只读）", detail: "项目目录仅在会话中显式绑定或授权时变更。")
          ForEach(projects) { project in
            HStack(spacing: 10) {
              Image(systemName: "folder")
                .foregroundStyle(Ink.sub)
              VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: project["name"].or(project.id))
                  .font(.system(size: 14, weight: .medium))
                Text(verbatim: project.id)
                  .font(.system(size: 12, design: .monospaced))
                  .foregroundStyle(Ink.sub)
                  .textSelection(.enabled)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
              Spacer()
            }
            .padding(.vertical, 4)
            if project.id != projects.last?.id {
              Divider()
            }
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
      }
    }
  }
}

private struct SkillsKnowledgeSection: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice

  private var favorites: [BuiltInSkill] { model.skillPreferences.favorites }

  private var archiveStatusText: String {
    if model.archiveConsent == nil { return "未开启" }
    if model.archiveIsPaused { return "已暂停" }
    return "已开启"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      VStack(alignment: .leading, spacing: 12) {
        HStack {
          SettingsSectionHeader("常用内置技能", detail: "输入 / 打开菜单时优先展示常用技能，最多选择 6 项。")
          Spacer()
          Text("\(favorites.count) / 6")
            .font(.system(size: 13))
            .foregroundStyle(Ink.sub)
            .monospacedDigit()
          Button("恢复默认顺序") {
            model.skillPreferences.resetFavorites()
          }
          .buttonStyle(QuietButton(hot: true))
        }
        VStack(spacing: 0) {
          ForEach(favorites + BuiltInSkill.allCases.filter { !favorites.contains($0) }) { item in
            skillRow(item)
          }
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()

      VStack(alignment: .leading, spacing: 12) {
        SettingsSectionHeader("上下文偏好")
        Toggle("在输入框显示用量环", isOn: $model.skillPreferences.showMeter)
          .toggleStyle(.switch)
        Divider()
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("用量提醒")
            Text("仅按服务实际回报的百分比变色，不自动精简或切换会话。")
              .font(.system(size: 12))
              .foregroundStyle(Ink.sub)
          }
          Spacer()
          Picker("用量提醒", selection: $model.skillPreferences.reminder) {
            Text("80%").tag(80)
            Text("90%").tag(90)
            Text("关闭").tag(0)
          }
          .labelsHidden()
          .frame(width: 126)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()

      if !bots.skills.isEmpty {
        VStack(alignment: .leading, spacing: 10) {
          SettingsSectionHeader("已保存的 Bot 技能", detail: "选择对应 Bot 可返回工作台查看。")
          ForEach(bots.skills) { skill in
            let ownerName = bots.bots.first { $0.id == skill["botId"] }?["name"] ?? ""
            HStack(spacing: 10) {
              Image(systemName: "clock.arrow.circlepath")
                .foregroundStyle(Ink.green)
              VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: skill["title"])
                  .font(.system(size: 14, weight: .medium))
                if !ownerName.isEmpty {
                  Text(verbatim: ownerName)
                    .font(.system(size: 12))
                    .foregroundStyle(Ink.sub)
                }
              }
              Spacer()
              Button("定位 Bot") {
                bots.selectTrack(model, skill["botId"])
                bots.settingsPage = nil
              }
              .buttonStyle(QuietButton(hot: true))
              .disabled(skill["botId"].isEmpty)
            }
            .padding(.vertical, 4)
            if skill.id != bots.skills.last?.id {
              Divider()
            }
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
      }

      VStack(alignment: .leading, spacing: 12) {
        HStack(alignment: .center) {
          SettingsSectionHeader("本地知识库", detail: "管理本地知识库目录与归档索引，内容仅保存在本机。")
          Spacer()
          Button("打开本地知识库") {
            model.app.showKnowledge()
          }
          .buttonStyle(QuietButton(prominent: true, pad: 12))
        }
        Divider()
        if let folder = model.archiveRoot {
          HStack(spacing: 10) {
            Image(systemName: "folder.fill")
              .foregroundStyle(Ink.sub)
            VStack(alignment: .leading, spacing: 2) {
              Text("当前知识库目录")
                .font(.system(size: 13, weight: .medium))
              Text(verbatim: folder.root)
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(Ink.sub)
                .textSelection(.enabled)
            }
            Spacer()
            Button("在访达中打开") {
              NSWorkspace.shared.open(URL(fileURLWithPath: folder.root, isDirectory: true))
            }
            .buttonStyle(QuietButton(hot: true))
          }
        } else {
          Text("尚未选择本地知识库文件夹。")
            .font(.system(size: 13))
            .foregroundStyle(Ink.sub)
        }
        HStack {
          Text("七天自动归档状态")
            .foregroundStyle(Ink.sub)
          Spacer()
          Text(archiveStatusText)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(
              model.archiveConsent == nil ? Ink.sub : model.archiveIsPaused ? Ink.warning : Ink.green
            )
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()
    }
  }

  private func skillRow(_ item: BuiltInSkill) -> some View {
    let chosen = favorites.contains(item)
    return HStack(spacing: 12) {
      Toggle(
        item.title,
        isOn: Binding(
          get: { model.skillPreferences.favorites.contains(item) },
          set: { model.skillPreferences.set(item, enabled: $0) }
        )
      )
      .toggleStyle(.checkbox)
      .labelsHidden()
      .accessibilityLabel("常用 · " + item.title)
      .disabled(chosen ? favorites.count <= 1 : favorites.count >= 6)

      Image(systemName: item.icon)
        .foregroundStyle(chosen ? Ink.green : Ink.sub)
        .frame(width: 22)
      Text(item.title)
      Spacer()
      Text(verbatim: item.command)
        .font(.system(size: 13, design: .monospaced))
        .foregroundStyle(Ink.sub)
      HStack(spacing: 2) {
        if chosen {
          SineGlyph("chevron.up", "上移" + item.title, size: 12) {
            model.skillPreferences.move(item, by: -1)
          }
          .disabled(favorites.first == item)
          SineGlyph("chevron.down", "下移" + item.title, size: 12) {
            model.skillPreferences.move(item, by: 1)
          }
          .disabled(favorites.last == item)
        }
      }
      .frame(width: 64)
    }
    .frame(height: 36)
  }
}

#if SINE_CHECKS
struct SecuritySectionProbe: NSViewRepresentable {
  let name:String
  func makeNSView(context:Context) -> NSView {
    let view = NSView()
    view.identifier = .init("security-" + name)
    return view
  }
  func updateNSView(_ view:NSView,context:Context) {}
}
#endif

private struct SecuritySettingsSection: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      RemoteApprovalControl(model: model, remote: bots.remote).id("remote")
        #if SINE_CHECKS
        .background(SecuritySectionProbe(name:"remote").frame(height:2),alignment:.top)
        #endif
      AgentControlSection(model: model, bots: bots, management: bots.management).id("agent")
        #if SINE_CHECKS
        .background(SecuritySectionProbe(name:"agent").frame(height:2),alignment:.top)
        #endif

      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 10) {
          Image(systemName: "bolt.horizontal.circle")
            .font(.title3)
            .foregroundStyle(Ink.green)
          VStack(alignment: .leading, spacing: 2) {
            Text("常驻服务").font(.headline)
            Text(
              bots.resident
                ? "已注册登录项，退出应用后继续运行"
                : bots.residentRepair ? "登录项状态需要核对" : "当前随应用退出"
            )
            .font(.callout)
            .foregroundStyle(bots.residentRepair ? Ink.warning : Ink.sub)
          }
          Spacer()
          ResidentControl(model:model, bots:bots).id("resident")
        #if SINE_CHECKS
        .background(SecuritySectionProbe(name:"resident").frame(height:2),alignment:.top)
        #endif
            .buttonStyle(QuietButton(hot: true))
            .disabled(!model.online || bots.busy)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()

      VStack(alignment: .leading, spacing: 12) {
        SettingsSectionHeader("电脑操作与安全表单")
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("电脑操作与权限")
            Text("当前策略：\(model.computer == "电脑" ? "逐次询问" : model.computer)")
              .font(.system(size: 12))
              .foregroundStyle(Ink.sub)
          }
          Spacer()
          Button("暂停所有操作") { model.app.stopComputer() }
            .buttonStyle(QuietButton())
          Button("打开权限管理") { model.app.showComputer() }
            .buttonStyle(QuietButton(hot: true))
        }
        Divider()
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("安全表单")
            Text("敏感凭据与字段仅通过系统安全表单提交，不写入对话。")
              .font(.system(size: 12))
              .foregroundStyle(Ink.sub)
          }
          Spacer()
          Button("打开安全表单") { model.app.showPrivateForm() }
            .buttonStyle(QuietButton(hot: true))
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()

      VStack(alignment: .leading, spacing: 12) {
        let grants = model.state.items("grants")
        SettingsSectionHeader(
          "项目长期授权（\(grants.count)）",
          detail: "长期授权仅用于 Sine 的内置安装检查。服务商与 macOS 授权仍在原处管理。"
        )
        ProjectGrantList(model:model)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()
    }
  }
}

private struct DensityPreferences: View {
  @ObservedObject var zoom: ClipDensity
  @ObservedObject var layout: WorkbenchLayout
  var body: some View {
    HStack {
      Picker("任务块", selection: Binding(get: { zoom.value }, set: { layout.density = $0 })) {
        Text("紧凑").tag(0)
        Text("标准").tag(1)
        Text("宽松").tag(2)
      }.pickerStyle(.segmented).frame(maxWidth:320)
      Spacer()
      Button("恢复对话栏默认宽度") { layout.resetWidth() }
    }
  }
}

// This reader never selects a live conversation or rehydrates approval controls.
private struct HistorySettingsSection: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @SineState private var query = ""
  private var selected: String { bots.settingsNavigation.historySelection }
  @SineState private var archiveID = ""
  @SineState private var offset = 0
  private var index: SineItem { model.historyIndex }
  private var record: SineItem { model.historyRecord }

  var body: some View {
    VStack(alignment:.leading,spacing:14) {
      SettingsSectionHeader("历史记录", detail:"旧对话和草稿仅供查阅。复制到 Bot 草稿后仍需手动发送。")
      ForEach(bots.bots.filter { $0["status"] == "archived" }) { bot in
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text(verbatim: bot["name"] + (bot.isRemoved ? " · 已从工作台删除" : " · 已归档"))
            Spacer()
            Button(archiveID == bot.id ? "收起任务" : "查看任务") {
              archiveID = archiveID == bot.id ? "" : bot.id
              if !archiveID.isEmpty { bots.loadTrack(model, bot.id) }
            }
            if bot.isRemoved {
              BotCleanupButton(model: model, bots: bots, bot: bot)
            } else {
              if ["codex", "antigravity"].contains(bot["provider"]) {
                Button("恢复为暂停状态") { bots.setTrack(model,bot,"paused") }.disabled(bots.busy)
              }
              BotRemovalButton(model: model, bots: bots, bot: bot, compact: true)
            }
          }
          if archiveID == bot.id {
            let lane = bots.browser.lanes[bot.id]
            ForEach(bots.lane(bot.id)) { job in
              Button {
                bots.openClip(model, job.id)
                bots.settingsPage = nil
              } label: {
                Text(verbatim: job["shortId"] + " · " + job["message"].or(job["prompt"])).lineLimit(1)
              }
            }
            if lane?.loading == true { ProgressView().controlSize(.small) }
            else if lane?.afterId.isEmpty == false {
              Button("加载更多任务") { bots.loadTrack(model, bot.id, more: true) }
            } else if bots.lane(bot.id).isEmpty { Text("暂无任务").foregroundStyle(Ink.sub) }
          }
        }.card()
      }
      if !selected.isEmpty {
        Button("返回记录列表") { bots.settingsNavigation.historySelection = "" }
        if record.id == selected {
          Text(verbatim:record["title"]).font(.headline)
          HStack {
            Button("复制正文") { copyText(record["text"]) }
            Button("导出文本…") {
              _ = saveUTF8File(suggestedName:"Sine 历史记录.txt", message:"将所选记录导出到本机。", content:record["text"], allowedTypes:[.plainText])
            }
            if selected.hasPrefix("draft:") || selected.hasPrefix("oldDraft:") {
              Menu("复制到新草稿") {
                ForEach(bots.bots.filter(CardDraftChoice.acceptsDraft)) { bot in
                  Button(bot["name"]) {
                    guard let live = bots.currentTrack(bot), CardDraftChoice.acceptsDraft(live) else { return }
                    bots.newTask(bot.id)
                    bots.drafts[bots.draftKey(bot.id,"")] = record["text"]
                    bots.settingsPage = nil
                  }
                }
              }
            }
          }
          Text(verbatim:record["text"]).textSelection(.enabled).frame(maxWidth:.infinity,alignment:.leading).card()
        } else { Text(model.online ? "正在读取…" : "连接已中断") }
      } else {
        TextField("搜索历史标题",text:$query).sineField()
          .onChange(of:query) { _,_ in offset = 0 }
        if index["query"].caseInsensitiveCompare(query.trimmed) == .orderedSame && index.count("offset") == offset {
          ForEach(index.items("items")) { item in
            Button {
              bots.settingsNavigation.historySelection = item.id
              model.send("history.open",["id":item.id])
            } label: {
              HStack {
                Text(verbatim:item["title"]).lineLimit(1)
                Spacer()
                Text(verbatim:item["kind"] + (item.flag("archived") ? " · 已归档" : "")).foregroundStyle(Ink.sub)
              }.contentShape(Rectangle())
            }.buttonStyle(.plain)
          }
          if index.items("items").isEmpty { Text("没有匹配的记录").foregroundStyle(Ink.sub) }
          HStack {
            Button("上一页") { offset = max(0,offset-32) }.disabled(offset == 0)
            Button("下一页") { offset += 32 }.disabled(!index.flag("more"))
          }
        }
      }
    }
    .task(id: String(offset) + "/" + query) {
      if !query.isEmpty { do { try await Task.sleep(for:.milliseconds(180)) } catch { return } }
      guard !Task.isCancelled else { return }
      model.send("history.list",["query":query.trimmed,"offset":offset])
    }
  }
}

private struct DiagnosticsSettingsSection: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @SineState private var copied = false

  private var versionText: String {
    let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "未知"
    let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
    return build.isEmpty ? short : "\(short) (\(build))"
  }

  private var diagnosticReport: String {
    let connectedProviders = model.state.items("quotas")
      .filter { ["codex","antigravity"].contains($0.id) }
      .map { "\($0["name"]): \($0.flag("connected") ? "已连接" : "待连接")" }
      .joined(separator: "，")
    let lines = [
      "Sine 诊断摘要（不含密钥、草稿正文或私密标题）",
      "生成时间: " + Date().formatted(.dateTime.year().month().day().hour().minute().second()),
      "应用版本: " + versionText,
      "macOS: " + ProcessInfo.processInfo.operatingSystemVersionString,
      "本机连接: " + (model.online ? "已连接" : "未连接"),
      "等待重连快照: " + (model.isAwaitingReconnectState ? "是" : "否"),
      "未确认草稿: " + (model.hasUnconfirmedDraft ? "是" : "否"),
      "活跃请求数: \(model.app.busy)",
      "Bot 状态已加载: " + (bots.loaded ? "是" : "否"),
      "Bot 数量: \(bots.bots.count)",
      "进行中 / 阻塞任务: \(bots.activeCount) / \(bots.blockedCount)",
      "待审批 / 待核对: \(bots.tickets.count) / \(bots.waiting.count)",
      "常驻服务: " + (bots.resident ? "已启用" : "未启用") + (bots.residentRepair ? "（登录项需修复）" : ""),
      "Bot 提示: " + (bots.issue.isEmpty ? "无" : bots.issue),
      "模型连接: " + (connectedProviders.isEmpty ? "暂无" : connectedProviders),
      "知识库归档: " + (model.archiveConsent == nil ? "未开启" : model.archiveIsPaused ? "已暂停" : "已开启"),
      "电脑操作策略: " + model.computer,
    ]
    return lines.joined(separator: "\n")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          SettingsSectionHeader("连接与运行状态", detail: "版本 \(versionText)")
          Spacer()
          Button("刷新连接") {
            model.app.refresh()
          }
          .buttonStyle(QuietButton(hot: true))
          Button("重启本机连接…") {
            model.app.restart()
          }
          .buttonStyle(QuietButton())
        }
        Divider()
        diagnosticRow("本机服务", model.online ? "已连接" : "未连接", warning: !model.online)
        diagnosticRow("Bot 同步状态", bots.loaded ? (bots.busy ? "请求处理中" : "已加载") : "未加载", warning: !bots.loaded)
        diagnosticRow("常驻服务", bots.resident ? "已启用" : bots.residentRepair ? "登录项需修复" : "随应用退出", warning: bots.residentRepair)
        diagnosticRow("任务与审批", "进行中 \(bots.activeCount) · 待审批 \(bots.tickets.count) · 待核对 \(bots.waiting.count)", warning: bots.blockedCount > 0)
        if !bots.issue.isEmpty {
          diagnosticRow("最近错误", bots.issue, warning: true)
        }
        HStack(spacing: 10) {
          Button("刷新 Bot 状态") {
            model.send("refresh")
          }
          .buttonStyle(QuietButton(hot: true))
          .disabled(!model.online || bots.busy)

          Button {
            copyText(diagnosticReport)
            copied = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied = false }
          } label: {
            Label(copied ? "已复制诊断摘要" : "复制诊断摘要", systemImage: copied ? "checkmark" : "doc.on.doc")
          }
          .buttonStyle(QuietButton(hot: true))

          Button("导出诊断摘要…") {
            if saveUTF8File(
              suggestedName: "Sine 诊断摘要.txt",
              message: "导出不含密钥、草稿正文或私密标题的本机诊断摘要。",
              content: diagnosticReport + "\n",
              allowedTypes: [.plainText]
            ) {
              model.note("已导出诊断摘要。", temporary: true)
            }
          }
          .buttonStyle(QuietButton())
        }
        .padding(.top, 4)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()

      VStack(alignment: .leading, spacing: 10) {
        SettingsSectionHeader("维护与帮助")
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("应用体检与升级")
            Text("检查本机运行环境、组件状态与可用更新。")
              .font(.system(size: 12))
              .foregroundStyle(Ink.sub)
          }
          Spacer()
          Button("打开体检") {
            model.app.showMaintenance()
          }
          .buttonStyle(QuietButton(prominent: true, pad: 12))
        }
        Divider()
        HStack(spacing: 12) {
          Button("使用说明") { model.app.manual() }
            .buttonStyle(QuietButton(hot: true))
          Button("协作指南") { model.app.help() }
            .buttonStyle(QuietButton(hot: true))
          Button("关于 Sine") { model.app.about() }
            .buttonStyle(QuietButton(hot: true))
          Spacer()
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .card()
    }
  }

  private func diagnosticRow(_ label: String, _ value: String, warning: Bool) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 12) {
      Text(label)
        .foregroundStyle(Ink.sub)
        .frame(width: 112, alignment: .leading)
      Text(verbatim: value)
        .foregroundStyle(warning ? Ink.warning : Ink.text)
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
      Spacer()
    }
    .font(.system(size: 13))
  }
}

@MainActor func copyText(_ value: String) {
  NSPasteboard.general.clearContents()
  NSPasteboard.general.setString(value, forType: .string)
}

@MainActor private func saveUTF8File(
  suggestedName: String,
  message: String,
  content: String,
  allowedTypes: [UTType]
) -> Bool {
  let panel = NSSavePanel()
  panel.nameFieldStringValue = suggestedName
  panel.message = message
  panel.allowedContentTypes = allowedTypes
  guard panel.runModal() == .OK, let url = panel.url else { return false }
  do {
    try content.write(to: url, atomically: true, encoding: .utf8)
    return true
  } catch {
    return false
  }
}


struct ProjectGrantList: View {
  @ObservedObject var model: SineSession
  var body: some View {
    let grants = model.state.items("grants")
    if grants.isEmpty {
      Text("还没有长期授权。")
        .foregroundStyle(Ink.sub)
    } else {
      ForEach(grants) { g in
        HStack(alignment: .top, spacing: 10) {
          VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: (Ink.letters[g["target"]] ?? g["target"]) + " 安装检查")
              .font(.system(size: 14, weight: .semibold))
            Text(
              verbatim: [g["assistant"], Ink.letters[g["member"]] ?? "", g["project"]]
                .filter { !$0.isEmpty }
                .joined(separator: " · ")
            )
            .font(.system(size: 13))
            Text(verbatim: g["path"])
              .font(.system(size: 12, design: .monospaced))
              .foregroundStyle(Ink.sub)
              .textSelection(.enabled)
          }
          Spacer()
          Button("撤销") {
            model.send("revoke", ["grant": g.id])
          }
          .buttonStyle(QuietButton(hot: true))
          .disabled(!model.online)
        }
        .padding(.vertical, 4)
        if g.id != grants.last?.id {
          Divider()
        }
      }
    }
  }
}
