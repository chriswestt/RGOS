// RGOS receives one explicitly requested description via stdin and emits a
// still PNG on stdout. Private, short-lived files are managed by the worker.
import Foundation
import AppKit
import CoreGraphics
import ImageIO
#if canImport(ImagePlayground) && compiler(>=6.1)
import ImagePlayground
#endif

private func fail(_ code: String) -> Never {
    FileHandle.standardOutput.write(Data(code.utf8))
    exit(1)
}

@MainActor private final class ProgressWindow: NSObject, NSWindowDelegate {
    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 370, height: 155),
                                  styleMask: [.titled, .closable], backing: .buffered, defer: false)
    func present() {
        window.isReleasedWhenClosed = false
        window.title = "RGOS · Image studio"
        window.delegate = self
        let spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.startAnimation(nil)
        let title = NSTextField(labelWithString: "Creating an image on this Mac")
        title.font = .boldSystemFont(ofSize: 15)
        let detail = NSTextField(labelWithString: "Keep this window in front until your image is ready.")
        detail.textColor = .secondaryLabelColor
        detail.font = .systemFont(ofSize: 12)
        let button = NSButton(title: "Cancel", target: self, action: #selector(cancel))
        button.keyEquivalent = "\u{1b}"
        let stack = NSStackView(views: [spinner, title, detail, button])
        stack.orientation = .vertical
        stack.spacing = 8
        stack.frame = NSRect(x: 10, y: 15, width: 350, height: 125)
        window.contentView?.addSubview(stack)
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }
    @objc func cancel() { fail("cancelled") }
    func windowWillClose(_ notification: Notification) { cancel() }
}

@main @MainActor struct CreateImage {
    struct Request: Decodable {
        let style: String
        let prompt: String
    }
    static func main() {
        guard CommandLine.arguments.count == 1 else {
            Task { await run(); exit(0) }
            dispatchMain()
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let status = ProgressWindow()
        // The worker unlinks our private input file to cancel a request.
        Task {
            for _ in 0..<360 {
                try? await Task.sleep(nanoseconds: 500_000_000)
                var metadata = stat()
                if fstat(STDIN_FILENO, &metadata) != 0 || metadata.st_nlink == 0 { fail("cancelled") }
            }
            fail("cancelled")
        }
        Task { @MainActor in
            status.present()
            for _ in 0..<150 where !app.isActive { try? await Task.sleep(nanoseconds: 100_000_000) }
            guard app.isActive else { fail("foreground") }
            await run()
            withExtendedLifetime(status) { exit(0) }
        }
        app.run()
    }
    static func run() async {
        #if canImport(ImagePlayground) && compiler(>=6.1)
        if #available(macOS 15.4, *) {
            let styles: [(String,ImagePlaygroundStyle)] = [
                ("illustration",.illustration),("sketch",.sketch),("animation",.animation)
            ]
            do {
                let creator = try await ImageCreator()
                let supported = styles.filter { creator.availableStyles.contains($0.1) }
                if CommandLine.arguments.dropFirst().elementsEqual(["--styles"]) {
                    FileHandle.standardOutput.write(try JSONEncoder().encode(supported.map { $0.0 }))
                    return
                }
                guard CommandLine.arguments.count == 1,
                    let data = try FileHandle.standardInput.read(upToCount: 4097),
                    data.count <= 4096,
                    let request = try? JSONDecoder().decode(Request.self, from: data),
                    !request.prompt.isEmpty, request.prompt.utf16.count <= 400,
                    let style = supported.first(where: { $0.0 == request.style }) else { exit(64) }
                for try await image in creator.images(for: [.text(request.prompt)], style: style.1, limit: 1) {
                    let bytes = NSMutableData()
                    guard image.cgImage.width <= 2048, image.cgImage.height <= 2048,
                        let sink = CGImageDestinationCreateWithData(bytes,"public.png" as CFString,1,nil)
                        else { fail("generation") }
                    CGImageDestinationAddImage(sink,image.cgImage,nil)
                    guard CGImageDestinationFinalize(sink), bytes.length <= 12 * 1024 * 1024 else { fail("generation") }
                    FileHandle.standardOutput.write(bytes as Data)
                    return
                }
                fail("generation")
            } catch ImageCreator.Error.backgroundCreationForbidden { fail("foreground") }
              catch ImageCreator.Error.notSupported { fail("unavailable") }
              catch ImageCreator.Error.unavailable { fail("unavailable") }
              catch { fail("generation") }
        }
        #endif
        fail("unavailable")
    }
}
