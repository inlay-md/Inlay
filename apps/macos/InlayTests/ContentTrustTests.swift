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

    @MainActor private func save(_ doc: MarkdownDocument, _ text: String) async throws {
        doc.liveContentSource = { LiveContent(text: text, token: "page-\(text.count)") }
        await doc.pullLiveContent()
        let url = try XCTUnwrap(doc.fileURL)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            doc.save(to: url, ofType: MarkdownDocument.markdownType, for: .saveOperation) { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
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
        XCTExpectFailure("the text native holds is taken for the one on screen")
        let url = try folder().appendingPathComponent("doc.md")
        try write("# T\n\n<script>one()</script>\n", to: url, mark: newMark())
        let doc = try open(url)
        doc.updateChangeCount(.changeDone)
        doc.trustDocument()
        XCTAssertTrue(try open(url).isUntrusted)
    }

    /// Another program changed the file and changed it back; the banner still offers to take it.
    @MainActor func testTheFileOfAConflictAsksAlsoWhenItIsTheOldOne() async throws {
        XCTExpectFailure("the bytes are known, so they count as looked at")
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
        XCTExpectFailure("without a mark it counts as the user's own file")
        let url = try folder().appendingPathComponent("doc.md")
        try write("# New\n", to: url, mark: newMark())
        let doc = try open(url)
        doc.trustDocument()
        try swap("# Old\n", into: url)
        try doc.revert(toContentsOf: url, ofType: MarkdownDocument.markdownType)
        XCTAssertEqual(doc.text, "# Old\n")
        XCTAssertTrue(doc.isUntrusted)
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
        XCTExpectFailure("trust is kept for the real path, the network for the one that was opened")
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
        XCTExpectFailure("the file's own answer is removed")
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
