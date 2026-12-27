import SwiftUI
import AppKit

/// Only the local operator can supply a checkout. Model output is never interpreted as a path.
struct WorkerPatchButton: View {
  @ObservedObject var model: SineSession
  @ObservedObject var bots: BotSlice
  let jobId: String
  @SineState private var show = false
  @SineState private var repo: URL?
  @SineState private var base = ""
  @SineState private var allowed = ""
  @SineState private var check = "test"
  @SineState private var key = UUID().uuidString
  private var files: [String] {
    allowed.split(whereSeparator: \.isNewline).map { String($0).trimmingCharacters(in: .whitespaces) }
  }
  var body: some View {
    Button("核对补丁…") { show = true }
      .buttonStyle(QuietButton(pad: 7))
      .sheet(isPresented: $show) {
        VStack(alignment: .leading, spacing: 14) {
          Text("开发交付 · 隔离工作树").font(.headline)
          Text("只接收单份 Git 补丁。交接双方需有隔离文件权限。应用、沙箱检查和合并分别审批。项目路径不会发给模型。")
            .foregroundStyle(Ink.sub)
          Button(repo?.lastPathComponent ?? "选择项目…") {
            let p = NSOpenPanel()
            p.canChooseDirectories = true
            p.canChooseFiles = false
            p.allowsMultipleSelection = false
            if p.runModal() == .OK { repo = p.url }
          }
          TextField("基线提交完整 SHA", text: $base)
          Text("允许修改的相对文件路径，每行一个")
          TextEditor(text: $allowed).font(.body.monospaced()).frame(height: 105)
          Picker("验证", selection: $check) {
            Text("测试 · test.mjs").tag("test")
            Text("构建 · build.mjs").tag("build")
            Text("检查 · index.js").tag("lint")
          }
          HStack {
            Spacer()
            Button("取消") { show = false }.keyboardShortcut(.cancelAction)
            Button("生成差异审批") {
              guard let repo else { return }
              bots.send(model, "workbench.proposePatch", [
                "jobId":jobId, "repo":repo.path, "base":base.lowercased(),
                "allowed":files, "check":check, "key":key
              ])
              show = false
            }
            .disabled(bots.busy || repo == nil || ![40,64].contains(base.count)
                      || !base.allSatisfy(\.isHexDigit) || files.isEmpty)
          }
        }
        .padding(22).frame(width: 440)
        .onChange(of: [base, allowed, check, repo?.path ?? "", jobId]) { _,_ in key = UUID().uuidString }
      }
  }
}
