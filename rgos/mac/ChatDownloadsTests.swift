// Standalone offline tests. No running app, save dialog or local server needed.
import Foundation

private struct Failure: Error { let message: String }
private func check(_ condition: Bool, _ message: String) throws {
    if !condition { throw Failure(message: message) }
}

@main
private struct ChatDownloadsTests {
    @MainActor
    static func main() throws {
        let site = "http://127.0.0.1:4317"
        let downloads = ChatDownloads(origin: URL(string: site)!) { _ in
            fatalError("Unexpected report")
        }
        try check(!downloads.active, "Unexpected download at startup")
        downloads.cancel()
        try check(!downloads.active, "Unexpected download after cancellation")
        let id = "a8c907e5-c9c9-46b3-93e0-5d93017a617a"
        let attachment = site + "/api/attachments/" + id
        let movie = site + "/api/studio/exports/" + id
        let blob = "blob:" + site + "/" + id

        for text in [attachment, movie, attachment + "?download=1", movie + "?download=1",
                     blob, "blob:" + site + "/" + id.uppercased()] {
            try check(downloads.allows(URL(string: text)), "Rejected an RGOS file")
        }
        for text in [
            site, site + "/api/state", site + "/api/attachments/", attachment + "/",
            movie + "/cancel", attachment + "?download=1&extra", attachment + "#extra",
            movie + "?download=0", movie + "?download=1?download=1", blob + "?download=1",
            site + "/api/attachments/%2e%2e/" + id, site + "/api/attachments/" + id + "%2f",
            "http://127.0.0.1:4317@example.invalid/api/attachments/" + id,
            "http://127.0.0.1:4318/api/attachments/" + id,
            "https://example.invalid/api/attachments/" + id, "file:///tmp/example", "data:text/plain,hello",
            "blob:https://example.invalid/" + id, "blob:null/" + id, "blob:webkit-internal/" + id,
            "blob:" + site + "/unknown", "blob:" + site + ".example.invalid/" + id,
        ] {
            try check(!downloads.allows(URL(string: text)), "Accepted an unrelated download")
        }
        let invalid = ChatDownloads(origin: URL(string: "https://example.invalid")!, report: { _ in })
        try check(!invalid.allows(URL(string: "blob:https://example.invalid/" + id)), "Nonlocal origin")

        func http(_ text: String, _ code: Int) -> HTTPURLResponse {
            HTTPURLResponse(url: URL(string: text)!, statusCode: code, httpVersion: "HTTP/1.1", headerFields: nil)!
        }
        var request = URLRequest(url: URL(string: attachment)!)
        try check(downloads.accepts(http(attachment, 200), for: request), "Valid attachment rejected")
        for response in [http(movie, 200), http(attachment, 302), http(attachment, 404), http(attachment, 206)] {
            try check(!downloads.accepts(response, for: request), "Accepted a redirect, error or partial response")
        }
        request.httpMethod = "POST"
        try check(!downloads.accepts(http(attachment, 200), for: request), "Accepted a POST")
        let generated = URLRequest(url: URL(string: blob)!)
        func local(_ address: String) -> URLResponse {
            URLResponse(url: URL(string: address)!, mimeType: "text/plain", expectedContentLength: 20,
                        textEncodingName: "UTF-8")
        }
        try check(downloads.accepts(local(blob), for: generated), "Valid blob rejected")
        try check(downloads.accepts(http(blob, 200), for: generated), "Synthesized blob rejected")
        try check(!downloads.accepts(http(blob, 302), for: generated), "Redirected blob accepted")
        try check(downloads.accepts(local("blob:webkit-internal/" + id), for: generated), "Internal blob rejected")
        try check(!downloads.accepts(local("blob:https://example.invalid/" + id), for: generated), "Foreign blob")
        try check(!downloads.accepts(http(attachment, 200), for: generated), "HTTP substituted for blob")
        try check(!downloads.accepts(local(blob), for: URLRequest(url: URL(string: "blob:null/" + id)!)),
                  "Blob response masked untrusted original")

        for name in ["annual review.md", "プラン.json", "Paris–東京.mp4", "Demo 🎞.mov"] {
            try check(ChatDownloads.suggestedName(name) == name, "Filename changed unexpectedly")
        }
        let safe = ChatDownloads.suggestedName("..\u{202e}/a\\b:../na\nme.command")
        try check(safe.hasSuffix(".command.bin") && !safe.hasPrefix(".") &&
                  safe.rangeOfCharacter(from: CharacterSet.controlCharacters.union(CharacterSet(charactersIn: ":/\\"))) == nil,
                  "Unsafe filename suggestion")
        let long = ChatDownloads.suggestedName(String(repeating: "🌊", count: 200) + ".mp4")
        try check(long.utf8.count < 255 && long.hasSuffix(".mp4"), "Lost extension or exceeded byte budget")
        try check(ChatDownloads.suggestedName("...") == "RGOS download", "Unsafe empty name")
        try files()
        print("PASS native download boundaries, filenames, atomic saves and cleanup")
    }

    static func files() throws {
        let fs = FileManager.default
        let folder = fs.temporaryDirectory.appendingPathComponent("rgos-download-tests-" + UUID().uuidString)
        try fs.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? fs.removeItem(at: folder) }
        let destination = folder.appendingPathComponent("Export.mp4")
        let payload = Data([12, 36, 120, 104])
        let existing = Data([29, 0, 4])
        do {
            let target = try ChatDownloadTarget(destination)
            let attrs = try fs.attributesOfItem(atPath: target.partial.deletingLastPathComponent().path)
            try check(attrs[.posixPermissions] as? Int == 0o700, "Partial directory is not private")
            try payload.write(to: target.partial)
            try check(!fs.fileExists(atPath: destination.path), "Incomplete file visible")
            try check(target.finish() && !target.finish(), "Completed download not published exactly once")
        }
        try check(try Data(contentsOf: destination) == payload, "Wrong downloaded bytes")
        do {
            _ = try ChatDownloadTarget(destination)
            throw Failure(message: "Existing destination accepted")
        } catch is CocoaError {}
        let next = folder.appendingPathComponent("New file.mp4")
        do {
            let target = try ChatDownloadTarget(next)
            try payload.write(to: target.partial)
            try existing.write(to: next)
            try check(!target.finish(), "Replaced a file created during download")
        }
        try check(try Data(contentsOf: next) == existing, "Modified a concurrent save")
        let cancelled = folder.appendingPathComponent("Cancelled.mp4")
        do {
            let target = try ChatDownloadTarget(cancelled)
            try existing.write(to: target.partial)
            // Release without calling finish, as on cancel or network failure.
        }
        do {
            let target = try ChatDownloadTarget(cancelled)
            try fs.createSymbolicLink(at: target.partial, withDestinationURL: destination)
            try check(!target.finish(), "Published a symlink")
        }
        try check(try Data(contentsOf: destination) == payload, "Followed an unexpected link")
        do {
            var target: ChatDownloadTarget? = try ChatDownloadTarget(cancelled)
            let original = target!.partial.deletingLastPathComponent()
            let moved = folder.appendingPathComponent("moved", isDirectory: true)
            try fs.moveItem(at: original, to: moved)
            try fs.createSymbolicLink(at: original, withDestinationURL: folder)
            let unrelated = folder.appendingPathComponent("partial")
            try existing.write(to: unrelated)
            try check(!target!.finish(), "Followed a replaced download directory")
            target = nil
            try fs.removeItem(at: original)
            try fs.removeItem(at: moved)
            try check(try Data(contentsOf: unrelated) == existing, "Modified an unrelated file")
            try fs.removeItem(at: unrelated)
        }
        try check(try fs.contentsOfDirectory(atPath: folder.path).sorted() == ["Export.mp4", "New file.mp4"],
                  "Partial files left behind")
    }
}
