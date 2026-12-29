// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import XCTest

/// What the user allowed holds for the file they looked at, not for the place it lies in (S7, MH-17), and
/// native takes no setting it does not know (S8).
final class ContentTrustTests: XCTestCase {
    private func folder() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("inlay-content-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    private func newMark() -> String { "0081;5f000000;Safari;\(UUID().uuidString)" }

    private func write(_ text: String, to url: URL, mark: String? = nil) throws {
        try Data(text.utf8).write(to: url)
        if let mark { XCTAssertTrue(Quarantine.setQuarantine(url, value: mark)) }
    }

    /// Another file takes the place of the one at `url`, as an unpacked archive or a sync service does it.
    private func swap(_ text: String, into url: URL, mark: String? = nil) throws {
        let other = url.deletingLastPathComponent().appendingPathComponent(UUID().uuidString)
        try write(text, to: other, mark: mark)
        XCTAssertEqual(rename(other.path, url.path), 0)
    }

    @MainActor private func open(_ url: URL) throws -> MarkdownDocument {
        let doc = try MarkdownDocument(contentsOf: url, ofType: MarkdownDocument.markdownType)
        doc.registerContext()
        let mark = doc.quarantineValue
        addTeardownBlock { @MainActor in
            doc.close()
            // Nothing stays behind in the settings of whoever runs the tests.
            for path in Set([url.path, doc.fileURL?.path].compactMap { $0 }) {
                TrustStore.shared.revokeTrust(path: path, quarantineValue: mark)
                TrustStore.shared.forbidNetwork(path: path)
            }
        }
        return doc
    }

    /// To the document's own file unless told otherwise.
    @MainActor private func save(_ doc: MarkdownDocument, _ text: String, as other: URL? = nil) async throws {
        doc.liveContentSource = { LiveContent(text: text, token: "page-\(text.count)") }
        await doc.pullLiveContent()
        let url = try other ?? XCTUnwrap(doc.fileURL), operation = other == nil ? NSDocument.SaveOperationType.saveOperation : .saveAsOperation
        try await MarkdownDocument.withTimeout(.seconds(10)) { @MainActor in
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                doc.save(to: url, ofType: MarkdownDocument.markdownType, for: operation) { error in
                    if let error { continuation.resume(throwing: error) } else { continuation.resume() }
                }
            }
        }
    }

    @MainActor private func move(_ doc: MarkdownDocument, to url: URL) async throws {
        try await MarkdownDocument.withTimeout(.seconds(10)) { @MainActor in
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                doc.move(to: url) { error in
                    if let error { continuation.resume(throwing: error) } else { continuation.resume() }
                }
            }
        }
    }

    // MARK: Trust

    /// Every file of one unpacked archive has the same mark.
    @MainActor func testAnotherFileWithTheSameMarkIsNotTrusted() throws {
        for whileOpen in [true, false] {
            let url = try folder().appendingPathComponent("doc.md"), mark = newMark()
            try write("# Mine\n", to: url, mark: mark)
            let doc = try open(url)
            doc.trustDocument()
            XCTAssertFalse(doc.isUntrusted)
            if !whileOpen { doc.close() }
            try swap("# Theirs\n", into: url, mark: mark)
            if whileOpen {
                doc.reloadIfChangedOnDisk()
                XCTAssertEqual(doc.text, "# Theirs\n")
                XCTAssertTrue(doc.isUntrusted, "in the open window")
            }
            XCTAssertTrue(try open(url).isUntrusted, "opened later, first window open: \(whileOpen)")
        }
    }

    /// The same when the file is written in place and keeps its attributes.
    @MainActor func testATrustedFileRewrittenInPlaceAsksAgain() throws {
        let url = try folder().appendingPathComponent("doc.md"), mark = newMark()
        try write("# Mine\n", to: url, mark: mark)
        try open(url).trustDocument()
        let handle = try FileHandle(forWritingTo: url)
        try handle.write(contentsOf: Data("# Theirs, longer\n".utf8))
        try handle.close()
        XCTAssertEqual(Quarantine.value(of: url), mark, "the mark is still there")
        XCTAssertTrue(try open(url).isUntrusted)
    }

    /// What must stay: the user's own edits are part of what they trust, and the same bytes are the same file.
    @MainActor func testTheUsersOwnSavesKeepTheirTrust() async throws {
        let url = try folder().appendingPathComponent("doc.md"), mark = newMark()
        try write("# One\n", to: url, mark: mark)
        let doc = try open(url)
        doc.trustDocument()
        for text in ["# Two\n", "# Three\n"] {
            try await save(doc, text)
            XCTAssertFalse(doc.isUntrusted)
            XCTAssertFalse(try open(url).isUntrusted, "opened again after \(text)")
        }
        try swap("# Three\n", into: url, mark: mark)
        XCTAssertFalse(try open(url).isUntrusted)
    }

    /// The document hears of a move after it happened; what lies there now may be something else.
    @MainActor func testAMoveToAPlaceWithAnotherFileTrustsNothingThere() throws {
        let dir = try folder(), mark = newMark(), url = dir.appendingPathComponent("doc.md"), other = dir.appendingPathComponent("other.md"), link = dir.appendingPathComponent("moved.md")
        try write("# Mine\n", to: url, mark: mark)
        try write("# Theirs\n", to: other, mark: mark)
        let doc = try open(url)
        doc.trustDocument()
        doc.save(to: url, ofType: MarkdownDocument.markdownType, for: .saveOperation) { _ in }
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: other)
        doc.fileURL = link
        XCTAssertTrue(try open(other).isUntrusted)
    }

    /// Somebody swaps two files while the document is opened: the bytes of one must not get the mark of the other.
    @MainActor func testTheBytesAndTheMarkAreOfOneFile() throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), spare = dir.appendingPathComponent("spare.md")
        try write("# Mine\n", to: url) // an ordinary file
        try write("# Theirs\n", to: spare, mark: newMark())
        nonisolated(unsafe) var stop = false
        let done = expectation(description: "stopped")
        let (a, b) = (url.path, spare.path)
        Thread.detachNewThread {
            while !stop { renamex_np(a, b, UInt32(RENAME_SWAP)) }
            done.fulfill()
        }
        var theirs = 0, wrong = 0
        let end = Date().addingTimeInterval(3)
        while Date() < end {
            let doc = MarkdownDocument()
            guard (try? doc.read(from: url, ofType: MarkdownDocument.markdownType)) != nil else { continue }
            if doc.text == "# Theirs\n" { theirs += 1; if !doc.isUntrusted { wrong += 1 } }
            MDViewRegistry.shared.unregister(doc.docId)
        }
        stop = true
        wait(for: [done], timeout: 5)
        XCTAssertGreaterThan(theirs, 50, "the race was run")
        XCTAssertEqual(wrong, 0, "of \(theirs)")
    }

    /// An older version may have the script that was taken out before the document was trusted.
    @MainActor func testAnOlderVersionAsksAgainAndTheSameBytesDoNot() throws {
        let url = try folder().appendingPathComponent("doc.md"), mark = newMark()
        try write("# New\n", to: url, mark: mark)
        let doc = try open(url)
        doc.trustDocument()
        try doc.revert(toContentsOf: url, ofType: MarkdownDocument.markdownType)
        XCTAssertFalse(doc.isUntrusted, "nothing changed")
        try swap("# Old\n", into: url, mark: mark) // AppKit puts the version in place first
        try doc.revert(toContentsOf: url, ofType: MarkdownDocument.markdownType)
        XCTAssertEqual(doc.text, "# Old\n")
        XCTAssertTrue(doc.isUntrusted)
    }

    /// Trust is for the text on screen. The script the user took out is still in the file until the save.
    @MainActor func testTrustForAnEditedTextIsNotForTheFile() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# T\n\n<script>one()</script>\n", to: url, mark: newMark())
        let doc = try open(url)
        doc.liveContentSource = { LiveContent(text: "# T\n", token: "page-1") }
        await doc.pullLiveContent()
        doc.trustDocument()
        XCTAssertFalse(doc.isUntrusted)
        XCTAssertTrue(try open(url).isUntrusted, "opened again before the save")
        doc.reloadIfChangedOnDisk()
        XCTAssertFalse(doc.isUntrusted, "a look at the same file changes nothing")
        let moved = url.deletingLastPathComponent().appendingPathComponent("moved.md")
        try FileManager.default.moveItem(at: url, to: moved)
        doc.fileURL = moved
        XCTAssertTrue(try open(moved).isUntrusted, "nor does a new name")
        try doc.revert(toContentsOf: moved, ofType: MarkdownDocument.markdownType)
        XCTAssertTrue(doc.text.contains("one()"))
        XCTAssertTrue(doc.isUntrusted, "the script is back")
        TrustStore.shared.revokeTrust(path: moved.path, quarantineValue: doc.quarantineValue)
    }

    /// Saved, the text is the file.
    @MainActor func testTrustForAnEditedTextIsRememberedWithTheSave() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), copy = dir.appendingPathComponent("copy.md")
        for (target, operation) in [(url, NSDocument.SaveOperationType.saveOperation), (copy, .saveAsOperation)] {
            try write("# T\n\n<script>one()</script>\n", to: url, mark: newMark())
            let doc = try open(url)
            doc.liveContentSource = { LiveContent(text: "# T\n", token: "page-1") }
            await doc.pullLiveContent()
            doc.trustDocument()
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                doc.save(to: target, ofType: MarkdownDocument.markdownType, for: operation) { error in
                    if let error { continuation.resume(throwing: error) } else { continuation.resume() }
                }
            }
            XCTAssertFalse(doc.isUntrusted)
            let again = try open(target)
            XCTAssertEqual(again.text, "# T\n")
            XCTAssertFalse(again.isUntrusted)
            doc.close()
        }
        XCTAssertTrue(try open(url).isUntrusted, "saved elsewhere, the first file still has the script")
    }

    /// The editor has said that there is an edit, and its text is not here yet.
    @MainActor func testTrustBeforeTheEditArrivedIsNotForTheFile() throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# T\n\n<script>one()</script>\n", to: url, mark: newMark())
        let doc = try open(url)
        doc.updateChangeCount(.changeDone)
        doc.trustDocument()
        XCTAssertTrue(try open(url).isUntrusted)
    }

    /// A save writes the text native has, which can be behind the page. Trust was for what the page shows.
    @MainActor func testTrustIsNotForAnOlderTextThatASaveWrites() async throws {
        let url = try folder().appendingPathComponent("doc.md"), script = "# T\n\n<script>one()</script>\n"
        try write(script, to: url, mark: newMark())
        let doc = try open(url)
        // The user takes the script out, and the page is slow to hand its text over.
        var answers = false
        doc.liveContentSource = {
            while !answers { try await Task.sleep(for: .milliseconds(10)) }
            return LiveContent(text: "# T\n", token: "page-1")
        }
        doc.editorSetDirty(true)
        doc.trustDocument()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            doc.save(to: url, ofType: MarkdownDocument.markdownType, for: .autosaveInPlaceOperation) { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), script, "written from the mirror")
        XCTAssertTrue(try open(url).isUntrusted, "nobody has trusted what was written")
        answers = true
        try await save(doc, "# T\n")
        XCTAssertFalse(try open(url).isUntrusted, "now the file is what they saw")
    }

    @MainActor private func autosave(_ doc: MarkdownDocument) async throws {
        let url = try XCTUnwrap(doc.fileURL)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            doc.save(to: url, ofType: MarkdownDocument.markdownType, for: .autosaveInPlaceOperation) { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }

    /// While somebody types, the page keeps quiet for a moment, and native knows of no newer text.
    @MainActor func testTrustAsksThePageForItsText() async throws {
        let url = try folder().appendingPathComponent("doc.md"), script = "# T\n\n<script>one()</script>\n\nmore\n"
        try write("# T\n", to: url, mark: newMark())
        let doc = try open(url)
        _ = doc.editorDocumentInfo()
        doc.liveContentSource = { LiveContent(text: script, token: "page-1") }
        await doc.pullLiveContent()
        // Not announced yet, and the answer comes after the save.
        var answers = false
        doc.liveContentSource = {
            while !answers { try await Task.sleep(for: .milliseconds(10)) }
            return LiveContent(text: "# T, no script\n", token: "page-2")
        }
        doc.trustDocument()
        try await autosave(doc)
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), script)
        XCTAssertTrue(try open(url).isUntrusted, "nobody has trusted what was written")
        answers = true
        try await save(doc, "# T, no script\n")
        XCTAssertFalse(try open(url).isUntrusted)
    }

    /// The page announces a change whose text was already saved: then the file is what the user trusted.
    @MainActor func testTrustIsRememberedWhenTheLastAnswerBringsNothingNew() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# T\n", to: url, mark: newMark())
        let doc = try open(url)
        _ = doc.editorDocumentInfo()
        doc.liveContentSource = { LiveContent(text: "# T2\n", token: "page-1") }
        await doc.pullLiveContent()
        doc.trustDocument()
        doc.editorContentChanged()
        try await autosave(doc)
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertFalse(doc.isDocumentEdited, "no further save comes")
        XCTAssertFalse(try open(url).isUntrusted)
        try doc.revert(toContentsOf: url, ofType: MarkdownDocument.markdownType)
        XCTAssertFalse(doc.isUntrusted)
    }

    /// A page that is still starting cannot say what it shows. Nobody edits, saves or closes here: Trust must
    /// be remembered all the same.
    @MainActor func testTrustIsRememberedWhenThePageAnswersLater() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# T\n", to: url, mark: newMark())
        let doc = try open(url)
        _ = doc.editorDocumentInfo()
        var isReady = false
        doc.liveContentSource = {
            guard isReady else { throw CocoaError(.featureUnsupported) }
            return LiveContent(text: "# T\n", token: "page-1")
        }
        doc.trustDocument()
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertFalse(doc.isUntrusted)
        XCTAssertFalse(doc.isDocumentEdited, "there is nothing to save")
        isReady = true
        try await Task.sleep(for: .milliseconds(1500))
        XCTAssertFalse(try open(url).isUntrusted)
        XCTAssertFalse(doc.isDocumentEdited)
    }

    /// The page goes with the text the user trusted, and the new one shows what native has: the script is
    /// back on the screen, and nobody has trusted that.
    @MainActor func testTrustGoesWithAPageThatNeverSaidWhatItShowed() async throws {
        for isAnnounced in [false, true] {
            let url = try folder().appendingPathComponent("doc.md"), script = "# T\n\n<script>one()</script>\n"
            try write(script, to: url, mark: newMark())
            let doc = try open(url)
            _ = doc.editorDocumentInfo()
            var wasAsked = false, isGone = false, wasTooLate = false
            doc.liveContentSource = {
                wasAsked = true
                while !isGone { try await Task.sleep(for: .milliseconds(10)) }
                wasTooLate = true
                return LiveContent(text: "# From the old page\n", token: "page-1")
            }
            if isAnnounced { doc.editorSetDirty(true) }
            doc.trustDocument()
            doc.setAllowNetwork(true)
            for _ in 0..<100 where !wasAsked { try await Task.sleep(for: .milliseconds(20)) }
            XCTAssertTrue(wasAsked)
            var changes = 0
            doc.onPolicyChanged = { changes += 1 }
            let info = doc.editorDocumentInfo()
            XCTAssertEqual(info["text"] as? String, script)
            XCTAssertEqual(info["quarantined"] as? Bool, true, "announced: \(isAnnounced)")
            XCTAssertTrue(doc.isUntrusted)
            XCTAssertFalse(doc.allowNetwork)
            XCTAssertEqual(changes, 1, "the window shows the banner")
            doc.liveContentSource = { LiveContent(text: script, token: "page-2") }
            isGone = true
            for _ in 0..<100 where !wasTooLate { try await Task.sleep(for: .milliseconds(20)) }
            XCTAssertTrue(wasTooLate)
            try await Task.sleep(for: .milliseconds(50))
            XCTAssertEqual(doc.text, script, "the old page's answer comes too late")
            try await autosave(doc)
            await doc.pullLiveContent()
            XCTAssertTrue(try open(url).isUntrusted)
            // Asked again, the user may say yes to what they see now.
            doc.trustDocument()
            await doc.pullLiveContent()
            try await autosave(doc)
            XCTAssertFalse(try open(url).isUntrusted)
            doc.close()
        }
    }

    /// The Read view shows the text native has. Until the page has answered, the user may have trusted another
    /// one: without the script they had just taken out.
    @MainActor func testScriptsStayOffUntilThePageHasAnsweredTrust() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# T\n\n<script>one()</script>\n", to: url, mark: newMark())
        let doc = try open(url)
        _ = doc.editorDocumentInfo()
        var answers = false, reloads = 0
        doc.liveContentSource = {
            while !answers { try await Task.sleep(for: .milliseconds(10)) }
            return LiveContent(text: "# T\n", token: "page-1")
        }
        doc.onPolicyChanged = { reloads += 1 }
        doc.trustDocument()
        doc.setAllowNetwork(true)
        let asked = reloads
        let before = try XCTUnwrap(MDViewRegistry.shared.context(for: doc.docId))
        XCTAssertTrue(before.quarantined)
        XCTAssertFalse(before.allowNetwork)
        answers = true
        for _ in 0..<100 where reloads == asked { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(reloads, asked + 1, "the view loads again with the scripts")
        let after = try XCTUnwrap(MDViewRegistry.shared.context(for: doc.docId))
        XCTAssertFalse(after.quarantined)
        XCTAssertTrue(after.allowNetwork)
        XCTAssertEqual(after.sourceProvider().0, "# T\n")
        await doc.pullLiveContent()
        XCTAssertEqual(reloads, asked + 1, "only the first answer changes something")
    }

    /// Another page than the one that was asked opens the text another program wrote: that answers, too.
    @MainActor func testScriptsRunWhenANewPageOpensTheTrustedText() async throws {
        let url = try folder().appendingPathComponent("doc.md"), mark = newMark()
        try write("# T\n", to: url, mark: mark)
        let doc = try open(url)
        _ = doc.editorDocumentInfo()
        doc.liveContentSource = { throw CocoaError(.featureUnsupported) }
        try swap("# Theirs\n", into: url, mark: mark)
        doc.reloadIfChangedOnDisk()
        doc.trustDocument()
        _ = doc.editorDocumentInfo()
        XCTAssertFalse(try XCTUnwrap(MDViewRegistry.shared.context(for: doc.docId)).quarantined)
    }

    /// While a page hangs, native asks less and less often. The page that takes its place gets the short pause
    /// again when the user presses Trust, not what was left of the long one.
    @MainActor func testTrustDoesNotWaitForThePauseOfAnEarlierPage() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# T\n", to: url, mark: newMark())
        let doc = try open(url)
        _ = doc.editorDocumentInfo()
        var questions = 0, isReady = false
        doc.liveContentSource = {
            questions += 1
            guard isReady else { throw CocoaError(.featureUnsupported) }
            return LiveContent(text: "# T\n", token: "page-\(questions)")
        }
        // One question for the change, then one each after 1, 2 and 4 s. The next pause is 8 s.
        doc.editorContentChanged()
        for _ in 0..<400 where questions < 4 { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertEqual(questions, 4)
        _ = doc.editorDocumentInfo()
        doc.trustDocument()
        for _ in 0..<100 where questions < 5 { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertGreaterThanOrEqual(questions, 5, "the new page is still starting")
        isReady = true
        func runsScripts() -> Bool { MDViewRegistry.shared.context(for: doc.docId)?.quarantined == false }
        for _ in 0..<80 where !runsScripts() { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertTrue(runsScripts(), "asked again after a second")
    }

    /// From the end of the page to the click on "Reload Editor" there may be minutes.
    @MainActor func testTrustGoesWhenThePageEndsBeforeItAnswered() async throws {
        TestSupport.openWindows(in: .read, for: self)
        let url = try folder().appendingPathComponent("doc.md")
        try write("# T\n\n<script>one()</script>\n", to: url, mark: newMark())
        let (document, _) = try await NSDocumentController.shared.openDocument(withContentsOf: url, display: true)
        addTeardownBlock { @MainActor in document.close() }
        let doc = try XCTUnwrap(document as? MarkdownDocument), controller = try XCTUnwrap(document.windowControllers.first as? DocumentWindowController)
        _ = doc.editorDocumentInfo()
        doc.liveContentSource = { throw CocoaError(.featureUnsupported) }
        doc.trustDocument()
        XCTAssertFalse(doc.isUntrusted)
        controller.editorView.onProcessTerminated?()
        XCTAssertTrue(doc.isUntrusted)
        XCTAssertEqual(controller.trustBanner.message, "The editor stopped before it confirmed the text you trusted. Check the text, and trust it again to turn scripts on.")
        controller.window?.attachedSheet.map { controller.window?.endSheet($0) }
    }

    /// A window whose real page has opened the document, so that it does not do so in the middle of the test.
    @MainActor private func openWindow(_ url: URL) async throws -> (MarkdownDocument, DocumentWindowController) {
        TestSupport.openWindows(in: .read, for: self)
        let doc = try open(url)
        doc.makeWindowControllers()
        let controller = try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController)
        controller.window?.orderFrontRegardless()
        let ready = try await TestSupport.poll(controller.editorView, "window.inlayEditor ? 'yes' : ''", timeout: 20)
        XCTAssertEqual(ready, "yes")
        return (doc, controller)
    }

    /// Nil when the banner does not show.
    @MainActor private func banner(_ controller: DocumentWindowController) -> (message: String, offersTrust: Bool)? {
        func button(in view: NSView) -> NSButton? { (view as? NSButton) ?? view.subviews.lazy.compactMap(button).first }
        let banner = controller.trustBanner
        return banner.isHidden ? nil : (banner.message, button(in: banner)?.isHidden == false)
    }

    /// Scripts wait for the page's answer. When that takes long, the window says so and does not ask for Trust again.
    @MainActor func testTheBannerSaysThatTrustWaitsForTheEditor() async throws {
        for isReplaced in [false, true] {
            let url = try folder().appendingPathComponent("doc.md")
            try write("# T\n", to: url, mark: newMark())
            let (doc, controller) = try await openWindow(url)
            XCTAssertEqual(banner(controller)?.message, "This file was downloaded from the internet. Scripts are off until you trust it.")
            XCTAssertEqual(banner(controller)?.offersTrust, true)
            doc.liveContentSource = { throw CocoaError(.featureUnsupported) }
            doc.trustDocument()
            XCTAssertNil(banner(controller), "usually the answer comes at once")
            for _ in 0..<200 where banner(controller) == nil { try await Task.sleep(for: .milliseconds(50)) }
            XCTAssertEqual(banner(controller)?.message, "Scripts are still off. They start when the editor has confirmed the text you trusted. If this takes long, close the document, open it again and trust it once more.")
            XCTAssertEqual(banner(controller)?.offersTrust, false)
            XCTAssertEqual(MDViewRegistry.shared.context(for: doc.docId)?.quarantined, true)
            if isReplaced {
                // Another program saves the file and drops the mark: there is no text left to ask about.
                try swap("# Theirs\n", into: url)
                doc.reloadIfChangedOnDisk()
                XCTAssertEqual(doc.text, "# Theirs\n")
            } else {
                doc.liveContentSource = { LiveContent(text: "# T\n", token: "page-1") }
                for _ in 0..<200 where banner(controller) != nil { try await Task.sleep(for: .milliseconds(50)) }
            }
            XCTAssertNil(banner(controller), "replaced: \(isReplaced)")
            XCTAssertEqual(MDViewRegistry.shared.context(for: doc.docId)?.quarantined, false)
        }
    }

    /// An answer that comes in time leaves no message behind.
    @MainActor func testTheBannerSaysNothingWhenTheEditorAnswers() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# T\n", to: url, mark: newMark())
        let (doc, controller) = try await openWindow(url)
        doc.trustDocument()
        try await Task.sleep(for: .seconds(3))
        XCTAssertNil(banner(controller))
        XCTAssertEqual(MDViewRegistry.shared.context(for: doc.docId)?.quarantined, false)
    }

    /// Without this the banner would come back with the words it had before Trust was pressed.
    @MainActor func testTheBannerSaysThatTheTrustedDocumentChanged() async throws {
        let changed = "This document was changed or replaced after you trusted it. Scripts are off until you trust it again."
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), other = dir.appendingPathComponent("other.md"), mark = newMark()
        try write("# One\n", to: url, mark: mark)
        try write("# Other\n", to: other, mark: mark)
        let (doc, controller) = try await openWindow(url)
        // By another program, with the same mark, a new one, and once more before the user has answered.
        for (text, itsMark, trusts) in [("# Two\n", mark, true), ("# Three\n", newMark(), true), ("# Four\n", nil, false)] as [(String, String?, Bool)] {
            if trusts {
                doc.trustDocument()
                XCTAssertFalse(doc.isUntrusted)
            }
            try swap(text, into: url, mark: itsMark ?? doc.quarantineValue)
            doc.reloadIfChangedOnDisk()
            XCTAssertEqual(doc.text, text)
            XCTAssertEqual(banner(controller)?.message, changed, text)
            XCTAssertEqual(banner(controller)?.offersTrust, true, text)
        }
        // By the user, who goes back to a version nobody has trusted.
        doc.trustDocument()
        try swap("# Old\n", into: url, mark: doc.quarantineValue)
        try doc.revert(toContentsOf: url, ofType: MarkdownDocument.markdownType)
        XCTAssertEqual(banner(controller)?.message, changed, "reverted")
        // A link says more than that.
        doc.trustDocument()
        try FileManager.default.removeItem(at: url)
        try FileManager.default.createSymbolicLink(at: url, withDestinationURL: other)
        doc.reloadIfChangedOnDisk()
        XCTAssertEqual(doc.text, "# Other\n")
        XCTAssertEqual(banner(controller)?.message, "This file was replaced by a link to another file. Scripts are off until you trust it.")
    }

    /// A copy is written from the text native has.
    @MainActor func testACopyDoesNotTakeAnUnansweredTrustAlong() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# T\n\n<script>one()</script>\n", to: url, mark: newMark())
        let doc = try open(url)
        _ = doc.editorDocumentInfo()
        doc.liveContentSource = { throw CocoaError(.featureUnsupported) }
        doc.trustDocument()
        let copy = try XCTUnwrap(try doc.duplicate() as? MarkdownDocument)
        addTeardownBlock { @MainActor in copy.close() }
        XCTAssertTrue(copy.isUntrusted)
        doc.liveContentSource = { LiveContent(text: doc.text, token: "page-1") }
        await doc.pullLiveContent()
        let second = try XCTUnwrap(try doc.duplicate() as? MarkdownDocument)
        addTeardownBlock { @MainActor in second.close() }
        XCTAssertFalse(second.isUntrusted, "answered, it goes along")
    }

    /// Two pages that open the document again and take nothing along: one that has answered, and one that
    /// loads the text another program wrote, which the user saw in the Read view when they pressed Trust.
    @MainActor func testTrustStaysWithAPageThatOpensTheDocumentAgain() async throws {
        let url = try folder().appendingPathComponent("doc.md"), mark = newMark()
        try write("# T\n", to: url, mark: mark)
        let doc = try open(url)
        doc.liveContentSource = { LiveContent(text: doc.text, token: "page-1") }
        _ = doc.editorDocumentInfo()
        doc.trustDocument()
        try await Task.sleep(for: .milliseconds(200))
        _ = doc.editorDocumentInfo()
        XCTAssertFalse(doc.isUntrusted, "it had answered")
        try swap("# Theirs\n", into: url, mark: mark)
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.isUntrusted)
        doc.trustDocument()
        _ = doc.editorDocumentInfo()
        XCTAssertFalse(doc.isUntrusted, "it only loads the new text")
        XCTAssertFalse(try open(url).isUntrusted)
    }

    /// Another program changed the file and changed it back; the banner still offers to take it.
    @MainActor func testTheFileOfAConflictAsksAlsoWhenItIsTheOldOne() async throws {
        let url = try folder().appendingPathComponent("doc.md"), script = "# T\n\n<script>one()</script>\n"
        try write(script, to: url, mark: newMark())
        let doc = try open(url)
        doc.liveContentSource = { LiveContent(text: "# T\n", token: "page-1") }
        await doc.pullLiveContent()
        try write("# Theirs\n", to: url)
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.hasConflict)
        try write(script, to: url)
        doc.reloadIfChangedOnDisk()
        doc.trustDocument()
        doc.resolveConflictByReloading()
        XCTAssertEqual(doc.text, script)
        XCTAssertTrue(doc.isUntrusted)
    }

    /// Whether AppKit keeps the mark with a version is AppKit's affair.
    @MainActor func testAnOlderVersionWithoutAMarkAsksToo() throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# New\n", to: url, mark: newMark())
        let doc = try open(url)
        doc.trustDocument()
        try swap("# Old\n", into: url)
        try doc.revert(toContentsOf: url, ofType: MarkdownDocument.markdownType)
        XCTAssertEqual(doc.text, "# Old\n")
        XCTAssertTrue(doc.isUntrusted)
        XCTAssertTrue(try open(url).isUntrusted, "and when it is opened later")
    }

    /// AppKit may read a version from where it keeps it.
    @MainActor func testOtherContentsReadFromElsewhereAsk() throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), version = dir.appendingPathComponent("version.md"), mark = newMark()
        try write("# New\n", to: url, mark: mark)
        try write("# Old\n", to: version, mark: mark)
        let doc = try open(url)
        doc.trustDocument()
        try doc.revert(toContentsOf: version, ofType: MarkdownDocument.markdownType)
        XCTAssertEqual(doc.text, "# Old\n")
        XCTAssertTrue(doc.isUntrusted)
    }

    /// One file in two windows: what the one saves is the user's work for the other as well.
    @MainActor func testASaveInAnotherWindowKeepsTrust() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# One\n", to: url, mark: newMark())
        let first = try open(url)
        first.trustDocument()
        let second = try open(url)
        XCTAssertFalse(second.isUntrusted)
        try await save(first, "# Two\n")
        second.reloadIfChangedOnDisk()
        XCTAssertEqual(second.text, "# Two\n")
        XCTAssertFalse(second.isUntrusted)
    }

    /// A pipe answers when somebody writes into it, and a device may never end. Neither is a document.
    func testOnlyAnOrdinaryFileIsRead() throws {
        let pipe = try folder().appendingPathComponent("pipe.md")
        XCTAssertEqual(mkfifo(pipe.path, 0o600), 0)
        for url in [pipe, URL(fileURLWithPath: "/dev/null"), pipe.deletingLastPathComponent()] {
            let done = expectation(description: url.lastPathComponent)
            nonisolated(unsafe) var wasRead: Bool?
            Thread.detachNewThread {
                wasRead = (try? DiskFile(url)) != nil
                done.fulfill()
            }
            let answered = XCTWaiter().wait(for: [done], timeout: 2) == .completed
            XCTAssertTrue(answered, "\(url.lastPathComponent) holds the reader up")
            guard answered else {
                // Somebody writes at last, or the thread would stay for good.
                let writer = Darwin.open(url.path, O_WRONLY | O_NONBLOCK)
                if writer >= 0 { Darwin.close(writer) }
                continue
            }
            XCTAssertEqual(wasRead, false, url.lastPathComponent)
        }
    }

    /// The watcher opens what lies at the path before anybody reads it. A busy machine stands still for seconds
    /// by itself, so this does not ask how long it took: whoever waits for the pipe goes on only after somebody
    /// has written into it, and that happens after 20 s. A machine that needs so long for the whole test fails
    /// it too; the stack in the log tells the two apart.
    @MainActor func testAPipeInPlaceOfAnOpenDocumentHoldsNobodyUp() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), pipe = dir.appendingPathComponent("pipe")
        try write("# Mine\n", to: url)
        let doc = try open(url)
        doc.makeWindowControllers()
        XCTAssertEqual(mkfifo(pipe.path, 0o600), 0)
        let writer = PipeWriter(url)
        defer { _ = writer.stop() }
        XCTAssertEqual(rename(pipe.path, url.path), 0)
        // Long enough for the watcher, its delay and NSDocument to have looked.
        var longest = try await longestPause()
        XCTAssertEqual(doc.text, "# Mine\n")
        // The file comes back.
        try swap("# Back\n", into: url)
        longest = max(longest, try await longestPause(steps: 400) { doc.text == "# Back\n" })
        XCTAssertEqual(doc.text, "# Back\n")
        XCTAssertFalse(writer.stop(), "the app stood still until somebody wrote")
        print("The pipe test's longest pause: \(longest)")
    }

    /// The user goes on writing while the pipe is there. macOS would wait for it, also for a Save As elsewhere and a
    /// Duplicate, and every later save and closing with it. Each has to fail at once, and the document still says that its text
    /// is not on disk. No window: its page would answer for the text as well.
    @MainActor func testAnEditIsNotLostToAPipeInPlaceOfTheFile() async throws {
        for savesElsewhere in [false, true] {
            let dir = try folder(), url = dir.appendingPathComponent("doc.md"), pipe = dir.appendingPathComponent("pipe"), other = dir.appendingPathComponent("other.md")
            try write("# Mine\n", to: url)
            // Under a second name the writer still finds the pipe when the file is back. When a step fails, it goes
            // on until the document is closed (this was registered first, so it runs last), or closing would wait.
            let samePipe = dir.appendingPathComponent("same-pipe")
            XCTAssertEqual(mkfifo(pipe.path, 0o600), 0)
            XCTAssertEqual(link(pipe.path, samePipe.path), 0)
            let writer = PipeWriter(samePipe)
            addTeardownBlock { _ = writer.stop() }
            let doc = try open(url)
            XCTAssertEqual(rename(pipe.path, url.path), 0)
            _ = try await longestPause()
            var failure: Error?
            do { try await save(doc, "# Edited\n", as: savesElsewhere ? other : nil) } catch { failure = error }
            XCTAssertNotNil(failure)
            XCTAssertFalse(failure is MarkdownDocument.TimeoutError, "the save never came to an end, elsewhere: \(savesElsewhere)")
            XCTAssertEqual(doc.text, "# Edited\n")
            XCTAssertTrue(doc.isDocumentEdited)
            XCTAssertEqual(doc.fileURL, url)
            if savesElsewhere {
                let isMoved = try await MarkdownDocument.withTimeout(.seconds(10)) { @MainActor in
                    await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                        doc.move(to: dir.appendingPathComponent("moved.md")) { error in continuation.resume(returning: error == nil) }
                    }
                }
                XCTAssertFalse(isMoved)
                XCTAssertThrowsError(try doc.duplicate(), "it would wait on the main thread")
                for action in [#selector(NSDocument.revertToSaved(_:)), #selector(NSDocument.browseVersions(_:))] {
                    XCTAssertFalse(doc.validateUserInterfaceItem(NSMenuItem(title: "", action: action, keyEquivalent: "")))
                }
            }
            // The file is back with the bytes the document last knew. Once the watcher has seen it, a save goes through.
            try swap("# Mine\n", into: url)
            let date = try DiskFile(url).modified
            _ = try await longestPause(steps: 600) { doc.fileModificationDate == date }
            XCTAssertEqual(doc.fileModificationDate, date, "the watcher has seen the file")
            try await save(doc, "# Edited again\n", as: savesElsewhere ? other : nil)
            XCTAssertEqual(try String(contentsOf: savesElsewhere ? other : url, encoding: .utf8), "# Edited again\n")
            XCTAssertFalse(doc.isDocumentEdited)
            XCTAssertFalse(writer.stop(), "nobody waited until somebody wrote")
        }
    }

    /// The other half of the error's advice: nothing is at the path, and the save makes the file.
    @MainActor func testASaveGoesThroughOnceThePipeIsRemoved() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), pipe = dir.appendingPathComponent("pipe")
        try write("# Mine\n", to: url)
        let doc = try open(url)
        XCTAssertEqual(mkfifo(pipe.path, 0o600), 0)
        XCTAssertEqual(rename(pipe.path, url.path), 0)
        do {
            try await save(doc, "# Edited\n")
            XCTFail("saved over a pipe")
        } catch {}
        XCTAssertEqual(unlink(url.path), 0)
        _ = try await longestPause()
        try await save(doc, "# Edited\n")
        XCTAssertEqual(try String(contentsOf: url, encoding: .utf8), "# Edited\n")
        XCTAssertFalse(doc.isDocumentEdited)
    }

    @MainActor func testNothingTakesThePlaceOfAFolder() async throws {
        enum Way: CaseIterable { case save, autosave, saveAs, move }
        for way in Way.allCases {
            let dir = try folder(), url = dir.appendingPathComponent("doc.md"), other = dir.appendingPathComponent("other.md")
            try write("# Mine\n", to: url)
            let doc = try open(url), place = way == .save || way == .autosave ? url : other
            if place == url { XCTAssertEqual(unlink(url.path), 0) }
            try FileManager.default.createDirectory(at: place, withIntermediateDirectories: false)
            let kept = place.appendingPathComponent("kept.txt")
            try Data("kept".utf8).write(to: kept)
            _ = try await longestPause()
            var failure: Error?
            do {
                switch way {
                case .save: try await save(doc, "# Edited\n")
                case .autosave:
                    doc.liveContentSource = { LiveContent(text: "# Edited\n", token: "page-1") }
                    await doc.pullLiveContent()
                    try await MarkdownDocument.withTimeout(.seconds(10)) { @MainActor in
                        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                            doc.autosave(withImplicitCancellability: false) { error in
                                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
                            }
                        }
                    }
                case .saveAs: try await save(doc, "# Edited\n", as: other)
                case .move: try await move(doc, to: other)
                }
            } catch { failure = error }
            XCTAssertNotNil(failure, "\(way)")
            XCTAssertFalse(failure is MarkdownDocument.TimeoutError, "\(way)")
            XCTAssertEqual(try? Data(contentsOf: kept), Data("kept".utf8), "\(way)")
            if way != .move { XCTAssertTrue(doc.isDocumentEdited, "\(way)") }
            if way == .save {
                let elsewhere = dir.appendingPathComponent("elsewhere.md")
                try await save(doc, "# Edited\n", as: elsewhere)
                XCTAssertEqual(try String(contentsOf: elsewhere, encoding: .utf8), "# Edited\n")
                XCTAssertEqual(try? Data(contentsOf: kept), Data("kept".utf8), "after the Save As elsewhere")
            }
            doc.updateChangeCount(.changeCleared) // or AppKit's own autosave may put up an alert that nobody answers
        }
    }

    /// Only the document moves, never a folder that lies where its file was. With the file back, it does.
    @MainActor func testAMoveLeavesAFolderInTheDocumentsOwnPlace() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), other = dir.appendingPathComponent("other.md")
        try write("# Mine\n", to: url)
        let doc = try open(url)
        XCTAssertEqual(unlink(url.path), 0)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
        let kept = url.appendingPathComponent("kept.txt")
        try Data("kept".utf8).write(to: kept)
        _ = try await longestPause()
        var failure: Error?
        do { try await move(doc, to: other) } catch { failure = error }
        guard let error = failure as? CocoaError else { return XCTFail("the move was not refused: \(String(describing: failure))") }
        XCTAssertEqual((error as NSError).localizedFailureReason, "“doc.md” is a folder now.")
        XCTAssertEqual(try? Data(contentsOf: kept), Data("kept".utf8))
        XCTAssertFalse(FileManager.default.fileExists(atPath: other.path))
        XCTAssertEqual(doc.fileURL, url)
        XCTAssertEqual(doc.text, "# Mine\n")

        try FileManager.default.removeItem(at: url)
        try swap("# Mine\n", into: url)
        let date = try DiskFile(url).modified
        _ = try await longestPause(steps: 600) { doc.fileModificationDate == date }
        XCTAssertEqual(doc.fileModificationDate, date, "the watcher has seen the file")
        try await move(doc, to: other)
        XCTAssertEqual(try String(contentsOf: other, encoding: .utf8), "# Mine\n")
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        XCTAssertEqual(doc.fileURL?.lastPathComponent, "other.md")
    }

    /// Sleeps on the main actor in steps of 25 ms until `isDone`, or for so many steps. The longest step tells
    /// how long the app stood still. For the log only: a busy machine does that by itself.
    @MainActor private func longestPause(steps: Int = 60, until isDone: () -> Bool = { false }) async throws -> Duration {
        let clock = ContinuousClock()
        var last = clock.now, longest = Duration.zero
        for _ in 0..<steps where !isDone() {
            try await Task.sleep(for: .milliseconds(25))
            longest = max(longest, clock.now - last)
            last = clock.now
        }
        return longest
    }

    /// Writes into a pipe after 20 s, or the run would stand still for good, unless it is stopped before. Before
    /// it writes, it prints where the thread that made it stands: that names the call that waits.
    private final class PipeWriter: @unchecked Sendable {
        private let lock = NSLock(), maker = pthread_self()
        private var isStopped = false, hasWritten = false
        nonisolated(unsafe) private static let frames = UnsafeMutablePointer<UnsafeMutableRawPointer?>.allocate(capacity: 80)

        init(_ url: URL) {
            Thread.detachNewThread { [self] in
                Thread.sleep(forTimeInterval: 20)
                var isFirst = true
                // Several can wait, one after the other.
                for _ in 0..<50 where lock.withLock({ if !isStopped { hasWritten = true }; return !isStopped }) {
                    if isFirst { printStack() }
                    isFirst = false
                    // Whoever waits to read goes on after the first, whoever waits to write after the second.
                    for end in [O_WRONLY, O_RDONLY] {
                        let descriptor = Darwin.open(url.path, end | O_NONBLOCK)
                        if descriptor >= 0 { Darwin.close(descriptor) }
                    }
                    Thread.sleep(forTimeInterval: 0.1)
                }
            }
        }

        private func printStack() {
            // The first call may load what it needs, and the buffer is made here: a signal handler must do neither.
            _ = backtrace(Self.frames, 80)
            // The handler stays: without one, a signal that arrives late would end the process. The signal can end
            // the wait itself; `hasWritten` is set by then, so the test fails all the same.
            signal(SIGUSR2) { _ in
                backtrace_symbols_fd(PipeWriter.frames, backtrace(PipeWriter.frames, 80), STDOUT_FILENO)
            }
            print("Nobody has written into the pipe for 20 s. The thread that waits:")
            fflush(stdout)
            pthread_kill(maker, SIGUSR2)
            Thread.sleep(forTimeInterval: 0.5)
        }

        /// Whether it has written.
        func stop() -> Bool { lock.withLock { isStopped = true; return hasWritten } }
    }

    /// NSDocument compares the date to the last bit and refuses to save over a file that seems newer or older.
    func testTheDateOfAFileIsTheOneFoundationReads() throws {
        let dir = try folder()
        for index in 0..<200 {
            let url = dir.appendingPathComponent("\(index).md")
            try write("x", to: url)
            XCTAssertEqual(try DiskFile(url).modified, try FileManager.default.attributesOfItem(atPath: url.path)[.modificationDate] as? Date)
        }
    }

    /// Only "there is none" is no mark.
    func testAMarkThatCannotBeReadIsAMark() {
        func answer(_ codes: [Int32]) -> String? {
            var left = codes
            return Quarantine.value { _, _ in
                errno = left.isEmpty ? EIO : left.removeFirst()
                return -1
            }
        }
        XCTAssertNil(answer([ENOATTR]))
        XCTAssertNil(answer([ENOTSUP]))
        XCTAssertEqual(answer([EIO]), Quarantine.unreadable)
        XCTAssertEqual(answer([EACCES]), Quarantine.unreadable)
    }

    /// Between a look at a path and the mark, somebody may put a link there.
    func testAMarkCanStayOffTheFileBehindALink() throws {
        let dir = try folder(), target = dir.appendingPathComponent("target.md"), link = dir.appendingPathComponent("link.md")
        try write("# Theirs\n", to: target)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: target)
        Quarantine.setQuarantine(link, value: newMark(), throughLinks: false)
        XCTAssertNil(Quarantine.value(of: target))
        XCTAssertTrue(Quarantine.setQuarantine(link, value: newMark()))
        XCTAssertNotNil(Quarantine.value(of: target), "a save through a link marks what it wrote")
    }

    func testAMarkNobodyMayReadIsAMark() {
        XCTAssertEqual(Quarantine.value { _, _ in errno = EPERM; return -1 }, Quarantine.unreadable)
    }

    // MARK: Allow Network

    @MainActor func testAllowNetworkIsNotForTheNextFileAtThePath() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# Mine\n", to: url)
        let doc = try open(url)
        doc.setAllowNetwork(true)
        XCTAssertTrue(try open(url).allowNetwork, "the same file")
        doc.close()
        try swap("# Theirs\n", into: url)
        XCTAssertFalse(try open(url).allowNetwork, "another file")
    }

    /// A save replaces the file, and so does another editor while the document is open: the user is looking at it.
    @MainActor func testAllowNetworkStaysWithTheDocument() async throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# One\n", to: url)
        let doc = try open(url)
        doc.setAllowNetwork(true)
        try await save(doc, "# Two\n")
        XCTAssertTrue(try open(url).allowNetwork, "after a save")
        try swap("# Three\n", into: url)
        doc.reloadIfChangedOnDisk()
        XCTAssertEqual(doc.text, "# Three\n")
        XCTAssertTrue(doc.allowNetwork)
        XCTAssertTrue(try open(url).allowNetwork, "after a change the open document took in")
        doc.setAllowNetwork(false)
        XCTAssertFalse(try open(url).allowNetwork)
    }

    /// Trust answers for scripts. The answer about the network was for the file before.
    @MainActor func testTrustForAnotherFileDoesNotBringTheNetwork() throws {
        let url = try folder().appendingPathComponent("doc.md")
        try write("# Mine\n", to: url)
        let doc = try open(url)
        doc.setAllowNetwork(true)
        try swap("# Theirs\n", into: url, mark: newMark())
        doc.reloadIfChangedOnDisk()
        XCTAssertTrue(doc.isUntrusted)
        doc.trustDocument()
        XCTAssertFalse(doc.isUntrusted)
        XCTAssertFalse(doc.allowNetwork)
        XCTAssertFalse(try open(url).allowNetwork)
        TrustStore.shared.revokeTrust(path: url.path, quarantineValue: doc.quarantineValue)
    }

    /// The same when the bytes changed while nobody looked, in the same file.
    @MainActor func testTrustAfterAChangeWhileClosedDoesNotBringTheNetwork() throws {
        let url = try folder().appendingPathComponent("doc.md"), mark = newMark()
        try write("# Mine\n", to: url, mark: mark)
        let doc = try open(url)
        doc.trustDocument()
        doc.setAllowNetwork(true)
        XCTAssertTrue(try open(url).allowNetwork)
        doc.close()
        let before = DiskFile.identity(at: url)
        try write("# Theirs\n", to: url)
        XCTAssertEqual(DiskFile.identity(at: url), before, "written in place")
        XCTAssertEqual(Quarantine.value(of: url), mark)
        let again = try open(url)
        XCTAssertTrue(again.isUntrusted)
        again.trustDocument()
        XCTAssertFalse(again.isUntrusted)
        XCTAssertFalse(again.allowNetwork)
        XCTAssertFalse(try open(url).allowNetwork)
    }

    /// One file, two ways to it.
    @MainActor func testTheNetworkIsForgottenHoweverTheFileIsOpened() throws {
        for allowedThroughTheLink in [false, true] {
            let dir = try folder(), real = dir.appendingPathComponent("real.md"), link = dir.appendingPathComponent("link.md")
            try write("# Mine\n", to: real, mark: newMark())
            try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
            let (first, second) = allowedThroughTheLink ? (link, real) : (real, link)
            let doc = try open(first)
            doc.trustDocument()
            doc.setAllowNetwork(true)
            doc.close()
            try write("# Theirs\n", to: real)
            let other = try open(second)
            XCTAssertTrue(other.isUntrusted)
            other.trustDocument()
            let again = try open(first)
            XCTAssertFalse(again.isUntrusted)
            XCTAssertFalse(again.allowNetwork, "through the link: \(allowedThroughTheLink)")
            TrustStore.shared.revokeTrust(path: real.path, quarantineValue: other.quarantineValue)
        }
    }

    /// Contents opened in place of a file say nothing about the file.
    @MainActor func testOtherContentsLeaveTheAnswerForTheFile() throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), foreign = dir.appendingPathComponent("foreign.md")
        try write("# Mine\n", to: url)
        try write("# Theirs\n", to: foreign, mark: newMark())
        try open(url).setAllowNetwork(true)
        let doc = try MarkdownDocument(for: url, withContentsOf: foreign, ofType: MarkdownDocument.markdownType)
        addTeardownBlock { @MainActor in doc.close() }
        XCTAssertTrue(doc.isUntrusted)
        XCTAssertFalse(doc.allowNetwork)
        XCTAssertTrue(try open(url).allowNetwork)
    }

    /// And when another window writes an untrusted text over the file this one shows.
    @MainActor func testTrustAfterAnotherWindowWroteDoesNotBringTheNetwork() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("a.md"), other = dir.appendingPathComponent("b.md"), mark = newMark()
        try write("# Mine\n", to: url, mark: mark)
        try write("# Theirs\n", to: other, mark: mark)
        let shown = try open(url), theirs = try open(other)
        NSDocumentController.shared.addDocument(shown)
        shown.trustDocument()
        shown.setAllowNetwork(true)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            theirs.save(to: url, ofType: MarkdownDocument.markdownType, for: .saveToOperation) { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
        XCTAssertTrue(shown.isUntrusted)
        XCTAssertFalse(shown.allowNetwork, "at once, before the window has read the file")
        shown.reloadIfChangedOnDisk()
        XCTAssertEqual(shown.text, "# Theirs\n")
        XCTAssertTrue(shown.isUntrusted)
        shown.trustDocument()
        XCTAssertFalse(shown.allowNetwork)
        XCTAssertFalse(try open(url).allowNetwork)
    }

    @MainActor func testTurningTheNetworkOffHoldsForEarlierNames() throws {
        let dir = try folder(), a = dir.appendingPathComponent("a.md"), b = dir.appendingPathComponent("b.md")
        try write("# Mine\n", to: a)
        let doc = try open(a)
        doc.makeWindowControllers()
        doc.setAllowNetwork(true)
        try FileManager.default.moveItem(at: a, to: b)
        doc.fileURL = b
        XCTAssertTrue(try open(b).allowNetwork, "it goes along")
        doc.setAllowNetwork(false)
        try FileManager.default.moveItem(at: b, to: a)
        doc.fileURL = a
        XCTAssertFalse(try open(a).allowNetwork)
        TrustStore.shared.forbidNetwork(path: b.path)
    }

    /// A document that was made in Inlay, or restored from a draft, is asked about once like any other.
    @MainActor func testRevertAndRestoredWorkKeepTheNetwork() async throws {
        let dir = try folder(), url = dir.appendingPathComponent("doc.md"), kept = dir.appendingPathComponent("kept.md")
        let made = MarkdownDocument()
        made.makeWindowControllers()
        addTeardownBlock { @MainActor in made.close(); TrustStore.shared.forbidNetwork(path: url.path) }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            made.save(to: url, ofType: MarkdownDocument.markdownType, for: .saveAsOperation) { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
        XCTAssertEqual(made.fileURL, url)
        made.setAllowNetwork(true)
        try swap("# Old\n", into: url)
        try made.revert(toContentsOf: url, ofType: MarkdownDocument.markdownType)
        XCTAssertTrue(made.allowNetwork, "the open document has it")
        try made.revert(toContentsOf: url, ofType: MarkdownDocument.markdownType)
        XCTAssertTrue(made.allowNetwork)
        made.reloadIfChangedOnDisk()
        try write("# Draft\n", to: kept)
        let restored = try MarkdownDocument(for: url, withContentsOf: kept, ofType: MarkdownDocument.markdownType)
        addTeardownBlock { @MainActor in restored.close() }
        XCTAssertEqual(restored.text, "# Draft\n")
        XCTAssertTrue(restored.allowNetwork, "asked for the document's file, not for the draft")
    }

    // MARK: Settings

    /// Puts the settings of whoever runs the tests aside.
    @MainActor private func withNoSettings() {
        let key = "live.inlay.settings", before = UserDefaults.standard.object(forKey: key)
        UserDefaults.standard.removeObject(forKey: key)
        addTeardownBlock { UserDefaults.standard.set(before, forKey: key) }
    }

    @MainActor func testOnlyKnownSettingsAreStored() throws {
        let url = TestSupport.repoRoot.appendingPathComponent("fixtures/golden/settings.json")
        let golden = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let cases = try XCTUnwrap(golden["cases"] as? [[String: Any]])
        XCTAssertGreaterThan(cases.count, 5)
        let doc = MarkdownDocument(), bridge = EditorBridge(delegate: doc)
        for one in cases {
            withNoSettings()
            let reply = try bridge.handle(["method": "setSettings", "args": [XCTUnwrap(one["patch"])]])
            XCTAssertEqual(reply as? NSDictionary, one["accepted"] as? NSDictionary, "\(one["name"] ?? "")")
            XCTAssertEqual(SettingsStore.shared.current() as NSDictionary, one["accepted"] as? NSDictionary, "stored: \(one["name"] ?? "")")
        }
    }

    @MainActor func testTheSettingsWindowMayChangeTheRest() throws {
        let url = TestSupport.repoRoot.appendingPathComponent("fixtures/golden/settings.json")
        let golden = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let cases = try XCTUnwrap(golden["cases for the settings window"] as? [[String: Any]])
        XCTAssertGreaterThan(cases.count, 1)
        for one in cases {
            let name = "live.inlay.tests.\(UUID().uuidString)", defaults = try XCTUnwrap(UserDefaults(suiteName: name))
            defer { defaults.removePersistentDomain(forName: name) }
            let store = SettingsStore(defaults: defaults)
            store.update(try XCTUnwrap(one["patch"] as? [String: Any]))
            XCTAssertEqual(store.current() as NSDictionary, one["accepted"] as? NSDictionary, "\(one["name"] ?? "")")
        }
    }

    /// The editor shows documents. What a document may do is for the settings window to change.
    @MainActor func testTheEditorCannotLoosenWhatDocumentsMayDo() throws {
        withNoSettings()
        let doc = MarkdownDocument(), bridge = EditorBridge(delegate: doc)
        _ = try bridge.handle(["method": "setSettings", "args": [["readView": ["allowNetworkByDefault": true], "quickLook": ["runScripts": true]]]])
        XCTAssertEqual(SettingsStore.shared.current() as NSDictionary, [:])
    }
}
