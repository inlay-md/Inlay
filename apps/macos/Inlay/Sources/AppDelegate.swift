// SPDX-License-Identifier: Apache-2.0
import AppKit

@main
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var acknowledgements: AcknowledgementsWindowController?
    /// Answers a postponed Quit; replaced by tests, which must not quit the test host.
    var replyToTerminate: (Bool) -> Void = { NSApp.reply(toApplicationShouldTerminate: $0) }

    func applicationWillFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = MainMenu.build(target: self)
    }

    func applicationShouldOpenUntitledFile(_ sender: NSApplication) -> Bool {
        true
    }

    /// How long Quit may wait for the editors. A pull gives up after three seconds by itself.
    private static let quitPatience: TimeInterval = 8
    /// True from the moment Quit is postponed until it is answered, once.
    private var quitIsPending = false

    private func answerQuit(_ quit: Bool) {
        guard quitIsPending else { return }
        quitIsPending = false
        replyToTerminate(quit)
    }

    /// AppKit saves the documents it knows to be edited before it asks here, and does not look again. An
    /// edit from the last moment is still in the editor, so every editor is asked once more (MH-36).
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let documents = NSDocumentController.shared.documents.compactMap { $0 as? MarkdownDocument }
        guard !documents.isEmpty else { return .terminateNow }
        quitIsPending = true
        // AppKit runs the event loop until the answer. If Quit was asked for from inside a main-queue
        // block, that queue stands still and the task below never runs; the timer does.
        let limit = Timer(timeInterval: Self.quitPatience, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.answerQuit(true) }
        }
        RunLoop.main.add(limit, forMode: .common)
        RunLoop.main.add(limit, forMode: .modalPanel)
        Task { @MainActor in
            let saves = documents.map { document in Task { @MainActor in await document.saveBeforeQuit() } }
            var failure: Error?
            for save in saves { if let error = await save.value { failure = error } }
            limit.invalidate()
            // The text stays in its window and the document is edited now, so the next Quit asks about it.
            if let failure, quitIsPending { NSApp.presentError(failure) }
            answerQuit(failure == nil)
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
