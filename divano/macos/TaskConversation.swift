import AppKit
import SwiftUI

struct TaskConversation: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  @SineState private var rename = false
  @SineState private var name = ""
  @SineState private var selection: SineItem?
  private var job: SineItem? {
    let item = bots.jobs.first(where: { $0.id == bots.target }) ?? bots.detail?.child("job")
    return item?.id == bots.target && item?["botId"] == bot.id ? item : nil
  }
  private var previous: String {
    guard let job, job["status"] == "completed", job["trialId"].isEmpty else { return "" }
    return job.id
  }
  private var draftKey: String { bot.id + "/" + (job?.id ?? "") }
  private var draft: Binding<String> {
    let key = draftKey
    return Binding(get:{ bots.drafts[key] ?? "" },set:{ bots.drafts[key] = $0 })
  }
  var body: some View {
    VStack(spacing:0) {
      HStack {
        Circle().fill(bot.trackColor).frame(width:9,height:9)
        Button { name = bot["name"]; rename = true } label: {
          Text(verbatim:bot["name"]).font(.title3.bold()).lineLimit(1)
        }.buttonStyle(.plain).help("改名")
          .popover(isPresented:$rename) {
            HStack {
              TextField("Bot 名称",text:$name).sineField().frame(width:190)
              Button("保存") {
                var fields = config
                fields["name"] = name.trimmed
                bots.send(model,"bots.update",fields)
                rename = false
              }.disabled(name.trimmed.isEmpty || bots.busy || !model.online)
            }.padding()
          }
        if let job {
          Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(job["shortId"],forType:.string)
          } label: { Label(job["shortId"], systemImage:"doc.on.doc").font(StudioInk.label) }
            .buttonStyle(.plain).help("复制任务 ID").foregroundStyle(bot.trackColor)
        }
        Spacer()
        if job != nil { Button("新任务") { bots.choose(bot.id) } }
        SineGlyph("slider.horizontal.3","Bot 设置") { bots.editor = bot; model.show("bots") }
      }.padding(16)
      Divider()
      if let job {
        ScrollView {
          VStack(alignment:.leading,spacing:16) {
            TaskLinks(model:model,bots:bots,job:job)
            ForEach(bots.history.filter { $0.id != job.id }) { turn in
              turnView(turn)
            }
            turnView(job)
            HStack {
              Text(verbatim:BotPanel.statusLabel(job)).font(.callout.weight(.medium))
              if bots.needsAttention(job.id) {
                Button("查看并确认") { model.showBotReader("botInbox") }
              }
              if ["running","queued","needs_approval","blocked"].contains(job["status"]) && job["trialId"].isEmpty {
                Button("取消任务") { bots.send(model,"jobs.cancel",["jobId":job.id]) }
              }
            }
            if !job["artifact"].isEmpty { Text(verbatim:"产物 · " + job["artifact"]).textSelection(.enabled) }
            if !job["receipt"].isEmpty { Text(verbatim:job.receiptLabel).font(.caption) }
            if !job["trialId"].isEmpty || job.usableTrialSource(for:bot.id) {
              HStack {
                if job.usableTrialSource(for:bot.id) && bot.count("fanout") >= 4 {
                  Button("改进回答…") {
                    var fields = HarnessEngine.model.input("",jobId:job.id,adopt:"auto")
                    fields.merge(bot.ownerFields) { _,value in value }
                    fields["once"] = true
                    fields["target"] = "EXPERIENCE.md"
                    fields["mode"] = "parallel"
                    fields["k"] = 1
                    bots.send(model,"harness.startTrial",fields)
                  }.help(HarnessEngine.model.cost(1,readOnly:bot.trackGate == .read))
                }
                Button("对照记录") {
                  bots.comparing = true
                  bots.send(model,"harness.listTrials",["botId":bot.id])
                }
              }
            }
            if ["completed","failed","needs_verification"].contains(job["status"]) {
              DisclosureGroup("执行记录") { JobEvidence(model:model,bots:bots,job:job) }
            }
          }.frame(maxWidth:.infinity,alignment:.leading).padding(20)
        }.id(job.id)
      } else {
        VStack(spacing:12) {
          ScopeView(waveform:bot.synth["waveform"],tint:bot.trackColor,animate:false).frame(width:70,height:35)
          Text("开始一项任务").font(.title2.weight(.semibold))
          Text("在下方选择模型并输入目标。外发前，你可以核对全文。")
            .foregroundStyle(Ink.sub).multilineTextAlignment(.center)
          if bot["provider"] == "gemini" {
            Button("检查 Gemini CLI 设置") { bots.editor = nil; model.show("bots") }.buttonStyle(QuietButton())
          }
        }.padding().frame(maxWidth:.infinity,maxHeight:.infinity)
      }
      composer
    }.frame(maxWidth:.infinity,maxHeight:.infinity).background(Ink.page)
      .sheet(isPresented:$bots.comparing,onDismiss:{ bots.clearTrials() }) {
        HarnessSheet(model:model,bots:bots,botId:bot.id)
      }
  }
  private func turnView(_ turn: SineItem) -> some View {
    VStack(alignment:.leading,spacing:10) {
      HStack {
        Spacer(minLength:28)
        Text(verbatim:turn["message"].or(turn["prompt"])).padding(12)
          .background(Ink.chip,in:RoundedRectangle(cornerRadius:12))
      }
      Text(verbatim:turn["shortId"] + "   " + turn["provider"] + " · " + turn["model"])
        .font(StudioInk.label).foregroundStyle(Ink.sub)
      Text(verbatim:turn["reply"].or(turn["partial"])).lineSpacing(4)
    }.font(.system(size:15)).textSelection(.enabled)
  }
  private var config: DeskObject {
    bot.trackSettings(gate:bot.trackGate,thinking:bot["thinking_level"],fanout:bot.count("fanout"))
  }
  private var choices: [SineItem] {
    let google = ["gemini-3.5-flash","gemini-2.5-pro","gemini-3-flash-preview","gemini-3.1-pro-preview"]
    return google.map { SineItem(["member":"gemini","model":$0]) } +
      model.models.filter { ["codex","antigravity"].contains($0["member"]) && !$0["model"].isEmpty }
  }
  private var composer: some View {
    VStack(alignment:.leading,spacing:10) {
      let standalone = previous.isEmpty
      let paused = bot["status"] != "active"
      TextField(paused ? "Bot 已暂停" : standalone ? "输入新任务…" : "继续对话…",text:draft,axis:.vertical)
        .lineLimit(2...7).textFieldStyle(.plain).font(.system(size:15)).disabled(bots.busy || paused)
      HStack {
        if let icon = bot["provider"] == "codex" ? LocalIcons.codex : bot["provider"] == "gemini" ? LocalIcons.gemini : LocalIcons.agy {
          Image(nsImage:icon).renderingMode(.original).resizable().frame(width:16,height:16)
        }
        driverMenu
        Spacer()
        Text(standalone ? "外发必审" : "含历史摘要 · 外发必审").font(.caption).foregroundStyle(Ink.sub)
        Button {
          bots.sendTurn(model,bot:bot,previous:previous,text:draft.wrappedValue,draftKey:draftKey)
        } label: { Label("发送",systemImage:"arrow.up") }.buttonStyle(QuietButton(prominent:true))
          .disabled(!model.online || paused || bots.busy || draft.wrappedValue.trimmed.isEmpty || draft.wrappedValue.utf16.count > 4096)
      }
    }.padding(14).background(Ink.page,in:RoundedRectangle(cornerRadius:14))
      .overlay(RoundedRectangle(cornerRadius:14).stroke(Ink.sub.opacity(0.65))).padding(16)
  }
  private var driverMenu: some View {
    Menu {
      ForEach(["gemini","codex","antigravity"],id:\.self) { id in
        let options = choices.filter { $0["member"] == id }
        Menu(["gemini":"Gemini CLI","codex":"Codex","antigravity":"Antigravity"][id] ?? id) {
          if options.isEmpty { Text("暂无可核验的模型") }
          ForEach(options,id:\.routeID) { item in
            Button(item["model"]) { selection = item }
          }
        }
      }
    } label: {
      HStack {
        Text(verbatim:bot["model"]).lineLimit(1)
      }
    }.menuStyle(.borderlessButton).frame(maxWidth:190).disabled(bots.busy || !model.online)
      .confirmationDialog("确认此 Bot 的模型与当前账号",isPresented:Binding(
        get:{ selection != nil },set:{ if !$0 { selection = nil } }),titleVisibility:.visible,presenting:selection
      ) { picked in
        Button("确认绑定") {
          var fields = config
          fields["provider"] = picked["member"]
          fields["model"] = picked["model"]
          bots.send(model,"bots.update",fields)
        }
      } message: { picked in
        Text(verbatim:picked.routeID + "\n更换账号或模型会停止在途任务、撤销审批并关闭自动触发。")
      }
  }
}

private struct TaskLinks: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let job: SineItem
  private func edit(_ a:String,_ b:String,_ remove:Bool) {
    bots.send(model,"workbench.link",["upstream":a,"downstream":b,"remove":remove])
  }
  var body: some View {
    let edges = job.items("connections")
    VStack(alignment:.leading,spacing:8) {
      HStack {
        Text("任务连线").font(.headline)
        Spacer()
        if job["trialId"].isEmpty {
          Menu("连接到…") {
            let destinations = bots.jobs.filter { item in
              item.id != job.id && item["trialId"].isEmpty && item["status"] == "completed" && !edges.contains { $0.id == item.id }
            }
            if destinations.isEmpty { Text("暂无其他已完成任务") }
            ForEach(destinations) { item in
              Menu(item["shortId"] + " · " + String(item["name"].prefix(22))) {
                Button("作为上游") { edit(item.id,job.id,false) }
                if job["status"] == "completed" {
                  Button("作为下游") { edit(job.id,item.id,false) }
                }
              }
            }
          }.fixedSize().help("下游继续对话时会附带上游摘要，仍需审批")
        }
      }
      ForEach(edges) { edge in
        let input = edge.count("input") == 1
        HStack {
          Button((input ? "上游 ← " : "下游 → ") + edge["shortId"]) { bots.openClip(model,edge.id) }
          Button("断开") { edit(input ? edge.id : job.id,input ? job.id : edge.id,true) }.buttonStyle(.plain).foregroundStyle(Ink.sub)
        }
      }
      if !edges.isEmpty { Text("继续下游对话时附带上游摘要，外发前请核对。").font(.caption).foregroundStyle(Ink.sub) }
    }.disabled(bots.busy || !model.online)
  }
}
