import Foundation
import Security
import LocalAuthentication

struct Composio: Sendable {
    enum Problem: LocalizedError {
        case invalid, keychain, existing
        var errorDescription: String? {
            switch self {
            case .invalid: return "Enter a project API key without spaces and a user ID of up to 128 characters."
            case .keychain: return "Unable to access the RGOS Composio item in Keychain. Check access and try again."
            case .existing: return "Another copy of the server is running. Stop it where you started it, then choose Open RGOS and try again."
            }
        }
    }
    let key: String
    let user: String

    init(key: String, user: String) throws {
        let key = key.trimmingCharacters(in: .whitespacesAndNewlines)
        let user = user.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...2048).contains(key.utf8.count), key.utf8.allSatisfy({ (33...126).contains($0) }),
              (1...128).contains(user.utf16.count), user.rangeOfCharacter(from: .controlCharacters) == nil
        else { throw Problem.invalid }
        self.key = key
        self.user = user
    }

    func encoded() throws -> Data {
        try JSONEncoder().encode(["COMPOSIO_API_KEY": key, "RGOS_COMPOSIO_USER_ID": user])
    }

    init(data: Data) throws {
        guard let fields = try? JSONDecoder().decode([String:String].self, from: data),
              let key = fields["COMPOSIO_API_KEY"], let user = fields["RGOS_COMPOSIO_USER_ID"]
        else { throw Problem.keychain }
        try self.init(key: key, user: user)
    }
}

protocol SettingsStore: Actor {
    func load() throws -> Composio?
    func save(_ settings: Composio?) throws
}

// Keep the two values together in the encrypted payload of one local Keychain
// item. No user-specific information goes into its searchable attributes.
actor ComposioKeychain: SettingsStore {
    private let item = PrivateItem(service: "local.rgos.launcher.composio", label: "RGOS Composio")
    func load() throws -> Composio? {
        try item.read().map { try Composio(data: $0) }
    }
    func save(_ settings: Composio?) throws {
        try item.write(settings?.encoded())
    }
}

struct PrivateItem {
    let service: String
    let label: String
    private var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "owner"
        ]
    }

    // Check existence only. In particular, don't ask an owner who never
    // configured an optional connection to unlock a keychain at startup.
    func existsWithoutPrompt() throws -> Bool {
        let context = LAContext()
        context.interactionNotAllowed = true
        var search = query
        search[kSecUseAuthenticationContext as String] = context
        search[kSecMatchLimit as String] = kSecMatchLimitOne
        let status = SecItemCopyMatching(search as CFDictionary, nil)
        if status == errSecItemNotFound { return false }
        guard status == errSecSuccess else { throw Composio.Problem.keychain }
        return true
    }

    func read() throws -> Data? {
        var search = query
        search[kSecMatchLimit as String] = kSecMatchLimitOne
        search[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(search as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Composio.Problem.keychain }
        return data
    }

    func write(_ settings: Data?) throws {
        guard let settings else {
            let status = SecItemDelete(query as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw Composio.Problem.keychain }
            return
        }
        let fields: [String: Any] = [
            kSecAttrLabel as String: label,
            kSecValueData as String: settings
        ]
        let entry = query.merging(fields) { _, new in new }
        var status = SecItemAdd(entry as CFDictionary, nil)
        if status == errSecDuplicateItem {
            status = SecItemUpdate(query as CFDictionary, fields as CFDictionary)
        }
        guard status == errSecSuccess else { throw Composio.Problem.keychain }
    }
}
