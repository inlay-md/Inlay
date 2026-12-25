// SPDX-License-Identifier: Apache-2.0
import Foundation

/// Watches a file for changes made by other processes (ADR-0013). NSFilePresenter
/// only reports coordinated writes, so a vnode DispatchSource covers editors that
/// write in place or save by renaming a temporary file over the original.
/// Events are debounced; the owner deduplicates by content.
///
/// While the file is missing its folder is watched instead, so nothing runs until an entry
/// appears there. Only when the folder is missing too is the path tried on a timer, with a
/// delay that doubles up to `maxRetryDelay` (ADR-0058).
@MainActor
final class FileWatcher {
    private static let firstRetryDelay: Duration = .milliseconds(150)
    private static let maxRetryDelay: Duration = .seconds(10)

    private let url: URL
    private let debounce: TimeInterval
    private let onChange: @MainActor () -> Void
    private var fileSource: DispatchSourceFileSystemObject?
    private var folderSource: DispatchSourceFileSystemObject?
    private var pending: Task<Void, Never>?
    private var retry: Task<Void, Never>?
    private var retryDelay = FileWatcher.firstRetryDelay
    /// How often the file was tried, for tests: a missing file must not be polled.
    private(set) var openAttempts = 0

    init(url: URL, debounce: TimeInterval = 0.25, onChange: @escaping @MainActor () -> Void) {
        self.url = url
        self.debounce = debounce
        self.onChange = onChange
        attach()
    }

    deinit {
        fileSource?.cancel()
        folderSource?.cancel()
    }

    func stop() {
        pending?.cancel()
        retry?.cancel()
        dropFileSource()
        dropFolderSource()
    }

    /// Watches the file if it is there, else its folder, else tries again later.
    private func attach() {
        if watchFile() { return }
        // The file may have been created between the failed open and the folder watch: look once more.
        if watchFolder() {
            _ = watchFile()
        } else {
            scheduleRetry()
        }
    }

    private func watchFile() -> Bool {
        openAttempts += 1
        guard let source = Self.source(for: url, events: [.write, .extend, .attrib, .rename, .delete, .revoke]) else { return false }
        source.setEventHandler { [weak self] in
            let events = source.data
            MainActor.assumeIsolated {
                guard let self else { return }
                self.changed()
                if !events.intersection([.rename, .delete, .revoke]).isEmpty {
                    // The inode went away (deleted, or replaced by an atomic save): find the path's new one.
                    self.dropFileSource()
                    self.attach()
                }
            }
        }
        dropFileSource()
        fileSource = source
        source.resume()
        dropFolderSource()
        retry?.cancel()
        retryDelay = Self.firstRetryDelay
        return true
    }

    private func watchFolder() -> Bool {
        if folderSource != nil { return true }
        guard let source = Self.source(for: url.deletingLastPathComponent(), events: [.write, .rename, .delete, .revoke]) else { return false }
        source.setEventHandler { [weak self] in
            let events = source.data
            MainActor.assumeIsolated {
                guard let self else { return }
                if !events.intersection([.rename, .delete, .revoke]).isEmpty { self.dropFolderSource() }
                self.reattach()
            }
        }
        folderSource = source
        source.resume()
        return true
    }

    /// Something happened around a missing file: if it is back, its content is news.
    private func reattach() {
        attach()
        if fileSource != nil { changed() }
    }

    private func scheduleRetry() {
        retry?.cancel()
        let delay = retryDelay
        retryDelay = min(delay * 2, Self.maxRetryDelay)
        retry = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            self.reattach()
        }
    }

    private static func source(for url: URL, events: DispatchSource.FileSystemEvent) -> DispatchSourceFileSystemObject? {
        let descriptor = open(url.path, O_EVTONLY)
        guard descriptor >= 0 else { return nil }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: descriptor, eventMask: events, queue: .main)
        source.setCancelHandler { close(descriptor) }
        return source
    }

    private func dropFileSource() {
        fileSource?.cancel()
        fileSource = nil
    }

    private func dropFolderSource() {
        folderSource?.cancel()
        folderSource = nil
    }

    private func changed() {
        pending?.cancel()
        let delay = debounce
        pending = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, !Task.isCancelled else { return }
            self.onChange()
        }
    }
}
