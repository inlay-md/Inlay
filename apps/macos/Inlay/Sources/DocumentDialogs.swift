// SPDX-License-Identifier: Apache-2.0
import AppKit

/// What a document's `alert`, `confirm` and `prompt` show: a sheet on the document's own window, so the
/// other windows and the menus stay usable (S6, ADR-0044). From the second one on the user can stop them,
/// for as long as the document is open. WebKit holds the page until it has its answer.
@MainActor
final class DocumentDialogs {
    /// False for the app's own question about a link: stopping it would turn off the links. A Cancel gives
    /// some peace instead.
    private let canBeStopped: Bool
    var patience: TimeInterval = 5
    private var declined = -TimeInterval.infinity
    private var shown = 0
    private var isSilenced = false
    private var isPaused = false
    private var current: NSAlert?

    init(canBeStopped: Bool = true) { self.canBeStopped = canBeStopped }

    /// A page may ask in a loop. One that gets no sheet waits this long, so that it cannot keep the app busy.
    private static let pause = Duration.milliseconds(100)
    /// More would push the buttons off the screen.
    private static let longest = 1000, mostLines = 15

    /// The OK button's answer, with the text of the field if there is one; nil for Cancel and for no sheet.
    func ask(_ message: String, on view: NSView, title: String? = nil, ok: String = "OK", canCancel: Bool = false, field: String? = nil) async -> String? {
        guard !isSilenced, !isPaused, ProcessInfo.processInfo.systemUptime - declined >= patience, current == nil, let window = view.window, window.isVisible, window.attachedSheet == nil, !view.isHiddenOrHasHiddenAncestor else {
            try? await Task.sleep(for: Self.pause)
            return nil
        }
        shown += 1
        let alert = NSAlert()
        alert.messageText = title ?? "“\(window.title)” says:"
        alert.informativeText = Self.shortened(message)
        alert.addButton(withTitle: ok)
        if canCancel { alert.addButton(withTitle: "Cancel") }
        var input: NSTextField?
        if let field {
            let text = NSTextField(string: Self.shortened(field))
            text.frame = NSRect(x: 0, y: 0, width: 260, height: 24)
            alert.accessoryView = text
            alert.window.initialFirstResponder = text
            input = text
        }
        if canBeStopped, shown > 1 {
            alert.showsSuppressionButton = true
            alert.suppressionButton?.title = "Don’t show more messages from this document"
        }
        // A document must not be able to hold up Quit.
        alert.window.preventsApplicationTerminationWhenModal = false
        current = alert
        let closing = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: nil) { [weak self] _ in
            MainActor.assumeIsolated { self?.dismiss() }
        }
        let answer = await alert.beginSheetModal(for: window)
        NotificationCenter.default.removeObserver(closing)
        current = nil
        if canBeStopped, alert.suppressionButton?.state == .on { isSilenced = true }
        if !canBeStopped, answer == .alertSecondButtonReturn { declined = ProcessInfo.processInfo.systemUptime }
        return answer == .alertFirstButtonReturn ? input?.stringValue ?? "" : nil
    }

    /// Answers the sheet that is open for the user, who did not: its page goes away.
    func dismiss() {
        guard let sheet = current?.window, let window = sheet.sheetParent else { return }
        window.endSheet(sheet, returnCode: .abort)
    }

    /// No sheet, and none that is still open, until the user is back at the document. The app's own question
    /// only keeps its quiet time: a user of VoiceOver comes back without an event.
    func pause() {
        if canBeStopped { isPaused = true } else { declined = ProcessInfo.processInfo.systemUptime }
        dismiss()
    }

    func resume() { isPaused = false }

    /// Counted in code points: one letter can carry any number of marks.
    static func shortened(_ message: String) -> String {
        let start = String(String.UnicodeScalarView(message.unicodeScalars.prefix(longest)))
        let lines = start.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        let isCut = lines.count > mostLines || message.unicodeScalars.dropFirst(longest).first != nil
        return lines.prefix(mostLines).joined(separator: "\n") + (isCut ? "…" : "")
    }
}
