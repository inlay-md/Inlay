// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import InlayCore
import WebKit
import XCTest

/// Files beside a document: ordinary ones only, up to a size.
final class FilesBesideTests: XCTestCase {
    /// Lets go whoever waits for the pipe at `url`, from 3 s on, so that a red test comes to an end.
    private final class Rescuer: @unchecked Sendable {
        private let lock = NSLock()
        private var isStopped = false, hasRescued = false

        init(_ url: URL) {
            Thread.detachNewThread { [self] in
                Thread.sleep(forTimeInterval: 3)
                while lock.withLock({ !isStopped }) {
                    // Fails when nobody has the pipe open for reading.
                    let descriptor = Darwin.open(url.path, O_WRONLY | O_NONBLOCK)
                    if descriptor >= 0 {
                        lock.withLock { hasRescued = true }
                        Darwin.close(descriptor)
                    }
                    Thread.sleep(forTimeInterval: 0.05)
                }
            }
        }

        var wasNeeded: Bool { lock.withLock { hasRescued } }
        func stop() { lock.withLock { isStopped = true } }
    }

    /// A folder with `doc.md`, a pipe named `name` and an ordinary `real.txt`.
    private func folder(pipe name: String, text: String) throws -> (URL, Rescuer) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-beside-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try Data(text.utf8).write(to: dir.appendingPathComponent("doc.md"))
        try Data("real".utf8).write(to: dir.appendingPathComponent("real.txt"))
        let pipe = dir.appendingPathComponent(name)
        XCTAssertEqual(mkfifo(pipe.path, 0o600), 0)
        let rescuer = Rescuer(pipe)
        addTeardownBlock {
            rescuer.stop()
            try? FileManager.default.removeItem(at: dir)
        }
        return (dir, rescuer)
    }

    @MainActor private func open(_ dir: URL) throws -> MarkdownDocument {
        let doc = try MarkdownDocument(contentsOf: dir.appendingPathComponent("doc.md"), ofType: MarkdownDocument.markdownType)
        addTeardownBlock { @MainActor in doc.close() }
        doc.registerContext()
        return doc
    }

    @MainActor func testAFileOverTheLimitIsRefused() throws {
        let (dir, _) = try folder(pipe: "special", text: "# T\n")
        let doc = try open(dir), large = dir.appendingPathComponent("large.png"), limit = OrdinaryFile.sizeLimit
        XCTAssertTrue(FileManager.default.createFile(atPath: large.path, contents: nil))
        XCTAssertEqual(truncate(large.path, off_t(limit) + 1), 0) // takes no room on the disk
        for role in [MDViewSchemeHandler.Role.read, .editor] {
            let answer = MDViewSchemeHandler(docId: doc.docId, role: role).respond(to: URLRequest(url: URL(string: "mdview://\(doc.docId)/large.png")!))
            XCTAssertEqual(answer.status, 404)
        }
        XCTAssertThrowsError(try doc.editorReadFile("large.png"))
    }

    /// The text of the notice as the user has it: found in the window. Nil when it does not show.
    @MainActor private func notice(_ controller: DocumentWindowController) -> String? {
        func find(_ view: NSView) -> NSView? {
            view.accessibilityIdentifier() == "inlay-left-out-banner" ? view : view.subviews.lazy.compactMap(find).first
        }
        func text(_ view: NSView) -> String? { (view as? NSTextField)?.stringValue ?? view.subviews.lazy.compactMap(text).first }
        return controller.window?.contentView.flatMap(find).flatMap { $0.isHiddenOrHasHiddenAncestor ? nil : text($0) }
    }

    @MainActor private func dismissNotice(_ controller: DocumentWindowController) {
        func button(_ view: NSView) -> NSButton? { (view as? NSButton).flatMap { $0.accessibilityIdentifier() == "inlay-left-out-dismiss" ? $0 : nil } ?? view.subviews.lazy.compactMap(button).first }
        controller.window?.contentView.flatMap(button)?.performClick(nil)
    }

    private func makeLarge(_ url: URL) {
        XCTAssertTrue(FileManager.default.createFile(atPath: url.path, contents: nil))
        XCTAssertEqual(truncate(url.path, off_t(OrdinaryFile.sizeLimit) + 1), 0) // takes no room on the disk
    }

    /// The page asks for its pictures; the window says which are too large, once for all of them.
    @MainActor func testTheWindowNamesWhatWasLeftOutForItsSize() async throws {
        TestSupport.openWindows(in: .read, for: self)
        let (dir, _) = try folder(pipe: "pipe.png", text: "# T\n\n![one](media/large%20clip.png)\n\n![two](missing.png)\n\n![three](pipe.png)\n")
        let media = dir.appendingPathComponent("media"), clip = media.appendingPathComponent("large clip.png")
        try FileManager.default.createDirectory(at: media, withIntermediateDirectories: false)
        makeLarge(clip)
        for name in ["b.mov", "c.mov", "d.mov"] { makeLarge(dir.appendingPathComponent(name)) }
        let doc = try open(dir)
        doc.makeWindowControllers()
        let controller = try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController)
        controller.window?.orderFrontRegardless()
        func ask(_ path: String, _ role: MDViewSchemeHandler.Role = .read) -> Int {
            MDViewSchemeHandler(docId: doc.docId, role: role).respond(to: URLRequest(url: URL(string: "mdview://\(doc.docId)/\(path)")!)).status
        }

        let one = "Inlay left out “large clip.png” because it is larger than 256 MB. To include it, use a smaller version."
        for _ in 0..<300 where notice(controller) == nil { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertEqual(notice(controller), one)
        let failed = try await TestSupport.poll(controller.readView, "document.images.length === 3 && [...document.images].every((i) => i.complete && i.naturalWidth === 0) ? 'yes' : ''", timeout: 15)
        XCTAssertEqual(failed, "yes")
        XCTAssertEqual(notice(controller), one, "nothing about a missing file or a pipe")
        let inPage = try await controller.readView.evaluateJavaScript("document.documentElement.outerHTML.includes('left out')") as? Bool
        XCTAssertEqual(inPage, false)

        XCTAssertEqual(ask("media/large%20clip.png", .editor), 404)
        XCTAssertEqual(ask("media/../media/large%20clip.png"), 404)
        XCTAssertEqual(notice(controller), one, "one file")
        XCTAssertEqual(ask("b.mov"), 404)
        XCTAssertEqual(notice(controller), "Inlay left out “large clip.png” and 1 more file because they are larger than 256 MB. To include them, use smaller versions.")
        XCTAssertEqual(ask("c.mov"), 404)
        XCTAssertEqual(notice(controller), "Inlay left out “large clip.png” and 2 more files because they are larger than 256 MB. To include them, use smaller versions.")

        dismissNotice(controller)
        XCTAssertNil(notice(controller))
        XCTAssertEqual(ask("b.mov"), 404)
        XCTAssertNil(notice(controller), "the user has seen this one")
        XCTAssertEqual(ask("d.mov"), 404)
        XCTAssertEqual(notice(controller), "Inlay left out “d.mov” because it is larger than 256 MB. To include it, use a smaller version.")
        XCTAssertEqual(truncate(dir.appendingPathComponent("d.mov").path, 4), 0)
        XCTAssertEqual(ask("d.mov"), 200)
        XCTAssertNil(notice(controller), "it is not left out any more")
    }

    /// The name comes from the document, the sentence from Inlay.
    @MainActor func testANameCannotPassForInlaysOwnWords() throws {
        TestSupport.openWindows(in: .read, for: self)
        let (dir, _) = try folder(pipe: "special", text: "# T\n")
        let doc = try open(dir)
        doc.makeWindowControllers()
        let controller = try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController)
        controller.window?.orderFrontRegardless()
        let names = [
            ("a\u{202E}b\n\u{2028}c” is fine “.png", "abc\" is fine \".png"),
            (String(repeating: "x", count: 100) + ".png", String(repeating: "x", count: 40) + "…" + String(repeating: "x", count: 15) + ".png"),
        ]
        for (name, shown) in names {
            makeLarge(dir.appendingPathComponent(name))
            let path = try XCTUnwrap(name.addingPercentEncoding(withAllowedCharacters: .alphanumerics))
            let answer = MDViewSchemeHandler(docId: doc.docId, role: .read).respond(to: URLRequest(url: try XCTUnwrap(URL(string: "mdview://\(doc.docId)/\(path)"))))
            XCTAssertEqual(answer.status, 404)
            XCTAssertEqual(notice(controller), "Inlay left out “\(shown)” because it is larger than 256 MB. To include it, use a smaller version.")
            dismissNotice(controller)
        }
    }

    /// Holds what works: this macOS refuses such a file by itself, an older one may not.
    @MainActor func testNoReadWaitsForASpecialFile() throws {
        let (dir, rescuer) = try folder(pipe: "picture.png", text: "# T\n")
        let doc = try open(dir)
        for role in [MDViewSchemeHandler.Role.read, .editor] {
            let handler = MDViewSchemeHandler(docId: doc.docId, role: role)
            func status(_ name: String) -> Int { handler.respond(to: URLRequest(url: URL(string: "mdview://\(doc.docId)/\(name)")!)).status }
            XCTAssertEqual(status("picture.png"), 404)
            XCTAssertEqual(status("real.txt"), 200)
        }
        XCTAssertThrowsError(try doc.editorReadFile("picture.png"))
        XCTAssertEqual(try doc.editorReadFile("real.txt"), Data("real".utf8))
        XCTAssertFalse(rescuer.wasNeeded)
    }

    /// Holds what works, as above.
    @MainActor func testEveryModeShowsTheDocumentWithoutThePicture() async throws {
        TestSupport.openWindows(in: .read, for: self)
        let (dir, rescuer) = try folder(pipe: "picture.png", text: "# T\n\n![one](picture.png)\n\n<div><img src=\"picture.png\" alt=\"two\"></div>\n")
        let doc = try open(dir)
        doc.makeWindowControllers()
        let controller = try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController)
        controller.window?.orderFrontRegardless()
        let failed = "document.images.length === 2 && [...document.images].every((i) => i.complete && i.naturalWidth === 0) ? 'yes' : ''"
        let shown = try await TestSupport.poll(controller.readView, failed, timeout: 15)
        XCTAssertEqual(shown, "yes", "the document is there, the pictures fail to load")
        for mode in [ViewMode.wysiwyg, .source, .split, .read] {
            controller.setMode(mode)
            for _ in 0..<200 where controller.mode != mode { try await Task.sleep(for: .milliseconds(50)) }
            XCTAssertEqual(controller.mode, mode)
            let answer = try await TestSupport.poll(mode == .read ? controller.readView : controller.editorView, "document.body ? 'yes' : ''", timeout: 15)
            XCTAssertEqual(answer, "yes", "\(mode)")
            try await Task.sleep(for: .milliseconds(300)) // for the pictures the mode asks for
        }
        // What the test is about; above only the Read view's pictures are looked at.
        XCTAssertFalse(rescuer.wasNeeded)
    }

    /// AppKit reads the file of a document it opens before Inlay sees it.
    @MainActor func testALinkToASpecialFileOpensNothing() async throws {
        TestSupport.openWindows(in: .read, for: self)
        let (dir, _) = try folder(pipe: "other.md", text: "[special](other.md)\n\n[missing](missing.md)\n")
        let doc = try open(dir)
        doc.makeWindowControllers()
        let controller = try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController)
        controller.window?.orderFrontRegardless()
        var opened: [String] = []
        controller.readView.markdownOpener = { opened.append($0.lastPathComponent) }
        let ready = try await TestSupport.poll(controller.readView, "document.links.length === 2 ? 'yes' : ''", timeout: 15)
        XCTAssertEqual(ready, "yes")
        for index in 0..<2 {
            _ = try await controller.readView.evaluateJavaScript("document.links[\(index)].click(); true")
            try await Task.sleep(for: .milliseconds(300))
        }
        for _ in 0..<40 where !opened.contains("missing.md") { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertEqual(opened, ["missing.md"], "a missing file is still AppKit's to report")
    }
}
