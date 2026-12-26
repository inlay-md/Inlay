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
        webView.userEventLifetime = 10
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
        let webView = try await show("""
        <button id="many" onclick="for (const n of [1, 2, 3]) setTimeout(() => { location.href = '\(Self.remote)/' + n }, n * 150)">many</button>
        <button id="late" onclick="setTimeout(() => { location.href = '\(Self.remote)/late' }, 1500)">late</button>

        """)
        webView.userEventLifetime = 10 // one, however long it would last
        try await TestSupport.click("#many", in: webView)
        try await Task.sleep(for: .milliseconds(1000))
        XCTAssertEqual(opened, ["\(Self.remote)/1"])
        opened = []
        webView.userEventLifetime = 1
        try await TestSupport.click("#late", in: webView)
        try await Task.sleep(for: .milliseconds(2200))
        XCTAssertEqual(opened, [])
        // Pressed and let go are one click, even when the script acts on both.
        opened = []
        webView.userEventLifetime = 10
        _ = try await webView.evaluateJavaScript("(() => { const b = document.querySelector('#many'); b.onclick = null; b.onmousedown = () => { location.href = '\(Self.remote)/down' }; b.onmouseup = () => { location.href = '\(Self.remote)/up' }; return true })()")
        try await TestSupport.click("#many", in: webView, [.leftMouseDown])
        let first = try await until { !self.opened.isEmpty }
        XCTAssertTrue(first)
        try await TestSupport.click("#many", in: webView, [.leftMouseUp])
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertEqual(opened, ["\(Self.remote)/down"])
    }

    /// Return on a link is the keyboard's click; another key is none, whatever the script makes of it.
    @MainActor func testReturnOpensALinkAndTypingDoesNot() async throws {
        let webView = try await show("[web](\(Self.remote)/w)\n\n<script>addEventListener('keydown', (e) => { if (e.key === 'x') location.href = '\(Self.remote)/x' })</script>\n")
        webView.userEventLifetime = 10
        _ = try await wait(for: webView, "(document.querySelector('a').focus(), 'up')")
        for (key, code, expected) in [("x", 7, []), ("\r", 36, ["\(Self.remote)/w"])] as [(String, UInt16, [String])] {
            opened = []
            for type in [NSEvent.EventType.keyDown, .keyUp] {
                let event = try XCTUnwrap(NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: webView.window?.windowNumber ?? 0, context: nil, characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: code))
                if type == .keyDown { webView.keyDown(with: event) } else { webView.keyUp(with: event) }
            }
            if expected.isEmpty { try await Task.sleep(for: .milliseconds(600)) } else { _ = try await until { !self.opened.isEmpty } }
            XCTAssertEqual(opened, expected, "key \(code)")
        }
    }

    /// "Open Link" is the user's word; closing the menu, or Copy, is not.
    @MainActor func testOnlyOpeningInTheContextMenuCounts() async throws {
        let webView = try await show("<a id=\"l\" href=\"\(Self.remote)/m\">x</a>\n")
        webView.userEventLifetime = 10
        _ = try await wait(for: webView, "'up'")
        let event = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: webView.window?.windowNumber ?? 0, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        for (choice, expected) in [(nil, []), ("Copy", []), ("OpenLink", ["\(Self.remote)/m"])] as [(String?, [String])] {
            opened = []
            let menu = NSMenu()
            for name in ["OpenLink", "Copy"] {
                let item = NSMenuItem(title: name, action: #selector(chosen(_:)), keyEquivalent: "")
                item.identifier = NSUserInterfaceItemIdentifier("WKMenuItemIdentifier" + name)
                item.target = self
                menu.addItem(item)
            }
            webView.willOpenMenu(menu, with: event)
            if let choice { menu.performActionForItem(at: menu.indexOfItem(withTitle: choice)) }
            webView.didCloseMenu(menu, with: nil)
            _ = try await webView.evaluateJavaScript("(document.getElementById('l').click(), true)")
            try await Task.sleep(for: .milliseconds(500))
            XCTAssertEqual(opened, expected, choice ?? "closed")
        }
    }

    @objc private func chosen(_ sender: Any?) {}

    /// The question takes longer than a click lasts; its OK is the user's word as well.
    @MainActor func testALinkThatAsksFirstStillOpens() async throws {
        let webView = try await show("<a href=\"\(Self.remote)/sure\" onclick=\"return confirm('Leave?')\">x</a>\n")
        try await TestSupport.click("a", in: webView)
        let sheet = try await sheet(on: webView)
        XCTAssertNotNil(sheet)
        try await Task.sleep(for: .milliseconds(1300))
        if let sheet { button("OK", in: sheet)?.performClick(nil) }
        let done = try await until { !self.opened.isEmpty }
        XCTAssertTrue(done)
    }

    /// An OK alone is worth nothing: the click before it was for something else, long ago.
    @MainActor func testAnOKDoesNotBringBackAnOldClick() async throws {
        let webView = try await show("<p>text</p><script>window.go = () => { if (confirm('Continue?')) location.href = '\(Self.remote)/old'; window.asked = 'yes' }</script>\n")
        try await TestSupport.click("p", in: webView)
        try await Task.sleep(for: .milliseconds(1300))
        _ = try await webView.evaluateJavaScript("(setTimeout(() => window.go(), 0), true)")
        let sheet = try await sheet(on: webView)
        XCTAssertNotNil(sheet)
        if let sheet { button("OK", in: sheet)?.performClick(nil) }
        let asked = try await wait(for: webView, "window.asked || ''")
        XCTAssertEqual(asked, "yes")
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(opened, [])
    }

    @MainActor private func key(_ type: NSEvent.EventType, in webView: ReadWebView) throws {
        let event = try XCTUnwrap(NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: webView.window?.windowNumber ?? 0, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        if type == .keyDown { webView.keyDown(with: event) } else { webView.keyUp(with: event) }
    }

    /// Return closes a sheet as it goes down, and comes up over the document: that release is no press of
    /// this view, and an old click stays old.
    @MainActor func testAReleasedKeyDoesNotBringBackAnOldClick() async throws {
        for pressedHere in [false, true] {
            opened = []
            let webView = try await show("<p>text</p>\n")
            try await TestSupport.click("p", in: webView)
            if pressedHere { try key(.keyDown, in: webView) }
            try await Task.sleep(for: .milliseconds(1300))
            try key(.keyUp, in: webView)
            _ = try await webView.evaluateJavaScript("(setTimeout(() => { location.href = '\(Self.remote)/old' }, 0), true)")
            try await Task.sleep(for: .milliseconds(500))
            XCTAssertEqual(opened, [], "pressed in this view: \(pressedHere)")
        }
    }

    /// WebKit gives the app a key a second time when the page made nothing of it. That is the same press.
    @MainActor func testAKeyThatComesBackIsNotPressedAgain() async throws {
        let webView = try await show("""
        <a id="l">x</a>
        <script>
        window.came = 0;
        const go = (n) => { const l = document.getElementById('l'); l.href = '\(Self.remote)/' + n; l.click(); };
        addEventListener('keydown', () => {
          if (window.came++) return;
          go(1);
          for (const end = Date.now() + 300; Date.now() < end;);
          setTimeout(() => go(2), 500);
        });
        </script>

        """)
        webView.userEventLifetime = 10
        _ = try await wait(for: webView, "'up'")
        // AppKit hands it to the key window, which a test has not; so it is passed on from here.
        var back = 0
        let monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            nonisolated(unsafe) let event = event
            MainActor.assumeIsolated { back += 1; webView.keyDown(with: event) }
            return nil
        }
        defer { monitor.map(NSEvent.removeMonitor) }
        try key(.keyDown, in: webView)
        try await Task.sleep(for: .milliseconds(1500))
        XCTAssertGreaterThan(back, 0, "WebKit gave it back")
        XCTAssertEqual(opened, ["\(Self.remote)/1"])
        // A press of its own still counts.
        opened = []
        _ = try await webView.evaluateJavaScript("(window.came = 0, true)")
        try key(.keyDown, in: webView)
        _ = try await until { !self.opened.isEmpty }
        XCTAssertEqual(opened.first, "\(Self.remote)/1")
    }

    /// The user has gone to another document while the first one was busy; the key it gives back is not theirs.
    @MainActor func testAKeyThatComesBackElsewhereIsNotPressedThere() async throws {
        let first = try await show("<p>one</p>\n"), second = try await show("<p>two</p>\n")
        second.userEventLifetime = 10
        _ = try await wait(for: second, "'up'")
        func press(at time: TimeInterval) throws -> NSEvent {
            try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: time, windowNumber: first.window?.windowNumber ?? 0, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        }
        let event = try press(at: ProcessInfo.processInfo.systemUptime)
        first.keyDown(with: event)
        for (event, expected) in [(event, []), (try press(at: event.timestamp + 0.001), ["\(Self.remote)/two"])] {
            second.keyDown(with: event)
            _ = try await second.evaluateJavaScript("(setTimeout(() => { location.href = '\(Self.remote)/two' }, 0), true)")
            try await Task.sleep(for: .milliseconds(500))
            XCTAssertEqual(opened, expected)
        }
    }

    /// A key with Command goes to the menus first, so its return can be the first this view sees of it.
    @MainActor func testAnOldKeyIsNoFreshPress() async throws {
        let webView = try await show("<p>text</p>\n")
        _ = try await wait(for: webView, "'up'")
        let old = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: webView.window?.windowNumber ?? 0, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
        try await Task.sleep(for: .milliseconds(1300))
        webView.keyDown(with: old)
        _ = try await webView.evaluateJavaScript("(setTimeout(() => { location.href = '\(Self.remote)/old' }, 0), true)")
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(opened, [])
    }

    /// The user reads the message for longer than a click lasts.
    @MainActor func testALinkThatShowsAMessageFirstStillOpens() async throws {
        let webView = try await show("<a href=\"\(Self.remote)/told\" onclick=\"alert('Leaving')\">x</a>\n")
        try await TestSupport.click("a", in: webView)
        let sheet = try await sheet(on: webView)
        XCTAssertNotNil(sheet)
        try await Task.sleep(for: .milliseconds(1300))
        if let sheet { button("OK", in: sheet)?.performClick(nil) }
        _ = try await until(timeout: 3) { !self.opened.isEmpty }
        XCTAssertEqual(opened, ["\(Self.remote)/told"])
    }

    /// A hidden file is refused as a picture, so it is refused as a document too.
    @MainActor func testAHiddenDocumentDoesNotOpen() async throws {
        let webView = try await show("[a](.hidden.md) [b](.folder/x.md) [c](other.md)\n")
        webView.userEventLifetime = 10
        let folder = try XCTUnwrap(shown?.fileURL?.deletingLastPathComponent())
        try FileManager.default.createDirectory(at: folder.appendingPathComponent(".folder"), withIntermediateDirectories: true)
        for name in [".hidden.md", ".folder/x.md"] { try Data("# H\n".utf8).write(to: folder.appendingPathComponent(name)) }
        for link in ["a[href*=hidden]", "a[href*=folder]", "a[href^=other]"] {
            try await TestSupport.click(link, in: webView)
            try await Task.sleep(for: .milliseconds(500))
        }
        _ = try await until { !self.opened.isEmpty }
        XCTAssertEqual(opened, ["other.md"])
    }

    /// VoiceOver presses a link inside the page, where no event comes by: the user is asked instead.
    @MainActor func testWithVoiceOverTheUserIsAsked() async throws {
        let webView = try await show("<a id=\"l\" href=\"\(Self.remote)/v\">x</a>\n")
        webView.pressesWithoutEvents = { true }
        _ = try await wait(for: webView, "'up'")
        webView.dialogs.pause() // the document's own questions
        for (title, expected) in [("Cancel", []), ("Open", ["\(Self.remote)/v"])] {
            _ = try await webView.evaluateJavaScript("(document.getElementById('l').click(), true)")
            let sheet = try await sheet(on: webView)
            XCTAssertTrue((sheet.map { views(in: $0) as [NSTextField] } ?? []).contains { $0.stringValue == "inlay.invalid\n\n\(Self.remote)/v" }, "it shows the address")
            XCTAssertEqual((sheet.map { views(in: $0) as [NSButton] } ?? []).filter { !$0.isHidden && $0.title.contains("Don") }.count, 0, "no way to turn links off")
            if let sheet { button(title, in: sheet)?.performClick(nil) }
            _ = try await until { webView.window?.attachedSheet == nil }
            try await Task.sleep(for: .milliseconds(200))
            XCTAssertEqual(opened, expected, title)
            guard title == "Cancel" else { continue }
            // A document that presses its own link again and again gets no second question at once.
            _ = try await webView.evaluateJavaScript("(document.getElementById('l').click(), true)")
            try await Task.sleep(for: .milliseconds(500))
            XCTAssertNil(webView.window?.attachedSheet)
            webView.linkQuestions.patience = 0
        }
    }

    /// The key that comes back names the document's window; the sheet has the keyboard.
    @MainActor func testOnlyEarlierKeysForTheQuestionAreDropped() throws {
        func window() -> NSWindow {
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 100, height: 60), styleMask: [.titled], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.orderFront(nil) // gets its number
            addTeardownBlock { @MainActor in window.close() }
            return window
        }
        let document = window(), sheet = window(), now = 100.0
        func isDropped(at time: TimeInterval, _ code: UInt16 = 36, _ flags: NSEvent.ModifierFlags = [], isRepeat: Bool = false, keyWindow: NSWindow?) throws -> Bool {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: time, windowNumber: document.windowNumber, context: nil, characters: "x", charactersIgnoringModifiers: "x", isARepeat: isRepeat, keyCode: code))
            XCTAssertTrue(event.window === document)
            return DocumentDialogs.isEarlier(event, than: now, for: sheet, keyWindow: keyWindow)
        }
        XCTAssertTrue(try isDropped(at: 99, keyWindow: sheet), "given back")
        XCTAssertTrue(try isDropped(at: 101, isRepeat: true, keyWindow: sheet), "held")
        XCTAssertFalse(try isDropped(at: 101, keyWindow: sheet), "pressed for the question")
        XCTAssertFalse(try isDropped(at: 101, 48, isRepeat: true, keyWindow: sheet), "Tab may be held")
        XCTAssertFalse(try isDropped(at: 99, 12, .command, keyWindow: sheet), "Quit")
        XCTAssertFalse(try isDropped(at: 99, keyWindow: document), "typed in another window")
    }

    private final class KeyView: NSView {
        var onKey: (() -> Void)?
        override var acceptsFirstResponder: Bool { true }
        override func keyDown(with event: NSEvent) { onKey?() }
    }

    /// WebKit gives a Return back after the question has come, and a held one repeats: neither is its answer.
    @MainActor func testAnEarlierReturnDoesNotAnswerTheQuestion() async throws {
        let webView = try await show("<a id=\"l\" href=\"\(Self.remote)/v\">x</a>\n")
        webView.pressesWithoutEvents = { true }
        _ = try await wait(for: webView, "'up'")
        let earlier = ProcessInfo.processInfo.systemUptime
        _ = try await webView.evaluateJavaScript("(document.getElementById('l').click(), true)")
        let question = try await sheet(on: webView)
        let sheet = try XCTUnwrap(question)
        // AppKit presses the button only in an active app, which a test is not: this view does it for every key
        // that gets as far as the question.
        let presses = KeyView()
        presses.onKey = { [weak self] in self?.button("Open", in: sheet)?.performClick(nil) }
        sheet.contentView?.addSubview(presses)
        sheet.makeKey()
        XCTAssertTrue(sheet.makeFirstResponder(presses))
        for (name, time, isRepeat, expected) in [("given back", earlier, false, []), ("held", nil, true, []), ("pressed now", nil, false, ["\(Self.remote)/v"])] as [(String, TimeInterval?, Bool, [String])] {
            let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: time ?? ProcessInfo.processInfo.systemUptime, windowNumber: sheet.windowNumber, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: isRepeat, keyCode: 36))
            NSApp.sendEvent(event)
            try await Task.sleep(for: .milliseconds(400))
            XCTAssertEqual(opened, expected, name)
        }
    }

    /// The document chooses what the menu acts on, so its items may show and copy, but not paste, cut or fetch.
    @MainActor func testTheContextMenuGivesAndFetchesNothing() async throws {
        let webView = try await show("""
        <a id="l" href="\(Self.remote)/file.zip">a link</a>
        <div id="e" contenteditable>editable words</div>
        <img id="i" alt="" width="40" height="40" src="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI0MCIgaGVpZ2h0PSI0MCI+PHJlY3Qgd2lkdGg9IjQwIiBoZWlnaHQ9IjQwIi8+PC9zdmc+">

        """)
        let menus = MenuWatch()
        defer { menus.stop() }
        for (selector, stays) in [("#l", "OpenLink"), ("#i", "CopyImage"), ("#e", "Copy")] {
            menus.seen = []
            // WebKit drops a click that comes while it still puts the last menu away.
            // And one that closes at once was noted before the view could change it.
            for _ in 0..<4 where !menus.seen.contains(where: \.stayed) {
                try await TestSupport.click(selector, in: webView, [.rightMouseDown, .rightMouseUp])
                _ = try await until(timeout: 3) { !menus.seen.isEmpty }
                _ = try await until { menus.isClosed }
                try await Task.sleep(for: .milliseconds(200))
            }
            let items = (menus.seen.first(where: \.stayed)?.name ?? "").split(separator: ",").map { $0.replacingOccurrences(of: "WKMenuItemIdentifier", with: "") }.filter { !$0.isEmpty }
            XCTAssertTrue(items.contains(stays), "\(selector): \(items)")
            XCTAssertEqual(items.filter { $0.contains("Paste") || $0.contains("Cut") || $0.contains("Download") }, [], selector)
        }
    }

    /// A long address can hide its host behind a name that looks like one.
    @MainActor func testTheQuestionNamesTheHostFirst() async throws {
        let long = "https://www.apple.com%2F" + String(repeating: "a", count: 1100) + "@evil.invalid/x"
        let webView = try await show("<a id=\"l\" href=\"\(long)\">x</a>\n")
        webView.pressesWithoutEvents = { true }
        _ = try await wait(for: webView, "'up'")
        _ = try await webView.evaluateJavaScript("(document.getElementById('l').click(), true)")
        let sheet = try await sheet(on: webView)
        let texts = (sheet.map { views(in: $0) as [NSTextField] } ?? []).map(\.stringValue)
        XCTAssertTrue(texts.contains { $0.hasPrefix("evil.invalid\n") }, "\(texts.map { $0.prefix(80) })")
        if let sheet { button("Cancel", in: sheet)?.performClick(nil) }
    }

    /// An encoded line break must not put lines of the document's choosing into the app's own question.
    @MainActor func testTheAddressCannotWriteTheQuestion() throws {
        for address in ["mailto:a%0AInlay%20asks%0Db@inlay.invalid?body=x", "mdview://doc/a%0AInlay%E2%80%A8asks.md"] {
            let shown = ReadWebView.described(try XCTUnwrap(URL(string: address)))
            XCTAssertEqual(shown.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).count, 3, shown.debugDescription)
        }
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
        _ = try await webView.evaluateJavaScript("(window.old = true)")
        webView.reload()
        let again = try await wait(for: webView, "!window.old && window.count === 6 ? 'ended' : ''", timeout: 5)
        XCTAssertEqual(again, "ended")
        XCTAssertNil(webView.window?.attachedSheet)
        XCTAssertEqual(watch.seen, 0)
    }

    /// Behind WYSIWYG the page is still loaded; its question would come from nowhere.
    @MainActor func testAHiddenViewAsksNothing() async throws {
        let watch = ModalWatch()
        defer { watch.stop() }
        let webView = try await show("<script>setTimeout(() => { alert('hidden'); window.done = 'done' }, 700)</script>\n")
        webView.isHidden = true
        let done = try await wait(for: webView, "window.done || ''", timeout: 6)
        XCTAssertEqual(done, "done")
        XCTAssertNil(webView.window?.attachedSheet)
        XCTAssertEqual(watch.seen, 0)
    }

    /// Quit and Close must not wait for a document's question, and the page must get an answer.
    @MainActor func testAnOpenQuestionGoesWithItsWindowAndWhenPaused() async throws {
        let text = "<script>setTimeout(() => { window.sure = String(confirm('q')); alert('more'); window.done = window.sure }, 100)</script>\n"
        for ends in ["paused", "closed"] {
            let webView = try await show(text)
            let sheet = try await sheet(on: webView)
            XCTAssertNotNil(sheet, ends)
            if ends == "closed" { webView.window?.close() } else { webView.dialogs.pause() }
            let done = try await wait(for: webView, "window.done || ''", timeout: 4)
            XCTAssertEqual(done, "false", ends)
            XCTAssertNil(webView.window?.attachedSheet, ends)
        }
    }

    @MainActor func testQuitDoesNotWaitForADocument() async throws {
        TestSupport.openWindows(in: .read, for: self)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-quit-\(UUID().uuidString).md")
        try Data("<script>setTimeout(() => { for (;;) alert('stay') }, 100)</script>\n".utf8).write(to: file)
        let (document, _) = try await NSDocumentController.shared.openDocument(withContentsOf: file, display: true)
        addTeardownBlock { @MainActor in document.close(); try? FileManager.default.removeItem(at: file) }
        let controller = try XCTUnwrap(document.windowControllers.first as? DocumentWindowController)
        let open = try await sheet(on: controller.readView)
        XCTAssertNotNil(open)
        let app = try XCTUnwrap(NSApp as? InlayApplication), proceed = app.proceed
        defer { app.proceed = proceed }
        var hadSheet: Bool?
        app.proceed = { _ in hadSheet = controller.window?.attachedSheet != nil }
        app.terminate(nil)
        let reached = try await until(timeout: 10) { hadSheet != nil }
        XCTAssertTrue(reached)
        XCTAssertEqual(hadSheet, false)
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertNil(controller.window?.attachedSheet, "nor does it ask while others are saved")
        // The user thought better of it and is back at the document.
        let event = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: NSPoint(x: 200, y: 100), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: controller.window?.windowNumber ?? 0, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        controller.readView.mouseDown(with: event)
        let back = try await sheet(on: controller.readView)
        XCTAssertNotNil(back)
        controller.readView.dialogs.pause()
    }

    @MainActor func testALongMessageIsCut() {
        XCTAssertEqual(DocumentDialogs.shortened("short\n\ntext"), "short\n\ntext")
        XCTAssertEqual(DocumentDialogs.shortened("a\r\nb"), "a\nb", "nothing is missing")
        XCTAssertEqual(DocumentDialogs.shortened(String(repeating: "a", count: 5000)).count, 1001)
        for newline in ["\n", "\r", "\r\n", "\u{2028}", "\u{85}"] {
            let cut = DocumentDialogs.shortened(String(repeating: "x" + newline, count: 400))
            XCTAssertEqual(cut.filter { $0 == "x" }.count, 15, newline.debugDescription)
        }
        XCTAssertLessThan(DocumentDialogs.shortened("a" + String(repeating: "\u{301}", count: 100_000)).utf16.count, 1100, "one character, many marks")
    }

    /// In the app the Read view is hidden by its pane.
    @MainActor func testAQuestionGoesWithTheReadPane() async throws {
        TestSupport.openWindows(in: .read, for: self)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-pane-\(UUID().uuidString).md")
        try Data("<script>setTimeout(() => { alert('one'); window.done = 'done'; setTimeout(() => { alert('two'); window.done = 'both' }, 300) }, 100)</script>\n".utf8).write(to: file)
        let (document, _) = try await NSDocumentController.shared.openDocument(withContentsOf: file, display: true)
        addTeardownBlock { @MainActor in document.close(); try? FileManager.default.removeItem(at: file) }
        let controller = try XCTUnwrap(document.windowControllers.first as? DocumentWindowController)
        let open = try await sheet(on: controller.readView)
        XCTAssertNotNil(open)
        controller.setMode(.source, remember: false)
        let done = try await wait(for: controller.readView, "window.done === 'both' ? 'both' : ''", timeout: 6)
        XCTAssertEqual(done, "both", "neither the open question nor a later one waits")
        XCTAssertNil(controller.window?.attachedSheet)
        XCTAssertEqual(controller.mode, .source)
    }

    /// The question belongs to a page; when its process ends, nobody waits for the answer.
    @MainActor func testAQuestionGoesWithTheProcessOfItsPage() async throws {
        let webView = try await show("<script>if (!window.name) { window.name = 'x'; setTimeout(() => alert('still here?'), 100) }</script>\n")
        let open = try await sheet(on: webView)
        XCTAssertNotNil(open)
        let process = try XCTUnwrap(webView.value(forKey: "_webProcessIdentifier") as? Int32)
        XCTAssertGreaterThan(process, 1)
        XCTAssertEqual(kill(process, SIGKILL), 0) // the web process of this view, started by it
        let closed = try await until { webView.window?.attachedSheet !== open }
        XCTAssertTrue(closed)
        if let open, let window = open.sheetParent { window.endSheet(open) }
    }

    /// A document that brings its process down again at once is not loaded for ever, but the user hears of it.
    @MainActor func testAPageThatKeepsStoppingOffersReload() async throws {
        let webView = try await show("# T\n")
        for _ in 0..<2 {
            _ = try await wait(for: webView, "!window.old ? 'up' : ''")
            _ = try await webView.evaluateJavaScript("(window.old = true)")
            let process = try XCTUnwrap(webView.value(forKey: "_webProcessIdentifier") as? Int32)
            XCTAssertGreaterThan(process, 1)
            XCTAssertEqual(kill(process, SIGKILL), 0) // the web process of this view, started by it
            _ = try await until { webView.value(forKey: "_webProcessIdentifier") as? Int32 != process }
        }
        let sheet = try await sheet(on: webView)
        if let sheet { button("Reload", in: sheet)?.performClick(nil) }
        let up = try await wait(for: webView, "!window.old ? 'up' : ''", timeout: 4)
        XCTAssertEqual(up, "up")
    }

    /// Nor is the question lost because another one is on the window, was just declined, or nobody is looking.
    @MainActor func testTheQuestionAboutAStoppedPageWaitsForItsTurn() async throws {
        for busy in ["a sheet", "a declined link", "a hidden view"] {
            let webView = try await show("# T\n")
            let window = try XCTUnwrap(webView.window)
            let other = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 100, height: 60), styleMask: [.titled], backing: .buffered, defer: false)
            other.isReleasedWhenClosed = false
            for round in 0..<2 {
                _ = try await wait(for: webView, "!window.old ? 'up' : ''")
                _ = try await webView.evaluateJavaScript("(window.old = true)")
                if round == 1 {
                    switch busy {
                    case "a sheet": window.beginSheet(other) { _ in }
                    case "a declined link": webView.linkQuestions.pause()
                    default: webView.isHidden = true
                    }
                }
                let process = try XCTUnwrap(webView.value(forKey: "_webProcessIdentifier") as? Int32)
                XCTAssertGreaterThan(process, 1)
                XCTAssertEqual(kill(process, SIGKILL), 0) // the web process of this view, started by it
                _ = try await until { webView.value(forKey: "_webProcessIdentifier") as? Int32 != process }
            }
            try await Task.sleep(for: .milliseconds(500))
            if busy == "a sheet" { window.endSheet(other) }
            webView.isHidden = false
            _ = try await until(timeout: 3) { window.attachedSheet.map { $0 !== other } ?? false }
            let reload = window.attachedSheet.flatMap { button("Reload", in: $0) }
            XCTAssertNotNil(reload, busy)
            reload?.performClick(nil)
            if reload != nil {
                let up = try await wait(for: webView, "!window.old ? 'up' : ''", timeout: 4)
                XCTAssertEqual(up, "up", busy)
            }
        }
    }

    @MainActor func testTheQuestionAboutAStoppedPageComesBackAndGoesWithALoad() async throws {
        let webView = try await show("# T\n")
        let window = try XCTUnwrap(webView.window)
        for _ in 0..<2 {
            _ = try await wait(for: webView, "!window.old ? 'up' : ''")
            _ = try await webView.evaluateJavaScript("(window.old = true)")
            let process = try XCTUnwrap(webView.value(forKey: "_webProcessIdentifier") as? Int32)
            XCTAssertGreaterThan(process, 1)
            XCTAssertEqual(kill(process, SIGKILL), 0) // the web process of this view, started by it
            _ = try await until { webView.value(forKey: "_webProcessIdentifier") as? Int32 != process }
        }
        let first = try await sheet(on: webView)
        XCTAssertNotNil(first)
        webView.isHidden = true
        let gone = try await until { window.attachedSheet == nil }
        XCTAssertTrue(gone, "nobody can see what it is about")
        webView.isHidden = false
        let second = try await sheet(on: webView)
        XCTAssertNotNil(second, "nobody has answered it")
        webView.reload()
        let up = try await wait(for: webView, "!window.old ? 'up' : ''", timeout: 4)
        XCTAssertEqual(up, "up")
        try await Task.sleep(for: .milliseconds(1300))
        XCTAssertNil(window.attachedSheet, "the page is back")
    }

    /// A sheet somebody forgot in another window keeps nobody from the question; those of a Quit come first.
    @MainActor func testTheQuestionAboutAStoppedPageWaitsForOtherWindowsOnlyDuringAQuit() async throws {
        let app = try XCTUnwrap(NSApp as? InlayApplication), proceed = app.proceed
        defer { app.proceed = proceed }
        app.proceed = { _ in } // the user is asked, and has not answered yet
        for quits in [false, true] {
            let webView = try await show("# T\n"), window = try XCTUnwrap(webView.window)
            webView.stopQuestion.patience = 0
            func newWindow() -> NSWindow {
                let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 100), styleMask: [.titled], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                addTeardownBlock { @MainActor in window.close() }
                return window
            }
            let elsewhere = newWindow(), question = newWindow()
            elsewhere.orderFront(nil)
            elsewhere.beginSheet(question) { _ in }
            if quits { app.terminate(nil) }
            for _ in 0..<2 {
                _ = try await wait(for: webView, "!window.old ? 'up' : ''")
                _ = try await webView.evaluateJavaScript("(window.old = true)")
                let process = try XCTUnwrap(webView.value(forKey: "_webProcessIdentifier") as? Int32)
                XCTAssertGreaterThan(process, 1)
                XCTAssertEqual(kill(process, SIGKILL), 0) // the web process of this view, started by it
                _ = try await until { webView.value(forKey: "_webProcessIdentifier") as? Int32 != process }
            }
            _ = try await until(timeout: 2) { window.attachedSheet != nil }
            XCTAssertEqual(window.attachedSheet == nil, quits, "quits: \(quits)")
            elsewhere.endSheet(question)
            _ = try await until(timeout: 2) { window.attachedSheet != nil }
            XCTAssertNotNil(window.attachedSheet, "nothing is in the way any more")
            webView.reload()
        }
    }

    // MARK: The clipboard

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

    /// WebKit offers a script the clipboard with a small menu, "Paste", under the pointer. The test closes
    /// it if it stays, and never chooses it: what is on the clipboard belongs to whoever runs the tests.
    @MainActor func testAScriptCannotAskForTheClipboard() async throws {
        let menus = MenuWatch(), close = ReadLockdown.closeMenu
        var closed = 0
        ReadLockdown.closeMenu = { closed += 1; close($0) }
        defer { menus.stop(); ReadLockdown.closeMenu = close }
        let webView = try await show("""
        <button id="read" onclick="navigator.clipboard.readText().then(() => { window.result = 'read' }, (e) => { window.result = e.name })">read</button>
        <button id="exec" onclick="window.result = String(document.execCommand('paste'))">exec</button>
        <div contenteditable>x</div>

        """)
        for (id, refused) in [("read", "NotAllowedError"), ("exec", "false")] {
            _ = try await webView.evaluateJavaScript("window.result = ''")
            (menus.seen, closed) = ([], 0)
            try await TestSupport.click("#\(id)", in: webView)
            // No script from here until the menu came: WebKit ends the page's user activation after a script of
            // the app, and WebKit of macOS 26 then refuses `readText` before it asks for the menu.
            _ = try await until { !menus.seen.isEmpty }
            let result = try await wait(for: webView, "window.result || ''", timeout: 4)
            XCTAssertEqual(result, refused, id)
            // Should WebKit rename the item, this says so.
            XCTAssertEqual(menus.seen.map(\.name), ["_web_grantDOMPasteAccess"], id)
            XCTAssertEqual(menus.seen.map(\.stayed), [false], "\(id): the menu goes before anybody can choose it")
            // WebKit sometimes takes it away by itself, as on the CI runners. That is no protection.
            XCTAssertEqual(closed, 1, "\(id): and it is the app that closes it")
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

    /// The rules stand in every state, so they must leave alone what the user allowed.
    @MainActor func testAllowNetworkStillReachesTheNetwork() async throws {
        let port = try await Port(.tcp)
        defer { port.close() }
        let webView = try await show("<script>window.go = () => fetch('https://127.0.0.1:\(port.number)/').catch(() => {})</script>\n")
        _ = try await wait(for: webView, "'up'")
        let doc = try XCTUnwrap(shown)
        let path = try XCTUnwrap(doc.fileURL?.path)
        _ = try await webView.evaluateJavaScript("(window.go(), true)")
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertEqual(port.visits, 0, "not allowed yet")
        addTeardownBlock { TrustStore.shared.setAllowsNetwork(false, path: path) }
        doc.setAllowNetwork(true)
        _ = try await webView.evaluateJavaScript("(window.old = true)")
        webView.reload()
        _ = try await wait(for: webView, "!window.old && window.go ? 'up' : ''")
        _ = try await webView.evaluateJavaScript("(window.go(), true)")
        let came = try await until { port.visits > 0 }
        XCTAssertTrue(came)
    }

    /// ADR-0044 point 6: off with network allowed as well.
    @MainActor func testABeaconIsOffInEveryState() async throws {
        let webView = try await show("<script>const f = document.createElement('iframe'); document.body.append(f); window.kinds = [typeof navigator.sendBeacon, typeof f.contentWindow.navigator.sendBeacon].join()</script>\n")
        let kinds = try await wait(for: webView, "window.kinds || ''")
        XCTAssertEqual(kinds, "undefined,undefined")
    }

    /// A frame whose load is refused or waits runs no script of the app, so only WebKit's own switch reaches it.
    @MainActor func testABeaconIsOffInAFrameThatNeverLoads() async throws {
        let webView = try await show("""
        <script>
        const kind = (set) => { const f = document.createElement('iframe'); set(f); document.body.append(f); return typeof f.contentWindow.navigator.sendBeacon; };
        window.kinds = [kind((f) => { f.src = 'mdview://elsewhere/'; }), kind((f) => { f.loading = 'lazy'; f.src = 'https://inlay.invalid/'; })].join();
        </script>

        """)
        let kinds = try await wait(for: webView, "window.kinds || ''")
        XCTAssertEqual(kinds, "undefined,undefined")
    }

    /// The switches are not public: should a new WebKit lose or rename one, this says so.
    @MainActor func testWebKitStillHasTheSwitches() {
        XCTAssertEqual(ReadLockdown.refuseFeatures(in: WKPreferences()), [])
    }

    /// A WebKit that keeps a switch but no longer listens to it.
    private final class DeafPreferences: WKPreferences {
        @objc(_setEnabled:forFeature:) func turn(_ on: Bool, for feature: NSObject) {}
    }

    @MainActor func testASwitchThatDoesNothingCountsAsMissing() {
        XCTAssertEqual(Set(ReadLockdown.refuseFeatures(in: DeafPreferences())), Set(ReadLockdown.refusedFeatures))
    }

    /// Trust would be stored, change nothing, and let the scripts run one day without a word.
    @MainActor func testTrustIsNotOfferedWhileAProtectionIsMissing() async throws {
        let missing = ReadLockdown.missing
        defer { ReadLockdown.missing = missing }
        ReadLockdown.missing = ["a test"]
        TestSupport.openWindows(in: .read, for: self)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-trust-\(UUID().uuidString).md")
        try Data("# T\n\n<script>window.ran = 'yes'</script>\n".utf8).write(to: file)
        let mark = "0081;5f000000;Safari;\(UUID().uuidString)"
        XCTAssertTrue(Quarantine.setQuarantine(file, value: mark))
        addTeardownBlock { TrustStore.shared.revokeTrust(path: file.path, quarantineValue: mark) }
        let (document, _) = try await NSDocumentController.shared.openDocument(withContentsOf: file, display: true)
        addTeardownBlock { @MainActor in document.close(); try? FileManager.default.removeItem(at: file) }
        let doc = try XCTUnwrap(document as? MarkdownDocument)
        let controller = try XCTUnwrap(document.windowControllers.first as? DocumentWindowController)
        let page = try await wait(for: controller.readView, "document.body.innerText")
        XCTAssertTrue(page.lowercased().contains("scripts"), page)
        XCTAssertFalse(page.lowercased().contains("trust"), page)
        let item = NSMenuItem(title: "", action: #selector(DocumentWindowController.trustDocument(_:)), keyEquivalent: "")
        XCTAssertFalse(controller.validateMenuItem(item))
        controller.trustDocument(nil)
        XCTAssertTrue(doc.isUntrusted)
        ReadLockdown.missing = []
        XCTAssertTrue(controller.validateMenuItem(item), "an ordinary untrusted document")
    }

    /// Without one of the protections no document runs scripts: a new WebKit must not open a way out again.
    @MainActor private func assertNothingRuns(_ what: String) async throws {
        TestSupport.openWindows(in: .read, for: self)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-switch-\(UUID().uuidString).md")
        try Data("# T\n\n<script>window.ran = 'yes'</script>\n".utf8).write(to: file)
        let (document, _) = try await NSDocumentController.shared.openDocument(withContentsOf: file, display: true)
        addTeardownBlock { @MainActor in document.close(); try? FileManager.default.removeItem(at: file) }
        let controller = try XCTUnwrap(document.windowControllers.first as? DocumentWindowController)
        let ran = try await wait(for: controller.readView, "window.ran || 'no'")
        XCTAssertEqual(ran, "no", what)
        let doc = try XCTUnwrap(document as? MarkdownDocument), window = try XCTUnwrap(controller.window)
        XCTAssertFalse(doc.isUntrusted, "an ordinary file")
        XCTAssertTrue((views(in: window) as [NSTextField]).contains { $0.stringValue.contains("Scripts are off") && !$0.isHiddenOrHasHiddenAncestor }, "\(what): the window says why")
        XCTAssertEqual((views(in: window) as [NSButton]).filter { $0.title.contains("Trust") && !$0.isHiddenOrHasHiddenAncestor }.count, 0, "trusting it would not help")
        doc.setAllowNetwork(true)
        addTeardownBlock { TrustStore.shared.setAllowsNetwork(false, path: file.path) }
        XCTAssertEqual(MDViewRegistry.shared.context(for: doc.docId)?.allowNetwork, false, what)
    }

    @MainActor func testWithoutASwitchNoScriptRuns() async throws {
        let (before, all) = (ReadLockdown.missing, ReadLockdown.offeredFeatures())
        defer { ReadLockdown.missing = before }
        XCTAssertEqual(before, [])
        for name in ReadLockdown.refusedFeatures {
            let rest = all.filter { $0.value(forKey: "key") as? String != name }
            XCTAssertEqual(rest.count, all.count - 1, name)
            ReadLockdown.missing = ReadLockdown.refuseFeatures(in: WKPreferences(), of: rest)
            XCTAssertEqual(ReadLockdown.missing, [name])
            try await assertNothingRuns(name)
        }
    }

    @MainActor func testWithoutTheRulesNoScriptRuns() async throws {
        let (missing, rules) = (ReadLockdown.missing, ReadLockdown.noHints)
        defer { (ReadLockdown.missing, ReadLockdown.noHints) = (missing, rules) }
        ReadLockdown.noHints = Task { @MainActor in await ReadLockdown.compile("[{ \"trigger\": {} }]") }
        try await assertNothingRuns("rules that do not compile")
        XCTAssertEqual(ReadLockdown.missing, ["content rules"])
    }

    @MainActor func testAScriptGetsNoPeerConnection() async throws {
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
