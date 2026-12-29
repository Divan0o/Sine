import CoreFoundation
import SwiftUI

extension SineItem {
  /// Returns true only when the underlying JSON field is a raw boolean `true`.
  func rawBool(_ key: String) -> Bool {
    guard let value = raw[key] else { return false }
    return CFGetTypeID(value as AnyObject) == CFBooleanGetTypeID() && (value as? Bool) == true
  }

  var isRemoved: Bool { rawBool("removed") }
  var isArchived: Bool { self["status"] == "archived" }
  var isRetiredProvider: Bool { !BotChoice.providers.contains(self["provider"]) }
}

struct RemovalPreview: Equatable {
  let botId: String
  let generation: Int
  let digest: String
  let jobs: Int
  let edges: Int
  let routines: Int
  let projects: Int
  let pending: Int
  let unknown: Int

  init?(botId: String, generation: Int, item: SineItem) {
    let digest = item["digest"]
    guard !botId.isEmpty, !digest.isEmpty else { return nil }
    self.botId = botId
    self.generation = generation
    self.digest = digest
    self.jobs = item.count("jobs")
    self.edges = item.count("edges")
    self.routines = item.count("routines")
    self.projects = item.count("projects")
    self.pending = item.count("pending")
    self.unknown = item.count("unknown")
  }
}

struct CleanupItem: Identifiable, Equatable {
  let id: String
  let label: String
  let blocked: String
  var isBlocked: Bool { !blocked.isEmpty }
}

enum CleanupAction: String, CaseIterable {
  case quarantine, restore, destroy

  var label: String {
    switch self {
    case .quarantine: return "清理与隔离"
    case .restore: return "恢复文件"
    case .destroy: return "永久销毁"
    }
  }

  var detail: String {
    switch self {
    case .quarantine: return "选中的独占文件移入隔离区。勾选的数据库记录会被删除，只有配套备份可以恢复。"
    case .restore: return "每次恢复一个已隔离文件。若原位置已有文件，系统会停止恢复。"
    case .destroy: return "只销毁勾选的隔离副本。此操作不可撤销，其他备份仍保留。"
    }
  }
}

struct CleanupPlan: Equatable {
  let challenge: String
  let action: CleanupAction
  let botId: String
  let digest: String
  let items: [CleanupItem]

  init?(botId: String, item: SineItem) {
    let digest = item["digest"]
    guard !botId.isEmpty, !digest.isEmpty, !item["challenge"].isEmpty,
      let action = CleanupAction(rawValue: item["action"]) else { return nil }
    self.action = action
    self.challenge = item["challenge"]
    self.botId = botId
    self.digest = digest
    self.items = item.items("items").compactMap { row in
      guard !row.id.isEmpty else { return nil }
      return CleanupItem(id: row.id, label: row["label"].or(row.id), blocked: row["blocked"])
    }
  }
}

struct BotRemovalButton: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  var compact = false
  @SineState private var showing = false

  var body: some View {
    Button(compact ? "从工作台删除…" : "从工作台删除，保留历史和文件…", role: .destructive) {
      showing = true
    }
    .disabled(bot.isRemoved || !model.online)
    .sheet(isPresented: $showing) {
      BotRemovalSheet(model: model, bots: bots, bot: bot)
    }
  }
}

struct BotRemovalSheet: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  @ObservedObject private var management: WorkbenchManagement
  @Environment(\.dismiss) private var dismiss
  @SineState private var confirm = false

  init(model: SineSession, bots: BotSlice, bot: SineItem) {
    self.model = model
    self.bots = bots
    self.bot = bot
    _management = ObservedObject(wrappedValue: bots.management)
  }

  private var liveBot: SineItem {
    bots.bots.first(where: { $0.id == bot.id }) ?? bot
  }

  private var preview: RemovalPreview? {
    guard let candidate = management.removalPreview, candidate.botId == bot.id else { return nil }
    return candidate
  }

  private var generationChanged: Bool {
    guard let preview else { return false }
    return preview.generation != liveBot.count("generation")
  }

  private var isDone: Bool {
    management.removalDoneBotId == bot.id || liveBot.isRemoved
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      VStack(alignment: .leading, spacing: 4) {
        Text("从工作台删除，保留历史和文件").font(.title3.weight(.semibold))
        Text(
          verbatim: liveBot["name"].or(bot.id)
            + (liveBot.isRetiredProvider ? " · 来源已停用" : " · \(liveBot["provider"])")
            + " · 代次 \(liveBot.count("generation"))"
        )
        .font(.callout)
        .foregroundStyle(Ink.sub)
        Text(verbatim: "Bot ID: " + bot.id)
          .font(.caption.monospaced())
          .foregroundStyle(Ink.sub)
          .textSelection(.enabled)
      }

      Text("此操作会停止在途任务、撤销未决审批与自动触发、撤销 MCP 对此 Bot 的授权，并将其标记为已删除（归档且不可恢复）。历史记录和文件会保留。")
        .font(.callout)
        .foregroundStyle(Ink.sub)
        .fixedSize(horizontal: false, vertical: true)

      if !management.removalIssue.isEmpty {
        Text(verbatim: management.removalIssue)
          .font(.callout)
          .foregroundStyle(Ink.warning)
          .fixedSize(horizontal: false, vertical: true)
      }

      if isDone {
        HStack(spacing: 8) {
          Image(systemName: "checkmark.circle.fill").foregroundStyle(Ink.green)
          Text("已从工作台删除，历史和文件已保留。")
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
      } else if let preview {
        VStack(alignment: .leading, spacing: 8) {
          Text("预检影响统计").font(.subheadline.weight(.semibold))
          countRow("任务记录", preview.jobs)
          countRow("触发连线", preview.edges)
          countRow("定时或文件例程", preview.routines)
          countRow("关联项目", preview.projects)
          countRow("待处理或未决项", preview.pending, warn: preview.pending > 0)
          countRow("状态未知项", preview.unknown, warn: preview.unknown > 0)
          Divider()
          Text(verbatim: "预检摘要: " + preview.digest)
            .font(.caption.monospaced())
            .foregroundStyle(Ink.sub)
            .textSelection(.enabled)
            .lineLimit(2)
          if preview.unknown > 0 {
            Text("存在状态未知项，请先核对相关外部动作再决定是否删除。")
              .font(.caption)
              .foregroundStyle(Ink.warning)
          }
          if generationChanged {
            Text("该 Bot 授权代次已变化，请重新预检后再确认。")
              .font(.caption)
              .foregroundStyle(Ink.warning)
          }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
      } else {
        Text("请先点击「预检影响」获取当前快照统计与摘要指纹，确认后才会执行删除。")
          .font(.callout)
          .foregroundStyle(Ink.sub)
      }

      HStack {
        Button(isDone ? "关闭" : "取消") { dismiss() }
          .buttonStyle(QuietButton())
          .keyboardShortcut(.cancelAction)
          .disabled(management.removalBusy)
        Spacer()
        if management.removalBusy {
          ProgressView().controlSize(.small)
        }
        if !isDone {
          Button(preview == nil ? "预检影响" : "重新预检") {
            management.previewRemoval(model, botId: bot.id, generation: liveBot.count("generation"))
          }
          .buttonStyle(QuietButton(hot: true))
          .disabled(!model.online || management.removalBusy)
          if let preview {
            Button("确认从工作台删除…", role: .destructive) {
              confirm = true
            }
            .buttonStyle(QuietButton(prominent: true))
            .disabled(!model.online || management.removalBusy || generationChanged)
            .confirmationDialog(
              "确认将此 Bot 从工作台删除？",
              isPresented: $confirm,
              titleVisibility: .visible
            ) {
              Button("确认删除，保留历史和文件", role: .destructive) {
                management.confirmRemoval(
                  model,
                  botId: bot.id,
                  generation: liveBot.count("generation"),
                  digest: preview.digest
                )
              }
              Button("取消", role: .cancel) {}
            } message: {
              Text(
                verbatim: "Bot：\(liveBot["name"].or(bot.id))\n代次：\(liveBot.count("generation"))\n摘要：\(preview.digest)\n任务 \(preview.jobs) · 连线 \(preview.edges) · 例程 \(preview.routines) · 项目 \(preview.projects) · 待处理 \(preview.pending) · 未知 \(preview.unknown)\n删除后标记为已删除且不可恢复，历史与文件保留。"
              )
            }
          }
        }
      }
    }
    .padding(20)
    .frame(width: 480)
    .interactiveDismissDisabled(management.removalBusy)
    .onAppear {
      if management.removalPreview?.botId != bot.id {
        management.clearRemoval()
      }
    }
    .onDisappear {
      management.clearRemoval(for: bot.id)
    }
  }

  private func countRow(_ label: String, _ value: Int, warn: Bool = false) -> some View {
    HStack {
      Text(label).foregroundStyle(Ink.sub)
      Spacer()
      Text("\(value)")
        .monospacedDigit()
        .fontWeight(warn ? .semibold : .regular)
        .foregroundStyle(warn ? Ink.warning : Ink.text)
    }
    .font(.callout)
  }
}

struct BotCleanupButton: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  @SineState private var showing = false

  var body: some View {
    if bot["provider"] == "gemini" {
    Button("逐项清理…", role: .destructive) {
      showing = true
    }
    .disabled(!bot.isRemoved || !model.online)
    .sheet(isPresented: $showing) {
      BotCleanupSheet(model: model, bots: bots, bot: bot)
    }
    }
  }
}

struct BotCleanupSheet: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  @ObservedObject private var management: WorkbenchManagement
  @Environment(\.dismiss) private var dismiss
  @SineState private var selectedIds = Set<String>()
  @SineState private var action = CleanupAction.quarantine
  @SineState private var confirm = false

  init(model: SineSession, bots: BotSlice, bot: SineItem) {
    self.model = model
    self.bots = bots
    self.bot = bot
    _management = ObservedObject(wrappedValue: bots.management)
  }

  private var plan: CleanupPlan? {
    guard let candidate = management.cleanupPlan, candidate.botId == bot.id, candidate.action == action else { return nil }
    return candidate
  }

  private var chosenItems: [CleanupItem] {
    guard let plan else { return [] }
    return plan.items.filter { !$0.isBlocked && selectedIds.contains($0.id) }
  }

  private var selectableCount: Int {
    plan?.items.filter { !$0.isBlocked }.count ?? 0
  }

  private var isDone: Bool {
    management.cleanupDoneBotId == bot.id
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      VStack(alignment: .leading, spacing: 4) {
        Text("已删除 Bot 的本机数据").font(.title3.weight(.semibold))
        Text(
          verbatim: bot["name"].or(bot.id)
            + (bot.isRetiredProvider ? " · 来源已停用" : "")
            + " · 已从工作台删除"
        )
        .font(.callout)
        .foregroundStyle(Ink.sub)
      }

      Picker("操作", selection: $action) {
        ForEach(CleanupAction.allCases, id: \.self) { mode in
          Text(mode.label).tag(mode)
        }
      }
      .pickerStyle(.segmented)
      .disabled(management.cleanupBusy)
      .onChange(of: action) { _, _ in
        management.clearCleanup(for: bot.id)
        selectedIds.removeAll()
        confirm = false
      }

      Text(action.detail + " 清单两分钟内有效。所有项目默认不勾选。")
        .font(.callout)
        .foregroundStyle(Ink.sub)
        .fixedSize(horizontal: false, vertical: true)

      if !management.cleanupIssue.isEmpty {
        Text(verbatim: management.cleanupIssue)
          .font(.callout)
          .foregroundStyle(Ink.warning)
          .fixedSize(horizontal: false, vertical: true)
      }

      if isDone {
        HStack(spacing: 8) {
          Image(systemName: "checkmark.circle.fill").foregroundStyle(Ink.green)
          Text(verbatim: management.cleanupSummary)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
      } else if let plan {
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text("清理清单（已勾选 \(chosenItems.count) / \(selectableCount) 个可选项）")
              .font(.subheadline.weight(.semibold))
            Spacer()
          }
          Text(verbatim: "清单摘要: " + plan.digest)
            .font(.caption.monospaced())
            .foregroundStyle(Ink.sub)
            .textSelection(.enabled)
            .lineLimit(2)

          if plan.items.isEmpty {
            Text("没有可列出的清理对象。")
              .font(.callout)
              .foregroundStyle(Ink.sub)
          } else {
            ScrollView {
              LazyVStack(alignment: .leading, spacing: 8) {
                ForEach(plan.items) { item in
                  Toggle(
                    isOn: Binding(
                      get: { !item.isBlocked && selectedIds.contains(item.id) },
                      set: { on in
                        guard !item.isBlocked else { return }
                        if on {
                          if action == .restore { selectedIds.removeAll() }
                          selectedIds.insert(item.id)
                        } else { selectedIds.remove(item.id) }
                      }
                    )
                  ) {
                    VStack(alignment: .leading, spacing: 2) {
                      Text(verbatim: item.label)
                        .font(.system(size: 13, weight: .medium))
                      Text(verbatim: item.id)
                        .font(.caption.monospaced())
                        .foregroundStyle(Ink.sub)
                      if item.isBlocked {
                        Text(verbatim: "受阻：" + item.blocked)
                          .font(.caption)
                          .foregroundStyle(Ink.warning)
                      }
                    }
                  }
                  .toggleStyle(.checkbox)
                  .disabled(item.isBlocked || management.cleanupBusy)
                }
              }
              .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 260)
          }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
      } else {
        Text("请先点击「生成清理清单」获取当前对象列表与摘要指纹。")
          .font(.callout)
          .foregroundStyle(Ink.sub)
      }

      HStack {
        Button(isDone ? "关闭" : "取消") { dismiss() }
          .buttonStyle(QuietButton())
          .keyboardShortcut(.cancelAction)
          .disabled(management.cleanupBusy)
        Spacer()
        if management.cleanupBusy {
          ProgressView().controlSize(.small)
        }
        if !isDone {
          Button(plan == nil ? "生成清理清单" : "重新生成清单") {
            selectedIds.removeAll()
            management.planCleanup(model, botId: bot.id, action: action)
          }
          .buttonStyle(QuietButton(hot: true))
          .disabled(!model.online || management.cleanupBusy || !bot.isRemoved)
          if let plan {
            Button(action.label + "所选项…", role: action == .restore ? nil : .destructive) {
              confirm = true
            }
            .buttonStyle(QuietButton(prominent: true))
            .disabled(!model.online || management.cleanupBusy || chosenItems.isEmpty)
            .confirmationDialog(
              "确认" + action.label + "所选对象？",
              isPresented: $confirm,
              titleVisibility: .visible
            ) {
              Button("确认" + action.label + " \(chosenItems.count) 项", role: action == .restore ? nil : .destructive) {
                management.confirmCleanup(
                  model,
                  botId: bot.id,
                  digest: plan.digest,
                  selected: chosenItems.map(\.id)
                )
              }
              Button("取消", role: .cancel) {}
            } message: {
              let names = chosenItems.map(\.label).joined(separator: "、")
              Text(verbatim: action.detail + "\nBot：\(bot["name"].or(bot.id))\n摘要：\(plan.digest)\n已选（\(chosenItems.count) 项）：\(names)")
            }
          }
        }
      }
    }
    .padding(20)
    .frame(width: 520)
    .interactiveDismissDisabled(management.cleanupBusy)
    .onChange(of: management.cleanupPlan?.digest) { _, _ in
      selectedIds.removeAll()
    }
    .onAppear {
      selectedIds.removeAll()
      if management.cleanupPlan?.botId != bot.id {
        management.clearCleanup()
      }
    }
    .onDisappear {
      management.clearCleanup(for: bot.id)
    }
  }
}
