// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import WebKit
import XCTest

/// What a document can load from elsewhere, and from its own folder (MH-11, MH-13; S1, S3, S12; ADR-0044).
/// The remote host does not exist: whether the policy refused an address shows in the violation it reports.
final class EgressTests: XCTestCase {
    private static let remote = "https://inlay.invalid"

    @MainActor private func folder() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("inlay-egress-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        return folder
    }

    @MainActor private func open(_ text: String, mark: String? = nil, in dir: URL? = nil) throws -> MarkdownDocument {
        let file = try (dir ?? folder()).appendingPathComponent("doc.md")
        try Data(text.utf8).write(to: file)
        if let mark { XCTAssertTrue(Quarantine.setQuarantine(file, value: mark)) }
        let doc = MarkdownDocument()
        try doc.read(from: file, ofType: MarkdownDocument.markdownType)
        doc.fileURL = file
        doc.registerContext()
        addTeardownBlock { @MainActor in doc.close() }
        return doc
    }

    @MainActor private func show(_ doc: MarkdownDocument) async throws -> ReadWebView {
        let webView = ReadWebView(docId: doc.docId)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 400), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = webView
        addTeardownBlock { @MainActor in window.close() }
        webView.loadDocument()
        let up = try await TestSupport.poll(webView, "window.inlayReadView && document.querySelector('#inlay-root') ? 'up' : ''")
        XCTAssertEqual(up, "up")
        return webView
    }

    /// The directive that refuses each way of loading `remote`, or "asked" when the page went for it.
    @MainActor private func tries(in webView: WKWebView) async throws -> [String: String] {
        let json = try await webView.callAsyncJavaScript("""
        const results = {};
        const one = (doc, name, start) => new Promise((resolve) => {
          const done = (e) => { if (!e.blockedURI.includes(name)) return; results[name] = e.effectiveDirective || e.violatedDirective; resolve(); };
          document.addEventListener('securitypolicyviolation', done);
          doc.addEventListener('securitypolicyviolation', done);
          start(remote + '/' + name);
          setTimeout(() => { results[name] ??= 'asked'; resolve(); }, 1200);
        });
        const add = (doc, tag, set) => { const e = doc.createElement(tag); set(e); doc.body.append(e); return e; };
        const frame = add(document, 'iframe', () => {});
        await Promise.all([
          one(document, 'image', (u) => { new Image().src = u; }),
          one(document, 'video', (u) => add(document, 'video', (e) => { e.src = u; e.load(); })),
          one(document, 'font', (u) => { new FontFace('f', 'url(' + u + ')').load().catch(() => {}); }),
          one(frame.contentDocument, 'frame', (u) => add(frame.contentDocument, 'img', (e) => { e.src = u; })),
        ]);
        return JSON.stringify(results);
        """, arguments: ["remote": Self.remote], in: nil, contentWorld: .page) as? String
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(try XCTUnwrap(json).utf8)) as? [String: String])
    }

    private static let all = ["image", "video", "font", "frame"]

    // MARK: MH-11

    @MainActor func testNothingRemoteWhileScriptsRun() async throws {
        for text in ["<script>window.ran = 'yes'</script>\n", "<img src=\"data:,\" onerror=\"window.ran = 'yes'\">\n"] {
            let webView = try await show(try open(text))
            let ran = try await TestSupport.poll(webView, "window.ran || ''", timeout: 5)
            XCTAssertEqual(ran, "yes", "the document's code runs: \(text)")
            let results = try await tries(in: webView)
            for name in Self.all { XCTAssertNotEqual(results[name], "asked", "\(name): \(text)") }
        }
    }

    @MainActor func testADocumentWithoutScriptsKeepsRemotePicturesAndRunsNothing() async throws {
        let webView = try await show(try open("# Badges\n\nWrites `<script>` and onclick= only as text.\n"))
        let results = try await tries(in: webView)
        for name in Self.all { XCTAssertEqual(results[name], "asked", name) }
        let ran = try await webView.evaluateJavaScript("(() => { const e = document.createElement('script'); e.textContent = \"window.ran = 'yes'\"; document.body.append(e); return window.ran || 'no' })()") as? String
        XCTAssertEqual(ran, "no", "were a script overlooked, it would still not run")
    }

    @MainActor func testNothingRemoteBeforeTrustAndEverythingOnceNetworkIsAllowed() async throws {
        let untrusted = try await show(try open("# Theirs\n", mark: "0081;5f000000;Safari;\(UUID().uuidString)"))
        let refused = try await tries(in: untrusted)
        for name in Self.all { XCTAssertNotEqual(refused[name], "asked", name) }
        let doc = try open("<script>window.ran = 'yes'</script>\n")
        let path = try XCTUnwrap(doc.fileURL?.path)
        doc.setAllowNetwork(true)
        addTeardownBlock { TrustStore.shared.setAllowsNetwork(false, path: path) }
        let allowed = try await tries(in: try await show(doc))
        for name in Self.all { XCTAssertEqual(allowed[name], "asked", name) }
    }

    /// Two questions, two answers: whether scripts run, and whether they may use the network.
    @MainActor func testTrustDoesNotBringBackAnOlderAnswerAboutTheNetwork() throws {
        let dir = try folder(), path = dir.appendingPathComponent("doc.md").path, mark = "0081;5f000000;Safari;\(UUID().uuidString)"
        TrustStore.shared.setAllowsNetwork(true, path: path) // given to an earlier file
        addTeardownBlock {
            TrustStore.shared.setAllowsNetwork(false, path: path)
            TrustStore.shared.revokeTrust(path: path, quarantineValue: mark)
        }
        let doc = try open("# Doc\n", mark: mark, in: dir)
        func policy(_ doc: MarkdownDocument) throws -> String {
            MDViewSchemeHandler(docId: doc.docId, role: .read).respond(to: URLRequest(url: try XCTUnwrap(URL(string: "mdview://\(doc.docId)/")))).headers["Content-Security-Policy"] ?? ""
        }
        XCTAssertTrue(try policy(doc).contains("connect-src 'none'"))
        doc.trustDocument()
        XCTAssertFalse(doc.isUntrusted)
        XCTAssertFalse(doc.allowNetwork)
        XCTAssertTrue(try policy(doc).contains("connect-src 'none'"))
        XCTAssertFalse(try open("# Doc\n", mark: mark, in: dir).allowNetwork, "nor the next time it is opened")
        doc.setAllowNetwork(true)
        XCTAssertTrue(try policy(doc).contains("connect-src https:"), "the user can still allow it")
        XCTAssertTrue(TrustStore.shared.allowsNetwork(path: path))
    }

    // MARK: MH-13

    @MainActor private func status(_ doc: MarkdownDocument, _ path: String, role: MDViewSchemeHandler.Role = .read) throws -> Int {
        MDViewSchemeHandler(docId: doc.docId, role: role).respond(to: URLRequest(url: try XCTUnwrap(URL(string: "mdview://\(doc.docId)/\(path)")))).status
    }

    @MainActor private func write(_ names: [String], in dir: URL) throws {
        for name in names {
            let file = dir.appendingPathComponent(name)
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("x".utf8).write(to: file)
        }
    }

    @MainActor func testHiddenFilesAreRefused() throws {
        let dir = try folder()
        try write([".secret.svg", ".git/logo.svg", "sub/.cache/logo.svg", "flagged.svg", "flagged/logo.svg", "sub/shown.svg"], in: dir)
        for name in ["flagged.svg", "flagged"] {
            var url = dir.appendingPathComponent(name), values = URLResourceValues()
            values.isHidden = true
            try url.setResourceValues(values)
        }
        try FileManager.default.createSymbolicLink(at: dir.appendingPathComponent("link.svg"), withDestinationURL: dir.appendingPathComponent(".secret.svg"))
        let doc = try open("# Doc\n", in: dir)
        XCTAssertEqual(try status(doc, "sub/shown.svg"), 200)
        for path in [".secret.svg", "%2Esecret.svg", "./.secret.svg", ".git/logo.svg", "sub/.cache/logo.svg", "sub/%2e%63ache/logo.svg", "sub/../.secret.svg", "flagged.svg", "flagged/logo.svg", "link.svg"] {
            for role in [MDViewSchemeHandler.Role.read, .editor] { XCTAssertNotEqual(try status(doc, path, role: role), 200, path) }
        }
        // Only what lies below the document's folder counts, not where that folder is.
        let inside = dir.appendingPathComponent(".notes", isDirectory: true)
        try write(["logo.svg"], in: inside)
        XCTAssertEqual(try status(try open("# Doc\n", in: inside), "logo.svg"), 200)
    }

    @MainActor func testOnlyWhatAPageShowsOrRunsIsServed() throws {
        let dir = try folder()
        let images = ["a.png", "a.jpg", "a.jpeg", "a.gif", "a.webp", "a.avif", "a.svg", "a.SVG", "a.ico"]
        let others = ["a.mp4", "a.webm", "a.mp3", "a.vtt", "a.woff2", "a.woff", "a.ttf", "a.otf", "a.css", "a.js", "a.mjs"]
        let never = ["a.json", "a.map", "a.html", "a.htm", "a.txt", "a.csv", "a.pdf", "a.md", "a.wasm", "a.xml", "a.pem", "a.zip", "a.unknown", "noextension", "a.svg.bak"]
        try write(images + others + never, in: dir)
        let doc = try open("# Doc\n", in: dir)
        for name in images {
            for role in [MDViewSchemeHandler.Role.read, .editor] { XCTAssertEqual(try status(doc, name, role: role), 200, name) }
        }
        for name in others {
            XCTAssertEqual(try status(doc, name), 200, name)
            XCTAssertNotEqual(try status(doc, name, role: .editor), 200, "the editor shows pictures only: \(name)")
        }
        for name in never {
            for role in [MDViewSchemeHandler.Role.read, .editor] { XCTAssertNotEqual(try status(doc, name, role: role), 200, name) }
        }
        // A name does not make another file a picture.
        try FileManager.default.createSymbolicLink(at: dir.appendingPathComponent("link.svg"), withDestinationURL: dir.appendingPathComponent("a.json"))
        XCTAssertNotEqual(try status(doc, "link.svg"), 200)
    }

    /// The home folder, given to the handler in place of the user's own.
    @MainActor func testADocumentInTheHomeFolderHasNoFiles() throws {
        let home = try folder(), notes = home.appendingPathComponent("notes", isDirectory: true)
        try write(["logo.svg", "notes/logo.svg"], in: home)
        for (dir, expected) in [(home, 403), (notes, 200)] {
            let doc = try open("# Doc\n", in: dir)
            let handler = MDViewSchemeHandler(docId: doc.docId, role: .read, home: home)
            XCTAssertEqual(handler.respond(to: URLRequest(url: try XCTUnwrap(URL(string: "mdview://\(doc.docId)/logo.svg")))).status, expected, dir.lastPathComponent)
        }
        XCTAssertTrue(MDViewSchemeHandler.isTooWide(home.deletingLastPathComponent(), home: home), "a folder above it")
        XCTAssertFalse(MDViewSchemeHandler.isTooWide(URL(fileURLWithPath: home.path + "-other"), home: home), "one with a longer name")
        XCTAssertTrue(MDViewSchemeHandler.isTooWide(URL(fileURLWithPath: "/System/Volumes/Data"), home: home), "the top of another disk")
    }

    /// A document at the top of a disk would have the whole disk for its folder.
    @MainActor func testADocumentAtTheTopOfADiskHasNoFiles() throws {
        let file = try folder().appendingPathComponent("logo.svg")
        try Data("x".utf8).write(to: file)
        let id = UUID().uuidString.lowercased()
        MDViewRegistry.shared.register(MDViewDocumentContext(folderURL: URL(fileURLWithPath: "/"), path: "/doc.md", quarantined: false, allowNetwork: false, sourceProvider: { ("# Doc\n", false) }), for: id)
        addTeardownBlock { @MainActor in MDViewRegistry.shared.unregister(id) }
        for role in [MDViewSchemeHandler.Role.read, .editor] {
            let response = MDViewSchemeHandler(docId: id, role: role).respond(to: URLRequest(url: try XCTUnwrap(URL(string: "mdview://\(id)\(file.path)"))))
            XCTAssertNotEqual(response.status, 200)
        }
        let page = MDViewSchemeHandler(docId: id, role: .read).respond(to: URLRequest(url: try XCTUnwrap(URL(string: "mdview://\(id)/"))))
        XCTAssertEqual(page.status, 200, "the document itself opens")
    }
}
