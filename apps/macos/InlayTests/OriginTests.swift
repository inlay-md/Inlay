// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import WebKit
import XCTest

/// MH-15 (S5, ADR-0046): the app's own files have an origin of their own, and a scheme handler serves one
/// document to one kind of page. Each test asks the handler a real webview was given, or the webview itself.
final class OriginTests: XCTestCase {
    /// A document in a folder of its own, with a script and an image beside it.
    @MainActor private func document(_ text: String = "# One\n") throws -> MarkdownDocument {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-origin-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("doc.md")
        try Data(text.utf8).write(to: file)
        try Data("window.fromTheFolder = 'ran';".utf8).write(to: folder.appendingPathComponent("beside.js"))
        try Data("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"7\" height=\"7\"/>".utf8).write(to: folder.appendingPathComponent("beside.svg"))
        let doc = MarkdownDocument()
        try doc.read(from: file, ofType: MarkdownDocument.markdownType)
        doc.fileURL = file
        doc.registerContext()
        addTeardownBlock { @MainActor in doc.close() }
        return doc
    }

    @MainActor private func show(_ webView: WKWebView) {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 400), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = webView
        addTeardownBlock { @MainActor in window.close() }
    }

    @MainActor private func read(_ doc: MarkdownDocument) async throws -> ReadWebView {
        let webView = ReadWebView(docId: doc.docId)
        show(webView)
        webView.loadDocument()
        let up = try await TestSupport.poll(webView, "window.inlayReadView && document.querySelector('#inlay-root') ? 'up' : ''")
        XCTAssertEqual(up, "up")
        return webView
    }

    @MainActor private func editor(_ doc: MarkdownDocument) async throws -> EditorWebView {
        let webView = EditorWebView(docId: doc.docId, delegate: doc)
        show(webView)
        webView.loadEditor()
        let up = try await TestSupport.poll(webView, "window.inlayEditor ? 'up' : ''")
        XCTAssertEqual(up, "up")
        return webView
    }

    /// What the handler this webview was given answers.
    @MainActor private func status(_ webView: WKWebView, _ url: String) throws -> Int {
        let handler = try XCTUnwrap(webView.configuration.urlSchemeHandler(forURLScheme: MDViewSchemeHandler.scheme) as? MDViewSchemeHandler)
        return handler.respond(to: URLRequest(url: try XCTUnwrap(URL(string: url)))).status
    }

    /// Puts an element into the page and says whether its address loaded.
    @MainActor private func load(_ tag: String, _ url: String, in webView: WKWebView) async throws -> String? {
        try await webView.callAsyncJavaScript("""
        return await new Promise((resolve) => {
          const el = document.createElement(tag);
          el.onload = () => resolve('loaded');
          el.onerror = () => resolve('refused');
          el.src = url;
          document.body.append(el);
          setTimeout(() => resolve('silent'), 5000);
        });
        """, arguments: ["tag": tag, "url": url], in: nil, contentWorld: .page) as? String
    }

    // MARK: Another document's files

    @MainActor func testAWebviewServesOnlyItsOwnDocument() async throws {
        let (one, other) = (try document(), try document("# Other\n"))
        for webView in [try await read(one), try await editor(one)] as [WKWebView] {
            XCTAssertEqual(try status(webView, "mdview://\(one.docId)/beside.svg"), 200)
            for path in ["/beside.svg", "/", "/doc.md"] {
                XCTAssertNotEqual(try status(webView, "mdview://\(other.docId)\(path)"), 200, "\(type(of: webView)) \(path)")
            }
        }
    }

    @MainActor func testNamingAnotherOpenDocumentLoadsNothing() async throws {
        let (one, other) = (try document(), try document("# Other\n"))
        for webView in [try await read(one), try await editor(one)] as [WKWebView] {
            let own = try await load("img", "mdview://\(one.docId)/beside.svg", in: webView)
            XCTAssertEqual(own, "loaded", "\(type(of: webView)): the document's own image")
            let foreign = try await load("img", "mdview://\(other.docId)/beside.svg", in: webView)
            XCTAssertEqual(foreign, "refused", "\(type(of: webView))")
        }
    }

    // MARK: Roles

    @MainActor func testReadIsNotServedTheEditorNorTheEditorTheDocumentPage() async throws {
        let doc = try document()
        let reader = try await read(doc)
        for host in [doc.docId, "app"] {
            for path in ["/__inlay/editor/", "/__inlay/editor/index.html", "/__inlay/editor", "/__inlay//editor/index.html", "/__inlay/%65ditor/index.html"] {
                XCTAssertNotEqual(try status(reader, "mdview://\(host)\(path)"), 200, "Read: \(host)\(path)")
            }
        }
        let editing = try await editor(doc)
        for path in ["/", "/index.html"] {
            XCTAssertNotEqual(try status(editing, "mdview://\(doc.docId)\(path)"), 200, "editor: \(path)")
        }
        for host in [doc.docId, "app"] {
            XCTAssertNotEqual(try status(editing, "mdview://\(host)/__inlay/vendor/katex/katex.min.css"), 200, "editor: Read's runtime on \(host)")
        }
    }

    // MARK: The app's files and the document's files

    /// The heart of S5: the page that holds the native bridge must not run a file from the document's folder.
    @MainActor func testTheEditorRunsNoScriptFromTheFolder() async throws {
        let doc = try document()
        let webView = try await editor(doc)
        let result = try await load("script", "mdview://\(doc.docId)/beside.js", in: webView)
        XCTAssertEqual(result, "refused")
        let ran = try await webView.evaluateJavaScript("window.fromTheFolder || 'no'") as? String
        XCTAssertEqual(ran, "no")
    }

    /// Until the user trusts it, nothing beside a downloaded document runs either.
    @MainActor func testAnUntrustedDocumentRunsNoScriptFromItsFolder() async throws {
        let doc = try document()
        MDViewRegistry.shared.update(doc.docId) { $0.quarantined = true }
        let webView = try await read(doc)
        let result = try await load("script", "mdview://\(doc.docId)/beside.js", in: webView)
        XCTAssertEqual(result, "refused")
        let ran = try await webView.evaluateJavaScript("window.fromTheFolder || 'no'") as? String
        XCTAssertEqual(ran, "no")
    }

    /// A script beside a document that runs its scripts is part of that document.
    @MainActor func testATrustedDocumentStillLoadsItsOwnScript() async throws {
        let webView = try await read(try document("<script src=\"beside.js\"></script>\n"))
        let ran = try await TestSupport.poll(webView, "window.fromTheFolder || ''", timeout: 5)
        XCTAssertEqual(ran, "ran")
    }

    /// Module, lazy chunk, stylesheet, fonts and a classic script, all from the app's origin into Read.
    @MainActor func testEverythingTheRuntimeNeedsCrossesTheOrigins() async throws {
        let webView = try await read(try document("$$x^2$$\n\n```python\nx = 1\n```\n\n```mermaid\ngraph TD; A-->B;\n```\n"))
        let code = try await TestSupport.poll(webView, "document.querySelector('pre.shiki') ? 'yes' : ''")
        XCTAssertEqual(code, "yes", "a grammar, loaded when it is needed")
        let fonts = try await TestSupport.poll(webView, "[...document.fonts].some((f) => f.family.includes('KaTeX') && f.status === 'loaded') ? 'yes' : ''")
        XCTAssertEqual(fonts, "yes", "KaTeX fonts")
        let diagram = try await TestSupport.poll(webView, "document.querySelector('pre.mermaid svg') ? 'yes' : ''")
        XCTAssertEqual(diagram, "yes", "Mermaid")
    }

    @MainActor func testTheRuntimeIsNotOnTheDocumentsOrigin() async throws {
        let doc = try document()
        let webView = try await read(doc)
        XCTAssertNotEqual(try status(webView, "mdview://\(doc.docId)/__inlay/vendor/katex/katex.min.css"), 200)
        // Our own module, as the shell names it, asked for on the document's origin.
        let handler = try XCTUnwrap(webView.configuration.urlSchemeHandler(forURLScheme: MDViewSchemeHandler.scheme) as? MDViewSchemeHandler)
        let shell = String(decoding: handler.respond(to: URLRequest(url: webView.documentURL)).body, as: UTF8.self)
        let found = try XCTUnwrap(shell.range(of: #"/__inlay/assets/index-[^"]*\.js"#, options: .regularExpression))
        let runtime = String(shell[found])
        let imported = try await webView.callAsyncJavaScript("try { await import(new URL(path, location.href).href); return 'imported' } catch (e) { return 'refused' }", arguments: ["path": runtime], in: nil, contentWorld: .page) as? String
        XCTAssertEqual(imported, "refused")
    }

    // MARK: Links to the app's own address, which any document can write

    /// The editor page holds the text; a link must neither replace it nor load it again.
    @MainActor func testALinkDoesNotReloadOrReplaceTheEditor() async throws {
        for url in ["mdview://app/__inlay/editor/", "mdview://app/__inlay/editor/?again", "mdview://app:99/__inlay/editor/"] {
            let webView = try await editor(try document())
            _ = try await webView.callAsyncJavaScript("""
            window.stillHere = 'yes';
            const link = document.createElement('a');
            link.href = url;
            link.textContent = 'link';
            document.body.append(link);
            link.click();
            """, arguments: ["url": url], in: nil, contentWorld: .page)
            try await Task.sleep(for: .milliseconds(800))
            let page = try? await webView.evaluateJavaScript("window.stillHere || 'loaded again'") as? String
            XCTAssertEqual(page, "yes", url)
        }
        // A link to a place in the page loads nothing and still works.
        let webView = try await editor(try document())
        let hash = try await webView.callAsyncJavaScript("""
        window.stillHere = 'yes';
        const link = document.createElement('a');
        link.href = '#note';
        document.body.append(link);
        link.click();
        await new Promise((resolve) => setTimeout(resolve, 800));
        return location.hash + ' ' + window.stillHere;
        """, arguments: [:], in: nil, contentWorld: .page) as? String
        XCTAssertEqual(hash, "#note yes")
    }

    /// WebKit offers its own Reload on a right click in the empty part of the editor. It would bring back the
    /// text native last heard of, without what was typed since.
    @MainActor func testWebKitsReloadKeepsTheEditor() async throws {
        XCTExpectFailure("with a place in the address, a reload passes for a link within the page")
        for place in ["", "note"] {
            let webView = try await editor(try document())
            _ = try await webView.evaluateJavaScript("window.stillHere = 'yes'; if ('\(place)') location.hash = '\(place)'; true")
            let hash = try await TestSupport.poll(webView, "location.hash === '\(place.isEmpty ? "" : "#" + place)' ? 'set' : ''", timeout: 3)
            XCTAssertEqual(hash, "set")
            webView.reload()
            try await Task.sleep(for: .milliseconds(800))
            let page = try? await webView.evaluateJavaScript("window.stillHere || 'loaded again'") as? String
            XCTAssertEqual(page, "yes", "#\(place)")
        }
    }

    /// `URL.host` drops a port and a user and decodes, but each of these is another origin to WebKit.
    @MainActor func testOtherSpellingsOfAHostAreRefused() async throws {
        let doc = try document()
        let webView = ReadWebView(docId: doc.docId)
        for host in ["\(doc.docId):99", "u@\(doc.docId)", "u:p@\(doc.docId)", doc.docId.replacingOccurrences(of: "-", with: "%2D")] {
            XCTAssertNotEqual(try status(webView, "mdview://\(host)/beside.svg"), 200, host)
            XCTAssertEqual(webView.policy(for: try XCTUnwrap(URL(string: "mdview://\(host)/")), isMainFrame: true), .cancel, host)
        }
        let editing = EditorWebView(docId: doc.docId, delegate: doc)
        for host in ["app:99", "u@app", "%61pp"] {
            XCTAssertNotEqual(try status(editing, "mdview://\(host)/__inlay/editor/"), 200, host)
            XCTAssertEqual(editing.policy(for: try XCTUnwrap(URL(string: "mdview://\(host)/__inlay/editor/")), isMainFrame: true), .cancel, host)
        }
    }
}
