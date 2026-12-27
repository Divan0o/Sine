import AppKit
import SwiftUI

struct BotAppearanceChoice: View {
  @Binding var waveform: String
  @Binding var color: String

  static let waveforms: [(id: String, title: String)] = [
    ("sine", "正弦"),
    ("noise", "噪声"),
    ("sawtooth", "锯齿"),
    ("square", "方波"),
  ]

  static func tone(for colorID: String) -> Color {
    let normalized = colorID.uppercased()
    return StudioInk.swatches.first { $0.id == normalized }?.tone ?? StudioInk.accent
  }

  private var normalizedColor: String { color.uppercased() }
  private var tint: Color { Self.tone(for: color) }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      VStack(alignment: .leading, spacing: 6) {
        Text("波形").font(.callout.weight(.medium)).foregroundStyle(Ink.sub)
        HStack(spacing: 8) {
          ForEach(Self.waveforms, id: \.id) { item in
            let selected = waveform == item.id
            Button {
              waveform = item.id
            } label: {
              VStack(spacing: 5) {
                ScopeView(waveform: item.id, tint: tint, animate: false)
                  .frame(width: 40, height: 18)
                Text(item.title)
                  .font(.caption)
                  .foregroundStyle(selected ? Ink.text : Ink.sub)
              }
              .frame(maxWidth: .infinity)
              .padding(.vertical, 8)
              .background(
                selected ? tint.opacity(0.14) : Ink.chip,
                in: RoundedRectangle(cornerRadius: 8)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 8)
                  .stroke(selected ? tint : Ink.border.opacity(0.6), lineWidth: selected ? 1.5 : 1)
              )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(item.title + "波形")
            .accessibilityAddTraits(selected ? .isSelected : [])
          }
        }
      }

      VStack(alignment: .leading, spacing: 6) {
        Text("标识颜色").font(.callout.weight(.medium)).foregroundStyle(Ink.sub)
        HStack(spacing: 10) {
          ForEach(StudioInk.swatches, id: \.id) { swatch in
            let selected = normalizedColor == swatch.id
            Button {
              color = swatch.id
            } label: {
              Circle()
                .fill(swatch.tone)
                .frame(width: 24, height: 24)
                .overlay {
                  if selected {
                    Image(systemName: "checkmark")
                      .font(.system(size: 11, weight: .bold))
                      .foregroundStyle(Ink.inverse)
                  }
                }
                .padding(3)
                .overlay(
                  Circle()
                    .stroke(selected ? swatch.tone : .clear, lineWidth: 1.5)
                )
            }
            .buttonStyle(.plain)
            .help(swatch.id)
            .accessibilityLabel("颜色 " + swatch.id)
            .accessibilityAddTraits(selected ? .isSelected : [])
          }
          Spacer(minLength: 0)
        }
      }
    }
  }
}

enum BotChoice {
  static let providers = ["codex", "antigravity"]
  static let maxNameLength = 60
  static func validName(_ value: String) -> Bool {
    let name = value.trimmed
    return !name.isEmpty && name.utf16.count <= maxNameLength
  }
}

struct BotCreation: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  @Environment(\.dismiss) private var dismiss

  @SineState private var role = "standard"
  @SineState private var name = ""
  @SineState private var provider = ""
  @SineState private var selectedModel = ""
  @SineState private var waveform = "sine"
  @SineState private var color = ""
  @SineState private var lastPayload: CreatePayload?
  @SineState private var requestKey = ""
  @SineState private var didStartCreating = false


  private struct CreatePayload: Equatable {
    let role: String
    let name: String
    let provider: String
    let model: String
    let waveform: String
    let color: String
  }

  private var trimmedName: String { name.trimmed }
  private var nameTooLong: Bool { trimmedName.utf16.count > BotChoice.maxNameLength }
  private var normalizedColor: String { color.uppercased() }
  private var tint: Color { BotAppearanceChoice.tone(for: normalizedColor) }
  private var isWorking: Bool { bots.busy }

  private var connectedProviders: [String] {
    BotChoice.providers.filter { !availableModels(for: $0).isEmpty }
  }

  private func availableModels(for member: String) -> [String] {
    guard BotChoice.providers.contains(member) else { return [] }
    var seen = Set<String>()
    var result: [String] = []
    for item in model.models where item["member"] == member {
      let exact = item["model"]
      if !exact.isEmpty && seen.insert(exact).inserted {
        result.append(exact)
      }
    }
    return result
  }

  private func providerLabel(_ id: String) -> String {
    Ink.letters[id] ?? (id == "codex" ? "Codex" : "Antigravity")
  }

  private func providerIcon(_ id: String) -> NSImage? {
    id == "codex" ? LocalIcons.codex : id == "antigravity" ? LocalIcons.agy : nil
  }

  private var currentModelOptions: [String] {
    availableModels(for: provider)
  }

  private var providerUnavailable: Bool {
    !provider.isEmpty && !connectedProviders.contains(provider)
  }

  private var modelUnavailable: Bool {
    !selectedModel.isEmpty && !currentModelOptions.contains(selectedModel)
  }

  private var canCreate: Bool {
    model.online
      && !model.isAwaitingReconnectState
      && !isWorking
      && !trimmedName.isEmpty
      && !nameTooLong
      && !provider.isEmpty
      && !selectedModel.isEmpty
      && currentModelOptions.contains(selectedModel)
      && BotAppearanceChoice.waveforms.contains { $0.id == waveform }
      && StudioInk.swatches.contains { $0.id == normalizedColor }
  }

  private func pickInitialColor() {
    guard color.isEmpty else { return }
    let used = Set(
      bots.bots
        .filter { $0["status"] != "archived" }
        .map { $0.synth["color"].uppercased() }
    )
    color =
      StudioInk.swatches.first { !used.contains($0.id) }?.id
      ?? StudioInk.swatches.first?.id
      ?? "#58D6AB"
  }

  private func submit() {
    guard canCreate else { return }
    let payload = CreatePayload(
      role: role,
      name: trimmedName,
      provider: provider,
      model: selectedModel,
      waveform: waveform,
      color: normalizedColor
    )
    if lastPayload != payload || requestKey.isEmpty {
      lastPayload = payload
      requestKey = UUID().uuidString.lowercased()
    }
    bots.send(model, "workbench.create", [
      "key": requestKey,
      "role": payload.role,
      "name": payload.name,
      "provider": payload.provider,
      "model": payload.model,
      "waveform": payload.waveform,
      "color": payload.color,
    ])
  }

  var body: some View {
    ScrollView {
      VStack(spacing: 0) {
        Spacer(minLength: 16)
        panel
        Spacer(minLength: 16)
      }
      .frame(maxWidth: .infinity)
      .padding(.horizontal, 24)
    }
    .background(Ink.sidebar)
    .foregroundStyle(Ink.text)
    .font(.system(size: 13))
    .tint(StudioInk.accent)
    .interactiveDismissDisabled(bots.busy)
    .onAppear {
      pickInitialColor()
      bots.send(model,"workbench.info",["botId":""])
      if connectedProviders.isEmpty && model.online { model.send("models") }
    }
    .onChange(of:model.online) { _,connected in
      if !connected { selectedModel = ""; provider = "" }
    }
    .onChange(of: provider) { oldValue, newValue in
      if oldValue != newValue {
        selectedModel = ""
      }
    }
    .onChange(of: bots.busy) { wasCreating, isCreating in
      if isCreating {
        didStartCreating = true
      } else if wasCreating && didStartCreating {
        didStartCreating = false
        if bots.issue.isEmpty && model.online && !model.isAwaitingReconnectState {
          dismiss()
        }
      }
    }
  }

  private var panel: some View {
    VStack(alignment: .leading, spacing: 18) {
      header
      previewTrack
      if !bots.bots.isEmpty {
        Menu("以现有 Bot 为模板 · 只复制波形与颜色") {
          ForEach(bots.bots,id: \.id) { item in
            Button(item["name"]) {
              waveform = item.synth["waveform"]
              color = item.synth["color"]
            }
          }
        }.help("不复制模型、权限、连线或待审批内容")
      }
      nameSection
      routeSection
      Picker("角色", selection: $role) {
        Text("普通 Bot").tag("standard")
        Text("Worker").tag("worker")
      }.pickerStyle(.segmented)
      Text(role == "worker" ? "只接收其他 Bot 的委派与授权表单。角色和模型创建后锁定。" : "可直接对话、委派任务。角色和模型创建后锁定。")
        .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      BotAppearanceChoice(waveform: $waveform, color: $color)
        .disabled(isWorking)
      statusNotice
      actionBar
    }
    .padding(24)
    .frame(maxWidth: 496)
    .background(Ink.page, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .stroke(Ink.border, lineWidth: 1)
    )
  }

  private var header: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text("新建 Bot").font(.title2.weight(.semibold))
      Text(verbatim:"创建后不能更换来源或模型。初始只读，自动触发关闭。")
      Text(verbatim:"专属目录 · " + (bots.info.id.isEmpty ? bots.info["root"].or("~/Documents/Sine/bots") : "正在核验"))
        .font(.caption).lineLimit(1).truncationMode(.middle)
        .foregroundStyle(Ink.sub)
    }
  }

  private var previewTrack: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 9) {
        ScopeView(waveform: waveform, tint: tint, animate: false)
          .frame(width: 34, height: 18)
          .padding(5)
          .background(tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
        Circle().fill(tint).frame(width: 7, height: 7)
        VStack(alignment: .leading, spacing: 2) {
          Text(verbatim: trimmedName.isEmpty ? "未命名 Bot" : trimmedName)
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(trimmedName.isEmpty ? Ink.sub : Ink.text)
            .lineLimit(1)
          if !provider.isEmpty {
            HStack(spacing: 4) {
              if let icon = providerIcon(provider) {
                Image(nsImage: icon).renderingMode(.original).resizable().frame(width: 12, height: 12)
              }
              Text(verbatim: providerLabel(provider) + " · " + (selectedModel.isEmpty ? "未选择模型" : selectedModel))
                .font(StudioInk.label)
                .foregroundStyle(modelUnavailable || selectedModel.isEmpty ? Ink.warning : Ink.sub)
                .lineLimit(1)
                .truncationMode(.middle)
            }
          }
        }
        Spacer(minLength: 8)
        Text(BotGate.read.title)
          .font(.system(size: 11, weight: .semibold, design: .monospaced))
          .foregroundStyle(Ink.sub)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(Ink.chip, in: RoundedRectangle(cornerRadius: 5))
      }
      .padding(11)
      .background(Ink.page, in: RoundedRectangle(cornerRadius: 10))
      .overlay(RoundedRectangle(cornerRadius: 10).stroke(tint, lineWidth: 1.5))

      HStack(spacing: 10) {
        Text(BotGate.read.detail).font(.caption).foregroundStyle(Ink.sub)
        Spacer(minLength: 8)
        LockedDelivery().foregroundStyle(Ink.sub)
      }
    }
  }

  private var nameSection: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text("名称").font(.callout.weight(.medium)).foregroundStyle(Ink.sub)
        Spacer()
        Text("\(trimmedName.utf16.count)/\(BotChoice.maxNameLength)")
          .font(.caption.monospacedDigit())
          .foregroundStyle(nameTooLong ? Ink.warning : Ink.sub)
      }
      TextField("输入 Bot 名称", text: $name)
        .sineField()
        .disabled(isWorking)
      if nameTooLong {
        Text("名称超出长度限制。表情等符号可能占多个位置。")
          .font(.caption)
          .foregroundStyle(Ink.warning)
      }
    }
  }

  private var routeSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        Text("来源与模型").font(.callout.weight(.medium)).foregroundStyle(Ink.sub)
        Spacer()
        Text("创建后不能更换来源或模型")
          .font(.caption)
          .foregroundStyle(Ink.warning)
      }

      if connectedProviders.isEmpty {
        VStack(alignment: .leading, spacing: 10) {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "link.badge.plus").foregroundStyle(Ink.warning)
            Text("暂未连接 Codex 或 Antigravity，无法创建 Bot。请先在设置中完成连接并同步可用模型。")
              .foregroundStyle(Ink.sub)
              .fixedSize(horizontal: false, vertical: true)
          }
          Button {
            dismiss()
            bots.settingsPage = "模型连接"
          } label: {
            Label("前往连接设置", systemImage: "arrow.right.circle")
          }
          .buttonStyle(QuietButton(hot: true, pad: 10))
          .disabled(bots.busy)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Ink.chip, in: RoundedRectangle(cornerRadius: 10))
      } else {
        VStack(alignment: .leading, spacing: 10) {
          HStack {
            Text("来源").frame(width: 44, alignment: .leading).foregroundStyle(Ink.sub)
            Picker("来源", selection: $provider) {
              Text("请选择来源").tag("")
              ForEach(connectedProviders, id: \.self) { id in
                Text(providerLabel(id)).tag(id)
              }
              if providerUnavailable {
                Text(providerLabel(provider) + "（未连接）").tag(provider)
              }
            }
            .labelsHidden()
            .pickerStyle(.menu)
            .frame(maxWidth: .infinity, alignment: .leading)
            .disabled(isWorking)
          }

          HStack {
            Text("模型").frame(width: 44, alignment: .leading).foregroundStyle(Ink.sub)
            Picker("模型", selection: $selectedModel) {
              Text(provider.isEmpty ? "请先选择来源" : "请选择模型").tag("")
              ForEach(currentModelOptions, id: \.self) { exact in
                Text(verbatim: exact).tag(exact)
              }
              if modelUnavailable {
                Text(verbatim: selectedModel + "（不可用）").tag(selectedModel)
              }
            }
            .labelsHidden()
            .pickerStyle(.menu)
            .frame(maxWidth: .infinity, alignment: .leading)
            .disabled(isWorking || provider.isEmpty)
          }

          if providerUnavailable || modelUnavailable {
            HStack(spacing: 8) {
              Text("所选来源或模型当前不可用，请重新选择或前往连接设置。")
                .font(.caption)
                .foregroundStyle(Ink.warning)
              Spacer(minLength: 0)
              Button("连接设置") {
                dismiss()
                bots.settingsPage = "模型连接"
              }
              .buttonStyle(.plain)
              .font(.caption.weight(.medium))
              .foregroundStyle(Ink.text)
              .disabled(bots.busy)
            }
          }
        }
        .padding(12)
        .background(Ink.chip, in: RoundedRectangle(cornerRadius: 10))
      }
    }
  }

  @ViewBuilder private var statusNotice: some View {
    if !model.online {
      HStack(spacing: 8) {
        Image(systemName: "wifi.slash")
        Text("连接已中断，暂时无法创建 Bot。")
      }
      .font(.callout)
      .foregroundStyle(Ink.warning)
    } else if !bots.issue.isEmpty {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Image(systemName: "exclamationmark.circle")
        Text(verbatim: bots.issue).textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      }
      .font(.callout)
      .foregroundStyle(Ink.warning)
      .padding(10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Ink.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 9))
    }
  }

  private var actionBar: some View {
    HStack {
      Button("取消") { dismiss() }
        .buttonStyle(QuietButton(pad: 14))
        .keyboardShortcut(.cancelAction)
        .disabled(bots.busy)
      Spacer()
      Button {
        submit()
      } label: {
        HStack(spacing: 6) {
          if bots.busy {
            ProgressView().controlSize(.small)
          }
          Text(bots.busy ? "正在创建…" : "创建 Bot")
        }
      }
      .buttonStyle(QuietButton(prominent: true, pad: 16))
      .keyboardShortcut(.defaultAction)
      .disabled(!canCreate)
    }
    .padding(.top, 4)
  }
}
