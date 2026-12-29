import CoreFoundation
import Foundation
import SwiftUI

extension SineItem {
  var cardKind: String { self["cardKind"] }
  var isManualCard: Bool { cardKind == "manual" }
  var isReceiverCard: Bool { cardKind == "receiver" }
  var isProjectCard: Bool { !self["projectId"].isEmpty }
  var isIndependentCard: Bool { isManualCard || isReceiverCard }
  var cardTitle: String { self["cardName"].or(self["name"]) }
  var cardGoal: String { self["instruction"] }

  var cardVersionInt: Int? {
    if let text = raw["cardVersion"] as? String {
      let trimmed = text.trimmed
      guard !trimmed.isEmpty, trimmed.utf8.allSatisfy({ $0 >= 48 && $0 <= 57 }),
        let parsed = Int(trimmed), parsed >= 0
      else { return nil }
      return parsed
    }
    if let num = raw["cardVersion"] as? NSNumber,
      CFGetTypeID(num) != CFBooleanGetTypeID()
    {
      let dbl = num.doubleValue
      guard dbl.isFinite, dbl >= 0, dbl == floor(dbl), dbl <= Double(Int.max) else { return nil }
      return Int(dbl)
    }
    return nil
  }

  var isBlankCard: Bool {
    self["status"] == "waiting" && self["latestJobId"].isEmpty && self["cardLatest"].isEmpty
  }

  var isBlankManualCard: Bool {
    isManualCard && isBlankCard && !isProjectCard
  }

  var isBlankReceiverCard: Bool {
    (isReceiverCard || (cardKind.isEmpty && !isProjectCard)) && isBlankCard
  }

  var cardDisplaySummary: String {
    if isIndependentCard {
      return self["cardName"].or(self["instruction"]).or(self["message"]).or(self["prompt"]).or(self["name"])
    }
    return self["message"].or(self["prompt"]).or(self["name"])
  }
}

enum CardDraftChoice {
  static let maxLabelUTF16 = 120
  static let maxGoalUTF16 = 4096

  static func validLabel(_ raw: String, allowEmpty: Bool = false) -> Bool {
    let trimmed = raw.trimmed
    if trimmed.isEmpty { return allowEmpty }
    return trimmed.utf16.count <= maxLabelUTF16
  }

  static func validGoal(_ raw: String) -> Bool {
    raw.trimmed.utf16.count <= maxGoalUTF16
  }

  static func isEligibleBot(_ bot: SineItem) -> Bool {
    !bot.isRemoved && bot["status"] == "active" && !isDisabledProvider(bot)
  }

  static func creationTitle(_ bot: SineItem) -> String {
    bot["role"] == "worker" ? "新建收件卡…" : "新建任务卡…"
  }

  static func creationHint(_ bot: SineItem) -> String {
    if isDisabledProvider(bot) { return "来源已停用，仅查看历史与清理" }
    if bot["status"] == "paused" { return "请先恢复 Bot 再新建任务卡" }
    return creationTitle(bot)
  }

  static func acceptsDraft(_ bot: SineItem) -> Bool {
    isEligibleBot(bot) && bot["role"] != "worker"
  }

  static func isDisabledProvider(_ bot: SineItem) -> Bool {
    !BotChoice.providers.contains(bot["provider"])
  }

  static func defaultKind(for bot: SineItem) -> String {
    bot["role"] == "worker" ? "receiver" : "manual"
  }

  static func kindLabel(_ kind: String) -> String {
    switch kind {
    case "manual": return "手动草稿卡"
    case "receiver": return "收件卡"
    default: return "任务卡"
    }
  }
}

struct TaskCardCreatorSheet: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @Environment(\.dismiss) private var dismiss

  @SineState private var selectedBotId = ""
  @SineState private var kind = "manual"
  @SineState private var label = ""
  @SineState private var goal = ""
  @SineState private var didInit = false
  @FocusState private var titleFocused: Bool

  private var selectableBots: [SineItem] {
    bots.tracks(solo: "").filter { CardDraftChoice.isEligibleBot($0) }
  }

  private var selectedBot: SineItem? {
    guard !selectedBotId.isEmpty else { return nil }
    return bots.visibleBots.first { $0.id == selectedBotId && $0["status"] != "archived" }
  }

  private var selectedDisabledProvider: Bool {
    guard let bot = selectedBot else { return false }
    return CardDraftChoice.isDisabledProvider(bot)
  }

  private var selectedPaused: Bool {
    guard let bot = selectedBot else { return false }
    return !selectedDisabledProvider && bot["status"] != "active"
  }

  private var isWorker: Bool { selectedBot?["role"] == "worker" }

  private var effectiveKind: String {
    guard let bot = selectedBot else { return "manual" }
    if bot["role"] == "worker" { return "receiver" }
    return kind == "receiver" ? "receiver" : "manual"
  }

  private var trimmedLabel: String { label.trimmed }
  private var trimmedGoal: String { goal.trimmed }
  private var labelTooLong: Bool { trimmedLabel.utf16.count > CardDraftChoice.maxLabelUTF16 }
  private var goalTooLong: Bool { trimmedGoal.utf16.count > CardDraftChoice.maxGoalUTF16 }

  private var isCreating: Bool {
    guard let bot = selectedBot else { return false }
    return bots.cardCreateBusy(bot.id)
  }

  private var canCreate: Bool {
    guard model.online, !model.isAwaitingReconnectState, !model.isAuthorizingOrConfirming,
      let bot = selectedBot, CardDraftChoice.isEligibleBot(bot), !isCreating
    else { return false }
    return CardDraftChoice.validLabel(trimmedLabel) && CardDraftChoice.validGoal(trimmedGoal)
  }

  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          trackSection
          if let bot = selectedBot, CardDraftChoice.isEligibleBot(bot) {
            kindSection(bot)
            titleSection
            goalSection
            Text("创建卡片本身不调用模型、不发送消息；对话栏若已收起将保持收起。")
              .font(.system(size: 11))
              .foregroundStyle(Ink.sub)
              .fixedSize(horizontal: false, vertical: true)
          } else if selectedDisabledProvider {
            disabledSourceSection
          } else if selectedPaused {
            pausedSection
          } else if selectableBots.isEmpty {
            noBotsSection
          } else {
            Text("请先选择目标轨道，再填写卡片标题与目标。")
              .font(.system(size: 12))
              .foregroundStyle(Ink.sub)
          }
          noticeSection
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      Divider()
      footer
    }
    .frame(width: 460)
    .frame(minHeight: 300, maxHeight: 540)
    .background(Ink.page)
    .foregroundStyle(Ink.text)
    .font(.system(size: 13))
    .tint(StudioInk.accent)
    .interactiveDismissDisabled(isCreating)
    .onAppear {
      guard !didInit else { return }
      didInit = true
      selectedBotId = bots.cardCreatorBotId
      if let bot = selectedBot {
        kind = CardDraftChoice.defaultKind(for: bot)
        if CardDraftChoice.isEligibleBot(bot) {
          DispatchQueue.main.async { titleFocused = true }
        }
      }
    }
    .onChange(of: selectedBotId) { _, _ in
      if let bot = selectedBot {
        if bot["role"] == "worker" {
          kind = "receiver"
        } else if !["manual", "receiver"].contains(kind) {
          kind = "manual"
        }
      }
    }
  }

  private var header: some View {
    HStack(spacing: 10) {
      Image(systemName: effectiveKind == "receiver" ? "tray.and.arrow.down" : "square.and.pencil")
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(selectedBot?.trackColor ?? StudioInk.accent)
      VStack(alignment: .leading, spacing: 1) {
        Text(isWorker ? "新建收件卡" : "新建任务卡")
          .font(.system(size: 15, weight: .semibold))
        Text("建卡与启动分开，可先命名并设定目标")
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
      }
      Spacer()
      if isCreating { ProgressView().controlSize(.small) }
    }
    .padding(.horizontal, 18)
    .padding(.vertical, 12)
  }

  private var trackSection: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("目标轨道")
        .font(.callout.weight(.medium))
        .foregroundStyle(Ink.sub)
      if bots.cardCreatorBotId.isEmpty || selectedBot == nil {
        Picker("目标轨道", selection: $selectedBotId) {
          Text("请选择 Bot 轨道").tag("")
          ForEach(selectableBots) { bot in
            Text(verbatim: bot["name"] + (bot["role"] == "worker" ? " · Worker" : "")).tag(bot.id)
          }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(isCreating || selectableBots.isEmpty)
        .accessibilityIdentifier("card-creator-bot-picker")
      } else if let bot = selectedBot {
        HStack(spacing: 8) {
          Circle().fill(bot.trackColor).frame(width: 8, height: 8)
          Text(verbatim: bot["name"] + (bot["role"] == "worker" ? " · Worker" : ""))
            .font(.system(size: 13, weight: .semibold))
            .lineLimit(1)
          Spacer(minLength: 4)
          Text(verbatim: [bot["provider"], bot["model"]].filter { !$0.isEmpty }.joined(separator: " · "))
            .font(StudioInk.label)
            .foregroundStyle(Ink.sub)
            .lineLimit(1)
            .truncationMode(.middle)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
      }
    }
  }

  private func kindSection(_ bot: SineItem) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text("卡片类型")
        .font(.callout.weight(.medium))
        .foregroundStyle(Ink.sub)
      if bot["role"] == "worker" {
        HStack(spacing: 6) {
          Image(systemName: "tray.and.arrow.down")
            .font(.system(size: 11.5))
            .foregroundStyle(Ink.sub)
          Text("授权收件卡 · Worker 仅支持接收委派与授权表单")
            .font(.system(size: 12))
            .foregroundStyle(Ink.sub)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
      } else {
        Picker("卡片类型", selection: $kind) {
          Text("手动草稿卡").tag("manual")
          Text("收件卡").tag("receiver")
        }
        .labelsHidden()
        .pickerStyle(.segmented)
        .disabled(isCreating)
        .accessibilityIdentifier("card-creator-kind-picker")
        Text(
          effectiveKind == "manual"
            ? "可编辑标题、目标、思考强度和附件，准备就绪后手动首次发送。"
            : "作为上游表单投递目标，创建后可连接上游并查看轮次。"
        )
        .font(.system(size: 11))
        .foregroundStyle(Ink.sub)
        .fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  private var titleSection: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text("标题")
          .font(.callout.weight(.medium))
          .foregroundStyle(Ink.sub)
        Spacer()
        Text("\(trimmedLabel.utf16.count)/\(CardDraftChoice.maxLabelUTF16)")
          .font(.caption.monospacedDigit())
          .foregroundStyle(labelTooLong ? Ink.warning : Ink.sub)
      }
      TextField("例如：梳理发布清单", text: $label)
        .sineField()
        .focused($titleFocused)
        .disabled(isCreating)
        .accessibilityIdentifier("card-creator-title")
      if labelTooLong {
        Text("标题超出 \(CardDraftChoice.maxLabelUTF16) 个 UTF-16 字符上限。")
          .font(.caption)
          .foregroundStyle(Ink.warning)
      }
    }
  }

  private var goalSection: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text("任务目标（可选）")
          .font(.callout.weight(.medium))
          .foregroundStyle(Ink.sub)
        Spacer()
        Text("\(trimmedGoal.utf16.count)/\(CardDraftChoice.maxGoalUTF16)")
          .font(.caption.monospacedDigit())
          .foregroundStyle(goalTooLong ? Ink.warning : Ink.sub)
      }
      TextField("描述预期交付、约束或上游接收说明…", text: $goal, axis: .vertical)
        .lineLimit(3...6)
        .sineField()
        .disabled(isCreating)
        .accessibilityIdentifier("card-creator-goal")
      if goalTooLong {
        Text("目标描述超出 4096 字符上限。")
          .font(.caption)
          .foregroundStyle(Ink.warning)
      }
    }
  }

  private var disabledSourceSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: "exclamationmark.triangle")
          .foregroundStyle(Ink.warning)
        Text("此轨道来源已停用，仅支持查看历史与清理，不能新建任务卡。")
          .font(.system(size: 12))
          .foregroundStyle(Ink.sub)
          .fixedSize(horizontal: false, vertical: true)
      }
      HStack(spacing: 8) {
        Button("历史与清理") {
          dismiss()
          bots.settingsPage = "历史记录"
        }
        .buttonStyle(QuietButton(hot: true, pad: 10))
        if !selectableBots.isEmpty {
          Button("选择其他轨道") {
            selectedBotId = ""
          }
          .buttonStyle(QuietButton(pad: 10))
        }
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
  }

  private var pausedSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: "pause.circle")
          .foregroundStyle(Ink.warning)
        Text("此轨道已暂停，恢复后或切换至其他可用轨道即可新建任务卡。")
          .font(.system(size: 12))
          .foregroundStyle(Ink.sub)
          .fixedSize(horizontal: false, vertical: true)
      }
      if !selectableBots.isEmpty {
        Button("选择其他轨道") {
          selectedBotId = ""
        }
        .buttonStyle(QuietButton(pad: 10))
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
  }

  private var noBotsSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("当前没有可用的活跃 Bot 轨道。")
        .font(.system(size: 12))
        .foregroundStyle(Ink.sub)
      HStack(spacing: 8) {
        Button("新建 Bot") {
          dismiss()
          bots.creating = true
        }
        .buttonStyle(QuietButton(prominent: true, pad: 10))
        Button("查看历史记录") {
          dismiss()
          bots.settingsPage = "历史记录"
        }
        .buttonStyle(QuietButton(pad: 10))
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Ink.chip, in: RoundedRectangle(cornerRadius: 8))
  }

  @ViewBuilder
  private var noticeSection: some View {
    if !model.online {
      HStack(spacing: 6) {
        Image(systemName: "wifi.slash")
        Text("连接已中断，暂时无法创建卡片。输入内容已保留。")
      }
      .font(.system(size: 12))
      .foregroundStyle(Ink.warning)
    } else if !bots.cardCreatorIssue.isEmpty {
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Image(systemName: "exclamationmark.circle")
        Text(verbatim: bots.cardCreatorIssue)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      }
      .font(.system(size: 12))
      .foregroundStyle(Ink.warning)
      .padding(10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Ink.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
    }
  }

  private var footer: some View {
    HStack {
      Button("取消") { dismiss() }
        .buttonStyle(QuietButton(pad: 12))
        .keyboardShortcut(.cancelAction)
        .disabled(isCreating)
      Spacer()
      Button {
        submit()
      } label: {
        HStack(spacing: 6) {
          if isCreating { ProgressView().controlSize(.small) }
          Text(isCreating ? "正在创建…" : "创建卡片")
        }
      }
      .buttonStyle(QuietButton(prominent: true, pad: 14))
      .keyboardShortcut(.defaultAction)
      .disabled(!canCreate)
      .accessibilityIdentifier("card-creator-submit")
    }
    .padding(.horizontal, 18)
    .padding(.vertical, 12)
  }

  private func submit() {
    guard canCreate, let bot = selectedBot else { return }
    bots.createCard(
      model,
      bot: bot,
      kind: effectiveKind,
      label: trimmedLabel,
      instruction: trimmedGoal
    )
  }
}

struct TaskCardEditorSheet: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  let card: SineItem
  @Environment(\.dismiss) private var dismiss

  @SineState private var label = ""
  @SineState private var goal = ""
  @SineState private var expectedVersion: Int?
  @SineState private var didInit = false
  @FocusState private var titleFocused: Bool

  private var liveCard: SineItem? {
    bots.cachedJob(card.id)
  }

  private var liveVersion: Int? {
    liveCard?.cardVersionInt ?? card.cardVersionInt
  }

  private var versionStale: Bool {
    guard let expectedVersion, let liveVersion else { return false }
    return liveVersion != expectedVersion
  }

  private var trimmedLabel: String { label.trimmed }
  private var trimmedGoal: String { goal.trimmed }
  private var labelTooLong: Bool { trimmedLabel.utf16.count > CardDraftChoice.maxLabelUTF16 }
  private var goalTooLong: Bool { trimmedGoal.utf16.count > CardDraftChoice.maxGoalUTF16 }
  private var isSaving: Bool { bots.cardBusy(card.id) }

  private var hasChanges: Bool {
    let baseTitle = liveCard?.cardTitle ?? card.cardTitle
    let baseGoal = liveCard?.cardGoal ?? card.cardGoal
    return trimmedLabel != baseTitle.trimmed || trimmedGoal != baseGoal.trimmed
  }

  private var canSave: Bool {
    model.online
      && !model.isAwaitingReconnectState
      && !model.isAuthorizingOrConfirming
      && CardDraftChoice.isEligibleBot(bot)
      && !isSaving
      && expectedVersion != nil
      && !versionStale
      && hasChanges
      && CardDraftChoice.validLabel(trimmedLabel, allowEmpty: true)
      && CardDraftChoice.validGoal(trimmedGoal)
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        Image(systemName: card.isReceiverCard ? "tray.and.arrow.down" : "square.and.pencil")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(bot.trackColor)
        VStack(alignment: .leading, spacing: 1) {
          Text("编辑卡片标题与目标")
            .font(.system(size: 15, weight: .semibold))
          HStack(spacing: 6) {
            Text(verbatim: CardDraftChoice.kindLabel(card.cardKind))
            if let expectedVersion {
              Text(verbatim: "· v\(expectedVersion)")
                .font(StudioInk.label)
            }
          }
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
        }
        Spacer()
        if isSaving { ProgressView().controlSize(.small) }
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 12)

      Divider()

      VStack(alignment: .leading, spacing: 14) {
        VStack(alignment: .leading, spacing: 6) {
          HStack {
            Text("标题（可选）")
              .font(.callout.weight(.medium))
              .foregroundStyle(Ink.sub)
            Spacer()
            Text("\(trimmedLabel.utf16.count)/\(CardDraftChoice.maxLabelUTF16)")
              .font(.caption.monospacedDigit())
              .foregroundStyle(labelTooLong ? Ink.warning : Ink.sub)
          }
          TextField("卡片标题（可留空）", text: $label)
            .sineField()
            .focused($titleFocused)
            .disabled(isSaving)
            .accessibilityIdentifier("card-editor-title")
          if labelTooLong {
            Text("标题超出 \(CardDraftChoice.maxLabelUTF16) 个 UTF-16 字符上限。")
              .font(.caption)
              .foregroundStyle(Ink.warning)
          }
        }

        VStack(alignment: .leading, spacing: 6) {
          HStack {
            Text("任务目标（可选）")
              .font(.callout.weight(.medium))
              .foregroundStyle(Ink.sub)
            Spacer()
            Text("\(trimmedGoal.utf16.count)/\(CardDraftChoice.maxGoalUTF16)")
              .font(.caption.monospacedDigit())
              .foregroundStyle(goalTooLong ? Ink.warning : Ink.sub)
          }
          TextField("描述任务目标与约束…", text: $goal, axis: .vertical)
            .lineLimit(3...7)
            .sineField()
            .disabled(isSaving)
            .accessibilityIdentifier("card-editor-goal")
          if goalTooLong {
            Text("目标描述超出 \(CardDraftChoice.maxGoalUTF16) 字符上限。")
              .font(.caption)
              .foregroundStyle(Ink.warning)
          }
        }

        if expectedVersion == nil {
          HStack(spacing: 6) {
            Image(systemName: "exclamationmark.triangle")
            Text("当前缺少有效的卡片版本号，请刷新轨道后再编辑。")
          }
          .font(.system(size: 12))
          .foregroundStyle(Ink.warning)
        } else if versionStale, let liveVersion {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
            Text("卡片已更新至 v\(liveVersion)，请载入最新版本核对后再保存。")
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button("载入最新") {
              applyCard(liveCard ?? card)
            }
            .buttonStyle(QuietButton(pad: 6))
          }
          .font(.system(size: 12))
          .foregroundStyle(Ink.warning)
          .padding(10)
          .background(Ink.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        }

        if !bots.cardUpdateIssue.isEmpty {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "exclamationmark.circle")
            Text(verbatim: bots.cardUpdateIssue)
              .textSelection(.enabled)
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button("刷新") {
              bots.loadTrack(model, bot.id)
            }
            .buttonStyle(QuietButton(pad: 6))
            .disabled(!model.online)
          }
          .font(.system(size: 12))
          .foregroundStyle(Ink.warning)
          .padding(10)
          .background(Ink.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        }

        Text("保存标题与目标不会调用模型，也不会影响排序版本。")
          .font(.system(size: 11))
          .foregroundStyle(Ink.sub)
      }
      .padding(18)

      Divider()

      HStack {
        Button("取消") { dismiss() }
          .buttonStyle(QuietButton(pad: 12))
          .keyboardShortcut(.cancelAction)
          .disabled(isSaving)
        Spacer()
        Button {
          save()
        } label: {
          HStack(spacing: 6) {
            if isSaving { ProgressView().controlSize(.small) }
            Text(isSaving ? "正在保存…" : "保存")
          }
        }
        .buttonStyle(QuietButton(prominent: true, pad: 14))
        .keyboardShortcut(.defaultAction)
        .disabled(!canSave)
        .accessibilityIdentifier("card-editor-save")
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 12)
    }
    .frame(width: 460)
    .background(Ink.page)
    .foregroundStyle(Ink.text)
    .font(.system(size: 13))
    .tint(StudioInk.accent)
    .interactiveDismissDisabled(isSaving)
    .onAppear {
      guard !didInit else { return }
      didInit = true
      applyCard(liveCard ?? card)
      DispatchQueue.main.async { titleFocused = true }
    }
    .onChange(of: bots.cardUpdateSeq) { _, _ in
      if bots.lastUpdatedCardId == card.id {
        dismiss()
      }
    }
  }

  private func applyCard(_ source: SineItem) {
    label = source.cardTitle
    goal = source.cardGoal
    expectedVersion = source.cardVersionInt
  }

  private func save() {
    guard canSave, let expectedVersion else { return }
    bots.updateCard(
      model,
      bot: bot,
      cardId: card.id,
      cardVersion: expectedVersion,
      label: trimmedLabel,
      instruction: trimmedGoal
    )
  }
}
