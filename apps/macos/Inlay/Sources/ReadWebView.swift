// SPDX-License-Identifier: Apache-2.0
import AppKit
import InlayCore
import WebKit

/// The isolated Read view: non-persistent store, no script message handlers,
/// `mdview://` scheme handler, external links to the default browser, no popups.
final class ReadWebView: WKWebView, WKNavigationDelegate, WKUIDelegate {
    let docId: String

    /// Opens http(s)/mailto links outside the app. Replaceable for tests.
    var externalOpener: (URL) -> Void = { NSWorkspace.shared.open($0) }
    /// Opens a Markdown file from the document folder as a new document. Replaceable for tests.
    var markdownOpener: (URL) -> Void = { url in
        NSDocumentController.shared.openDocument(withContentsOf: url, display: true) { _, _, _ in }
    }
    /// Count of refused popups (window.open), for tests.
    private(set) var refusedPopups = 0
    /// The page finished loading (first load or a refresh reload): Split sync re-applies its line.
    var onPageLoaded: (() -> Void)?

    init(docId: String) {
        self.docId = docId
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(MDViewSchemeHandler(docId: docId, role: .read), forURLScheme: MDViewSchemeHandler.scheme)
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.isFraudulentWebsiteWarningEnabled = false
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        // Intentionally: no user content controller handlers. Document JS has no path to native code.
        ReadLockdown.refuseFeatures(in: config.preferences)
        config.userContentController.addUserScript(ReadLockdown.script)
        ReadLockdown.refusesPasteMenus
        super.init(frame: .zero, configuration: config)
        navigationDelegate = self
        uiDelegate = self
        allowsBackForwardNavigationGestures = false
        allowsMagnification = true
        // A preview would load the address in the app.
        allowsLinkPreview = false
        setValue(false, forKey: "drawsBackground")
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not supported") }

    var documentURL: URL { URL(string: "\(MDViewSchemeHandler.scheme)://\(docId)/")! }

    /// Set once the rules of `ReadLockdown` are in place: nothing of a document loads before.
    private var isLockedDown = false
    /// The rules are missing, which the document has to know before it is loaded.
    var onLockdownIncomplete: (() -> Void)?

    func loadDocument() {
        forgetPage()
        guard !isLockedDown else { load(URLRequest(url: documentURL)); return }
        Task { [weak self] in
            let rules = await ReadLockdown.noHints.value
            guard let self else { return }
            if let rules { configuration.userContentController.add(rules) } else { onLockdownIncomplete?() }
            isLockedDown = true
            load(URLRequest(url: documentURL))
        }
    }

    @discardableResult
    override func reload() -> WKNavigation? {
        forgetPage()
        return super.reload()
    }

    /// Asks the runtime to re-render from the live source, keeping the scroll position;
    /// falls back to a plain reload when the runtime is not reachable.
    func refreshDocument() {
        dialogs.dismiss() // a page that waits for its answer runs nothing
        evaluateJavaScript("window.inlayReadView ? (window.inlayReadView.refresh(), true) : false") { [weak self] result, error in
            if error != nil || (result as? Bool) != true { self?.reload() }
        }
    }

    /// Scrolls the rendered document so `line` (1-based source line) sits at the top (Split sync, mode switching).
    /// Scrolls the rendered document to a source line; a request that arrives while the runtime is still
    /// rendering (a refresh mid-sync) is parked for it to apply as soon as it is up.
    func scrollToSourceLine(_ line: Int) {
        evaluateJavaScript("window.inlayReadView ? window.inlayReadView.scrollToSourceLine(\(line)) : (window.inlayPendingSourceLine = \(line), true)") { _, _ in }
    }

    func setTheme(_ theme: String) {
        evaluateJavaScript("window.inlayReadView && window.inlayReadView.setTheme(\(Self.jsString(theme)))") { _, _ in }
    }

    /// Current top source line and scroll offset, pulled by native (ADR-0010).
    func position() async -> (line: Int, scrollY: Double)? {
        guard let value = try? await evaluateJavaScript("window.inlayReadView ? JSON.stringify(window.inlayReadView.getPosition()) : null") as? String,
              let data = value.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let line = dict["line"] as? Int
        else { return nil }
        return (line, dict["scrollY"] as? Double ?? 0)
    }

    private static func jsString(_ s: String) -> String {
        let data = try? JSONSerialization.data(withJSONObject: [s])
        let json = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
        return String(json.dropFirst().dropLast())
    }

    // MARK: What the user's actions may hand to the document

    /// Refused here, in the menu and when sent. Undo and Redo would go on to the window's history, which
    /// holds the typing of the editor behind this view: text nobody sees would change and be saved. Paste
    /// and Cut would give the clipboard to any script that listens; "only when a field has the focus" is
    /// no rule, because the script decides what has the focus. Copying the own selection stays.
    private static let refused: Set<Selector> = [
        #selector(undo(_:)), #selector(redo(_:)), #selector(cut(_:)), #selector(paste(_:)),
        #selector(pasteAsPlainText(_:)), #selector(pasteAsRichText(_:)), #selector(pasteAndMatchStyle(_:)),
    ]

    @objc func undo(_ sender: Any?) {}
    @objc func redo(_ sender: Any?) {}
    @objc func cut(_ sender: Any?) {}
    @objc func paste(_ sender: Any?) {}
    @objc func pasteAsPlainText(_ sender: Any?) {}
    @objc func pasteAsRichText(_ sender: Any?) {}
    @objc func pasteAndMatchStyle(_ sender: Any?) {}

    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        if let action = item.action, Self.refused.contains(action) { return false }
        return super.validateUserInterfaceItem(item)
    }

    /// Text or files from elsewhere would reach the document's script like a paste. A drag that began in
    /// this view is the document's own, for example a list the reader can sort.
    private func isOwnDrag(_ drag: any NSDraggingInfo) -> Bool { drag.draggingSource as? NSView === self }

    override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
        isOwnDrag(sender) ? super.draggingEntered(sender) : []
    }

    override func draggingUpdated(_ sender: any NSDraggingInfo) -> NSDragOperation {
        isOwnDrag(sender) ? super.draggingUpdated(sender) : []
    }

    override func prepareForDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        isOwnDrag(sender) && super.prepareForDragOperation(sender)
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        isOwnDrag(sender) && super.performDragOperation(sender)
    }

    // MARK: The user's own clicks and keys

    private var userEvent = UserEvent()

    /// Return follows a link that has the focus, Space presses a button. No other key opens anything, so
    /// typing words is worth little to a script. A key held down is one press.
    private static let pressingKeys: Set<UInt16> = [36, 49, 76]
    /// For all views together: a key may come back when the user is already in another window.
    private static var lastKey = -TimeInterval.infinity

    /// Replaceable for tests, which run on slow machines.
    var userEventLifetime: TimeInterval {
        get { userEvent.lifetime }
        set { userEvent.lifetime = newValue }
    }

    override func mouseDown(with event: NSEvent) {
        dialogs.resume()
        userEvent.began()
        super.mouseDown(with: event)
    }

    override func mouseUp(with event: NSEvent) { userEvent.mouseUp(); super.mouseUp(with: event) }
    override func otherMouseDown(with event: NSEvent) { userEvent.began(); super.otherMouseDown(with: event) }
    override func otherMouseUp(with event: NSEvent) { userEvent.mouseUp(); super.otherMouseUp(with: event) }

    override func keyDown(with event: NSEvent) {
        // WebKit sends a key to the app again when the page made nothing of it, and the page decides when.
        // The event is the same one then, and newer ones may have come in between.
        if event.timestamp > Self.lastKey {
            Self.lastKey = event.timestamp
            dialogs.resume()
            if Self.pressingKeys.contains(event.keyCode), !event.isARepeat { userEvent.began(at: event.timestamp) }
        }
        super.keyDown(with: event)
    }

    override func keyUp(with event: NSEvent) {
        if Self.pressingKeys.contains(event.keyCode) { userEvent.keyUp() }
        super.keyUp(with: event)
    }

    /// The items of the context menu that open an address. The click that chooses one goes to the menu, not
    /// to this view, so it is noted when the menu sends it. Closing the menu or copying opens nothing.
    private static let openingItems = Set(["OpenLink", "OpenLinkInNewWindow", "OpenImageInNewWindow", "OpenMediaInNewWindow", "OpenFrameInNewWindow"].map { "WKMenuItemIdentifier" + $0 })

    /// What the context menu keeps: actions for a reader. WebKit builds that menu itself, its Paste does not
    /// go through `paste(_:)`, and a script can make the whole page a field. A list of what stays, because
    /// WebKit gives Cut and other editing items no name of their own, and titles are translated. No Download:
    /// it would make the app itself fetch an address the document chose.
    private static let readerItems = Set([
        "Copy", "CopyLink", "CopyLinkWithHighlight", "CopyImage", "CopySubject", "CopyMediaLink",
        "LookUp", "Translate", "SearchWeb", "Summarize", "SpeechMenu", "ShareMenu",
        "AddHighlightToCurrentQuickNote", "AddHighlightToNewQuickNote",
        "OpenLink", "OpenLinkInNewWindow", "OpenImageInNewWindow", "OpenMediaInNewWindow", "OpenFrameInNewWindow",
        "RevealImage", "GoBack", "GoForward", "Reload",
        "ShowHideMediaControls", "ShowHideMediaStats", "ToggleFullScreen", "TogglePictureInPicture", "ToggleVideoViewer",
        "PlayAnimation", "PauseAnimation", "PlayAllAnimations", "PauseAllAnimations", "InspectElement",
    ].map { "WKMenuItemIdentifier" + $0 })

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        for item in menu.items where !item.isSeparatorItem && !Self.readerItems.contains(item.identifier?.rawValue ?? "") {
            menu.removeItem(item)
        }
        // No separator at an end or beside another.
        for (index, item) in menu.items.enumerated().reversed() where item.isSeparatorItem {
            if index == 0 || index == menu.items.count - 1 || menu.items[index - 1].isSeparatorItem { menu.removeItem(item) }
        }
        NotificationCenter.default.removeObserver(self, name: NSMenu.willSendActionNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(menuSends(_:)), name: NSMenu.willSendActionNotification, object: menu)
    }

    @objc private func menuSends(_ note: Notification) {
        guard let item = note.userInfo?["MenuItem"] as? NSMenuItem, Self.openingItems.contains(item.identifier?.rawValue ?? "") else { return }
        userEvent.began()
    }

    /// The app's own question, apart from those of the document.
    let linkQuestions = DocumentDialogs(canBeStopped: false)

    /// VoiceOver and Switch Control press a link inside the page, and no event comes by here. Replaceable for tests.
    var pressesWithoutEvents: () -> Bool = { NSWorkspace.shared.isVoiceOverEnabled || NSWorkspace.shared.isSwitchControlEnabled }

    /// Whether the user wants to go to `url`: they clicked just now, or they say so when asked.
    private func userWants(_ url: URL) async -> Bool {
        if userEvent.take() { return true }
        guard pressesWithoutEvents() else { return false }
        return await linkQuestions.ask(Self.described(url), on: self, title: "Open this address from “\(window?.title ?? "")”?", ok: "Open", canCancel: true) != nil
    }

    /// Where the address leads, in full and first: a long address is cut, and `https://good.example%2F…@host`
    /// only looks like the good one.
    static func described(_ url: URL) -> String {
        let place = switch url.scheme?.lowercased() {
        case MDViewSchemeHandler.scheme: url.lastPathComponent
        case "mailto": url.absoluteString.dropFirst("mailto:".count).prefix { $0 != "?" }.removingPercentEncoding ?? ""
        default: (url.host(percentEncoded: true) ?? "") + (url.port.map { ":\($0)" } ?? "")
        }
        // Decoded, it could hold line breaks and with them lines of the document's own.
        return place.components(separatedBy: .newlines.union(.controlCharacters)).joined(separator: " ") + "\n\n" + url.absoluteString
    }

    // MARK: WKNavigationDelegate

    /// Pure policy, unit-tested without navigation: what to do with a navigation to `url`.
    enum Policy: Equatable { case allow, cancel, openExternal, openMarkdown }

    func policy(for url: URL, isMainFrame: Bool) -> Policy {
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == MDViewSchemeHandler.scheme {
            guard MDViewSchemeHandler.host(of: url) == docId else { return .cancel }
            let path = MDViewSchemeHandler.routePath(of: url)
            if path == "/" || path == "/index.html" { return .allow }
            // A relative link to another Markdown file opens it as its own document.
            let ext = url.pathExtension.lowercased()
            if isMainFrame, ext == "md" || ext == "markdown" { return .openMarkdown }
            return isMainFrame ? .cancel : .allow
        }
        if scheme == "http" || scheme == "https" || scheme == "mailto" { return .openExternal }
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url else { return .cancel }
        switch policy(for: url, isMainFrame: navigationAction.targetFrame?.isMainFrame ?? true) {
        case .allow:
            return .allow
        case .cancel:
            return .cancel
        case .openExternal:
            if await userWants(url) { externalOpener(url) }
            return .cancel
        case .openMarkdown:
            if await userWants(url), let context = MDViewRegistry.shared.context(for: docId), let folder = context.folderURL,
               let file = MDViewSchemeHandler.visibleFile(String(MDViewSchemeHandler.routePath(of: url).dropFirst()), in: folder) {
                markdownOpener(file)
            }
            return .cancel
        }
    }

    private var lastProcessEnd = -TimeInterval.infinity

    /// WebKit loads the page again by itself only when nobody listens here. Not again and again: a document
    /// that brings its process down does so each time, so from the second time on the user decides.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        dialogs.dismiss()
        linkQuestions.dismiss()
        let now = ProcessInfo.processInfo.systemUptime
        defer { lastProcessEnd = now }
        stopQuestion.dismiss()
        guard now - lastProcessEnd <= 10 else { return loadAgain() }
        offerReload()
    }

    let stopQuestion = DocumentDialogs(canBeStopped: false)
    private var reloadOffer: Task<Void, Never>?

    /// Without this question the view is blank and nothing says why, so it waits until it can be seen: for
    /// the view to be shown again, and for every other sheet to go, because a Quit asks with sheets too and
    /// must not find this one in its way.
    private func offerReload() {
        reloadOffer?.cancel()
        reloadOffer = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let isFree = NSApp.modalWindow == nil && !NSApp.windows.contains { $0.attachedSheet != nil }
                if isFree, stopQuestion.canAsk(on: self) {
                    let answer = await stopQuestion.ask("Its page ended twice within a few seconds. The file is not affected.", on: self, title: "“\(window?.title ?? "")” has stopped", ok: "Reload", canCancel: true)
                    if answer != nil, !Task.isCancelled { loadAgain() }
                    if !stopQuestion.wasDismissed { return }
                }
                try? await Task.sleep(for: isHiddenOrHasHiddenAncestor ? .seconds(1) : .milliseconds(200))
            }
        }
    }

    /// The page goes, and with it what it asked and what was asked about it.
    private func forgetPage() {
        dialogs.dismiss()
        linkQuestions.dismiss()
        reloadOffer?.cancel()
        stopQuestion.dismiss()
    }

    /// `reload` has nothing to load when the process ended before the first page was there.
    private func loadAgain() {
        if backForwardList.currentItem == nil { loadDocument() } else { reload() }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        onPageLoaded?()
    }

    // MARK: WKUIDelegate

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // window.open: refuse popups; external targets go to the default browser.
        refusedPopups += 1
        if let url = navigationAction.request.url, policy(for: url, isMainFrame: true) == .openExternal {
            Task { if await userWants(url) { externalOpener(url) } }
        }
        return nil
    }

    let dialogs = DocumentDialogs()

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        _ = await answer { await self.dialogs.ask(message, on: self) }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await answer { await self.dialogs.ask(message, on: self, canCancel: true) } != nil
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        await answer { await self.dialogs.ask(prompt, on: self, canCancel: true, field: defaultText ?? "") }
    }

    /// A link may ask before it opens. The OK takes longer than a click lasts and belongs to it; it is worth
    /// nothing without a click that was still good when the question came.
    private func answer(_ ask: () async -> String?) async -> String? {
        let belongsToAClick = userEvent.isAlive()
        let answer = await ask()
        if belongsToAClick, answer != nil { userEvent.renew() }
        return answer
    }

    /// A page that nobody sees any more, for instance behind the editor, waits for nothing.
    override func viewDidHide() {
        super.viewDidHide()
        dialogs.dismiss()
        linkQuestions.dismiss()
        stopQuestion.dismiss()
    }
}
