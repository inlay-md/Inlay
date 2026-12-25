// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import WebKit
import XCTest

/// A save whose text WYSIWYG could not confirm goes through; then the window shows that text in Source
/// and says why (MH-32). A block above front matter is such a case: front matter is only front matter on
/// the first line.
final class UnconfirmedSaveTests: XCTestCase {
    @MainActor private func openInWysiwyg() async throws -> (MarkdownDocument, DocumentWindowController, URL) {
        TestSupport.openWindows(in: .wysiwyg, for: self)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-unconfirmed-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("doc.md")
        try FileManager.default.copyItem(at: TestSupport.fixturesDir.appendingPathComponent("front-matter.md"), to: url)
        let (opened, _) = try await NSDocumentController.shared.openDocument(withContentsOf: url, display: true)
        let doc = try XCTUnwrap(opened as? MarkdownDocument)
        addTeardownBlock { @MainActor in doc.close() }
        let controller = try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController)
        let ready = try await TestSupport.poll(controller.editorView, "window.inlayEditor && window.inlayEditor.mode === 'wysiwyg' && window.inlayEditor.stats.wysiwyg && window.inlayEditor.stats.wysiwyg.pending === 0 ? 'ready' : ''", timeout: 20)
        XCTAssertEqual(ready, "ready")
        return (doc, controller, url)
    }

    @MainActor private func typeAbove(_ controller: DocumentWindowController) async throws {
        _ = try await controller.editorView.evaluateJavaScript("(() => { const v = window.inlayEditor.wysiwygView; const s = v.state.schema; v.dispatch(v.state.tr.insert(0, s.nodes.paragraph.create(null, s.text('Typed above')))); return 1 })()")
    }

    @MainActor private func waitUntil(timeout: TimeInterval = 8, _ condition: () -> Bool) async throws -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition(), Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        return condition()
    }

    /// The notice as the user has it: found in the window, not through the controller.
    @MainActor private func notice(_ controller: DocumentWindowController) -> NSView? {
        func find(_ view: NSView) -> NSView? {
            view.accessibilityIdentifier() == "inlay-unconfirmed-banner" ? view : view.subviews.lazy.compactMap(find).first
        }
        return controller.window?.contentView.flatMap(find).flatMap { $0.isHiddenOrHasHiddenAncestor ? nil : $0 }
    }

    @MainActor private func onDisk(_ url: URL) -> String { (try? String(contentsOf: url, encoding: .utf8)) ?? "" }

    @MainActor private func shownText(_ controller: DocumentWindowController) async throws -> String? {
        try await controller.editorView.evaluateJavaScript("window.inlayEditor.getContent()") as? String
    }

    @MainActor private func pageMode(_ controller: DocumentWindowController, is mode: String) async throws -> Bool {
        try await TestSupport.poll(controller.editorView, "window.inlayEditor.mode === '\(mode)' ? 'yes' : ''", timeout: 8) == "yes"
    }

    @MainActor func testASaveGoesThroughAndTheWindowShowsTheTextInSource() async throws {
        let (doc, controller, url) = try await openInWysiwyg()
        try await typeAbove(controller)
        doc.save(nil)
        let saved = try await waitUntil { self.onDisk(url).hasPrefix("Typed above") }
        XCTAssertTrue(saved, "the save is not refused")
        let switched = try await waitUntil { controller.mode == .source && self.notice(controller) != nil }
        XCTAssertTrue(switched, "mode \(controller.mode), notice \(notice(controller) != nil)")
        let source = try await pageMode(controller, is: "source")
        XCTAssertTrue(source)
        let text = try await shownText(controller)
        XCTAssertEqual(text, onDisk(url), "exactly what is on disk")
        XCTAssertFalse(doc.isDocumentEdited)
        XCTAssertEqual(UserDefaults.standard.string(forKey: ViewMode.defaultsKey), "wysiwyg", "not the user's choice for the next document")

        // Back at any time: the editor shows what the file says, and the notice has done its work.
        controller.setMode(.wysiwyg)
        let back = try await pageMode(controller, is: "wysiwyg")
        XCTAssertTrue(back)
        let gone = try await waitUntil { self.notice(controller) == nil }
        XCTAssertTrue(gone)
        let check = try await controller.editorView.evaluateJavaScript("window.inlayEditor.stats.wysiwyg.splice.check") as? String
        XCTAssertEqual(check, "clean", "loaded from the text")
        doc.save(nil)
        try await Task.sleep(for: .milliseconds(1500)) // longer than a mode switch may wait
        XCTAssertEqual(controller.mode, .wysiwyg, "the same text is no new occurrence")
        XCTAssertNil(notice(controller))
    }

    @MainActor func testAnAutosaveDoesTheSameOnce() async throws {
        let (doc, controller, url) = try await openInWysiwyg()
        func autosave() async {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                doc.autosave(withImplicitCancellability: false) { _ in continuation.resume() }
            }
        }
        try await typeAbove(controller)
        let heard = try await waitUntil { doc.isDocumentEdited && doc.text.hasPrefix("Typed above") }
        XCTAssertTrue(heard)
        await autosave()
        let switched = try await waitUntil { controller.mode == .source && self.notice(controller) != nil }
        XCTAssertTrue(switched)
        // Dismissed, it stays away while the user goes on typing in Source.
        func button(_ view: NSView) -> NSButton? { (view as? NSButton).flatMap { $0.accessibilityIdentifier() == "inlay-unconfirmed-dismiss" ? $0 : nil } ?? view.subviews.lazy.compactMap(button).first }
        notice(controller).flatMap(button)?.performClick(nil)
        XCTAssertNil(notice(controller))
        for round in 1...2 {
            _ = try await controller.editorView.evaluateJavaScript("window.inlayEditor.view.dispatch({ changes: { from: 0, insert: 'more\(round) ' } }); 1")
            let next = try await waitUntil { doc.isDocumentEdited && doc.text.hasPrefix("more\(round) ") }
            XCTAssertTrue(next)
            await autosave()
            XCTAssertTrue(onDisk(url).hasPrefix("more\(round) "))
        }
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertNil(notice(controller))
        XCTAssertEqual(controller.mode, .source)
    }

    /// Split shows the text already: a user who has just asked for it gets it, and the notice beside it.
    @MainActor func testTheNoticeDoesNotTakeSplitAway() async throws {
        XCTExpectFailure("the switch to Source replaces the mode the user asked for (fixed in the next commit)")
        let (doc, controller, _) = try await openInWysiwyg()
        controller.setMode(.split)
        doc.editorSavedUnconfirmed() // lands while the switch waits for the position
        try await Task.sleep(for: .milliseconds(1500))
        XCTAssertEqual(controller.mode, .split)
        XCTAssertNotNil(notice(controller))
        doc.editorSavedUnconfirmed()
        try await Task.sleep(for: .milliseconds(1500))
        XCTAssertEqual(controller.mode, .split)
    }

    /// Read already shows what the file says; the reader is told and stays there.
    @MainActor func testInReadTheReaderIsToldAndStays() async throws {
        let (doc, controller, url) = try await openInWysiwyg()
        try await typeAbove(controller)
        controller.setMode(.read)
        let read = try await waitUntil { controller.mode == .read }
        XCTAssertTrue(read)
        doc.save(nil)
        let told = try await waitUntil { self.onDisk(url).hasPrefix("Typed above") && self.notice(controller) != nil }
        XCTAssertTrue(told)
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(controller.mode, .read)
        controller.setMode(.wysiwyg)
        let back = try await pageMode(controller, is: "wysiwyg")
        XCTAssertTrue(back)
        let check = try await controller.editorView.evaluateJavaScript("window.inlayEditor.stats.wysiwyg.splice.check") as? String
        XCTAssertEqual(check, "clean", "Edit starts from the text, not from what was not confirmed")
    }
}
