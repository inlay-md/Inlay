// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import Network
import WebKit
import XCTest

/// The ways out of the Read view that no policy covers (MH-12; S2, S6; ADR-0044): opening the browser,
/// dialogs, the clipboard, and connections that load nothing. Remote names do not exist, and what listens
/// is on this Mac.
final class WaysOutTests: XCTestCase {
    private static let remote = "https://inlay.invalid"

    @MainActor private func show(_ text: String, mark: String? = nil) async throws -> ReadWebView {
        let dir = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("inlay-out-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        try Data("# Other\n".utf8).write(to: dir.appendingPathComponent("other.md"))
        let file = dir.appendingPathComponent("doc.md")
        try Data(text.utf8).write(to: file)
        if let mark { XCTAssertTrue(Quarantine.setQuarantine(file, value: mark)) }
        let doc = MarkdownDocument()
        try doc.read(from: file, ofType: MarkdownDocument.markdownType)
        doc.fileURL = file
        doc.registerContext()
        shown = doc
        addTeardownBlock { @MainActor in doc.close() }
        let webView = ReadWebView(docId: doc.docId)
        webView.externalOpener = { [weak self] in self?.opened.append($0.absoluteString) }
        webView.markdownOpener = { [weak self] in self?.opened.append($0.lastPathComponent) }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 400), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.title = "doc.md"
        window.contentView = webView
        window.orderFront(nil)
        window.makeFirstResponder(webView)
        addTeardownBlock { @MainActor in window.close() }
        webView.loadDocument()
        return webView
    }

    @MainActor private func wait(for webView: WKWebView, _ script: String, timeout: TimeInterval = 10) async throws -> String {
        try await TestSupport.poll(webView, "window.inlayReadView && document.querySelector('#inlay-root') ? (\(script)) : ''", timeout: timeout)
    }

    @MainActor private func until(timeout: TimeInterval = 5, _ condition: () -> Bool) async throws -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition(), Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        return condition()
    }

    /// The document `show` opened last.
    @MainActor private var shown: MarkdownDocument?

    /// What was handed to the browser, or opened as a document.
    @MainActor private var opened: [String] = []

    /// Notes each menu that opens, and closes one that is still there after 0.4 s.
    @MainActor private final class MenuWatch: NSObject {
        var seen: [(name: String, stayed: Bool)] = []
        private var open: NSMenu?
        var isClosed: Bool { open == nil }

        override init() {
            super.init()
            NotificationCenter.default.addObserver(self, selector: #selector(began(_:)), name: NSMenu.didBeginTrackingNotification, object: nil)
            NotificationCenter.default.addObserver(self, selector: #selector(ended(_:)), name: NSMenu.didEndTrackingNotification, object: nil)
        }

        func stop() { NotificationCenter.default.removeObserver(self) }

        @objc private func began(_ note: Notification) {
            guard let menu = note.object as? NSMenu else { return }
            open = menu
            seen.append((Self.names(menu), false))
            RunLoop.main.add(Timer(timeInterval: 0.4, target: self, selector: #selector(tooLong(_:)), userInfo: nil, repeats: false), forMode: .common)
        }

        @objc private func ended(_ note: Notification) { open = nil }

        private static func names(_ menu: NSMenu) -> String { menu.items.map { $0.identifier?.rawValue ?? $0.title }.joined(separator: ",") }

        @objc private func tooLong(_ timer: Timer) {
            guard let menu = open else { return }
            // As the user sees it: a view may still change its menu after the notification.
            seen[seen.count - 1] = (Self.names(menu), true)
            menu.cancelTracking()
        }
    }


    nonisolated(unsafe) static var lines: [String] = []
    nonisolated static func note(_ s: String) { let t = String(format: "%.3f", ProcessInfo.processInfo.systemUptime); print("PROBE \(t) \(s)") }

    @MainActor static let watchPopUp: Void = {
        let sel = #selector(NSMenu.popUpContextMenu(_:with:for:))
        let method = class_getClassMethod(NSMenu.self, sel)!
        typealias Original = @convention(c) (AnyObject, Selector, NSMenu, NSEvent, NSView) -> Void
        let original = unsafeBitCast(method_getImplementation(method), to: Original.self)
        let block: @convention(block) (AnyObject, NSMenu, NSEvent, NSView) -> Void = { me, menu, event, view in
            nonisolated(unsafe) let (menu, event, view) = (menu, event, view)
            MainActor.assumeIsolated { note("  popUp asked: items \(menu.items.count) event type \(event.type.rawValue) at \(event.locationInWindow) window \(event.windowNumber) visible \(view.window?.isVisible ?? false) occl \(view.window?.occlusionState.contains(.visible) ?? false) runloop \(RunLoop.current.currentMode?.rawValue ?? "-")") }
            original(me, sel, menu, event, view)
            note("  popUp returned")
        }
        method_setImplementation(method, imp_implementationWithBlock(block))
    }()

    @MainActor func testProbe() async throws {
        Self.watchPopUp
        let v = ProcessInfo.processInfo.operatingSystemVersionString
        Self.note("system \(v) WebKit \(Bundle(for: WKWebView.self).infoDictionary?["CFBundleVersion"] ?? "?") screens \(NSScreen.screens.map(\.frame))")
        var bad = 0
        let mayWrite = NSPasteboard.general.changeCount == 0 // a fresh runner; nobody's clipboard
        for filled in (mayWrite ? [false, true] : [false]) {
            if filled { NSPasteboard.general.clearContents(); NSPasteboard.general.setString("probe", forType: .string) }
            for quiet in [false, true, false, true, false, true, false, true] {
                let menus = MenuWatch()
                defer { menus.stop() }
                let webView = try await show("""
                <button id="read" onclick="add('click'); navigator.clipboard.readText().then(() => { window.result = 'read' }, (e) => { window.result = e.name })">read</button>
                <script>window.log = []; const add = (n) => window.log.push(n + ':' + Math.round(performance.now()) + ':' + navigator.userActivation.isActive); for (const n of ['mousedown', 'mouseup']) addEventListener(n, () => add(n), true);</script>

                """)
                _ = try await wait(for: webView, "'up'")
                try await Task.sleep(for: .milliseconds(600))
                try await TestSupport.click("#read", in: webView)
                if quiet { try await Task.sleep(for: .milliseconds(700)) }
                let result = try await wait(for: webView, "window.result || ''", timeout: 4)
                let log = try await webView.evaluateJavaScript("window.log.join(' ')") as? String ?? "-"
                if menus.seen.isEmpty { bad += 1 }
                Self.note("V filled \(filled) quiet \(quiet) -> \(result); \(log); menus \(menus.seen.count)")
                webView.window?.close()
            }
        }
        XCTFail("probe done, without a menu: \(bad)")
    }
}
