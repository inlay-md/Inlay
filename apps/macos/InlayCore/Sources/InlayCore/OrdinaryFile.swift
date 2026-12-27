// SPDX-License-Identifier: Apache-2.0
import Foundation

/// Reads files a document names: ordinary ones only, and finding out what lies there does not wait.
public enum OrdinaryFile {
    /// Larger files are refused: they are read whole, into memory and while the window waits (ADR-0074).
    public static let sizeLimit = 256 * 1024 * 1024

    /// The bytes of the ordinary file at `url`; links are followed.
    public static func data(at url: URL, limit: Int = sizeLimit) throws -> Data {
        let (descriptor, reason) = url.withUnsafeFileSystemRepresentation { path -> (Int32, Int32) in
            guard let path else { return (-1, EINVAL) }
            let descriptor = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY)
            return (descriptor, descriptor < 0 ? errno : 0)
        }
        guard descriptor >= 0 else {
            let code: CocoaError.Code = reason == ENOENT ? .fileReadNoSuchFile : [EACCES, EPERM].contains(reason) ? .fileReadNoPermission : .fileReadUnknown
            throw CocoaError(code, userInfo: [NSURLErrorKey: url])
        }
        defer { close(descriptor) }
        var status = stat()
        guard fstat(descriptor, &status) == 0, status.st_mode & S_IFMT == S_IFREG,
              fcntl(descriptor, F_SETFL, 0) == 0 // an ordinary file is read as ever
        else { throw CocoaError(.fileReadUnknown, userInfo: [NSURLErrorKey: url]) }
        let tooLarge = CocoaError(.fileReadTooLarge, userInfo: [NSURLErrorKey: url])
        guard status.st_size <= limit else { throw tooLarge }
        // The size is from before; a file that grows meanwhile stops at the limit as well.
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: false)
        var data = Data(), next = Int(status.st_size) + 1
        while let part = try handle.read(upToCount: next), !part.isEmpty {
            if data.isEmpty { data = part } else { data.append(part) }
            guard data.count <= limit else { throw tooLarge }
            next = 1 << 16
        }
        return data
    }

    /// Whether a pipe, a socket or a device lies at `url`: whoever opens it may wait without end.
    public static func isSpecial(_ url: URL) -> Bool {
        var status = stat()
        let found = url.withUnsafeFileSystemRepresentation { path in path.map { stat($0, &status) } ?? -1 }
        return found == 0 && ![S_IFREG, S_IFDIR].contains(status.st_mode & S_IFMT)
    }
}
