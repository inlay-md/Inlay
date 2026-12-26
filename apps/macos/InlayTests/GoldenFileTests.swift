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
