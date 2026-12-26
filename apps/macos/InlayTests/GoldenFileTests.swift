// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import XCTest

/// The policies and the embedding exist twice, in Swift for the app and in TypeScript for the preview
/// servers that Playwright drives (S9, MH-18). One file for each says what both must produce.
final class GoldenFileTests: XCTestCase {
    private func golden(_ name: String) throws -> [String: Any] {
        let url = TestSupport.repoRoot.appendingPathComponent("fixtures/golden/\(name).json")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    @MainActor func testThePolicies() throws {
        let headers = try XCTUnwrap(try golden("csp")["headers"] as? [String: String])
        func read(trusted: Bool, network: Bool) -> String {
            MDViewSchemeHandler.contentSecurityPolicy(docId: "doc", trusted: trusted, allowNetwork: network, nonce: "abc")
        }
        XCTAssertEqual(read(trusted: true, network: false), headers["read, trusted"])
        XCTAssertEqual(read(trusted: true, network: true), headers["read, trusted, network allowed"])
        XCTAssertEqual(read(trusted: false, network: false), headers["read, not trusted"])
        XCTAssertEqual(read(trusted: false, network: true), headers["read, not trusted"], "whatever was allowed before")
        XCTAssertEqual(MDViewSchemeHandler.editorContentSecurityPolicy(docId: "doc"), headers["editor"])
        XCTAssertEqual(headers.count, 4, "a policy nobody compares")
    }

    /// The names the runtime reads, and every type a page gets, by a document in a folder of its own.
    @MainActor func testTheFieldsAndTheServedTypes() throws {
        let types = try XCTUnwrap(try golden("served")["types"] as? [String: String]), fields = try XCTUnwrap(try golden("embedding")["fields"] as? [String])
        let dir = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("inlay-golden-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        for name in types.keys { try Data("x".utf8).write(to: dir.appendingPathComponent("a." + name)) }
        let file = dir.appendingPathComponent("doc.md")
        try Data("# Doc\n".utf8).write(to: file)
        let doc = MarkdownDocument()
        try doc.read(from: file, ofType: MarkdownDocument.markdownType)
        doc.fileURL = file
        doc.registerContext()
        defer { doc.close() }
        func get(_ path: String, _ role: MDViewSchemeHandler.Role) throws -> MDViewSchemeHandler.Response {
            MDViewSchemeHandler(docId: doc.docId, role: role).respond(to: URLRequest(url: try XCTUnwrap(URL(string: "mdview://\(doc.docId)/\(path)"))))
        }
        for (name, type) in types {
            XCTAssertEqual(try get("a." + name, .read).headers["Content-Type"], type, name)
            XCTAssertEqual(try get("a." + name, .editor).status == 200, type.hasPrefix("image/"), name)
        }
        let page = String(decoding: try get("", .read).body, as: UTF8.self)
        let start = try XCTUnwrap(page.range(of: "id=\"inlay-source\">")).upperBound
        let json = page[start...].prefix { $0 != "<" }
        let made = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        XCTAssertEqual(made.keys.sorted(), fields)
    }

    @MainActor func testTheEmbedding() throws {
        let cases = try XCTUnwrap(try golden("embedding")["cases"] as? [[String: Any]])
        XCTAssertGreaterThan(cases.count, 5)
        for one in cases {
            let payload = try XCTUnwrap(one["payload"] as? [String: Any]), html = try XCTUnwrap(one["html"] as? String)
            let made = try XCTUnwrap(MDViewSchemeHandler.embedding(of: payload))
            // By code units: string comparison takes a letter and its combining mark for one character.
            XCTAssertEqual(Array(made.utf16), Array(html.utf16), "\(one["name"] ?? ""): \(made)")
        }
    }
}
