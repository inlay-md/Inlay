// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import WebKit
import XCTest

/// The menu bar is live since the app has its delegate (MH-36, ADR-0061). Cut, Copy and Paste are left to
/// the manual pass: they would overwrite the clipboard of whoever runs the tests.
final class MenuTests: XCTestCase {
    @MainActor private func openDocument(_ content: String, mode: ViewMode) async throws -> (MarkdownDocument, DocumentWindowController) {
        TestSupport.openWindows(in: mode, for: self)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-menu-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("doc.md")
        try Data(content.utf8).write(to: url)
        let (opened, _) = try await NSDocumentController.shared.openDocument(withContentsOf: url, display: true)
        let doc = try XCTUnwrap(opened as? MarkdownDocument)
        addTeardownBlock { @MainActor in doc.close() }
        let controller = try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController)
        let probe = "window.inlayEditor && window.inlayEditor.mode === '\(mode.editorMode)' ? 'ready' : ''"
        let ready = try await TestSupport.poll(controller.editorView, probe, timeout: 20)
        XCTAssertEqual(ready, "ready")
        return (doc, controller)
    }

    @MainActor private func item(_ title: String) throws -> NSMenuItem {
        // AppKit renames these two to what would be undone ("Undo Typing").
        let renamed = ["Undo", "Redo"].contains(title) ? title + " " : nil
        func matches(_ item: NSMenuItem) -> Bool { item.title == title || renamed.map(item.title.hasPrefix) == true }
        func find(_ menu: NSMenu) -> NSMenuItem? {
            menu.items.lazy.compactMap { matches($0) && $0.action != nil ? $0 : $0.submenu.flatMap(find) }.first
        }
        return try XCTUnwrap(find(XCTUnwrap(NSApp.mainMenu)), title)
    }

    /// Who would get the menu action with this window in front: the test host need not be the active app.
    @MainActor private func target(of item: NSMenuItem, in controller: DocumentWindowController) -> NSObject? {
        let action = item.action!
        var responder = controller.window?.firstResponder
        while let current = responder {
            if current.responds(to: action) { return current }
            responder = current.nextResponder
        }
        let rest: [NSObject?] = [controller, controller.document as? NSObject, NSApp, NSApp.delegate as? NSObject, NSDocumentController.shared]
        return rest.compactMap { $0 }.first { $0.responds(to: action) }
    }

    @MainActor private func isEnabled(_ item: NSMenuItem, for target: NSObject) -> Bool {
        if let target = target as? NSMenuItemValidation { return target.validateMenuItem(item) }
        if let target = target as? NSUserInterfaceValidations { return target.validateUserInterfaceItem(item) }
        return true
    }

    /// Chooses the item as the menu would: nothing happens when it is disabled.
    @MainActor private func choose(_ title: String, in controller: DocumentWindowController) throws {
        let item = try item(title)
        guard let target = target(of: item, in: controller), isEnabled(item, for: target) else { return }
        _ = target.perform(item.action!, with: item)
    }

    /// Real text input, as the keyboard delivers it: WebKit records it in the window's undo history.
    @MainActor private func type(_ text: String, into controller: DocumentWindowController) async throws {
        controller.editorView.focusEditor()
        try await Task.sleep(for: .milliseconds(200))
        let client = try XCTUnwrap(controller.editorView as? NSTextInputClient)
        client.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
    }

    @MainActor private func content(_ controller: DocumentWindowController, becomes expected: String) async throws -> Bool {
        try await TestSupport.poll(controller.editorView, "window.inlayEditor.getContent() === \(EditorWebView.jsString(expected)) ? 'yes' : ''", timeout: 4) == "yes"
    }

    @MainActor func testUndoAndRedoFromTheMenuWorkInBothEditors() async throws {
        for mode in [ViewMode.source, .wysiwyg] {
            let (_, controller) = try await openDocument("one\n", mode: mode)
            try await type("Y", into: controller)
            let typed = try await content(controller, becomes: "Yone\n")
            XCTAssertTrue(typed, "\(mode): typed")
            try choose("Undo", in: controller)
            let undone = try await content(controller, becomes: "one\n")
            XCTAssertTrue(undone, "\(mode): undone")
            try choose("Redo", in: controller)
            let redone = try await content(controller, becomes: "Yone\n")
            XCTAssertTrue(redone, "\(mode): redone")
        }
    }

    /// What nobody sees must not change: the edit would be autosaved.
    @MainActor func testUndoInReadLeavesTheHiddenEditorAlone() async throws {
        XCTExpectFailure("undo: reaches the window's history, which holds the editor's typing (fixed in the next commit)")
        for mode in [ViewMode.source, .wysiwyg] {
            let (_, controller) = try await openDocument("one\n", mode: mode)
            try await type("Y", into: controller)
            let typed = try await content(controller, becomes: "Yone\n")
            XCTAssertTrue(typed)
            try choose("Read", in: controller)
            let deadline = Date().addingTimeInterval(5)
            while controller.mode != .read, Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
            XCTAssertEqual(controller.mode, .read, "the menu's Read works")
            try await Task.sleep(for: .milliseconds(200))
            try choose("Undo", in: controller)
            try await Task.sleep(for: .milliseconds(500))
            let kept = try await content(controller, becomes: "Yone\n")
            XCTAssertTrue(kept, "\(mode): the text typed before is still there")
        }
    }

    /// Source is left to the manual pass: CodeMirror ignores the page's selection while the window is not
    /// the key window, and the tests must not take the keyboard from whoever runs them.
    @MainActor func testSelectAllReachesWysiwyg() async throws {
        let (_, controller) = try await openDocument("one two\n", mode: .wysiwyg)
        controller.editorView.focusEditor()
        try await Task.sleep(for: .milliseconds(200))
        try choose("Select All", in: controller)
        try await Task.sleep(for: .milliseconds(200))
        // What is typed now replaces everything.
        let client = try XCTUnwrap(controller.editorView as? NSTextInputClient)
        client.insertText("Z", replacementRange: NSRange(location: NSNotFound, length: 0))
        let replaced = try await TestSupport.poll(controller.editorView, "window.inlayEditor.getContent().trim() === 'Z' ? 'yes' : ''", timeout: 4)
        XCTAssertEqual(replaced, "yes")
    }

    @MainActor func testEveryMenuActionHasATargetAndPrintingIsOff() async throws {
        XCTExpectFailure("Print is offered although nothing prints (fixed in the next commit)")
        let (doc, controller) = try await openDocument("one\n", mode: .source)
        controller.editorView.focusEditor()
        for title in ["Save", "Duplicate", "Save As…", "Last Saved", "Close", "Cut", "Copy", "Paste", "Select All", "Undo", "Redo", "WYSIWYG", "Source", "Split", "Read", "New", "Open…", "Quit Inlay", "Acknowledgements…", "Inlay Website"] {
            XCTAssertNotNil(target(of: try item(title), in: controller), title)
        }
        for title in ["Page Setup…", "Print…"] {
            XCTAssertFalse(doc.validateUserInterfaceItem(try item(title)), "\(title): there is no print operation yet")
        }
        try choose("Acknowledgements…", in: controller)
        let window = NSApp.windows.first { $0.isVisible && $0.title.contains("Acknowledgements") }
        XCTAssertNotNil(window)
        window?.close()
    }
}
