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
        let response = MDViewSchemeHandler(docId: doc.docId, role: .read).respond(to: URLRequest(url: URL(string: "mdview://\(doc.docId)/")!))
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
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.isUntrusted, "\(name): still so at the next look, with nothing changed")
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
        XCTAssertNil(Quarantine.value(of: target), "a file this document has not written gets no mark")
    }

    /// Everything unpacked from one downloaded archive has the same mark: it does not tell the files apart.
    @MainActor func testALinkToASiblingWithTheSameMarkIsAnotherFile() throws {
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

    /// The watcher and the file presenter look again and again, also when nothing changed.
    @MainActor func testLookingAgainDoesNotGiveTrustBack() throws {
        let dir = try folder(), url = dir.appendingPathComponent("a.md"), sibling = dir.appendingPathComponent("b.md"), mark = newMark()
        try write("# A\n", to: url, mark: mark)
        try write("# B\n", to: sibling, mark: mark)
        let doc = try open(url)
        trustForThisTest(doc)
        try FileManager.default.removeItem(at: url)
        try FileManager.default.createSymbolicLink(at: url, withDestinationURL: sibling)
        for look in 1...3 {
            doc.reloadIfChangedOnDisk()
            XCTAssertTrue(doc.isUntrusted, "look \(look)")
            XCTAssertFalse(scriptsMayRun(doc), "look \(look)")
        }
        // Trust pressed now is for this file, and holds for later looks and the next time it is opened.
        trustForThisTest(doc)
        addTeardownBlock { TrustStore.shared.revokeTrust(path: sibling.path, quarantineValue: mark) }
        for look in 1...2 {
            doc.reloadIfChangedOnDisk()
            XCTAssertFalse(doc.isUntrusted, "trusted, look \(look)")
        }
        XCTAssertFalse(try open(url).isUntrusted, "opened again")
    }

    /// The same in a window, with nothing but the app's own events.
    @MainActor func testTheOtherFilesScriptNeverRunsInTheWindow() async throws {
        TestSupport.openWindows(in: .read, for: self)
        let dir = try folder(), url = dir.appendingPathComponent("a.md"), sibling = dir.appendingPathComponent("b.md"), mark = newMark()
        func page(_ name: String) -> String { "# \(name)\n\n<script>document.documentElement.dataset.ran = '\(name)'</script>\n" }
        try write(page("mine"), to: url, mark: mark)
        try write(page("theirs"), to: sibling, mark: mark)
        let (opened, _) = try await NSDocumentController.shared.openDocument(withContentsOf: url, display: true)
        let doc = try XCTUnwrap(opened as? MarkdownDocument)
        addTeardownBlock { @MainActor in doc.close() }
        trustForThisTest(doc)
        let controller = try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController)
        let mine = try await TestSupport.poll(controller.readView, "document.documentElement.dataset.ran || ''", timeout: 20)
        XCTAssertEqual(mine, "mine")
        let link = dir.appendingPathComponent("link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: sibling)
        XCTAssertEqual(rename(link.path, url.path), 0)
        let shown = try await TestSupport.poll(controller.readView, "document.querySelector('h1')?.textContent === 'theirs' ? 'yes' : ''", timeout: 10)
        XCTAssertEqual(shown, "yes")
        let ran = try await TestSupport.poll(controller.readView, "document.documentElement.dataset.ran || ''", timeout: 3)
        XCTAssertEqual(ran, "", "nobody pressed Trust")
        XCTAssertTrue(doc.isUntrusted)
        XCTAssertFalse(controller.trustBanner.isHidden)
    }

    /// Trust is remembered for a file, and a path can come to lead to another one while nobody looks.
    @MainActor func testATrustedPathThatNowLeadsElsewhereAsksWhenOpened() throws {
        let dir = try folder(), url = dir.appendingPathComponent("a.md"), sibling = dir.appendingPathComponent("b.md"), mark = newMark()
        try write("# A\n", to: url, mark: mark)
        try write("# B\n", to: sibling, mark: mark)
        trustForThisTest(try open(url))
        XCTAssertFalse(try open(url).isUntrusted)
        try FileManager.default.removeItem(at: url)
        try FileManager.default.createSymbolicLink(at: url, withDestinationURL: sibling)
        XCTAssertTrue(try open(url).isUntrusted)
    }

    // MARK: Landing on a path where another file was trusted

    /// `land` brings the open, untrusted document (or a copy of its content) to `trusted`, where a file with
    /// an equal mark was trusted before. Neither the document nor the file there may count as trusted.
    @MainActor private func checkLanding(_ name: String, from start: (URL) throws -> MarkdownDocument, _ land: (_ doc: MarkdownDocument, _ trusted: URL) async throws -> Void) async throws {
        let dir = try folder(), trusted = dir.appendingPathComponent("a.md"), other = dir.appendingPathComponent("b.md"), mark = newMark()
        try write("# A\n", to: trusted, mark: mark)
        try write("# B\n", to: other, mark: mark)
        let first = try open(trusted)
        trustForThisTest(first)
        first.close()
        let doc = try start(other)
        XCTAssertTrue(doc.isUntrusted, name)
        try await land(doc, trusted)
        XCTAssertEqual(try String(contentsOf: trusted, encoding: .utf8), "# B\n", name)
        XCTAssertTrue(doc.isUntrusted, "\(name): the open document")
        XCTAssertFalse(scriptsMayRun(doc), name)
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.isUntrusted, "\(name): at the next look")
        XCTAssertTrue(try open(trusted).isUntrusted, "\(name): opened again")
        // The user can still trust it there.
        let again = try open(trusted)
        trustForThisTest(again)
        XCTAssertFalse(try open(trusted).isUntrusted, name)
    }

    @MainActor func testAnUntrustedDocumentGetsNoTrustFromAPath() async throws {
        let opened: (URL) throws -> MarkdownDocument = { try self.open($0) }
        try await checkLanding("Save As", from: opened) { doc, url in try await self.save(doc, to: url, .saveAsOperation) }
        try await checkLanding("Save To", from: opened) { doc, url in try await self.save(doc, to: url, .saveToOperation) }
        try await checkLanding("rename or move", from: opened) { doc, url in
            try FileManager.default.removeItem(at: url)
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                doc.move(to: url) { error in
                    if let error { continuation.resume(throwing: error) } else { continuation.resume() }
                }
            }
        }
        try await checkLanding("the first save of a draft", from: { url in
            let copy = try XCTUnwrap(try self.open(url).duplicate() as? MarkdownDocument)
            self.addTeardownBlock { @MainActor in copy.close() }
            return copy
        }) { doc, url in try await self.save(doc, to: url, .saveAsOperation) }
    }

    @MainActor func testAnUntrustedDocumentGetsNoTrustFromASwap() throws {
        let dir = try folder(), url = dir.appendingPathComponent("a.md"), trustedMark = newMark()
        try write("# A\n", to: url, mark: trustedMark)
        let first = try open(url)
        trustForThisTest(first)
        first.close()
        try FileManager.default.removeItem(at: url)
        try write("# B\n", to: url, mark: newMark())
        let doc = try open(url)
        XCTAssertTrue(doc.isUntrusted)
        try FileManager.default.removeItem(at: url)
        try write("# C\n", to: url, mark: trustedMark)
        for look in 1...2 {
            doc.reloadIfChangedOnDisk()
            XCTAssertTrue(doc.isUntrusted, "look \(look)")
            XCTAssertFalse(scriptsMayRun(doc))
        }
    }

    /// A document that began in Inlay was never read from a file, and its first swap is a swap all the same.
    @MainActor func testADocumentMadeInInlayIsNotOpenedByItsFirstSwap() async throws {
        for name in ["a link to an unmarked file", "a mark that was trusted here"] {
            let dir = try folder(), url = dir.appendingPathComponent("doc.md"), mark = newMark()
            try write("# Old\n", to: url, mark: mark)
            let first = try open(url)
            trustForThisTest(first)
            first.close()
            try FileManager.default.removeItem(at: url)
            let doc = try MarkdownDocument(type: MarkdownDocument.markdownType)
            addTeardownBlock { @MainActor in doc.close() }
            await edit(doc, "# New\n")
            try await save(doc, to: url, .saveAsOperation)
            XCTAssertFalse(doc.isUntrusted, name)
            try FileManager.default.removeItem(at: url)
            if name.hasPrefix("a link") {
                let other = dir.appendingPathComponent("other.md")
                try write("# Theirs\n", to: other)
                try FileManager.default.createSymbolicLink(at: url, withDestinationURL: other)
            } else {
                try write("# Theirs\n", to: url, mark: mark)
            }
            doc.liveContentSource = nil
            doc.reloadIfChangedOnDisk()
            XCTAssertEqual(doc.text, "# Theirs\n", name)
            XCTAssertTrue(doc.isUntrusted, name)
            XCTAssertFalse(scriptsMayRun(doc), name)
        }
    }

    /// In a conflict the window still shows the text from before; Trust is about that text.
    @MainActor func testTrustPressedInAConflictIsNotForTheFileThatWaits() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("a.md"), sibling = dir.appendingPathComponent("b.md"), mark = newMark()
        try write("# A\n", to: url, mark: mark)
        try write("# B\n", to: sibling, mark: mark)
        let doc = try open(url)
        await edit(doc, "# Edited\n")
        try FileManager.default.removeItem(at: url)
        try FileManager.default.createSymbolicLink(at: url, withDestinationURL: sibling)
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.hasConflict)
        trustForThisTest(doc)
        addTeardownBlock { TrustStore.shared.revokeTrust(path: sibling.path, quarantineValue: mark) }
        XCTAssertFalse(doc.isUntrusted, "for the text on screen")
        XCTAssertTrue(try open(sibling).isUntrusted)
        XCTAssertTrue(try open(url).isUntrusted)
        doc.resolveConflictByReloading()
        XCTAssertEqual(doc.text, "# B\n")
        XCTAssertTrue(doc.isUntrusted)
    }

    /// Inlay itself writes the untrusted text into a file that another window shows as trusted.
    @MainActor func testWritingOverAnotherOpenDocumentTakesItsTrustAway() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("a.md"), other = dir.appendingPathComponent("b.md"), mark = newMark()
        try write("# A\n", to: url, mark: mark)
        try write("# B\n", to: other, mark: mark)
        let shown = try open(url), untrusted = try open(other)
        NSDocumentController.shared.addDocument(shown)
        trustForThisTest(shown)
        var policyChanges = 0
        shown.onPolicyChanged = { policyChanges += 1 }
        try await save(untrusted, to: url, .saveToOperation)
        shown.reloadIfChangedOnDisk()
        XCTAssertEqual(shown.text, "# B\n")
        XCTAssertTrue(shown.isUntrusted)
        XCTAssertFalse(scriptsMayRun(shown))
        XCTAssertGreaterThanOrEqual(policyChanges, 1)
        XCTAssertTrue(try open(url).isUntrusted)
    }

    /// AppKit can open a document as "this file, with those contents". The contents decide. (Inlay writes no
    /// such contents: a document that saves in place has a draft elsewhere only while it has no file.)
    @MainActor func testOtherContentsForATrustedFileAreNotTrusted() throws {
        let dir = try folder(), url = dir.appendingPathComponent("a.md"), foreign = dir.appendingPathComponent("foreign.md"), mark = newMark()
        try write("# A\n", to: url, mark: mark)
        try write("# Theirs\n", to: foreign, mark: mark)
        trustForThisTest(try open(url))
        let theirs = try MarkdownDocument(for: url, withContentsOf: foreign, ofType: MarkdownDocument.markdownType)
        addTeardownBlock { @MainActor in theirs.close() }
        XCTAssertEqual(theirs.text, "# Theirs\n")
        XCTAssertTrue(theirs.isUntrusted)
        let restored = try MarkdownDocument(for: url, withContentsOf: url, ofType: MarkdownDocument.markdownType)
        addTeardownBlock { @MainActor in restored.close() }
        XCTAssertFalse(restored.isUntrusted)
        XCTAssertFalse(try open(url).isUntrusted, "and the choice is still remembered")
    }

    @MainActor func testTrustWithoutAFileEndsWhenTheDocumentGetsOne() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md")
        try write("# One\n", to: url, mark: newMark())
        let copy = try XCTUnwrap(try open(url).duplicate() as? MarkdownDocument)
        addTeardownBlock { @MainActor in copy.close() }
        copy.trustDocument()
        let saved = dir.appendingPathComponent("saved.md")
        try await save(copy, to: saved, .saveAsOperation)
        let mark = copy.quarantineValue
        addTeardownBlock { TrustStore.shared.revokeTrust(path: saved.path, quarantineValue: mark) }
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
