// SPDX-License-Identifier: Apache-2.0
import AppKit

/// Asks the editors for their last words before Quit goes on (ADR-0061). The newest typing is only in
/// the page for up to half a second (its debounce plus the mirror's), and Quit does not wait for it.
@MainActor
enum LastWords {
    /// A pull gives up after three seconds by itself; this also covers a save that never calls back.
    static var patience: TimeInterval = 8

    /// Tells the user which documents could not be asked. Replaced by tests.
    static var warn: ([String]) -> Void = { names in
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Saved from the last known content"
        alert.informativeText = "The editor of \(names.joined(separator: ", ")) did not answer, so anything typed in the last moments may be missing from the file."
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    /// Pulls every document's live text (and with `save` writes those that turn out edited), warns about
    /// editors that did not answer, then calls `then` exactly once with the error of a failed write.
    ///
    /// AppKit runs the event loop meanwhile. If Quit was asked for from inside a main-queue block, that
    /// queue stands still and the task never runs; the run-loop timer does, and Quit goes on without it.
    static func ask(_ documents: [MarkdownDocument], save: Bool, then: @escaping (Error?) -> Void) {
        let goOn = Once(then)
        let limit = Timer(timeInterval: patience, repeats: false) { _ in
            MainActor.assumeIsolated { goOn.call(nil) }
        }
        RunLoop.main.add(limit, forMode: .common)
        RunLoop.main.add(limit, forMode: .modalPanel)
        Task { @MainActor in
            let answers = documents.map { document in Task { @MainActor in await document.saveLastWords(write: save) } }
            var failure: Error?
            for answer in answers { if let error = await answer.value { failure = error } }
            guard !goOn.isDone else { return }
            limit.invalidate()
            let silent = documents.filter(\.hasUncheckedChange).map(\.displayName!)
            if !silent.isEmpty { warn(silent) }
            goOn.call(failure)
        }
    }

    @MainActor private final class Once {
        private var action: ((Error?) -> Void)?
        init(_ action: @escaping (Error?) -> Void) { self.action = action }
        var isDone: Bool { action == nil }
        func call(_ error: Error?) {
            let action = action
            self.action = nil
            action?(error)
        }
    }
}

/// With an edited document open, Quit begins here: AppKit reviews, then saves and closes every document,
/// and asks the application delegate only after that. The review may be postponed, so the editors are
/// asked first and AppKit saves what they answered.
final class DocumentController: NSDocumentController {
    override func reviewUnsavedDocuments(withAlertTitle title: String?, cancellable: Bool, delegate: Any?, didReviewAllSelector: Selector?, contextInfo: UnsafeMutableRawPointer?) {
        LastWords.ask(documents.compactMap { $0 as? MarkdownDocument }, save: false) { _ in
            super.reviewUnsavedDocuments(withAlertTitle: title, cancellable: cancellable, delegate: delegate, didReviewAllSelector: didReviewAllSelector, contextInfo: contextInfo)
        }
    }
}
