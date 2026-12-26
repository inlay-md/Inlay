// SPDX-License-Identifier: Apache-2.0
import Foundation
@testable import InlayCore
import XCTest

final class RenderEngineTests: XCTestCase {
    func testBundledEngineRendersMarkdown() throws {
        let engine = try RenderEngine.bundled()
        XCTAssertFalse(engine.version.isEmpty)
        let result = try engine.render("# Xin chào\n\nTiếng Việt 🙂 <b>x</b>\n\n```swift\nlet a = 1\n```\n")
        XCTAssertEqual(result.meta.title, "Xin chào")
        XCTAssertEqual(result.meta.lineCount, 8)
        XCTAssertTrue(result.html.contains("<h1 data-source-line=\"1-1\">Xin chào</h1>"))
        XCTAssertTrue(result.html.contains("Tiếng Việt 🙂 <b>x</b>"))
        XCTAssertTrue(result.html.contains("class=\"shiki"), "code is highlighted synchronously in the JSC build")
        XCTAssertFalse(result.meta.hasScripts)
        XCTAssertEqual(result.meta.codeLanguages, ["swift"])
    }

    func testOptionsReachTheBundle() throws {
        let engine = try RenderEngine.bundled()
        var options = RenderOptions()
        options.mode = .static
        let result = try engine.render("<script>1</script>\n\n<div onclick=\"x()\">ok</div>\n", options: options)
        XCTAssertFalse(result.html.contains("<script"), "static mode strips scripts")
        XCTAssertTrue(result.html.contains("inlay-script-placeholder"))
        XCTAssertFalse(result.html.contains("onclick"))
        XCTAssertTrue(result.meta.hasScripts)
        let full = try engine.render("<script>1</script>\n")
        XCTAssertTrue(full.html.contains("<script>1</script>"))
    }

    private static let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../..").standardizedFileURL

    /// What Node renders, from the snapshots of md-render: file, mode and HTML. Vitest escapes for a template
    /// literal and writes every line ending as a line feed. The long fixture has only a hash there.
    private func snapshots() throws -> [(file: String, mode: RenderMode, html: String)] {
        let url = Self.repository.appendingPathComponent("packages/md-render/src/__snapshots__/snapshots.test.ts.snap")
        let start = "exports[`fixture snapshots > ", html = " 1`] = `\n\"", end = "\"\n`;"
        return try String(contentsOf: url, encoding: .utf8).components(separatedBy: start).dropFirst().compactMap { block in
            guard let open = block.range(of: html), let close = block.range(of: end, range: open.upperBound..<block.endIndex) else { return nil }
            let name = block[..<open.lowerBound].components(separatedBy: " [") // "file.md [mode]"
            guard name.count == 2, let mode = RenderMode(rawValue: String(name[1].dropLast())), block[open.upperBound] == "<" else { return nil }
            let text = block[open.upperBound..<close.lowerBound].replacingOccurrences(of: #"\\([\\`$])"#, with: "$1", options: .regularExpression)
            return (name[0], mode, text)
        }
    }

    /// Where the engine's output is not Node's.
    private func differences(_ engine: RenderEngine, in snapshots: [(file: String, mode: RenderMode, html: String)]) throws -> [String] {
        try snapshots.compactMap { file, mode, expected in
            var text = String(decoding: try Data(contentsOf: Self.repository.appendingPathComponent("fixtures/md/\(file)")), as: UTF8.self)
            if text.unicodeScalars.first == "\u{FEFF}" { text.unicodeScalars.removeFirst() }
            var options = RenderOptions()
            options.mode = mode
            options.vendorBaseURL = "mdview://doc/__inlay/vendor/"
            let html = try engine.render(text, options: options).html.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            guard html != expected else { return nil }
            let same = html.commonPrefix(with: expected).count
            return "\(file) [\(mode.rawValue)] at \(same): \(html.dropFirst(same).prefix(60)) instead of \(expected.dropFirst(same).prefix(60))"
        }
    }

    /// Everything else runs the bundle in Node. What the JavaScriptCore of this macOS does otherwise shows
    /// here only, and not as an error: an expression it does not know leaves code without its colours.
    func testTheSystemsEngineRendersWhatNodeDoes() throws {
        let expected = try snapshots()
        XCTAssertGreaterThan(expected.count, 90)
        XCTAssertEqual(try differences(RenderEngine.bundled(), in: expected), [])
    }

    /// The test above would notice. (Only the grammars' expressions ask for the flag `d`.)
    func testAnEngineThatKnowsLessIsNoticed() throws {
        let bundle = Self.repository.appendingPathComponent("apps/macos/InlayCore/Sources/InlayCore/Resources/md-render.jsc.js")
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("no-lookbehind-\(UUID().uuidString).js")
        defer { try? FileManager.default.removeItem(at: url) }
        let less = """
        RegExp = new Proxy(RegExp, { construct(target, args, self) {
          if (String(args[1]).includes('d') && String(args[0]).includes('(?<=')) throw new SyntaxError('no lookbehind');
          return Reflect.construct(target, args, self);
        } });

        """
        try Data((less + String(contentsOf: bundle, encoding: .utf8)).utf8).write(to: url)
        let highlighting = try snapshots().filter { $0.file == "highlighting.md" }
        XCTAssertEqual(highlighting.count, 3)
        XCTAssertEqual(try differences(RenderEngine(bundleURL: url), in: highlighting).count, 3)
    }

    func testEmptyDocument() throws {
        let result = try RenderEngine.bundled().render("")
        XCTAssertEqual(result.meta.lineCount, 0)
        XCTAssertNil(result.meta.title)
    }

    func testEngineIsReusableAcrossThreads() throws {
        let engine = try RenderEngine.bundled()
        let group = DispatchGroup()
        let lock = NSLock()
        var failures = 0
        for i in 0..<16 {
            group.enter()
            DispatchQueue.global().async {
                defer { group.leave() }
                do {
                    let r = try engine.render("# Title \(i)")
                    if r.meta.title != "Title \(i)" { lock.lock(); failures += 1; lock.unlock() }
                } catch {
                    lock.lock(); failures += 1; lock.unlock()
                }
            }
        }
        group.wait()
        XCTAssertEqual(failures, 0)
    }

    func testBrokenBundleThrows() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("broken-\(UUID().uuidString).js")
        try Data("this is not javascript (".utf8).write(to: url)
        XCTAssertThrowsError(try RenderEngine(bundleURL: url))
        let noApi = FileManager.default.temporaryDirectory.appendingPathComponent("noapi-\(UUID().uuidString).js")
        try Data("var x = 1;".utf8).write(to: noApi)
        XCTAssertThrowsError(try RenderEngine(bundleURL: noApi))
    }
}
