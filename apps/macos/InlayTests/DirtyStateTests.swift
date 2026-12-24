// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import XCTest

/// Native owns dirty state (ADR-0045): the document compares the live text with the bytes on disk,
/// a save names the text it wrote, and an answer from before a reload from disk is dropped.
/// These run without a webview; `liveContentSource` plays the editor page.
final class DirtyStateTests: XCTestCase {
    /// What the "editor" answers next; tests swap the text and the token.
    @MainActor private final class FakeEditor {
        var text: String
        var token: String
        var pulls = 0
        /// When set, a pull waits here until the test lets it go.
        var gate: CheckedContinuation<Void, Never>?
        var holdNextPull = false
        var onHeld: (() -> Void)?

        init(text: String, token: String) {
            self.text = text
            self.token = token
        }

        func answer() async -> LiveContent {
            pulls += 1
            let content = LiveContent(text: text, token: token)
            if holdNextPull {
                holdNextPull = false
                await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                    gate = continuation
                    onHeld?()
                }
            }
            return content
        }

        func release() {
            gate?.resume()
            gate = nil
        }
    }

    @MainActor private func openDocument(_ content: String) throws -> (MarkdownDocument, URL, FakeEditor) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-dirty-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("doc.md")
        try Data(content.utf8).write(to: url)
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        let editor = FakeEditor(text: content, token: "page-0")
        doc.liveContentSource = { await editor.answer() }
        return (doc, url, editor)
    }

    @MainActor private func waitUntil(timeout: TimeInterval = 5, _ condition: () -> Bool) async throws -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() && Date() < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        return condition()
    }

    @MainActor private func autosave(_ doc: MarkdownDocument, to url: URL) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            doc.save(to: url, ofType: MarkdownDocument.markdownType, for: .autosaveInPlaceOperation) { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }

    /// Rule 2 of ADR-0045 writes whatever differs from the disk, so a text that does not even encode
    /// back to the bytes it was decoded from must never count as live text. Two byte order marks:
    /// the decoder drops the second one.
    @MainActor func testATextThatDoesNotEncodeBackToTheFileIsNeverWritten() async throws {
        let bytes = Data([0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF, 0x61, 0x0A])
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-dirty-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("two-marks.md")
        try bytes.write(to: url)
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        defer { doc.close() }
        XCTAssertTrue(doc.liveTextIsOnDisk, "what was read encodes back to what was read")
        XCTAssertFalse(doc.decodable, "a text that cannot be written back faithfully is not editable")
        XCTAssertEqual(doc.editorDocumentInfo()["readOnly"] as? Bool, true)
        let text = doc.text
        doc.liveContentSource = { LiveContent(text: text, token: "page-1") }
        _ = await doc.pullLiveContent()
        XCTAssertFalse(doc.isDocumentEdited, "nobody edited anything")
        doc.editorSetDirty(true)
        XCTAssertFalse(doc.isDocumentEdited, "a read-only document is never marked")
        try await autosave(doc, to: url)
        XCTAssertEqual(try Data(contentsOf: url), bytes, "every write is the original bytes")
    }

    /// A reload request that the page never answered must not turn Save into a silent no-op: past the
    /// patience the page counts as an editor that did not answer, and the user gets the existing warning.
    @MainActor func testASaveWhileThePageHasBeenBehindTooLongWarns() async throws {
        let (doc, url, editor) = try openDocument("# One\n")
        defer { doc.close() }
        _ = doc.editorDocumentInfo()
        var warned = false
        doc.onSavedFromMirror = { warned = true }
        try Data("# Theirs\n".utf8).write(to: url)
        XCTAssertTrue(doc.reloadIfChangedOnDisk())
        doc.editorReloadPatience = .zero
        let answered = await doc.pullLiveContent()
        XCTAssertFalse(answered, "a page that never reopened the document did not answer")
        doc.updateChangeCount(.changeDone)
        doc.save(nil)
        let warnedInTime = try await waitUntil { warned }
        XCTAssertTrue(warnedInTime, "the user is told the save did not come from the editor")
        XCTAssertEqual(try Data(contentsOf: url), Data("# Theirs\n".utf8))
        XCTAssertEqual(editor.pulls, 0, "the stale page was never believed")
    }

    @MainActor func testAPulledTextThatIsNotOnDiskMarksTheDocumentEdited() async throws {
        let (doc, _, editor) = try openDocument("# One\n")
        defer { doc.close() }
        let pulledSame = await doc.pullLiveContent()
        XCTAssertTrue(pulledSame)
        XCTAssertFalse(doc.isDocumentEdited, "the opened text is the disk's")

        // The editor never said "dirty" (it believes it still is, C1); the text itself is the evidence.
        editor.text = "# One\nmore\n"
        editor.token = "page-1"
        let pulled = await doc.pullLiveContent()
        XCTAssertTrue(pulled)
        XCTAssertEqual(doc.text, "# One\nmore\n")
        XCTAssertEqual(doc.textToken, "page-1")
        XCTAssertTrue(doc.isDocumentEdited)
    }

    @MainActor func testAContentChangeNotificationAloneMarksTheDocumentEdited() async throws {
        let (doc, _, editor) = try openDocument("# One\n")
        defer { doc.close() }
        editor.text = "# One\nmore\n"
        editor.token = "page-1"
        doc.editorContentChanged()
        let edited = try await waitUntil { doc.isDocumentEdited }
        XCTAssertTrue(edited, "the mirror pull that follows the notification marks the document")
        XCTAssertEqual(doc.text, "# One\nmore\n")
    }

    @MainActor func testAContentChangeTheEditorCannotShowStillMarksTheDocumentEdited() async throws {
        let (doc, _, _) = try openDocument("# One\n")
        defer { doc.close() }
        doc.liveContentSource = { throw EditorWebView.EditorError.notResponsive }
        doc.editorContentChanged()
        let edited = try await waitUntil { doc.isDocumentEdited }
        XCTAssertTrue(edited, "an unverifiable change counts as a change")
    }

    @MainActor func testTheEditorsCleanClaimIsCheckedAgainstTheDisk() async throws {
        let (doc, url, editor) = try openDocument("# One\n")
        defer { doc.close() }
        editor.text = "EDIT # One\n"
        editor.token = "page-1"
        doc.editorSetDirty(true)
        XCTAssertTrue(doc.isDocumentEdited)
        _ = await doc.pullLiveContent()
        try await autosave(doc, to: url)
        XCTAssertFalse(doc.isDocumentEdited)
        XCTAssertEqual(try Data(contentsOf: url), Data("EDIT # One\n".utf8))

        // Edit, autosave, undo (C2): an editor with a stale baseline says "clean" for the opened text.
        editor.text = "# One\n"
        editor.token = "page-2"
        doc.editorSetDirty(false)
        let edited = try await waitUntil { doc.isDocumentEdited }
        XCTAssertTrue(edited, "the disk holds the edit, so the opened text is an unsaved change")

        // Back at the text on disk, the same claim is true and the document becomes clean.
        editor.text = "EDIT # One\n"
        editor.token = "page-3"
        doc.editorSetDirty(false)
        let clean = try await waitUntil { !doc.isDocumentEdited }
        XCTAssertTrue(clean, "a clean claim that matches the disk clears the change count")
    }

    /// A page loaded over an unsaved mirror (after an editor crash) cannot name the text native holds. It
    /// says "dirty"; native must then learn the page's text and token, or every autosave would write the
    /// old token, the page would answer "dirty" again, and the document would autosave for ever.
    @MainActor func testADirtyClaimMakesNativeLearnTheTextAndItsToken() async throws {
        let (doc, url, editor) = try openDocument("# One\n")
        defer { doc.close() }
        var tokens: [String?] = []
        doc.onSaved = { tokens.append($1) }
        editor.token = "reloaded-page-1"
        doc.editorSetDirty(true)
        XCTAssertTrue(doc.isDocumentEdited)
        let learned = try await waitUntil { doc.textToken == "reloaded-page-1" }
        XCTAssertTrue(learned, "the dirty claim is followed by a pull")
        try await autosave(doc, to: url)
        XCTAssertEqual(tokens.count, 1)
        XCTAssertEqual(tokens[0], "reloaded-page-1", "the save names a text the page knows, so the page can settle")
    }

    @MainActor func testACleanClaimOvertakenByAnEditDoesNotClear() async throws {
        let (doc, _, editor) = try openDocument("# One\n")
        defer { doc.close() }
        doc.editorSetDirty(true)
        // The claim's pull is answered with the disk's text, but an edit is announced before the answer lands.
        editor.holdNextPull = true
        let held = expectation(description: "the pull is waiting")
        editor.onHeld = { held.fulfill() }
        doc.editorSetDirty(false)
        await fulfillment(of: [held], timeout: 5)
        doc.editorSetDirty(true)
        editor.release()
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertTrue(doc.isDocumentEdited, "the newer announcement wins over the older answer")
    }

    @MainActor func testASaveNamesTheTextItWroteNotTheLatestPull() async throws {
        let (doc, url, editor) = try openDocument("# One\n")
        defer { doc.close() }
        var saved: [(NSDocument.SaveOperationType, String?)] = []
        doc.onSaved = { saved.append(($0, $1)) }

        editor.text = "A # One\n"
        editor.token = "page-1"
        _ = await doc.pullLiveContent()
        // The editor moves on; an autosave writes the mirror, which is still the first text.
        editor.text = "B A # One\n"
        editor.token = "page-2"
        try await autosave(doc, to: url)
        XCTAssertEqual(try Data(contentsOf: url), Data("A # One\n".utf8))
        XCTAssertEqual(saved.count, 1)
        XCTAssertEqual(saved.first?.0, .autosaveInPlaceOperation)
        XCTAssertEqual(saved.first?.1, "page-1", "the save names the token of the bytes on disk")
        XCTAssertFalse(doc.isDocumentEdited)

        // The mirror pull that follows finds the later text and marks the document again.
        _ = await doc.pullLiveContent()
        XCTAssertTrue(doc.isDocumentEdited)
        try await autosave(doc, to: url)
        XCTAssertEqual(saved.last?.1, "page-2")
        XCTAssertEqual(try Data(contentsOf: url), Data("B A # One\n".utf8))
    }

    @MainActor func testASaveOfTextThatNeverCameFromTheEditorNamesNoToken() async throws {
        let (doc, url, _) = try openDocument("# One\n")
        defer { doc.close() }
        var tokens: [String?] = []
        doc.onSaved = { tokens.append($1) }
        try await autosave(doc, to: url)
        XCTAssertEqual(tokens.count, 1)
        XCTAssertNil(tokens[0])
    }

    /// A write that fails changes nothing: no documentSaved, the document stays edited, the bytes the
    /// document believes are on disk stay the old ones, and the next write names the text it wrote.
    @MainActor func testAFailedSaveKeepsTheDocumentEditedAndTheNextSaveWrites() async throws {
        let (doc, url, editor) = try openDocument("# One\n")
        defer { doc.close() }
        var tokens: [String?] = []
        doc.onSaved = { tokens.append($1) }
        editor.text = "EDIT # One\n"
        editor.token = "page-1"
        _ = await doc.pullLiveContent()
        XCTAssertTrue(doc.isDocumentEdited)

        // The folder refuses writes, so the safe save cannot put the new file in place.
        let dir = url.deletingLastPathComponent()
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: dir.path)
        var failed = false
        do { try await autosave(doc, to: url) } catch { failed = true }
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: dir.path)
        XCTAssertTrue(failed, "the write was refused")
        XCTAssertTrue(tokens.isEmpty, "a failed write names nothing")
        XCTAssertTrue(doc.isDocumentEdited, "and the document is still edited")
        XCTAssertEqual(doc.fileData, Data("# One\n".utf8), "the document still knows the old bytes are on disk")
        XCTAssertEqual(try Data(contentsOf: url), Data("# One\n".utf8))
        XCTAssertFalse(doc.liveTextIsOnDisk)

        try await autosave(doc, to: url)
        XCTAssertEqual(tokens.count, 1)
        XCTAssertEqual(tokens.first ?? nil, "page-1", "the next write names the text it wrote")
        XCTAssertEqual(try Data(contentsOf: url), Data("EDIT # One\n".utf8))
        XCTAssertFalse(doc.isDocumentEdited)
    }

    @MainActor func testAnAnswerFromBeforeAReloadFromDiskIsDropped() async throws {
        let (doc, url, editor) = try openDocument("# One\n")
        defer { doc.close() }
        _ = doc.editorDocumentInfo() // the page opened the document
        var reloads = 0
        doc.onContentChanged = { reloads += 1 }

        // A mirror pull is under way with the text the page shows…
        editor.holdNextPull = true
        let held = expectation(description: "the pull is waiting")
        editor.onHeld = { held.fulfill() }
        let pull = Task { @MainActor in await doc.pullLiveContent() }
        await fulfillment(of: [held], timeout: 5)

        // …when another app rewrites the file and the document takes it (no unsaved edits).
        try Data("# Theirs\n".utf8).write(to: url)
        XCTAssertTrue(doc.reloadIfChangedOnDisk())
        XCTAssertEqual(reloads, 1)
        editor.release()
        _ = await pull.value
        XCTAssertEqual(doc.text, "# Theirs\n", "the older answer did not replace the reloaded text")
        XCTAssertNil(doc.textToken)
        XCTAssertFalse(doc.isDocumentEdited, "and did not mark it for a save over the other app's write")

        // Until the page has opened the reloaded text its answers are still the old document.
        let before = editor.pulls
        let pulled = await doc.pullLiveContent()
        XCTAssertTrue(pulled, "the document's own text is the live text meanwhile")
        XCTAssertEqual(editor.pulls, before, "the page is not asked")
        XCTAssertEqual(doc.text, "# Theirs\n")
        XCTAssertEqual(reloads, 1, "the page was told once and is given time to answer")

        // A page that still has not reopened the document after the patience ran out is told again,
        // so a lost request cannot leave the editor ignored for good.
        doc.editorReloadPatience = .zero
        let answered = await doc.pullLiveContent()
        XCTAssertFalse(answered, "and until it does it counts as an editor that did not answer")
        XCTAssertEqual(reloads, 2)
        XCTAssertEqual(editor.pulls, before)
        XCTAssertEqual(doc.text, "# Theirs\n")

        // The page reloads (openDocument) and is the source again.
        XCTAssertEqual(doc.editorDocumentInfo()["text"] as? String, "# Theirs\n")
        editor.text = "# Theirs\nand mine\n"
        editor.token = "page-5"
        _ = await doc.pullLiveContent()
        XCTAssertEqual(doc.text, "# Theirs\nand mine\n")
        XCTAssertTrue(doc.isDocumentEdited)
    }
}
