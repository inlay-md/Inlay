// SPDX-License-Identifier: Apache-2.0
import Foundation
@testable import Inlay
import WebKit
import XCTest

enum TestSupport {
    /// Repository root, derived from this source file's location.
    static var repoRoot: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // InlayTests
            .deletingLastPathComponent() // macos
            .deletingLastPathComponent() // apps
            .deletingLastPathComponent() // repo
    }

    static var fixturesDir: URL { repoRoot.appendingPathComponent("fixtures/md", isDirectory: true) }

    static func fixtureFiles() throws -> [URL] {
        try FileManager.default.contentsOfDirectory(at: fixturesDir, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "md" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    /// Makes the next windows open in `mode` for this test: the setting outranks the mode last used
    /// (ADR-0057), so both are set and both are put back.
    @MainActor
    static func openWindows(in mode: ViewMode, for test: XCTestCase) {
        // An app-modal alert would stop the whole run; tests about the warning set their own.
        LastWords.warn = { _ in }
        let defaults = UserDefaults.standard
        for (key, value) in [("live.inlay.settings", nil), (ViewMode.defaultsKey, mode.rawValue)] as [(String, String?)] {
            let before = defaults.object(forKey: key)
            test.addTeardownBlock { UserDefaults.standard.set(before, forKey: key) }
            defaults.set(value, forKey: key)
        }
    }

    /// Evaluates `script` every 100 ms until it returns a non-empty string (or the timeout passes).
    @MainActor
    static func poll(_ webView: WKWebView, _ script: String, timeout: TimeInterval = 10) async throws -> String {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if let value = try? await webView.evaluateJavaScript(script) as? String, !value.isEmpty {
                return value
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        return ""
    }

    /// Presses the mouse on the element, as AppKit delivers it to the view. A script's `click()` is not the user's.
    @MainActor
    static func click(_ selector: String, in webView: WKWebView, _ types: [NSEvent.EventType] = [.leftMouseDown, .leftMouseUp]) async throws {
        let place = try await poll(webView, "(() => { const e = document.querySelector(\(EditorWebView.jsString(selector))); if (!e) return ''; const b = e.getBoundingClientRect(); return b.width ? (b.left + Math.min(b.width / 2, 20)) + ',' + (b.top + b.height / 2) : '' })()")
        let xy = place.split(separator: ",").compactMap { Double($0) }
        guard xy.count == 2 else { return XCTFail("nothing to click: \(selector)") }
        let point = webView.convert(NSPoint(x: xy[0], y: webView.isFlipped ? xy[1] : webView.bounds.height - xy[1]), to: nil)
        for type in types {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: webView.window?.windowNumber ?? 0, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            switch type {
            case .leftMouseDown: webView.mouseDown(with: event)
            case .rightMouseDown: webView.rightMouseDown(with: event)
            case .rightMouseUp: webView.rightMouseUp(with: event)
            default: webView.mouseUp(with: event)
            }
        }
    }
}
