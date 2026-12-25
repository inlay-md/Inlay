// SPDX-License-Identifier: Apache-2.0
import AppKit

@main
final class AppDelegate: NSObject, NSApplicationDelegate {
    /// The inherited `main()` only calls `NSApplicationMain`, which takes the delegate from the main nib.
    /// There is no nib, so it is set here; NSApplication does not retain it.
    static func main() {
        let delegate = AppDelegate()
        NSApplication.shared.delegate = delegate
        withExtendedLifetime(delegate) { _ = NSApplicationMain(CommandLine.argc, CommandLine.unsafeArgv) }
    }

    private var acknowledgements: AcknowledgementsWindowController?
    /// The first document controller created becomes the shared one; AppKit creates its own while it
    /// finishes launching.
    private let documentController = DocumentController()
    /// Answers a postponed Quit; replaced by tests, which must not quit the test host.
    var replyToTerminate: (Bool) -> Void = { NSApp.reply(toApplicationShouldTerminate: $0) }

    func applicationWillFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = MainMenu.build(target: self)
    }

    func applicationShouldOpenUntitledFile(_ sender: NSApplication) -> Bool {
        true
    }

    /// Asked at Quit after AppKit has dealt with edited documents (`DocumentController`), or straight away
    /// when none looked edited. Then they are still open, an editor may hold typing native has not heard
    /// of, and AppKit does not look again: what turns up here is saved here.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let documents = NSDocumentController.shared.documents.compactMap { $0 as? MarkdownDocument }
        guard !documents.isEmpty else { return .terminateNow }
        LastWords.ask(documents, save: true) { [replyToTerminate] failure in
            // The text stays in its window and the document is edited now, so the next Quit reviews it.
            if let failure { NSApp.presentError(failure) }
            replyToTerminate(failure == nil)
        }
        return .terminateLater
    }

    @objc func showAcknowledgements(_ sender: Any?) {
        if acknowledgements == nil { acknowledgements = AcknowledgementsWindowController() }
        acknowledgements?.showWindow(sender)
    }

    @objc func openWebsite(_ sender: Any?) {
        if let url = URL(string: "https://inlay.live") { NSWorkspace.shared.open(url) }
    }
}
