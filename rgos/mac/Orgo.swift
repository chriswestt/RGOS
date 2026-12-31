import Foundation

// Only an explicitly entered pair goes into Keychain. Never inspect a
// previous computer database or try a credential against the provider here.
struct OrgoSettings: Sendable {
    enum Problem: LocalizedError {
        case invalid, keychain
        var errorDescription: String? {
            switch self {
            case .invalid: return "Enter an existing Orgo computer ID in UUID format and an API key beginning with sk_."
            case .keychain: return "Unable to access the RGOS Orgo item in Keychain. Check access and try again."
            }
        }
    }
    let id: String
    let key: String

    init(id: String, key: String) throws {
        let id = id.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard id.utf8.count == 36, UUID(uuidString: id) != nil,
              key.hasPrefix("sk_"), (4...2048).contains(key.utf8.count),
              key.utf8.allSatisfy({ (33...126).contains($0) })
        else { throw Problem.invalid }
        self.id = id
        self.key = key
    }
    var fields: [String: String] { ["ORGO_API_KEY": key, "RGOS_ORGO_COMPUTER_ID": id] }

    func encoded() throws -> Data { try JSONEncoder().encode(fields) }
    init(data: Data) throws {
        guard let fields = try? JSONDecoder().decode([String:String].self, from: data),
              fields.count == 2, let key = fields["ORGO_API_KEY"], let id = fields["RGOS_ORGO_COMPUTER_ID"]
        else { throw Problem.keychain }
        try self.init(id: id, key: key)
    }
}

protocol OrgoStore: Actor {
    func load() throws -> OrgoSettings?
    func save(_ settings: OrgoSettings?) throws
}

actor OrgoKeychain: OrgoStore {
    private let item = PrivateItem(service: "local.rgos.launcher.orgo", label: "RGOS Orgo")
    func load() throws -> OrgoSettings? {
        do {
            guard try item.existsWithoutPrompt() else { return nil }
            return try item.read().map { try OrgoSettings(data: $0) }
        } catch { throw OrgoSettings.Problem.keychain }
    }
    func save(_ settings: OrgoSettings?) throws {
        do {
            if settings == nil, try !item.existsWithoutPrompt() { return }
            try item.write(settings?.encoded())
        } catch { throw OrgoSettings.Problem.keychain }
    }
}
