// SPDX-License-Identifier: Apache-2.0
import Foundation

/// Watches a file for changes made by other processes (ADR-0013). NSFilePresenter
/// only reports coordinated writes, so a vnode DispatchSource covers editors that
/// write in place or save by renaming a temporary file over the original.
/// Events are debounced; the owner deduplicates by content.
///
/// While the file is missing its folder is watched, so its return is noticed at once, and the path
/// is tried on a timer whose delay doubles up to `maxRetryDelay`. The timer is needed because a
/// vnode watch follows the folder it opened, not the path: a folder that was moved aside and
/// replaced, or is gone, sends nothing (ADR-0058). For the same reason a present file is compared
/// with its path every `checkInterval`: when another file is there, that one is watched from then
/// on. When nothing is there the file only moved, and NSDocument decides whether to follow it; it
/// does so exactly when its old path is empty, so the two never pull in different directions.
@MainActor
final class FileWatcher {
    private static let firstRetryDelay: Duration = .milliseconds(150)
    private static let maxRetryDelay: Duration = .seconds(10)

    private let url: URL
    private let debounce: TimeInterval
    private let checkInterval: Duration
    private let isCurrent: @MainActor (Int32, URL) -> Bool
    private let onChange: @MainActor () -> Void
    private var fileSource: DispatchSourceFileSystemObject?
    private var fileDescriptor: Int32 = -1
    private var check: Task<Void, Never>?
    private var folderSource: DispatchSourceFileSystemObject?
    private var pending: Task<Void, Never>?
    private var retry: Task<Void, Never>?
    private var retryDelay = FileWatcher.firstRetryDelay
    /// How often the file was tried, for tests: a missing file must not be polled.
    private(set) var openAttempts = 0

    /// `isCurrent` is replaced by tests: some network volumes never report the same file id twice.
    init(url: URL, debounce: TimeInterval = 0.25, checkInterval: Duration = .seconds(10), isCurrent: @escaping @MainActor (Int32, URL) -> Bool = { FileWatcher.isCurrent($0, at: $1) }, onChange: @escaping @MainActor () -> Void) {
        self.url = url
        self.debounce = debounce
        self.checkInterval = checkInterval
        self.isCurrent = isCurrent
        self.onChange = onChange
        attach()
    }

    deinit {
        fileSource?.cancel()
        folderSource?.cancel()
        check?.cancel()
    }

    func stop() {
        pending?.cancel()
        retry?.cancel()
        dropFileSource()
        dropFolderSource()
    }

    /// Watches the file if it is there; else its folder, and tries again later.
    private func attach() {
        if watchFile() { return }
        // The file may have been created between the failed open and the folder watch: look once more.
        if watchFolder(), watchFile() { return }
        scheduleRetry()
    }

    private func watchFile() -> Bool {
        openAttempts += 1
        guard let (source, descriptor) = Self.source(for: url, events: [.write, .extend, .attrib, .rename, .delete, .revoke]) else { return false }
        source.setRegistrationHandler { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.fileSource === source else { return }
                if self.isCurrent(descriptor, self.url) {
                    self.retryDelay = Self.firstRetryDelay
                } else {
                    // Replaced between the open and this moment: no event will tell, so look again.
                    // Through the timer, whose delay keeps growing: some volumes never agree.
                    self.dropFileSource()
                    self.scheduleRetry()
                }
            }
        }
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
        fileDescriptor = descriptor
        source.resume()
        scheduleCheck()
        dropFolderSource()
        retry?.cancel()
        retry = nil
        return true
    }

    /// Watches the file the path names now if that is another one than the watched one. Also called
    /// when NSDocument reports a change, so a replacement is usually noticed long before the timer.
    func followPath() {
        guard fileSource != nil, FileManager.default.fileExists(atPath: url.path), !isCurrent(fileDescriptor, url) else { return }
        dropFileSource()
        reattach()
    }

    private func scheduleCheck() {
        check?.cancel()
        let interval = checkInterval
        check = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval, tolerance: interval / 4)
                guard let self, !Task.isCancelled else { return }
                self.followPath()
            }
        }
    }

    /// True when the folder is newly watched.
    private func watchFolder() -> Bool {
        guard folderSource == nil, let (source, _) = Self.source(for: url.deletingLastPathComponent(), events: [.write, .rename, .delete, .revoke])
        else { return false }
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

    /// Folder events do not restart the timer, or a busy folder would push it out for ever.
    private func scheduleRetry() {
        guard retry == nil else { return }
        let delay = retryDelay
        retryDelay = min(delay * 2, Self.maxRetryDelay)
        retry = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            self.retry = nil
            // The folder may have been replaced as well: watch the one the path names now.
            self.dropFolderSource()
            self.reattach()
        }
    }

    /// Whether the path still names the file that `descriptor` has open.
    static func isCurrent(_ descriptor: Int32, at url: URL) -> Bool {
        var opened = stat(), named = stat()
        return fstat(descriptor, &opened) == 0 && stat(url.path, &named) == 0
            && opened.st_dev == named.st_dev && opened.st_ino == named.st_ino
    }

    private static func source(for url: URL, events: DispatchSource.FileSystemEvent) -> (DispatchSourceFileSystemObject, Int32)? {
        // Without waiting: what lies there now may be a pipe, which opens only when somebody writes into it.
        let descriptor = open(url.path, O_EVTONLY | O_NONBLOCK | O_CLOEXEC)
        guard descriptor >= 0 else { return nil }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: descriptor, eventMask: events, queue: .main)
        source.setCancelHandler { close(descriptor) }
        return (source, descriptor)
    }

    private func dropFileSource() {
        check?.cancel()
        fileSource?.cancel()
        fileSource = nil
        fileDescriptor = -1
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
