// SPDX-License-Identifier: Apache-2.0
import AppKit
import InlayCore
import UniformTypeIdentifiers

/// Lets exactly one of several racing tasks win and cancels the others (see `MarkdownDocument.withTimeout`).
final class ResumeOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false
    private var racers: [Task<Void, Never>] = []

    /// Registers a racer; one that comes after the race was won is cancelled at once.
    func add(_ racer: Task<Void, Never>) {
        lock.lock()
        let late = claimed
        if !late { racers.append(racer) }
        lock.unlock()
        if late { racer.cancel() }
    }

    /// True for the first caller only. The winner is done with its work, so cancelling every racer is safe.
    func claim() -> Bool {
        lock.lock()
        let won = !claimed
        claimed = true
        let losers = racers
        racers = []
        lock.unlock()
        if won { losers.forEach { $0.cancel() } }
        return won
    }
}

/// The live editor text with the token the editor page handed out with it. The token is opaque here:
/// a save passes the token of the text it wrote back to the page (ADR-0045).
struct LiveContent: Sendable {
    let text: String
    let token: String
}

/// NSDocument for Markdown files. The bytes read from disk (`fileData`) are the source of
/// truth for change detection; `text` is the live document: the decoded file until the editor
/// edits it, then whatever the editor last handed over. Saves pull the live text from the
/// editor first (ADR-0005); `text` doubles as the crash mirror. The document also owns the
/// Read view's trust state (quarantine, network), file watching and the on-disk conflict.
///
/// Dirty state is decided here (ADR-0045): live text that does not encode to `fileData` is an
/// unsaved change whatever the editor last announced, and the editor's "clean" is believed
/// only after a pull shows the text on disk.
final class MarkdownDocument: NSDocument, EditorHostDelegate {
    static let markdownType = "net.daringfireball.markdown"
    /// How long a save waits for the editor before falling back to the mirror.
    static let liveContentTimeout: Duration = .seconds(3)

    let docId = UUID().uuidString.lowercased()
    /// The bytes on disk as last read or written by this document.
    private(set) var fileData = Data()
    /// Live text (editor content after edits; the mirror for saves when the editor is gone).
    private(set) var text = ""
    /// Names `text` while it is what the editor handed over; nil while it is what was read from disk.
    private(set) var textToken: String?
    private(set) var hasBOM = false
    private(set) var decodable = true
    /// The quarantine mark of the content: read with it, written with it, and part of the trust identity
    /// (ADR-0065). While the document is open a mark is only ever taken on, never dropped because the
    /// file lost it: nothing but the user's Trust turns scripts on.
    private(set) var quarantineValue: String?
    /// The user's Trust holds for the content this document shows. What was remembered is asked once, when
    /// the document is opened. After that only `trustDocument` sets this, and a swapped file clears it:
    /// a path or a mark the document comes to later never does (ADR-0065).
    private var isTrusted = false
    /// The content has been read, so what comes from now on replaces something the user has seen.
    private var hasRead = false
    /// Until the document has a window or is saved, a file it is given is the one it was opened from.
    private var isOpening = true
    /// Where the document's path really leads. A change means another file, whatever its bytes.
    private var resolvedPath: String?
    /// Why the document is untrusted; the banner says it.
    enum UntrustedReason {
        case download
        /// The mark was given because the path became a link, not by a download.
        case link
        /// The user had trusted it, and other content or another file came after that.
        case changed
        /// The user had pressed Trust, and the page ended before it said which text that was for.
        case unanswered
    }

    private(set) var untrustedReason = UntrustedReason.download
    private(set) var allowNetwork = false
    /// The file `fileData` is from or was written to: what Allow Network is remembered for.
    private var fileIdentity: String?
    /// The file changed on disk while there were unsaved edits (ADR-0030).
    private(set) var hasConflict = false
    /// The last save could not reach the editor and wrote the mirror instead (ADR-0005).
    private(set) var lastSaveUsedMirror = false
    private var watcher: FileWatcher?
    private var mirrorTask: Task<Void, Never>?
    /// The bytes of the write under way and the token of the text they encode, captured together in
    /// `data(ofType:)`: the mirror may move on before the write's completion runs.
    private var lastEncoded: (data: Data, token: String?)?
    /// Counts replacements of `text` from disk; a pull answered across one is an older document.
    private var diskEpoch = 0
    /// The editor page has opened the document at least once.
    private var editorHasOpened = false
    /// Since when the page has been showing the text from before a reload from disk; until it opens
    /// the document again its answers are older than `text`. Nil when the page is current.
    private var editorBehindSince: ContinuousClock.Instant?
    /// How long the page may take to open a reloaded document before it is told again. The page
    /// answers within moments; this only keeps a lost request from silencing the editor for good.
    var editorReloadPatience: Duration = .seconds(3)
    /// The editor reported a change and then could not hand its text over: what it holds may differ from
    /// the file and nobody can tell. Cleared by the next answer. While it is set a save is not announced
    /// (the page would answer "dirty" and be saved again, without end), and closing counts as unsaved.
    private(set) var hasUncheckedChange = false
    private var askAgain: Task<Void, Never>?
    /// Counts the editor's "something changed" signals, so a clean claim can tell it was overtaken.
    private var changeSignals = 0
    /// Counts the pages that opened the document, and how often: an answer from before is about another text.
    private var pageOpenings = 0
    /// How many of them the text native holds has answered.
    private var answeredSignals = 0
    /// Trust asked the page for its text with this signal, and the user may have trusted a text native has
    /// not seen, until it is answered.
    private var trustQuestion: Int?
    private var trustAwaitsAnswer: Bool { trustQuestion.map { $0 > answeredSignals } ?? false }
    private var trustPressedAt = ContinuousClock.now
    /// The page usually answers Trust within moments. The banner says that scripts wait only when it takes longer.
    private static let trustPatience: Duration = .seconds(2)
    /// The user pressed Trust some time ago, and scripts are still off because the page has not answered.
    var isTrustHeldUp: Bool { !isUntrusted && trustAwaitsAnswer && ContinuousClock.now - trustPressedAt >= Self.trustPatience }
    /// For the Read view, which shows the text native has: scripts and the network wait for the answer.
    private var showsUntrustedText: Bool { isUntrusted || trustAwaitsAnswer }
    /// The editor may show another text than the one native holds, which is what a save writes.
    private var textMayBeBehind: Bool { hasUncheckedChange || changeSignals != answeredSignals }
    private var trustStore: TrustStore { TrustStore.shared }

    /// Supplies the live editor text. Set by the window controller once the editor webview exists.
    var liveContentSource: (@MainActor () async throws -> LiveContent)?

    /// The text changed from outside the editor (disk reload, revert): every view must reload it.
    var onContentChanged: (() -> Void)?
    /// The editor's live text changed (debounced): the Read view may re-render in Split mode.
    var onLiveContentChanged: (() -> Void)?
    /// Trust or network state changed and the Read view must reload with a new policy.
    var onPolicyChanged: (() -> Void)?
    /// Trust still waits for the page, and the user should hear of it.
    var onTrustHeldUp: (() -> Void)?
    var onConflictChanged: (() -> Void)?
    /// A save wrote from the mirror because the editor did not answer.
    var onSavedFromMirror: (() -> Void)?
    /// A write succeeded; the token names the text that was written when it came from the editor.
    var onSaved: ((NSDocument.SaveOperationType, String?) -> Void)?
    var onModeRequested: ((String) -> Void)?
    /// A save went through whose text WYSIWYG could not confirm; the page has gone to Source.
    var onSavedUnconfirmed: (() -> Void)?
    /// Editing mode the editor page starts in (`DocumentInfo.mode`, ADR-0033); the window keeps it current.
    var editorStartMode = "source"
    var onPositionReported: ((_ line: Int, _ cursorLine: Int, _ cursorColumn: Int) -> Void)?

    var isQuarantined: Bool { quarantineValue != nil }

    /// Quarantined and not yet trusted by the user: scripts stay off (static rendering).
    var isUntrusted: Bool {
        quarantineValue != nil && !isTrusted
    }

    /// Trust is remembered for the file itself: a path that comes to lead elsewhere through a link is
    /// another file, also when that happens while the document is closed, and so is one with other bytes.
    private func isRemembered(at url: URL?, content: Data) -> Bool {
        guard let url, let quarantineValue else { return false }
        return trustStore.isTrusted(path: Self.resolved(url), quarantineValue: quarantineValue, content: content)
    }

    /// The user trusted the text on screen while the file still held another one, perhaps with the script they
    /// had just taken out. Until the text is saved nothing is remembered, and going back to the file asks.
    private var fileIsUnseen = false

    /// The file at `path` has this document's content, so what is remembered there must say what the
    /// document says. For the bytes the document knows to be on disk: whatever else may lie at `path` by now
    /// gets nothing from it.
    private func rememberTrust(atPath path: String) {
        guard let quarantineValue else { return }
        if isTrusted {
            if !fileIsUnseen { trustStore.trust(path: path, quarantineValue: quarantineValue, content: fileData) }
        } else {
            takeTrustAway(atPath: path)
        }
    }

    /// Untrusted content goes to `path`. An older entry there was for another file with an equal mark (one
    /// archive, one mark), and so was the trust of a window that shows that file.
    private func takeTrustAway(atPath path: String) {
        guard let quarantineValue else { return }
        trustStore.revokeTrust(path: path, quarantineValue: quarantineValue)
        for case let other as MarkdownDocument in NSDocumentController.shared.documents
        where other !== self && other.isTrusted && other.resolvedPath.map({ Self.isSamePath($0, path) }) == true {
            other.isTrusted = false
            other.untrustedReason = .changed
            other.loseNetwork()
            other.registerContext()
            other.onPolicyChanged?()
        }
    }

    /// Dominant line ending of the text (ties resolve to CRLF, then LF), as the web core's `detectEol`.
    static func detectEol(_ text: String) -> String {
        var crlf = 0, lf = 0, cr = 0
        var previous: UInt8 = 0
        for byte in text.utf8 {
            if byte == 10 {
                if previous == 13 { crlf += 1 } else { lf += 1 }
            } else if previous == 13 {
                cr += 1
            }
            previous = byte
        }
        if previous == 13 { cr += 1 }
        if crlf >= lf && crlf >= cr && crlf > 0 { return "\r\n" }
        if cr > lf && cr > crlf { return "\r" }
        return "\n"
    }

    var eol: String { Self.detectEol(text) }

    // NSDocument declares these nonisolated; reads happen on the main thread because
    // canConcurrentlyReadDocuments stays false, so assumeIsolated is sound.
    nonisolated override class var autosavesInPlace: Bool { true }
    nonisolated override class var readableTypes: [String] { [markdownType, "public.markdown", UTType.plainText.identifier] }
    nonisolated override class var writableTypes: [String] { [markdownType] }
    nonisolated override class func isNativeType(_ type: String) -> Bool { true }

    nonisolated override func read(from data: Data, ofType typeName: String) throws {
        MainActor.assumeIsolated { apply(data: data) }
    }

    nonisolated override func read(from url: URL, ofType typeName: String) throws {
        let file = try DiskFile(url)
        MainActor.assumeIsolated {
            take(file, at: url, for: .revert)
            apply(data: file.data)
        }
    }

    /// Decodes strictly: a UTF-8 BOM is stripped and remembered; invalid UTF-8 marks the document read-only.
    private func apply(data: Data) {
        fileData = data
        fileIsUnseen = false
        answeredSignals = changeSignals
        textToken = nil
        diskEpoch += 1
        // An editor that already opened the document now shows an older text (the caller tells it to reload).
        editorBehindSince = editorHasOpened ? .now : nil
        hasUncheckedChange = false
        hasBOM = data.starts(with: [0xEF, 0xBB, 0xBF])
        let body = hasBOM ? data.dropFirst(3) : data[...]
        if let decoded = String(data: body, encoding: .utf8) {
            text = decoded
            decodable = true
        } else {
            text = String(decoding: body, as: UTF8.self)
            decodable = false
        }
        // Live text that differs from the file is written (ADR-0045), so a text that does not even
        // encode back to the bytes it came from must never be live text: such a file opens read-only
        // and every write is its original bytes, like invalid UTF-8. (Foundation's decoder drops a
        // second byte order mark; the guard is for that and for inputs nobody has thought of.)
        if decodable, encodedContent() != fileData { decodable = false }
        registerContext()
    }

    /// Re-encodes the live text; undecodable files keep their original bytes.
    func encodedContent() -> Data {
        guard decodable else { return fileData }
        var out = Data()
        if hasBOM { out.append(contentsOf: [0xEF, 0xBB, 0xBF]) }
        out.append(contentsOf: Array(text.utf8))
        return out
    }

    nonisolated override func data(ofType typeName: String) throws -> Data {
        MainActor.assumeIsolated {
            let encoded = encodedContent()
            lastEncoded = (encoded, decodable ? textToken : nil)
            return encoded
        }
    }

    // MARK: - Saving (ADR-0005)

    /// Pulls the live text from the editor; false when it did not answer (the mirror stays).
    /// Every answer is compared with the disk: text that is not there marks the document edited.
    @discardableResult
    func pullLiveContent() async -> Bool {
        guard decodable, let source = liveContentSource else { return false }
        // `text` was reloaded from disk and the page has not opened it yet: `text` is the live text.
        // A page that still has not opened it when the patience is over is told again and counts as
        // an editor that did not answer, so a user save warns instead of silently leaving out what
        // was typed into the stale page.
        if let since = editorBehindSince {
            guard ContinuousClock.now - since >= editorReloadPatience else { return true }
            editorBehindSince = .now
            onContentChanged?()
            return false
        }
        let epoch = (diskEpoch, pageOpenings), signals = changeSignals
        do {
            let live = try await Self.withTimeout(Self.liveContentTimeout) { try await source() }
            // Reloaded from disk, or opened again by a page, while this one was answering: the answer is the
            // document from before.
            guard epoch == (diskEpoch, pageOpenings) else { return true }
            let changed = live.token != textToken
            text = live.text
            textToken = live.token
            hasUncheckedChange = false
            take(answerTo: signals)
            registerContext()
            if !liveTextIsOnDisk, changed || !isDocumentEdited { updateChangeCount(.changeDone) }
            rememberTrustOnceSeen()
            return true
        } catch {
            return false
        }
    }

    /// The live text encodes to exactly the bytes last read from or written to the file.
    var liveTextIsOnDisk: Bool { encodedContent() == fileData }

    /// The mark goes on with the bytes, before the file takes its place: a safe save replaces the file and
    /// its attributes, and a copy or a draft is a new file. (A volume without extended attributes cannot
    /// keep it; the save itself must not fail for that.)
    nonisolated override func write(to url: URL, ofType typeName: String, for saveOperation: NSDocument.SaveOperationType, originalContentsURL absoluteOriginalContentsURL: URL?) throws {
        try super.write(to: url, ofType: typeName, for: saveOperation, originalContentsURL: absoluteOriginalContentsURL)
        MainActor.assumeIsolated { mark(url) }
    }

    private func mark(_ url: URL, throughLinks: Bool = true) {
        guard let quarantineValue, Quarantine.value(of: url) != quarantineValue else { return }
        Quarantine.setQuarantine(url, value: quarantineValue, throughLinks: throughLinks)
    }

    /// Every save path (Save, Save As, Save To, autosave, Duplicate, Versions) funnels through here
    /// and NSDocument writes `data(ofType:)` = the live text as last pulled. The pull itself happens
    /// in the user-facing entry points below, *before* NSDocument begins its file access: calling
    /// `super` from a later turn here deadlocks the activity queue (ADR-0030), so this override only
    /// does bookkeeping. Autosave therefore writes the mirror, at most ~0.5 s behind the editor; the
    /// completion names that text by its token, and the pull that follows a later edit marks the
    /// document edited again (ADR-0045).
    override func save(to url: URL, ofType typeName: String, for saveOperation: NSDocument.SaveOperationType, completionHandler: @escaping @Sendable (Error?) -> Void) {
        isOpening = false
        if let failure = Self.pipeInPlace(of: [url, fileURL]) ?? Self.folder(at: url) { return completionHandler(failure) }
        // Before the write, so that a window which shows that file does not load the new text as trusted.
        if isUntrusted { takeTrustAway(atPath: Self.resolved(url)) }
        super.save(to: url, ofType: typeName, for: saveOperation) { error in
            MainActor.assumeIsolated {
                if error == nil { self.didSave(saveOperation, to: url) }
                completionHandler(error)
            }
        }
    }

    /// Move To leads here.
    override func move(to url: URL, completionHandler: (@Sendable (Error?) -> Void)? = nil) {
        if let failure = Self.pipeInPlace(of: [url, fileURL]) ?? Self.folderInPlace(of: fileURL) ?? Self.folder(at: url) {
            completionHandler?(failure)
            return
        }
        super.move(to: url, completionHandler: completionHandler)
    }

    /// A file never takes the place of a folder. Only the destination counts: Save As elsewhere stays possible.
    private static func folder(at url: URL) -> Error? {
        guard isFolder(url) else { return nil }
        return CocoaError(.fileWriteUnknown, userInfo: [
            NSURLErrorKey: url,
            NSLocalizedFailureReasonErrorKey: "“\(url.lastPathComponent)” is a folder.",
            NSLocalizedRecoverySuggestionErrorKey: "Choose another name or place. Your text stays in the window.",
        ])
    }

    /// Only the document's own file moves with it: while a folder lies there instead, nothing is moved.
    private static func folderInPlace(of url: URL?) -> Error? {
        guard let url, isFolder(url) else { return nil }
        return CocoaError(.fileWriteUnknown, userInfo: [
            NSURLErrorKey: url,
            NSLocalizedFailureReasonErrorKey: "“\(url.lastPathComponent)” is a folder now.",
            NSLocalizedRecoverySuggestionErrorKey: "Put the file back and try again, or use Save As. Your text stays in the window.",
        ])
    }

    /// Links are followed.
    private static func isFolder(_ url: URL) -> Bool {
        var isFolder: ObjCBool = false
        return FileManager.default.fileExists(atPath: url.path, isDirectory: &isFolder) && isFolder.boolValue
    }

    /// macOS opens the file that a save replaces, and for Save As and Duplicate the document's own one, too
    /// (`NSFileCoordinator`). Where a pipe lies instead it would wait for good, and every later save and closing
    /// with it. The document stays edited, and with the pipe gone everything works again.
    private static func pipeInPlace(of urls: [URL?]) -> Error? {
        guard let pipe = urls.compactMap({ $0 }).first(where: OrdinaryFile.isSpecial) else { return nil }
        return CocoaError(.fileWriteUnknown, userInfo: [
            NSURLErrorKey: pipe,
            NSLocalizedFailureReasonErrorKey: "“\(pipe.lastPathComponent)” is not an ordinary file any more.",
            NSLocalizedRecoverySuggestionErrorKey: "Remove it or put the file back, and try again. Your text stays in the window.",
        ])
    }

    /// Before a user-initiated save: pull the live text; remember when the editor did not answer so the
    /// window can warn that the mirror was written (ADR-0005).
    private func pullBeforeUserSave() async {
        let pulled = await pullLiveContent()
        lastSaveUsedMirror = !pulled && decodable && liveContentSource != nil
    }

    /// User-initiated saves pull the live text first (outside any NSDocument file access), then proceed.
    override func save(_ sender: Any?) {
        Task { @MainActor in
            await self.pullBeforeUserSave()
            super.save(sender)
        }
    }

    override func saveAs(_ sender: Any?) {
        Task { @MainActor in
            await self.pullBeforeUserSave()
            super.saveAs(sender)
        }
    }

    override func saveTo(_ sender: Any?) {
        Task { @MainActor in
            await self.pullBeforeUserSave()
            super.saveTo(sender)
        }
    }

    /// Duplicate writes the current contents through `writeSafely`; the live text is pulled first.
    override func duplicate(_ sender: Any?) {
        Task { @MainActor in
            await self.pullBeforeUserSave()
            super.duplicate(sender)
        }
    }

    /// The copy has the mark through its bytes; trust the user gave the original holds for it as well. The
    /// copy is read and gets its window inside `super`, so it has to know while it reads.
    override func duplicate() throws -> NSDocument {
        if let failure = Self.pipeInPlace(of: [fileURL]) { throw failure } // would wait on the main thread
        Self.isCopyingTrusted = !isUntrusted && !trustAwaitsAnswer // it is written from the text native has
        defer { Self.isCopyingTrusted = false }
        return try super.duplicate()
    }

    private static var isCopyingTrusted = false

    /// Closing may save: pull first so the "Save changes?" path writes the live text.
    override func canClose(withDelegate delegate: Any, shouldClose shouldCloseSelector: Selector?, contextInfo: UnsafeMutableRawPointer?) {
        nonisolated(unsafe) let context = contextInfo
        Task { @MainActor in
            await self.pullBeforeUserSave()
            // Closing writes the mirror and says so, instead of dropping the change without a word.
            if self.hasUncheckedChange, !self.isDocumentEdited { self.updateChangeCount(.changeDone) }
            super.canClose(withDelegate: delegate, shouldClose: shouldCloseSelector, contextInfo: context)
        }
    }

    private func didSave(_ operation: NSDocument.SaveOperationType, to url: URL) {
        mark(url) // in case replacing the file kept the old attributes
        switch operation {
        case .saveOperation, .saveAsOperation, .autosaveInPlaceOperation, .autosaveAsOperation:
            // What we just wrote is what is on disk now; our own write is not an external change.
            if let lastEncoded { fileData = lastEncoded.data }
            // It may have been the text from before the edit that Trust was for.
            fileIsUnseen = fileIsUnseen && (textMayBeBehind || !liveTextIsOnDisk)
            fileIdentity = DiskFile.identity(at: url)
            rememberNetwork()
            // Saving through a link may have put a file in its place; that was us.
            resolvedPath = fileURL.map(Self.resolved)
            if hasConflict { hasConflict = false; onConflictChanged?() }
        default:
            break
        }
        // A copy written elsewhere gets no trust of its own, but must not find any there either.
        if !isTrusted || url == fileURL { rememberTrust(atPath: Self.resolved(url)) }
        if lastSaveUsedMirror {
            lastSaveUsedMirror = false
            onSavedFromMirror?()
        }
        if !hasUncheckedChange { onSaved?(operation, lastEncoded?.token) }
    }

    struct TimeoutError: Error {}

    /// Races `operation` against a timer without waiting for the loser: a task group would block
    /// until every child finished, and a bridge call to a dead web process may never finish. The loser is
    /// cancelled, which ends a timer or cooperative work; a call into a hung page is only abandoned.
    static func withTimeout<T: Sendable>(_ timeout: Duration, _ operation: @escaping @Sendable () async throws -> T) async throws -> T {
        let once = ResumeOnce()
        return try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<T, Error>) in
            once.add(Task {
                let result: Result<T, Error>
                do { result = .success(try await operation()) } catch { result = .failure(error) }
                if once.claim() { continuation.resume(with: result) }
            })
            once.add(Task {
                try? await Task.sleep(for: timeout)
                if once.claim() { continuation.resume(throwing: TimeoutError()) }
            })
        }
    }

    override func revert(toContentsOf url: URL, ofType typeName: String) throws {
        let before = (isUntrusted, untrustedReason)
        try super.revert(toContentsOf: url, ofType: typeName)
        // macOS keeps the mark with a version. Should one come without it, the file has to ask later as well.
        // Not through a link: that file may be somebody else's.
        if isUntrusted, url == fileURL, Self.isSamePath(Self.resolved(url), url.standardizedFileURL.path) { mark(url, throughLinks: false) }
        if hasConflict { hasConflict = false; onConflictChanged?() }
        onContentChanged?()
        if before != (isUntrusted, untrustedReason) { onPolicyChanged?() }
    }

    // NSDocument declares fileURL nonisolated; it is set on the main thread (open, Save As, rename).
    nonisolated override var fileURL: URL? {
        get { super.fileURL }
        set {
            let old = super.fileURL
            super.fileURL = newValue
            guard newValue != old else { return }
            MainActor.assumeIsolated {
                let oldPath = resolvedPath
                resolvedPath = newValue.map(Self.resolved)
                if let newValue {
                    // Save As, a first save, a rename and a move take along what the user said, and no more.
                    // (When a document is opened, AppKit sets this before it reads the content.)
                    if !isOpening || old != nil {
                        rememberTrust(atPath: Self.resolved(newValue))
                        // An answer for either path from before must not wait there for the way back.
                        if let old, let oldPath, DiskFile.identity(at: old) == nil { trustStore.forbidNetwork(path: oldPath) }
                        if !allowNetwork { trustStore.forbidNetwork(path: Self.resolved(newValue)) }
                        rememberNetwork()
                    }
                }
                registerContext()
                startWatching()
            }
        }
    }

    override func makeWindowControllers() {
        isOpening = false
        registerContext()
        startWatching()
        addWindowController(DocumentWindowController(document: self))
    }

    override func close() {
        watcher?.stop()
        watcher = nil
        mirrorTask?.cancel()
        askAgain?.cancel()
        MDViewRegistry.shared.unregister(docId)
        super.close()
    }

    func registerContext() {
        MDViewRegistry.shared.register(
            MDViewDocumentContext(
                folderURL: fileURL?.deletingLastPathComponent(),
                path: fileURL?.path,
                quarantined: showsUntrustedText,
                allowNetwork: allowNetwork && !showsUntrustedText, // amendment A1
                sourceProvider: { [weak self] in (self?.text ?? "", self?.hasBOM ?? false) }
            ),
            for: docId
        )
    }

    // MARK: - EditorHostDelegate (the editor's Host, ADR-0029)

    func editorDocumentInfo() -> [String: Any] {
        // Another page than the one Trust asked, and that one took its text along. Not when `text` came from
        // the disk since: then no page holds anything newer.
        if editorBehindSince == nil { takeTrustBackUnlessAnswered() }
        pageOpenings += 1
        // From here on the page shows `text`, so its answers are current again.
        editorHasOpened = true
        editorBehindSince = nil
        // Whatever an earlier page could not hand over went with it; this one holds `text`.
        hasUncheckedChange = false
        take(answerTo: changeSignals)
        rememberTrustOnceSeen()
        var info: [String: Any] = [
            "docId": docId,
            "text": text,
            "bom": hasBOM,
            "eol": eol,
            "quarantined": isUntrusted,
            "baseURL": MDViewSchemeHandler.origin(of: docId) + "/",
            "runtimeBaseURL": MDViewSchemeHandler.runtimeBaseURL,
            "readOnly": !decodable,
            "mode": editorStartMode,
        ]
        if let path = fileURL?.path { info["path"] = path }
        return info
    }

    func editorReadFile(_ relPath: String) throws -> Data {
        guard let folder = fileURL?.deletingLastPathComponent(),
              let file = PathGuard(root: folder).resolve(relPath)
        else { throw CocoaError(.fileReadNoSuchFile) }
        return try OrdinaryFile.data(at: file)
    }

    func editorSave() {
        save(nil)
    }

    func editorOpenExternal(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return }
        NSWorkspace.shared.open(url)
    }

    /// The editor's dirty flag is a hint. "Dirty" is taken at once and followed by a mirror pull, so the
    /// next write names a text this page knows (a page loaded over an unsaved mirror would otherwise
    /// answer every autosave with "dirty" again). "Clean" is relative to the editor's own baseline,
    /// which can be older than the file (an autosave it has not heard of yet), so the change count is
    /// cleared only when a pull shows the live text on disk and nothing changed meanwhile.
    func editorSetDirty(_ dirty: Bool) {
        // A read-only document has nothing to save; marking it would only rewrite the same bytes.
        guard decodable else { return }
        if dirty {
            updateChangeCount(.changeDone)
            editorContentChanged()
            return
        }
        let signals = changeSignals
        Task { @MainActor [weak self] in
            guard let self, await self.pullLiveContent() else { return }
            guard signals == self.changeSignals, self.liveTextIsOnDisk, self.isDocumentEdited else { return }
            self.updateChangeCount(.changeCleared)
            self.rememberTrustOnceSeen()
        }
    }

    func editorSavedUnconfirmed() {
        onSavedUnconfirmed?()
    }

    func editorRequestMode(_ mode: String) {
        onModeRequested?(mode)
    }

    /// Debounced mirror pull: keeps `text` close to the editor for Split re-rendering and crash saves,
    /// and is where an edit the editor did not announce is noticed (the pull compares with the disk).
    func editorContentChanged() {
        changeSignals += 1
        mirrorTask?.cancel()
        mirrorTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled, let self else { return }
            if await self.pullLiveContent() {
                self.onLiveContentChanged?()
            } else if self.decodable {
                // The editor reported a change and cannot show it: a change that cannot be checked counts.
                self.hasUncheckedChange = true
                self.keepAsking()
                if !self.isDocumentEdited { self.updateChangeCount(.changeDone) }
            }
        }
    }

    /// A page that stalled and recovered says nothing by itself, and its text is still only there: ask
    /// again, less and less often, until it answers. The answer is compared with the disk like any other.
    /// `afresh` begins with the short pause again: an earlier page may have brought it to the long one.
    private func keepAsking(afresh: Bool = false) {
        if afresh {
            askAgain?.cancel()
            askAgain = nil
        }
        guard askAgain == nil else { return }
        askAgain = Task { @MainActor [weak self] in
            var delay = Duration.seconds(1)
            while self?.textMayBeBehind == true, !Task.isCancelled {
                try? await Task.sleep(for: delay)
                delay = min(delay * 2, .seconds(30))
                guard let self, self.textMayBeBehind, !Task.isCancelled else { break }
                if await self.pullLiveContent(), !self.textMayBeBehind { self.onLiveContentChanged?() }
            }
            // A cancelled one has been replaced, or the document is closed.
            if !Task.isCancelled { self?.askAgain = nil }
        }
    }

    func editorReportPosition(line: Int, cursorLine: Int, cursorColumn: Int) {
        onPositionReported?(line, cursorLine, cursorColumn)
    }

    // MARK: - Trust and network policy (ADR-0007)

    /// The user trusts this quarantined document: scripts run once the page has said which text that is, or at
    /// once when no page shows the document. The file is not modified.
    func trustDocument() {
        guard isQuarantined else { return }
        isTrusted = true
        // While somebody types, the page says nothing for a moment: ask it, and count as behind until it answers.
        if editorHasOpened, decodable, liveContentSource != nil {
            changeSignals += 1
            trustQuestion = changeSignals
            trustPressedAt = .now
            Task { [weak self] in
                try? await Task.sleep(for: Self.trustPatience)
                if self?.isTrustHeldUp == true { self?.onTrustHeldUp?() }
            }
            // One that is still starting cannot answer yet. That is no edit, only a question to ask again.
            Task { if await !self.pullLiveContent() || self.trustAwaitsAnswer { self.keepAsking(afresh: true) } }
        }
        // An edit may be known before its text is.
        fileIsUnseen = isDocumentEdited || textMayBeBehind || !liveTextIsOnDisk
        // For the file the text on screen came from. The path may lead elsewhere by now, and in a conflict
        // the other file only waits.
        if fileURL != nil, let resolvedPath { rememberTrust(atPath: resolvedPath) }
        registerContext()
        onPolicyChanged?()
    }

    /// `text` is what the page showed at this signal. When Trust waited for that, the Read view loads again with
    /// the scripts of the text the user saw.
    private func take(answerTo signals: Int) {
        let before = showsUntrustedText
        answeredSignals = signals
        guard before != showsUntrustedText else { return }
        registerContext()
        onPolicyChanged?()
    }

    /// The page is gone, and what will be shown is the text native has, perhaps with the very script the user
    /// had taken out. Nothing was remembered yet; the banner asks again.
    func takeTrustBackUnlessAnswered() {
        guard isTrusted, isQuarantined, trustAwaitsAnswer else { return }
        trustQuestion = nil
        isTrusted = false
        untrustedReason = .unanswered
        fileIsUnseen = false
        loseNetwork()
        registerContext()
        onPolicyChanged?()
    }

    /// The text on screen turned out to be the one on disk, so no save will come to remember it.
    private func rememberTrustOnceSeen() {
        guard isTrusted, fileIsUnseen, !textMayBeBehind, liveTextIsOnDisk, !isDocumentEdited else { return }
        fileIsUnseen = false
        if fileURL != nil, let resolvedPath { rememberTrust(atPath: resolvedPath) }
    }

    func setAllowNetwork(_ allowed: Bool) {
        guard allowNetwork != allowed else { return }
        allowNetwork = allowed
        if !allowed, let resolvedPath { trustStore.forbidNetwork(path: resolvedPath) }
        rememberNetwork()
        registerContext()
        onPolicyChanged?()
    }

    /// While the document is open the permission is the document's: a save, a change it took in from disk and
    /// a new name take it along. What is found at the path later has it only if it is that same file. The path
    /// is the real one, as for trust, or the two answers would part when a file is opened through a link.
    private func rememberNetwork() {
        guard allowNetwork, !isUntrusted, let resolvedPath, let fileIdentity else { return }
        trustStore.allowNetwork(path: resolvedPath, file: fileIdentity)
    }

    /// Whoever trusts what is there now has said nothing about its use of the network.
    private func loseNetwork() {
        allowNetwork = false
        if let resolvedPath { trustStore.forbidNetwork(path: resolvedPath) }
    }

    /// There is no print operation yet; AppKit would answer with an error.
    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(printDocument(_:)) || item.action == #selector(runPageLayout(_:)) { return false }
        // Both read the document's file and would probably wait on the main thread, as Duplicate does.
        let readsTheFile = item.action == #selector(revertToSaved(_:)) || item.action == #selector(browseVersions(_:))
        if readsTheFile, Self.pipeInPlace(of: [fileURL]) != nil { return false }
        return super.validateUserInterfaceItem(item)
    }

    // MARK: - Quit

    /// Fetches what the editor holds and native has not heard of, and marks the document if that is not on
    /// disk. False when a page that shows the document does not answer: one that hangs cannot even report
    /// a change, so every silence counts.
    func answersBeforeQuit() async -> Bool {
        let answered = await pullLiveContent()
        return answered || !decodable || !(editorHasOpened || hasUncheckedChange)
    }

    // MARK: - External changes (ADR-0013, ADR-0024, ADR-0030)

    /// Coordinated writes by other apps arrive here (NSDocument is an NSFilePresenter).
    nonisolated override func presentedItemDidChange() {
        super.presentedItemDidChange()
        Task { @MainActor in
            self.watcher?.followPath()
            self.reloadIfChangedOnDisk()
        }
    }

    /// NSDocument refuses to autosave over a file newer than the one it knows. Once the document holds the
    /// file's bytes, that file is the one it knows.
    private func adopt(_ file: DiskFile) {
        fileModificationDate = file.modified
        rememberNetwork()
    }

    private func startWatching() {
        watcher?.stop()
        watcher = nil
        guard let url = fileURL else { return }
        watcher = FileWatcher(url: url) { [weak self] in self?.reloadIfChangedOnDisk() }
    }

    /// Re-reads the file. When the bytes differ: with no unsaved edits the text is replaced and every view
    /// reloads; with unsaved edits nothing is overwritten and the conflict banner is raised instead.
    @discardableResult
    func reloadIfChangedOnDisk() -> Bool {
        guard let url = fileURL, let file = try? DiskFile(url) else { return false }
        guard file.data != fileData else {
            // Only touched, or another file with the same bytes.
            lookAt(file, at: url)
            adopt(file)
            return false
        }
        // An edit the editor could not hand over is not in the change count, but it is an edit.
        if isDocumentEdited || hasUncheckedChange {
            if !hasConflict {
                hasConflict = true
                onConflictChanged?()
            }
            return false
        }
        lookAt(file, at: url) { apply(data: file.data) }
        adopt(file)
        onContentChanged?()
        return true
    }

    /// The path with every link followed. Of a file that is missing just now the folder still counts.
    private static func resolved(_ url: URL) -> String {
        if FileManager.default.fileExists(atPath: url.path) { return url.resolvingSymlinksInPath().path }
        return url.deletingLastPathComponent().resolvingSymlinksInPath().appendingPathComponent(url.lastPathComponent).path
    }

    private static func isSamePath(_ a: String, _ b: String) -> Bool { a.caseInsensitiveCompare(b) == .orderedSame }

    /// Why a file is read. A look follows what other programs do to it. The two others replace the text on
    /// screen because the user says so; and an older version may come without the mark it had.
    private enum ReadReason { case look, conflict, revert }

    /// The content at `url` is about to become the document's, and its mark with it. The first time, what is
    /// remembered decides about trust. After that the content replaces another one, and trust can only be
    /// lost: with another mark, or when the document's path now leads through a link to another place than
    /// before. That is another file even with an equal mark, which every file of one downloaded archive has;
    /// one without a mark is given one, so that saving and opening it later still ask. A path that leads
    /// through no link is no alarm: a renamed case, or a link that an editor's save replaced with a file.
    /// Other bytes in a marked file are another content, also with an equal mark, and nobody has trusted them
    /// (unless another window of the same file has just saved them). That holds for an older version which
    /// Revert puts in place as well: it may have the very script the user took out before they trusted it.
    private func take(_ file: DiskFile, at url: URL, for reason: ReadReason) {
        let mark = file.mark, hadTrust = isQuarantined && isTrusted
        var becameLink = false
        let becameOther = (file.data != fileData || fileIsUnseen && reason != .look) && !isRemembered(at: url, content: file.data)
        let isFirst = !hasRead
        hasRead = true
        if url == fileURL || fileURL == nil { fileIdentity = file.identity }
        if url == fileURL {
            let resolved = Self.resolved(url)
            if let resolvedPath { becameLink = !Self.isSamePath(resolved, resolvedPath) && !Self.isSamePath(resolved, url.standardizedFileURL.path) }
            resolvedPath = resolved
        }
        // Not for a document made in Inlay: once it has a window or is saved, a file never opens it.
        guard !isFirst || !isOpening else {
            quarantineValue = mark
            // `url` is the document's file, or what AppKit opens in its place (a draft, for one without a file).
            isTrusted = Self.isCopyingTrusted || isRemembered(at: url, content: file.data)
            if let fileURL, url != fileURL { fileIdentity = DiskFile.identity(at: fileURL) }
            allowNetwork = trustStore.allowsNetwork(path: Self.resolved(fileURL ?? url), file: fileIdentity)
            // Other contents than the file's own say nothing about the file.
            if isUntrusted { if url == fileURL { loseNetwork() } else { allowNetwork = false } }
            return
        }
        defer { if isUntrusted { loseNetwork() } }
        if let mark, mark != quarantineValue {
            quarantineValue = mark
            isTrusted = false
            untrustedReason = becameLink ? .link : hadTrust ? .changed : .download
        } else if becameLink {
            if mark == nil { quarantineValue = Quarantine.newValue() }
            isTrusted = false
            untrustedReason = .link
        } else if becameOther, mark != nil || reason == .revert && quarantineValue != nil {
            isTrusted = false
            if hadTrust { untrustedReason = .changed }
        }
    }

    /// The document is about to stand for what is at `url` now. `take` runs once the policy fits the new
    /// content, so that nothing is served under the old one; the window hears of a change afterwards.
    private func lookAt(_ file: DiskFile, at url: URL, for reason: ReadReason = .look, apply: () -> Void = {}) {
        let before = (isUntrusted, untrustedReason)
        take(file, at: url, for: reason)
        registerContext()
        apply()
        if before != (isUntrusted, untrustedReason) { onPolicyChanged?() }
    }

    /// Conflict resolution: drop the unsaved edits and take the file as it is on disk.
    func resolveConflictByReloading() {
        guard let url = fileURL, let file = try? DiskFile(url) else { return }
        lookAt(file, at: url, for: .conflict) { apply(data: file.data) }
        adopt(file)
        updateChangeCount(.changeCleared)
        hasConflict = false
        onConflictChanged?()
        onContentChanged?()
    }

    /// Conflict resolution: keep editing; the next explicit save asks before overwriting (NSDocument's own check).
    func dismissConflict() {
        guard hasConflict else { return }
        hasConflict = false
        onConflictChanged?()
    }
}
