// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import WebKit
import XCTest

/// Findings C5 to C8 (MH-8): the watcher after a delete, closed documents, a hung editor, `%` in names.
final class ShellRobustnessTests: XCTestCase {
    private func temporaryFolder() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-shell-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    @MainActor private func open(_ url: URL, mode: ViewMode) throws -> (MarkdownDocument, DocumentWindowController) {
        TestSupport.openWindows(in: mode, for: self)
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        doc.makeWindowControllers()
        return (doc, try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController))
    }

    @MainActor private func waitUntil(timeout: TimeInterval = 5, _ condition: () -> Bool) async throws -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition(), Date() < deadline { try await Task.sleep(for: .milliseconds(25)) }
        return condition()
    }

    // MARK: C5

    @MainActor func testADeletedFileIsNotPolled() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("one".utf8).write(to: url)
        let watcher = FileWatcher(url: url, debounce: 0.05) {}
        defer { watcher.stop() }
        try FileManager.default.removeItem(at: url)
        try await Task.sleep(for: .seconds(1))
        let before = watcher.openAttempts
        try await Task.sleep(for: .seconds(2))
        // Two retries fall into these two seconds (the delay has reached 1.2 s), and each looks twice:
        // before and after it watches the folder again. One more retry is allowed for a slow machine.
        XCTAssertLessThanOrEqual(watcher.openAttempts - before, 6, "about 13 at a fixed 150 ms")
    }

    /// A vnode watch follows the folder it opened, not the path: when the project folder is moved aside
    /// and a fresh one takes its place, no event arrives and only the slow retry finds the file.
    @MainActor func testAFileThatComesBackInAReplacedFolderIsPickedUpAgain() async throws {
        let project = try temporaryFolder().appendingPathComponent("project", isDirectory: true)
        let docs = project.appendingPathComponent("docs", isDirectory: true)
        try FileManager.default.createDirectory(at: docs, withIntermediateDirectories: true)
        let url = docs.appendingPathComponent("doc.md")
        try Data("one".utf8).write(to: url)
        var latest = ""
        let watcher = FileWatcher(url: url, debounce: 0.05) { latest = (try? String(contentsOf: url, encoding: .utf8)) ?? latest }
        defer { watcher.stop() }
        try FileManager.default.removeItem(at: url)
        try await Task.sleep(for: .milliseconds(300))
        try FileManager.default.moveItem(at: project, to: project.deletingLastPathComponent().appendingPathComponent("project.old"))
        try FileManager.default.createDirectory(at: docs, withIntermediateDirectories: true)
        try Data("two".utf8).write(to: url)
        let back = try await waitUntil(timeout: 8) { latest == "two" }
        XCTAssertTrue(back)
    }

    /// The file may be replaced between opening it and the kernel watching it; the watch would then be on
    /// a file nobody writes any more. Many at once, because each one is a race.
    @MainActor func testAFileReplacedWhileTheWatchIsBeingSetUpIsStillWatched() async throws {
        let folder = try temporaryFolder()
        var latest: [Int: String] = [:]
        var watchers: [FileWatcher] = []
        defer { watchers.forEach { $0.stop() } }
        let urls = (0..<60).map { folder.appendingPathComponent("doc\($0).md") }
        for (i, url) in urls.enumerated() {
            try Data("one".utf8).write(to: url)
            let next = folder.appendingPathComponent("next\(i)")
            try Data("two".utf8).write(to: next)
            watchers.append(FileWatcher(url: url, debounce: 0.05) { latest[i] = try? String(contentsOf: url, encoding: .utf8) })
            XCTAssertEqual(rename(next.path, url.path), 0)
        }
        try await Task.sleep(for: .milliseconds(500))
        for url in urls {
            let handle = try FileHandle(forWritingTo: url)
            try handle.seekToEnd()
            try handle.write(contentsOf: Data(" three".utf8))
            try handle.close()
        }
        let all = try await waitUntil { latest.values.filter { $0 == "two three" }.count == urls.count }
        XCTAssertTrue(all, "\(latest.values.filter { $0 == "two three" }.count) of \(urls.count) are still watched")
    }

    @MainActor func testAFolderThatIsGoneIsTriedLessAndLessOften() async throws {
        let folder = try temporaryFolder().appendingPathComponent("sub", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appendingPathComponent("doc.md")
        try Data("one".utf8).write(to: url)
        let watcher = FileWatcher(url: url, debounce: 0.05) {}
        defer { watcher.stop() }
        try FileManager.default.removeItem(at: folder)
        try await Task.sleep(for: .seconds(3))
        XCTAssertLessThanOrEqual(watcher.openAttempts, 9, "about 20 at a fixed 150 ms")
    }

    /// Editors and `git checkout` delete and recreate; the watch must follow, and keep following.
    @MainActor func testAFileThatIsDeletedAndRecreatedIsPickedUpAgain() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("one".utf8).write(to: url)
        var seen: [String] = []
        let watcher = FileWatcher(url: url, debounce: 0.05) {
            if let text = try? String(contentsOf: url, encoding: .utf8), seen.last != text { seen.append(text) }
        }
        defer { watcher.stop() }
        try FileManager.default.removeItem(at: url)
        try await Task.sleep(for: .milliseconds(700))
        try Data("two".utf8).write(to: url)
        let recreated = try await waitUntil { seen.last == "two" }
        XCTAssertTrue(recreated, "\(seen)")
        let handle = try FileHandle(forWritingTo: url)
        try handle.seekToEnd()
        try handle.write(contentsOf: Data(" three".utf8))
        try handle.close()
        let appended = try await waitUntil { seen.last == "two three" }
        XCTAssertTrue(appended, "the new file is watched, not only noticed once: \(seen)")
    }

    @MainActor func testAFolderThatIsDeletedAndRecreatedIsPickedUpAgain() async throws {
        let folder = try temporaryFolder().appendingPathComponent("sub", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appendingPathComponent("doc.md")
        try Data("one".utf8).write(to: url)
        var latest = ""
        let watcher = FileWatcher(url: url, debounce: 0.05) { latest = (try? String(contentsOf: url, encoding: .utf8)) ?? latest }
        defer { watcher.stop() }
        try FileManager.default.removeItem(at: folder)
        try await Task.sleep(for: .milliseconds(700))
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("two".utf8).write(to: url)
        let back = try await waitUntil { latest == "two" }
        XCTAssertTrue(back)
    }

    /// On a volume whose file ids never agree every watch looks replaced; that must not become a loop,
    /// and a change must still be reported.
    @MainActor func testAVolumeWithUnstableFileIdsIsNotTriedInALoop() async throws {
        XCTExpectFailure("a watch that looks replaced is set up again at once, without end (fixed in the next commit)")
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("one".utf8).write(to: url)
        var latest = ""
        let watcher = FileWatcher(url: url, debounce: 0.05, isCurrent: { _, _ in false }) { latest = (try? String(contentsOf: url, encoding: .utf8)) ?? latest }
        defer { watcher.stop() }
        try await Task.sleep(for: .milliseconds(500))
        try Data("two".utf8).write(to: url)
        let reported = try await waitUntil { latest == "two" }
        XCTAssertTrue(reported, "the change is noticed by the slow retry")
        XCTAssertLessThanOrEqual(watcher.openAttempts, 12)
    }

    // MARK: C6

    @MainActor func testAClosedDocumentIsReleased() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# Doc\n".utf8).write(to: url)
        weak var released: MarkdownDocument?
        weak var window: DocumentWindowController?
        try await {
            let (doc, controller) = try open(url, mode: .source)
            controller.window?.orderFrontRegardless()
            (released, window) = (doc, controller)
            let ready = try await TestSupport.poll(controller.editorView, "window.inlayEditor ? 'ready' : ''", timeout: 20)
            XCTAssertEqual(ready, "ready")
            doc.close()
        }()
        let gone = try await waitUntil { released == nil }
        XCTAssertTrue(gone, "the document's text and bytes are freed after it closes")
        let windowGone = try await waitUntil { window == nil }
        XCTAssertTrue(windowGone, "and so is its window controller")
    }

    @MainActor func testTheBridgeKeepsABoundedRecordOfMethods() throws {
        let doc = MarkdownDocument()
        defer { doc.close() }
        let bridge = EditorBridge(delegate: doc)
        for _ in 0..<1000 { _ = try bridge.handle(["method": "getSettings", "args": []]) }
        _ = try bridge.handle(["method": "openDocument", "args": []])
        XCTAssertLessThanOrEqual(bridge.receivedMethods.count, 100)
        XCTAssertEqual(bridge.receivedMethods.last, "openDocument", "the latest are kept")
    }

    // MARK: C7

    @MainActor func testAHungEditorDoesNotBlockAModeSwitch() async throws {
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# Doc\n".utf8).write(to: url)
        let (doc, controller) = try open(url, mode: .source)
        defer { doc.close() }
        let ready = try await TestSupport.poll(controller.editorView, "window.inlayEditor ? 'ready' : ''", timeout: 20)
        XCTAssertEqual(ready, "ready")
        // The page stops answering for eight seconds (bounded, so the web process does not outlive the test).
        controller.editorView.evaluateJavaScript("(() => { const end = Date.now() + 8000; while (Date.now() < end); })()") { _, _ in }
        controller.setMode(.read)
        let switched = try await waitUntil(timeout: 4) { controller.mode == .read }
        XCTAssertTrue(switched, "Read shows although the editor does not answer")
    }

    /// The mode changes only after the wait; a request made meanwhile must be compared with what was
    /// asked for, not with what still shows.
    @MainActor func testTheLastModeAskedForDuringTheWaitWins() async throws {
        XCTExpectFailure("a request for the mode that still shows is ignored during the wait (fixed in the next commit)")
        let url = try temporaryFolder().appendingPathComponent("doc.md")
        try Data("# Doc\n".utf8).write(to: url)
        let (doc, controller) = try open(url, mode: .source)
        defer { doc.close() }
        let ready = try await TestSupport.poll(controller.editorView, "window.inlayEditor ? 'ready' : ''", timeout: 20)
        XCTAssertEqual(ready, "ready")
        controller.setMode(.read)
        controller.setMode(.source)
        try await Task.sleep(for: .milliseconds(1500))
        XCTAssertEqual(controller.mode, .source, "Read, then Source at once: Source was asked for last")
        controller.setMode(.read)
        controller.setMode(.split)
        let split = try await waitUntil { controller.mode == .split }
        XCTAssertTrue(split)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(controller.mode, .split)
        XCTAssertEqual(UserDefaults.standard.string(forKey: ViewMode.defaultsKey), "split")
    }

    @MainActor func testATimeoutCancelsTheWorkItGaveUpOn() async throws {
        let cancelled = expectation(description: "the abandoned work was cancelled")
        do {
            try await MarkdownDocument.withTimeout(.milliseconds(50)) {
                do { try await Task.sleep(for: .seconds(30)) } catch { cancelled.fulfill(); throw error }
            }
            XCTFail("the timeout did not fire")
        } catch is MarkdownDocument.TimeoutError {}
        await fulfillment(of: [cancelled], timeout: 1)
    }

    // MARK: C8

    @MainActor func testTheEditorCanReadAFileWithAPercentSignInItsName() throws {
        let folder = try temporaryFolder()
        let url = folder.appendingPathComponent("doc.md")
        try Data("# Doc\n".utf8).write(to: url)
        try Data("literal".utf8).write(to: folder.appendingPathComponent("a%20b.txt"))
        try Data("spaced".utf8).write(to: folder.appendingPathComponent("a b.txt"))
        try Data("done".utf8).write(to: folder.appendingPathComponent("100% done.txt"))
        let doc = MarkdownDocument()
        try doc.read(from: url, ofType: MarkdownDocument.markdownType)
        doc.fileURL = url
        defer { doc.close() }
        XCTAssertEqual(try? doc.editorReadFile("a%20b.txt"), Data("literal".utf8), "the file that was named, not its decoded neighbour")
        XCTAssertEqual(try? doc.editorReadFile("a b.txt"), Data("spaced".utf8))
        XCTAssertEqual(try? doc.editorReadFile("100% done.txt"), Data("done".utf8))
        XCTAssertNil(try? doc.editorReadFile("../doc.md"), "still confined to the folder")
        // The scheme handler gets encoded URLs and decodes them once.
        let asset = MDViewSchemeHandler().respond(to: URLRequest(url: URL(string: "mdview://\(doc.docId)/a%2520b.txt")!))
        XCTAssertEqual(asset.body, Data("literal".utf8))
    }

    @MainActor func testALinkToAMarkdownFileWithAPercentSignOpensIt() async throws {
        let folder = try temporaryFolder()
        let url = folder.appendingPathComponent("doc.md")
        try Data("[done](100%25%20done.md)\n".utf8).write(to: url)
        try Data("# Done\n".utf8).write(to: folder.appendingPathComponent("100% done.md"))
        let (doc, controller) = try open(url, mode: .read)
        defer { doc.close() }
        var opened: [String] = []
        controller.readView.markdownOpener = { opened.append($0.lastPathComponent) }
        let link = try await TestSupport.poll(controller.readView, "window.inlayReadView && document.querySelector('#inlay-root a') ? 'yes' : ''", timeout: 20)
        XCTAssertEqual(link, "yes")
        _ = try await controller.readView.evaluateJavaScript("document.querySelector('#inlay-root a').click(); true")
        let followed = try await waitUntil { !opened.isEmpty }
        XCTAssertTrue(followed, "the link was followed")
        XCTAssertEqual(opened, ["100% done.md"])
    }
}
