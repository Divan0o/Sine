import SwiftUI

struct BotEditor: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  var body: some View {
    if let editor = bots.editor, let bot = bots.bots.first(where: { $0.id == editor.id }) {
      BotSettings(model:model,bots:bots,current:bot).id(bot.id + String(bot.count("generation")))
    } else {
      WorkbenchPreferences(model:model,bots:bots)
      Divider()
      ResidentControl(model:model,bots:bots)
      RemoteApprovalControl(model:model,remote:bots.remote)
      ForEach(bots.bots) { bot in
        HStack {
          Circle().fill(bot.trackColor).frame(width:8,height:8)
          Text(verbatim:bot["name"])
          if bot.isRemoved {
            Text("已从工作台删除").font(.caption).foregroundStyle(Ink.sub)
          } else if bot.isArchived {
            Text("已归档").font(.caption).foregroundStyle(Ink.sub)
          }
          Spacer()
          if bot.isRemoved {
            BotCleanupButton(model: model, bots: bots, bot: bot)
          } else if bot["status"] == "archived" {
            if BotChoice.providers.contains(bot["provider"]) {
              Button("恢复为暂停状态") { bots.setTrack(model,bot,"paused") }
            }
            BotRemovalButton(model: model, bots: bots, bot: bot, compact: true)
          } else {
            Button("设置") { bots.editor = bot }
            BotRemovalButton(model: model, bots: bots, bot: bot, compact: true)
          }
        }
      }
    }
  }
}

struct WorkbenchPreferences: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  @SineState private var root = ""
  @SineState private var ready = false
  private func choose() {
    let picker = NSOpenPanel()
    picker.canChooseFiles = false
    picker.canChooseDirectories = true
    picker.allowsMultipleSelection = false
    guard picker.runModal() == .OK, let url = picker.url else { return }
    root = url.resolvingSymlinksInPath().path
  }
  var body: some View {
    VStack(alignment:.leading,spacing:10) {
      Text("新 Bot 的专属目录").font(.headline)
      HStack {
        TextField("~/Documents/Sine/bots",text:$root).sineField()
        Button("选取…") { choose() }
      }
      Text("自定义目录须仅当前用户可访问。留空使用默认位置，现有 Bot 不会迁移。").foregroundStyle(Ink.sub)
      if !bots.preferenceIssue.isEmpty {
        Label(bots.preferenceIssue, systemImage:"exclamationmark.triangle").foregroundStyle(Ink.warning)
      }
      Button("保存目录") { bots.send(model,"workbench.preferences",["root":root]) }
        .buttonStyle(QuietButton(prominent:true)).disabled(!ready || bots.busy)
    }.onAppear {
      bots.info = SineItem()
      bots.send(model,"workbench.info",["botId":""])
    }.onReceive(bots.$info) { item in
      guard item.id.isEmpty && !item.empty else { return }
      root = item["root"]
      ready = true
    }
  }
}

private struct BotSettings: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let current: SineItem
  @SineState private var name = ""
  @SineState private var waveform = "sine"
  @SineState private var color = ""
  @SineState private var reconnect = false
  @SineState private var gate = BotGate.read
  @SineState private var fanout = 4
  @SineState private var confirm = false
  @SineState private var archive = false
  var body: some View {
    VStack(alignment:.leading,spacing:12) {
      HStack {
        TextField("Bot 名称",text:$name).sineField()
        Button("更名") { bots.send(model,"workbench.rename",["botId":current.id,"name":name.trimmed]) }
          .disabled(!BotChoice.validName(name) || name.trimmed == current["name"] || bots.busy)
      }
      HStack {
        Text(verbatim:current["provider"] + " · " + current["model"]).textSelection(.enabled)
        Spacer()
        Button("重新核验账号…") { reconnect = true }
          .confirmationDialog("仅核验原厂商和模型。账号变更将撤销旧授权和在途审批。",isPresented:$reconnect,titleVisibility:.visible) {
            Button("确认核验") { bots.send(model,"workbench.reconnect",current.ownerFields) }
          }
      }
      BotAppearanceChoice(waveform:$waveform, color:$color)
      Button("保存外观") {
        bots.send(model,"bots.updateUiSynth",["botId":current.id,"waveform":waveform,"color":color])
      }.disabled(bots.busy)

      if bots.info.id == current.id && !bots.info["folder"].isEmpty {
        HStack {
          Text(verbatim:bots.info["folder"]).textSelection(.enabled).font(.callout)
          Spacer()
          Button("在访达中打开") { NSWorkspace.shared.open(URL(fileURLWithPath:bots.info["folder"],isDirectory:true)) }
        }
      }
      Picker("权限级别",selection:$gate) {
        ForEach(BotGate.allCases,id:\.self) { item in Text(item.title).tag(item) }
      }
      Text(gate.detail).foregroundStyle(Ink.sub)
      LockedDelivery()
      Stepper("并发数 · 每个根任务最多委派 \(fanout) 次",value:$fanout,in:1...8)
      HStack {
        Button("返回") { bots.editor = nil }
        Spacer()
        Button("保存设置") { confirm = true }.buttonStyle(QuietButton(prominent:true))
          .disabled(name.trimmed.isEmpty || bots.busy)
          .confirmationDialog("确认本次授权",isPresented:$confirm,titleVisibility:.visible) {
            Button("确认保存") {
              let fields = current.trackSettings(gate:gate,thinking:current["thinking_level"],fanout:fanout)
              bots.send(model,"bots.update",fields)
            }
          } message: {
            Text(verbatim:gate.comparison(from:current.trackGate) + "\n" + BotGate.revokeNotice)
          }
      }
      if current["status"] == "active" {
        RoutineControls(model:model,bots:bots,bot:current)
        if current.trackGate != .read { CodeJobControl(model:model,bots:bots,bot:current) }
      }
      Divider()
      HStack {
        let paused = current["status"] == "paused"
        Button(paused ? "恢复 Bot" : "暂停 Bot") { bots.setTrack(model,current,paused ? "active" : "paused") }
          .disabled(current.isRemoved)
        Spacer()
        if current.isRemoved {
          BotCleanupButton(model: model, bots: bots, bot: current)
        } else {
          Button("归档 Bot…") { archive = true }
            .confirmationDialog("归档会停止在途任务、撤销审批并关闭自动触发。",isPresented:$archive,titleVisibility:.visible) {
              Button("确认归档",role:.destructive) { bots.setTrack(model,current,"archived") }
            }
          BotRemovalButton(model: model, bots: bots, bot: current, compact: true)
        }
      }
    }.onAppear {
      name = current["name"]
      gate = current.trackGate
      fanout = max(1,current.count("fanout"))
      waveform = current.synth["waveform"].or("sine")
      color = current.synth["color"].or(StudioInk.swatches.first?.id ?? "")
      bots.send(model,"workbench.info",["botId":current.id])
    }
  }
}

struct ResidentControl: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  @SineState private var confirm = false
  var body: some View {
    if bots.residentRepair {
      Text(bots.resident ? "登录项指向旧位置。请先停用，再用当前位置启用。" : "登录项未加载。当前服务随应用退出，可重新启用或移除旧记录。").foregroundStyle(Ink.warning)
    }
    Button(bots.resident ? "停用常驻服务…" : bots.residentRepair ? "修复登录项…" : "启用常驻服务…") { confirm = true }
      .confirmationDialog("服务会重启，请先保存工作并等待任务结束。", isPresented: $confirm, titleVisibility: .visible) {
        Button(bots.resident ? "卸载登录项，随应用退出" : "添加登录项，退出应用后继续运行") {
          bots.send(model, "daemon.setResident", ["enabled": !bots.resident])
        }
        if bots.residentRepair && !bots.resident {
          Button("移除未加载的登录项", role: .destructive) {
            bots.send(model, "daemon.setResident", ["enabled": false])
          }
        }
      }
  }
}

private struct RoutineControls: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  @SineState private var name = ""
  @SineState private var expression = "0 9 * * *"
  @SineState private var zone = TimeZone.current.identifier
  @SineState private var policy = "coalesce"
  @SineState private var skill = ""
  @SineState private var prompt = ""
  @SineState private var files = false
  private var armed: Bool { bot.count("armed") == 1 }
  var body: some View {
    Divider()
    HStack {
      Text("自动触发").font(.headline)
      Spacer()
      TrackArm(model:model,bots:bots,bot:bot)
    }
    Text("触发后仍需在 Needs You 批准。上次任务结束前不会重复排队。").foregroundStyle(Ink.sub)
    ForEach(bots.routines.filter { $0["botId"] == bot.id }) { rule in
      VStack(alignment: .leading, spacing: 6) {
        Text(verbatim: rule["name"])
        if !rule.routineNotice.isEmpty { Text(verbatim: rule.routineNotice).font(.caption).foregroundStyle(Ink.warning) }
        Text(verbatim: rule["trigger_type"] == "cron" ? rule["expression"] + " · " + rule["timezone"] : "隔离目录 · inbox")
        HStack {
          RoutineSwitch(model:model, bots:bots, bot:bot, rule:rule)
          Button("立即触发") {
            bots.send(model, "routines.triggerNow", ["id":rule.id,"key":UUID().uuidString.lowercased()])
          }.disabled(!armed || !rule.flag("enabled"))
        }
      }.card(Ink.chip)
    }
    DisclosureGroup("新增定时或文件规则") { form }
  }
  private var form: some View {
    VStack(alignment: .leading, spacing: 10) {
      TextField("任务名称", text: $name).sineField()
      if bot.trackGate != .read {
        Toggle("监听隔离目录中的 inbox", isOn: $files)
      }
      if files {
        Text("仅处理稳定的 txt 和 md 文件。审批卡会展示将发送的文件正文。")
      } else {
        TextField("五段 Cron 表达式", text: $expression).sineField()
        TextField("IANA 时区", text: $zone).sineField()
        Picker("漏跑时", selection: $policy) {
          Text("跳过").tag("skip")
          Text("合并到最近一次").tag("coalesce")
          Text("补跑最早一次").tag("run_once")
        }
      }
      Picker("技能", selection: $skill) {
        Text("不使用").tag("")
        ForEach(bots.skills.filter { $0["botId"] == bot.id }) { item in
          Text(verbatim: item["title"]).tag(item.id)
        }
      }
      TextField("任务说明", text: $prompt, axis: .vertical).sineField()
      Button("保存并启用规则") {
        bots.send(model, "routines.upsert", ["name":name,"botId":bot.id,"generation":bot.count("generation"),
          "enabled":true,"trigger_type":files ? "fsevents":"cron","expression":expression,
          "timezone":zone,"missed_run_policy":policy,"prompt":prompt,"skillId":skill])
      }.disabled(name.trimmed.isEmpty || (skill.isEmpty && prompt.trimmed.isEmpty))
    }
  }
}

private struct CodeJobControl: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  @SineState private var command = "lint"
  var body: some View {
    DisclosureGroup("独立工作树检查") {
      VStack(alignment: .leading, spacing: 8) {
        Text("选择干净的 Git 仓库。仅在独立分支内检查，产生改动后请前往 Needs You 核对。").foregroundStyle(Ink.sub)
        Picker("检查方式", selection: $command) {
          Text("静态检查 index.js").tag("lint")
          Text("运行 test.mjs").tag("test")
          Text("构建 build.mjs").tag("build")
        }
        Button("选择仓库并派发…") {
          let picker = NSOpenPanel()
          picker.canChooseFiles = false
          picker.canChooseDirectories = true
          picker.allowsMultipleSelection = false
          picker.prompt = "派发到独立工作树"
          guard picker.runModal() == .OK, let repo = picker.url?.path else { return }
          bots.send(model, "jobs.dispatchCode", ["repo":repo, "botId":bot.id, "check":command,
            "key":UUID().uuidString.lowercased()])
        }
      }
    }
  }
}
