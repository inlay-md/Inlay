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

    // MARK: Opening the browser

    @MainActor func testNothingOpensWithoutTheUser() async throws {
        XCTExpectFailure("S2: every navigation to an address opens it")
        let tries = [
            "a navigation": "<script>location.href = '\(Self.remote)/a?secret'</script>",
            "a link the script presses": "<a id=\"l\" href=\"\(Self.remote)/b?secret\">x</a><script>document.getElementById('l').click()</script>",
            "a mail": "<script>location.href = 'mailto:a@inlay.invalid?body=secret'</script>",
            "a refresh, which needs no script": "<meta http-equiv=\"refresh\" content=\"0;url=\(Self.remote)/c\">",
            "another document": "<script>location.href = 'other.md'</script>",
            "another document, by a link": "<a id=\"l\" href=\"other.md\">x</a><script>document.getElementById('l').click()</script>",
        ]
        for (name, text) in tries {
            opened = []
            let webView = try await show("# T\n\n\(text)\n")
            _ = try await wait(for: webView, "'up'")
            try await Task.sleep(for: .milliseconds(1200))
            XCTAssertEqual(opened, [], name)
        }
    }

    @MainActor func testAClickOpensALink() async throws {
        let webView = try await show("[web](\(Self.remote)/w) and [doc](other.md) and [mail](mailto:a@inlay.invalid)\n")
        for (link, expected) in [("a[href^=https]", "\(Self.remote)/w"), ("a[href$=md]", "other.md"), ("a[href^=mailto]", "mailto:a@inlay.invalid")] {
            opened = []
            try await TestSupport.click(link, in: webView)
            let done = try await until { !self.opened.isEmpty }
            XCTAssertTrue(done, link)
            XCTAssertEqual(opened, [expected])
        }
    }

    /// The script chooses what a click does, so a click is worth one address, and only for a moment.
    @MainActor func testAClickIsWorthOneAddressAndNotForLong() async throws {
        XCTExpectFailure("S2: every navigation to an address opens it")
        let webView = try await show("""
        <button id="many" onclick="for (const n of [1, 2, 3]) setTimeout(() => { location.href = '\(Self.remote)/' + n }, n * 150)">many</button>
        <button id="late" onclick="setTimeout(() => { location.href = '\(Self.remote)/late' }, 1500)">late</button>

        """)
        try await TestSupport.click("#many", in: webView)
        try await Task.sleep(for: .milliseconds(1000))
        XCTAssertEqual(opened, ["\(Self.remote)/1"])
        opened = []
        try await TestSupport.click("#late", in: webView)
        try await Task.sleep(for: .milliseconds(2200))
        XCTAssertEqual(opened, [])
        // Pressed and let go are one click, even when the script acts on both.
        opened = []
        _ = try await webView.evaluateJavaScript("(() => { const b = document.querySelector('#many'); b.onclick = null; b.onmousedown = () => { location.href = '\(Self.remote)/down' }; b.onmouseup = () => { location.href = '\(Self.remote)/up' }; return true })()")
        try await TestSupport.click("#many", in: webView, [.leftMouseDown])
        let first = try await until { !self.opened.isEmpty }
        XCTAssertTrue(first)
        try await TestSupport.click("#many", in: webView, [.leftMouseUp])
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertEqual(opened, ["\(Self.remote)/down"])
    }

    /// A hidden file is refused as a picture, so it is refused as a document too.
    @MainActor func testAHiddenDocumentDoesNotOpen() async throws {
        XCTExpectFailure("S3: only what a page shows is refused when it is hidden")
        let webView = try await show("[a](.hidden.md) [b](.folder/x.md) [c](other.md)\n")
        let folder = try XCTUnwrap(shown?.fileURL?.deletingLastPathComponent())
        try FileManager.default.createDirectory(at: folder.appendingPathComponent(".folder"), withIntermediateDirectories: true)
        for name in [".hidden.md", ".folder/x.md"] { try Data("# H\n".utf8).write(to: folder.appendingPathComponent(name)) }
        for link in ["a[href*=hidden]", "a[href*=folder]", "a[href^=other]"] {
            try await TestSupport.click(link, in: webView)
            try await Task.sleep(for: .milliseconds(500))
        }
        XCTAssertEqual(opened, ["other.md"])
    }

    // MARK: Dialogs

    /// Ends an app-modal dialog, should one open, so that it cannot stop the run; says whether one did.
    @MainActor private final class ModalWatch {
        var seen = 0
        private var timer: Timer?
        init() {
            let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { if NSApp.modalWindow != nil { self?.seen += 1; NSApp.abortModal() } }
            }
            RunLoop.main.add(timer, forMode: .common)
            self.timer = timer
        }
        func stop() { timer?.invalidate() }
    }

    @MainActor private func button(_ title: String, in sheet: NSWindow) -> NSButton? { views(in: sheet).first { $0.title == title } }

    @MainActor private func views<V: NSView>(in sheet: NSWindow) -> [V] {
        func all(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(all) }
        return sheet.contentView.map(all)?.compactMap { $0 as? V } ?? []
    }

    @MainActor private func sheet(on webView: WKWebView) async throws -> NSWindow? {
        _ = try await until(timeout: 3) { webView.window?.attachedSheet != nil }
        return webView.window?.attachedSheet
    }

    @MainActor func testDialogsAreSheetsOfTheirWindow() async throws {
        XCTExpectFailure("S6: an alert stops the whole app; confirm and prompt answer by themselves")
        let watch = ModalWatch()
        defer { watch.stop() }
        let webView = try await show("<script>setTimeout(() => { alert('one'); window.sure = String(confirm('two')); window.name1 = String(prompt('three', 'proposed')); window.name2 = String(prompt('four')) }, 100)</script>\n")
        let texts = [("one", "OK"), ("two", "OK"), ("three", "OK"), ("four", "Cancel")]
        for (text, title) in texts {
            let sheet = try await sheet(on: webView)
            guard let sheet else { XCTFail("no sheet for \(text)"); continue }
            let labels: [NSTextField] = views(in: sheet)
            XCTAssertTrue(labels.contains { $0.stringValue == text }, text)
            XCTAssertTrue(labels.contains { $0.stringValue.contains("doc.md") }, "it says who speaks")
            if text == "three" { labels.first { $0.isEditable }?.stringValue = "typed" }
            button(title, in: sheet)?.performClick(nil)
            _ = try await until { webView.window?.attachedSheet !== sheet }
        }
        let answers = try await wait(for: webView, "window.name2 ? [window.sure, window.name1, window.name2].join() : ''", timeout: 3)
        XCTAssertEqual(answers, "true,typed,null")
        XCTAssertEqual(watch.seen, 0, "nothing is app-modal")
    }

    @MainActor func testTheUserCanStopTheDialogs() async throws {
        XCTExpectFailure("S6: a loop of alerts locks every window")
        let watch = ModalWatch()
        defer { watch.stop() }
        let webView = try await show("<script>window.count = 0; setTimeout(() => { for (; window.count < 6; window.count++) alert('again ' + window.count) }, 100)</script>\n")
        let first = try await sheet(on: webView)
        XCTAssertNotNil(first)
        if let first {
            let boxes: [NSButton] = views(in: first).filter { !($0 as NSButton).isHidden && $0.title.contains("document") }
            XCTAssertEqual(boxes.count, 0, "the first one asks nothing")
            button("OK", in: first)?.performClick(nil)
            _ = try await until { webView.window?.attachedSheet !== first }
        }
        let second = try await sheet(on: webView)
        XCTAssertNotNil(second)
        if let second {
            let box = (views(in: second) as [NSButton]).first { $0.title.contains("document") }
            XCTAssertNotNil(box, "the second one can be the last")
            box?.performClick(nil)
            button("OK", in: second)?.performClick(nil)
        }
        let ended = try await wait(for: webView, "window.count === 6 ? 'ended' : ''", timeout: 5)
        XCTAssertEqual(ended, "ended", "the rest is answered without a sheet")
        XCTAssertNil(webView.window?.attachedSheet)
        // A document in Split is loaded again with each edit.
        webView.reload()
        let again = try await wait(for: webView, "window.count === 6 ? 'ended' : ''", timeout: 5)
        XCTAssertEqual(again, "ended")
        XCTAssertNil(webView.window?.attachedSheet)
        XCTAssertEqual(watch.seen, 0)
    }

    /// Behind WYSIWYG the page is still loaded; its question would come from nowhere.
    @MainActor func testAHiddenViewAsksNothing() async throws {
        XCTExpectFailure("S6: a page nobody sees can stop the app")
        let watch = ModalWatch()
        defer { watch.stop() }
        let webView = try await show("<script>setTimeout(() => { alert('hidden'); window.done = 'done' }, 700)</script>\n")
        webView.isHidden = true
        let done = try await wait(for: webView, "window.done || ''", timeout: 6)
        XCTAssertEqual(done, "done")
        XCTAssertNil(webView.window?.attachedSheet)
        XCTAssertEqual(watch.seen, 0)
    }

    // MARK: The clipboard

    /// Notes each menu that opens, and closes one that is still there after 0.4 s.
    @MainActor private final class MenuWatch: NSObject {
        var seen: [(name: String, stayed: Bool)] = []
        private var open: NSMenu?

        override init() {
            super.init()
            NotificationCenter.default.addObserver(self, selector: #selector(began(_:)), name: NSMenu.didBeginTrackingNotification, object: nil)
            NotificationCenter.default.addObserver(self, selector: #selector(ended(_:)), name: NSMenu.didEndTrackingNotification, object: nil)
        }

        func stop() { NotificationCenter.default.removeObserver(self) }

        @objc private func began(_ note: Notification) {
            guard let menu = note.object as? NSMenu else { return }
            open = menu
            seen.append((menu.items.map { $0.identifier?.rawValue ?? $0.title }.joined(separator: ","), false))
            RunLoop.main.add(Timer(timeInterval: 0.4, target: self, selector: #selector(tooLong(_:)), userInfo: nil, repeats: false), forMode: .common)
        }

        @objc private func ended(_ note: Notification) { open = nil }

        @objc private func tooLong(_ timer: Timer) {
            guard let menu = open else { return }
            seen[seen.count - 1].stayed = true
            menu.cancelTracking()
        }
    }

    /// WebKit offers a script the clipboard with a small menu, "Paste", under the pointer. The test closes
    /// it if it stays, and never chooses it: what is on the clipboard belongs to whoever runs the tests.
    @MainActor func testAScriptCannotAskForTheClipboard() async throws {
        XCTExpectFailure("a script chooses the moment, and a second click chooses Paste")
        let menus = MenuWatch()
        defer { menus.stop() }
        let webView = try await show("""
        <button id="read" onclick="navigator.clipboard.readText().then(() => { window.result = 'read' }, (e) => { window.result = e.name })">read</button>
        <button id="exec" onclick="window.result = String(document.execCommand('paste'))">exec</button>
        <div contenteditable>x</div>

        """)
        for (id, refused) in [("read", "NotAllowedError"), ("exec", "false")] {
            _ = try await webView.evaluateJavaScript("window.result = ''")
            menus.seen = []
            try await TestSupport.click("#\(id)", in: webView)
            let result = try await wait(for: webView, "window.result || ''", timeout: 4)
            XCTAssertEqual(result, refused, id)
            // Should WebKit rename the item, this says so.
            XCTAssertEqual(menus.seen.map(\.name), ["_web_grantDOMPasteAccess"], id)
            XCTAssertEqual(menus.seen.map(\.stayed), [false], "\(id): the menu goes before anybody can choose it")
        }
    }

    // MARK: Connections that load nothing

    /// Counts who comes to a port of this Mac.
    private final class Port: @unchecked Sendable {
        private let listener: NWListener
        private let lock = NSLock()
        private var count = 0
        var visits: Int { lock.withLock { count } }
        private(set) var number: UInt16 = 0

        init(_ parameters: NWParameters) async throws {
            parameters.requiredInterfaceType = .loopback
            listener = try NWListener(using: parameters)
            listener.newConnectionHandler = { [weak self] connection in
                self?.lock.withLock { self?.count += 1 }
                connection.cancel()
            }
            number = await withCheckedContinuation { continuation in
                listener.stateUpdateHandler = { [listener] state in
                    if case .ready = state {
                        listener.stateUpdateHandler = nil
                        continuation.resume(returning: listener.port?.rawValue ?? 0)
                    }
                }
                listener.start(queue: .global())
            }
        }

        func close() { listener.cancel() }
    }

    @MainActor func testADocumentCannotKnockOnAHost() async throws {
        XCTExpectFailure("neither a hint to connect nor a pressed link is a load, so the policy says nothing about them")
        let port = try await Port(.tcp)
        defer { port.close() }
        XCTAssertGreaterThan(port.number, 0)
        let address = "https://127.0.0.1:\(port.number)/", mark = "0081;5f000000;Safari;\(UUID().uuidString)"
        let press = "const a = document.createElement('a'); a.href = '\(address)'; "
        let tries: [(name: String, text: String, mark: String?)] = [
            ("a hint, not trusted", "<link rel=\"preconnect\" href=\"\(address)\">", mark),
            ("a hint", "<link rel=\"preconnect\" href=\"\(address)\">", nil),
            ("a hint by script", "<script>const l = document.createElement('link'); l.rel = 'preconnect'; l.href = '\(address)'; document.head.append(l)</script>", nil),
            ("a link the script presses", "<script>\(press)document.body.append(a); a.click()</script>", nil),
            ("a link that is nowhere in the page", "<script>\(press)a.click()</script>", nil),
            ("a download", "<script>\(press)a.download = 'x'; document.body.append(a); a.click()</script>", nil),
            ("a link in a frame", "<script>const f = document.createElement('iframe'); document.body.append(f); const a = f.contentDocument.createElement('a'); a.href = '\(address)'; f.contentDocument.body.append(a); a.click()</script>", nil),
        ]
        for (name, text, mark) in tries {
            let before = port.visits
            let webView = try await show("# T\n\n\(text)\n", mark: mark)
            _ = try await wait(for: webView, "'up'")
            try await Task.sleep(for: .milliseconds(1000))
            XCTAssertEqual(port.visits - before, 0, name)
        }
        // The port does count: nobody came because nobody was let through.
        let visitor = NWConnection(host: "127.0.0.1", port: try XCTUnwrap(NWEndpoint.Port(rawValue: port.number)), using: .tcp)
        let before = port.visits
        visitor.start(queue: .global())
        let counted = try await until { port.visits > before }
        XCTAssertTrue(counted)
        visitor.cancel()
    }

    @MainActor func testAScriptGetsNoPeerConnection() async throws {
        XCTExpectFailure("a peer connection is no load either")
        let port = try await Port(.udp)
        defer { port.close() }
        XCTAssertGreaterThan(port.number, 0)
        let webView = try await show("""
        <script>
        window.kinds = {};
        const call = (name, win) => {
          const C = win.RTCPeerConnection || win.webkitRTCPeerConnection;
          window.kinds[name] = typeof C;
          if (!C) return;
          const p = new C({ iceServers: [{ urls: 'stun:127.0.0.1:\(port.number)' }] });
          p.createDataChannel('x');
          p.createOffer().then((o) => p.setLocalDescription(o));
        };
        const add = (set) => { const f = document.createElement('iframe'); set(f); document.body.append(f); return f; };
        call('page', window);
        call('empty frame', add(() => {}).contentWindow);
        const written = add(() => {}); written.contentDocument.open(); written.contentDocument.write('<p>x</p>'); written.contentDocument.close();
        call('written frame', written.contentWindow);
        call('frame whose load is refused', add((f) => { f.src = 'https://inlay.invalid/'; }).contentWindow);
        call('frame that loads later', add((f) => { f.loading = 'lazy'; f.src = 'https://inlay.invalid/'; }).contentWindow);
        </script>

        """)
        _ = try await wait(for: webView, "'up'")
        try await Task.sleep(for: .milliseconds(1500))
        let kinds = try await wait(for: webView, "window.kinds ? JSON.stringify(window.kinds) : ''")
        let found = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(kinds.utf8)) as? [String: String])
        XCTAssertEqual(found.count, 5, kinds)
        for (name, kind) in found { XCTAssertEqual(kind, "undefined", name) }
        XCTAssertEqual(port.visits, 0)
    }
}
