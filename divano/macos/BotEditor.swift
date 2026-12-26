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
          Spacer()
          if bot["status"] == "archived" {
            Button("恢复为暂停状态") { bots.setTrack(model,bot,"paused") }
          } else {
            Button("设置") { bots.editor = bot }
          }
        }
      }
    }
  }
}

private struct WorkbenchPreferences: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  @SineState private var root = ""
  @SineState private var binary = ""
  @SineState private var auth = "login"
  @SineState private var ready = false
  private func choose(directory: Bool) {
    let picker = NSOpenPanel()
    picker.canChooseFiles = !directory
    picker.canChooseDirectories = directory
    picker.allowsMultipleSelection = false
    guard picker.runModal() == .OK, let url = picker.url else { return }
    if directory { root = url.resolvingSymlinksInPath().path } else { binary = url.path }
  }
  var body: some View {
    VStack(alignment:.leading,spacing:10) {
      Text("新 Bot 的专属目录").font(.headline)
      HStack {
        TextField("~/Documents/Sine/bots",text:$root).sineField()
        Button("选取…") { choose(directory:true) }
      }
      Text("自定义目录须仅当前用户可访问。留空使用默认位置，现有 Bot 不会迁移。").foregroundStyle(Ink.sub)
      Divider()
      Text("Gemini CLI").font(.headline)
      HStack {
        TextField("自动查找官方 gemini 可执行文件",text:$binary).sineField()
        Button("选取…") { choose(directory:false) }
      }
      Picker("认证",selection:$auth) {
        Text("官方 Google 登录").tag("login")
        Text("系统钥匙串").tag("keychain")
        Text("启动环境变量").tag("environment")
      }
      Text(auth == "login" ? "请先在终端使用官方 Gemini CLI 登录。" :
        auth == "keychain" ? "在钥匙串访问中使用服务 com.divano.sine.gemini，账户 GEMINI_API_KEY。" :
        "仅从启动环境读取 GEMINI_API_KEY，不在应用内输入。").foregroundStyle(Ink.sub)
      Text("仅支持已核验的官方 npm 版 0.74.1。修改后请在对话框确认模型绑定。").font(.callout)
      HStack {
        Text(ready ? (bots.info.flag("ready") ? "已就绪 · " + bots.info["version"] : "未就绪，请检查路径和认证") : "正在检查本机配置")
        Spacer()
        Button("保存并检查") { bots.send(model,"workbench.preferences",["root":root,"binary":binary,"auth":auth]) }
          .buttonStyle(QuietButton(prominent:true)).disabled(!ready || bots.busy)
      }
    }.onAppear {
      bots.info = SineItem()
      bots.send(model,"workbench.info",["botId":""])
    }.onReceive(bots.$info) { item in
      guard item.id.isEmpty && !item.empty else { return }
      root = item["root"]
      binary = item["binary"]
      auth = item["auth"]
      ready = true
    }
  }
}

private struct BotSettings: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let current: SineItem
  @SineState private var name = ""
  @SineState private var thinking = "medium"
  @SineState private var gate = BotGate.read
  @SineState private var fanout = 4
  @SineState private var confirm = false
  @SineState private var archive = false
  var body: some View {
    VStack(alignment:.leading,spacing:12) {
      TextField("Bot 名称",text:$name).sineField()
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
      Picker("思考深度",selection:$thinking) {
        Text("低").tag("low")
        Text("中").tag("medium")
        Text("高").tag("high")
        Text("极高").tag("xhigh")
      }
      HStack {
        Button("返回") { bots.editor = nil }
        Spacer()
        Button("保存设置") { confirm = true }.buttonStyle(QuietButton(prominent:true))
          .disabled(name.trimmed.isEmpty || bots.busy)
          .confirmationDialog("确认本次授权",isPresented:$confirm,titleVisibility:.visible) {
            Button("确认保存") {
              var fields = current.trackSettings(gate:gate,thinking:thinking,fanout:fanout)
              fields["name"] = name.trimmed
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
        Spacer()
        Button("归档 Bot…") { archive = true }
          .confirmationDialog("归档会停止在途任务、撤销审批并关闭自动触发。",isPresented:$archive,titleVisibility:.visible) {
            Button("确认归档",role:.destructive) { bots.setTrack(model,current,"archived") }
          }
      }
    }.onAppear {
      name = current["name"]
      gate = current.trackGate
      fanout = max(1,current.count("fanout"))
      thinking = current["thinking_level"].or("medium")
      bots.send(model,"workbench.info",["botId":current.id])
    }
  }
}

private struct ResidentControl: View {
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
