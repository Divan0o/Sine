import AppKit
import SwiftUI

extension Workbench {
  @objc func showKnowledge() {
    guard window.attachedSheet == nil else { return }
    reveal()
    let panel = NSPanel(
      contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: true)
    panel.title = "本地知识库"
    panel.titleVisibility = .hidden
    panel.titlebarAppearsTransparent = true
    panel.isReleasedWhenClosed = false
    let available = window.screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1100, height: 800)
    let conversation = session.state.id
    let view = KnowledgeReader(
      file: session.libraryFile,
      size: CGSize(width: min(920, available.width - 52), height: min(620, available.height - 112)),
      append: { [weak self, weak panel] excerpt in
        guard let self, let panel, self.window.attachedSheet === panel else { return false }
        return self.session.appendCitation(excerpt, room: conversation)
      },
      onLibraryChange: { [weak self] next in
        self?.session.handleLibraryChange(next)
      },
      onLibraryError: { [weak self] in
        self?.session.verifyArchiveLibrary()
      },
      close: { [weak self, weak panel] in
        if let panel { self?.window.endSheet(panel) }
      })
    panel.contentViewController = NSHostingController(rootView: view)
    window.beginSheet(panel)
  }
}

private struct LibraryRequest: Equatable {
  let id = UUID()
  var folder: URL?
}

private struct SearchKey: Equatable {
  let id: UUID?
  let query: String
  let offset: Int
  let change: Int
}

private struct PageKey: Hashable {
  let id: UUID?
  let path: String
  let page: Int
  let change: Int
}

// Explicitly use the property wrapper on Command Line Tools installations
// that ship the SwiftUI module but do not include SwiftUI's macro plug-in.
private typealias ReaderState<Value> = SwiftUI.State<Value>

private struct KnowledgeReader: View {
  let file: URL
  let size: CGSize
  let append: (String) -> Bool
  var onLibraryChange: ((KnowledgeStore?) -> Void)? = nil
  var onLibraryError: (() -> Void)? = nil
  let close: () -> Void
  @ReaderState private var range = NSRange(location: 0, length: 0)
  @ReaderState private var adding = false
  @ReaderState private var store: KnowledgeStore?
  @ReaderState private var request = LibraryRequest()
  @ReaderState private var connecting = true
  @ReaderState private var waitingForFolder: UUID?
  @ReaderState private var unavailable = false
  @ReaderState private var query = ""
  @ReaderState private var offset = 0
  @ReaderState private var revision = 0
  @ReaderState private var result: NoteResults?
  @ReaderState private var hit: NoteMatch?
  @ReaderState private var page = 1
  @ReaderState private var section: NotePage?
  @ReaderState private var loading = false
  @ReaderState private var reading = false
  @ReaderState private var disconnect = false
  @ReaderState private var explaining = false
  @ReaderState private var error = ""
  @ReaderState private var connectError = ""
  @ReaderState private var notice = ""
  @FocusState private var editing: Bool
  private let tint = Ink.green
  private let limit = 12
  private var searchKey: SearchKey {
    SearchKey(id: connecting ? nil : store?.id, query: query, offset: offset, change: revision)
  }
  private var pageKey: PageKey {
    PageKey(id: connecting ? nil : store?.id, path: hit?.path ?? "", page: page, change: revision)
  }

  private func copy(_ text: String, _ message: String) {
    let board = NSPasteboard.general
    board.clearContents()
    notice = board.setString(text, forType: .string) ? message : "无法写入剪贴板"
  }

  private func copyConfig() {
    let config = [
      "mcpServers": [
        "divano-knowledge": [
          "command": DeskPaths.resources.appendingPathComponent("deskctl").path,
          "args": ["kb", "mcp"],
        ] as [String: Any]
      ]
    ]
    if let data = try? JSONSerialization.data(
      withJSONObject: config, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    {
      copy(String(decoding: data, as: UTF8.self), "已复制配置。仅在你信任的客户端中使用。")
      explaining = false
    }
  }

  private func refresh(_ current: KnowledgeStore?) {
    unavailable = false
    loading = false
    reading = false
    query = ""
    offset = 0
    error = ""
    connectError = ""
    notice = ""
    hit = nil
    section = nil
    result = nil
    revision += 1
    store = current
    editing = current != nil
  }

  private func selectFolder() {
    let picker = NSOpenPanel()
    picker.canChooseDirectories = true
    picker.canChooseFiles = false
    picker.allowsMultipleSelection = false
    picker.resolvesAliases = false
    picker.title = "选择 Markdown 知识库"
    picker.message = "可读取所选目录内的 Markdown 笔记。跳过隐藏项、配置、附件、画布和链接。新接入的知识库客户端也可读取这些笔记。"
    picker.prompt = "连接此目录"
    guard picker.runModal() == .OK, let folder = picker.url else { return }
    connectError = ""
    connecting = true
    request = LibraryRequest(folder: folder)
  }

  private func connect(_ key: LibraryRequest) async {
    do {
      let next = try await KnowledgeStore.connect(file: file, folder: key.folder)
      guard !Task.isCancelled, key == request else { return }
      connecting = false
      onLibraryChange?(next)
      refresh(next)
    } catch {
      guard !Task.isCancelled, key == request else { return }
      connecting = false
      if key.folder == nil {
        unavailable = true
        onLibraryChange?(nil)
      } else {
        onLibraryError?()
      }
      self.connectError =
        key.folder == nil
        ? "无法读取原目录。请检查文件夹权限，或重新选择笔记目录。"
        : store == nil
          ? "连接失败。请选取有读取权限的笔记目录，避开隐藏目录和链接。"
          : "更换目录失败，已保留当前知识库。请检查权限，避开隐藏目录和链接。"
    }
  }

  private func find(_ key: SearchKey) async {
    guard let store, key.id == store.id else { return }
    loading = true
    defer { if key == searchKey { loading = false } }
    do {
      if !key.query.isEmpty { try await Task.sleep(for: .milliseconds(230)) }
      try Task.checkCancellation()
      let response = try await store.authorized(file: file) {
        try store.search(query: key.query, offset: key.offset, limit: 12)
      }
      guard !Task.isCancelled, key == searchKey else { return }
      result = response
      error = ""
      if key.offset > 0 && response.results.isEmpty { offset = 0 }
    } catch {
      guard !Task.isCancelled, key == searchKey else { return }
      result = nil
      onLibraryError?()
      self.error = "搜索失败。请确认目录仍然可读，或重新选择知识库。"
    }
  }

  private func readPage(_ key: PageKey) async {
    guard let store, key.id == store.id, !key.path.isEmpty else { return }
    reading = true
    range = NSRange(location: 0, length: 0)
    section = nil
    notice = ""
    defer { if key == pageKey { reading = false } }
    do {
      let note = try await store.authorized(file: file) {
        try store.read(path: key.path, page: key.page)
      }
      guard !Task.isCancelled, key == pageKey else { return }
      section = note
      error = ""
    } catch {
      guard !Task.isCancelled, key == pageKey else { return }
      onLibraryError?()
      self.error = "这页已不可读。请刷新结果后再试。"
    }
  }

  private func quote(_ note: NotePage) {
    guard let store, let excerpt = note.citation(range), !adding else { return }
    let key = pageKey
    adding = true
    Task { @MainActor in
      defer { adding = false }
      do {
        let current = try await store.authorized(file: file) {
          try store.read(path: key.path, page: key.page)
        }
        guard !Task.isCancelled, key == pageKey, current.text == note.text,
          current.startLine == note.startLine, current.citation(range) == excerpt,
          append(excerpt)
        else { throw NoteError.invalid }
        close()
      } catch {
        self.error = "笔记、选区或对话已有变化，或草稿过长。请重新核对。"
      }
    }
  }

  private var header: some View {
    HStack(spacing: 12) {
      Image(systemName: "books.vertical").font(.system(size: 21, weight: .medium)).foregroundStyle(
        tint
      )
      .frame(width: 42, height: 42).background(
        tint.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 8) {
          Text("本地知识库").font(.title2.bold())
          Text("只读").font(.caption.weight(.medium)).foregroundStyle(tint).padding(.horizontal, 7)
            .padding(.vertical, 3).background(tint.opacity(0.1), in: Capsule())
        }
        Text(verbatim: connecting ? "正在连接…" : store?.name ?? "尚未连接").font(.subheadline)
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
      Spacer()
      if store != nil && !connecting {
        Button("接入助手…") { explaining.toggle() }
          .popover(isPresented: $explaining, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 12) {
              Label("独立的只读 MCP", systemImage: "lock.shield").font(.headline)
              Text("配置仅含启动命令。接入后，客户端可搜索、读取库内所有符合条件的笔记，并可能将内容发给模型。请只交给信任的客户端。")
              Text("这里不会自动注册或发送。维护助手没有笔记权限。切换目录后需重新连接。").foregroundStyle(.secondary)
              Button("复制只读 MCP 配置", action: copyConfig)
            }.frame(width: 310, alignment: .leading).padding(18)
          }
        Menu {
          Button("选择其他文件夹…", action: selectFolder)
          Button("断开知识库…", role: .destructive) { disconnect = true }
        } label: {
          Image(systemName: "ellipsis.circle")
        }
        .menuStyle(.borderlessButton).fixedSize().accessibilityLabel("知识库设置")
      }
    }.padding(.horizontal, 22).padding(.bottom, 16).padding(.top, 6)
  }

  private func item(_ note: NoteMatch) -> some View {
    let selected = hit?.id == note.id
    return Button {
      hit = note
      page = note.page
      editing = false
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          Image(systemName: "doc.text").foregroundStyle(selected ? tint : Color.secondary)
          Text(verbatim: note.title).font(.body.weight(.medium)).lineLimit(1)
          Spacer(minLength: 2)
          if !note.snippet.isEmpty {
            Text("第 \(note.line) 行").font(.caption).foregroundStyle(.secondary)
          }
        }
        Text(verbatim: note.path).font(.caption).foregroundStyle(.secondary).lineLimit(1)
          .truncationMode(.middle)
        if !note.snippet.isEmpty {
          Text(verbatim: note.snippet).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
        }
      }.frame(maxWidth: .infinity, alignment: .leading).padding(10)
        .background(
          selected ? tint.opacity(0.11) : Color.clear, in: RoundedRectangle(cornerRadius: 9)
        )
        .contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityAddTraits(selected ? [.isSelected] : [])
  }

  private var list: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
        TextField("搜索笔记，空格分隔关键词", text: $query)
          .textFieldStyle(.plain).focused($editing)
          .onChange(of: query) { _, newValue in
            if newValue.utf16.count > 128 {
              var shortened = newValue.prefix(128)
              while shortened.utf16.count > 128 { shortened.removeLast() }
              query = String(shortened)
              return
            }
            offset = 0
            result = nil
            hit = nil
            section = nil
            notice = ""
            connectError = ""
          }
        if !query.isEmpty {
          Button {
            query = ""
          } label: {
            Image(systemName: "xmark.circle.fill")
          }
          .buttonStyle(.plain).foregroundStyle(.secondary).accessibilityLabel("清空搜索")
        }
      }.padding(.horizontal, 10).padding(.vertical, 9)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 9))
        .overlay(RoundedRectangle(cornerRadius: 9).stroke(Color.secondary.opacity(0.2))).padding(14)
      HStack {
        Text(loading ? "正在查找…" : (query.isEmpty ? "最近修改" : "搜索结果")).font(
          .subheadline.weight(.medium))
        if let result { Text("· \(result.total) 篇").font(.subheadline).foregroundStyle(.secondary) }
        Spacer()
        Button {
          hit = nil
          section = nil
          connectError = ""
          revision += 1
        } label: {
          Image(systemName: "arrow.clockwise")
        }
        .buttonStyle(.plain).help("重新读取本地文件").accessibilityLabel("刷新笔记")
      }.padding(.horizontal, 18).padding(.bottom, 9)
      if let result, !result.results.isEmpty {
        ScrollView {
          LazyVStack(spacing: 2) { ForEach(result.results) { item($0) } }.padding(.horizontal, 8)
        }.id(searchKey.offset).frame(maxHeight: .infinity)
      } else {
        VStack(spacing: 10) {
          if loading {
            ProgressView().controlSize(.small)
          } else {
            Text(query.isEmpty ? "没有可读的 Markdown 笔记" : "没有找到匹配的笔记").foregroundStyle(.secondary)
          }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      if let result, result.total > limit {
        Divider()
        HStack {
          Button {
            offset = max(0, offset - limit)
          } label: {
            Image(systemName: "chevron.left")
          }
          .disabled(offset == 0 || loading).accessibilityLabel("上一组结果")
          Spacer()
          Text("\(offset+1) – \(min(offset+limit,result.total)) / \(result.total)")
            .font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
          Spacer()
          Button {
            offset += limit
          } label: {
            Image(systemName: "chevron.right")
          }
          .disabled(offset + limit >= result.total || loading).accessibilityLabel("下一组结果")
        }.padding(.vertical, 10).padding(.horizontal, 14)
      }
    }.frame(width: min(330, size.width * 0.37)).background(
      Color(nsColor: .controlBackgroundColor).opacity(0.48))
  }

  @ViewBuilder private var preview: some View {
    if let note = section {
      VStack(alignment: .leading, spacing: 0) {
        HStack {
          VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: hit?.title ?? note.path).font(.title3.weight(.semibold)).lineLimit(1)
            Text(verbatim: note.path).foregroundStyle(.secondary).lineLimit(1).truncationMode(
              .middle
            ).textSelection(.enabled)
          }
          Spacer()
          Button("复制本页与出处") {
            copy(
              note.text + "\n\n来源　" + note.path + " · 第 \(note.startLine)–\(note.endLine) 行",
              "已复制本页与出处，可手动粘贴到草稿")
          }
        }.padding(18)
        Divider()
        NoteTextView(page: note, line: hit?.page == note.page ? hit?.line : nil, range: $range)
          .id(pageKey).frame(maxHeight: .infinity)
        HStack {
          Text(range.length > 4000 ? "最多选取 4000 字" : "选中文字和出处，加入本机草稿。")
            .font(.subheadline).foregroundStyle(.secondary)
          Spacer()
          Button("引用选段") { quote(note) }.buttonStyle(QuietButton(prominent: true))
            .disabled(adding || reading || note.citation(range) == nil)
        }.padding(.horizontal, 18).padding(.vertical, 8)
        Divider()
        HStack {
          Text("第 \(note.startLine)–\(note.endLine) 行").foregroundStyle(.secondary)
          Spacer()
          Button("上一页") { page -= 1 }.disabled(note.page <= 1 || reading)
          Text("\(note.page) / \(note.pages)").monospacedDigit()
          Button("下一页") { page += 1 }.disabled(note.page >= note.pages || reading)
        }.padding(.horizontal, 18).padding(.vertical, 10)
      }
    } else if reading && hit != nil {
      ProgressView("正在打开笔记").frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      VStack(spacing: 13) {
        Image(systemName: "doc.text.magnifyingglass").font(.system(size: 33)).foregroundStyle(tint)
        Text("选择左侧笔记预览").font(.headline)
        Text("按标题或正文搜索，点击结果会打开命中的那一页。\n选中文字后点「引用选段」，确认发送前可编辑。")
          .foregroundStyle(.secondary).multilineTextAlignment(.center).lineSpacing(4)
      }.padding(20).frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      if !connectError.isEmpty {
        HStack(spacing: 8) {
          Image(systemName: "exclamationmark.triangle").foregroundStyle(.secondary)
          Text(verbatim: connectError).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
          Spacer()
          Button {
            connectError = ""
          } label: {
            Image(systemName: "xmark.circle.fill")
          }
          .buttonStyle(.plain).foregroundStyle(.secondary)
          .help("关闭提示").accessibilityLabel("关闭提示")
        }.padding(.horizontal, 20).padding(.vertical, 9)
          .background(Color(nsColor: .controlBackgroundColor).opacity(0.65))
        Divider()
      }
      if connecting {
        VStack(spacing: 14) {
          if waitingForFolder == request.id {
            Image(systemName: "folder.badge.questionmark").font(.system(size: 35)).foregroundStyle(
              tint)
            Text("还在等待文件夹访问").font(.title2.weight(.semibold))
            Text("请查看 Mac 上的权限提示，或手动选择笔记文件夹。\n取消选择会保留原来的知识库。")
              .font(.body).multilineTextAlignment(.center).foregroundStyle(.secondary).lineSpacing(
                5)
            Button("选择笔记文件夹…", action: selectFolder).buttonStyle(QuietButton(prominent: true))
              .controlSize(.large)
          } else {
            ProgressView().controlSize(.small)
            Text("正在检查笔记目录").font(.title3.weight(.semibold))
          }
          Text("等待时可以点「完成」返回工作台。").foregroundStyle(.secondary)
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
          // Leave the original request alive. A late system decision can still succeed.
          // Changing the folder invalidates it through the existing request identity check.
          .task(id: request.id) { [id = request.id] in
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            guard !Task.isCancelled, connecting, id == request.id else { return }
            waitingForFolder = id
          }
      } else if store == nil {
        VStack(spacing: 14) {
          Image(systemName: "folder.badge.plus").font(.system(size: 38)).foregroundStyle(tint)
          Text("选择本机 Markdown 文件夹").font(.title3.weight(.semibold))
          Text("在本机搜索和预览，跳过隐藏项、配置、附件和画布。\n只保存目录授权信息，不修改笔记。").multilineTextAlignment(.center)
            .lineSpacing(4).foregroundStyle(.secondary)
          HStack(spacing: 12) {
            if unavailable {
              Button("断开知识库…", role: .destructive) { disconnect = true }
              Button("重试") {
                connectError = ""
                error = ""
                connecting = true
                request = LibraryRequest()
              }
            }
            Button("选择笔记文件夹…", action: selectFolder).buttonStyle(QuietButton(prominent: true))
          }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        HStack(spacing: 0) {
          list
          Divider()
          preview
        }
      }
      Divider()
      HStack(spacing: 8) {
        Image(systemName: error.isEmpty ? "lock" : "exclamationmark.triangle").foregroundStyle(
          .secondary)
        Text(
          verbatim: !error.isEmpty
            ? error
            : !notice.isEmpty
              ? notice : result?.partial == true ? "部分笔记过大或无法读取，结果可能不完整。" : "仅在本机预览，不自动加入对话。"
        ).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
        Spacer()
        Button("完成", action: close).keyboardShortcut(.cancelAction).disabled(adding)
      }.padding(.horizontal, 20).padding(.vertical, 13)
    }.frame(width: size.width, height: size.height).tint(tint)
      .background(Color(nsColor: .windowBackgroundColor))
      .task(id: request) { await connect(request) }
      .task(id: searchKey) { await find(searchKey) }
      .task(id: pageKey) { await readPage(pageKey) }
      .alert("断开本地知识库？", isPresented: $disconnect) {
        Button("取消", role: .cancel) {}
        Button("断开", role: .destructive) {
          if unlink(file.path) == 0 || errno == ENOENT {
            onLibraryChange?(nil)
            refresh(nil)
          } else {
            error = "无法断开，请检查目录权限。"
          }
        }
      } message: {
        Text("会清除本机的目录授权，原笔记不会删除。已接入的知识库客户端将无法继续读取。")
      }
  }
}
