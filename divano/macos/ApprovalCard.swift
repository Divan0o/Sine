import SineCards
import SwiftUI

struct InstallCard: View {
  @ObservedObject var model: SineSession
  let row: SineItem
  @SineState private var expanded = false
  var card: SineItem { row.child("localCheck") }
  var body: some View {
    VStack(alignment: .leading, spacing: 13) {
      Label("允许读取安装信息？", systemImage: "checkmark.shield")
        .font(.system(size: 18, weight: .semibold)).foregroundStyle(Ink.green)
      Text("Sine 内置检查 · " + row["name"] + " · " + card["label"] + " · " + card["project"])
        .font(.system(size: 15)).foregroundStyle(Ink.sub)
      DisclosureGroup("查看授权范围", isExpanded: $expanded) {
        VStack(alignment: .leading, spacing: 7) {
          Text("发起助手　" + row["name"] + " · " + (Ink.letters[card["member"]] ?? ""))
          Text("项目　" + card["path"]).textSelection(.enabled)
          Text("只核对 \(card["label"]) 的安装记录和系统签名。长期授权限此助手、账号、项目和目标，不包含终端命令。在设置的「项目授权」可撤销。")
        }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
      }.font(.system(size: 15)).foregroundStyle(Ink.sub)
      if card["scope"].isEmpty {
        Text("无法核对登录身份，本次只能单独授权。").foregroundStyle(Ink.warning).font(.system(size: 14))
      }
      HStack(spacing: 10) {
        if !card["scope"].isEmpty {
          Button("始终允许此检查") { choose("always") }.buttonStyle(QuietButton(prominent: true, pad: 12))
        }
        Button("仅这次") { choose("once") }.buttonStyle(QuietButton(hot: true, pad: 10))
        Button("拒绝") { choose("reject") }.buttonStyle(QuietButton())
      }.disabled(!model.online || model.locks.contains(card["token"]))
    }.frame(maxWidth: .infinity, alignment: .leading).padding(19)
      .background(Ink.page, in: RoundedRectangle(cornerRadius: 16))
      .overlay(RoundedRectangle(cornerRadius: 16).stroke(Ink.border))
  }
  func choose(_ decision: String) {
    guard model.locks.insert(card["token"]).inserted else { return }
    model.send(
      "checkDecision",
      ["id": model.state.id, "message": row.id, "token": card["token"], "decision": decision])
  }
}

struct ApprovalCard: View {
  @ObservedObject var model: SineSession
  let row, request: SineItem
  @SineState private var choices = [String: [String]]()
  @SineState private var input = [String: String]()
  var options: [SineItem] { request.items("options") }
  var questions: [SineItem] { request.items("questions") }
  var disabled: Bool {
    !model.online || !request.flag("available") || model.locks.contains(request["token"])
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Label(request["title"], systemImage: questions.isEmpty ? "shield" : "text.bubble")
          .font(.system(size: 18, weight: .semibold))
        Spacer()
        Text(Ink.letters[row["member"]] ?? "").font(.system(size: 14)).foregroundStyle(Ink.sub)
      }
      if !request["text"].isEmpty {
        Text(verbatim: request["text"]).font(
          .system(size: 15, design: questions.isEmpty ? .monospaced : .default)
        )
        .textSelection(.enabled).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading).card(Ink.page)
      }
      ForEach(questions) { question in
        VStack(alignment: .leading, spacing: 9) {
          Text(question["header"]).font(.system(size: 15, weight: .semibold)).foregroundStyle(
            Ink.sub)
          Text(question["text"]).fixedSize(horizontal: false, vertical: true)
          ForEach(question.items("options")) { option in
            Button {
              choose(question, option)
            } label: {
              HStack(alignment: .top, spacing: 8) {
                let picked = choices[question.id]?.contains(option.id) == true
                Image(
                  systemName: question.flag("multiple")
                    ? (picked ? "checkmark.square.fill" : "square")
                    : (picked ? "largecircle.fill.circle" : "circle")
                )
                .foregroundStyle(picked ? Ink.green : Ink.sub)
                VStack(alignment: .leading, spacing: 4) {
                  Text(option["label"])
                  if !option["detail"].isEmpty {
                    Text(option["detail"]).font(.system(size: 14)).foregroundStyle(Ink.sub)
                  }
                }.fixedSize(horizontal: false, vertical: true)
              }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain)
          }
          if question.flag("custom") {
            TextField(
              "写下你的回答",
              text: Binding(
                get: { input[question.id] ?? "" },
                set: { v in
                  input[question.id] = v
                  if !question.flag("multiple") && !v.trimmed.isEmpty { choices[question.id] = [] }
                }), axis: .vertical
            ).sineField()
          }
        }.disabled(disabled)
      }
      ForEach(options) { o in
        if !o["scope"].isEmpty || !o["warning"].isEmpty {
          VStack(alignment: .leading, spacing: 5) {
            if !o["scope"].isEmpty { Text(o["label"] + " · " + o["scope"]).fontWeight(.medium) }
            if !o["warning"].isEmpty { Text(verbatim: o["warning"]).foregroundStyle(Ink.warning) }
          }.textSelection(.enabled).font(.system(size: 15)).fixedSize(
            horizontal: false, vertical: true)
        }
      }
      if request.flag("retry") && request.flag("available") {
        Text("上次答复未受理，请重新核对后选择。").foregroundStyle(Ink.warning)
      }
      if request.flag("submitted") {
        Text(request.flag("confirmed") ? "服务已受理答复，等待任务更新。" : "答复送达待核实，不会自动重发。")
          .foregroundStyle(Ink.sub)
        Button("核对进度") { model.send("reconcile", ["id": model.state.id]) }
      } else if !request.flag("available") {
        Text("原请求已失效，等待服务更新。").foregroundStyle(Ink.warning)
      } else if model.locks.contains(request["token"]) {
        Text("已提交，等待服务确认…").foregroundStyle(Ink.sub)
      } else if !questions.isEmpty {
        Button("提交答复") { reply(["answers": answers]) }.buttonStyle(
          QuietButton(prominent: true, pad: 14)
        )
        .disabled(
          disabled
            || questions.contains {
              $0.flag("required") && (answers[$0.id]?.count ?? 0) < max(1, $0.count("minimum"))
            })
      } else {
        ApprovalButtons { buttons }.disabled(disabled)
      }
    }.font(.system(size: 16)).frame(maxWidth: .infinity, alignment: .leading).padding(18)
      .background(Ink.chip, in: RoundedRectangle(cornerRadius: 16))
      .overlay(RoundedRectangle(cornerRadius: 16).stroke(Ink.border))
  }
  private var buttons: some View {
    ForEach(options) { option in
      Button(option["label"]) { reply(["decision": option.id]) }
        .buttonStyle(
          QuietButton(hot: option.id.hasPrefix("accept"), prominent: option.id == "accept", pad: 11)
        )
    }
  }
  private var answers: [String: [String]] {
    var result = choices
    for (k, s) in input where !s.trimmed.isEmpty { result[k, default: []].append(s.trimmed) }
    return result
  }
  private func choose(_ q: SineItem, _ opt: SineItem) {
    if q.flag("multiple") {
      if choices[q.id]?.contains(opt.id) == true {
        choices[q.id]?.removeAll { $0 == opt.id }
      } else {
        choices[q.id, default: []].append(opt.id)
      }
    } else {
      choices[q.id] = [opt.id]
      input[q.id] = ""
    }
  }
  private func reply(_ values: DeskObject) {
    guard model.locks.insert(request["token"]).inserted else { return }
    var a = values
    a["id"] = model.state.id
    a["message"] = row.id
    a["request"] = request.id
    a["token"] = request["token"]
    model.send("response", a)
  }
}

private struct ApprovalButtons<Content: View>: View {
  @ViewBuilder let controls: () -> Content
  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 6) { controls() }.fixedSize()
      VStack(alignment: .leading, spacing: 4) { controls() }
    }
  }
}

// Only a current host ticket can construct this route. A model card has no action binding.
struct BotApprovalCard: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let ticket: SineItem
  var compact = false

  static func preview(_ ticket: SineItem) -> ReplyCard? {
    guard let card = ReplyCard.approvalPreview(ticket["card"]),
      card.title == ticket["title"], !ReplyCardView.blockedLabels(card)
    else { return nil }
    return card
  }

  var body: some View {
    let preview = Self.preview(ticket)
    let level = ticket["thinking_level"] == "default" ? "模型默认" : ticket["thinking_level"]
    VStack(alignment: .leading, spacing: compact ? 6 : 12) {
      if compact {
        HStack {
          Label(ticket["name"], systemImage:"shield").font(.callout.bold())
          Spacer()
          Button("详情") { bots.target = ticket["jobId"]; model.showBotReader("botInbox") }.buttonStyle(.plain)
        }
        Text(verbatim:ticket["title"]).font(.headline).lineLimit(1)
        ScrollView {
          VStack(alignment:.leading,spacing:5) {
            Text(verbatim:ticket["provider"] + "  " + ticket["model"] + (level.isEmpty ? "" : " · 思考 " + level) + "  " + ticket["rationale"]).foregroundStyle(Ink.sub)
            Text(verbatim:ticket["prompt"]).textSelection(.enabled)
          }.frame(maxWidth:.infinity,alignment:.leading)
        }
      } else {
      Label("需要批准 · " + ticket["name"], systemImage: "shield")
        .foregroundStyle(Ink.green)
      ReplyCardView.previewHeading(preview?.title ?? ticket["title"], scale: model.scale)
      if ticket["kind"] == "harness.authorize" {
        Label("L3 · 仅授权本次模型对照外发", systemImage: "lock.shield")
          .foregroundStyle(Ink.warning)
      } else if ticket["kind"] == "experience.append" {
        Label("实测经验 · EXPERIENCE.md", systemImage: "list.bullet.clipboard")
      } else if ticket["kind"] == "skill.draft" {
        Label("实测技能 · 仅在本机保存", systemImage: "doc.text")
      } else if ticket["kind"] == "routine.prompt" {
        Label("例程 · 仅更新提示词", systemImage: "text.append")
      } else if ticket["kind"] == "memory.append" {
        Label("本机记忆 · MEMORY.md", systemImage: "doc.text")
      } else if ticket["kind"] == "worktree.merge" || ticket["kind"] == "worktree.apply" {
        Label("本机分支 · 完整改动", systemImage: "arrow.triangle.merge")
      } else if ticket["kind"] == "sandbox.run" {
        Label("隔离工作树 · 禁止联网", systemImage: "lock")
      } else if ticket["kind"] == "handoff_escalation" {
        Label("委派提权 · 仅限本任务", systemImage: "person.2")
      } else {
        Text(verbatim: ReplyCardView.endpointSummary(
        displayName: nil, member: ticket["provider"].or("codex"), model: ticket["model"],
        route: ticket["provider"].or("codex") + ":" + ticket["model"], models: model.models))
      }
      if !level.isEmpty {
        Text(verbatim: "思考强度 · " + level)
          .font(.callout.weight(.medium))
      }
      if bots.isPaused(ticket) {
        Text("Bot 已暂停。恢复运行后才能处理此审批。").foregroundStyle(Ink.warning)
      }
      Text(verbatim: ticket["rationale"]).foregroundStyle(Ink.sub)
      Text(verbatim: ticket["prompt"]).textSelection(.enabled).card(Ink.page)
      Text("有效期至 \(ticket.date("expires").formatted(date: .omitted, time: .standard))")
        .font(.callout).foregroundStyle(Ink.sub)
      }
      if ticket.count("imageCount") > 0 {
        HStack {
          ForEach(0..<ticket.count("imageCount"), id: \.self) { index in
            Button("图 \(index + 1)") {
              bots.send(model, "workbench.previewImage", ["ticketId": ticket.id, "index": index])
            }
          }
          Text("核对净化后的图片").font(.caption)
        }
        if let item = bots.ticketImage, item["ticketId"] == ticket.id {
          TicketImagePreview(item: item).id(item["digest"])
        }
      }
      ApprovalButtons {
        Button(preview?.items.first ?? "批准一次") { bots.decide(model, ticket, "approve") }
          .buttonStyle(QuietButton(prominent: true, pad: 12))
        Button(preview?.items.last ?? "拒绝") { bots.decide(model, ticket, "reject") }
          .buttonStyle(QuietButton())
      }.disabled(!bots.isAvailable(ticket) || !model.online)
    }.frame(maxWidth: .infinity, alignment: .leading).card(Ink.chip)
  }
}

private struct TicketImagePreview: View {
  let item: SineItem
  @SineState private var image: NSImage?
  var body: some View {
    VStack {
      Text(verbatim: item["name"] + " · " + String(item["digest"].prefix(12))).font(.caption)
      if let image { Image(nsImage: image).resizable().scaledToFit().frame(maxHeight: 260) }
    }
    .task {
      let encoded = item["base64"]
      let bytes = await Task.detached { Data(base64Encoded: encoded) }.value
      if !Task.isCancelled, let bytes { image = NSImage(data: bytes) }
    }
  }
}
