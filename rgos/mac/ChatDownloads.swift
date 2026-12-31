import AppKit
import Darwin
import WebKit

// A download has one browser request and one explicit Save choice. Never
// re-fetch a URL outside WebKit or keep resume data, URLs or filenames in logs.
@MainActor
final class ChatDownloads: NSObject, WKDownloadDelegate {
    private let site: String?
    private let report: (String) -> Void
    private var current: WKDownload?
    private var panel: NSSavePanel?
    private var pending: (@MainActor @Sendable (URL?) -> Void)?
    private var target: ChatDownloadTarget?
    var active: Bool { current != nil }

    #if RGOS_TESTING
    var testDestination: ((String) -> URL?)?
    #endif

    init(origin: URL, report: @escaping (String) -> Void) {
        if let port = origin.port, (1...65535).contains(port),
           ["http://127.0.0.1:\(port)", "http://127.0.0.1:\(port)/"].contains(origin.absoluteString) {
            site = "http://127.0.0.1:\(port)"
        } else {
            site = nil
        }
        self.report = report
        super.init()
    }

    func allows(_ url: URL?) -> Bool {
        guard let site, let value = url?.absoluteString else { return false }
        let blob = "blob:" + site + "/"
        if value.hasPrefix(blob) {
            return Self.identifier(String(value.dropFirst(blob.count)))
        }
        for path in ["/api/attachments/", "/api/studio/exports/"] {
            let prefix = site + path
            if value.hasPrefix(prefix) {
                var rest = String(value.dropFirst(prefix.count))
                if rest.hasSuffix("?download=1") { rest.removeLast("?download=1".count) }
                return Self.identifier(rest) && rest == rest.lowercased()
            }
        }
        return false
    }

    private static func identifier(_ value: String) -> Bool {
        value.utf8.count == 36 && UUID(uuidString: value)?.uuidString.lowercased() == value.lowercased()
    }

    func accepts(_ response: URLResponse, for request: URLRequest) -> Bool {
        guard request.httpMethod == "GET", let url = request.url, allows(url) else { return false }
        if url.scheme == "blob" {
            // WebKit may wrap a generated blob in an HTTP-style response.
            // Never authorize an internal blob URL as the original request.
            if let http = response as? HTTPURLResponse, http.statusCode != 200 { return false }
            guard let source = response.url?.absoluteString else { return true }
            return source == url.absoluteString || source.hasPrefix("blob:webkit-internal/")
                || source.hasPrefix("blob:webkit-internal://")
        }
        guard let http = response as? HTTPURLResponse else { return false }
        return http.statusCode == 200 && http.url?.absoluteString == url.absoluteString
    }

    static func suggestedName(_ name: String) -> String {
        let blocked = CharacterSet.controlCharacters.union(.newlines).union(CharacterSet(charactersIn: "/\\:"))
        let edge = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "."))
        let clean = name.precomposedStringWithCanonicalMapping.components(separatedBy: blocked)
            .joined(separator: "-").trimmingCharacters(in: edge)
        guard !clean.isEmpty else { return "RGOS download" }
        let ext = (clean as NSString).pathExtension
        let suffix = ext.isEmpty || ext.utf8.count > 24 ? "" : "." + ext
        var stem = ""
        for character in clean.dropLast(suffix.count) {
            if stem.utf8.count + character.utf8.count > 180 { break }
            stem.append(character)
        }
        let result = (stem.isEmpty ? "RGOS download" : stem) + suffix
        let unsafe = ["app", "command", "workflow", "scpt", "scptd", "applescript", "pkg",
                      "mpkg", "dmg", "webloc", "url", "terminal", "action", "inetloc"]
        return unsafe.contains((result as NSString).pathExtension.lowercased()) ? result + ".bin" : result
    }

    func receive(_ download: WKDownload) {
        if current === download { return }
        guard current == nil else {
            download.cancel(nil)
            report("Finish the current download first.")
            return
        }
        guard let request = download.originalRequest, request.httpMethod == "GET", allows(request.url) else {
            download.cancel(nil)
            report("Only files from this RGOS window can be saved.")
            return
        }
        current = download
        download.delegate = self
    }

    func cancel() {
        let download = current
        let file = target
        clear()
        // WebKit may still have the partial open until cancellation completes.
        download?.cancel { _ in withExtendedLifetime(file) {} }
    }

    private func clear() {
        current?.delegate = nil
        current = nil
        let reply = pending
        pending = nil
        let picker = panel
        panel = nil
        picker?.cancel(nil)
        reply?(nil)
        target = nil
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
        guard download === current, pending == nil, target == nil,
              let request = download.originalRequest, accepts(response, for: request) else {
            if download === current {
                clear()
                report("This file is unavailable. Check the chat and try again.")
            }
            completionHandler(nil)
            return
        }
        let name = Self.suggestedName(suggestedFilename)
        pending = completionHandler
        #if RGOS_TESTING
        if let testDestination {
            choose(testDestination(name))
            return
        }
        #endif
        guard let window = download.webView?.window else {
            clear()
            return
        }
        let picker = NSSavePanel()
        picker.title = "Save from RGOS"
        picker.nameFieldStringValue = name
        picker.isExtensionHidden = false
        picker.canCreateDirectories = true
        picker.message = "Choose a new filename. Existing files are kept."
        panel = picker
        picker.beginSheetModal(for: window) { [weak self, weak picker] result in
            guard let self, let picker, self.panel === picker else { return }
            self.panel = nil
            self.choose(result == .OK ? picker.url : nil)
        }
    }

    private func choose(_ destination: URL?) {
        guard let reply = pending else { return }
        pending = nil
        guard let destination else {
            clear()
            reply(nil)
            return
        }
        do {
            let item = try ChatDownloadTarget(destination)
            target = item
            reply(item.partial)
        } catch {
            clear()
            reply(nil)
            report("Choose a new filename in a writable folder and try again.")
        }
    }

    func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest,
                  decisionHandler: @escaping @MainActor @Sendable (WKDownload.RedirectPolicy) -> Void) {
        if download === current {
            clear()
            report("RGOS blocked a redirected download.")
        }
        decisionHandler(.cancel)
    }

    func download(_ download: WKDownload, didReceive challenge: URLAuthenticationChallenge,
                  completionHandler: @escaping @MainActor @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if current === download {
            clear()
            report("RGOS blocked a download that requested a login.")
        }
        completionHandler(.cancelAuthenticationChallenge, nil)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard download === current else { return }
        defer { clear() }
        guard let target, target.finish() else {
            report("Couldn’t save the file. Try a new filename or folder.")
            return
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard download === current else { return }
        clear()
        report("Download interrupted. Check the file and try again.")
    }
}

// WebKit needs a destination that doesn't exist. Keep partial bytes in a
// private sibling folder, then publish atomically without clobbering a file
// created after the save panel closed. No recursive deletion or auto-open.
final class ChatDownloadTarget: Sendable {
    private let directory: URL
    private let fd: Int32
    private let destination: URL
    let partial: URL

    init(_ destination: URL) throws {
        guard destination.isFileURL, !destination.hasDirectoryPath else { throw CocoaError(.fileWriteInvalidFileName) }
        var info = stat()
        guard lstat(destination.path, &info) != 0, errno == ENOENT else { throw CocoaError(.fileWriteFileExists) }
        let folder = ".rgos-" + UUID().uuidString
        let directory = destination.deletingLastPathComponent().appendingPathComponent(folder, isDirectory: true)
        guard mkdir(directory.path, 0o700) == 0 else { throw CocoaError(.fileWriteNoPermission) }
        let handle = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard handle >= 0 else {
            rmdir(directory.path)
            throw CocoaError(.fileWriteNoPermission)
        }
        self.destination = destination
        self.directory = directory
        self.fd = handle
        partial = directory.appendingPathComponent("partial")
    }

    private var originalFolder: Bool {
        var original = stat(), current = stat()
        return fstat(fd, &original) == 0 && lstat(directory.path, &current) == 0
            && original.st_dev == current.st_dev && original.st_ino == current.st_ino
    }

    func finish() -> Bool {
        var info = stat()
        guard originalFolder, fstatat(fd, "partial", &info, AT_SYMLINK_NOFOLLOW) == 0,
              info.st_mode & S_IFMT == S_IFREG,
              info.st_nlink == 1, info.st_uid == getuid() else { return false }
        return renameatx_np(fd, "partial", AT_FDCWD, destination.path, UInt32(RENAME_EXCL)) == 0
    }

    deinit {
        unlinkat(fd, "partial", 0)
        if originalFolder { rmdir(directory.path) }
        Darwin.close(fd)
    }
}
