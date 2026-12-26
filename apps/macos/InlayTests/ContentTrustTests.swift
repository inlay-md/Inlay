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
        addTeardownBlock { @MainActor in doc.close() }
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
        XCTExpectFailure("S7: trust hangs on the path and the mark")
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
        XCTExpectFailure("S7: trust hangs on the path and the mark")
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
        XCTExpectFailure("S7: the new path is taken for the document's own file")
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
        XCTExpectFailure("the bytes are read first and the mark afterwards, by path")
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

    // MARK: Allow Network

    @MainActor func testAllowNetworkIsNotForTheNextFileAtThePath() async throws {
        XCTExpectFailure("S7: remembered by path alone")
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

    // MARK: Settings

    /// Puts the settings of whoever runs the tests aside.
    @MainActor private func withNoSettings() {
        let key = "live.inlay.settings", before = UserDefaults.standard.object(forKey: key)
        UserDefaults.standard.removeObject(forKey: key)
        addTeardownBlock { UserDefaults.standard.set(before, forKey: key) }
    }

    @MainActor func testOnlyKnownSettingsAreStored() throws {
        XCTExpectFailure("S8: whatever the page sends is stored")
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

    /// The editor shows documents. What a document may do is for the settings window to change.
    @MainActor func testTheEditorCannotLoosenWhatDocumentsMayDo() throws {
        XCTExpectFailure("S8: whatever the page sends is stored")
        withNoSettings()
        let doc = MarkdownDocument(), bridge = EditorBridge(delegate: doc)
        _ = try bridge.handle(["method": "setSettings", "args": [["readView": ["allowNetworkByDefault": true], "quickLook": ["runScripts": true]]]])
        XCTAssertEqual(SettingsStore.shared.current() as NSDictionary, [:])
    }
}
