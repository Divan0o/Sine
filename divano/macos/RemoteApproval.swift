import AppKit
import CoreImage.CIFilterBuiltins
import SwiftUI

// A private, short-lived presentation, never part of a room, the timeline or
// the persisted bot snapshot. Polling must not occupy an approval receipt slot.
@MainActor final class RemotePairing: ObservableObject {
  enum Command {
    case status, inspect, devices, enable, renew, revoke(String), stop

    var request: (String, DeskObject) {
      switch self {
      case .status: return ("remote.getStatus", [:])
      case .inspect: return ("remote.getStatus", ["inspect":true])
      case .devices: return ("remote.listDevices", [:])
      case .enable: return ("remote.createPairSession", ["enable":true])
      case .renew: return ("remote.createPairSession", [:])
      case .revoke(let id): return ("remote.revokeDevice", ["deviceId":id])
      case .stop: return ("remote.revokeDevice", ["all":true])
      }
    }
    var isRead: Bool {
      switch self {
      case .status, .inspect, .devices: return true
      default: return false
      }
    }
  }

  static let officialInstallURL = URL(string: "https://tailscale.com/download/mac")!
  private static let stageLabels: [String:String] = [
    "client": "客户端与签名",
    "connection": "连接与私网接口",
    "certificate": "域名与证书条件",
    "activation": "开启后核验",
  ]
  private static let statusLabels: [String:String] = [
    "passed": "已通过",
    "blocked": "阻断",
    "pending": "待开启验证",
    "unchecked": "未检查",
  ]
  private static let codeDetails: [String:String] = [
    "ready_to_enable": "客户端、连接与域名条件已通过只读检查。证书签发和接口绑定将在明确开启后验证。",
    "client_verified": "已核实官方 Tailscale 客户端位置、真实文件身份与签名。",
    "connection_verified": "已核实客户端运行在线、唯一私网 IPv4 地址和匹配 utun 接口。",
    "cert_pending_enable": "域名与 CertDomains 条件已可核实；证书签发待开启验证（签发时完整域名会进入公开证书透明度日志）。",
    "activation_pending_enable": "待明确开启后申请证书、核验辅助程序、绑定精确 utun 接口并生成配对码。",
    "stage_unchecked": "因前序阶段未通过，本阶段未检查。",
    "policy_denied": "本机管理策略不允许远程审批，未执行环境检查。",
    "unsupported_platform": "当前系统不是 macOS，无法执行本机 Tailscale 环境检查。",
    "client_missing": "未在 /Applications/Tailscale.app 找到受支持的官方客户端（不会从 PATH 查找替代程序）。",
    "client_invalid": "Tailscale 客户端路径不是安全的真实普通文件，或存在符号链接及不安全写权限。",
    "client_signature_failed": "Tailscale 客户端未通过官方开发者签名校验。",
    "client_signature_timeout": "校验 Tailscale 客户端签名超时，请复查。",
    "client_changed": "检查期间客户端文件发生变化，已中止本次检查。",
    "status_timeout": "读取 Tailscale 状态超时，请确认客户端响应正常后复查。",
    "status_failed": "无法读取 Tailscale 运行状态，请检查客户端是否正常运行。",
    "status_invalid": "Tailscale 返回的状态信息无法核实。",
    "needs_login": "Tailscale 尚未登录，请先在官方客户端完成登录。",
    "client_stopped": "Tailscale 客户端当前未运行或已断开连接。",
    "node_offline": "当前节点处于离线或失联状态，请检查网络连接。",
    "node_expired": "当前节点授权已过期，请在官方客户端重新登录。",
    "no_ipv4": "未获取到有效的 Tailscale 私网 IPv4 地址（100.64.0.0/10）。",
    "address_conflict": "检测到多个 Tailscale 私网 IPv4 地址，存在地址冲突。",
    "interface_missing": "未找到承载该私网 IPv4 地址的 utun 接口。",
    "interface_conflict": "该私网 IPv4 地址匹配多个网络接口，存在接口冲突。",
    "interface_invalid": "该私网 IPv4 地址未绑定在受支持的外部 utun 接口上。",
    "dns_missing": "未检测到有效的 MagicDNS 设备域名（*.ts.net）。",
    "cert_domain_missing": "当前域名未出现在 CertDomains 中，请检查 MagicDNS 与 HTTPS 设置。",
  ]

  static func label(forStage item: SineItem) -> String {
    item["label"].or(stageLabels[item.id] ?? item.id)
  }
  static func statusLabel(forStage item: SineItem) -> String {
    item["statusLabel"].or(statusLabels[item["status"]] ?? "未检查")
  }
  static func detail(forItem item: SineItem) -> String {
    item["detail"].or(codeDetails[item["code"]] ?? "未能完成只读环境检查，请稍后复查。")
  }
  static func blockedLabel(forPreflight item: SineItem) -> String {
    item["blockedLabel"].or(stageLabels[item["blockedStage"]] ?? "")
  }

  @Published private(set) var state = SineItem()
  @Published private(set) var issue = ""
  @Published private(set) var changing = false
  @Published private(set) var code = ""
  @Published private(set) var image: NSImage?
  @Published private(set) var inspecting = false
  @Published private(set) var preflight = SineItem()
  @Published private(set) var preflightIssue = ""
  private(set) var pending = ""
  private(set) var inspectRequest = ""
  private var inspectStartEnabled = false
  private var inspectStartOrigin = ""
  private var creating = false
  var enabled: Bool { state.flag("enabled") }
  var devices: [SineItem] { state.items("devices") }
  var expiry: Date { state.date("pairExpiresAt") }
  var formatted: String {
    [code.prefix(4), code.dropFirst(4).prefix(4), code.suffix(4)].joined(separator:"  ")
  }
  func hide() {
    code = ""
    image = nil
    creating = false
  }
  func cancelInspect(message: String = "") {
    if !inspectRequest.isEmpty || inspecting {
      inspectRequest = ""
      inspecting = false
      inspectStartEnabled = false
      inspectStartOrigin = ""
      if !message.isEmpty { preflightIssue = message }
    }
  }
  func clear() {
    hide()
    cancelInspect()
    state = SineItem()
    pending = ""
    issue = ""
    changing = false
    preflight = SineItem()
    preflightIssue = ""
  }
  func send(_ model: SineSession, _ command: Command) {
    guard model.online, !model.isAwaitingReconnectState, !model.app.pendingTerminate,
      !model.isAuthorizingOrConfirming else { return }
    if case .inspect = command {
      guard !changing, !inspecting else { return }
      let (method, fields) = command.request
      var body = fields
      inspecting = true
      preflightIssue = ""
      inspectStartEnabled = enabled
      inspectStartOrigin = state["origin"]
      inspectRequest = UUID().uuidString.lowercased()
      body["requestId"] = inspectRequest
      body["method"] = method
      if !model.send("bot", body) { clear() }
      return
    }
    guard !changing else { return }
    if command.isRead && !pending.isEmpty { return }
    if case let .revoke(id) = command, !devices.contains(where: { $0.id == id }) { return }
    if case .renew = command, !enabled { return }
    if case .enable = command, enabled { return }
    let (method, fields) = command.request
    var body = fields
    if !command.isRead {
      cancelInspect()
      changing = true
      issue = ""
      if method == "remote.createPairSession" || fields["all"] as? Bool == true { hide() }
    }
    creating = method == "remote.createPairSession"
    pending = UUID().uuidString.lowercased()
    body["requestId"] = pending
    body["method"] = method
    if !model.send("bot",body) { clear() }
  }
  func receive(_ data: SineItem, now: Date = Date()) -> Bool {
    if !inspectRequest.isEmpty, data["requestId"] == inspectRequest {
      let startedEnabled = inspectStartEnabled
      let startedOrigin = inspectStartOrigin
      inspectRequest = ""
      inspecting = false
      inspectStartEnabled = false
      inspectStartOrigin = ""
      let value = data.child("remote")
      let check = value.child("preflight")
      guard data["issue"].isEmpty, !value.empty, !check.empty else {
        preflightIssue = data["issue"].or("未能完成只读环境检查，请稍后复查。")
        return true
      }
      if enabled != startedEnabled || state["origin"] != startedOrigin
        || value.flag("enabled") != startedEnabled || value["origin"] != startedOrigin {
        preflightIssue = "网络或远程审批状态已变化，请复查。"
        return true
      }
      preflight = check
      preflightIssue = ""
      return true
    }
    guard !pending.isEmpty, data["requestId"] == pending else { return false }
    pending = ""
    changing = false
    defer { creating = false }
    let value = data.child("remote")
    guard data["issue"].isEmpty, !value.empty else {
      hide()
      issue = data["issue"].or("暂时无法核对远程审批状态。")
      return true
    }
    let previousEnabled = enabled
    let previousOrigin = state["origin"]
    let same = value["origin"] == state["origin"] && expiry == value.date("pairExpiresAt")
    var fields = value.raw
    fields.removeValue(forKey:"code")
    if value.flag("enabled") && fields["devices"] == nil && value["origin"] == state["origin"] {
      fields["devices"] = state.raw["devices"]
    }
    state = SineItem(fields)
    issue = value["notice"]
    if enabled != previousEnabled || state["origin"] != previousOrigin {
      cancelInspect(message: "网络或远程审批状态已变化，请复查。")
    }
    if !same || !enabled || expiry <= now { code = ""; image = nil }
    if creating, enabled, expiry > now, expiry.timeIntervalSince(now) <= 120, value["code"].utf8.count == 12,
      value["code"].range(of: #"^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$"#,options:.regularExpression) != nil {
      code = value["code"]
      image = Self.qr(value["origin"] + "/#pair=" + code)
    }
    return true
  }

  private static func qr(_ payload: String) -> NSImage? {
    let filter = CIFilter.qrCodeGenerator()
    filter.message = Data(payload.utf8)
    filter.correctionLevel = "M"
    guard let input = filter.outputImage else { return nil }
    let scale = CGAffineTransform(scaleX: 6, y: 6)
    let output = input.transformed(by: scale)
    let context = CIContext(options:[.cacheIntermediates:false])
    guard let cg = context.createCGImage(output, from:output.extent) else { return nil }
    return NSImage(cgImage: cg,size:output.extent.size)
  }
}

struct RemoteApprovalControl: View {
  let model: SineSession
  @ObservedObject var remote: RemotePairing
  @SineState private var confirm = false
  @SineState private var expanded = false
  @SineState private var requestEnable = false

  var body: some View {
    VStack(alignment:.leading, spacing:12) {
      HStack(spacing:10) {
        Image(systemName:"iphone.and.arrow.forward").font(.title3).foregroundStyle(Ink.green)
        VStack(alignment:.leading, spacing:3) {
          Text("远程审批").font(.headline)
          Text(remote.enabled ? "Tailscale 私网已连接" : remote.state.empty ? "正在核对本机状态" : "仅限 Tailscale 私网")
            .font(.callout).foregroundStyle(remote.enabled ? Ink.green : Ink.sub)
        }
        Spacer()
        if remote.changing { ProgressView().controlSize(.small) }
        if remote.enabled {
          Button(expanded ? "收起" : "管理设备") { expanded.toggle() }.buttonStyle(QuietButton(hot:true))
        }
        Toggle("远程审批",isOn:Binding(get:{remote.enabled},set:{desired in requestEnable = desired; confirm = true}))
          .labelsHidden().toggleStyle(.switch).disabled(remote.changing || remote.state.empty)
          .accessibilityLabel("远程审批")
      }
      if !remote.issue.isEmpty {
        Text(verbatim:remote.issue).foregroundStyle(Ink.warning).fixedSize(horizontal:false,vertical:true)
      }
      Divider()
      RemotePreflightSection(model:model, remote:remote)
      if expanded && remote.enabled {
        Divider()
        RemoteDevices(model:model, remote:remote)
      }
    }.card()
    .confirmationDialog(!requestEnable ? "关闭远程审批并断开全部设备？" : "允许手机通过 Tailscale 私网审批和派单？",
      isPresented:$confirm,titleVisibility:.visible) {
      if !requestEnable {
        Button("关闭并吊销全部设备",role:.destructive) { remote.send(model,.stop) }
      } else {
        Button("开启并生成配对码") { expanded = true; remote.send(model,.enable) }
      }
    } message: {
      Text(!requestEnable ? "当前配对码和手机授权会立即失效。" :
        "需要本机 Tailscale 客户端、MagicDNS 和 HTTPS。签发证书时设备完整域名会进入公开的证书透明度日志。请只给自己的设备扫码，手机授权有效期为 15 分钟。")
    }
    .task(id:[expanded, remote.enabled, remote.state.empty]) {
      remote.send(model, expanded ? .devices : .status)
      while !Task.isCancelled && (remote.enabled || remote.state.empty) {
        do { try await Task.sleep(for:.seconds(2)) } catch { return }
        guard NSApp.isActive else { continue }
        if remote.enabled || remote.state.empty { remote.send(model, expanded ? .devices : .status) }
      }
    }
    .onChange(of:expanded) { _,show in if !show { remote.hide() } }
    .onChange(of:remote.enabled) { _,on in if !on { expanded = false } }
    .onReceive(NotificationCenter.default.publisher(for:NSApplication.willResignActiveNotification)) { _ in remote.hide() }
    .onDisappear {
      remote.hide()
      remote.cancelInspect()
    }
  }
}

private struct RemotePreflightSection: View {
  let model: SineSession
  @ObservedObject var remote: RemotePairing

  private var preflight: SineItem { remote.preflight }
  private var blocked: Bool { preflight["status"] == "blocked" }
  private var stages: [SineItem] { preflight.items("stages") }

  private func stageSymbol(_ status: String) -> (String, Color) {
    switch status {
    case "passed": return ("checkmark.circle.fill", Ink.green)
    case "blocked": return ("xmark.octagon.fill", Ink.warning)
    case "pending": return ("clock.badge.questionmark", Ink.warning)
    default: return ("minus.circle", Ink.sub)
    }
  }

  var body: some View {
    VStack(alignment:.leading, spacing:10) {
      HStack(spacing:10) {
        VStack(alignment:.leading, spacing:2) {
          Text("Tailscale 只读环境检查").font(.subheadline.weight(.medium))
          if preflight.empty && !remote.inspecting {
            Text("仅在点击后运行限时只读检查；不会自动开启、申请证书或从 PATH 查找替代程序。")
              .font(.caption).foregroundStyle(Ink.sub).fixedSize(horizontal:false, vertical:true)
          } else if remote.inspecting {
            Text("正在只读核实客户端、私网接口与域名条件…")
              .font(.caption).foregroundStyle(Ink.sub)
          } else if blocked {
            let label = RemotePairing.blockedLabel(forPreflight: preflight)
            Text(verbatim: label.isEmpty ? "检查被本机策略阻断" : "第一处阻断：\(label)")
              .font(.caption.weight(.medium)).foregroundStyle(Ink.warning)
          } else {
            Text("前序可核实条件已通过 · 证书与接口绑定待开启验证")
              .font(.caption.weight(.medium)).foregroundStyle(Ink.green)
          }
        }
        Spacer()
        if remote.inspecting {
          ProgressView().controlSize(.small)
          Button("取消检查") { remote.cancelInspect() }.buttonStyle(QuietButton())
        } else {
          Button(preflight.empty && remote.preflightIssue.isEmpty ? "检查环境" : "复查") {
            remote.send(model, .inspect)
          }
          .buttonStyle(QuietButton(hot:true))
          .disabled(!model.online || remote.changing)
        }
      }
      if !remote.preflightIssue.isEmpty {
        Text(verbatim:remote.preflightIssue)
          .font(.callout).foregroundStyle(Ink.warning)
          .fixedSize(horizontal:false, vertical:true)
      }
      if !preflight.empty {
        if blocked {
          VStack(alignment:.leading, spacing:6) {
            Text(verbatim: RemotePairing.detail(forItem: preflight))
              .font(.callout).foregroundStyle(Ink.warning)
              .fixedSize(horizontal:false, vertical:true)
            if preflight["code"] == "client_missing" {
              Button("打开 Tailscale 官方安装入口") {
                NSWorkspace.shared.open(RemotePairing.officialInstallURL)
              }
              .buttonStyle(QuietButton(hot:true))
            }
          }
        } else {
          Text(verbatim: RemotePairing.detail(forItem: preflight))
            .font(.callout).foregroundStyle(Ink.sub)
            .fixedSize(horizontal:false, vertical:true)
        }
        VStack(alignment:.leading, spacing:8) {
          ForEach(stages) { stage in
            let (symbol, color) = stageSymbol(stage["status"])
            HStack(alignment:.top, spacing:8) {
              Image(systemName:symbol).foregroundStyle(color).frame(width:16)
              VStack(alignment:.leading, spacing:2) {
                HStack(spacing:8) {
                  Text(verbatim: RemotePairing.label(forStage: stage))
                    .font(.callout.weight(.medium))
                  Text(verbatim: RemotePairing.statusLabel(forStage: stage))
                    .font(.caption)
                    .foregroundStyle(color)
                }
                Text(verbatim: RemotePairing.detail(forItem: stage))
                  .font(.caption).foregroundStyle(Ink.sub)
                  .fixedSize(horizontal:false, vertical:true)
              }
            }
          }
        }
        Text("说明：申请 HTTPS 证书时，设备完整域名会写入公开的证书透明度日志。")
          .font(.caption).foregroundStyle(Ink.sub)
          .fixedSize(horizontal:false, vertical:true)
      }
    }
  }
}

struct RemoteDevices: View {
  let model: SineSession
  @ObservedObject var remote: RemotePairing

  var body: some View {
    VStack(alignment:.leading,spacing:12) {
      if !remote.code.isEmpty {
        TimelineView(.periodic(from:.now,by:1)) { clock in
          if remote.expiry > clock.date {
            HStack(spacing:16) {
              if let image = remote.image {
                Image(nsImage:image).interpolation(.none).resizable().frame(width:120,height:120)
                  .padding(13).background(.white,in:RoundedRectangle(cornerRadius:10))
                  .accessibilityLabel("两分钟一次性配对二维码")
              }
              VStack(alignment:.leading,spacing:8) {
                Text("用同一私网内的手机扫码").fontWeight(.medium)
                Text(verbatim:remote.formatted).font(.system(.title3,design:.monospaced).weight(.semibold))
                Text("一次有效 · 剩余 \(Int(ceil(remote.expiry.timeIntervalSince(clock.date)))) 秒")
                  .monospacedDigit().foregroundStyle(Ink.green)
                Text("也可用手机打开下方地址，手动输入配对码。").font(.callout).foregroundStyle(Ink.sub)
              }
            }.privacySensitive()
          }
        }
      }
      Text(verbatim:remote.state["origin"]).font(.callout.monospaced()).foregroundStyle(Ink.sub)
        .textSelection(.enabled).fixedSize(horizontal:false,vertical:true)
      HStack {
        Text("已配对设备 · \(remote.devices.count)").fontWeight(.medium)
        Spacer()
        Button(remote.code.isEmpty ? "生成配对码" : "更换配对码") { remote.send(model,.renew) }
          .buttonStyle(QuietButton(hot:true))
      }
      ForEach(remote.devices) { item in
        HStack {
          Image(systemName:item["name"]=="iPad" ? "ipad" : "iphone")
          VStack(alignment:.leading,spacing:2) {
            Text(verbatim:item["name"])
            Text(verbatim:"设备 " + String(item.id.prefix(6))).font(.caption.monospaced()).foregroundStyle(Ink.sub)
          }
          Spacer()
          Text(item.date("expiresAt"),style:.time).foregroundStyle(Ink.sub)
          Text("到期").foregroundStyle(Ink.sub)
          Button("吊销",role:.destructive) { remote.send(model,.revoke(item.id)) }
        }
      }
      Text("手机授权持续 15 分钟。断开私网、关闭服务或重启后需重新配对。")
        .font(.callout).foregroundStyle(Ink.sub).fixedSize(horizontal:false,vertical:true)
    }.disabled(remote.changing)
  }
}
