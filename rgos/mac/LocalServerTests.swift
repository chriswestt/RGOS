import Foundation

private struct Failure: Error { let message: String }

private func check(_ condition: Bool, _ message: String) throws {
    if !condition { throw Failure(message: message) }
}

@MainActor private final class FakeHostSystem: HostSystem {
    var login = LoginItemState.off
    var onAC = false
    var changes = [Bool]()
    func setLogin(_ enabled: Bool) { login = enabled ? .enabled : .off }
    func holdIdleSleep(_ enabled: Bool) { changes.append(enabled) }
}

@MainActor private func verifyPrivateHost() throws {
    let system = FakeHostSystem()
    let service = PrivateHost(system: system)
    system.onAC = true
    service.syncPower(ownsServer: true)
    try check(system.changes.isEmpty && system.login == .off, "Unexpected system settings")
    try check(service.scheduleRecovery(now: 1, retry: {}) == nil, "Unexpected recovery by default")
    service.keepAwake = true
    service.syncPower(ownsServer: false)
    try check(system.changes.isEmpty, "Held another server awake")
    service.syncPower(ownsServer: true)
    service.syncPower(ownsServer: true)
    system.onAC = false
    service.syncPower(ownsServer: true)
    system.onAC = true
    service.syncPower(ownsServer: true)
    try check(system.changes == [true, false, true], "Incorrect power-source transitions")
    service.recover = true
    for (now, delay) in [(1, 3), (6, 15), (24, 60)] {
        for _ in 0...1 {
            try check(service.scheduleRecovery(now: Double(now), retry: { fatalError("Unexpected retry") }) == delay, "Wrong delay")
        }
        service.cancelRecovery(reset: false)
    }
    try check(service.scheduleRecovery(now: 90, retry: {}) == nil, "Missing crash-loop protection")
    try check(service.scheduleRecovery(now: 410, retry: {}) == 3, "Recovery never became available again")
    service.recover = false
    try check(service.delay == nil, "Disabling did not cancel pending recovery")
    service.shutdown()
    try check(system.changes == [true,false,true,false] && !service.awake, "Quit leaked sleep prevention")
}

// Intentionally never construct the real Keychain store in this executable.
private actor FakeOrgoStore: OrgoStore {
    private var entry: Data?
    private var denied = false
    private(set) var reads = 0
    func load() throws -> OrgoSettings? {
        reads += 1
        guard !denied else { throw OrgoSettings.Problem.keychain }
        return try entry.map { try OrgoSettings(data: $0) }
    }
    func save(_ settings: OrgoSettings?) throws {
        guard !denied else { throw OrgoSettings.Problem.keychain }
        entry = try settings?.encoded()
    }
    func deny(_ value: Bool) { denied = value }
    func corrupt() { entry = Data("{}".utf8) }
}

private actor FakeStore: SettingsStore {
    private var entry: Data?
    private var denied = false
    private(set) var reads = 0

    func load() throws -> Composio? {
        reads += 1
        if denied { throw Composio.Problem.keychain }
        return try entry.map { try Composio(data: $0) }
    }

    func deny(_ value: Bool) { denied = value }

    func save(_ settings: Composio?) throws {
        if denied { throw Composio.Problem.keychain }
        entry = try settings?.encoded()
    }
}

// The test executable doesn't link MacNotifications.swift or UserNotifications.
@MainActor private final class FakeAlerts: AlertBackend {
    var allowed = false
    var requests = 0
    var checked: (() -> Void)?
    var notices = [MacNotice]()
    func request() async throws -> Bool { requests += 1; return allowed }
    func authorized() async -> Bool { checked?(); return allowed }
    func deliver(_ notice: MacNotice) async throws { notices.append(notice) }
    func clear() { notices.removeAll() }
}

@MainActor private func verifyAlerts(_ event: TaskEvent, base: URL) async throws {
    let backend = FakeAlerts()
    var stored: Data?
    let alerts = TaskAlerts(backend: backend, saved: Data("bad data".utf8)) { stored = $0 }
    await alerts.receive(event)
    await alerts.test()
    try check(backend.requests == 0 && backend.notices.isEmpty && !alerts.enabled, "Unexpected initial consent")
    await alerts.enable()
    try check(!alerts.enabled && alerts.problem != nil, "Denied permission enabled alerts")
    backend.allowed = true
    await alerts.receive(event)
    try check(backend.notices.isEmpty, "OS permission alone enabled alerts")
    await alerts.enable()
    try check(alerts.enabled && !alerts.names && alerts.problem == nil, "Unexpected alert options")
    await alerts.receive(event)
    await alerts.receive(event)
    // Resuming can replace the original pause marker, or change which job
    // paused. The original status alert must not fire twice.
    await alerts.receive(TaskEvent(threadId: event.threadId, runId: event.runId,
                                   status: .paused, label: event.label, messageId: UUID()))
    await alerts.receive(TaskEvent(threadId: event.threadId, runId: event.runId,
                                   status: .paused, label: event.label))
    try check(backend.notices.count == 1, "Duplicate or missing notification")
    let first = backend.notices[0]
    try check(first.title == "RGOS" && first.body == "A task needs your attention.", "Non-private notice")
    try check(first.thread == event.threadId, "Invalid alert click")
    try check(first.group == "rgos." + event.threadId.uuidString.lowercased() && MacNotice.test.group.isEmpty,
              "Mac grouping must use only the chat identifier")
    guard let message = event.messageId else { throw Failure(message: "Missing worker message ID") }
    let target = MacNotice.chatURL(event.threadId, message: message, at: base)
    try check(target.absoluteString == base.absoluteString + "/n/" + event.threadId.uuidString.lowercased() +
              "#m-" + message.uuidString.lowercased(),
              "Chat link changed host, port or route")
    var opened = [URL]()
    func open(_ thread: UUID?, _ message: UUID?) {
        opened.append(thread.map { MacNotice.chatURL($0, message: message, at: base) } ?? base)
    }
    MacNotice.respond(id: first.id, thread: first.thread?.uuidString, open: open)
    MacNotice.respond(id: first.id, thread: "https://example.invalid", open: open)
    MacNotice.respond(id: "untrusted", thread: event.threadId.uuidString, open: open)
    MacNotice.respond(id: MacNotice.test.id, thread: event.threadId.uuidString, open: open)
    try check(opened == [target, base], "Alert click accepted an invalid route or test chat")
    let done = TaskEvent(threadId: event.threadId, runId: event.runId,
                         status: .done, label: "  Launch\nvideo\u{202e}\tDay  ")
    alerts.setNames(true)
    await alerts.receive(done)
    try check(backend.notices.last?.title == "RGOS · Launch video Day", "Unsafe title or resume suppressed")
    try check(backend.notices.last?.group == first.group && backend.notices.last?.id != first.id,
              "A resumed task must remain in the same chat without replacing the earlier notice")
    let other = TaskEvent(threadId: UUID(), runId: UUID(), status: .done, label: "Other bot")
    let again = TaskEvent(threadId: event.threadId, runId: UUID(), status: .done, label: done.label)
    await alerts.receive(other)
    await alerts.receive(again)
    await alerts.receive(other)
    try check(backend.notices.count == 4, "Tasks were merged or duplicated")
    let second = backend.notices[2]
    try check(Set(backend.notices.map(\.id)).count == 4 &&
              second.title == "RGOS · Other bot" && second.group != first.group &&
              backend.notices.last?.group == first.group, "Tasks were merged or duplicated across chats")
    MacNotice.respond(id: second.id, thread: second.thread?.uuidString, open: open)
    MacNotice.respond(id: first.id, thread: first.thread?.uuidString, open: open)
    try check(opened.suffix(2) == [MacNotice.chatURL(other.threadId, at: base), target],
              "Multi-bot alert click did not return to its own chat")
    let failed = TaskEvent(threadId: event.threadId, runId: UUID(), status: .error, label: "Ignored")
    alerts.toggleMute(event.threadId)
    await alerts.receive(failed)
    try check(backend.notices.count == 4, "Muted task displayed")
    guard let saved = stored else { throw Failure(message: "Missing alert preferences") }
    let text = String(decoding: saved, as: UTF8.self)
    try check(!text.contains("Launch") && !text.contains("Ignored") && !text.contains(event.runId.uuidString),
              "Persisted private task details")
    let restored = TaskAlerts(backend: backend, saved: saved) { _ in }
    try check(restored.enabled && restored.names && restored.muted == [event.threadId],
              "Alert preferences didn't survive restart")
    await restored.receive(failed)
    try check(backend.notices.count == 4, "Mute lost on restart")
    restored.toggleMute(event.threadId)
    restored.setNames(false)
    try check(backend.notices.isEmpty, "Named notices retained after opting out of names")
    await restored.receive(TaskEvent(threadId: event.threadId, runId: UUID(), status: .error, label: "Ignored"))
    try check(backend.notices.last?.body == "A task could not finish.", "Unmuted failure suppressed")
    await restored.test()
    try check(backend.notices.last?.id == MacNotice.test.id && backend.notices.last?.thread == nil,
              "Unsafe test notification")
    let before = backend.notices.count
    await restored.test(thread: UUID())
    restored.toggleMute(event.threadId)
    await restored.test(thread: event.threadId)
    try check(backend.notices.count == before && restored.lastTest == nil, "Test targeted missing or muted chat")
    restored.toggleMute(event.threadId)
    await restored.test(thread: event.threadId)
    guard let probe = backend.notices.last else { throw Failure(message: "Missing test") }
    try check(restored.lastTest != nil && probe.title == "RGOS" && probe.thread == event.threadId
              && probe.body == MacNotice.test.body, "Test exposed a chat or changed target")
    let previous = opened.count
    MacNotice.respond(id: probe.id, thread: UUID().uuidString, open: open)
    MacNotice.respond(id: probe.id, thread: probe.thread?.uuidString, open: open)
    try check(opened.count == previous + 1 && opened.last == MacNotice.chatURL(event.threadId, at: base),
              "Test click accepted wrong chat or opened a message")
    restored.setNames(true)
    await restored.test(thread: event.threadId)
    try check(backend.notices.last?.title == "RGOS · Ignored", "Test ignored Mac name preference")
    let visible = backend.notices.count
    backend.checked = { restored.toggleMute(event.threadId) }
    await restored.test(thread: event.threadId)
    try check(backend.notices.count == visible && restored.lastTest == nil, "Test raced an active mute")
    backend.checked = { restored.disable() }
    await restored.test()
    backend.checked = nil
    try check(!restored.enabled && backend.notices.isEmpty, "Delivery raced opt-out")
    backend.allowed = false
    await alerts.test()
    try check(!alerts.enabled && alerts.problem != nil && backend.requests == 2, "Permission re-requested on revocation")

    // A group can emit several distinct answers for one completed run.
    backend.allowed = true
    await alerts.enable()
    let group = UUID(), run = UUID(), firstReply = UUID(), secondReply = UUID()
    let one = TaskEvent(threadId: group, runId: run, status: .done, label: "Film", messageId: firstReply, speaker: "Atlas")
    let two = TaskEvent(threadId: group, runId: run, status: .done, label: "Film", messageId: secondReply, speaker: "Nova")
    await alerts.receive(one)
    await alerts.receive(one)
    try check(backend.notices.count == 1 && backend.notices.first?.title == "RGOS", "Repeated or named private reply")
    alerts.setNames(true)
    await alerts.receive(two)
    try check(backend.notices.count == 2 && backend.notices.last?.title == "RGOS · Nova · Film" &&
              alerts.recent.first?.label == "Film", "Group reply replaced another bot or lost the mute label")
    let groupURL = MacNotice.chatURL(group, at: base)
    for (notice, reply) in zip(backend.notices, [firstReply, secondReply]) {
        MacNotice.respond(id: notice.id, thread: group.uuidString, open: open)
        try check(opened.last?.absoluteString == groupURL.absoluteString + "#m-" + reply.uuidString.lowercased(),
                  "Group reply did not open its own message")
    }
    let count = opened.count
    MacNotice.respond(id: first.id + ".invalid", thread: group.uuidString, open: open)
    try check(count == opened.count, "Malformed alert fragment accepted")
    let rerun = UUID()
    let pause = TaskEvent(threadId: group, runId: rerun, status: .paused, label: "Film")
    await alerts.receive(pause)
    await alerts.receive(TaskEvent(threadId: group, runId: rerun, status: .paused, label: "Film",
                                   messageId: UUID()))
    try check(backend.notices.count == 3, "Repeated handoff pause displayed twice")
    MacNotice.respond(id: backend.notices[2].id, thread: group.uuidString, open: open)
    try check(opened.last == groupURL, "Delegated pause pointed at a temporary marker")
    alerts.toggleMute(group)
    await alerts.receive(TaskEvent(threadId: group, runId: UUID(), status: .done, label: "Film",
                                 messageId: UUID(), speaker: "Nova"))
    try check(backend.notices.count == 3, "Group mute lost")
    alerts.disable()

    var frames = TaskFrames(channel: "private")
    var setups: [TaskFrames.Setup] = []
    let commands = "other open-composio\nprivate open-composio other\nprivate open-composio\n" +
        "private open-team-knowledge\nprivate open-team-tasks\nprivate open-team-tasks --extra\n" +
        "other open-team-knowledge\nprivate open-team-knowledge "
    for byte in commands.utf8 {
        frames.consume(Data([byte]), setup: { setups.append($0) }) { _ in }
    }
    try check(setups == [.composio], "Only exact setup requests from this worker can open settings")
    var parsed = [TaskEvent]()
    let valid = #"{"threadId":"\#(event.threadId)","runId":"\#(event.runId)","status":"done","label":"ok"}"#
    let input = "server output\nunrelated " + valid + "\nprivate " + String(repeating: "a", count: 4096) +
        "\nprivate " + valid.replacingOccurrences(of: "done", with: "working") +
        "\nprivate " + valid.replacingOccurrences(of: event.threadId.uuidString, with: "../bad") +
        "\nprivate " + valid + "\nprivate " + valid
    for byte in input.utf8 { frames.consume(Data([byte])) { parsed.append($0) } }
    try check(parsed.count == 1 && parsed.first?.threadId == event.threadId,
              "Failed to reject malformed, partial or intermediate frames")
}

@main @MainActor
private struct TestHost {
    static func main() async throws {
        try verifyPrivateHost()
        let args = CommandLine.arguments
        guard args.count == 6, let port = Int(args[3]), let foreign = Int(args[4]), let older = Int(args[5]),
              Set([port, foreign, older]).count == 3,
              [port, foreign, older].allSatisfy({ $0 > 1024 && $0 != 4317 }),
              args[2].hasSuffix("/synthetic-home"), !FileManager.default.fileExists(atPath: args[2])
        else { throw Failure(message: "Require a disposable profile and unused test ports.") }
        let resources = URL(fileURLWithPath: args[1])
        let home = URL(fileURLWithPath: args[2])
        let store = FakeStore()
        let orgo = FakeOrgoStore()
        let host = LocalServer(resources: resources, home: home, settings: store, orgo: orgo, port: port)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        func read(_ route: String) async throws -> [String: Any] {
            let (data, response) = try await session.data(from: host.url.appendingPathComponent(route))
            try check((response as? HTTPURLResponse)?.statusCode == 200, "Missing " + route)
            return try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
        }
        func verifySettings(_ expected: Bool) async throws {
            let status = try await read("api/integrations")
            let catalog = status["catalog"] as? [String: Any]
            let current = try await read("api/v1/auth/csrf")
            let token = current["csrf_token"] as? String
            try check(status.count == 4 && token?.isEmpty == false && (status["csrf"] as? String) == token &&
                      status["configured"] as? Bool == expected &&
                      status["nativeSetup"] as? Bool == true && catalog?.count == 2 &&
                      (catalog?["total"] as? Int ?? 0) > 2000 && catalog?["updated"] is String,
                      "Unexpected directory or private settings response")
        }
        func verifyOrgo(_ managed: Bool) async throws {
            // GET /api/computer would contact Orgo. Disconnect is local-only
            // and must be refused when the worker received a Keychain pair.
            let state = try await read("api/state")
            var request = URLRequest(url: host.url.appendingPathComponent("api/computer"))
            request.httpMethod = "POST"
            request.setValue(host.url.absoluteString, forHTTPHeaderField: "Origin")
            request.setValue(state["csrf"] as? String, forHTTPHeaderField: "X-CSRF-Token")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: ["action":"disconnect"])
            let (data, response) = try await session.data(for: request)
            let result = try JSONSerialization.jsonObject(with: data) as? [String:Any]
            try check((response as? HTTPURLResponse)?.statusCode == (managed ? 400 : 200), "Wrong Orgo ownership")
            if managed {
                try check((result?["error"] as? String)?.contains("host manages") == true, "Missing host guard")
            } else {
                try check(result?["configured"] as? Bool == false, "Expected no Orgo settings")
            }
            try check(!String(describing: result).contains("synthetic-orgo"), "Orgo key in response")
        }
        func verifyTasks() async throws {
            let status = try await read("api/team-tasks")
            try check(status["mode"] as? String == "local", "Expected the owner's local task board")
            try check(status["nativeSetup"] as? Bool != true, "Unexpected remote task setup")
        }
        func action(_ payload: [String: Any], csrf: String) async throws -> [String: Any] {
            var request = URLRequest(url: host.url.appendingPathComponent("api/action"))
            request.httpMethod = "POST"
            request.setValue(host.url.absoluteString, forHTTPHeaderField: "Origin")
            request.setValue(csrf, forHTTPHeaderField: "X-CSRF-Token")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: payload)
            let (data, response) = try await session.data(for: request)
            try check((response as? HTTPURLResponse)?.statusCode == 200, "Fixture action failed")
            return try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
        }
        var events = [TaskEvent]()
        host.taskAlert = { events.append($0) }
        func triggerAlert(thread: String) async throws -> TaskEvent {
            let state = try await read("api/state")
            try check(state["macAlerts"] as? Bool == true, "App-owned worker has no private alert listener")
            guard let csrf = state["csrf"] as? String else { throw Failure(message: "Missing test token") }
            let before = events.count
            // No enabled providers in the disposable home. The real task must
            // pause locally, emitting one terminal event and no partial updates.
            let run = try await action(["type": "send", "threadId": thread, "requestId": UUID().uuidString,
                                        "text": "Private fixture prompt"], csrf: csrf)
            for _ in 0..<100 {
                if events.count > before { break }
                try await Task.sleep(nanoseconds: 30_000_000)
            }
            guard events.count == before + 1, let event = events.last else {
                throw Failure(message: "Expected one worker alert, got " + String(events.count - before))
            }
            guard event.status == .paused,
                  event.threadId.uuidString.lowercased() == thread,
                  event.runId.uuidString.lowercased() == run["runId"] as? String,
                  event.label == "Fixture editor" else { throw Failure(message: "Invalid worker alert") }
            return event
        }

        let missing = LocalServer(resources: home, home: home, settings: store, port: port)
        do {
            try await missing.start()
            throw Failure(message: "Accepted missing Node binary")
        } catch LocalServer.Problem.node {}
        let occupied = LocalServer(resources: resources, home: home, settings: store, port: foreign)
        do {
            try await occupied.start()
            throw Failure(message: "Accepted another service")
        } catch LocalServer.Problem.port {}
        let stale = LocalServer(resources: resources, home: home, settings: store, orgo: orgo, port: older)
        for reason in ["missing", "different"] {
            do {
                try await stale.start()
                throw Failure(message: "Accepted an RGOS server with a \(reason) build ID")
            } catch LocalServer.Problem.differentBuild {}
        }
        try check(await orgo.reads == 0, "Consulted Orgo before acquiring an available port")
        try check(await store.reads == 0, "Consulted settings before acquiring an available port")
        let secret = try Composio(key: " synthetic-project-key ", user: " synthetic-user ")
        try check(secret.key == "synthetic-project-key" && secret.user == "synthetic-user", "Input trimming")
        for (key, user) in [("", "owner"), ("k ey", "owner"), ("k", ""), ("k", "new\nline"),
                            ("k", String(repeating: "a", count: 129)), (String(repeating: "b", count: 2049), "id")] {
            try check((try? Composio(key: key, user: user)) == nil, "Accepted invalid settings")
        }
        let id = "ABCDabcd-1234-1234-1234-123456789012"
        let computer = try OrgoSettings(id: " \(id) ", key: " sk_synthetic-orgo \n")
        try check(computer.fields == ["ORGO_API_KEY":"sk_synthetic-orgo", "RGOS_ORGO_COMPUTER_ID":id], "Orgo payload mismatch")
        for bad in ["", "sk_", "sk_clean key", "sk_bad\nkey", "key", "sk_é", "sk_" + String(repeating: "x", count: 2046)] {
            try check((try? OrgoSettings(id: id, key: bad)) == nil, "Accepted invalid Orgo key")
        }
        for bad in ["", "computer", id + "/", String(id.dropFirst()), id.replacingOccurrences(of: "-", with: "_")] {
            try check((try? OrgoSettings(id: bad, key: computer.key)) == nil, "Accepted invalid computer ID")
        }
        let other = LocalServer(resources: resources, home: home, settings: store, orgo: orgo, port: port)
        do {
            try await host.start()
            try check(host.ownsServer, "Did not acquire worker")
            do {
                try await missing.start()
                throw Failure(message: "Reused a worker without a local build ID")
            } catch LocalServer.Problem.build {}
            try await verifyTasks()
            try await verifyOrgo(false)
            let state = try await read("api/state")
            try check((state["bots"] as? [Any])?.isEmpty == true, "Expected fresh chat")
            let bot = try await action(["type": "createBot", "order": ["chatgpt"], "name": "Fixture editor"],
                                       csrf: state["csrf"] as? String ?? "")
            guard let thread = bot["threadId"] as? String else { throw Failure(message: "Missing test thread") }
            try await verifyAlerts(triggerAlert(thread: thread), base: host.url)
            try await verifySettings(false)
            var setupPrompts = 0
            host.openComposio = { setupPrompts += 1 }
            let current = try await read("api/state")
            var setupRequest = URLRequest(url: host.url.appendingPathComponent("api/integrations"))
            setupRequest.httpMethod = "POST"
            setupRequest.setValue(host.url.absoluteString, forHTTPHeaderField: "Origin")
            setupRequest.setValue(current["csrf"] as? String, forHTTPHeaderField: "X-CSRF-Token")
            setupRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
            setupRequest.httpBody = try JSONSerialization.data(withJSONObject: ["action":"openSetup"])
            let (_, setupResponse) = try await session.data(for: setupRequest)
            try check((setupResponse as? HTTPURLResponse)?.statusCode == 200, "Unexpected native setup response")
            for _ in 0..<100 {
                if setupPrompts > 0 { break }
                try await Task.sleep(nanoseconds: 30_000_000)
            }
            try check(setupPrompts == 1, "Expected one native setup prompt from the local connection screen")
            host.openComposio = nil
            // Old browser assets must never reopen retired setup dialogs.
            for route in ["team-knowledge", "team-tasks"] {
                setupRequest.url = host.url.appendingPathComponent("api/" + route)
                let (_, response) = try await session.data(for: setupRequest)
                try check(((response as? HTTPURLResponse)?.statusCode ?? 0) >= 400, "Retired setup action accepted")
            }
            for _ in 0..<24 { try await host.start() }
            try check(host.history.count == 20, "Unbounded history")
            try await other.start()
            try check(!other.ownsServer && host.ownsServer, "Reopen started a duplicate")
            try check(await store.reads == 1, "Consulted Keychain on reopen")
            try check(await orgo.reads == 1, "Consulted Orgo on reopen")
            do {
                try await other.configureOrgo(computer)
                throw Failure(message: "Set Orgo credentials on an external server")
            } catch Composio.Problem.existing {}
            do {
                try await other.configure(secret)
                throw Failure(message: "Set credentials on an external server")
            } catch Composio.Problem.existing {}
            try await other.stop()
            try check(try await host.ready(), "Stopped external worker")
            #if RGOS_TESTING
            let recovery = PrivateHost(system: FakeHostSystem(), recover: true)
            var recovered = false
            var exits = 0
            host.unexpectedExit = {
                exits += 1
                _ = recovery.scheduleRecovery {
                    Task { @MainActor in
                        do { try await host.start(); recovered = host.ownsServer }
                        catch { recovered = false }
                    }
                }
            }
            guard let pid = host.testWorkerPID, pid > 1, other.testWorkerPID == nil, kill(pid, SIGKILL) == 0
            else { throw Failure(message: "Could not exercise disposable worker recovery") }
            for _ in 0..<250 {
                if recovered { break }
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            try check(recovered && exits == 1 && host.testWorkerPID != pid, "Did not restart the disposable worker")
            try check(try await host.ready(), "Restarted host not ready")
            host.unexpectedExit = nil
            recovery.shutdown()
            #endif
            try await host.configure(secret)
            try await verifySettings(true)
            try await host.configureOrgo(computer)
            try await verifyOrgo(true)
            try await host.stop()
            try await host.start()
            try await verifyOrgo(true)
            await orgo.deny(true)
            do {
                try await host.configureOrgo(nil)
                throw Failure(message: "Removed locked Orgo settings")
            } catch OrgoSettings.Problem.keychain {}
            try check(host.ownsServer && host.orgoUnavailable, "Orgo access failure blocked local chat")
            try await verifyOrgo(false)
            await orgo.deny(false)
            try check(try await orgo.load()?.fields == computer.fields, "Lost locked Orgo settings")
            await orgo.corrupt()
            try await host.stop()
            try await host.start()
            try check(host.orgoUnavailable, "Ignored damaged Orgo settings")
            try await verifyOrgo(false)
            try await host.configureOrgo(try OrgoSettings(id: id, key: "sk_synthetic-orgo-replacement"))
            try await verifyOrgo(true)
            try await host.configureOrgo(nil)
            try await verifyOrgo(false)
            try check(try await orgo.load() == nil, "Removed Orgo key still present")
            try check(!host.orgoUnavailable && !host.history.joined().contains(computer.key), "Orgo status or log error")
            try await verifyTasks()
            try await verifySettings(true)
            _ = try await triggerAlert(thread: thread)
            try check(!host.history.joined().contains("Fixture editor"), "Alert title leaked to history")
            try check(try await store.load()?.key == secret.key, "Settings failed to round-trip")
            try await host.stop()
            try check(!(try await host.ready()), "Worker remained online")
            try await host.start()
            try await verifySettings(true)
            await store.deny(true)
            do {
                try await host.configure(nil)
                throw Failure(message: "Claimed to remove inaccessible settings")
            } catch Composio.Problem.keychain {}
            try check(host.ownsServer && host.settingsUnavailable, "Keychain denial blocked offline chat")
            try await verifySettings(false)
            await store.deny(false)
            try await host.configure(try Composio(key: "replacement-key", user: "synthetic-user"))
            try check(!host.settingsUnavailable, "Keychain denial stuck")
            try await verifySettings(true)
            try await host.configure(nil)
            try await verifySettings(false)
            try check(try await store.load() == nil, "Saved credentials survived removal")
            try check(!host.history.joined().contains("synthetic-"), "Logged secrets")
            try await host.stop()
            try check(!host.ownsServer, "Quit did not release worker")
        } catch {
            try? await other.stop()
            try? await host.stop()
            throw error
        }
    }
}
