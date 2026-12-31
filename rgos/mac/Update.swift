// Standalone local updater. No network downloads, admin rights or forced quits.
import AppKit
import Darwin
import Security

private let manager = FileManager.default
private let identifier = "local.rgos.launcher"

enum UpdateError: Error, Equatable {
    case running, invalid, changed, current, missing, cancelled
}

struct LocalBuild: Equatable {
    let version: Int
    let signature: String

    init(_ url: URL) throws {
        let contents = url.appendingPathComponent("Contents")
        guard (try? manager.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType) == .typeDirectory,
              let info = NSDictionary(contentsOf: contents.appendingPathComponent("Info.plist")),
              info["CFBundleIdentifier"] as? String == identifier,
              info["CFBundleExecutable"] as? String == "RGOS",
              let number = info["CFBundleVersion"] as? String,
              let build = Int(number), build > 0 else { throw UpdateError.invalid }
        var code: SecStaticCode?
        var signed: CFDictionary?
        let flags = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckNestedCode | kSecCSCheckAllArchitectures)
        guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess,
              let code,
              SecStaticCodeCheckValidity(code, flags, nil) == errSecSuccess,
              SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &signed) == errSecSuccess,
              let hash = (signed as? [String: Any])?[kSecCodeInfoUnique as String] as? Data,
              !hash.isEmpty else { throw UpdateError.invalid }
        version = build
        signature = hash.map { String(format: "%02x", $0) }.joined()
    }
}

struct Update {
    let source: URL
    let installed: URL
    let pin: String

    func install(idle: () -> Bool, confirm: (Int, Int) -> Bool) throws -> URL {
        let folder = installed.deletingLastPathComponent()
        guard installed.lastPathComponent == "RGOS.app",
              (try? manager.attributesOfItem(atPath: folder.path)[.type] as? FileAttributeType) == .typeDirectory,
              manager.fileExists(atPath: installed.path) else { throw UpdateError.missing }
        let next = try LocalBuild(source)
        guard next.signature == pin else { throw UpdateError.invalid }
        let prior = try LocalBuild(installed)
        guard next.version > prior.version else { throw UpdateError.current }
        guard idle() else { throw UpdateError.running }
        guard confirm(prior.version, next.version) else { throw UpdateError.cancelled }

        // Copy and verify on the same volume before exchanging directory entries.
        // The old bundle remains available even if the updater exits during the swap.
        let staging = folder.appendingPathComponent(".rgos-update-" + UUID().uuidString)
        try manager.createDirectory(at: staging, withIntermediateDirectories: false,
                                    attributes: [.posixPermissions: 0o700])
        let saved = staging.appendingPathComponent("RGOS before build \(next.version).app")
        var exchanged = false
        defer { if !exchanged { try? manager.removeItem(at: staging) } }
        try manager.copyItem(at: source, to: saved)
        guard try LocalBuild(saved) == next, try LocalBuild(installed) == prior else { throw UpdateError.changed }
        let nodeFile = saved.appendingPathComponent("Contents/Resources/node.path")
        guard let node = try? String(contentsOf: nodeFile, encoding: .utf8),
              node.hasPrefix("/"), manager.isExecutableFile(atPath: node) else { throw UpdateError.invalid }
        guard idle() else { throw UpdateError.running }
        guard renamex_np(installed.path, saved.path, UInt32(RENAME_SWAP)) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        exchanged = true
        return saved
    }
}

enum WorkerPort {
    static func available(_ port: UInt16) -> Bool {
        // An older standalone worker can remain after the menu bar app closes.
        // Check the port without contacting the worker or reading private state.
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        // Connections from a clean shutdown can still be in TIME_WAIT.
        // Reuse only closed connections. An active listener must still block us.
        var reuse: Int32 = 1
        guard setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse,
                         socklen_t(MemoryLayout<Int32>.size)) == 0 else { return false }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        addr.sin_port = port.bigEndian
        return withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
            }
        }
    }
}

#if !UPDATE_TEST
@main
@MainActor
struct UpdateApp {
    static func idle() -> Bool {
        if NSRunningApplication.runningApplications(withBundleIdentifier: identifier).contains(where: { !$0.isTerminated }) { return false }
        return WorkerPort.available(4317)
    }

    static func ask(_ title: String, _ detail: String, _ buttons: String...) -> Bool {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        for button in buttons { alert.addButton(withTitle: button) }
        return alert.runModal() == .alertFirstButtonReturn
    }

    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        DispatchQueue.main.async {
            app.activate(ignoringOtherApps: true)
            runUpdate()
            app.terminate(nil)
        }
        app.run()
    }

    static func runUpdate() {
        let installed = manager.homeDirectoryForCurrentUser.appendingPathComponent("Applications/RGOS.app")
        let source = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("RGOS.app")
        let pin = Bundle.main.object(forInfoDictionaryKey: "RGOSBuildHash") as? String ?? ""
        let update = Update(source: source, installed: installed, pin: pin)
        while true {
            do {
                let backup = try update.install(idle: idle) { previous, new in
                    ask("Update RGOS from build \(previous) to \(new)?",
                        "Your Desktop shortcut will open the new version. We’ll keep the previous app. This updates the app only. Make a separate backup of your chats before upgrading.",
                        "Update RGOS", "Cancel")
                }
                if ask("RGOS is updated", "Your Desktop shortcut is ready. The previous app is saved in a private folder in Applications.",
                       "Done", "Show Previous App") == false {
                    NSWorkspace.shared.activateFileViewerSelecting([backup])
                }
            } catch UpdateError.running {
                let open = NSRunningApplication.runningApplications(withBundleIdentifier: identifier).contains { !$0.isTerminated }
                if ask(open ? "Quit RGOS first" : "Local port 4317 is busy",
                       open ? "Finish active work and choose Quit RGOS from the menu bar. Closing the window keeps RGOS running." :
                           "Wait a moment for shutdown. If you started a separate local server, stop it before retrying.",
                       "Try Again", "Cancel") { continue }
            } catch UpdateError.cancelled {
                return
            } catch UpdateError.current {
                _ = ask("Already up to date", "Your installed version is the same or newer.", "Done")
            } catch UpdateError.missing {
                _ = ask("No installation found", "This updater looks for RGOS.app in your personal Applications folder. For a first install, open the included RGOS.app directly.", "Done")
            } catch {
                _ = ask("Update stopped", "Your installed app is unchanged. Keep this updater beside the matching RGOS.app and check the Mac setup guide.", "Done")
            }
            return
        }
    }
}
#endif
