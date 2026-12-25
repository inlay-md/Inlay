// SPDX-License-Identifier: Apache-2.0
import Foundation
@testable import InlayCore
import XCTest

final class PathGuardTests: XCTestCase {
    private var root: URL!
    private var outside: URL!

    override func setUpWithError() throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-pathguard-\(UUID().uuidString)")
        root = base.appendingPathComponent("doc")
        outside = base.appendingPathComponent("outside")
        try FileManager.default.createDirectory(at: root.appendingPathComponent("img"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        try Data("png".utf8).write(to: root.appendingPathComponent("img/a b.png"))
        try Data("secret".utf8).write(to: outside.appendingPathComponent("secret.txt"))
        try FileManager.default.createSymbolicLink(
            at: root.appendingPathComponent("escape"), withDestinationURL: outside)
        try FileManager.default.createSymbolicLink(
            at: root.appendingPathComponent("img/alias.png"), withDestinationURL: root.appendingPathComponent("img/a b.png"))
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root.deletingLastPathComponent())
    }

    func testResolvesFilesInsideRoot() {
        let g = PathGuard(root: root)
        XCTAssertEqual(g.resolve(percentEncoded: "img/a%20b.png")?.lastPathComponent, "a b.png")
        XCTAssertEqual(g.resolve("./img/../img/a b.png")?.lastPathComponent, "a b.png")
        XCTAssertEqual(g.resolve("img//a b.png")?.lastPathComponent, "a b.png")
        XCTAssertEqual(g.resolve("img/alias.png")?.lastPathComponent, "a b.png", "symlink inside root resolves to its target")
        XCTAssertNotNil(g.resolve("missing.png"), "non-existent paths inside the root resolve (handler answers 404)")
    }

    func testRejectsTraversalAndEscapes() {
        let g = PathGuard(root: root)
        for bad in [
            "../outside/secret.txt",
            "img/../../outside/secret.txt",
            "%2e%2e/outside/secret.txt",
            "..%2Foutside%2Fsecret.txt",
            "/etc/passwd",
            "\\etc\\passwd",
            "",
            ".",
            "img/..",
            "a\u{0}b",
            "escape/secret.txt",
            "escape",
        ] {
            XCTAssertNil(g.resolve(percentEncoded: bad), "should reject \(bad)")
            // As a plain path an encoded `..` is only an odd name inside the root; the rest is refused the same way.
            if !bad.contains("%") { XCTAssertNil(g.resolve(bad), "should reject the plain path \(bad)") }
        }
        let plain = g.resolve("%2e%2e/outside/secret.txt")
        XCTAssertEqual(plain?.path.hasPrefix(g.root.path + "/"), true, "an encoded .. does not climb: \(plain?.path ?? "nil")")
        XCTAssertNil(g.resolve(percentEncoded: "%252e%252e/%2e%2e/%2e%2e/outside/secret.txt"), "decoded once, then checked")
    }

    /// C8: a path that is already decoded must not be decoded again.
    func testAPlainPathMayContainALiteralPercentSign() throws {
        try Data("a".utf8).write(to: root.appendingPathComponent("100% done.txt"))
        try Data("b".utf8).write(to: root.appendingPathComponent("a%20b.txt"))
        let g = PathGuard(root: root)
        XCTAssertEqual(g.resolve("100% done.txt")?.lastPathComponent, "100% done.txt")
        XCTAssertEqual(g.resolve("a%20b.txt")?.lastPathComponent, "a%20b.txt")
    }

    func testRootIsStandardized() {
        let g = PathGuard(root: URL(fileURLWithPath: root.path + "/./img/.."))
        XCTAssertEqual(g.root.path, root.resolvingSymlinksInPath().path)
    }
}
