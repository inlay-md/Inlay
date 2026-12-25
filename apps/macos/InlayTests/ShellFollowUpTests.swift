// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import WebKit
import XCTest

/// MH-36: the modification date after an external change, saving while the editor does not answer,
/// an edit just before Quit, and which file a document belongs to when its folder is moved.
final class ShellFollowUpTests: XCTestCase {
    private func temporaryFolder() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
            .appendingPathComponent("inlay-follow-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    @MainActor private func waitUntil(timeout: TimeInterval = 5, _ condition: () -> Bool) async throws -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition(), Date() < deadline { try await Task.sleep(for: .milliseconds(25)) }
        return condition()
    }

    /// Opened by the document controller, as the app does it: with a file presenter and the file's date.
    @MainActor private func openAsTheAppDoes(_ url: URL) async throws -> (MarkdownDocument, EditorWebView) {
        TestSupport.openWindows(in: .source, for: self)
        let (opened, _) = try await NSDocumentController.shared.openDocument(withContentsOf: url, display: true)
        let doc = try XCTUnwrap(opened as? MarkdownDocument)
        addTeardownBlock { @MainActor in doc.close() }
        let editor = try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController).editorView
        let ready = try await TestSupport.poll(editor, "window.inlayEditor ? 'ready' : ''", timeout: 20)
        XCTAssertEqual(ready, "ready")
        return (doc, editor)
    }

    @MainActor private func type(_ text: String, into editor: EditorWebView) async throws {
        _ = try await editor.evaluateJavaScript("window.inlayEditor.view.dispatch({ changes: { from: 0, insert: \(EditorWebView.jsString(text)) } }); true")
    }

    @MainActor private func autosave(_ doc: MarkdownDocument) async -> Error? {
        await withCheckedContinuation { (continuation: CheckedContinuation<Error?, Never>) in
            doc.autosave(withImplicitCancellability: false) { error in
                nonisolated(unsafe) let result = error
                continuation.resume(returning: result)
            }
        }
    }

    // MARK: The modification date

    /// NSDocument refuses to autosave over a file that is newer than the one it knows. After Inlay has
    /// taken the other application's bytes, that newer file is the one it knows.
    @MainActor func testAnEditAfterAnAdoptedExternalChangeIsSaved() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# One\n".utf8).write(to: url)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -3600)], ofItemAtPath: url.path)
        let (doc, editor) = try await openAsTheAppDoes(url)
        try Data("# Theirs\n".utf8).write(to: url)
        let adopted = try await waitUntil { doc.text == "# Theirs\n" }
        XCTAssertTrue(adopted)
        let shown = try await TestSupport.poll(editor, "window.inlayEditor.getContent() === '# Theirs\\n' ? 'yes' : ''")
        XCTAssertEqual(shown, "yes")
        try await type("MINE ", into: editor)
        let edited = try await waitUntil { doc.isDocumentEdited && doc.text.hasPrefix("MINE ") }
        XCTAssertTrue(edited)
        let error = await autosave(doc)
        XCTAssertNil(error, "nothing changed on disk since the change was taken")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "MINE # Theirs\n")
    }

    /// The same through a real Save, as QA found it: "The file has been changed by another application".
    @MainActor func testSavingAfterAnAdoptedExternalChangeWorks() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# One\n".utf8).write(to: url)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -3600)], ofItemAtPath: url.path)
        let (doc, editor) = try await openAsTheAppDoes(url)
        for round in 1...2 {
            try Data("# Theirs \(round)\n".utf8).write(to: url)
            let adopted = try await waitUntil { doc.text == "# Theirs \(round)\n" }
            XCTAssertTrue(adopted)
            let shown = try await TestSupport.poll(editor, "window.inlayEditor.getContent() === '# Theirs \(round)\\n' ? 'yes' : ''")
            XCTAssertEqual(shown, "yes")
            try await type("MINE ", into: editor)
            let edited = try await waitUntil { doc.isDocumentEdited && doc.text.hasPrefix("MINE ") }
            XCTAssertTrue(edited)
            let error = await withCheckedContinuation { (continuation: CheckedContinuation<Error?, Never>) in
                doc.save(to: url, ofType: MarkdownDocument.markdownType, for: .saveOperation) { error in
                    nonisolated(unsafe) let result = error
                    continuation.resume(returning: result)
                }
            }
            XCTAssertNil(error)
            XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "MINE # Theirs \(round)\n")
            XCTAssertFalse(doc.isDocumentEdited)
        }
    }

    @MainActor func testAConflictStillStopsTheAutosave() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# One\n".utf8).write(to: url)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -3600)], ofItemAtPath: url.path)
        let (doc, editor) = try await openAsTheAppDoes(url)
        try await type("MINE ", into: editor)
        let edited = try await waitUntil { doc.isDocumentEdited && doc.text.hasPrefix("MINE ") }
        XCTAssertTrue(edited)
        try Data("# Theirs\n".utf8).write(to: url)
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.hasConflict)
        let known = try XCTUnwrap(doc.fileModificationDate)
        XCTAssertLessThan(known, Date(timeIntervalSinceNow: -1800), "the newer file was not taken, so it stays unknown to NSDocument")
        let error = await autosave(doc)
        XCTAssertNotNil(error, "NSDocument refuses")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "# Theirs\n")
        doc.resolveConflictByReloading()
    }

    // MARK: Every pull fails

    /// The page answers events but not pulls. Each autosave writes the same mirror; if the page is told,
    /// it answers "dirty", and the document would be marked and autosaved again without end.
    @MainActor func testAnEditorThatCannotBeAskedDoesNotCauseSaveAfterSave() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# One\n".utf8).write(to: url)
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        defer { doc.close() }
        doc.liveContentSource = { throw EditorWebView.EditorError.noContent }
        var saves = 0
        doc.onSaved = { _, _ in
            saves += 1
            doc.editorSetDirty(true) // what page.ts does when it cannot name the text
        }
        doc.editorSetDirty(true)
        for _ in 0..<5 {
            try await Task.sleep(for: .milliseconds(250))
            if doc.isDocumentEdited { _ = await autosave(doc) }
        }
        XCTAssertLessThanOrEqual(saves, 1, "the mirror is on disk; writing it again tells nobody anything")
        XCTAssertFalse(doc.isDocumentEdited)

        // New typing is a new reason to save, and closing must not lose the fact that something is unsaved.
        doc.editorContentChanged()
        let marked = try await waitUntil { doc.isDocumentEdited }
        XCTAssertTrue(marked, "a change that cannot be checked still counts once")
    }

    private final class CloseDelegate: NSObject {
        @objc func document(_ document: NSDocument, shouldClose: Bool, contextInfo: UnsafeMutableRawPointer?) {}
    }

    /// Opens a document whose editor is played by `answer` and brings it to the state after a failed
    /// pull and an autosave: native looks clean, the editor holds something nobody has seen.
    @MainActor private func openUnchecked(_ answer: @escaping @MainActor () throws -> LiveContent) async throws -> (MarkdownDocument, URL) {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# One\n".utf8).write(to: url)
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        addTeardownBlock { @MainActor in doc.close() }
        doc.liveContentSource = { try answer() }
        doc.editorContentChanged()
        let marked = try await waitUntil { doc.isDocumentEdited }
        XCTAssertTrue(marked)
        let error = await autosave(doc)
        XCTAssertNil(error)
        XCTAssertFalse(doc.isDocumentEdited)
        return (doc, url)
    }

    /// Native looks clean, but the editor holds typing that could not be fetched: a file that changes on
    /// disk now must raise the conflict, not replace it.
    @MainActor func testAnExternalChangeDoesNotReplaceAnUncheckedEdit() async throws {
        let (doc, url) = try await openUnchecked { throw EditorWebView.EditorError.noContent }
        var replaced = false
        doc.onContentChanged = { replaced = true }
        try Data("# Theirs\n".utf8).write(to: url)
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.hasConflict)
        XCTAssertFalse(replaced)
        XCTAssertNotEqual(doc.text, "# Theirs\n")
    }

    /// A page that stalls once and recovers says nothing by itself: native has to ask again.
    @MainActor func testAnEditorThatRecoversIsAskedAgain() async throws {
        var stalled = true
        let (doc, _) = try await openUnchecked {
            if stalled { throw EditorWebView.EditorError.noContent }
            return LiveContent(text: "# One\ntyped during the stall\n", token: "page-2")
        }
        stalled = false
        let found = try await waitUntil(timeout: 6) { doc.text.contains("typed during the stall") && doc.isDocumentEdited }
        XCTAssertTrue(found)
    }

    @MainActor func testClosingWhileAChangeCannotBeCheckedWarns() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# One\n".utf8).write(to: url)
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        defer { doc.close() }
        doc.liveContentSource = { throw EditorWebView.EditorError.noContent }
        var warned = false
        doc.onSavedFromMirror = { warned = true }
        doc.editorContentChanged()
        let marked = try await waitUntil { doc.isDocumentEdited }
        XCTAssertTrue(marked)
        _ = await autosave(doc)
        let closer = CloseDelegate()
        doc.canClose(withDelegate: closer, shouldClose: #selector(CloseDelegate.document(_:shouldClose:contextInfo:)), contextInfo: nil)
        let warnedInTime = try await waitUntil { warned }
        XCTAssertTrue(warnedInTime, "the text the editor could not hand over is not dropped in silence")
    }

    // MARK: Quit

    /// AppKit saves edited documents before it asks the delegate, so an edit that native has not heard
    /// of yet (300 ms debounce in the page, 150 ms here) is the delegate's to save.
    @MainActor func testAnEditJustBeforeQuitIsSaved() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# One\n".utf8).write(to: url)
        let (doc, editor) = try await openAsTheAppDoes(url)
        try await type("LAST ", into: editor)
        // As after an autosave the page has not heard of: the editor is ahead and native believes it is clean.
        doc.updateChangeCount(.changeCleared)
        let delegate = AppDelegate()
        var replies: [Bool] = []
        delegate.replyToTerminate = { replies.append($0) }
        let answer = delegate.applicationShouldTerminate(NSApp)
        XCTAssertEqual(answer, .terminateLater)
        let replied = try await waitUntil { !replies.isEmpty }
        XCTAssertTrue(replied)
        XCTAssertEqual(replies, [true])
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "LAST # One\n")
    }

    /// With an edited document open, AppKit reviews, then saves and closes everything, and only then asks
    /// the delegate (tried with a small app). What it saves is the text native holds when the review ends.
    @MainActor func testTheLastWordsInAnEditedDocumentAreSavedAtQuit() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# One\n".utf8).write(to: url)
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        doc.fileType = MarkdownDocument.markdownType
        TestSupport.openWindows(in: .source, for: self)
        NSDocumentController.shared.addDocument(doc)
        addTeardownBlock { @MainActor in doc.close() }
        doc.makeWindowControllers()
        doc.showWindows()
        var held = LiveContent(text: "FIRST # One\n", token: "page-1")
        doc.liveContentSource = { held }
        await doc.pullLiveContent()
        XCTAssertTrue(doc.isDocumentEdited)
        held = LiveContent(text: "LAST FIRST # One\n", token: "page-2") // native has not heard of it yet
        XCTAssertTrue(NSDocumentController.shared is DocumentController, "\(Swift.type(of: NSDocumentController.shared))")
        let reviewer = ReviewDelegate()
        NSDocumentController.shared.reviewUnsavedDocuments(withAlertTitle: nil, cancellable: true, delegate: reviewer, didReviewAllSelector: #selector(ReviewDelegate.documentController(_:didReviewAll:contextInfo:)), contextInfo: nil)
        let done = try await waitUntil(timeout: 10) { reviewer.answer != nil }
        XCTAssertTrue(done)
        XCTAssertEqual(reviewer.answer, true)
        XCTAssertEqual(doc.text, "LAST FIRST # One\n", "native holds the last words before AppKit saves")
        XCTAssertTrue(doc.isDocumentEdited)
        let error = await autosave(doc)
        XCTAssertNil(error)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "LAST FIRST # One\n")
    }

    private final class ReviewDelegate: NSObject {
        var answer: Bool?
        @objc func documentController(_ controller: NSDocumentController, didReviewAll: Bool, contextInfo: UnsafeMutableRawPointer?) { answer = didReviewAll }
    }

    /// An editor that never answers must not hold Quit, and must not be passed over in silence.
    @MainActor func testQuitGoesOnWithoutASilentEditorAndSaysSo() async throws {
        let url = try temporaryFolder().appendingPathComponent("silent.md")
        try Data("# One\n".utf8).write(to: url)
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        addTeardownBlock { @MainActor in doc.close() }
        doc.liveContentSource = { throw EditorWebView.EditorError.noContent }
        doc.editorContentChanged()
        let unchecked = try await waitUntil { doc.hasUncheckedChange }
        XCTAssertTrue(unchecked)
        let (warn, patience) = (LastWords.warn, LastWords.patience)
        defer { (LastWords.warn, LastWords.patience) = (warn, patience) }
        var warned: [String] = [], calls = 0
        LastWords.warn = { warned = $0 }
        LastWords.ask([doc], save: false) { error in XCTAssertNil(error); calls += 1 }
        let answered = try await waitUntil { calls > 0 }
        XCTAssertTrue(answered)
        XCTAssertEqual(warned.count, 1)
        // A pull that hangs: the limit answers, once.
        LastWords.patience = 0.3
        doc.liveContentSource = { try await Task.sleep(for: .seconds(1)); throw EditorWebView.EditorError.noContent }
        calls = 0
        LastWords.ask([doc], save: false) { _ in calls += 1 }
        try await Task.sleep(for: .milliseconds(700))
        XCTAssertEqual(calls, 1)
        try await Task.sleep(for: .milliseconds(1000))
        XCTAssertEqual(calls, 1)
    }

    /// A page that hangs while the user types cannot even report the change.
    @MainActor func testQuitNamesAnEditorThatHangsWithoutHavingReportedAnything() async throws {
        XCTExpectFailure("only documents with a reported change are named (fixed in the next commit)")
        let url = try temporaryFolder().appendingPathComponent("hung.md")
        try Data("# One\n".utf8).write(to: url)
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        addTeardownBlock { @MainActor in doc.close() }
        _ = doc.editorDocumentInfo() // the page has opened it
        doc.liveContentSource = { throw EditorWebView.EditorError.notResponsive }
        let warn = LastWords.warn
        defer { LastWords.warn = warn }
        var warned: [String] = [], calls = 0
        LastWords.warn = { warned = $0 }
        LastWords.ask([doc], save: false) { _ in calls += 1 }
        let answered = try await waitUntil { calls > 0 }
        XCTAssertTrue(answered)
        XCTAssertEqual(warned.count, 1)
    }

    /// The editors may take seconds to answer, and the user presses the shortcut again.
    @MainActor func testASecondQuitWhileTheFirstIsAskingIsRefused() async throws {
        XCTExpectFailure("both go on to AppKit's review (fixed in the next commit)")
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# One\n".utf8).write(to: url)
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        doc.fileType = MarkdownDocument.markdownType
        NSDocumentController.shared.addDocument(doc)
        addTeardownBlock { @MainActor in doc.close() }
        doc.liveContentSource = { try await Task.sleep(for: .milliseconds(600)); return LiveContent(text: "# One\n", token: "page-1") }
        let selector = #selector(ReviewDelegate.documentController(_:didReviewAll:contextInfo:))
        let (first, second) = (ReviewDelegate(), ReviewDelegate())
        NSDocumentController.shared.reviewUnsavedDocuments(withAlertTitle: nil, cancellable: true, delegate: first, didReviewAllSelector: selector, contextInfo: nil)
        NSDocumentController.shared.reviewUnsavedDocuments(withAlertTitle: nil, cancellable: true, delegate: second, didReviewAllSelector: selector, contextInfo: nil)
        let both = try await waitUntil(timeout: 10) { first.answer != nil && second.answer != nil }
        XCTAssertTrue(both)
        XCTAssertEqual(first.answer, true)
        XCTAssertEqual(second.answer, false)
    }

    // MARK: Which file is it?

    /// Moving a parent folder raises no event on the file, so the watch would stay on the moved one.
    @MainActor func testTheWatchReturnsToThePathWhenAnotherFileIsThere() async throws {
        let project = try temporaryFolder().appendingPathComponent("project", isDirectory: true)
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        let url = project.appendingPathComponent("doc.md")
        try Data("one".utf8).write(to: url)
        var latest = ""
        let watcher = FileWatcher(url: url, debounce: 0.05, checkInterval: .milliseconds(200)) { latest = (try? String(contentsOf: url, encoding: .utf8)) ?? latest }
        defer { watcher.stop() }
        try await Task.sleep(for: .milliseconds(300))
        try FileManager.default.moveItem(at: project, to: project.deletingLastPathComponent().appendingPathComponent("aside"))
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(latest, "", "a file that only moved is no news; NSDocument decides whether to follow it")
        try FileManager.default.createDirectory(at: project, withIntermediateDirectories: true)
        try Data("two".utf8).write(to: url)
        let found = try await waitUntil(timeout: 3) { latest == "two" }
        XCTAssertTrue(found)
        try Data("three".utf8).write(to: url)
        let watched = try await waitUntil(timeout: 3) { latest == "three" }
        XCTAssertTrue(watched)
    }

    /// Another process, as a terminal or `git` would be: AppKit treats this process's own changes differently.
    private func shell(_ command: String, in folder: URL) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", command]
        process.currentDirectoryURL = folder
        try process.run()
        process.waitUntilExit()
        XCTAssertEqual(process.terminationStatus, 0, command)
    }

    /// QA's sequence on #26: recreate once, move the folder aside, put a new one in its place, write later.
    /// A pin: QA saw the later write missed in the running app; in the test host AppKit's file presenter
    /// reports it even without the watcher.
    @MainActor func testLaterWritesAreSeenAfterTheFolderWasReplaced() async throws {
        let base = try temporaryFolder()
        try shell("mkdir folder && printf '# One\\n' > folder/doc.md", in: base)
        let url = base.appendingPathComponent("folder/doc.md")
        let (doc, _) = try await openAsTheAppDoes(url)
        try shell("rm folder/doc.md && sleep 0.5 && printf '# Again\\n' > folder/doc.md", in: base)
        let again = try await waitUntil { doc.text == "# Again\n" }
        XCTAssertTrue(again)
        try await Task.sleep(for: .seconds(1))
        try shell("mv folder aside && mkdir folder && printf '# New\\n' > folder/doc.md", in: base)
        let taken = try await waitUntil(timeout: 12) { doc.text == "# New\n" }
        XCTAssertTrue(taken, "text \(doc.text), at \(doc.fileURL?.path ?? "nil")")
        XCTAssertEqual(doc.fileURL?.path, url.path, "a file at the path wins")
        try shell("printf '# Later\\n' > folder/doc.md", in: base)
        let later = try await waitUntil(timeout: 12) { doc.text == "# Later\n" }
        XCTAssertTrue(later, "text \(doc.text)")
        XCTAssertEqual(try String(contentsOf: base.appendingPathComponent("aside/doc.md"), encoding: .utf8), "# Again\n", "the moved file is not touched")
    }

    @MainActor func testADocumentFollowsItsFileWhenNothingTakesItsPlace() async throws {
        let folder = try temporaryFolder().appendingPathComponent("folder", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appendingPathComponent("doc.md")
        try Data("# One\n".utf8).write(to: url)
        let (doc, _) = try await openAsTheAppDoes(url)
        let moved = folder.deletingLastPathComponent().appendingPathComponent("moved")
        try FileManager.default.moveItem(at: folder, to: moved)
        let file = moved.appendingPathComponent("doc.md")
        let followed = try await waitUntil(timeout: 6) { doc.fileURL?.path == file.path }
        XCTAssertTrue(followed, "\(doc.fileURL?.path ?? "nil")")
        try Data("# Two\n".utf8).write(to: file)
        let seen = try await waitUntil { doc.text == "# Two\n" }
        XCTAssertTrue(seen, "and is watched there")
    }
}
