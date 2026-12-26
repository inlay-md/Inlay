// SPDX-License-Identifier: Apache-2.0
import CryptoKit
import Foundation

/// A file as it was at one moment: its bytes, its quarantine mark and which file it is, all taken from one
/// open file. Asked for one after the other by path, they could belong to two files when somebody swaps them
/// in between (S7, ADR-0065).
nonisolated struct DiskFile: Sendable {
    let data: Data
    let mark: String?
    let identity: String
    let modified: Date

    init(_ url: URL) throws {
        let descriptor = url.withUnsafeFileSystemRepresentation { path in path.map { open($0, O_RDONLY | O_CLOEXEC) } ?? -1 }
        // Closed here and not by a `FileHandle`, which may go as soon as it is used for the last time.
        defer { if descriptor >= 0 { close(descriptor) } }
        var status = stat()
        guard descriptor >= 0, fstat(descriptor, &status) == 0,
              let bytes = try? FileHandle(fileDescriptor: descriptor, closeOnDealloc: false).readToEnd() ?? Data()
        else {
            _ = try Data(contentsOf: url) // says what is wrong in words made for the user
            throw CocoaError(.fileReadUnknown, userInfo: [NSURLErrorKey: url])
        }
        data = bytes
        mark = Quarantine.value { fgetxattr(descriptor, Quarantine.attribute, $0, $1, 0, 0) }
        identity = Self.identity(of: status)
        // The date from before the bytes were read: if a write lands in between, NSDocument knows too old a
        // date and asks. Calculated as Foundation does it, because NSDocument compares to the last bit.
        let time = status.st_mtimespec
        modified = Date(timeIntervalSinceReferenceDate: Double(time.tv_sec) - Date.timeIntervalBetween1970AndReferenceDate + Double(time.tv_nsec) / 1_000_000_000)
    }

    /// Which file is at `url` now; nil when there is none.
    static func identity(at url: URL) -> String? {
        var status = stat()
        let found = url.withUnsafeFileSystemRepresentation { path in path.map { stat($0, &status) } ?? -1 }
        return found == 0 ? identity(of: status) : nil
    }

    /// The number of a deleted file is given out again, so the time the file was made belongs to it.
    private static func identity(of status: stat) -> String {
        "\(status.st_ino)-\(status.st_birthtimespec.tv_sec).\(status.st_birthtimespec.tv_nsec)"
    }

    static func fingerprint(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
