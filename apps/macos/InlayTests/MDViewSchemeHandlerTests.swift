// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import WebKit
import XCTest

final class MDViewSchemeHandlerTests: XCTestCase {
    private let docId = "test-doc"

    /// Registers the test document for this test and schedules its removal.
    @MainActor private func makeHandler(role: MDViewSchemeHandler.Role = .read, quarantined: Bool = false, allowNetwork: Bool = false, source: String = "# Hello </script><script>alert(1)</script>") -> MDViewSchemeHandler {
        MDViewRegistry.shared.register(
            MDViewDocumentContext(
                folderURL: TestSupport.fixturesDir,
                path: TestSupport.fixturesDir.appendingPathComponent("gfm-basics.md").path,
                quarantined: quarantined,
                allowNetwork: allowNetwork,
                sourceProvider: { (source, false) }
            ),
            for: docId
        )
        let id = docId
        addTeardownBlock { @MainActor in MDViewRegistry.shared.unregister(id) }
        return MDViewSchemeHandler(docId: id, role: role)
    }

    @MainActor private func get(_ handler: MDViewSchemeHandler, _ path: String, doc: String? = nil) -> MDViewSchemeHandler.Response {
        handler.respond(to: URLRequest(url: URL(string: "mdview://\(doc ?? docId)\(path)")!))
    }

    @MainActor func testShellEmbedsSourceWithCSP() throws {
        let handler = makeHandler()
        let r = get(handler, "/")
        XCTAssertEqual(r.status, 200)
        XCTAssertEqual(r.headers["Content-Type"], "text/html; charset=utf-8")
        let html = String(decoding: r.body, as: UTF8.self)
        XCTAssertTrue(html.contains("<script type=\"application/json\" id=\"inlay-source\">"))
        XCTAssertTrue(html.contains("# Hello \\u003c\\/script>\\u003cscript>alert(1)\\u003c\\/script>"), "every < is escaped inside the JSON embed")
        XCTAssertTrue(html.contains("\"baseURL\":\"mdview:\\/\\/test-doc\\/\"") || html.contains("\"baseURL\":\"mdview://test-doc/\""))
        XCTAssertTrue(html.contains("src=\"mdview://app/__inlay/assets/"), "the runtime comes from the app's own origin")
        XCTAssertFalse(html.contains("=\"/__inlay/"), "and nothing of it from the document's")
        XCTAssertTrue(html.contains("\"runtimeBaseURL\":\"mdview:\\/\\/app\\/__inlay\\/\"") || html.contains("\"runtimeBaseURL\":\"mdview://app/__inlay/\""))
        let csp = r.headers["Content-Security-Policy"] ?? ""
        XCTAssertTrue(csp.contains("connect-src 'none'"))
        XCTAssertTrue(csp.contains("script-src 'unsafe-inline' mdview://app mdview://test-doc https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com"))
        XCTAssertTrue(csp.contains("default-src 'none'"))
        XCTAssertTrue(csp.contains("frame-src 'none'"))
        XCTAssertTrue(csp.contains("img-src mdview://test-doc data: blob: https:"))
    }

    /// C3: `<!--` followed by `<script` inside a script element puts the HTML tokenizer into the
    /// double-escaped state, where the element's own closing tag no longer ends it. No `<` may be
    /// left in the embedded JSON, and the payload must still decode to the exact source.
    @MainActor func testTheEmbeddedSourceLeavesNoTagOpenerForTheTokenizer() throws {
        let text = try String(contentsOf: TestSupport.fixturesDir.appendingPathComponent("comment-opener-before-script.md"), encoding: .utf8)
        let opener = try XCTUnwrap(text.range(of: "<!--"))
        XCTAssertNotNil(text.range(of: "<script", range: opener.upperBound..<text.endIndex), "the fixture has a script tag after the comment opener")
        XCTAssertFalse(text.contains("-->"), "and never closes the comment")
        let html = String(decoding: get(makeHandler(source: text), "/").body, as: UTF8.self)
        let open = try XCTUnwrap(html.range(of: "<script type=\"application/json\" id=\"inlay-source\">"))
        let close = try XCTUnwrap(html.range(of: "</script>", range: open.upperBound..<html.endIndex))
        let json = String(html[open.upperBound..<close.lowerBound])
        XCTAssertFalse(json.contains("<"), "every < in the embedded JSON is escaped")
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        XCTAssertEqual(payload["text"] as? String, text, "the escaping is undone by the JSON parser")
    }

    /// The replacement must work on code units, not on what a string comparison calls a character:
    /// `<` followed by a combining mark (U+0338 makes it "not less than") is still a `<` to the tokenizer.
    @MainActor func testATagOpenerFollowedByACombiningMarkIsEscapedToo() throws {
        let text = "a <\u{0338}!-- b <\u{0338}script> c <\u{20D2}/script>\n"
        let html = String(decoding: get(makeHandler(source: text), "/").body, as: UTF8.self)
        let open = try XCTUnwrap(html.range(of: "<script type=\"application/json\" id=\"inlay-source\">"))
        let close = try XCTUnwrap(html.range(of: "</script>", options: .literal, range: open.upperBound..<html.endIndex))
        let json = String(html[open.upperBound..<close.lowerBound])
        XCTAssertFalse(json.unicodeScalars.contains("<"), "no U+003C is left in the embedded JSON")
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        XCTAssertEqual((payload["text"] as? String).map { Array($0.unicodeScalars) }, Array(text.unicodeScalars), "the text comes back scalar for scalar")
    }

    @MainActor func testUntrustedAndNetworkPolicies() {
        let untrusted = MDViewSchemeHandler.contentSecurityPolicy(docId: docId, trusted: false, allowNetwork: false, nonce: "abc")
        XCTAssertTrue(untrusted.contains("script-src 'nonce-abc' mdview://app;"), "our runtime, and no script beside the document")
        XCTAssertFalse(untrusted.contains("script-src 'unsafe-inline'"))
        let open = MDViewSchemeHandler.contentSecurityPolicy(docId: docId, trusted: true, allowNetwork: true)
        XCTAssertTrue(open.contains("connect-src https:"))
        XCTAssertTrue(open.contains("script-src 'unsafe-inline' mdview://app mdview://test-doc https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https:"))
        let handler = makeHandler(quarantined: true)
        let csp = get(handler, "/").headers["Content-Security-Policy"] ?? ""
        XCTAssertTrue(csp.contains("'nonce-"), "quarantined documents get the nonce-only policy")
        XCTAssertFalse(csp.contains("script-src 'unsafe-inline'"))
    }

    @MainActor func testRuntimeAssetsAreServedFromTheBundle() throws {
        let handler = makeHandler()
        let shell = String(decoding: get(handler, "/").body, as: UTF8.self)
        let regex = try NSRegularExpression(pattern: #"/__inlay/(assets/[A-Za-z0-9_.-]+\.js)"#)
        let match = regex.firstMatch(in: shell, range: NSRange(shell.startIndex..., in: shell))
        let assetPath = match.flatMap { Range($0.range(at: 1), in: shell) }.map { String(shell[$0]) }
        let path = try XCTUnwrap(assetPath)
        let r = get(handler, "/__inlay/\(path)", doc: "app")
        XCTAssertEqual(r.status, 200)
        XCTAssertEqual(r.headers["Content-Type"], "text/javascript; charset=utf-8")
        XCTAssertGreaterThan(r.body.count, 100)
        XCTAssertEqual(r.headers["Access-Control-Allow-Origin"], "mdview://test-doc", "the page has another origin and loads it as a module")
        XCTAssertEqual(get(handler, "/__inlay/\(path)").status, 404, "not on the document's origin")
        XCTAssertEqual(get(handler, "/__inlay/../index.html", doc: "app").status, 403)
        XCTAssertEqual(get(handler, "/__inlay/nope.js", doc: "app").status, 404)
        XCTAssertEqual(get(handler, "/gfm-basics.md", doc: "app").status, 404, "nothing of the document on the app's")
    }

    /// A page without its policy would be a way round it.
    @MainActor func testNoPageIsServedWithoutItsPolicy() {
        for role in [MDViewSchemeHandler.Role.read, .editor] {
            let handler = makeHandler(role: role)
            for path in ["", "/", "/index.html", "/__inlay/", "/__inlay/index.html", "/__inlay//index.html", "/__inlay/%69ndex.html", "/__inlay/index.HTML", "/__inlay/editor", "/__inlay/editor/", "/__inlay/editor/index.html", "/__inlay/editor//index.html", "/__inlay/editor/%69ndex.html", "/__inlay/editor/./index.html"] {
                let r = get(handler, path, doc: "app")
                if r.status == 200 { XCTAssertNotNil(r.headers["Content-Security-Policy"], "\(role) \(path)") }
            }
        }
    }

    /// The same text as in packages/editor/src/csp.test.ts.
    @MainActor func testTheEditorsPolicyNamesTheAppForEverythingThatRuns() {
        XCTAssertEqual(
            MDViewSchemeHandler.editorContentSecurityPolicy(docId: "doc"),
            "default-src 'none'; script-src mdview://app; style-src 'unsafe-inline' mdview://app; font-src mdview://app data:; img-src mdview://doc data: blob:; connect-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
        )
        let page = get(makeHandler(role: .editor), "/__inlay/editor/", doc: "app")
        XCTAssertEqual(page.status, 200)
        XCTAssertNil(page.headers["Access-Control-Allow-Origin"])
    }

    @MainActor func testDocumentFolderFilesAndTraversal() {
        let handler = makeHandler()
        let ok = get(handler, "/assets/sample.svg")
        XCTAssertEqual(ok.status, 200)
        XCTAssertEqual(ok.headers["Content-Type"], "image/svg+xml")
        XCTAssertEqual(get(handler, "/gfm-basics.md").status, 200)
        XCTAssertEqual(get(handler, "/../package.json").status, 403)
        XCTAssertEqual(get(handler, "/..%2F..%2Fpackage.json").status, 403)
        XCTAssertEqual(get(handler, "/assets/%2e%2e/%2e%2e/package.json").status, 403)
        XCTAssertEqual(get(handler, "/does-not-exist.png").status, 404)
        XCTAssertEqual(get(handler, "/assets").status, 404, "directories are not listed")
    }

    @MainActor func testUnknownDocumentAndBadRequests() {
        let handler = makeHandler()
        XCTAssertEqual(get(handler, "/", doc: "nobody").status, 404)
        XCTAssertEqual(handler.respond(to: URLRequest(url: URL(string: "https://example.com/")!)).status, 400)
    }
}
