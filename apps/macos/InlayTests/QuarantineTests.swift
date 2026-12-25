// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import XCTest

/// Whether a document's scripts may run must follow its content: through saves, copies and drafts, and
/// when its file is swapped (S4, MH-14).
final class QuarantineTests: XCTestCase {
    private func folder() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
            .appendingPathComponent("inlay-quarantine-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    private func newMark() -> String { "0081;5f000000;Safari;\(UUID().uuidString)" }

    private func write(_ text: String, to url: URL, mark: String? = nil) throws {
        try Data(text.utf8).write(to: url)
        if let mark { XCTAssertTrue(Quarantine.setQuarantine(url, value: mark)) }
    }

    @MainActor private func open(_ url: URL) throws -> MarkdownDocument {
        let doc = try MarkdownDocument(contentsOf: url, ofType: MarkdownDocument.markdownType)
        addTeardownBlock { @MainActor in doc.close() }
        return doc
    }

    @MainActor private func trustForThisTest(_ doc: MarkdownDocument) {
        doc.trustDocument()
        let (value, path) = (doc.quarantineValue, doc.fileURL?.path)
        addTeardownBlock { @MainActor in if let path { TrustStore.shared.revokeTrust(path: path, quarantineValue: value) } }
    }

    /// Plays an edit: the editor's text differs from the disk.
    @MainActor private func edit(_ doc: MarkdownDocument, _ text: String) async {
        doc.liveContentSource = { LiveContent(text: text, token: "page-\(text.count)") }
        await doc.pullLiveContent()
        XCTAssertTrue(doc.isDocumentEdited)
    }

    @MainActor private func save(_ doc: MarkdownDocument, to url: URL, _ operation: NSDocument.SaveOperationType) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            doc.save(to: url, ofType: MarkdownDocument.markdownType, for: operation) { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }

    @MainActor private func scriptsMayRun(_ doc: MarkdownDocument) -> Bool {
        let response = MDViewSchemeHandler().respond(to: URLRequest(url: URL(string: "mdview://\(doc.docId)/")!))
        return (response.headers["Content-Security-Policy"] ?? "").contains("script-src 'unsafe-inline'")
    }

    // MARK: Saves

    @MainActor func testAnAutosaveKeepsTheMark() async throws {
        let url = try folder().appendingPathComponent("doc.md"), mark = newMark()
        try write("# One\n", to: url, mark: mark)
        let doc = try open(url)
        XCTAssertTrue(doc.isUntrusted)
        for (round, operation) in [NSDocument.SaveOperationType.autosaveInPlaceOperation, .saveOperation].enumerated() {
            await edit(doc, "# Edit \(round)\n")
            try await save(doc, to: url, operation)
            XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "# Edit \(round)\n")
            XCTAssertEqual(Quarantine.value(of: url), mark)
        }
        XCTAssertTrue(doc.isUntrusted)
        XCTAssertTrue(try open(url).isUntrusted, "nobody pressed Trust")
    }

    @MainActor func testACopySavedElsewhereIsAsUntrustedAsTheOriginal() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), mark = newMark()
        try write("# One\n", to: url, mark: mark)
        let doc = try open(url)
        await edit(doc, "# Two\n")
        let exported = dir.appendingPathComponent("exported.md"), renamed = dir.appendingPathComponent("renamed.md")
        try await save(doc, to: exported, .saveToOperation)
        try await save(doc, to: renamed, .saveAsOperation)
        XCTAssertEqual(doc.fileURL?.path, renamed.path)
        XCTAssertTrue(doc.isUntrusted, "the open document did not become trusted by saving it")
        for copy in [exported, renamed] {
            XCTAssertEqual(Quarantine.value(of: copy), mark, copy.lastPathComponent)
            XCTAssertTrue(try open(copy).isUntrusted, copy.lastPathComponent)
        }
    }

    // MARK: Copies and drafts without a file

    @MainActor func testADuplicateIsAsUntrustedAsTheOriginal() async throws {
        let url = try folder().appendingPathComponent("doc.md"), mark = newMark()
        try write("# One\n\n<script>1</script>\n", to: url, mark: mark)
        let copy = try XCTUnwrap(try open(url).duplicate() as? MarkdownDocument)
        addTeardownBlock { @MainActor in copy.close() }
        XCTAssertNil(copy.fileURL)
        XCTAssertEqual(copy.quarantineValue, mark)
        XCTAssertTrue(copy.isUntrusted)
        XCTAssertFalse(scriptsMayRun(copy))
        // The user can trust it although it has no path, and the choice survives its first save.
        copy.trustDocument()
        XCTAssertFalse(copy.isUntrusted)
        XCTAssertTrue(scriptsMayRun(copy))
        let saved = try folder().appendingPathComponent("saved.md")
        addTeardownBlock { TrustStore.shared.revokeTrust(path: saved.path, quarantineValue: mark) }
        try await save(copy, to: saved, .saveAsOperation)
        XCTAssertFalse(copy.isUntrusted)
        XCTAssertEqual(Quarantine.value(of: saved), mark)
    }

    @MainActor func testADraftOfAnUntrustedDocumentComesBackUntrusted() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), mark = newMark()
        try write("# One\n", to: url, mark: mark)
        let copy = try XCTUnwrap(try open(url).duplicate() as? MarkdownDocument)
        addTeardownBlock { @MainActor in copy.close() }
        await edit(copy, "# Draft\n")
        let draft = dir.appendingPathComponent("draft.md") // where AppKit would keep it until the next launch
        try await save(copy, to: draft, .autosaveElsewhereOperation)
        XCTAssertEqual(Quarantine.value(of: draft), mark)
        let restored = try MarkdownDocument(for: nil, withContentsOf: draft, ofType: MarkdownDocument.markdownType)
        addTeardownBlock { @MainActor in restored.close() }
        XCTAssertNil(restored.fileURL)
        XCTAssertTrue(restored.isUntrusted)
        XCTAssertFalse(scriptsMayRun(restored))
    }

    // MARK: The file is swapped while the document is open

    /// `swap` replaces the file of an open document whose scripts run. They must stop until the user says so.
    @MainActor private func checkSwap(_ name: String, _ swap: (_ url: URL, _ outside: URL) throws -> Void) throws {
        let dir = try folder().appendingPathComponent("docs", isDirectory: true), outside = try folder()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent("doc.md")
        try write("# Mine\n", to: url)
        let doc = try open(url)
        XCTAssertTrue(scriptsMayRun(doc), name)
        var policyChanges = 0
        doc.onPolicyChanged = { policyChanges += 1 }
        try swap(url, outside)
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.isUntrusted, name)
        XCTAssertFalse(scriptsMayRun(doc), name)
        XCTAssertGreaterThanOrEqual(policyChanges, 1, "\(name): the window is told, so the page reloads and the banner shows")
        trustForThisTest(doc)
        XCTAssertFalse(doc.isUntrusted, "\(name): the user can trust it")
        XCTAssertTrue(scriptsMayRun(doc), name)
        doc.reloadIfChangedOnDisk()
        XCTAssertFalse(doc.isUntrusted, "\(name): and is not asked again about the same file")
    }

    @MainActor func testAFileSwappedForAnotherOneIsLookedAtAgain() throws {
        let files = FileManager.default
        try checkSwap("a quarantined file") { url, _ in
            try files.removeItem(at: url)
            try self.write("# Theirs\n", to: url, mark: self.newMark())
        }
        try checkSwap("a quarantined file with the same bytes") { url, _ in
            try files.removeItem(at: url)
            try self.write("# Mine\n", to: url, mark: self.newMark())
        }
        try checkSwap("a link to a quarantined file") { url, outside in
            let target = outside.appendingPathComponent("target.md")
            try self.write("# Theirs\n", to: target, mark: self.newMark())
            try files.removeItem(at: url)
            try files.createSymbolicLink(at: url, withDestinationURL: target)
        }
        try checkSwap("a link to a file elsewhere") { url, outside in
            let target = outside.appendingPathComponent("target.md")
            try self.write("# Theirs\n", to: target)
            try files.removeItem(at: url)
            try files.createSymbolicLink(at: url, withDestinationURL: target)
        }
        try checkSwap("a folder that became a link") { url, outside in
            try self.write("# Theirs\n", to: outside.appendingPathComponent("doc.md"))
            let dir = url.deletingLastPathComponent()
            try files.removeItem(at: dir)
            try files.createSymbolicLink(at: dir, withDestinationURL: outside)
        }
    }

    /// The whole way in a window: the page that runs is replaced, and the new one runs nothing.
    @MainActor func testScriptsStopInTheWindowWhenItsFileIsSwapped() async throws {
        TestSupport.openWindows(in: .read, for: self)
        let url = try folder().appendingPathComponent("doc.md")
        let page = "# Doc\n\n<p id=\"p\">off</p>\n\n<script>document.getElementById('p').textContent = 'on'; window.ran = true</script>\n"
        try write(page, to: url)
        let (opened, _) = try await NSDocumentController.shared.openDocument(withContentsOf: url, display: true)
        let doc = try XCTUnwrap(opened as? MarkdownDocument)
        addTeardownBlock { @MainActor in doc.close() }
        let controller = try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController)
        let state = "document.getElementById('p') ? document.getElementById('p').textContent + ':' + String(window.ran === true) + ':' + document.querySelectorAll('#inlay-root[data-quarantined]').length : ''"
        let runs = try await TestSupport.poll(controller.readView, "(() => { const s = \(state); return s === 'on:true:0' ? s : '' })()", timeout: 20)
        XCTAssertEqual(runs, "on:true:0")
        XCTAssertTrue(controller.trustBanner.isHidden)

        try FileManager.default.removeItem(at: url)
        try write(page, to: url, mark: newMark())
        let stopped = try await TestSupport.poll(controller.readView, "(() => { const s = \(state); return s === 'off:false:1' ? s : '' })()", timeout: 20)
        XCTAssertEqual(stopped, "off:false:1", "noticed by the watcher alone")
        XCTAssertFalse(controller.trustBanner.isHidden)
        trustForThisTest(doc)
        let again = try await TestSupport.poll(controller.readView, "(() => { const s = \(state); return s === 'on:true:0' ? s : '' })()", timeout: 20)
        XCTAssertEqual(again, "on:true:0")
        XCTAssertTrue(controller.trustBanner.isHidden)
    }

    /// Revert reads the file as well.
    @MainActor func testRevertLooksAtTheMark() throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# Mine\n", to: url)
        let doc = try open(url)
        var policyChanges = 0
        doc.onPolicyChanged = { policyChanges += 1 }
        try FileManager.default.removeItem(at: url)
        try write("# Theirs\n", to: url, mark: newMark())
        try doc.revert(toContentsOf: url, ofType: MarkdownDocument.markdownType)
        XCTAssertTrue(doc.isUntrusted)
        XCTAssertFalse(scriptsMayRun(doc))
        XCTAssertEqual(policyChanges, 1)
    }

    @MainActor func testTakingTheDisksVersionInAConflictTakesItsMark() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# Mine\n", to: url)
        let doc = try open(url)
        await edit(doc, "# Edited\n")
        try FileManager.default.removeItem(at: url)
        try write("# Theirs\n", to: url, mark: newMark())
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.hasConflict)
        XCTAssertFalse(doc.isUntrusted, "what the window shows is still the user's text")
        doc.resolveConflictByReloading()
        XCTAssertEqual(doc.text, "# Theirs\n")
        XCTAssertTrue(doc.isUntrusted)
        XCTAssertFalse(scriptsMayRun(doc))
    }

    /// Revert with unsaved edits is the one way to a new file that does not go through the watcher's reload.
    @MainActor func testRevertToAPathThatBecameALinkTurnsScriptsOff() async throws {
        XCTExpectFailure("Revert looks at the mark but not at where the path leads (fixed in the next commit)")
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), target = try folder().appendingPathComponent("target.md")
        try write("# Mine\n", to: url)
        try write("# Theirs\n", to: target)
        let doc = try open(url)
        await edit(doc, "# Edited\n")
        try FileManager.default.removeItem(at: url)
        try FileManager.default.createSymbolicLink(at: url, withDestinationURL: target)
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.hasConflict)
        try doc.revert(toContentsOf: url, ofType: MarkdownDocument.markdownType)
        XCTAssertEqual(doc.text, "# Theirs\n")
        XCTAssertTrue(doc.isUntrusted)
        XCTAssertFalse(scriptsMayRun(doc))
    }

    /// Everything unpacked from one downloaded archive has the same mark: it does not tell the files apart.
    @MainActor func testALinkToASiblingWithTheSameMarkIsAnotherFile() throws {
        XCTExpectFailure("path and mark are the trusted ones, so the sibling's scripts run (fixed in the next commit)")
        let dir = try folder(), url = dir.appendingPathComponent("a.md"), sibling = dir.appendingPathComponent("b.md"), mark = newMark()
        try write("# A\n", to: url, mark: mark)
        try write("# B\n", to: sibling, mark: mark)
        let doc = try open(url)
        trustForThisTest(doc)
        XCTAssertFalse(doc.isUntrusted)
        try FileManager.default.removeItem(at: url)
        try FileManager.default.createSymbolicLink(at: url, withDestinationURL: sibling)
        doc.reloadIfChangedOnDisk()
        XCTAssertEqual(doc.text, "# B\n")
        XCTAssertTrue(doc.isUntrusted)
        XCTAssertFalse(scriptsMayRun(doc))
    }

    @MainActor func testTrustWithoutAFileEndsWhenTheDocumentGetsOne() async throws {
        XCTExpectFailure("the flag stays set for good (fixed in the next commit)")
        let dir = try folder(), url = dir.appendingPathComponent("doc.md")
        try write("# One\n", to: url, mark: newMark())
        let copy = try XCTUnwrap(try open(url).duplicate() as? MarkdownDocument)
        addTeardownBlock { @MainActor in copy.close() }
        copy.trustDocument()
        let saved = dir.appendingPathComponent("saved.md")
        try await save(copy, to: saved, .saveAsOperation)
        try FileManager.default.removeItem(at: saved)
        try write("# Theirs\n", to: saved, mark: newMark())
        copy.reloadIfChangedOnDisk()
        XCTAssertTrue(copy.isUntrusted)
        copy.fileURL = nil
        XCTAssertTrue(copy.isUntrusted, "the trust was for the draft, not for what replaced it")
    }

    // MARK: What must not change

    /// Ordinary work with files must not stop scripts, and must never put a mark on the user's own file.
    @MainActor func testRenamingCaseOrReplacingALinkIsNoAlarm() async throws {
        XCTExpectFailure("any other spelling of the real path counts as a new link (fixed in the next commit)")
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), files = FileManager.default
        try write("# One\n", to: url)
        let doc = try open(url)
        XCTAssertEqual(rename(url.path, dir.appendingPathComponent("Doc.md").path), 0)
        try write("# Two\n", to: dir.appendingPathComponent("Doc.md"))
        doc.reloadIfChangedOnDisk()
        XCTAssertEqual(doc.text, "# Two\n")
        XCTAssertFalse(doc.isUntrusted, "only the case of the name changed")

        let target = dir.appendingPathComponent("target.md"), link = dir.appendingPathComponent("link.md")
        try write("# Target\n", to: target)
        try files.createSymbolicLink(at: link, withDestinationURL: target)
        let linked = try open(link)
        try files.removeItem(at: link)
        try write("# A file now\n", to: link) // what an editor's atomic save does to a link
        linked.reloadIfChangedOnDisk()
        XCTAssertEqual(linked.text, "# A file now\n")
        XCTAssertFalse(linked.isUntrusted, "the path leads through no link any more")
        await edit(linked, "# Edited\n")
        try await save(linked, to: link, .autosaveInPlaceOperation)
        XCTAssertNil(Quarantine.value(of: link))
    }

    @MainActor func testTrustGivenOnceStaysWithTheDocument() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), mark = newMark()
        try write("# One\n", to: url, mark: mark)
        let doc = try open(url)
        trustForThisTest(doc)
        await edit(doc, "# Two\n")
        try await save(doc, to: url, .autosaveInPlaceOperation)
        XCTAssertFalse(doc.isUntrusted, "saving a trusted document does not ask again")
        XCTAssertFalse(try open(url).isUntrusted, "nor does opening it later")
        let renamed = dir.appendingPathComponent("renamed.md")
        addTeardownBlock { TrustStore.shared.revokeTrust(path: renamed.path, quarantineValue: mark) }
        try await save(doc, to: renamed, .saveAsOperation)
        XCTAssertFalse(doc.isUntrusted, "nor does Save As")
        let copy = try XCTUnwrap(doc.duplicate() as? MarkdownDocument)
        addTeardownBlock { @MainActor in copy.close() }
        XCTAssertFalse(copy.isUntrusted, "nor does Duplicate")
    }

    @MainActor func testAFileThatWasNeverMarkedStaysUnmarked() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md")
        try write("# One\n", to: url)
        let doc = try open(url)
        await edit(doc, "# Two\n")
        try await save(doc, to: url, .autosaveInPlaceOperation)
        let copy = dir.appendingPathComponent("copy.md")
        try await save(doc, to: copy, .saveAsOperation)
        XCTAssertNil(Quarantine.value(of: url))
        XCTAssertNil(Quarantine.value(of: copy))
        XCTAssertFalse(doc.isUntrusted)
        // A document the user always opened through a link is not suspicious.
        let link = dir.appendingPathComponent("link.md")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: copy)
        let linked = try open(link)
        try write("# Three\n", to: copy)
        linked.reloadIfChangedOnDisk()
        XCTAssertEqual(linked.text, "# Three\n")
        XCTAssertFalse(linked.isUntrusted)
    }
}
