// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import WebKit
import XCTest

/// The menu bar is live since the app has its delegate (MH-36, ADR-0063). Cut, Copy and Paste are left to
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

    /// Items are found by action, never by title: AppKit renames them to fit the front document and the last
    /// edit ("Save…" for an untitled one, "Undo Typing"), and which window is in front differs by machine.
    @MainActor private func item(_ action: Selector) throws -> NSMenuItem {
        func find(_ menu: NSMenu) -> NSMenuItem? {
            menu.items.lazy.compactMap { $0.action == action ? $0 : $0.submenu.flatMap(find) }.first
        }
        return try XCTUnwrap(find(XCTUnwrap(NSApp.mainMenu)), "\(action)")
    }

    private static let undo = Selector(("undo:")), redo = Selector(("redo:"))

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
    @MainActor private func choose(_ action: Selector, in controller: DocumentWindowController) throws {
        let item = try item(action)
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
            try choose(Self.undo, in: controller)
            let undone = try await content(controller, becomes: "one\n")
            XCTAssertTrue(undone, "\(mode): undone")
            try choose(Self.redo, in: controller)
            let redone = try await content(controller, becomes: "Yone\n")
            XCTAssertTrue(redone, "\(mode): redone")
        }
    }

    /// What nobody sees must not change: the edit would be autosaved.
    @MainActor func testUndoInReadLeavesTheHiddenEditorAlone() async throws {
        for mode in [ViewMode.source, .wysiwyg] {
            let (_, controller) = try await openDocument("one\n", mode: mode)
            try await type("Y", into: controller)
            let typed = try await content(controller, becomes: "Yone\n")
            XCTAssertTrue(typed)
            try choose(#selector(DocumentWindowController.showReadMode(_:)), in: controller)
            let deadline = Date().addingTimeInterval(5)
            while controller.mode != .read, Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
            XCTAssertEqual(controller.mode, .read, "the menu's Read works")
            try await Task.sleep(for: .milliseconds(200))
            try choose(Self.undo, in: controller)
            try await Task.sleep(for: .milliseconds(500))
            let kept = try await content(controller, becomes: "Yone\n")
            XCTAssertTrue(kept, "\(mode): the text typed before is still there")
        }
    }

    /// Source is left to the manual pass: CodeMirror ignores the page's selection while the window is not
    /// the key window, and the tests must not take the keyboard from whoever runs them.
    /// The window itself can have the focus, and it answers Undo from the history WebKit keeps for both
    /// editors. In Read nothing may be undone; with an editor showing, Undo is that editor's.
    @MainActor func testUndoWithTheWindowItselfFocused() async throws {
        for mode in [ViewMode.source, .wysiwyg] {
            let (_, controller) = try await openDocument("one\n", mode: mode)
            try await type("Y", into: controller)
            let typed = try await content(controller, becomes: "Yone\n")
            XCTAssertTrue(typed)
            try choose(#selector(DocumentWindowController.showReadMode(_:)), in: controller)
            let deadline = Date().addingTimeInterval(5)
            while controller.mode != .read, Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
            try await Task.sleep(for: .milliseconds(200))
            let window = try XCTUnwrap(controller.window)
            window.makeFirstResponder(nil)
            XCTAssertTrue(window.firstResponder === window)
            for action in [Self.redo, Self.undo] { // Undo last, or Redo would hide what it did
                let item = try item(action)
                let target = try XCTUnwrap(target(of: item, in: controller))
                XCTAssertFalse(isEnabled(item, for: target), "\(action) is offered in Read")
                _ = target.perform(action, with: item) // sent all the same, as a script or a service could
            }
            try await Task.sleep(for: .milliseconds(500))
            let kept = try await content(controller, becomes: "Yone\n")
            XCTAssertTrue(kept, "\(mode)")
        }
        let (_, controller) = try await openDocument("one\n", mode: .wysiwyg)
        try await type("Y", into: controller)
        let typed = try await content(controller, becomes: "Yone\n")
        XCTAssertTrue(typed)
        controller.window?.makeFirstResponder(nil)
        try choose(Self.undo, in: controller)
        let undone = try await content(controller, becomes: "one\n")
        XCTAssertTrue(undone, "with an editor showing it still works")
    }

    /// AppKit adds its own Open Recent next to Open…, and only that one is ever filled.
    @MainActor func testThereIsOneOpenRecent() throws {
        let clear = #selector(NSDocumentController.clearRecentDocuments(_:))
        let file = try XCTUnwrap(NSApp.mainMenu?.items.compactMap(\.submenu).first { menu in menu.items.contains { $0.action == #selector(NSDocumentController.openDocument(_:)) } })
        let recent = file.items.filter { $0.submenu?.items.contains { $0.action == clear } == true }
        XCTAssertEqual(recent.count, 1, "\(file.items.map(\.title))")
    }

    @MainActor func testSelectAllReachesWysiwyg() async throws {
        let (_, controller) = try await openDocument("one two\n", mode: .wysiwyg)
        controller.editorView.focusEditor()
        try await Task.sleep(for: .milliseconds(200))
        try choose(#selector(NSText.selectAll(_:)), in: controller)
        try await Task.sleep(for: .milliseconds(200))
        // What is typed now replaces everything.
        let client = try XCTUnwrap(controller.editorView as? NSTextInputClient)
        client.insertText("Z", replacementRange: NSRange(location: NSNotFound, length: 0))
        let replaced = try await TestSupport.poll(controller.editorView, "window.inlayEditor.getContent().trim() === 'Z' ? 'yes' : ''", timeout: 4)
        XCTAssertEqual(replaced, "yes")
    }

    @MainActor func testEveryMenuActionHasATargetAndPrintingIsOff() async throws {
        let (doc, controller) = try await openDocument("one\n", mode: .source)
        controller.editorView.focusEditor()
        let actions: [Selector] = [
            #selector(NSDocument.save(_:)), #selector(NSDocument.duplicate(_:)), #selector(NSDocument.saveAs(_:)),
            #selector(NSDocument.revertToSaved(_:)), #selector(NSWindow.performClose(_:)),
            #selector(NSText.cut(_:)), #selector(NSText.copy(_:)), #selector(NSText.paste(_:)), #selector(NSText.selectAll(_:)),
            Self.undo, Self.redo,
            #selector(DocumentWindowController.showWysiwygMode(_:)), #selector(DocumentWindowController.showSourceMode(_:)),
            #selector(DocumentWindowController.showSplitMode(_:)), #selector(DocumentWindowController.showReadMode(_:)),
            #selector(NSDocumentController.newDocument(_:)), #selector(NSDocumentController.openDocument(_:)),
            #selector(NSApplication.terminate(_:)), #selector(AppDelegate.showAcknowledgements(_:)), #selector(AppDelegate.openWebsite(_:)),
        ]
        for action in actions { XCTAssertNotNil(target(of: try item(action), in: controller), "\(action)") }
        for action in [#selector(NSDocument.runPageLayout(_:)), #selector(NSDocument.printDocument(_:))] {
            XCTAssertFalse(doc.validateUserInterfaceItem(try item(action)), "\(action): there is no print operation yet")
        }
        try choose(#selector(AppDelegate.showAcknowledgements(_:)), in: controller)
        let window = NSApp.windows.first { $0.isVisible && $0.title.contains("Acknowledgements") }
        XCTAssertNotNil(window)
        window?.close()
    }

    // MARK: What the menu may hand to a document's script

    /// Every way text could be pasted: the menu's Paste and Cut, and the variants other apps' menus have.
    private static let pasteActions = [#selector(NSText.paste(_:)), #selector(NSText.cut(_:)), #selector(NSTextView.pasteAsPlainText(_:)), Selector(("pasteAndMatchStyle:")), #selector(NSTextView.pasteAsRichText(_:))]

    /// A document that was never quarantined runs its scripts, and one that listens for `paste` would get
    /// the whole clipboard. The test counts events only: it neither reads nor changes the clipboard.
    @MainActor func testADocumentScriptInReadNeverSeesAPaste() async throws {
        let script = """
        <input id="field">
        <script>window.seen = 0; for (const t of ['paste', 'cut', 'beforepaste']) document.addEventListener(t, () => { window.seen += 1 }, true);</script>

        """
        let (_, controller) = try await openDocument(script, mode: .read)
        let read = controller.readView
        let ready = try await TestSupport.poll(read, "window.seen === 0 && document.getElementById('field') ? 'yes' : ''", timeout: 20)
        XCTAssertEqual(ready, "yes")
        for focus in ["document.body.focus()", "document.getElementById('field').focus()"] {
            _ = try await read.evaluateJavaScript("\(focus); true")
            for action in Self.pasteActions {
                let item = NSMenuItem(title: "", action: action, keyEquivalent: "")
                XCTAssertFalse(read.responds(to: action) && read.validateUserInterfaceItem(item), "\(action) is offered")
                if read.responds(to: action) { _ = read.perform(action, with: nil) }
            }
        }
        try await Task.sleep(for: .milliseconds(500))
        let seen = try await read.evaluateJavaScript("window.seen") as? Int
        XCTAssertEqual(seen, 0)
        XCTAssertTrue(read.responds(to: #selector(NSText.copy(_:))), "copying the own selection stays")
        XCTAssertTrue(read.validateUserInterfaceItem(NSMenuItem(title: "", action: #selector(NSText.selectAll(_:)), keyEquivalent: "")))
    }

    /// Notes what the first menu to open holds, submenus included, and closes it.
    @MainActor private final class MenuReader: NSObject {
        var offered: [NSMenuItem]?
        var isClosed = false

        @objc func opened(_ note: Notification) {
            guard offered == nil, let menu = note.object as? NSMenu else { return }
            // Not now: AppKit asks the view (`willOpenMenu`) after this, and a menu that is only just opening
            // would stay open.
            perform(#selector(close(_:)), with: menu, afterDelay: 0.1, inModes: [.eventTracking, .common])
        }

        @objc private func close(_ menu: NSMenu) {
            func all(_ menu: NSMenu) -> [NSMenuItem] { menu.items.flatMap { [$0] + ($0.submenu.map(all) ?? []) } }
            offered = all(menu)
            menu.cancelTrackingWithoutAnimation()
        }

        @objc func closed(_ note: Notification) { isClosed = true }
    }

    /// WebKit builds its context menu itself and its Paste does not go through `paste(_:)`. A script can make
    /// the whole page a field, so it would be offered anywhere. The test opens the menu with a real right
    /// click, reads it and closes it; nothing is chosen, so the clipboard is neither read nor changed.
    @MainActor func testTheContextMenuInReadOffersNoPaste() async throws {
        XCTExpectFailure("WebKit's Paste and Cut are offered (fixed in the next commit)")
        let (_, controller) = try await openDocument("""
        <div id="field" contenteditable style="font-size: 60px">Wordwordword</div>
        <script>document.body.contentEditable = 'true'; window.ready = true;</script>

        """, mode: .read)
        let read = controller.readView
        let ready = try await TestSupport.poll(read, "window.ready && document.getElementById('field') ? 'yes' : ''", timeout: 10)
        XCTAssertEqual(ready, "yes")
        let point = try await TestSupport.poll(read, "(() => { const r = document.getElementById('field').getBoundingClientRect(); return r.height ? `${r.left + 60} ${r.top + r.height / 2}` : '' })()", timeout: 5)
        let xy = point.split(separator: " ").compactMap { Double($0) }
        let inView = NSPoint(x: xy[0], y: read.isFlipped ? xy[1] : read.bounds.height - xy[1])

        let reader = MenuReader()
        NotificationCenter.default.addObserver(reader, selector: #selector(MenuReader.opened(_:)), name: NSMenu.didBeginTrackingNotification, object: nil)
        NotificationCenter.default.addObserver(reader, selector: #selector(MenuReader.closed(_:)), name: NSMenu.didEndTrackingNotification, object: nil)
        defer { NotificationCenter.default.removeObserver(reader) }
        let window = try XCTUnwrap(controller.window)
        for type in [NSEvent.EventType.rightMouseDown, .rightMouseUp] {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: read.convert(inView, to: nil), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            window.sendEvent(event)
        }
        let deadline = Date().addingTimeInterval(5)
        while !reader.isClosed, Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        let items = try XCTUnwrap(reader.offered, "no context menu opened")
        let names = items.filter { !$0.isSeparatorItem }.map { "\($0.title) [\($0.identifier?.rawValue ?? "-")]" }
        for word in ["Paste", "Cut"] {
            XCTAssertEqual(names.filter { $0.contains(word) }, [], "offered: \(names)")
        }
        XCTAssertTrue(items.contains { $0.identifier?.rawValue == "WKMenuItemIdentifierCopy" }, "Copy stays: \(names)")
    }

    /// Text dragged in from elsewhere would reach the script the same way. A drag inside the page is the
    /// document's own (sortable lists).
    @MainActor func testTextDroppedOnReadDoesNotReachTheDocument() async throws {
        let script = """
        <div style="height: 2000px">drop</div>
        <script>window.dropped = ''; document.addEventListener('dragenter', (e) => { window.dropped += 'enter;'; e.preventDefault() }, true); document.addEventListener('dragover', (e) => e.preventDefault(), true); document.addEventListener('drop', (e) => { window.dropped += e.dataTransfer.getData('text/plain'); e.preventDefault() }, true);</script>

        """
        let (_, controller) = try await openDocument(script, mode: .read)
        let read = controller.readView
        let ready = try await TestSupport.poll(read, "window.dropped === '' ? 'yes' : ''", timeout: 20)
        XCTAssertEqual(ready, "yes")
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        board.setString("DROPPED", forType: .string)
        let drag = FakeDrag(board, window: controller.window, at: read.convert(NSPoint(x: read.bounds.midX, y: read.bounds.midY), to: nil))
        var operation = read.draggingEntered(drag)
        for _ in 0..<5 {
            try await Task.sleep(for: .milliseconds(100))
            operation = read.draggingUpdated(drag)
        }
        XCTAssertEqual(operation, [])
        if operation != [], read.prepareForDragOperation(drag) { _ = read.performDragOperation(drag) }
        try await Task.sleep(for: .milliseconds(400))
        let dropped = try await read.evaluateJavaScript("window.dropped") as? String
        XCTAssertEqual(dropped, "")
    }

    /// A drag of text from another application, on a pasteboard of its own.
    @MainActor private final class FakeDrag: NSObject, @MainActor NSDraggingInfo {
        let draggingDestinationWindow: NSWindow?
        let draggingLocation: NSPoint
        let draggingPasteboard: NSPasteboard
        @MainActor init(_ board: NSPasteboard, window: NSWindow?, at point: NSPoint) {
            draggingPasteboard = board
            draggingDestinationWindow = window
            draggingLocation = point
        }
        var draggingSourceOperationMask: NSDragOperation { .copy }
        var draggedImageLocation: NSPoint { draggingLocation }
        var draggedImage: NSImage? { nil }
        var draggingSource: Any? { nil }
        var draggingSequenceNumber: Int { 1 }
        var draggingFormation: NSDraggingFormation = .default
        var animatesToDestination = false
        var numberOfValidItemsForDrop = 1
        var springLoadingHighlight: NSSpringLoadingHighlight { .none }
        func slideDraggedImage(to screenPoint: NSPoint) {}
        func resetSpringLoading() {}
        func enumerateDraggingItems(options enumOpts: NSDraggingItemEnumerationOptions, for view: NSView?, classes classArray: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey: Any], using block: @escaping (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {}
    }

    // MARK: Undo after a mode switch

    /// Both editors live in one web view, and its undo history holds the typing of the one that is hidden.
    @MainActor func testUndoRightAfterAModeSwitchLeavesTheHiddenEditorAlone() async throws {
        let (_, controller) = try await openDocument("one\n", mode: .wysiwyg)
        try await type("Y", into: controller)
        let typed = try await content(controller, becomes: "Yone\n")
        XCTAssertTrue(typed)
        try choose(#selector(DocumentWindowController.showSourceMode(_:)), in: controller)
        let source = try await TestSupport.poll(controller.editorView, "window.inlayEditor.mode === 'source' ? 'yes' : ''", timeout: 10)
        XCTAssertEqual(source, "yes")
        try await Task.sleep(for: .milliseconds(200))
        try choose(Self.undo, in: controller)
        try await Task.sleep(for: .milliseconds(400))
        let hidden = try await controller.editorView.evaluateJavaScript("window.inlayEditor.wysiwygView.state.doc.textContent") as? String
        XCTAssertEqual(hidden, "Yone")
        // Typing in the editor that shows is what Undo is for now.
        try await type("Z", into: controller)
        let more = try await TestSupport.poll(controller.editorView, "window.inlayEditor.getContent().includes('Z') ? 'yes' : ''", timeout: 4)
        XCTAssertEqual(more, "yes")
        try choose(Self.undo, in: controller)
        let undone = try await content(controller, becomes: "Yone\n")
        XCTAssertTrue(undone)
    }
}
