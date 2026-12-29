// SPDX-License-Identifier: Apache-2.0
import AppKit

/// How a document window shows its document. WYSIWYG and Source share the editor webview; the
/// page switches between them (ADR-0033).
enum ViewMode: String, CaseIterable {
    case read, wysiwyg, source, split

    static let defaultsKey = "live.inlay.lastViewMode"

    var title: String {
        switch self {
        case .read: "Read"
        case .wysiwyg: "WYSIWYG"
        case .source: "Source"
        case .split: "Split"
        }
    }

    /// The editing mode the editor page shows for this window mode (Split shows Source).
    var editorMode: String { self == .wysiwyg ? "wysiwyg" : "source" }

    var showsEditor: Bool { self != .read }

    /// The mode a document's window opens in (ADR-0057). An untrusted file opens in Read, where its
    /// banner is about what it shows. A new document opens where it can be typed into: the setting if
    /// it names an editing mode, else WYSIWYG. Any other file follows the setting, then the mode last
    /// used, then the brief's default, WYSIWYG. The page may still answer a request for WYSIWYG with
    /// Source (the large-document safety net, ADR-0034).
    static func opening(isNew: Bool, isUntrusted: Bool, setting: ViewMode?, lastUsed: ViewMode?) -> ViewMode {
        if isUntrusted { return .read }
        if isNew { return setting.flatMap { $0.showsEditor ? $0 : nil } ?? .wysiwyg }
        return setting ?? lastUsed ?? .wysiwyg
    }
}

/// NSWindow answers Undo and Redo itself when no view before it does, for example while the window has the
/// focus. Its history is WebKit's, which holds the typing of both editors, also of the one that is hidden.
final class DocumentWindow: NSWindow {
    /// The editor view that shows; nil in Read, where nothing may be undone.
    var shownEditor: () -> EditorWebView? = { nil }

    @objc func undo(_ sender: Any?) { shownEditor()?.undo(sender) }
    @objc func redo(_ sender: Any?) { shownEditor()?.redo(sender) }

    override func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        if menuItem.action == #selector(undo(_:)) || menuItem.action == #selector(redo(_:)) { return shownEditor() != nil }
        return super.validateMenuItem(menuItem)
    }
}

/// One window per document: native banners (trust, on-disk conflict) above a split view with
/// the editor pane (Source) and the isolated Read view. Banners and pane headers are native so
/// document content can neither imitate nor cover them. Split mode keeps the Read pane in step
/// with the editor: edits re-render it (debounced) and its scroll follows the editor's top line
/// (source → read only, ADR-0010).
final class DocumentWindowController: NSWindowController, NSMenuItemValidation, NSToolbarDelegate {
    let readView: ReadWebView
    let editorView: EditorWebView
    let splitView = SyncSplitView()
    let splitController = NSSplitViewController()
    let sourceHeader = PaneHeaderView(title: "Source", detail: "Ln 1, Col 1")
    let readHeader = PaneHeaderView(title: "Read", detail: "scroll synced")
    let trustBanner = TrustBannerView()
    let conflictBanner = ConflictBannerView()
    private let unconfirmedBanner = UnconfirmedSaveBannerView()
    let sourcePane: PaneView
    let readPane: PaneView
    let sourceItem: NSSplitViewItem
    let readItem: NSSplitViewItem
    /// Banners stack (hidden banners collapse); the split view is pinned below it by constraints.
    private let banners = NSStackView()
    private var modeControl: NSSegmentedControl?
    private(set) var mode: ViewMode = .read
    /// Last source line the editor reported (Split sync); re-applied after the Read view reloads.
    private(set) var syncedLine = 1
    private var readRefreshPending = false

    init(document: MarkdownDocument) {
        readView = ReadWebView(docId: document.docId)
        editorView = EditorWebView(docId: document.docId, delegate: document)
        sourcePane = PaneView(header: sourceHeader, content: editorView)
        readPane = PaneView(header: readHeader, content: readView)
        sourceItem = NSSplitViewItem(viewController: PaneViewController(pane: sourcePane))
        readItem = NSSplitViewItem(viewController: PaneViewController(pane: readPane))
        let window = DocumentWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1080, height: 720),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .unifiedTitleAndToolbar],
            backing: .buffered,
            defer: false
        )
        window.minSize = NSSize(width: 480, height: 320)
        window.tabbingMode = .preferred
        window.tabbingIdentifier = "InlayDocument"
        window.toolbarStyle = .unified
        super.init(window: window)
        shouldCascadeWindows = true
        windowFrameAutosaveName = "InlayDocumentWindow"

        sourcePane.setAccessibilityIdentifier("inlay-source-pane")
        readPane.setAccessibilityIdentifier("inlay-read-pane")
        splitView.isVertical = true
        splitView.dividerStyle = .thin
        splitController.splitView = splitView
        for item in [sourceItem, readItem] {
            item.canCollapse = false
            item.minimumThickness = 240
            item.holdingPriority = .defaultLow
            splitController.addSplitViewItem(item)
        }

        banners.orientation = .vertical
        banners.spacing = 0
        banners.alignment = .width
        banners.distribution = .fill
        banners.addArrangedSubview(trustBanner)
        banners.addArrangedSubview(conflictBanner)
        banners.addArrangedSubview(unconfirmedBanner)
        unconfirmedBanner.setContentHuggingPriority(.required, for: .vertical)
        trustBanner.setContentHuggingPriority(.required, for: .vertical)
        conflictBanner.setContentHuggingPriority(.required, for: .vertical)
        let container = NSView()
        let split = splitController.view
        banners.translatesAutoresizingMaskIntoConstraints = false
        split.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(banners)
        container.addSubview(split)
        NSLayoutConstraint.activate([
            banners.topAnchor.constraint(equalTo: container.topAnchor),
            banners.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            banners.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            split.topAnchor.constraint(equalTo: banners.bottomAnchor),
            split.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            split.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            split.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
        window.contentView = container
        window.shownEditor = { [weak self] in self.flatMap { ($0.wantedMode ?? $0.mode).showsEditor ? $0.editorView : nil } }
        window.center()
        window.setFrameAutosaveName("InlayDocumentWindow")
        installToolbar()

        trustBanner.onTrust = { [weak self] in self?.markdownDocument?.trustDocument() }
        conflictBanner.onReload = { [weak self] in self?.markdownDocument?.resolveConflictByReloading() }
        conflictBanner.onKeep = { [weak self] in self?.markdownDocument?.dismissConflict() }
        unconfirmedBanner.onBack = { [weak self] in self?.setMode(.wysiwyg) }
        unconfirmedBanner.onDismiss = { [weak self] in self?.unconfirmedBanner.isHidden = true }
        let opening = ViewMode.opening(
            isNew: document.fileURL == nil,
            isUntrusted: document.isUntrusted,
            setting: SettingsStore.shared.defaultMode,
            lastUsed: UserDefaults.standard.string(forKey: ViewMode.defaultsKey).flatMap(ViewMode.init(rawValue:))
        )
        applyMode(opening)
        // The view that shows gets the keyboard, so a new document can be typed into at once.
        window.initialFirstResponder = opening.showsEditor ? editorView : readView
        wire(document)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not supported") }

    var markdownDocument: MarkdownDocument? { document as? MarkdownDocument }

    /// The document keeps these closures, so none may hold the document: it would never be released.
    private func wire(_ document: MarkdownDocument) {
        document.liveContentSource = { [weak self] in
            guard let self else { throw EditorWebView.EditorError.notResponsive }
            return try await self.editorView.requestContent()
        }
        document.onContentChanged = { [weak self, weak document] in
            self?.unconfirmedBanner.isHidden = true // another text
            self?.updateBanners() // nor does Trust wait for the page any more
            self?.readView.refreshDocument()
            self?.editorView.emit("fileChanged", payload: ["path": document?.fileURL?.path ?? ""])
        }
        document.onLiveContentChanged = { [weak self] in self?.liveContentChanged() }
        // Every write that leaves the document's own file holding the text, autosave included, tells the
        // editor which text that was (ADR-0045). Save To and autosave elsewhere write a copy and say nothing.
        document.onSaved = { [weak self, weak document] operation, token in
            switch operation {
            case .saveOperation, .saveAsOperation, .autosaveInPlaceOperation, .autosaveAsOperation:
                let payload: [String: Any] = ["path": document?.fileURL?.path ?? NSNull(), "token": token ?? NSNull()]
                self?.editorView.emit("documentSaved", payload: payload)
            default:
                break
            }
        }
        document.onSavedFromMirror = { [weak self] in self?.warnSavedFromMirror() }
        document.onPolicyChanged = { [weak self] in
            self?.updateBanners()
            self?.readView.reload()
        }
        document.onTrustHeldUp = { [weak self] in self?.updateBanners() }
        document.onConflictChanged = { [weak self] in self?.updateBanners() }
        document.onPositionReported = { [weak self] line, cursorLine, cursorColumn in
            self?.editorReported(line: line, cursorLine: cursorLine, cursorColumn: cursorColumn)
        }
        document.onSavedUnconfirmed = { [weak self] in self?.showUnconfirmedSave() }
        document.onModeRequested = { [weak self] raw in
            // The page asks for an editing mode when it cannot show the one asked for (a very large
            // document, one that WYSIWYG would alter): true for this document, not the user's choice
            // for the next one. It asks for Read only when the user pressed an island's button.
            // Behind Read nobody sees the page's editor, so its fallback is no reason to leave Read; the
            // page is told the mode again when the editor shows. The mode asked for counts, not the one that
            // still shows while a switch waits.
            guard let self, let mode = ViewMode(rawValue: raw), mode == .read || (self.wantedMode ?? self.mode) != .read else { return }
            self.setMode(mode, remember: mode == .read)
        }
        readView.onPageLoaded = { [weak self] in
            guard let self, self.mode == .split else { return }
            self.readView.scrollToSourceLine(self.syncedLine)
        }
        editorView.onProcessTerminated = { [weak self] in self?.editorCrashed() }
        updateBanners()
    }

    override var document: AnyObject? {
        didSet {
            // Nil when the document closes: there is nothing left to load.
            guard let doc = document as? MarkdownDocument else { return }
            wire(doc)
            doc.editorStartMode = mode.editorMode
            readView.loadDocument()
            editorView.loadEditor()
        }
    }

    func updateBanners() {
        guard let doc = markdownDocument else { return }
        let message = Self.trustMessage(for: doc)
        trustBanner.isHidden = message == nil
        trustBanner.message = message ?? ""
        trustBanner.offersTrust = !doc.isTrustHeldUp
        conflictBanner.isHidden = !doc.hasConflict
    }

    /// Why scripts are off; nil when they run, and for the moment the page usually needs to answer Trust.
    private static func trustMessage(for doc: MarkdownDocument) -> String? {
        guard doc.isUntrusted else {
            return doc.isTrustHeldUp
                ? "Scripts are still off. They start when the editor has confirmed the text you trusted. If this takes long, close the document, open it again and trust it once more."
                : nil
        }
        return switch doc.untrustedReason {
        case .download: "This file was downloaded from the internet. Scripts are off until you trust it."
        case .link: "This file was replaced by a link to another file. Scripts are off until you trust it."
        case .changed: "This document was changed or replaced after you trusted it. Scripts are off until you trust it again."
        case .unanswered: "The editor stopped before it confirmed the text you trusted. Check the text, and trust it again to turn scripts on."
        }
    }

    /// The page has gone to Source with the text that was saved; the window follows and says why. A reader
    /// stays in Read, and Split shows the text already. Not remembered as the mode last used: it is about
    /// this document.
    private func showUnconfirmedSave() {
        let asked = wantedMode ?? mode
        unconfirmedBanner.show(inRead: asked == .read)
        if asked == .wysiwyg { setMode(.source, remember: false) }
    }

    // MARK: - Modes

    /// How long a mode switch waits for the outgoing view's position.
    private static let positionTimeout: Duration = .seconds(1)
    /// The mode asked for last while a switch waits; nil when none does. A new request is compared
    /// with it, and a switch that finds itself overtaken after its wait leaves the rest to the newer one.
    private var wantedMode: ViewMode?
    private var switchCount = 0

    /// Switches mode, carrying the position over: the view that was showing supplies its top
    /// source line and the newly shown view scrolls to it (the editor also moves its cursor there).
    /// A page that does not answer in time loses the position, never the switch.
    /// `remember` stores the mode as the one last used, which later documents may open in.
    func setMode(_ next: ViewMode, remember: Bool = true) {
        guard next != wantedMode ?? mode else { return }
        wantedMode = next
        switchCount += 1
        let thisSwitch = switchCount
        let previous = mode
        Task { @MainActor in
            let line = try? await MarkdownDocument.withTimeout(Self.positionTimeout) { @MainActor [readView, editorView] in
                switch previous {
                case .read: await readView.position()?.line
                case .wysiwyg, .source, .split: await editorView.position()?.line
                }
            }
            guard thisSwitch == switchCount else { return }
            wantedMode = nil
            applyMode(next)
            if remember { UserDefaults.standard.set(next.rawValue, forKey: ViewMode.defaultsKey) }
            if let line {
                syncedLine = line
                switch (previous, next) {
                case (.read, .wysiwyg), (.read, .source), (.read, .split):
                    editorView.setCursorSourceLine(line)
                    editorView.scrollToSourceLine(line)
                case (.wysiwyg, .read), (.wysiwyg, .split), (.source, .read), (.source, .split), (.split, .read):
                    readView.scrollToSourceLine(line)
                default:
                    // WYSIWYG ↔ Source: the editor page carries the caret itself (ADR-0033).
                    break
                }
            }
            if next.showsEditor { editorView.focusEditor() } else { window?.makeFirstResponder(readView) }
        }
    }

    private func applyMode(_ next: ViewMode) {
        mode = next
        sourcePane.showsHeader = next == .split
        readPane.showsHeader = next == .split
        sourceItem.isCollapsed = !next.showsEditor
        readItem.isCollapsed = next == .source || next == .wysiwyg
        markdownDocument?.editorStartMode = next.editorMode
        if next == .wysiwyg { unconfirmedBanner.isHidden = true }
        // Always, not only on a change: Read leaves the page in the mode it had. The page ignores a repeat.
        if next.showsEditor { editorView.requestEditorMode(next.editorMode) }
        splitView.syncFraction = next == .split ? splitView.syncFraction : nil
        splitView.centreDividerOnLayout = next == .split
        splitView.needsLayout = true
        modeControl?.selectedSegment = Self.segmentIndex(of: next)
        if next == .split { refreshReadViewFromLiveText() }
    }

    static func segmentIndex(of mode: ViewMode) -> Int {
        switch mode {
        case .read: 0
        case .wysiwyg: 1
        case .source: 2
        case .split: 3
        }
    }

    // MARK: - Split sync

    private func editorReported(line: Int, cursorLine: Int, cursorColumn: Int) {
        sourceHeader.detail = "Ln \(cursorLine), Col \(cursorColumn)"
        syncedLine = line
        guard mode == .split else { return }
        readView.scrollToSourceLine(line)
        let total = max(1, markdownDocument?.text.split(separator: "\n", omittingEmptySubsequences: false).count ?? 1)
        splitView.syncFraction = Double(line - 1) / Double(max(1, total - 1))
    }

    private func liveContentChanged() {
        guard mode == .split else { return }
        refreshReadViewFromLiveText()
    }

    /// Re-renders the Read pane from the document's live text (the mirror the bridge keeps current).
    private func refreshReadViewFromLiveText() {
        guard !readRefreshPending else { return }
        readRefreshPending = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
            guard let self else { return }
            self.readRefreshPending = false
            self.readView.refreshDocument()
        }
    }

    private func editorCrashed() {
        markdownDocument?.takeTrustBackUnlessAnswered() // not only with the new page: that takes a click
        guard let window else { return }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "The editor stopped responding"
        alert.informativeText = "Inlay will reload it. Your latest edits were kept in memory and will be saved from that copy if the editor cannot answer."
        alert.addButton(withTitle: "Reload Editor")
        alert.beginSheetModal(for: window) { [weak self] _ in self?.editorView.loadEditor() }
    }

    /// After a save the window may be about to close, and a sheet would close with it: wait for that and
    /// warn without the window then.
    private func warnSavedFromMirror() {
        let name = markdownDocument?.displayName ?? ""
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            if let self, self.window?.isVisible == true { self.showSavedFromMirror() } else { LastWords.warn([name]) }
        }
    }

    private func showSavedFromMirror() {
        guard let window else { return }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Saved from the last known content"
        alert.informativeText = "The editor did not answer in time, so Inlay saved the most recent text it had received. Check the document for anything typed in the last moments."
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window)
    }

    // MARK: - Toolbar (design: Read / Edit / Source / Split segmented control)

    private static let modeItem = NSToolbarItem.Identifier("inlay.mode")

    private func installToolbar() {
        let toolbar = NSToolbar(identifier: "InlayDocumentToolbar")
        toolbar.delegate = self
        toolbar.displayMode = .iconOnly
        toolbar.allowsUserCustomization = false
        window?.toolbar = toolbar
    }

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [.flexibleSpace, Self.modeItem, .flexibleSpace]
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [.flexibleSpace, Self.modeItem]
    }

    func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier itemIdentifier: NSToolbarItem.Identifier, willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
        guard itemIdentifier == Self.modeItem else { return nil }
        let control = NSSegmentedControl(labels: ["Read", "Edit", "Source", "Split"], trackingMode: .selectOne, target: self, action: #selector(modeSegmentChanged(_:)))
        control.segmentStyle = .automatic
        control.selectedSegment = Self.segmentIndex(of: mode)
        control.setAccessibilityIdentifier("inlay-mode-control")
        modeControl = control
        let item = NSToolbarItem(itemIdentifier: itemIdentifier)
        item.view = control
        item.label = "View"
        item.paletteLabel = "View mode"
        return item
    }

    @objc private func modeSegmentChanged(_ sender: NSSegmentedControl) {
        switch sender.selectedSegment {
        case 0: setMode(.read)
        case 1: setMode(.wysiwyg)
        case 2: setMode(.source)
        case 3: setMode(.split)
        default: sender.selectedSegment = Self.segmentIndex(of: mode)
        }
    }

    // MARK: - Menu actions (View menu)

    @objc func showReadMode(_ sender: Any?) { setMode(.read) }
    @objc func showWysiwygMode(_ sender: Any?) { setMode(.wysiwyg) }
    @objc func showSourceMode(_ sender: Any?) { setMode(.source) }
    @objc func showSplitMode(_ sender: Any?) { setMode(.split) }

    @objc func toggleAllowNetwork(_ sender: Any?) {
        guard let doc = markdownDocument, !doc.isUntrusted else { return }
        doc.setAllowNetwork(!doc.allowNetwork)
    }

    @objc func trustDocument(_ sender: Any?) {
        markdownDocument?.trustDocument()
    }

    @objc func refreshReadView(_ sender: Any?) {
        readView.refreshDocument()
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        switch menuItem.action {
        case #selector(showReadMode(_:)):
            menuItem.state = mode == .read ? .on : .off
            return true
        case #selector(showWysiwygMode(_:)):
            menuItem.state = mode == .wysiwyg ? .on : .off
            return true
        case #selector(showSourceMode(_:)):
            menuItem.state = mode == .source ? .on : .off
            return true
        case #selector(showSplitMode(_:)):
            menuItem.state = mode == .split ? .on : .off
            return true
        case #selector(toggleAllowNetwork(_:)):
            // An untrusted document loads nothing from the network (amendment A1), whatever was chosen before.
            let untrusted = markdownDocument?.isUntrusted ?? false
            menuItem.state = (markdownDocument?.allowNetwork ?? false) && !untrusted ? .on : .off
            return markdownDocument?.fileURL != nil && !untrusted
        case #selector(trustDocument(_:)):
            return markdownDocument?.isUntrusted ?? false
        case #selector(refreshReadView(_:)):
            return mode == .read || mode == .split
        default:
            return true
        }
    }
}

/// Native "Trust this document" banner shown for quarantined files (ADR-0007), and without its button while
/// the user's Trust waits for the editor (ADR-0071).
final class TrustBannerView: NSView {
    var onTrust: (() -> Void)?
    private let label = NSTextField(wrappingLabelWithString: "")
    private let button = NSButton(title: "Trust This Document", target: nil, action: nil)

    var message: String {
        get { label.stringValue }
        set { label.stringValue = newValue }
    }

    var offersTrust: Bool {
        get { !button.isHidden }
        set { button.isHidden = !newValue }
    }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.systemYellow.withAlphaComponent(0.25).cgColor
        let icon = NSImageView(image: NSImage(systemSymbolName: "exclamationmark.shield", accessibilityDescription: "Quarantined")!)
        icon.contentTintColor = .labelColor
        label.font = .systemFont(ofSize: NSFont.systemFontSize)
        label.textColor = .labelColor
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        button.target = self
        button.action = #selector(trustPressed(_:))
        button.bezelStyle = .rounded
        button.setAccessibilityIdentifier("inlay-trust-button")
        let row = NSStackView(views: [icon, label, button])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 10
        row.edgeInsets = NSEdgeInsets(top: 8, left: 14, bottom: 8, right: 14)
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor),
            row.trailingAnchor.constraint(equalTo: trailingAnchor),
            row.topAnchor.constraint(equalTo: topAnchor),
            row.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
        setAccessibilityIdentifier("inlay-trust-banner")
        isHidden = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not supported") }

    @objc private func trustPressed(_ sender: Any?) {
        onTrust?()
    }
}
