import AppKit
import ServiceManagement

@main
@MainActor
final class RGOS: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let bar = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let state = NSMenuItem()
    private let restart = NSMenuItem(title: "Restart local server", action: #selector(restartServer), keyEquivalent: "")
    private let connect = NSMenuItem(title: "Connect Composio…", action: #selector(connectComposio), keyEquivalent: "")
    private let remove = NSMenuItem(title: "Remove Composio settings…", action: #selector(removeComposio), keyEquivalent: "")
    private let orgoConnect = NSMenuItem(title: "Connect Orgo…", action: #selector(connectOrgo), keyEquivalent: "")
    private let orgoRemove = NSMenuItem(title: "Remove Orgo settings…", action: #selector(removeOrgo), keyEquivalent: "")
    private let host = LocalServer(resources: Bundle.main.resourceURL!, home: FileManager.default.homeDirectoryForCurrentUser,
                                   settings: ComposioKeychain(), orgo: OrgoKeychain())
    private let center = MacNotifications()
    private let alertMenu = NSMenu(title: "Mac task alerts")
    private let hostingMenu = NSMenu(title: "Private host")
    private let backups = Backups()
    private let hosting = PrivateHost(system: MacHostSystem(),
        recover: UserDefaults.standard.bool(forKey: "privateHost.recover"),
        keepAwake: UserDefaults.standard.bool(forKey: "privateHost.keepAwake"))
    private lazy var alerts = TaskAlerts(backend: center, saved: UserDefaults.standard.data(forKey: "taskAlerts.v1")) {
        UserDefaults.standard.set($0, forKey: "taskAlerts.v1")
    }
    private var pendingChat: (thread: UUID, message: UUID?)?
    private var chatWindow: ChatWindow?
    private var launched = false
    private var busy = false

    static func main() {
        let app = NSApplication.shared
        let delegate = RGOS()
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationWillFinishLaunching(_ notification: Notification) {
        // Install before launch finishes so a click can also cold-start RGOS.
        // Installing the delegate does not request permission.
        center.open = { [weak self] thread, message in
            guard let self, self.alerts.enabled else { return }
            self.pendingChat = thread.map { ($0, message) }
            if self.launched && !self.busy { self.openApp() }
        }
        center.install()
        host.openComposio = { [weak self] in
            guard let self, !self.busy, NSApp.modalWindow == nil else { return }
            self.connectComposio()
        }
        host.taskAlert = { [weak self] event in
            guard let self, self.alerts.enabled else { return }
            Task { @MainActor in await self.alerts.receive(event) }
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let main = NSMenu()
        let app = NSMenu(title: "RGOS")
        main.addItem(withTitle: "RGOS", action: nil, keyEquivalent: "").submenu = app
        app.addItem(withTitle: "Open RGOS", action: #selector(openApp), keyEquivalent: "o").target = self
        app.addItem(withTitle: "Open in Default Browser", action: #selector(openDefaultBrowser), keyEquivalent: "").target = self
        app.addItem(.separator())
        app.addItem(withTitle: "Hide RGOS", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Quit RGOS", action: #selector(quit), keyEquivalent: "q").target = self
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        main.addItem(withTitle: "Edit", action: nil, keyEquivalent: "").submenu = edit
        let window = NSMenu(title: "Window")
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        window.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        main.addItem(withTitle: "Window", action: nil, keyEquivalent: "").submenu = window
        NSApp.mainMenu = main
        let menu = NSMenu()
        menu.autoenablesItems = false
        state.isEnabled = false
        menu.addItem(state)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Open RGOS", action: #selector(openApp), keyEquivalent: "o")
        menu.addItem(withTitle: "Open in Default Browser", action: #selector(openDefaultBrowser), keyEquivalent: "")
        menu.addItem(restart)
        hostingMenu.delegate = self
        hostingMenu.autoenablesItems = false
        menu.addItem(withTitle: hostingMenu.title, action: nil, keyEquivalent: "").submenu = hostingMenu
        menu.addItem(withTitle: "Recent activity", action: #selector(showActivity), keyEquivalent: "")
        alertMenu.delegate = self
        alertMenu.autoenablesItems = false
        menuNeedsUpdate(alertMenu)
        menu.addItem(withTitle: alertMenu.title, action: nil, keyEquivalent: "").submenu = alertMenu
        menu.addItem(.separator())
        menu.addItem(connect)
        menu.addItem(remove)
        menu.addItem(.separator())
        menu.addItem(orgoConnect)
        menu.addItem(orgoRemove)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit RGOS", action: #selector(quit), keyEquivalent: "q")
        for item in menu.items where !item.isSeparatorItem { item.target = self }
        bar.button?.title = "RGOS"
        bar.menu = menu
        host.unexpectedExit = { [weak self] in self?.recoverWorker() }
        launched = true
        let login = NSAppleEventManager.shared().currentAppleEvent?
            .paramDescriptor(forKeyword: AEKeyword(keyAELaunchedAsLogInItem)) != nil
        launch(restarting: false, background: login)
    }

    func applicationDidHide(_ notification: Notification) { chatWindow?.suspendSensitiveMedia() }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openApp()
        return true
    }

    private func status(_ label: String) {
        hosting.syncPower(ownsServer: host.ownsServer && !busy)
        state.title = label
        restart.isEnabled = !busy && host.ownsServer
        connect.isEnabled = !busy
        remove.isEnabled = !busy
        orgoConnect.isEnabled = !busy && host.ownsServer
        orgoRemove.isEnabled = !busy
    }

    private func alert(_ message: String) {
        let panel = NSAlert()
        panel.messageText = "RGOS"
        panel.informativeText = message
        NSApp.activate(ignoringOtherApps: true)
        panel.runModal()
    }

    @objc private func showActivity() {
        alert(host.history.isEmpty ? "No server activity yet." : host.history.joined(separator: "\n"))
    }
    @objc private func openApp() { launch(restarting: false) }
    @objc private func openDefaultBrowser() { launch(restarting: false, browser: true) }
    @objc private func restartServer() {
        guard host.ownsServer else { return }
        launch(restarting: true)
    }
    @objc private func quit() { NSApp.terminate(nil) }

    private func hostItems() {
        hostingMenu.removeAllItems()
        func item(_ title: String, _ action: Selector? = nil, checked: Bool = false) {
            let entry = hostingMenu.addItem(withTitle: title, action: action, keyEquivalent: "")
            entry.target = self
            entry.isEnabled = action != nil && !busy
            entry.state = checked ? .on : .off
        }
        let login = hosting.system.login
        if login == .unsupported {
            item("Open at login unavailable")
        } else {
            item(login == .approval ? "Remove pending login item" : "Open RGOS at login",
                 #selector(toggleLogin), checked: login == .enabled)
        }
        if #available(macOS 13, *) {
            item(login == .approval ? "Approve in Login Items…" : "Login Items settings…", #selector(loginSettings))
        }
        hostingMenu.addItem(.separator())
        item("Restart after unexpected exit", #selector(toggleRecovery), checked: hosting.recover)
        item("Prevent idle sleep on AC power", #selector(toggleAwake), checked: hosting.keepAwake)
        hostingMenu.addItem(.separator())
        item("Check host readiness…", #selector(hostReadiness))
        hostingMenu.addItem(.separator())
        if backups.active {
            item("Backup operation in progress…")
        } else {
            item("Create encrypted backup…", #selector(createBackup))
            item("Verify backup…", #selector(verifyBackup))
            item("Restore a copy…", #selector(restoreBackup))
        }
    }

    @objc private func createBackup() {
        guard !busy else { return }
        guard host.ownsServer else { return alert("Start this Mac’s RGOS worker before backing up its chats.") }
        backups.start(.create)
    }
    @objc private func verifyBackup() { if !busy { backups.start(.verify) } }
    @objc private func restoreBackup() { if !busy { backups.start(.restore) } }

    @objc private func toggleLogin() {
        let enable = hosting.system.login == .off
        if enable {
            let dialog = NSAlert()
            dialog.messageText = "Open RGOS when you log in?"
            dialog.informativeText = "RGOS will start your local worker after you sign in to this Mac. Scheduled tasks can run with your configured accounts. You can turn this off here or in Login Items."
            dialog.addButton(withTitle: "Open at Login")
            dialog.addButton(withTitle: "Cancel")
            NSApp.activate(ignoringOtherApps: true)
            guard dialog.runModal() == .alertFirstButtonReturn else { return }
        }
        do {
            try hosting.system.setLogin(enable)
            if enable && hosting.system.login != .enabled {
                alert("Check RGOS in System Settings → General → Login Items. macOS may need your approval.")
            }
        } catch {
            alert("macOS could not change this login item. Check System Settings → General → Login Items and use the installed RGOS app.")
        }
    }

    @objc private func loginSettings() {
        if #available(macOS 13, *) { SMAppService.openSystemSettingsLoginItems() }
    }

    @objc private func toggleRecovery() {
        hosting.recover.toggle()
        UserDefaults.standard.set(hosting.recover, forKey: "privateHost.recover")
        runningStatus()
    }

    @objc private func toggleAwake() {
        hosting.keepAwake.toggle()
        UserDefaults.standard.set(hosting.keepAwake, forKey: "privateHost.keepAwake")
        hosting.syncPower(ownsServer: host.ownsServer && !busy)
    }

    @objc private func hostReadiness() {
        guard !busy else { return }
        Task {
            let responds = (try? await host.ready()) == true
            let local = host.ownsServer
            hosting.syncPower(ownsServer: local && !busy)
            let worker = responds ? (local ? "Running under this app" : "Separate worker. Open RGOS after stopping it to enable supervision.") :
                "Unavailable. Choose Open RGOS or Restart local server."
            let login = hosting.system.login
            let retry = hosting.delay.map { "Restart scheduled after \($0) seconds" } ?? (hosting.recover ? "On" : "Off")
            let power = !local && hosting.keepAwake ? "Needs this app’s worker" : hosting.powerLabel
            let access = [host.settingsUnavailable ? "Composio" : nil, host.orgoUnavailable ? "Orgo" : nil]
                .compactMap { $0 }.joined(separator: ", ")
            alert("Worker · \(worker)\nOpen at login · \(login.rawValue)" +
                  (login == .approval ? " in Login Items" : "") +
                  "\nCrash recovery · \(retry)\nPower · \(power)" +
                  (access.isEmpty ? "" : "\nCheck Keychain access for \(access).") +
                  "\n\nKeep this Mac signed in, awake and connected. Closing a laptop lid can suspend work. Lock the screen for privacy.\n\nUse Settings → General → Launch checks for accounts and storage. These controls keep the worker on this Mac and do not publish a server.")
        }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        if menu === hostingMenu { return hostItems() }
        guard menu === alertMenu else { return }
        menu.removeAllItems()
        @discardableResult
        func add(_ title: String, _ action: Selector? = nil, enabled: Bool = true) -> NSMenuItem {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
            item.target = self
            item.isEnabled = action != nil && enabled
            return item
        }
        let available = host.ownsServer && !busy
        if !host.ownsServer { add("Requires this app’s local server") }
        if let problem = alerts.problem { add(problem) }
        if !alerts.enabled {
            add(alerts.asking ? "Waiting for permission…" : "Enable Mac alerts",
                #selector(enableAlerts), enabled: available && !alerts.asking)
            return
        }
        add("Test alert", #selector(testAlert), enabled: available)
        let tests = NSMenu(title: "Test recent chat")
        tests.autoenablesItems = false
        if alerts.recent.isEmpty {
            tests.addItem(withTitle: "Run a task with Mac alerts on first", action: nil, keyEquivalent: "").isEnabled = false
        }
        for (id, name) in alerts.recent {
            let muted = alerts.muted.contains(id)
            let title = (name.isEmpty ? "Chat" : name) + " · " + id.uuidString.prefix(6) + (muted ? " (muted)" : "")
            let item = tests.addItem(withTitle: title, action: #selector(testRecent(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = id
            item.isEnabled = available && !muted
        }
        let recentItem = add(tests.title)
        recentItem.submenu = tests
        recentItem.isEnabled = true
        if let at = alerts.lastTest {
            add("Test submitted at " + DateFormatter.localizedString(from: at, dateStyle: .none, timeStyle: .short))
            add("No banner? Check Notifications and Focus.")
        }
        add("Show chat names", #selector(toggleNames)).state = alerts.names ? .on : .off
        let chats = NSMenu(title: "Mute chats")
        chats.autoenablesItems = false
        let muted = alerts.muted
        var entries = alerts.recent
        for id in muted.sorted(by: { $0.uuidString < $1.uuidString }) where !entries.contains(where: { $0.id == id }) {
            entries.append((id, ""))
        }
        if entries.isEmpty {
            chats.addItem(withTitle: "Chats appear after a task finishes", action: nil, keyEquivalent: "").isEnabled = false
        }
        for (id, name) in entries {
            let shortID = String(id.uuidString.prefix(6))
            let label = name.isEmpty ? "Chat " + shortID : name + " · " + shortID
            let item = chats.addItem(withTitle: label, action: #selector(toggleMute(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = id
            item.state = muted.contains(id) ? .on : .off
            item.isEnabled = muted.contains(id) || muted.count < 256
        }
        let chatsItem = add(chats.title)
        chatsItem.submenu = chats
        chatsItem.isEnabled = true
        menu.addItem(.separator())
        add("Turn off Mac alerts", #selector(disableAlerts))
    }

    @objc private func enableAlerts() {
        guard host.ownsServer, !busy, !alerts.enabled, !alerts.asking else { return }
        let panel = NSAlert()
        panel.messageText = "Receive task alerts on this Mac?"
        panel.informativeText = "RGOS can show when a task finishes, pauses or fails, even with the browser closed. Chat names are hidden. If browser alerts are also on, you may see two alerts."
        panel.addButton(withTitle: "Enable Mac alerts")
        panel.addButton(withTitle: "Cancel")
        NSApp.activate(ignoringOtherApps: true)
        guard panel.runModal() == .alertFirstButtonReturn, host.ownsServer else { return }
        Task {
            await alerts.enable()
            if let problem = alerts.problem { alert(problem) }
        }
    }

    @objc private func disableAlerts() { alerts.disable() }

    @objc private func testAlert() {
        submitTest(nil)
    }

    @objc private func testRecent(_ sender: NSMenuItem) {
        guard let thread = sender.representedObject as? UUID else { return }
        submitTest(thread)
    }

    private func submitTest(_ thread: UUID?) {
        guard host.ownsServer, !busy, alerts.enabled else { return }
        Task {
            await alerts.test(thread: thread)
            if let problem = alerts.problem { alert(problem) }
        }
    }

    @objc private func toggleNames() {
        if alerts.names { return alerts.setNames(false) }
        let panel = NSAlert()
        panel.messageText = "Show chat names in Mac alerts?"
        panel.informativeText = "Bot and group names may be visible on the lock screen and in Notification Center."
        panel.addButton(withTitle: "Show chat names")
        panel.addButton(withTitle: "Cancel")
        NSApp.activate(ignoringOtherApps: true)
        if panel.runModal() == .alertFirstButtonReturn { alerts.setNames(true) }
    }

    @objc private func toggleMute(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? UUID { alerts.toggleMute(id) }
    }

    @objc private func connectOrgo() {
        guard !busy, host.ownsServer else { return }
        let panel = NSAlert()
        panel.messageText = "Connect Orgo"
        panel.informativeText = "Use an existing computer and a key scoped to its workspace. Saving replaces the Orgo entry in Keychain and restarts the local server. Active tasks may pause."
        let computer = NSTextField()
        let key = NSSecureTextField()
        computer.placeholderString = "Computer UUID"
        key.placeholderString = "sk_…"
        let fields = NSStackView()
        fields.orientation = .vertical
        fields.alignment = .leading
        for (label, field) in [("Computer ID", computer), ("Orgo API key", key as NSTextField)] {
            fields.addArrangedSubview(NSTextField(labelWithString: label))
            field.widthAnchor.constraint(equalToConstant: 320).isActive = true
            field.setAccessibilityLabel(label)
            fields.addArrangedSubview(field)
        }
        fields.setFrameSize(fields.fittingSize)
        panel.accessoryView = fields
        panel.addButton(withTitle: "Save and Restart")
        panel.addButton(withTitle: "Cancel")
        panel.window.initialFirstResponder = computer
        computer.nextKeyView = key
        defer { key.stringValue = ""; computer.stringValue = "" }
        NSApp.activate(ignoringOtherApps: true)
        guard panel.runModal() == .alertFirstButtonReturn else { return }
        do { applyOrgo(try OrgoSettings(id: computer.stringValue, key: key.stringValue)) }
        catch { alert(error.localizedDescription) }
    }

    @objc private func removeOrgo() {
        guard !busy else { return }
        let panel = NSAlert()
        panel.messageText = "Remove Orgo settings from this Mac?"
        panel.informativeText = "This removes the Keychain entry. Your Orgo key stays active and the computer keeps its current state." +
            (host.ownsServer ? " RGOS will restart the local server. Active tasks may pause." : " Any other server keeps its own settings.")
        panel.addButton(withTitle: "Cancel")
        panel.addButton(withTitle: "Remove")
        NSApp.activate(ignoringOtherApps: true)
        if panel.runModal() == .alertSecondButtonReturn { applyOrgo(nil) }
    }

    private func applyOrgo(_ value: OrgoSettings?) {
        guard !busy else { return }
        busy = true
        status("Updating Orgo settings…")
        Task {
            defer { if pendingChat != nil { openApp() } }
            do {
                try await host.configureOrgo(value)
                busy = false
                runningStatus()
                if value == nil { alert("Orgo settings removed from this Mac.") }
                else if !host.ownsServer { alert("Saved to Keychain. A separately started server is running. Stop it, then choose Open RGOS.") }
                else if host.orgoUnavailable { alert(OrgoSettings.Problem.keychain.localizedDescription) }
                else { alert("Saved to Keychain. Open Computer in RGOS to check access.") }
            } catch {
                busy = false
                runningStatus()
                alert(error.localizedDescription)
            }
        }
    }

    @objc private func connectComposio() {
        guard !busy else { return }
        guard host.ownsServer else { return alert(Composio.Problem.existing.localizedDescription) }
        let panel = NSAlert()
        panel.messageText = "Connect Composio"
        panel.informativeText = "Use the same private user ID for this owner each time. Saving replaces this Mac’s Keychain entry and restarts the local server. Active tasks may pause."
        let key = NSSecureTextField()
        let user = NSTextField()
        let fields = NSStackView()
        fields.orientation = .vertical
        fields.alignment = .leading
        for (label, field) in [("Project API key", key as NSTextField), ("Owner user ID", user)] {
            fields.addArrangedSubview(NSTextField(labelWithString: label))
            field.widthAnchor.constraint(equalToConstant: 320).isActive = true
            field.setAccessibilityLabel(label)
            fields.addArrangedSubview(field)
        }
        fields.setFrameSize(fields.fittingSize)
        panel.accessoryView = fields
        panel.addButton(withTitle: "Save and Restart")
        panel.addButton(withTitle: "Cancel")
        panel.window.initialFirstResponder = key
        key.nextKeyView = user
        defer { key.stringValue = ""; user.stringValue = "" }
        NSApp.activate(ignoringOtherApps: true)
        guard panel.runModal() == .alertFirstButtonReturn else { return }
        do { applySettings(try Composio(key: key.stringValue, user: user.stringValue)) }
        catch { alert(error.localizedDescription) }
    }

    @objc private func removeComposio() {
        guard !busy else { return }
        let panel = NSAlert()
        panel.messageText = "Remove Composio settings?"
        let restart = host.ownsServer ? "The local server will restart. Active tasks may pause." :
            "Any separately started server keeps its own settings."
        panel.informativeText = "This removes the Keychain entry on this Mac. Connected accounts and the project key stay active in Composio. " + restart
        panel.addButton(withTitle: "Cancel")
        panel.addButton(withTitle: "Remove")
        NSApp.activate(ignoringOtherApps: true)
        if panel.runModal() == .alertSecondButtonReturn { applySettings(nil) }
    }

    private func applySettings(_ settings: Composio?) {
        guard !busy else { return }
        busy = true
        status("Updating settings…")
        Task {
            defer { if pendingChat != nil { openApp() } }
            do {
                try await host.configure(settings)
                busy = false
                runningStatus()
                if settings == nil { alert("Local Composio settings removed.") }
                else if !host.ownsServer { alert("Saved to Keychain. A separately started server is running. Stop it, then choose Open RGOS.") }
                else if host.settingsUnavailable { alert(Composio.Problem.keychain.localizedDescription) }
                else { alert("Saved to Keychain. In RGOS, open Connect apps → Apps via Composio to check the connection.") }
            } catch {
                busy = false
                runningStatus()
                alert(error.localizedDescription)
            }
        }
    }

    private func runningStatus() {
        if !host.ownsServer { status("Open RGOS to check server") }
        else if host.orgoUnavailable { status("Orgo settings unavailable") }
        else { status(host.settingsUnavailable ? "Running without Composio" : "Local server running") }
    }

    private func recoverWorker() {
        guard !host.ownsServer else { return }
        hosting.syncPower(ownsServer: false)
        guard hosting.recover else { return status("Server stopped. Open RGOS to restart.") }
        let seconds = hosting.scheduleRecovery { [weak self] in
            guard let self, !self.host.ownsServer else { return }
            if self.busy { self.recoverWorker() }
            else { self.launch(restarting: false, background: true) }
        }
        status(seconds.map { "Server stopped. Retrying in \($0) seconds." } ?? "Recovery paused. Open RGOS to retry.")
    }

    private func launch(restarting: Bool, background: Bool = false, browser: Bool = false) {
        guard !busy else { return }
        if !background { hosting.cancelRecovery() }
        busy = true
        status(restarting ? "Restarting…" : "Opening…")
        Task {
            do {
                if restarting { try await host.stop() }
                try await host.start()
                busy = false
                if host.ownsServer { runningStatus() }
                else { status("Using existing server") }
                if let target = pendingChat {
                    pendingChat = nil
                    guard host.ownsServer else {
                        return alert("Open this chat in the RGOS server you started separately.")
                    }
                    showChat(thread: target.thread, message: target.message)
                } else if browser {
                    // Opening the system browser is always a separate user choice.
                    if !NSWorkspace.shared.open(host.url) { alert("Couldn’t open the default browser.") }
                } else if !background { showChat() }
            } catch {
                busy = false
                if background && pendingChat == nil {
                    recoverWorker()
                    return
                }
                pendingChat = nil
                status("Unable to open RGOS")
                alert(error.localizedDescription)
            }
        }
    }

    private func showChat(thread: UUID? = nil, message: UUID? = nil) {
        if chatWindow == nil {
            chatWindow = ChatWindow(origin: host.url, alerts: { [weak self] in
                guard let self, self.host.ownsServer else { return }
                self.menuNeedsUpdate(self.alertMenu)
                self.alertMenu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
            }, report: { [weak self] in self?.alert($0) })
        }
        chatWindow?.open(thread: thread, message: message)
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !busy && !backups.active else { return .terminateCancel }
        if let downloads = chatWindow?.downloads, downloads.active {
            let question = NSAlert()
            question.messageText = "Cancel the current download and quit?"
            question.addButton(withTitle: "Keep downloading")
            question.addButton(withTitle: "Cancel Download and Quit")
            guard question.runModal() == .alertSecondButtonReturn else { return .terminateCancel }
            downloads.cancel()
        }
        hosting.shutdown()
        guard host.ownsServer else { return .terminateNow }
        busy = true
        status("Stopping local server…")
        Task {
            do {
                try await host.stop()
                sender.reply(toApplicationShouldTerminate: true)
            } catch {
                busy = false
                status("Server is still stopping")
                alert(error.localizedDescription)
                sender.reply(toApplicationShouldTerminate: false)
            }
        }
        return .terminateLater
    }
}
