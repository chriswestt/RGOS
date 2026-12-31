import Foundation

struct TaskEvent: Decodable, Sendable {
    enum Status: String, Decodable, Sendable {
        case done, paused, error
        var message: String {
            switch self {
            case .done: return "Your result is ready."
            case .paused: return "A task needs your attention."
            case .error: return "A task could not finish."
            }
        }
    }
    let threadId: UUID
    let runId: UUID
    let status: Status
    let label: String
    var messageId: UUID?
    var speaker: String?

    var name: String { clean(label) }
    var caption: String {
        guard let speaker, !clean(speaker).isEmpty else { return name }
        return clean(speaker + " · " + label)
    }
    private func clean(_ label: String) -> String {
        let breaks = CharacterSet.controlCharacters.union(.whitespacesAndNewlines)
        let text = label.components(separatedBy: breaks).filter { !$0.isEmpty }.joined(separator: " ")
        return String(text.unicodeScalars.prefix(80))
    }
}

// Reassemble split reads. Ignore unrelated stdout, partial frames at EOF
// and oversized lines. Never write worker output to disk.
struct TaskFrames {
    private let prefix: Data
    private var line = Data()
    init(channel: String) { prefix = Data((channel + " ").utf8) }

    enum Setup: String {
        case composio = "open-composio"
    }

    mutating func consume(_ bytes: Data, setup: (Setup) -> Void = { _ in }, emit: (TaskEvent) -> Void) {
        for byte in bytes {
            if byte != 10 {
                if line.count <= 1024 { line.append(byte) }
                continue
            }
            defer { line.removeAll(keepingCapacity: true) }
            guard line.count <= 1024, line.starts(with: prefix) else { continue }
            let payload = line.dropFirst(prefix.count)
            if let command = Setup(rawValue: String(decoding: payload, as: UTF8.self)) {
                setup(command)
                continue
            }
            guard let event = try? JSONDecoder().decode(TaskEvent.self, from: payload)
            else { continue }
            emit(event)
        }
    }
}

struct MacNotice: Sendable {
    let id: String
    let title: String
    let body: String
    let thread: UUID?

    // Group notices from the same chat in Notification Center without
    // collapsing distinct tasks or exposing a name as the grouping key.
    var group: String { thread.map { "rgos." + $0.uuidString.lowercased() } ?? "" }

    static let test = MacNotice(id: "rgos.test", title: "RGOS",
                                body: "This is a test alert from RGOS.", thread: nil)

    // Only opaque thread and message IDs cross the notification click boundary.
    // Never navigate to a URL supplied by a notification or by a model.
    static func respond(id: String, thread: String?, open: (UUID?, UUID?) -> Void) {
        if id == test.id { return open(nil, nil) }
        let parts = id.components(separatedBy: ".")
        if parts.count == 3, parts[0] == "rgos", parts[1] == "test",
           let thread, let target = UUID(uuidString: thread), UUID(uuidString: parts[2]) == target {
            return open(target, nil)
        }
        guard (parts.count == 3 || parts.count == 4), parts[0] == "rgos", UUID(uuidString: parts[1]) != nil,
              TaskEvent.Status(rawValue: parts[2]) != nil,
              let thread, let target = UUID(uuidString: thread) else { return }
        if parts.count == 4 {
            guard let message = UUID(uuidString: parts[3]) else { return }
            open(target, message)
        } else {
            open(target, nil)
        }
    }

    static func chatURL(_ thread: UUID, message: UUID? = nil, at base: URL) -> URL {
        let url = base.appendingPathComponent("n").appendingPathComponent(thread.uuidString.lowercased())
        guard let message, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        parts.fragment = "m-" + message.uuidString.lowercased()
        return parts.url ?? url
    }
}

@MainActor
protocol AlertBackend: AnyObject {
    func request() async throws -> Bool
    func authorized() async -> Bool
    func deliver(_ notice: MacNotice) async throws
    func clear()
}

@MainActor
final class TaskAlerts {
    private struct Choices: Codable {
        var enabled = false
        var names = false
        var muted = Set<UUID>()
    }
    private var choices: Choices
    private let backend: any AlertBackend
    private let save: (Data) -> Void
    private var seen = [String]()
    private var generation = 0
    private(set) var asking = false
    private(set) var problem: String?
    private(set) var lastTest: Date?
    private(set) var recent = [(id: UUID, label: String)]()

    var enabled: Bool { choices.enabled }
    var names: Bool { choices.names }
    var muted: Set<UUID> { choices.muted }

    init(backend: any AlertBackend, saved: Data?, save: @escaping (Data) -> Void) {
        self.backend = backend
        self.save = save
        if let saved, saved.count <= 16384,
           let options = try? JSONDecoder().decode(Choices.self, from: saved),
           options.muted.count <= 256 {
            choices = options
        } else {
            choices = Choices()
        }
    }

    private func persist() {
        if let data = try? JSONEncoder().encode(choices) { save(data) }
    }

    // Only a click on Enable Mac alerts may request system permission.
    func enable() async {
        guard !enabled, !asking else { return }
        asking = true
        let version = generation
        defer { asking = false }
        do {
            let granted = try await backend.request()
            guard generation == version else { return }
            guard granted else { return disable(denied: true) }
            choices.enabled = true
            problem = nil
            persist()
        } catch {
            problem = "Could not request permission. Check System Settings → Notifications → RGOS."
        }
    }

    func disable(denied: Bool = false) {
        generation += 1
        choices.enabled = false
        choices.names = false
        lastTest = nil
        recent.removeAll()
        problem = denied ? "Allow RGOS in System Settings → Notifications, then enable Mac alerts again." : nil
        backend.clear()
        persist()
    }

    func setNames(_ value: Bool) {
        guard enabled else { return }
        choices.names = value
        if !value { backend.clear() }
        persist()
    }

    func toggleMute(_ id: UUID) {
        guard enabled else { return }
        if choices.muted.remove(id) == nil {
            guard muted.count < 256 else { return }
            choices.muted.insert(id)
        }
        persist()
    }

    func receive(_ event: TaskEvent) async {
        guard enabled else { return }
        let thread = event.threadId
        let status = "rgos." + event.runId.uuidString + "." + event.status.rawValue
        let id = status + (event.messageId.map { "." + $0.uuidString } ?? "")
        // A retry can pause on a new step. Only individual bot answers are
        // separate alerts within a single run and status. Keep the tap target
        // independent of this deduplication key.
        let marker = event.status == .done && event.speaker != nil ? id : status
        guard !seen.contains(marker) else { return }
        seen.append(marker)
        if seen.count > 256 { seen.removeFirst() }
        recent.removeAll { $0.id == thread }
        recent.insert((thread, event.name), at: 0)
        if recent.count > 24 { recent.removeLast() }
        guard !muted.contains(thread) else { return }
        await post(id: id, body: event.status.message, thread: thread, label: event.caption)
    }

    func test(thread: UUID? = nil) async {
        lastTest = nil
        if let thread {
            // The menu can outlive recent entries and their mute settings.
            guard !muted.contains(thread), let entry = recent.first(where: { $0.id == thread }) else { return }
            await post(id: MacNotice.test.id + "." + thread.uuidString, body: MacNotice.test.body,
                       thread: thread, label: entry.label)
        } else {
            await post(id: MacNotice.test.id, body: MacNotice.test.body, thread: nil, label: "")
        }
    }

    private func post(id: String, body: String, thread: UUID?, label: String) async {
        guard enabled else { return }
        let version = generation
        let allowed = await backend.authorized()
        guard enabled, generation == version else { return }
        guard allowed else { return disable(denied: true) }
        if let thread, muted.contains(thread) { return }
        let named = names && !label.isEmpty
        do {
            try await backend.deliver(MacNotice(id: id, title: named ? "RGOS · " + label : "RGOS",
                                                body: body, thread: thread))
            if version != generation || (named && !names) { backend.clear(); return }
            if id == MacNotice.test.id || id.hasPrefix(MacNotice.test.id + ".") { lastTest = Date() }
            problem = nil
        } catch {
            guard version == generation else { return }
            problem = "Could not display a Mac alert. Check System Settings → Notifications → RGOS."
        }
    }
}
