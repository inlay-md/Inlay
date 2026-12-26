// SPDX-License-Identifier: Apache-2.0
import Foundation
import InlayCore
import WebKit

/// Serves one document to one webview (ADR-0002, ADR-0046). The app's own files and the document's files
/// have different origins:
///   `mdview://app/__inlay/editor/…`  the editor page and its files, to the editor only
///   `mdview://app/__inlay/…`         the Read view's runtime, to Read only
///   `mdview://<docId>/`              the Read view shell with the document source embedded, to Read only
///   `mdview://<docId>/<path>`        files inside the document's folder only (PathGuard): what a page shows
///                                    or runs, nothing hidden (ADR-0044); to the editor pictures only
/// A policy can therefore name the app without naming the folder, and a page that names another open
/// document gets nothing. Read responses carry the Content-Security-Policy from ADR-0007; the editor page
/// gets a stricter one (ADR-0029). The Read webview has no script message handlers, so this handler is the
/// only surface a document can reach, and it never exposes anything outside the document folder.
final class MDViewSchemeHandler: NSObject, WKURLSchemeHandler {
    /// Which page the webview shows.
    enum Role { case read, editor }

    static let scheme = "mdview"
    /// The host of the app's own files. Document ids are UUIDs, so none can be this.
    static let appHost = "app"
    static let appOrigin = "\(scheme)://\(appHost)"
    static let reservedPrefix = "/__inlay/"
    static let editorPrefix = "/__inlay/editor/"
    /// What `Host` calls `runtimeBaseURL`.
    static let runtimeBaseURL = appOrigin + reservedPrefix
    static let cdnAllowlist = "https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com"

    /// Lower case for the origin a page reports; `MarkdownDocument.docId` is lower case already.
    static func origin(of docId: String) -> String { "\(scheme)://\(docId.lowercased())" }

    let docId: String
    let role: Role
    private let registry: MDViewRegistry
    private let readViewRoot: URL?
    private let editorRoot: URL?
    private let home: URL

    init(docId: String, role: Role, registry: MDViewRegistry = .shared, readViewRoot: URL? = WebBundle.readViewRoot(), editorRoot: URL? = WebBundle.editorRoot(), home: URL = FileManager.default.homeDirectoryForCurrentUser) {
        self.docId = docId
        self.role = role
        self.registry = registry
        self.readViewRoot = readViewRoot
        self.editorRoot = editorRoot
        self.home = home
    }

    struct Response {
        var status: Int
        var headers: [String: String]
        var body: Data
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let response = respond(to: task.request)
        guard let url = task.request.url,
              let http = HTTPURLResponse(url: url, statusCode: response.status, httpVersion: "HTTP/1.1", headerFields: response.headers)
        else {
            task.didFailWithError(URLError(.badURL))
            return
        }
        task.didReceive(http)
        task.didReceive(response.body)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}

    // MARK: - Routing (pure; unit-tested without a WKWebView)

    func respond(to request: URLRequest) -> Response {
        guard let url = request.url, url.scheme?.lowercased() == Self.scheme, let host = Self.host(of: url) else {
            return plain(400, "bad request")
        }
        let path = Self.routePath(of: url)
        if host == Self.appHost { return appFile(path) }
        guard host == docId, let context = registry.context(for: docId) else {
            return plain(404, "unknown document")
        }
        if path == "/" || path == "/index.html" {
            return role == .read ? shell(context: context) : plain(404, "not found")
        }
        return documentFile(String(path.dropFirst()), context: context)
    }

    /// The app's own files: each page gets its own and not the other's.
    private func appFile(_ path: String) -> Response {
        switch role {
        case .editor:
            if Self.isEditorPage(path) { return editorShell() }
            guard path.hasPrefix(Self.editorPrefix) else { return plain(404, "not found") }
            return asset(String(path.dropFirst(Self.editorPrefix.count)), in: editorRoot)
        case .read:
            guard path.hasPrefix(Self.reservedPrefix) else { return plain(404, "not found") }
            var response = asset(String(path.dropFirst(Self.reservedPrefix.count)), in: readViewRoot)
            // The page has the document's origin, and module scripts from another origin need its consent.
            response.headers["Access-Control-Allow-Origin"] = Self.origin(of: docId)
            return response
        }
    }

    /// The host exactly as the address spells it, or nil when there is more to it. `URL.host` drops a port
    /// and a user and decodes `%61pp`, but each of those is another origin to WebKit, so it must not pass
    /// for the app or for the document.
    static func host(of url: URL) -> String? {
        guard let start = url.absoluteString.range(of: "://") else { return nil }
        let authority = url.absoluteString[start.upperBound...].prefix { !"/?#".contains($0) }
        return !authority.isEmpty && authority.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") } ? String(authority) : nil
    }

    static func isEditorPage(_ path: String) -> Bool {
        path == editorPrefix || path == editorPrefix + "index.html" || path + "/" == editorPrefix
    }

    /// The URL path with a trailing slash preserved (`URL.path` drops it, which would turn
    /// `/__inlay/editor/` into a Read view asset lookup) and `/` for an empty path.
    static func routePath(of url: URL) -> String {
        let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? url.path
        return path.isEmpty ? "/" : path
    }

    private func shell(context: MDViewDocumentContext) -> Response {
        guard let root = readViewRoot,
              let built = try? String(contentsOf: root.appendingPathComponent("index.html"), encoding: .utf8)
        else { return plain(500, "read-view bundle missing") }
        // Built for one origin; here the runtime has another one than the page.
        let template = built.replacingOccurrences(of: "=\"\(Self.reservedPrefix)", with: "=\"\(Self.runtimeBaseURL)")
        let source = context.sourceProvider()
        var payload: [String: Any] = [
            "docId": docId,
            "text": source.text,
            "bom": source.bom,
            "baseURL": Self.origin(of: docId) + "/",
            "runtimeBaseURL": Self.runtimeBaseURL,
            "quarantined": context.quarantined,
            "allowNetwork": context.allowNetwork,
        ]
        if let path = context.path { payload["path"] = path }
        guard let embed = Self.embedding(of: payload) else { return plain(500, "could not encode document") }
        let html: String
        if let range = template.range(of: "<body>") {
            html = template.replacingCharacters(in: range, with: "<body>\(embed)")
        } else {
            html = embed + template
        }
        // Untrusted documents get a nonce-only script policy; the nonce is fresh per response and never
        // written into the page, so no inline script can carry it (our runtime is allowed by its origin).
        let nonce = Self.makeNonce()
        var headers = htmlHeaders(csp: Self.contentSecurityPolicy(docId: docId, trusted: !context.quarantined, allowNetwork: context.allowNetwork, nonce: nonce))
        headers["Cache-Control"] = "no-store"
        return Response(status: 200, headers: headers, body: Data(html.utf8))
    }

    /// The document as the shell carries it. The preview server writes the same text (fixtures/golden).
    static func embedding(of payload: [String: Any]) -> String? {
        guard let json = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys, .withoutEscapingSlashes]),
              var jsonText = String(data: json, encoding: .utf8)
        else { return nil }
        // Nothing in the document may change where the embedding element ends. Escaping only `</`
        // is not enough: `<!--` followed by `<script` puts the HTML tokenizer into the double-escaped
        // state, where our own `</script>` no longer closes the element. In JSON a `<` can only occur
        // inside a string, so every one becomes `\u003c` and the parser gives the text back unchanged.
        // `.literal`: a plain search compares by canonical equivalence and would skip a `<` that is
        // followed by a combining mark (U+003C U+0338 is "not less than"), leaving the code unit in.
        jsonText = jsonText.replacingOccurrences(of: "<", with: "\\u003c", options: .literal)
        return "<script type=\"application/json\" id=\"inlay-source\">\(jsonText)</script>"
    }

    /// The editor page as built: no document data is embedded, so a strict policy applies (ADR-0029).
    private func editorShell() -> Response {
        guard let root = editorRoot,
              let html = try? Data(contentsOf: root.appendingPathComponent("index.html"))
        else { return plain(500, "editor bundle missing") }
        var headers = htmlHeaders(csp: Self.editorContentSecurityPolicy(docId: docId))
        headers["Cache-Control"] = "no-store"
        return Response(status: 200, headers: headers, body: html)
    }

    private func asset(_ relative: String, in root: URL?) -> Response {
        guard let root else { return plain(500, "bundle missing") }
        guard let file = PathGuard(root: root).resolve(percentEncoded: relative) else { return plain(403, "forbidden") }
        // The pages have routes of their own, which add the policy. Another spelling must not go round it.
        guard file.pathExtension.lowercased() != "html" else { return plain(404, "not found") }
        return serve(file: file, cache: "public, max-age=31536000, immutable")
    }

    private func documentFile(_ relative: String, context: MDViewDocumentContext) -> Response {
        guard let folder = context.folderURL else { return plain(404, "document has no folder") }
        guard !Self.isTooWide(folder, home: home) else { return plain(403, "forbidden") }
        // The file a link leads to, so a harmless name does not open another kind of file.
        guard PathGuard(root: folder).resolve(percentEncoded: relative) != nil else { return plain(403, "forbidden") }
        guard let file = Self.visibleFile(relative, in: folder), isServed(file) else { return plain(404, "not found") }
        return serve(file: file, cache: "no-cache")
    }

    /// The file inside `folder` that `relative` leads to, unless something on the way is hidden. For what a
    /// page shows and for the documents its links open.
    static func visibleFile(_ relative: String, in folder: URL) -> URL? {
        let folderGuard = PathGuard(root: folder)
        guard let file = folderGuard.resolve(percentEncoded: relative), !isHidden(relative), !isHidden(file, below: folderGuard.root) else { return nil }
        return file
    }

    /// Everything of the user lies below the home folder, and everything there is below the top of a disk:
    /// a document there gets no files at all instead of those (ADR-0044).
    static func isTooWide(_ folder: URL, home: URL) -> Bool {
        let folder = folder.standardizedFileURL.resolvingSymlinksInPath(), home = home.standardizedFileURL.resolvingSymlinksInPath()
        let inside = folder.path.hasSuffix("/") ? folder.path : folder.path + "/"
        if (home.path + "/").lowercased().hasPrefix(inside.lowercased()) { return true }
        return (try? folder.resourceValues(forKeys: [.isVolumeKey]))?.isVolume == true
    }

    /// The types a page shows or runs. Not JSON, text or Markdown, which only a script would read, and no
    /// HTML, which would be a page without our policy. The editor shows pictures and runs nothing from here.
    private func isServed(_ file: URL) -> Bool {
        let type = WebBundle.mimeType(forExtension: file.pathExtension)
        if type.hasPrefix("image/") { return true }
        return role == .read && ["video/", "audio/", "text/vtt", "font/", "text/css", "text/javascript"].contains { type.hasPrefix($0) }
    }

    private static func isHidden(_ relative: String) -> Bool {
        (relative.removingPercentEncoding ?? relative).split(separator: "/").contains { $0.hasPrefix(".") && $0 != "." && $0 != ".." }
    }

    /// By name or by the flag Finder uses, on the file or on a folder between it and the document's.
    private static func isHidden(_ file: URL, below root: URL) -> Bool {
        var url = file
        while url.path.count > root.path.count {
            if url.lastPathComponent.hasPrefix(".") { return true }
            if (try? url.resourceValues(forKeys: [.isHiddenKey]))?.isHidden == true { return true }
            url.deleteLastPathComponent()
        }
        return false
    }

    private func serve(file: URL, cache: String) -> Response {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: file.path, isDirectory: &isDir), !isDir.boolValue,
              let data = try? Data(contentsOf: file)
        else { return plain(404, "not found") }
        let headers = [
            "Content-Type": WebBundle.mimeType(forExtension: file.pathExtension),
            "Content-Length": String(data.count),
            "Cache-Control": cache,
            "X-Content-Type-Options": "nosniff",
        ]
        return Response(status: 200, headers: headers, body: data)
    }

    private func plain(_ status: Int, _ message: String) -> Response {
        Response(status: status, headers: ["Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store"], body: Data(message.utf8))
    }

    private func htmlHeaders(csp: String) -> [String: String] {
        [
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": csp,
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
        ]
    }

    static func makeNonce() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        for i in bytes.indices { bytes[i] = UInt8.random(in: 0...255) }
        return Data(bytes).base64EncodedString()
    }

    /// ADR-0029, ADR-0046: the editor page runs only our bundle, named by the app's host. From the document's
    /// folder come images and nothing else; no inline scripts, no CDN, no network.
    /// `'unsafe-inline'` styles are needed by CodeMirror's style injection.
    static func editorContentSecurityPolicy(docId: String) -> String {
        [
            "default-src 'none'",
            "script-src \(appOrigin)",
            "style-src 'unsafe-inline' \(appOrigin)",
            "font-src \(appOrigin) data:",
            "img-src \(origin(of: docId)) data: blob:",
            "connect-src 'none'",
            "frame-src 'none'",
            "child-src 'none'",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
        ].joined(separator: "; ")
    }

    /// ADR-0007, ADR-0044, ADR-0046. `trusted` is false for quarantined documents that the user has not
    /// trusted yet: then only our own runtime may run, not a script beside the document, the renderer emits
    /// static output, and nothing remote loads. For a trusted document this allows scripts and remote
    /// pictures, because nobody has read the document yet; the runtime takes one of the two away before the
    /// document's content (`documentPolicy` in packages/read-view/src/csp.ts).
    static func contentSecurityPolicy(docId: String, trusted: Bool, allowNetwork: Bool, nonce: String? = nil) -> String {
        let own = origin(of: docId)
        let app = appOrigin
        let network = trusted && allowNetwork
        let cdn = trusted ? " " + Self.cdnAllowlist : ""
        let wide = network ? " https:" : ""
        let remote = trusted ? " https:" : ""
        let scriptSrc = trusted
            ? "'unsafe-inline' \(app) \(own)\(cdn)\(wide)"
            : "'nonce-\(nonce ?? "none")' \(app)"
        return [
            "default-src 'none'",
            "script-src \(scriptSrc)",
            "style-src 'unsafe-inline' \(app) \(own)\(cdn)\(wide)",
            "font-src \(app) \(own) data:\(cdn)\(remote)",
            "img-src \(own) data: blob:\(remote)",
            "media-src \(own) data: blob:\(remote)",
            "connect-src \(network ? "https:" : "'none'")",
            "frame-src 'none'",
            "child-src 'none'",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
        ].joined(separator: "; ")
    }
}
