import SwiftUI

@MainActor
struct HarnessSheet: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let botId: String
  @Environment(\.dismiss) private var dismiss
  @SineState private var engine: HarnessEngine
  @SineState private var useJob = false
  @SineState private var jobId = ""
  @SineState private var draft = ""
  @SineState private var material = ""
  @SineState private var checksText = ""
  @SineState private var mode = "parallel"
  @SineState private var k = 1
  @SineState private var adopt = "auto"
  @SineState private var target = "EXPERIENCE.md"
  @SineState private var routineId = ""
  @SineState private var once = false
  @SineState private var selectedVariant = ""

  init(model: SineSession, bots: BotSlice, botId: String, engine: HarnessEngine = .deterministic) {
    self.model = model
    self.bots = bots
    self.botId = botId
    _engine = SineState(initialValue: engine)
  }

  private var bot: SineItem? { bots.bots.first { $0.id == botId } }
  private var botName: String {
    let n = bot?["name"].trimmed ?? ""
    return n.isEmpty ? "当前助手" : n
  }
  private var evoEnabled: Bool { (bot?.count("evo_enabled") ?? 0) > 0 }
  private var eligibleJobs: [SineItem] {
    bots.jobs.filter {
      $0["botId"] == botId && $0["status"] == "completed" && $0["actionKind"] == "provider.send"
        && !$0["reply"].trimmed.isEmpty
    }
  }
  private var eligibleRoutines: [SineItem] { bots.routines.filter { $0["botId"] == botId } }
  private var parsedChecks: [String] {
    checksText.split(whereSeparator: \.isNewline).map { String($0).trimmed }.filter { !$0.isEmpty }
  }
  private var mergedTrials: [SineItem] {
    var seen = Set<String>()
    // Only the cursor projection owns active state. Never revive a stale cancel button.
    let finished = bots.trialHistory.filter { !["queued", "running"].contains($0["status"]) }
    return (bots.trials + finished).filter {
      $0["botId"] == botId && seen.insert($0.id).inserted
    }.sorted { trialStamp($0) > trialStamp($1) }
  }
  private var selectedTrial: SineItem? {
    guard let t = bots.trial, t["botId"] == botId else { return nil }
    return t
  }
  private var botNotice: String? {
    guard let b = bot else { return "未找到所选助手" }
    if b["status"] != "active" { return "请先恢复轨道，再开始对照。" }
    let minimum = engine.workers(k)
    return b.count("fanout") < minimum ? "本次需要 \(minimum) 路预算，请先在机架调整 UNISON。" : nil
  }
  private var inputNotice: String? {
    let text = useJob ? eligibleJobs.first { $0.id == jobId }?["reply"] ?? "" : draft
    if text.utf16.count > 4096 || material.utf16.count > 4096 {
      return "目标、草稿、任务回复和材料各限 4096 个字符。"
    }
    if parsedChecks.count > 16 || parsedChecks.contains(where: { $0.utf16.count > 128 }) {
      return "关键词最多 16 条，每条限 128 个字符。"
    }
    if Set(parsedChecks).count != parsedChecks.count { return "请去掉重复的关键词。" }
    return nil
  }
  private var canStart: Bool {
    let inputOK = useJob ? eligibleJobs.contains { $0.id == jobId } : !draft.trimmed.isEmpty
    let targetOK = target != "prompt_template" || eligibleRoutines.contains { $0.id == routineId }
    return inputNotice == nil && model.online && !bots.busy && botNotice == nil
      && (evoEnabled || once)
      && inputOK && targetOK
  }

  var body: some View {
    VStack(spacing: 0) {
      headerBar
      if !bots.issue.trimmed.isEmpty {
        HStack(spacing: 6) {
          Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(StudioInk.alert)
          Text(verbatim: bots.issue).font(.caption).foregroundStyle(StudioInk.alert).lineLimit(2)
          Spacer()
        }.padding(.horizontal, 16).padding(.vertical, 6).background(StudioInk.panel)
      }
      Divider()
      HStack(spacing: 0) {
        startColumn.frame(width: 352)
        Divider()
        reportColumn.frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }.frame(width: 836, height: 604).background(StudioInk.desk).preferredColorScheme(.dark)
  }

  private var headerBar: some View {
    HStack(spacing: 10) {
      Text("EVO · HARNESS²").font(StudioInk.label).foregroundStyle(StudioInk.accent)
      Text(verbatim: botName).font(.headline).lineLimit(1)
      Spacer()
      if !model.online { Text("离线").font(.caption).foregroundStyle(StudioInk.alert) }
      Button("关闭") { dismiss() }.keyboardShortcut(.cancelAction)
    }.padding(.horizontal, 16).padding(.vertical, 10).background(StudioInk.panel)
  }

  private var startColumn: some View {
    VStack(spacing: 0) {
      ScrollView {
        VStack(alignment: .leading, spacing: 9) {
          Picker("对照引擎", selection: $engine) {
            ForEach(HarnessEngine.allCases, id: \.self) { option in
              Text(verbatim: option.name).tag(option)
            }
          }.pickerStyle(.segmented).labelsHidden()
          Text(
            engine == .model
              ? "先在 Needs You 核对并批准输入。模型只读回答，禁用工具、搜索与外网。"
              : "本机只读核对清单。通用版去重，领域版按关键词从材料原句补漏。"
          ).font(.caption).foregroundStyle(StudioInk.sub).fixedSize(
            horizontal: false, vertical: true)
          if let notice = botNotice { Text(notice).font(.caption).foregroundStyle(StudioInk.alert) }
          if bot?["tier"] == "L0_READONLY" {
            Text("当前为只读档位，仅生成对照报告。").font(.caption).foregroundStyle(StudioInk.amber)
          }
          inputSection
          editorBox("补充材料（可选）", $material, height: 48)
          editorBox("要核对的关键词（每行一条）", $checksText, height: 44)
          configSection
        }.padding(14)
      }
      Divider()
      VStack(alignment: .leading, spacing: 6) {
        if let notice = inputNotice { Text(notice).font(.caption).foregroundStyle(StudioInk.alert) }
        Label(
          engine.cost(k, readOnly: bot?["tier"] == "L0_READONLY"),
          systemImage: engine == .model ? "lock.shield" : "desktopcomputer"
        )
        .font(.caption).foregroundStyle(engine == .model ? StudioInk.amber : StudioInk.sub)
        HStack {
          if evoEnabled {
            Text("已启用 · 手动启动").font(.caption).foregroundStyle(StudioInk.accent)
          } else {
            Toggle("仅本次启用", isOn: $once).toggleStyle(.checkbox).font(.caption)
          }
          Spacer()
          Button(engine.start) { startTrial() }.buttonStyle(.borderedProminent).tint(
            StudioInk.accent
          )
          .disabled(!canStart)
        }
      }.padding(12).background(StudioInk.panel)
    }
  }

  private var inputSection: some View {
    VStack(alignment: .leading, spacing: 6) {
      Picker("输入来源", selection: $useJob) {
        Text(engine == .model ? "输入目标" : "输入草稿").tag(false)
        Text("已完成任务").tag(true)
      }.pickerStyle(.segmented).labelsHidden()
      if useJob {
        if eligibleJobs.isEmpty {
          Text("暂无可用已完成任务").font(.caption).foregroundStyle(StudioInk.sub)
        } else {
          Picker("任务", selection: $jobId) {
            Text("请选择任务").tag("")
            ForEach(eligibleJobs) { Text(verbatim: jobLabel($0)).tag($0.id) }
          }.font(.caption)
        }
      } else {
        editorBox(engine == .model ? "任务目标" : "任务草稿", $draft, height: 68)
      }
    }
  }

  private var configSection: some View {
    VStack(alignment: .leading, spacing: 7) {
      HStack(spacing: 8) {
        Picker("模式", selection: $mode) {
          Text("并行").tag("parallel")
          Text("串行").tag("sequential")
        }
        Picker("轮数", selection: $k) {
          Text("1").tag(1)
          Text("2").tag(2)
        }.help(engine == .model ? "第二轮仅沿用上一轮有证据的改进。" : "第二轮让通用版再补漏，领域版再去重。")
      }
      if engine == .deterministic {
        Picker("优先采用", selection: $adopt) {
          Text("实测择优").tag("auto")
          Text("基线").tag("reference")
          Text("通用").tag("general")
          Text("领域").tag("domain")
          Text("组合").tag("combined")
        }
      }
      if bot?["tier"] != "L0_READONLY" {
        Picker("提案类型", selection: $target) {
          Text("经验 (EXPERIENCE.md)").tag("EXPERIENCE.md")
          Text("记忆 (MEMORY.md)").tag("MEMORY.md")
          Text("技能草案").tag("skills/*.md")
          Text("例程提示词").tag("prompt_template")
        }
        if target == "prompt_template" {
          if eligibleRoutines.isEmpty {
            Text("暂无同助手例程可选").font(.caption).foregroundStyle(StudioInk.alert)
          } else {
            Picker("例程", selection: $routineId) {
              Text("请选择例程").tag("")
              ForEach(eligibleRoutines) { Text(verbatim: routineLabel($0)).tag($0.id) }
            }
          }
        }
      }
    }.font(.caption)
  }

  private var reportColumn: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text("近期报告").font(StudioInk.label).foregroundStyle(StudioInk.sub)
        Spacer()
        Button("刷新") { bots.send(model, "harness.listTrials", ["botId": botId]) }.disabled(
          !model.online || bots.busy
        ).controlSize(.small)
      }.padding(.horizontal, 14).padding(.vertical, 8)
      ScrollView {
        LazyVStack(spacing: 5) {
          if mergedTrials.isEmpty {
            Text("尚无对照记录").font(.caption).foregroundStyle(StudioInk.sub).padding(.top, 20)
          }
          ForEach(mergedTrials) { trialRow($0) }
          if !bots.nextTrial.isEmpty {
            Button("查看更早记录") {
              bots.send(model, "harness.listTrials", ["botId": botId, "beforeId": bots.nextTrial])
            }.disabled(bots.busy || !model.online)
          }
        }.padding(.horizontal, 12).padding(.bottom, 8)
      }.frame(
        height: min(selectedTrial == nil ? 186 : 110, CGFloat(max(1, mergedTrials.count)) * 38 + 8))
      Divider()
      reportDetail.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      HStack(spacing: 5) {
        if let t = selectedTrial {
          let state = bots.trials.first { $0.id == t.id } ?? t
          let pending = canReview(state)
          let stale = !pending && ["pending", "reconfirm"].contains(state["proposalStatus"])
          Image(systemName: pending ? "clock" : "info.circle")
          Text(verbatim: stale ? "请刷新核对提案状态" : state.trialPublication).font(.caption)
            .foregroundStyle(pending ? StudioInk.amber : StudioInk.sub)
          Spacer()
          if pending { inboxButton(state) }
        } else {
          Image(systemName: "info.circle")
          Text("改进提案需在 Needs You 单独审批").font(.caption)
          Spacer()
        }
      }.foregroundStyle(StudioInk.sub).padding(.horizontal, 14).padding(.vertical, 7).background(
        StudioInk.panel)
    }
  }

  private func canReview(_ t: SineItem) -> Bool {
    bots.trials.contains { $0.id == t.id && $0["rootJobId"] == t["rootJobId"] }
      && bots.tickets.contains { $0["jobId"] == t["rootJobId"] }
  }
  private func inboxButton(_ t: SineItem) -> some View {
    Button("前往 Needs You") {
      guard canReview(t), model.online, !bots.busy else { return }
      bots.comparing = false
      bots.openClip(model, t["rootJobId"])
    }.controlSize(.small).disabled(!model.online || bots.busy)
  }
  private func trialRow(_ t: SineItem) -> some View {
    let status = t["status"]
    let consent = t["authorizationStatus"] == "pending" && canReview(t)
    let info = consent ? ("待批外发", StudioInk.amber) : statusMeta(status)
    let active = status == "queued" || status == "running"
    return HStack(spacing: 8) {
      Text(verbatim: info.0).font(.caption.weight(.medium)).foregroundStyle(info.1).frame(
        width: 48, alignment: .leading)
      Text(t["engine"] == "model" ? "模型" : "离线").font(.caption)
      Text(verbatim: "\(t.count("k")) 轮").font(.caption.monospacedDigit()).foregroundStyle(
        StudioInk.sub)
      Text(verbatim: trialTime(t)).font(.caption).foregroundStyle(StudioInk.sub).lineLimit(1)
      Spacer()
      if active {
        if consent { inboxButton(t) }
        Button("取消") { bots.send(model, "harness.cancelTrial", ["trialId": t.id]) }.controlSize(
          .small
        ).disabled(!model.online || bots.busy)
      } else if status == "completed" {
        Button(selectedTrial?.id == t.id ? "查看中" : "查看") {
          selectedVariant = ""
          bots.send(model, "harness.getTrial", ["trialId": t.id])
        }
        .controlSize(.small).disabled(!model.online || bots.busy)
      }
    }.padding(.horizontal, 10).padding(.vertical, 6).background(
      selectedTrial?.id == t.id ? StudioInk.accent.opacity(0.14) : StudioInk.panel,
      in: RoundedRectangle(cornerRadius: 6))
  }

  @ViewBuilder private var reportDetail: some View {
    if let t = selectedTrial, t["engine"] == "model" {
      ModelTrialReport(report: t).id(t.id)
    } else if let t = selectedTrial {
      let variants = t.items("variants")
      let active =
        variants.first { $0.id == selectedVariant } ?? variants.first { $0.id == t["adopted"] }
        ?? variants.first
      let picked = Binding(get: { active?.id ?? "" }, set: { selectedVariant = $0 })
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          Text("对照结果").font(.caption).foregroundStyle(StudioInk.sub)
          Text(verbatim: t["adopted"].trimmed.isEmpty ? "—" : variantLabel(t["adopted"])).font(
            .caption.weight(.semibold)
          ).foregroundStyle(StudioInk.accent)
        }
        if !variants.isEmpty {
          Picker("变体预览", selection: picked) {
            ForEach(variants) { Text(verbatim: variantLabel($0.id)).tag($0.id) }
          }.pickerStyle(.segmented).labelsHidden()
        }
        ScrollView {
          VStack(alignment: .leading, spacing: 8) {
            if !t["summary"].trimmed.isEmpty {
              Text(verbatim: t["summary"]).font(.caption).textSelection(.enabled).frame(
                maxWidth: .infinity, alignment: .leading)
            }
            if let output = active?["output"] {
              Text(verbatim: output).font(.system(.caption, design: .monospaced)).textSelection(
                .enabled
              )
              .frame(maxWidth: .infinity, alignment: .leading).padding(8).background(
                StudioInk.panel, in: RoundedRectangle(cornerRadius: 6))
            }
          }
        }
      }.padding(12)
    } else if let t = mergedTrials.first(where: {
      $0["authorizationStatus"] == "pending" && canReview($0)
    }),
      let ticket = bots.tickets.first(where: {
        $0["jobId"] == t["rootJobId"] && $0["kind"] == "harness.authorize"
      })
    {
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          Label("等待外发审批", systemImage: "lock.shield").foregroundStyle(StudioInk.amber)
          Text("本次输入尚未发送。请到 Needs You 核对后决定是否批准。")
            .font(.callout).foregroundStyle(StudioInk.sub)
          Text(verbatim: ticket["prompt"]).font(.callout).textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading).padding(12)
            .background(StudioInk.panel, in: RoundedRectangle(cornerRadius: 6))
        }.padding(14)
      }
    } else {
      Text("在上方选择已完成的对照，查看检查结果和各版本原文。").font(.caption).foregroundStyle(StudioInk.sub).padding(16)
    }
  }

  private func editorBox(_ title: String, _ text: Binding<String>, height: CGFloat) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(title).font(.caption).foregroundStyle(StudioInk.sub)
      TextEditor(text: text).font(.caption).scrollContentBackground(.hidden).padding(4).frame(
        height: height
      )
      .background(StudioInk.panel, in: RoundedRectangle(cornerRadius: 6))
    }
  }

  private func startTrial() {
    guard canStart, let b = bot else { return }
    var fields = engine.input(draft, jobId: useJob ? jobId : nil, adopt: adopt)
    fields.merge([
      "botId": botId, "generation": b.count("generation"),
      "once": evoEnabled ? false : once, "mode": mode, "k": k, "target": target,
    ]) { _, value in value }
    let mat = material.trimmed
    if !mat.isEmpty { fields["material"] = material }
    let checks = parsedChecks
    if !checks.isEmpty { fields["checks"] = checks }
    if target == "prompt_template" { fields["routineId"] = routineId }
    selectedVariant = ""
    bots.send(model, "harness.startTrial", fields)
    once = false
  }

  private func trialStamp(_ t: SineItem) -> Date {
    t.number("updatedAt") > 0
      ? t.date("updatedAt") : (t.number("createdAt") > 0 ? t.date("createdAt") : .distantPast)
  }
  private func trialTime(_ t: SineItem) -> String {
    let d = trialStamp(t)
    return d == .distantPast ? "—" : d.formatted(date: .abbreviated, time: .shortened)
  }
  private func jobLabel(_ j: SineItem) -> String {
    String(j["reply"].split(whereSeparator: \.isNewline).joined(separator: " ").trimmed.prefix(34))
  }
  private func routineLabel(_ r: SineItem) -> String {
    let n = r["name"].trimmed
    return n.isEmpty ? r.id : n
  }
  private func variantLabel(_ id: String) -> String {
    ["reference": "基线", "general": "通用", "domain": "领域", "combined": "组合"][id] ?? id
  }
  private func statusMeta(_ s: String) -> (String, Color) {
    [
      "queued": ("排队中", StudioInk.amber), "running": ("运行中", StudioInk.amber),
      "completed": ("已完成", StudioInk.accent), "failed": ("已失败", StudioInk.alert),
      "cancelled": ("已取消", StudioInk.sub),
    ][s] ?? (s, StudioInk.sub)
  }
}
