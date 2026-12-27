import AppKit
import SwiftUI
import UniformTypeIdentifiers

struct DraftInput: NSViewRepresentable {
  @Binding var text: String
  let identity: String
  let placeholder: String
  let composer: WorkbenchDrafts
  let submit: () -> Void
  var onPasteFiles: (([URL]) -> Void)? = nil
  var onPasteImage: ((Data, String) -> Void)? = nil
  var onDragHover: ((Bool) -> Void)? = nil
  var onEscape: (() -> Bool)? = nil

  func makeCoordinator() -> Coordinator {
    Coordinator(parent: self, composer: composer, identity: identity)
  }

  func makeNSView(context: Context) -> DraftScrollView {
    let scrollView = DraftScrollView()
    let textView = scrollView.textView
    let coordinator = context.coordinator

    coordinator.parent = self
    coordinator.composer = composer
    coordinator.activeIdentity = identity
    coordinator.pendingSelectionRestore = true

    textView.delegate = coordinator
    textView.placeholder = placeholder
    textView.setAccessibilityPlaceholderValue(placeholder)
    textView.string = text
    textView.typingAttributes = textView.plainTypingAttributes
    coordinator.lastDisplayedEmpty = text.isEmpty
    coordinator.restoreSelection(on: textView, for: identity, text: text)
    textView.needsDisplay = true

    scrollView.onLayout = { [weak coordinator, weak textView] in
      guard let coordinator, let textView else { return }
      coordinator.handleLayout(for: textView)
    }
    textView.onCommitText = { [weak coordinator, weak textView] in
      guard let coordinator, let textView else { return }
      coordinator.handleTextChange(textView)
    }
    textView.onMarkedTextChange = { [weak coordinator, weak textView] in
      guard let coordinator, let textView else { return }
      coordinator.handleMarkedTextChange(textView)
    }
    coordinator.applyAttachmentCallbacks(to: textView)

    scrollView.updateContentHeight()
    return scrollView
  }

  func updateNSView(_ nsView: DraftScrollView, context: Context) {
    let textView = nsView.textView
    let coordinator = context.coordinator

    coordinator.parent = self
    coordinator.composer = composer
    coordinator.applyAttachmentCallbacks(to: textView)

    if textView.placeholder != placeholder {
      textView.placeholder = placeholder
      textView.setAccessibilityPlaceholderValue(placeholder)
      textView.needsDisplay = true
    }

    if coordinator.activeIdentity != identity {
      let oldIdentity = coordinator.activeIdentity
      coordinator.isSwitching = true
      defer { coordinator.isSwitching = false }

      coordinator.saveSelectionIfValid(textView, for: oldIdentity)
      textView.inputContext?.discardMarkedText()
      if textView.hasMarkedText() {
        textView.unmarkText()
      }

      coordinator.activeIdentity = identity
      let nextText = text
      textView.string = nextText
      textView.typingAttributes = textView.plainTypingAttributes
      textView.undoManager?.removeAllActions()
      coordinator.lastDisplayedEmpty = nextText.isEmpty
      textView.needsDisplay = true
      coordinator.pendingSelectionRestore = true
      coordinator.restoreSelection(on: textView, for: identity, text: nextText)
      nsView.updateContentHeight()
      return
    }

    guard !textView.hasMarkedText(), textView.string != text else { return }
    coordinator.isApplyingText = true
    defer { coordinator.isApplyingText = false }

    textView.string = text
    textView.typingAttributes = textView.plainTypingAttributes
    if text.isEmpty {
      textView.undoManager?.removeAllActions()
    }
    coordinator.lastDisplayedEmpty = text.isEmpty
    textView.needsDisplay = true
    coordinator.restoreSelection(on: textView, for: identity, text: text)
    nsView.updateContentHeight()
  }

  func sizeThatFits(
    _ proposal: ProposedViewSize,
    nsView: DraftScrollView,
    context: Context
  ) -> CGSize? {
    let width: CGFloat
    if let proposed = proposal.width, proposed.isFinite, proposed > 0 {
      width = proposed
    } else {
      width = max(nsView.bounds.width, 120)
    }
    let height = nsView.preferredHeight(forWidth: width)
    return CGSize(width: width, height: height)
  }

  static func dismantleNSView(_ nsView: DraftScrollView, coordinator: Coordinator) {
    let textView = nsView.textView
    coordinator.saveSelectionIfValid(textView, for: coordinator.activeIdentity)
    textView.delegate = nil
    nsView.onLayout = nil
    textView.onCommitText = nil
    textView.onMarkedTextChange = nil
    textView.onPasteFiles = nil
    textView.onPasteImage = nil
    textView.onDragHover = nil
  }

  @MainActor final class Coordinator: NSObject, NSTextViewDelegate {
    var parent: DraftInput
    var composer: WorkbenchDrafts
    var activeIdentity: String
    var isSwitching = false
    var isApplyingText = false
    var isRestoringSelection = false
    var pendingSelectionRestore = false
    var lastDisplayedEmpty = true

    init(parent: DraftInput, composer: WorkbenchDrafts, identity: String) {
      self.parent = parent
      self.composer = composer
      self.activeIdentity = identity
    }

    func textDidChange(_ notification: Notification) {
      guard let textView = notification.object as? NSTextView else { return }
      handleTextChange(textView)
    }

    func textViewDidChangeSelection(_ notification: Notification) {
      guard !isSwitching, !isApplyingText, !isRestoringSelection,
        let textView = notification.object as? NSTextView,
        !textView.hasMarkedText()
      else { return }
      pendingSelectionRestore = false
      let length = (textView.string as NSString).length
      composer.selections[activeIdentity] = Self.clampedRange(
        textView.selectedRange(), length: length)
    }

    func applyAttachmentCallbacks(to textView: DraftTextView) {
      if parent.onPasteFiles != nil {
        textView.onPasteFiles = { [weak self] urls in
          self?.parent.onPasteFiles?(urls)
        }
      } else {
        textView.onPasteFiles = nil
      }
      if parent.onPasteImage != nil {
        textView.onPasteImage = { [weak self] data, mime in
          self?.parent.onPasteImage?(data, mime)
        }
      } else {
        textView.onPasteImage = nil
      }
      if parent.onDragHover != nil {
        textView.onDragHover = { [weak self] hovering in
          self?.parent.onDragHover?(hovering)
        }
      } else {
        textView.onDragHover = nil
      }
    }

    func textView(_ textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
      if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
        if textView.hasMarkedText() { return false }
        return parent.onEscape?() ?? false
      }
      if commandSelector == #selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)) {
        return false
      }
      guard commandSelector == #selector(NSResponder.insertNewline(_:)) else {
        return false
      }
      if textView.hasMarkedText() {
        return false
      }
      let flags = NSApp.currentEvent?.modifierFlags.intersection(.deviceIndependentFlagsMask) ?? []
      if flags.contains(.shift) || flags.contains(.option) {
        if textView.isEditable {
          textView.insertText("\n", replacementRange: textView.selectedRange())
        }
        return true
      }
      syncTextIfNeeded(textView)
      parent.submit()
      return true
    }

    func handleTextChange(_ textView: NSTextView) {
      guard !isSwitching, !isApplyingText else { return }
      pendingSelectionRestore = false

      let isEmpty = textView.string.isEmpty && !textView.hasMarkedText()
      if isEmpty != lastDisplayedEmpty || isEmpty {
        lastDisplayedEmpty = isEmpty
        textView.needsDisplay = true
      }

      if let scrollView = textView.enclosingScrollView as? DraftScrollView {
        scrollView.updateContentHeight()
      }

      guard !textView.hasMarkedText() else { return }
      syncTextIfNeeded(textView)
      let length = (textView.string as NSString).length
      composer.selections[activeIdentity] = Self.clampedRange(
        textView.selectedRange(), length: length)
    }

    func handleMarkedTextChange(_ textView: NSTextView) {
      guard !isSwitching, !isApplyingText else { return }
      lastDisplayedEmpty = false
      if let scrollView = textView.enclosingScrollView as? DraftScrollView {
        scrollView.updateContentHeight()
      }
    }

    func handleLayout(for textView: NSTextView) {
      guard pendingSelectionRestore, !isSwitching, !isApplyingText, !textView.hasMarkedText() else {
        return
      }
      pendingSelectionRestore = false
      restoreSelection(on: textView, for: activeIdentity, text: textView.string)
    }

    func syncTextIfNeeded(_ textView: NSTextView) {
      guard !textView.hasMarkedText() else { return }
      let key = activeIdentity
      let value = textView.string
      if (composer.texts[key] ?? "") != value {
        composer.texts[key] = value
      }
    }

    func saveSelectionIfValid(_ textView: NSTextView, for key: String) {
      guard !key.isEmpty else { return }
      let maxLength: Int
      if textView.hasMarkedText() {
        maxLength = ((composer.texts[key] ?? "") as NSString).length
      } else {
        maxLength = (textView.string as NSString).length
      }
      composer.selections[key] = Self.clampedRange(textView.selectedRange(), length: maxLength)
    }

    func restoreSelection(on textView: NSTextView, for key: String, text: String) {
      let length = (text as NSString).length
      let target: NSRange
      if let saved = composer.selections[key] {
        target = Self.clampedRange(saved, length: length)
      } else {
        target = NSRange(location: length, length: 0)
      }
      guard textView.selectedRange() != target else { return }
      isRestoringSelection = true
      defer { isRestoringSelection = false }
      textView.setSelectedRange(target)
    }

    private static func clampedRange(_ range: NSRange, length: Int) -> NSRange {
      guard length >= 0, range.location != NSNotFound else {
        return NSRange(location: max(length, 0), length: 0)
      }
      let loc = min(max(range.location, 0), length)
      let len = min(max(range.length, 0), length - loc)
      return NSRange(location: loc, length: len)
    }
  }
}

final class DraftScrollView: NSScrollView {
  let textView: DraftTextView
  var onLayout: (() -> Void)?
  private var cachedHeight: CGFloat = 0

  override init(frame frameRect: NSRect) {
    let textStorage = NSTextStorage()
    let layoutManager = NSLayoutManager()
    textStorage.addLayoutManager(layoutManager)

    let textContainer = NSTextContainer(size: NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
    textContainer.widthTracksTextView = true
    textContainer.heightTracksTextView = false
    textContainer.lineBreakMode = .byWordWrapping
    textContainer.lineFragmentPadding = 0
    textContainer.maximumNumberOfLines = 0
    layoutManager.addTextContainer(textContainer)

    let textView = DraftTextView(frame: .zero, textContainer: textContainer)
    self.textView = textView

    super.init(frame: frameRect)

    borderType = .noBorder
    drawsBackground = false
    hasVerticalScroller = true
    hasHorizontalScroller = false
    autohidesScrollers = true
    scrollerStyle = .overlay
    verticalScrollElasticity = .automatic
    translatesAutoresizingMaskIntoConstraints = false

    documentView = textView
    cachedHeight = preferredHeight(forWidth: 120)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override var intrinsicContentSize: NSSize {
    NSSize(width: NSView.noIntrinsicMetric, height: cachedHeight)
  }

  override func layout() {
    super.layout()
    guard bounds.width > 0 else { return }
    let contentWidth = max(contentSize.width, 1)
    let minTextHeight = max(contentSize.height, 0)
    if abs(textView.frame.width - contentWidth) > 0.5 || textView.frame.height < minTextHeight {
      textView.setFrameSize(NSSize(width: contentWidth, height: max(textView.frame.height, minTextHeight)))
    }
    if let container = textView.textContainer {
      let targetContainerWidth = max(contentWidth - textView.textContainerInset.width * 2, 1)
      if abs(container.containerSize.width - targetContainerWidth) > 0.5 {
        container.containerSize = NSSize(width: targetContainerWidth, height: CGFloat.greatestFiniteMagnitude)
        textView.layoutManager?.ensureLayout(for: container)
        textView.needsDisplay = true
      }
    }
    updateContentHeight(forWidth: contentWidth)
    onLayout?()
  }

  func updateContentHeight(forWidth width: CGFloat? = nil) {
    let targetWidth = max(width ?? (contentSize.width > 0 ? contentSize.width : bounds.width), 1)
    let height = preferredHeight(forWidth: targetWidth)
    if abs(height - cachedHeight) > 0.5 {
      cachedHeight = height
      invalidateIntrinsicContentSize()
    }
  }

  func preferredHeight(forWidth width: CGFloat) -> CGFloat {
    let font = textView.font ?? DraftTextView.defaultFont
    let metricLineHeight = ceil(font.ascender - font.descender + font.leading)
    let lineHeight = textView.layoutManager.map { max($0.defaultLineHeight(for: font), metricLineHeight) }
      ?? metricLineHeight
    let verticalInset = textView.textContainerInset.height * 2
    let minHeight = ceil(lineHeight * 2 + verticalInset)
    let maxHeight = ceil(lineHeight * 6 + verticalInset)

    let containerWidth = max(width - textView.textContainerInset.width * 2, 1)
    let contentHeight: CGFloat
    if let layoutManager = textView.layoutManager,
      let container = textView.textContainer,
      abs(container.containerSize.width - containerWidth) <= 0.5
    {
      layoutManager.ensureLayout(for: container)
      var measured = layoutManager.usedRect(for: container).height
      if !layoutManager.extraLineFragmentRect.isEmpty {
        measured = max(measured, layoutManager.extraLineFragmentRect.maxY)
      }
      contentHeight = measured
    } else {
      contentHeight = Self.measureTextHeight(
        text: textView.string,
        font: font,
        width: containerWidth,
        lineFragmentPadding: textView.textContainer?.lineFragmentPadding ?? 0
      )
    }
    return min(max(ceil(contentHeight + verticalInset), minHeight), maxHeight)
  }

  private static func measureTextHeight(
    text: String,
    font: NSFont,
    width: CGFloat,
    lineFragmentPadding: CGFloat
  ) -> CGFloat {
    let storage = NSTextStorage(string: text, attributes: [.font: font])
    let layoutManager = NSLayoutManager()
    storage.addLayoutManager(layoutManager)
    let container = NSTextContainer(size: NSSize(width: max(width, 1), height: CGFloat.greatestFiniteMagnitude))
    container.lineBreakMode = .byWordWrapping
    container.lineFragmentPadding = lineFragmentPadding
    container.maximumNumberOfLines = 0
    layoutManager.addTextContainer(container)
    layoutManager.ensureLayout(for: container)
    var measured = layoutManager.usedRect(for: container).height
    if !layoutManager.extraLineFragmentRect.isEmpty {
      measured = max(measured, layoutManager.extraLineFragmentRect.maxY)
    }
    return measured
  }
}

final class DraftTextView: NSTextView {
  private let localUndo = UndoManager()
  override var undoManager: UndoManager? { localUndo }
  static let defaultFont = NSFont.systemFont(ofSize: 13.5)

  var placeholder = ""
  var onCommitText: (() -> Void)?
  var onMarkedTextChange: (() -> Void)?
  var onPasteFiles: (([URL]) -> Void)? {
    didSet { updateDraggedTypes() }
  }
  var onPasteImage: ((Data, String) -> Void)?
  var onDragHover: ((Bool) -> Void)?
  private var registeredFileDrag = false

  private static let jpegPasteboardType = NSPasteboard.PasteboardType(UTType.jpeg.identifier)

  private func updateDraggedTypes() {
    if onPasteFiles != nil && !registeredFileDrag {
      registerForDraggedTypes([.fileURL])
      registeredFileDrag = true
    } else if onPasteFiles == nil && registeredFileDrag {
      unregisterDraggedTypes()
      registeredFileDrag = false
    }
  }

  var plainTypingAttributes: [NSAttributedString.Key: Any] {
    [
      .font: font ?? Self.defaultFont,
      .foregroundColor: NSColor.labelColor,
    ]
  }

  override init(frame frameRect: NSRect, textContainer container: NSTextContainer?) {
    super.init(frame: frameRect, textContainer: container)
    isRichText = false
    importsGraphics = false
    allowsImageEditing = false
    isEditable = true
    isSelectable = true
    allowsUndo = true
    drawsBackground = false
    isAutomaticQuoteSubstitutionEnabled = false
    isAutomaticDashSubstitutionEnabled = false
    isAutomaticTextReplacementEnabled = false
    isAutomaticSpellingCorrectionEnabled = false
    isAutomaticLinkDetectionEnabled = false
    isAutomaticDataDetectionEnabled = false
    isContinuousSpellCheckingEnabled = false
    isGrammarCheckingEnabled = false
    usesFindBar = false
    usesInspectorBar = false
    usesRuler = false
    usesFontPanel = false
    font = Self.defaultFont
    textColor = .labelColor
    insertionPointColor = .labelColor
    typingAttributes = plainTypingAttributes
    isHorizontallyResizable = false
    isVerticallyResizable = true
    autoresizingMask = [.width]
    textContainerInset = NSSize(width: 0, height: 2)
    minSize = .zero
    maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override var readablePasteboardTypes: [NSPasteboard.PasteboardType] {
    var types: [NSPasteboard.PasteboardType] = [.string]
    if onPasteImage != nil {
      types.insert(.png, at: 0)
      types.insert(Self.jpegPasteboardType, at: 1)
    }
    if onPasteFiles != nil {
      types.insert(.fileURL, at: 0)
    }
    return types
  }

  override func paste(_ sender: Any?) {
    let pb = NSPasteboard.general
    if let onPasteFiles,
      let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
      !urls.isEmpty
    {
      onPasteFiles(urls)
      return
    }
    if let onPasteImage {
      let plain = pb.string(forType: .string) ?? ""
      if plain.isEmpty {
        if let png = pb.data(forType: .png), !png.isEmpty {
          onPasteImage(png, DraftAttachmentMime.imagePNG)
          return
        }
        if let jpg = pb.data(forType: Self.jpegPasteboardType), !jpg.isEmpty {
          onPasteImage(jpg, DraftAttachmentMime.imageJPEG)
          return
        }
      }
    }
    pasteAsPlainText(sender)
  }

  override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
    if onPasteFiles != nil, hasDraggedFileURLs(sender.draggingPasteboard) {
      onDragHover?(true)
      return .copy
    }
    return super.draggingEntered(sender)
  }

  override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
    if onPasteFiles != nil, hasDraggedFileURLs(sender.draggingPasteboard) {
      return .copy
    }
    return super.draggingUpdated(sender)
  }

  override func draggingExited(_ sender: NSDraggingInfo?) {
    onDragHover?(false)
    super.draggingExited(sender)
  }

  override func draggingEnded(_ sender: NSDraggingInfo) {
    onDragHover?(false)
    super.draggingEnded(sender)
  }

  override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
    onDragHover?(false)
    if let onPasteFiles,
      let urls = sender.draggingPasteboard.readObjects(
        forClasses: [NSURL.self],
        options: [.urlReadingFileURLsOnly: true]
      ) as? [URL],
      !urls.isEmpty
    {
      onPasteFiles(urls)
      return true
    }
    return super.performDragOperation(sender)
  }

  private func hasDraggedFileURLs(_ pasteboard: NSPasteboard) -> Bool {
    pasteboard.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
  }

  override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
    super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
    needsDisplay = true
    onMarkedTextChange?()
  }

  override func unmarkText() {
    super.unmarkText()
    needsDisplay = true
    onCommitText?()
  }

  override func draw(_ dirtyRect: NSRect) {
    super.draw(dirtyRect)
    guard string.isEmpty, !hasMarkedText(), !placeholder.isEmpty else { return }
    let origin = textContainerOrigin
    let padding = textContainer?.lineFragmentPadding ?? 0
    let maxWidth = max(bounds.width - (origin.x + padding) * 2, 0)
    guard maxWidth > 0 else { return }
    let paragraph = NSMutableParagraphStyle()
    paragraph.lineBreakMode = .byWordWrapping
    let attrs: [NSAttributedString.Key: Any] = [
      .font: font ?? Self.defaultFont,
      .foregroundColor: NSColor.placeholderTextColor,
      .paragraphStyle: paragraph,
    ]
    let rect = NSRect(
      x: origin.x + padding,
      y: origin.y,
      width: maxWidth,
      height: max(bounds.height - origin.y, 0)
    )
    (placeholder as NSString).draw(
      with: rect,
      options: [.usesLineFragmentOrigin, .usesFontLeading],
      attributes: attrs
    )
  }
}
