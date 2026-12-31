import Foundation
import Darwin
import Security

// Don't follow a redirect from an unrelated server listening on our port.
private final class Loopback: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class LocalServer {
    enum Problem: LocalizedError {
        case node, unavailable, stopping, port, build, differentBuild
        var errorDescription: String? {
            switch self {
            case .node: return "Install Node.js 24 or later and rebuild the RGOS app."
            case .unavailable: return "The local server could not start. Check free space and whether another worker has this data folder open."
            case .stopping: return "The server is still finishing work. Try again in a moment."
            case .port: return "Another service is using the RGOS port. Close it before opening RGOS."
            case .build: return "This copy of RGOS is missing a valid build ID. Rebuild and reinstall the app."
            case .differentBuild: return "A different version of RGOS is running. Quit the other RGOS app or stop its server, then reopen this copy."
            }
        }
    }

    let url: URL
    let port: Int
    let home: URL
    let resources: URL
    private let buildID: String?
    private var worker: Process?
    private let client: URLSession
    private let settings: any SettingsStore
    private let orgo: (any OrgoStore)?
    private(set) var orgoUnavailable = false
    private(set) var settingsUnavailable = false
    private(set) var history = [String]()
    var ownsServer: Bool { worker?.isRunning == true }
    #if RGOS_TESTING
    var testWorkerPID: Int32? { ownsServer ? worker?.processIdentifier : nil }
    #endif
    var unexpectedExit: (() -> Void)?
    var openComposio: (() -> Void)?
    var taskAlert: ((TaskEvent) -> Void)?

    init(resources: URL, home: URL, settings: any SettingsStore,
         orgo: (any OrgoStore)? = nil, port: Int = 4317) {
        self.resources = resources
        let marker = resources.appendingPathComponent("dist/rgos-build.txt")
        if let value = try? String(contentsOf: marker, encoding: .utf8),
           value.range(of: #"\A[a-f0-9]{64}\n?\z"#, options: .regularExpression) != nil {
            self.buildID = String(value.prefix(64))
        } else {
            self.buildID = nil
        }
        self.home = home
        self.settings = settings
        self.orgo = orgo
        self.port = port
        self.url = URL(string: "http://127.0.0.1:\(port)")!
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.timeoutIntervalForRequest = 1
        config.timeoutIntervalForResource = 2
        config.httpCookieStorage = nil
        config.connectionProxyDictionary = [:]
        self.client = URLSession(configuration: config, delegate: Loopback(), delegateQueue: nil)
    }

    // Limit diagnostics to fixed lifecycle labels. Never record server output,
    // profiles, prompts, or sign-in codes to a log file.
    private func record(_ status: String) {
        history.append(Date().formatted(date: .omitted, time: .standard) + "  " + status)
        if history.count > 20 { history.removeFirst() }
    }

    func ready() async throws -> Bool {
        let pair: (Data, URLResponse)
        do {
            pair = try await client.data(from: url.appendingPathComponent("manifest.webmanifest"))
        } catch let error as URLError where error.code == .cannotConnectToHost {
            return false
        } catch { throw Problem.port }
        guard let response = pair.1 as? HTTPURLResponse, response.statusCode == 200,
              let manifest = try? JSONSerialization.jsonObject(with: pair.0) as? [String: Any],
              manifest["name"] as? String == "RGOS", manifest["start_url"] as? String == "/",
              manifest["display"] as? String == "standalone" else { throw Problem.port }
        guard let buildID else { throw Problem.build }
        guard response.value(forHTTPHeaderField: "X-RGOS-Build") == buildID else { throw Problem.differentBuild }
        return true
    }

    func configure(_ value: Composio?) async throws {
        let restart = ownsServer
        guard restart || value == nil else { throw Composio.Problem.existing }
        if restart { try await stop() }
        do {
            try await settings.save(value)
        } catch {
            if restart { try? await start() }
            throw error
        }
        if restart { try await start() }
    }

    func configureOrgo(_ value: OrgoSettings?) async throws {
        guard let orgo else { throw OrgoSettings.Problem.keychain }
        let restart = ownsServer
        guard restart || value == nil else { throw Composio.Problem.existing }
        if restart { try await stop() }
        do { try await orgo.save(value) }
        catch {
            if restart { try? await start() }
            throw error
        }
        if restart { try await start() }
    }

    func start() async throws {
        if try await ready() {
            record(ownsServer ? "Already running" : "Using existing RGOS server")
            return
        }
        guard !ownsServer else { throw Problem.stopping }
        guard let node = try? String(contentsOf: resources.appendingPathComponent("node.path"), encoding: .utf8),
              node.hasPrefix("/"), FileManager.default.isExecutableFile(atPath: node) else { throw Problem.node }
        guard buildID != nil else { throw Problem.build }
        let child = Process()
        child.executableURL = URL(fileURLWithPath: node)
        child.arguments = [resources.appendingPathComponent("bootstrap.mjs").path]
        child.currentDirectoryURL = resources
        child.environment = [
            "HOME": home.path,
            "PATH": URL(fileURLWithPath: node).deletingLastPathComponent().path +
                ":\(home.path)/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            "RGOS_PORT": String(port),
            "RGOS_DATA_DIR": home.appendingPathComponent(".rgos/data").path
        ]
        settingsUnavailable = false
        let pipe = Pipe()
        let channel = UUID().uuidString
        var startup = ["channel": channel]
        #if !RGOS_TESTING
        let item = PrivateItem(service: "local.rgos.launcher.vault", label: "RGOS Shared Vault")
        do {
            if let key = try item.read() {
                if key.count == 32 { startup["vaultKey"] = key.base64EncodedString() }
            } else if !FileManager.default.fileExists(atPath: home.appendingPathComponent(".rgos/data/vault.enc").path) {
                var bytes = [UInt8](repeating: 0, count: 32)
                guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
                    throw Composio.Problem.keychain
                }
                // A concurrent first launch must never overwrite the winning key.
                let fields: [String: Any] = [
                    kSecClass as String: kSecClassGenericPassword,
                    kSecAttrAccount as String: "owner",
                    kSecAttrService as String: item.service,
                    kSecAttrLabel as String: item.label,
                    kSecValueData as String: Data(bytes)
                ]
                let status = SecItemAdd(fields as CFDictionary, nil)
                guard status == errSecSuccess || status == errSecDuplicateItem,
                      let key = try item.read(), key.count == 32 else { throw Composio.Problem.keychain }
                startup["vaultKey"] = key.base64EncodedString()
            }
        } catch {
            record("Shared vault unavailable")
        }
        #endif
        do {
            if let entry = try await settings.load() {
                startup["COMPOSIO_API_KEY"] = entry.key
                startup["RGOS_COMPOSIO_USER_ID"] = entry.user
            }
        } catch {
            settingsUnavailable = true
            record("Composio settings unavailable")
        }
        orgoUnavailable = false
        do {
            if let computer = try await orgo?.load() {
                startup.merge(computer.fields) { _, new in new }
            }
        } catch {
            orgoUnavailable = true
            record("Orgo settings unavailable")
        }
        // A fresh frame prefix goes through the same bounded, one-shot stdin
        // as the optional settings. Neither appears in argv or the environment.
        try pipe.fileHandleForWriting.write(contentsOf: JSONEncoder().encode(startup))
        try pipe.fileHandleForWriting.close()
        let output = Pipe()
        child.standardInput = pipe.fileHandleForReading
        child.standardOutput = output
        child.standardError = FileHandle.nullDevice
        try child.run()
        worker = child
        readAlerts(output.fileHandleForReading, channel: channel, from: child)
        record("Starting local server")
        do {
            for _ in 0..<80 {
                try await Task.sleep(nanoseconds: 125_000_000)
                if try await ready() {
                    if !child.isRunning { worker = nil }
                    record(ownsServer ? "Local server ready" : "Using existing RGOS server")
                    child.terminationHandler = { [weak self] stopped in
                        Task { @MainActor in
                            guard let self, self.worker === stopped else { return }
                            self.worker = nil
                            self.record("Server exited")
                            self.unexpectedExit?()
                        }
                    }
                    return
                }
                if !child.isRunning { break }
            }
            throw Problem.unavailable
        } catch {
            record("Startup failed")
            try await stop()
            throw error
        }
    }

    // Consume stdout even with alerts disabled. Drain on a utility thread so
    // an idle worker never blocks the menu or the main actor.
    private func readAlerts(_ reader: FileHandle, channel: String, from child: Process) {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            var frames = TaskFrames(channel: channel)
            var bytes = [UInt8](repeating: 0, count: 4096)
            while true {
                // Darwin read returns as soon as a frame arrives. A Foundation
                // counted read may wait for the rest of the buffer or EOF.
                let count = bytes.withUnsafeMutableBytes { Darwin.read(reader.fileDescriptor, $0.baseAddress, $0.count) }
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { break }
                frames.consume(Data(bytes.prefix(count)), setup: { command in
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.worker === child, child.isRunning else { return }
                        switch command {
                        case .composio: self.openComposio?()
                        }
                    }
                }) { event in
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.worker === child, child.isRunning else { return }
                        self.taskAlert?(event)
                    }
                }
            }
        }
    }

    func stop() async throws {
        guard let child = worker else { return }
        child.terminationHandler = nil
        if child.isRunning { child.terminate() }
        for _ in 0..<120 {
            if !child.isRunning {
                worker = nil
                record("Local server stopped")
                return
            }
            try await Task.sleep(nanoseconds: 125_000_000)
        }
        throw Problem.stopping
    }
}
