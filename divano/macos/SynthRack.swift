import SwiftUI

struct BotAppearance: View {
  let model: SineSession
  @ObservedObject var bots: BotSlice
  let bot: SineItem
  var body: some View {
    VStack(alignment:.leading, spacing:12) {
      Text("波形").font(.headline)
      HStack {
        ForEach(["sine","square","sawtooth","noise"],id:\.self) { wave in
          Button { bots.paint(model,bot,"waveform",wave) } label: {
            ScopeView(waveform:wave,tint:bot.trackColor,animate:false).frame(width:36,height:21)
              .padding(6).background(bot.synth["waveform"] == wave ? Ink.chip : Ink.page,in:RoundedRectangle(cornerRadius:6))
          }.buttonStyle(.plain).accessibilityLabel(wave)
        }
      }
      Text("标识颜色").font(.headline)
      HStack(spacing:10) {
        ForEach(StudioInk.swatches,id:\.id) { color in
          Button { bots.paint(model,bot,"color",color.id) } label: {
            Circle().fill(color.tone).frame(width:24,height:24).overlay {
              if bot.synth["color"].uppercased() == color.id { Circle().fill(Ink.page).frame(width:9,height:9) }
            }
          }.buttonStyle(.plain).accessibilityLabel(color.id)
        }
      }
    }.padding(16).disabled(bots.busy || !model.online)
  }
}

struct RackChange {
  let fields: DeskObject
  let summary: String
  init(_ bot: SineItem, gate: BotGate? = nil, thinking: String? = nil, fanout: Int? = nil) {
    let old = bot.trackGate
    fields = bot.trackSettings(
      gate: gate ?? old, thinking: thinking ?? bot["thinking_level"],
      fanout: fanout ?? bot.count("fanout"))
    if let gate {
      summary = gate.comparison(from: old) + "\n" + BotGate.revokeNotice
    } else if let thinking {
      summary =
        "推理档位 " + bot["thinking_level"] + " → " + thinking + "。可能改变时间和用量。\n" + BotGate.revokeNotice
    } else {
      summary =
        "每个根任务的委派总预算 " + String(bot.count("fanout")) + " → " + String(fanout ?? 4) + "。\n"
        + BotGate.revokeNotice
    }
  }
}
