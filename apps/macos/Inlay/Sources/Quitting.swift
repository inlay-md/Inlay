// SPDX-License-Identifier: Apache-2.0
import AppKit

/// The newest typing is only in the page for up to half a second (its debounce plus the mirror's), and
/// AppKit's Quit saves what native holds. So before Quit begins, every editor is asked (ADR-0063).
///
/// It has to be here, before AppKit's own steps: with an edited document open AppKit saves and closes
/// everything before it asks the application delegate, and while one of its steps is postponed a second
/// ⌘Q quits at once without saving. Asked here, a second ⌘Q is simply ignored.
final class InlayApplication: NSApplication {
    private var isAsking = false
    /// From the user's Quit on. AppKit does not say when the user cancels it, so it counts as over once
    /// none of its questions is open: see `isBusyQuitting`.
    private var isQuitting = false

    /// Whether a sheet of a Quit is open, or may come at any moment, in whatever window.
    var isBusyQuitting: Bool {
        if isQuitting, !isAsking, modalWindow == nil, !windows.contains(where: { $0.attachedSheet != nil }) { isQuitting = false }
        return isQuitting
    }
    /// AppKit's Quit; replaced by tests, which must not quit the test host.
    lazy var proceed: (Any?) -> Void = { [unowned self] sender in quit(sender) }

    override func terminate(_ sender: Any?) {
        guard !isAsking else { return }
        let documents = NSDocumentController.shared.documents.compactMap { $0 as? MarkdownDocument }
        guard !documents.isEmpty else { return proceed(sender) }
        isAsking = true
        isQuitting = true
        // A document's question must not hold up Quit, and a page may ask in a loop. Should the user cancel,
        // the document may ask again once they are back at it.
        for case let controller as DocumentWindowController in documents.flatMap(\.windowControllers) {
            controller.readView.dialogs.pause()
            controller.readView.linkQuestions.pause()
            controller.readView.stopQuestion.pause()
        }
        Task { @MainActor in
            // All at once; each gives up by itself after `liveContentTimeout`. What turns out to be
            // edited is marked, and AppKit saves it or asks about it like any other edit.
            let answers = documents.map { document in Task { @MainActor in await document.answersBeforeQuit() } }
            var silent: [String] = []
            for (document, answer) in zip(documents, answers) where await !answer.value { silent.append(document.displayName) }
            if !silent.isEmpty { LastWords.warn(silent) }
            isAsking = false
            proceed(sender)
        }
    }

    private func quit(_ sender: Any?) { super.terminate(sender) }

    /// The Dock, a logout and AppleScript send a Quit event, for which AppKit saves the documents before
    /// it calls `terminate`. Handled here instead, it takes the same way as the menu.
    func handleQuitEvents() {
        NSAppleEventManager.shared().setEventHandler(
            self, andSelector: #selector(quitEvent(_:reply:)),
            forEventClass: AEEventClass(kCoreEventClass), andEventID: AEEventID(kAEQuitApplication)
        )
    }

    @objc private func quitEvent(_ event: NSAppleEventDescriptor, reply: NSAppleEventDescriptor) { terminate(nil) }
}

/// Says which documents were saved from the last text native had, when there is no window to say it in.
@MainActor
enum LastWords {
    /// Replaced by tests.
    static var warn: ([String]) -> Void = { names in
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Saved from the last known content"
        alert.informativeText = "The editor of \(names.joined(separator: ", ")) did not answer, so anything typed in the last moments may be missing from the file."
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }
}
