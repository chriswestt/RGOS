// Non-activating test using the real client and WebKit, in-memory storage,
// local fixtures and injected save destinations. No browser or app is launched.
#if RGOS_TESTING
import AppKit
import WebKit

@main
@MainActor
struct ChatWindowTests {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        Task { @MainActor in
            do {
                try await verify()
                print("PASS native window · cold open, warm notification, retained draft, settings, private downloads, origin restrictions")
                exit(0)
            } catch {
                print("FAIL native window", error)
                exit(1)
            }
        }
        app.run()
    }

    struct Failure: Error { let reason: String }

    static func verify() async throws {
        let args = CommandLine.arguments
        let root = URL(string: args[1])!
        let first = UUID(uuidString: args[2])!
        let second = UUID(uuidString: args[3])!
        let reply = UUID(uuidString: args[4])!
        let dest = URL(fileURLWithPath: args[5], isDirectory: true)
        let route = ChatOrigin(root: root)
        let target = MacNotice.chatURL(second, message: reply, at: root)
        let initial = MacNotice.chatURL(first, at: root)
        precondition(route.page(initial) && route.page(target))
        precondition(route.external(URL(string: "https://example.org/docs")!))
        for address in ["file:///private/test", "javascript:alert(1)", "data:text/html,test",
                        "https://someone:password@example.org", "mailto:test@example.org", "about:blank"] {
            let url = URL(string: address)!
            precondition(!route.page(url) && !route.external(url))
        }
        for path in ["/api/state", "/api/attachments/test", "/n/other", "/n/../files"] {
            precondition(!route.page(URL(string: path, relativeTo: root)?.absoluteURL))
        }
        precondition(!route.page(URL(string: "http://127.0.0.1:1")))
        precondition(!route.page(URL(string: "http://localhost:\(root.port!)")))
        var errors = [String]()
        let chat = ChatWindow(origin: root, alerts: { errors.append("Unexpected native menu") },
                              report: { errors.append($0) })
        chat.externalLink = { _ in errors.append("Unrequested link") }
        let web = chat.web
        precondition(web.configuration.preferences.tabFocusesLinks)
        func wait(_ label: String, _ condition: () async throws -> Bool) async throws {
            for _ in 0..<180 {
                if !errors.isEmpty { throw Failure(reason: errors.joined(separator: " ")) }
                if try await condition() { return }
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            throw Failure(reason: label)
        }
        func matches(_ code: String) async throws -> Bool {
            try await web.evaluateJavaScript("Boolean(" + code + ")") as? Bool == true
        }
        chat.open(thread: first)
        try await wait("initial client did not mount") {
            guard !web.isLoading, web.url == initial else { return false }
            return try await matches("window.__rgosChatReady && document.querySelector('.composer textarea')")
        }
        precondition(!chat.window.isVisible)
        let capabilities = try await web.evaluateJavaScript("""
            JSON.stringify({ microphone: !!navigator.mediaDevices?.getUserMedia, recorder: !!window.MediaRecorder,
                dictation: !!(window.SpeechRecognition || window.webkitSpeechRecognition),
                reading: !!window.speechSynthesis, displayPicker: !!navigator.mediaDevices?.getDisplayMedia })
            """)
        print("Window capabilities", capabilities as? String ?? "unavailable")
        guard try await matches("navigator.mediaDevices?.getUserMedia && window.AudioContext") else {
            throw Failure(reason: "missing microphone capture support")
        }
        guard try await matches("navigator.userAgent.includes('RGOSMac/1')") else {
            throw Failure(reason: "missing app agent")
        }
        _ = try await web.evaluateJavaScript("""
        window.keep = 'mounted';
        const box = document.querySelector('.composer textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(box, 'Keep this draft');
        box.dispatchEvent(new Event('input',{bubbles:true}));
        void 0;
        """)
        chat.open()
        chat.open(thread: second, message: reply)
        try await wait("notification did not open original reply") {
            guard web.url == target else { return false }
            return try await matches("window.keep==='mounted' && document.body.innerText.includes('Fixture answer')")
        }
        chat.open(thread: first)
        try await wait("lost draft") {
            guard web.url == initial else { return false }
            return try await matches("document.querySelector('.composer textarea')?.value === 'Keep this draft'")
        }
        _ = try await web.evaluateJavaScript("""
        window.addEventListener('rgos:window-hidden',()=>{window.didHide=true});
        document.dispatchEvent(new KeyboardEvent('keydown',{key:',',code:'Comma',metaKey:true,bubbles:true}));
        void 0;
        """)
        try await wait("native alert preferences missing") {
            try await matches("document.querySelector('[data-mac-action=alerts]')")
        }
        chat.windowWillClose(Notification(name: NSWindow.willCloseNotification, object: chat.window))
        try await wait("privacy signal on window close") { try await matches("window.didHide") }
        chat.open()
        guard try await matches("window.keep==='mounted'") else { throw Failure(reason:"reopen reloaded the app") }

        func save(_ name: String, value: String, link: String) async throws {
            let file = dest.appendingPathComponent(name)
            chat.downloads.testDestination = { _ in file }
            _ = try await web.evaluateJavaScript("""
            (()=>{const a=document.createElement('a');
            a.href=\(link);a.download='note.txt';document.body.append(a);a.click();a.remove()})();
            """)
            try await wait("download " + name) {
                FileManager.default.fileExists(atPath: file.path) && !chat.downloads.active
            }
            guard try String(contentsOf: file, encoding: .utf8) == value else { throw Failure(reason: "file contents") }
        }
        try await save("generated.txt",value:"from blob",link:"URL.createObjectURL(new Blob(['from blob'],{type:'text/plain'}))")
        try await save("attachment.txt",value:"from app",link:"'/api/attachments/\(args[6])?download=1'")
        // In-page scripts cannot present native UI, launch unrelated apps or replace the workspace.
        _ = try await web.evaluateJavaScript("""
            (()=>{const a=document.createElement('a');a.href='https://example.invalid/blocked';
            a.target='_blank';a.click();document.querySelector('[data-mac-action=alerts]').click();
            location.assign('/api/state')})();
            """)
        try await Task.sleep(nanoseconds: 250_000_000)
        guard errors.isEmpty, !chat.window.isVisible, web.url == initial, try await matches("window.keep==='mounted'") else {
            throw Failure(reason:"untrusted navigation \(errors)")
        }
        // A first visit installs the offline shell. A later navigation can
        // receive the cached index.html as the response to the chat route.
        _ = try await web.evaluateJavaScript("""
            navigator.serviceWorker.ready.then(() => window.testWorkerReady = true); void 0
            """)
        try await wait("offline shell did not activate") { try await matches("window.testWorkerReady") }
        web.reload()
        try await wait("cached chat did not mount") {
            guard !web.isLoading, web.url == initial else { return false }
            return try await matches("!window.keep && navigator.serviceWorker.controller && window.__rgosChatReady")
        }
    }
}
#endif
