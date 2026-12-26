import SwiftUI

// Read-only evidence. All actions, including re-approval after a conflict, stay in BotInbox.
struct ModelTrialReport: View {
  let report: SineItem
  @SineState private var selectedRound = 0
  @SineState private var selectedOutput = ""

  var body: some View {
    let rounds = report.items("rounds")
    if let r = rounds.first(where: { $0.count("round") == selectedRound }) ?? rounds.last {
      VStack(alignment: .leading, spacing: 9) {
        HStack(spacing: 8) {
          Image(systemName: "text.magnifyingglass").foregroundStyle(StudioInk.accent)
          Text("模型行为对照").font(.callout.weight(.semibold))
          Text("采用" + label(r["adopted"])).font(.caption.weight(.medium))
            .foregroundStyle(StudioInk.accent)
          Spacer()
          if report["authorizationStatus"] == "approved" {
            Label("已批准外发", systemImage: "lock.shield").font(.caption).foregroundStyle(StudioInk.sub)
          }
          if rounds.count > 1 {
            Picker(
              "对照轮次",
              selection: Binding(
                get: { r.count("round") },
                set: {
                  selectedRound = $0
                  selectedOutput = ""
                })
            ) {
              ForEach(1...rounds.count, id: \.self) { Text("第 \($0) 轮").tag($0) }
            }.pickerStyle(.segmented).labelsHidden().controlSize(.small)
          }
        }
        ScrollView {
          VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 14) {
              block("通用策略", r["general"])
              Divider()
              block("领域策略", r["domain"])
            }.padding(10).background(StudioInk.panel, in: RoundedRectangle(cornerRadius: 6))
            outputs(r)
            block("判定依据", r["rationale"])
            if r.count("round") == rounds.count {
              if !report["lesson"].isEmpty {
                Divider()
                block(report["proposalKind"].isEmpty ? "反思建议" : "改进提案", report["lesson"])
              }
              if let notice = report["summary"].split(separator: "\n").dropFirst(2).first {
                Text(verbatim: String(notice)).font(.caption).foregroundStyle(StudioInk.amber)
              }
            }
          }.font(.callout).textSelection(.enabled).padding(.trailing, 4)
        }.id(r.count("round"))
      }.padding(14)
    }
  }

  private func label(_ id: String) -> String {
    id == "combined" ? "组合" : TrialClips.label(id)
  }

  private func block(_ title: String, _ text: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(verbatim: title).font(StudioInk.label).foregroundStyle(StudioInk.sub)
      Text(verbatim: text).fixedSize(horizontal: false, vertical: true)
    }.frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder private func outputs(_ round: SineItem) -> some View {
    let variants = round.items("variants")
    if let active = variants.first(where: { $0.id == selectedOutput }) ?? variants.last {
      Picker(
        "回答原文",
        selection: Binding(
          get: { active.id }, set: { selectedOutput = $0 })
      ) {
        ForEach(variants) { v in
          Text(verbatim: v.id == "combined" ? "合成终稿" : label(v.id)).tag(v.id)
        }
      }.pickerStyle(.segmented).labelsHidden()
      Text(verbatim: active["output"]).fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading).padding(10)
        .background(StudioInk.panel, in: RoundedRectangle(cornerRadius: 6))
    }
  }
}
