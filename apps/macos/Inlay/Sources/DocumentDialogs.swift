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
    /// The last question was taken back, by `dismiss`: nobody answered it.
    private(set) var wasDismissed = false

    init(canBeStopped: Bool = true) { self.canBeStopped = canBeStopped }

    /// A page may ask in a loop. One that gets no sheet waits this long, so that it cannot keep the app busy.
    private static let pause = Duration.milliseconds(100)
    /// More would push the buttons off the screen.
    private static let longest = 1000, mostLines = 15

    /// Whether a question would show now.
    func canAsk(on view: NSView) -> Bool {
        guard !isSilenced, !isPaused, ProcessInfo.processInfo.systemUptime - declined >= patience, current == nil, let window = view.window else { return false }
        return window.isVisible && window.attachedSheet == nil && !view.isHiddenOrHasHiddenAncestor
    }

    /// The OK button's answer, with the text of the field if there is one; nil for Cancel and for no sheet.
    func ask(_ message: String, on view: NSView, title: String? = nil, ok: String = "OK", canCancel: Bool = false, field: String? = nil) async -> String? {
        wasDismissed = false
        guard canAsk(on: view), let window = view.window else {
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
        let keys = canBeStopped ? nil : Self.dropEarlierKeys(for: alert.window)
        let answer = await alert.beginSheetModal(for: window)
        keys.map(NSEvent.removeMonitor)
        NotificationCenter.default.removeObserver(closing)
        current = nil
        if canBeStopped, alert.suppressionButton?.state == .on { isSilenced = true }
        if !canBeStopped, answer == .alertSecondButtonReturn { declined = ProcessInfo.processInfo.systemUptime }
        return answer == .alertFirstButtonReturn ? input?.stringValue ?? "" : nil
    }

    /// The app's own question must be answered by a key pressed for it. WebKit gives a key back that the page
    /// made nothing of, at a time the page decides, and AppKit hands it to whatever has the keyboard by then;
    /// and a key held since before repeats.
    private static func dropEarlierKeys(for sheet: NSWindow) -> Any? {
        let opened = ProcessInfo.processInfo.systemUptime
        return NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak sheet] event in
            nonisolated(unsafe) let event = event
            let isDropped = MainActor.assumeIsolated { sheet.map { isEarlier(event, than: opened, for: $0, keyWindow: NSApp.keyWindow) } ?? false }
            return isDropped ? nil : event
        }
    }

    /// Return, Enter, Space and Escape: what presses a button.
    private static let answeringKeys: Set<UInt16> = [36, 76, 49, 53]

    /// The key that comes back names the document's window, and goes to the key window all the same. Shortcuts
    /// with Command pass: a Quit that WebKit gives back is still the user's.
    static func isEarlier(_ event: NSEvent, than opened: TimeInterval, for sheet: NSWindow, keyWindow: NSWindow?) -> Bool {
        guard event.window === sheet || keyWindow === sheet, !event.modifierFlags.contains(.command) else { return false }
        return event.timestamp <= opened || event.isARepeat && answeringKeys.contains(event.keyCode)
    }

    /// Answers the sheet that is open for the user, who did not: its page goes away.
    func dismiss() {
        guard let sheet = current?.window, let window = sheet.sheetParent else { return }
        wasDismissed = true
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
