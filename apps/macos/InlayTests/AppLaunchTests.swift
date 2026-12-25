// SPDX-License-Identifier: Apache-2.0
@testable import Inlay
import XCTest

/// The test host is the app, launched like the app: what start-up should have set up must be there.
final class AppLaunchTests: XCTestCase {
    @MainActor func testTheAppRunsWithItsDelegateAndItsMenu() throws {
        XCTAssertTrue(NSApp is InlayApplication, "\(Swift.type(of: NSApp!))")
        XCTAssertTrue(NSApp.delegate is AppDelegate, "\(String(describing: NSApp.delegate))")
        let menu = try XCTUnwrap(NSApp.mainMenu)
        let titles = menu.items.compactMap(\.submenu?.title)
        for title in ["File", "Edit", "View"] { XCTAssertTrue(titles.contains(title), "\(titles)") }
        func item(_ action: Selector, in menu: NSMenu) -> NSMenuItem? {
            menu.items.lazy.compactMap { $0.action == action ? $0 : $0.submenu.flatMap { item(action, in: $0) } }.first
        }
        XCTAssertEqual(item(#selector(NSDocument.save(_:)), in: menu)?.keyEquivalent, "s")
        XCTAssertEqual(item(#selector(NSApplication.terminate(_:)), in: menu)?.keyEquivalent, "q")
    }
}
