// SPDX-License-Identifier: Apache-2.0
import AppKit

@main
final class AppDelegate: NSObject, NSApplicationDelegate {
    /// The inherited `main()` only calls `NSApplicationMain`, which takes the delegate from the main nib.
    /// There is no nib, so it is set here; NSApplication does not retain it.
    static func main() {
        let delegate = AppDelegate()
        let app = InlayApplication.shared // the first one created is the application
        app.delegate = delegate
        withExtendedLifetime(delegate) { _ = NSApplicationMain(CommandLine.argc, CommandLine.unsafeArgv) }
    }

    private var acknowledgements: AcknowledgementsWindowController?

    func applicationWillFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = MainMenu.build(target: self)
        (NSApp as? InlayApplication)?.handleQuitEvents()
    }

    func applicationShouldOpenUntitledFile(_ sender: NSApplication) -> Bool {
        true
    }

    @objc func showAcknowledgements(_ sender: Any?) {
        if acknowledgements == nil { acknowledgements = AcknowledgementsWindowController() }
        acknowledgements?.showWindow(sender)
    }

    @objc func openWebsite(_ sender: Any?) {
        if let url = URL(string: "https://inlay.live") { NSWorkspace.shared.open(url) }
    }
}
