import AppKit
import SwiftUI

struct QuotaReading {
  let account: SineItem
  let family: String
  let group: SineItem
  let weekly: SineItem?
  let hours: SineItem?
  let stale: Bool
  let now: Date
  init(_ row: SineItem, model: String, now: Date = Date()) {
    account = row
    self.now = now
    let groups = row.items("groups")
    let current = model.lowercased()
    // Family identifiers come from quotaSummary. Labels are for display only.
    let chosen: String
    if row.id == "codex" {
      chosen = "account"
    } else if current.contains("claude") || current.contains("gpt") {
      chosen = "thirdParty"
    } else if current.contains("gemini") {
      chosen = "gemini"
    } else if current.isEmpty {
      chosen = groups.first(where: { $0.id == "gemini" })?.id ?? groups.first?.id ?? ""
    } else {
      chosen = "other"
    }
    let picked = groups.first { $0.id == chosen } ?? SineItem()
    family = picked["name"]
    group = picked
    let windows = picked.items("windows")
    weekly = windows.first { $0["period"] == "每周" }
    hours = windows.first { $0["period"] == "5 小时" }
    stale =
      !row["status"].isEmpty || row.number("checkedAt") <= 0
      || (now.timeIntervalSince1970 * 1000).rounded() - row.number("checkedAt").rounded() >= 900_000
  }
  // Keep the dial tied to the active model. Only the detail picker may select another group.
  func detailGroup(_ selection: String) -> SineItem {
    let groups = account.items("groups")
    return groups.first { $0.id == selection && !selection.isEmpty }
      ?? (group.empty ? groups.first ?? SineItem() : group)
  }
  func fraction(_ slot: SineItem?) -> Double? {
    guard !stale, let value = slot, !value.flag("expired"), value.raw["remaining"] != nil,
      value.number("reset") == 0 || value.date("reset") > now
    else { return nil }
    return max(0, min(1, value.number("remaining") / 100))
  }
  func caption(_ row: SineItem) -> String { fraction(row) == nil ? "待刷新" : row["value"] }
  var visible: String {
    let a = account["name"] + " " + family
    if group.empty { return a + " " + account["status"].or("暂无本组数据") }
    return a + " "
      + group.items("windows").map { $0["period"] + "剩余 " + caption($0) }.joined(separator: "，")
  }
}

@MainActor enum LocalIcons {
  static let codex: NSImage? = {
    for path in [
      "/Applications/Codex.app",
      "/Applications/ChatGPT.app/Contents/Resources/icon-codex-light.png",
    ] {
      if path.hasSuffix(".app") && FileManager.default.fileExists(atPath: path) {
        return NSWorkspace.shared.icon(forFile: path)
      }
      if let image = NSImage(contentsOfFile: path) { return image }
    }
    return nil
  }()
  static let agy: NSImage? = {
    let path = "/Applications/Antigravity.app"
    guard FileManager.default.fileExists(atPath: path) else { return nil }
    return NSWorkspace.shared.icon(forFile: path)
  }()
  static let gemini: NSImage? = {
    for path in ["/Applications/Gemini.app", NSHomeDirectory() + "/Applications/Gemini.app"] {
      if FileManager.default.fileExists(atPath: path) { return NSWorkspace.shared.icon(forFile: path) }
    }
    return nil
  }()
  static let brand: NSImage? = {
    let asset = "apps/web/dist/desk.svg"
    if let image = NSImage(contentsOf: DeskPaths.resources.appendingPathComponent(asset)) {
      return image
    }
    #if SINE_CHECKS
      // Standalone QA binaries resolve the exact SVG copied by stage.mjs.
      let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
      return NSImage(contentsOf: root.appendingPathComponent("apps/web/public/desk.svg"))
    #else
      return NSApp.applicationIconImage
    #endif
  }()
}

struct QuotaDial: View {
  let read: QuotaReading
  var body: some View {
    ZStack {
      if read.weekly != nil || read.hours == nil {
        arc(read.fraction(read.weekly), color: Ink.green, diameter: read.hours == nil ? 36 : 32)
      }
      if read.hours != nil { arc(read.fraction(read.hours), color: Ink.shortMeter, diameter: 41) }
      if let image = read.account.id == "codex" ? LocalIcons.codex : LocalIcons.agy {
        Image(nsImage: image).resizable().aspectRatio(contentMode: .fit).frame(
          width: 24, height: 24)
      } else {
        Image(systemName: read.account.id == "codex" ? "terminal" : "triangle").font(
          .system(size: 14, weight: .bold))
      }
    }.frame(width: 46, height: 46).accessibilityElement(children: .ignore).accessibilityLabel(
      read.visible)
  }
  private func arc(_ ratio: Double?, color: Color, diameter: CGFloat) -> some View {
    ZStack {
      if let ratio {
        Circle().stroke(color.opacity(0.16), lineWidth: 2.8)
        if ratio > 0 {
          Circle().trim(from: 0, to: ratio)
            .stroke(color, style: StrokeStyle(lineWidth: 2.8, lineCap: .round)).rotationEffect(
              .degrees(-90))
        }
      } else {
        Circle().stroke(
          Ink.sub.opacity(0.53),
          style: StrokeStyle(lineWidth: 2.1, lineCap: .round, dash: [2.4, 4]))
      }
    }.frame(width: diameter, height: diameter)
  }
}
struct QuotaButton: View {
  @ObservedObject var model: SineSession
  let account: SineItem
  @SineState private var open = false
  @SineState private var groupID = ""
  @SineState private var refreshing = false
  private var current: String {
    if model.model["member"] == account.id { return model.model["model"] }
    return model.models.first { $0["member"] == account.id && $0.flag("recommended") }?["model"]
      ?? model.models.first { $0["member"] == account.id }?["model"] ?? ""
  }
  var body: some View {
    TimelineView(.periodic(from: .now, by: 15)) { ctx in
      let read = QuotaReading(account, model: current, now: ctx.date)
      Button {
        groupID = read.group.id
        open = true
      } label: {
        QuotaDial(read: read)
      }
      .buttonStyle(.plain).help(read.visible)
      .accessibilityLabel(account["name"] + " 剩余额度").accessibilityValue(read.visible)
      .popover(isPresented: $open, arrowEdge: .top) {
        VStack(alignment: .leading, spacing: 14) {
          HStack {
            Text(account["name"]).font(.system(size: 18, weight: .semibold))
            Spacer()
            SineGlyph("arrow.clockwise", refreshing ? "正在刷新" : "刷新额度") {
              refreshing = true
              model.send("refreshQuota", ["member": account.id])
              DispatchQueue.main.asyncAfter(deadline: .now() + 2) { refreshing = false }
            }.disabled(refreshing || !model.online || !account.flag("enabled"))
          }
          let group = read.detailGroup(groupID)
          if account.items("groups").count > 1 {
            Picker("模型组", selection: Binding(get: { group.id }, set: { groupID = $0 })) {
              ForEach(account.items("groups")) { g in Text(g["name"]).tag(g.id) }
            }.labelsHidden().pickerStyle(.segmented)
          } else if !group["name"].isEmpty {
            Text(group["name"]).foregroundStyle(Ink.sub)
          }
          if group.empty { Text(account["status"].or("当前模型组暂无额度数据")).foregroundStyle(Ink.sub) }
          ForEach(group.items("windows")) { w in
            VStack(alignment: .leading, spacing: 4) {
              HStack {
                Circle().fill(
                  w["period"] == "5 小时" ? Ink.shortMeter : w["period"] == "每周" ? Ink.green : Ink.sub
                ).frame(width: 9, height: 9)
                Text(w["period"] + "剩余")
                Spacer()
                Text(read.caption(w)).monospacedDigit().fontWeight(.semibold)
              }
              if w.number("reset") > 0 {
                Text("重置 " + w.date("reset").formatted(.dateTime.month().day().hour().minute()))
                  .font(.system(size: 13)).foregroundStyle(Ink.sub)
              }
            }
          }
          if account.number("checkedAt") > 0 {
            Text(
              "更新于 " + account.date("checkedAt").formatted(.dateTime.month().day().hour().minute())
            )
            .font(.system(size: 13)).foregroundStyle(Ink.sub)
          }
          Divider()
          Toggle(
            "读取订阅额度",
            isOn: Binding(
              get: { account.flag("enabled") },
              set: { newValue in
                model.send("quota", ["member": account.id, "enabled": newValue])
              })
          ).toggleStyle(.switch)
        }.font(.system(size: 15)).padding(19).frame(width: 276)
      }
    }.frame(width: 47, height: 48)
  }
}
extension SineItem { var rawName: String { self["name"] } }
