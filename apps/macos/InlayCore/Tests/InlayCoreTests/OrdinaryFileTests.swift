// SPDX-License-Identifier: Apache-2.0
import InlayCore
import XCTest

final class OrdinaryFileTests: XCTestCase {
    func testOnlyAnOrdinaryFileIsRead() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("inlay-ordinary-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("file"), pipe = dir.appendingPathComponent("pipe"), link = dir.appendingPathComponent("link"), missing = dir.appendingPathComponent("missing")
        try Data("text".utf8).write(to: file)
        XCTAssertEqual(mkfifo(pipe.path, 0o600), 0)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)

        XCTAssertEqual(try OrdinaryFile.data(at: file), Data("text".utf8))
        XCTAssertEqual(try OrdinaryFile.data(at: link), Data("text".utf8))
        for url in [pipe, dir, missing, URL(fileURLWithPath: "/dev/zero")] {
            XCTAssertThrowsError(try OrdinaryFile.data(at: url), url.lastPathComponent)
        }
        // The limit itself is allowed.
        XCTAssertEqual(try OrdinaryFile.data(at: file, limit: 4), Data("text".utf8))
        XCTAssertThrowsError(try OrdinaryFile.data(at: file, limit: 3)) { XCTAssertEqual(($0 as? CocoaError)?.code, .fileReadTooLarge) }
        XCTAssertTrue(OrdinaryFile.isSpecial(pipe))
        XCTAssertTrue(OrdinaryFile.isSpecial(URL(fileURLWithPath: "/dev/zero")))
        for url in [file, link, dir, missing] { XCTAssertFalse(OrdinaryFile.isSpecial(url), url.lastPathComponent) }
    }
}
