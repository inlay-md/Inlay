// SPDX-License-Identifier: Apache-2.0
import Foundation

/// Remembers what the user allowed (ADR-0007). Trust is for a content: it is kept with the file's real path
/// and mark, but holds only for the bytes the user trusted or saved since, because every file of one
/// downloaded archive has the same mark (S7, ADR-0065). Allow Network is for a file: an ordinary document
/// changes all the time, so it is kept for the path and the file that lay there. Nothing is written to the
/// document itself.
final class TrustStore {
    static let shared = TrustStore(defaults: .standard)

    private let defaults: UserDefaults
    /// Path and mark to the fingerprint of the content. Entries of earlier versions, without a content, lie
    /// under another key and count for nothing.
    private let trustedKey = "live.inlay.trustedContent"
    /// Path to the identity of the file.
    private let networkKey = "live.inlay.networkAllowedFiles"

    init(defaults: UserDefaults) {
        self.defaults = defaults
    }

    private static func key(path: String, quarantineValue: String?) -> String {
        "\(path)\u{0}\(quarantineValue ?? "")"
    }

    func isTrusted(path: String, quarantineValue: String?, content: Data) -> Bool {
        guard let trusted = entries(trustedKey)[Self.key(path: path, quarantineValue: quarantineValue)] else { return false }
        return trusted == DiskFile.fingerprint(content)
    }

    func trust(path: String, quarantineValue: String?, content: Data) {
        change(trustedKey) { $0[Self.key(path: path, quarantineValue: quarantineValue)] = DiskFile.fingerprint(content) }
    }

    /// Whatever content it was given for.
    func revokeTrust(path: String, quarantineValue: String?) {
        change(trustedKey) { $0[Self.key(path: path, quarantineValue: quarantineValue)] = nil }
    }

    func allowsNetwork(path: String, file: String?) -> Bool {
        guard let file else { return false }
        return entries(networkKey)[path] == file
    }

    func allowNetwork(path: String, file: String) {
        change(networkKey) { $0[path] = file }
    }

    func forbidNetwork(path: String) {
        change(networkKey) { $0[path] = nil }
    }

    private func entries(_ key: String) -> [String: String] {
        defaults.dictionary(forKey: key) as? [String: String] ?? [:]
    }

    private func change(_ key: String, _ change: (inout [String: String]) -> Void) {
        let before = entries(key)
        var after = before
        change(&after)
        if after != before { defaults.set(after, forKey: key) }
    }
}

nonisolated enum Quarantine {
    static let attribute = "com.apple.quarantine"

    /// The raw quarantine attribute value (agent, timestamp, origin), or nil when absent.
    static func value(of url: URL) -> String? {
        url.withUnsafeFileSystemRepresentation { path in
            path.flatMap { path in value { getxattr(path, attribute, $0, $1, 0, 0) } }
        }
    }

    /// `read` fills the buffer it is given and returns the length, as `getxattr` and `fgetxattr` do. Nil only
    /// when there is no mark. One that cannot be read counts as a mark: no error may turn scripts on.
    static func value(_ read: (UnsafeMutableRawPointer?, Int) -> Int) -> String? {
        for _ in 0..<5 {
            let length = read(nil, 0)
            if length < 0 { return [ENOATTR, ENOTSUP].contains(errno) ? nil : unreadable }
            var buffer = [UInt8](repeating: 0, count: length)
            let count = read(&buffer, length)
            if count >= 0 { return String(decoding: buffer.prefix(count), as: UTF8.self) }
            // It grew or went between the two calls: once more.
            guard errno == ERANGE || errno == ENOATTR else { return unreadable }
        }
        return unreadable
    }

    static let unreadable = "0081;00000000;unreadable;"

    /// A value of the usual form (flags, time in hex, agent, id), for a file Inlay itself has doubts about.
    static func newValue() -> String {
        "0081;\(String(Int(Date().timeIntervalSince1970), radix: 16));Inlay;\(UUID().uuidString)"
    }

    /// Marks a file as quarantined, as a browser does with a download. Without `throughLinks` a link that
    /// lies at the path by now leads nowhere.
    @discardableResult
    static func setQuarantine(_ url: URL, value: String, throughLinks: Bool = true) -> Bool {
        url.withUnsafeFileSystemRepresentation { path in
            guard let path else { return false }
            return setxattr(path, attribute, value, value.utf8.count, 0, throughLinks ? 0 : XATTR_NOFOLLOW) == 0
        }
    }
}
