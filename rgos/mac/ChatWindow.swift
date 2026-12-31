import AppKit
import WebKit

/// The web view is a single local workspace. Do not give other pages its
/// local storage, microphone access, notification routes or native controls.
struct ChatOrigin {
    let root: URL

    func local(_ url: URL?) -> Bool {
        guard let url, url.scheme == "http", url.host == "127.0.0.1",
              root.scheme == url.scheme, root.host == url.host, root.port == url.port,
              url.user == nil, url.password == nil else { return false }
        return true
    }

    func page(_ url: URL?) -> Bool {
        guard let url, local(url) else { return false }
        if url.path.isEmpty || url.path == "/" { return true }
        let parts = url.path.components(separatedBy: "/")
        return parts.count == 3 && parts[0].isEmpty && parts[1] == "n" && UUID(uuidString: parts[2]) != nil
    }

    func external(_ url: URL) -> Bool {
        guard !local(url), ["https", "http"].contains(url.scheme), let host = url.host,
              !host.isEmpty, url.user == nil, url.password == nil else { return false }
        return true
    }
}

@available(macOS 12.0, *)
@MainActor
final class ChatWindow: NSObject, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    let web: WKWebView
    let window: NSWindow
    let downloads: ChatDownloads
    private let origin: ChatOrigin
    private let report: (String) -> Void
    private let alerts: () -> Void
    private var failed = false
    private var retries = 0
    private var retrying: Task<Void, Never>?
    private var waiting: Task<Void, Never>?
    #if RGOS_TESTING
    var externalLink: ((URL) -> Void)?
    #endif

    init(origin base: URL, alerts: @escaping () -> Void, report: @escaping (String) -> Void) {
        self.alerts = alerts
        self.report = report
        self.origin = ChatOrigin(root: base)
        self.downloads = ChatDownloads(origin: base, report: report)
        let config = WKWebViewConfiguration()
        config.applicationNameForUserAgent = "RGOSMac/1"
        // Include buttons and switches in this window’s keyboard navigation.
        config.preferences.tabFocusesLinks = true
        #if RGOS_TESTING
        config.websiteDataStore = .nonPersistent()
        #endif
        let frame = NSRect(x: 0, y: 0, width: 1160, height: 800)
        web = WKWebView(frame: frame, configuration: config)
        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        super.init()
        // Isolated-world APIs cannot be called by page JS. Only actual clicks
        // on the named controls can open a sheet or the system browser.
        let ui = config.userContentController
        ui.add(self, contentWorld: .defaultClient, name: "rgosAction")
        ui.addUserScript(WKUserScript(source: """
            document.addEventListener('click', event => {
              if (!event.isTrusted || event.defaultPrevented || event.button !== 0) return;
              const el = event.target instanceof Element && event.target.closest('a[href],button[data-mac-action]');
              if (!el || el.disabled) return;
              const send = value => window.webkit.messageHandlers.rgosAction.postMessage(value);
              if (el.tagName === 'A') {
                if (el.hasAttribute('download') || el.origin === location.origin) return;
                if (el.protocol !== 'https:' && el.protocol !== 'http:') return;
                event.preventDefault();
                send(el.href);
              } else if (el.dataset.macAction === 'print' || el.dataset.macAction === 'alerts') {
                event.preventDefault();
                send(el.dataset.macAction);
              }
            }, true);
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient))
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = false
        web.underPageBackgroundColor = .windowBackgroundColor
        window.title = "RGOS"
        window.contentMinSize = NSSize(width: 380, height: 440)
        window.contentView = web
        window.isReleasedWhenClosed = false
        window.delegate = self
        #if !RGOS_TESTING
        window.center()
        window.setFrameAutosaveName("RGOSChatWindow")
        #endif
    }

    func open(thread: UUID? = nil, message: UUID? = nil) {
        #if !RGOS_TESTING
        NSApp.setActivationPolicy(.regular)
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        #endif
        if failed || (web.url == nil && !web.isLoading) {
            failed = false
            waiting?.cancel()
            let url = thread.map { MacNotice.chatURL($0, message: message, at: origin.root) } ?? origin.root
            web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
            return
        }
        guard let thread else { return }
        // A second open never reloads the current editor. A notification may
        // arrive while React is still mounting, including at cold launch.
        waiting?.cancel()
        waiting = Task { @MainActor [weak self] in
            guard let self else { return }
            var detail = ["threadId": thread.uuidString.lowercased()]
            if let message { detail["messageId"] = message.uuidString.lowercased() }
            for _ in 0..<80 {
                guard !Task.isCancelled else { return }
                if self.origin.page(self.web.url), !self.web.isLoading {
                    let sent = try? await self.web.callAsyncJavaScript("""
                        if (window.__rgosChatReady !== true) return false;
                        window.dispatchEvent(new CustomEvent('rgos:open-chat', {detail}));
                        return true;
                        """, arguments: ["detail": detail], in: nil, contentWorld: .page)
                    if (sent as? Bool) == true { return }
                }
                try? await Task.sleep(nanoseconds: 125_000_000)
            }
            if !Task.isCancelled {
                self.report("Couldn’t open this alert. Your current work is still open. Check the chat list.")
            }
        }
    }

    func windowWillClose(_ notification: Notification) {
        waiting?.cancel()
        suspendSensitiveMedia()
        #if !RGOS_TESTING
        NSApp.setActivationPolicy(.accessory)
        #endif
    }

    func windowDidMiniaturize(_ notification: Notification) { suspendSensitiveMedia() }

    func suspendSensitiveMedia() {
        // Closing the window leaves the worker and unsent work intact.
        // Stop sensitive sessions even if WebKit delays visibilitychange.
        web.evaluateJavaScript("window.dispatchEvent(new Event('rgos:window-hidden')); void 0")
        web.pauseAllMediaPlayback(completionHandler: nil)
        web.setMicrophoneCaptureState(.none, completionHandler: nil)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.webView === web, message.frameInfo.isMainFrame, origin.page(web.url),
              origin.page(message.frameInfo.request.url), let action = message.body as? String else { return }
        #if RGOS_TESTING
        if let url = URL(string: action), origin.external(url) { externalLink?(url) }
        #else
        guard window.isKeyWindow, window.attachedSheet == nil else { return }
        switch action {
        case "alerts": alerts()
        case "print":
            let operation = web.printOperation(with: NSPrintInfo.shared.copy() as! NSPrintInfo)
            operation.showsPrintPanel = true
            operation.runModal(for: window, delegate: nil, didRun: nil, contextInfo: nil)
        default:
            if let url = URL(string: action), origin.external(url), !NSWorkspace.shared.open(url) {
                report("Couldn’t open the link in the default browser.")
            }
        }
        #endif
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, action.request.httpMethod == "GET" else { return decisionHandler(.cancel) }
        if action.shouldPerformDownload && action.sourceFrame.isMainFrame
            && origin.page(webView.url) && downloads.allows(url) {
            return decisionHandler(.download)
        }
        guard action.targetFrame?.isMainFrame == true, origin.page(url) else { return decisionHandler(.cancel) }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard response.isForMainFrame else { return decisionHandler(.cancel) }
        let url = response.response.url
        if origin.page(webView.url), downloads.allows(url) { return decisionHandler(.download) }
        // The service worker can answer an allowed chat navigation with its
        // precached index.html. WebKit reports the cache entry's response URL.
        let cachedShell = origin.local(url) && url?.path == "/index.html"
        guard origin.page(url) || cachedShell, response.response.mimeType == "text/html",
              (response.response as? HTTPURLResponse)?.statusCode == 200 else {
            decisionHandler(.cancel)
            retry("RGOS isn’t ready yet. Choose Open RGOS to try again.")
            return
        }
        retries = 0
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        downloads.receive(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        downloads.receive(download)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        #if RGOS_TESTING
        completionHandler(nil)
        #else
        guard frame.isMainFrame, origin.page(webView.url), origin.page(frame.request.url),
              window.isKeyWindow, window.attachedSheet == nil else { return completionHandler(nil) }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { result in
            completionHandler(result == .OK ? panel.urls : nil)
        }
        #endif
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor source: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        let local = source.protocol == "http" && source.host == "127.0.0.1" && source.port == origin.root.port
        decisionHandler(local && frame.isMainFrame && window.isKeyWindow && type == .microphone ? .prompt : .deny)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        failed = true
        if window.isVisible { report("The window stopped responding. Choose Open RGOS to reconnect.") }
    }

    // A server restarts for a few seconds during an update. Try again quietly
    // before asking the owner to do anything, and ask only once.
    private func retry(_ message: String) {
        guard retrying == nil else { return }
        guard retries < 6 else {
            retries = 0
            failed = true
            return report(message)
        }
        retries += 1
        retrying = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard let self, !Task.isCancelled else { return }
            self.retrying = nil
            self.web.load(URLRequest(url: self.origin.root, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    private func loadError(_ error: Error) {
        // A response the window already declined is reported here as well.
        let code = (error as NSError).code
        if code == NSURLErrorCancelled || code == 102 { return }
        retry("Couldn’t reach RGOS. Check your internet connection, then choose Open RGOS.")
    }

    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        loadError(error)
    }

    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        loadError(error)
    }
}
