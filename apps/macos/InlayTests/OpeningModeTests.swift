// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import WebKit
import XCTest

/// Which mode a document's window opens in (C4, ADR-0057): untrusted files in Read, new documents in
/// an editing mode, everything else by `editor.defaultMode`, then the mode last used, then WYSIWYG.
/// The large-document safety net of the page still wins over WYSIWYG.
final class OpeningModeTests: XCTestCase {
    private static let settingsKey = "live.inlay.settings"

    /// Sets the stored setting and the last used mode for one test and puts both back afterwards.
    @MainActor private func prefer(setting: String?, lastUsed: String?) {
        let defaults = UserDefaults.standard
        let settings = defaults.object(forKey: Self.settingsKey)
        let last = defaults.object(forKey: ViewMode.defaultsKey)
        addTeardownBlock {
            defaults.set(settings, forKey: Self.settingsKey)
            defaults.set(last, forKey: ViewMode.defaultsKey)
        }
        defaults.set(setting.map { ["editor": ["defaultMode": $0]] }, forKey: Self.settingsKey)
        defaults.set(lastUsed, forKey: ViewMode.defaultsKey)
    }

    private func temporaryFile(_ content: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-opening-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("doc.md")
        try Data(content.utf8).write(to: url)
        return url
    }

    /// Opens `url`, or a new document as File → New does, and returns its window controller.
    @MainActor private func open(_ url: URL?) throws -> (MarkdownDocument, DocumentWindowController) {
        let doc: MarkdownDocument
        if let url {
            doc = MarkdownDocument()
            try doc.read(from: url, ofType: MarkdownDocument.markdownType)
            doc.fileURL = url
        } else {
            doc = try MarkdownDocument(type: MarkdownDocument.markdownType)
        }
        addTeardownBlock { @MainActor in doc.close() }
        doc.makeWindowControllers()
        return (doc, try XCTUnwrap(doc.windowControllers.first as? DocumentWindowController))
    }

    @MainActor private func openedMode(_ url: URL?, setting: String?, lastUsed: String?) throws -> ViewMode {
        prefer(setting: setting, lastUsed: lastUsed)
        let (doc, controller) = try open(url)
        XCTAssertEqual(doc.editorStartMode, controller.mode.editorMode, "the page starts in the window's mode")
        return controller.mode
    }

    @MainActor func testANewDocumentOpensInAnEditingMode() throws {
        XCTAssertEqual(try openedMode(nil, setting: nil, lastUsed: nil), .wysiwyg)
        XCTAssertEqual(try openedMode(nil, setting: nil, lastUsed: "read"), .wysiwyg, "never a blank page that cannot be typed into")
        XCTAssertEqual(try openedMode(nil, setting: "read", lastUsed: "read"), .wysiwyg, "Read is for files that have something to read")
        XCTAssertEqual(try openedMode(nil, setting: nil, lastUsed: "source"), .wysiwyg, "the last used mode does not decide for a new document")
        XCTAssertEqual(try openedMode(nil, setting: "source", lastUsed: "read"), .source, "a setting that names an editing mode does")
        XCTAssertEqual(try openedMode(nil, setting: "split", lastUsed: nil), .split)
    }

    @MainActor func testANewDocumentCanBeTypedIntoAtOnce() async throws {
        prefer(setting: nil, lastUsed: "read")
        let (_, controller) = try open(nil)
        controller.window?.orderFrontRegardless()
        XCTAssertTrue(controller.window?.firstResponder === controller.editorView, "the editor has the keyboard, not the toolbar or the Read view")
        let focused = try await TestSupport.poll(controller.editorView, "window.inlayEditor && window.inlayEditor.mode === 'wysiwyg' && document.activeElement && document.activeElement.closest('.ProseMirror') ? 'yes' : ''", timeout: 20)
        XCTAssertEqual(focused, "yes", "the caret is in the empty document")
    }

    @MainActor func testAnOpenedFileOpensInTheModeTheSettingNames() throws {
        let url = try temporaryFile("# Doc\n")
        for mode in ViewMode.allCases {
            let other = mode == .read ? "source" : "read"
            XCTAssertEqual(try openedMode(url, setting: mode.rawValue, lastUsed: other), mode, "the setting wins over the last used mode")
        }
        XCTAssertEqual(try openedMode(url, setting: nil, lastUsed: nil), .wysiwyg, "nothing set and nothing used: the brief's default")
    }

    @MainActor func testWithoutASettingAnOpenedFileUsesTheLastMode() throws {
        let url = try temporaryFile("# Doc\n")
        XCTAssertEqual(try openedMode(url, setting: nil, lastUsed: "split"), .split)
        XCTAssertEqual(try openedMode(url, setting: "last", lastUsed: "source"), .source)
        XCTAssertEqual(try openedMode(url, setting: "no-such-mode", lastUsed: "read"), .read, "an unknown value counts as not set")
    }

    @MainActor func testAnUntrustedFileOpensInRead() throws {
        let url = try temporaryFile("# Downloaded\n")
        let value = "0081;5f000000;Safari;\(UUID().uuidString)"
        XCTAssertEqual(value.withCString { setxattr(url.path, "com.apple.quarantine", $0, strlen($0), 0, 0) }, 0)
        XCTAssertEqual(try openedMode(url, setting: "wysiwyg", lastUsed: "source"), .read)
    }

    @MainActor func testTheSafetyNetStillWinsAndIsNotRememberedAsTheLastMode() async throws {
        prefer(setting: "wysiwyg", lastUsed: "read")
        let url = try temporaryFile(String(repeating: "line\n", count: 50_100))
        let (doc, controller) = try open(url)
        XCTAssertEqual(controller.mode, .wysiwyg, "asked for")
        let net = try await TestSupport.poll(controller.editorView, "window.inlayEditor && window.inlayEditor.mode === 'source' && document.querySelector('.inlay-safety-banner') ? 'yes' : ''", timeout: 20)
        XCTAssertEqual(net, "yes", "the page opened Source with the notice")
        let deadline = Date().addingTimeInterval(5)
        while controller.mode != .source, Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertEqual(controller.mode, .source, "the toolbar agrees with the page")
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(UserDefaults.standard.string(forKey: ViewMode.defaultsKey), "read", "the page's choice for one large file is not the user's last mode")
        XCTAssertFalse(doc.isDocumentEdited)
    }

    /// The net reads `editor.largeDocumentSourceFallbackLines` and also answers a later request for Edit.
    @MainActor func testTheSafetyNetReadsItsSettingAndCoversALaterRequest() async throws {
        XCTExpectFailure("C14: the setting is ignored and only the first open is covered (fixed in the next commit)")
        prefer(setting: nil, lastUsed: "read")
        UserDefaults.standard.set(["editor": ["largeDocumentSourceFallbackLines": 100]], forKey: Self.settingsKey)
        let (_, controller) = try open(try temporaryFile(String(repeating: "line\n", count: 200)))
        XCTAssertEqual(controller.mode, .read)
        let ready = try await TestSupport.poll(controller.editorView, "window.inlayEditor ? 'ready' : ''", timeout: 20)
        XCTAssertEqual(ready, "ready")
        controller.setMode(.wysiwyg)
        let net = try await TestSupport.poll(controller.editorView, "window.inlayEditor.mode === 'source' && document.querySelector('.inlay-safety-banner') ? 'yes' : ''", timeout: 8)
        XCTAssertEqual(net, "yes", "200 lines are large when the limit is 100")
        let deadline = Date().addingTimeInterval(5)
        while controller.mode != .source, Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertEqual(controller.mode, .source, "the toolbar agrees with the page")
    }

    /// The page asks for Read only when the user presses an island's "Open in Read view": a choice.
    @MainActor func testReadAskedForThroughThePageIsRemembered() async throws {
        prefer(setting: nil, lastUsed: "source")
        let (doc, controller) = try open(try temporaryFile("# Doc\n"))
        XCTAssertEqual(controller.mode, .source)
        doc.editorRequestMode("read")
        let deadline = Date().addingTimeInterval(10)
        while UserDefaults.standard.string(forKey: ViewMode.defaultsKey) != "read", Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertEqual(controller.mode, .read)
        XCTAssertEqual(UserDefaults.standard.string(forKey: ViewMode.defaultsKey), "read")
    }
}
