import Foundation

// The builder passes a freshly packaged app and a private scratch directory.
// Run against synthetic installations, never against a running copy.
@main
struct UpdateTests {
    static func main() throws {
        let fm = FileManager.default
        let source = URL(fileURLWithPath: CommandLine.arguments[1])
        let root = URL(fileURLWithPath: CommandLine.arguments[2]).appendingPathComponent(UUID().uuidString)
        let apps = root.appendingPathComponent("Applications")
        try fm.createDirectory(at: apps, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }
        let target = apps.appendingPathComponent("RGOS.app")
        let shortcut = root.appendingPathComponent("Desktop Link.app")
        let profile = root.appendingPathComponent("chat.db")
        let pin = CommandLine.arguments[3]
        let build = try LocalBuild(source)
        precondition(build.signature == pin && build.version > 1)
        try Data("leave alone".utf8).write(to: profile)
        let update = Update(source: source, installed: target, pin: pin)
        func reject(_ expected: UpdateError, _ request: Update, idle: @escaping () -> Bool = { true },
                    confirm: @escaping (Int, Int) -> Bool = { _,_ in preconditionFailure("unexpected approval") }) throws {
            do {
                _ = try request.install(idle: idle, confirm: confirm)
                preconditionFailure("unexpected install")
            } catch let error as UpdateError {
                precondition(error == expected, "expected \(expected), got \(error)")
            }
        }
        try reject(.missing, update)
        try fm.createSymbolicLink(at: target, withDestinationURL: source)
        try reject(.invalid, update)
        try fm.removeItem(at: target)
        try fm.copyItem(at: source, to: target)
        try fm.createSymbolicLink(at: shortcut, withDestinationURL: target)
        try reject(.current, update)
        try reject(.invalid, Update(source: source, installed: target, pin: "other"))
        let plist = target.appendingPathComponent("Contents/Info.plist")
        let info = NSMutableDictionary(contentsOf: plist)!
        let previousNumber = min(17, build.version - 1)
        info["CFBundleVersion"] = String(previousNumber)
        try info.write(to: plist)
        try reject(.invalid, update)
        let sign = Process()
        sign.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        sign.arguments = ["--force", "--sign", "-", target.path]
        try sign.run()
        sign.waitUntilExit()
        precondition(sign.terminationStatus == 0)
        let old = try LocalBuild(target)
        precondition(old.version == previousNumber)
        let damaged = root.appendingPathComponent("Damaged.app")
        try fm.copyItem(at: source, to: damaged)
        let file = damaged.appendingPathComponent("Contents/Resources/dist/index.html")
        try Data("modified".utf8).write(to: file)
        try reject(.invalid, Update(source: damaged, installed: target, pin: pin))
        try reject(.running, update, idle: { false })
        try reject(.cancelled, update, confirm: { _, _ in false })
        var count = 0
        try reject(.running, update, idle: { count += 1; return count == 1 }, confirm: { _, _ in true })
        let original = root.appendingPathComponent("Original.app")
        try reject(.changed, update, confirm: { _, _ in
            do {
                try fm.moveItem(at: target, to: original)
                try fm.copyItem(at: source, to: target)
                return true
            } catch { preconditionFailure("could not simulate a concurrent update") }
        })
        let concurrent = try LocalBuild(target)
        precondition(concurrent == build)
        try fm.removeItem(at: target)
        try fm.moveItem(at: original, to: target)
        let afterCancel = try LocalBuild(target)
        let names = try fm.contentsOfDirectory(atPath: apps.path)
        precondition(afterCancel == old && names == ["RGOS.app"])
        print("PASS missing, linked, modified and mismatched apps, same build, running app, cancellation, last-second restart and concurrent replacement")
        let backup = try update.install(idle: { true }) { from, to in
            from == previousNumber && to == build.version
        }
        let updated = try LocalBuild(shortcut.resolvingSymlinksInPath())
        let saved = try LocalBuild(backup)
        let untouched = try Data(contentsOf: profile)
        precondition(updated == build && saved == old && untouched == Data("leave alone".utf8))
        try reject(.current, update)
        try reject(.current, Update(source: backup, installed: target, pin: old.signature))
        print("PASS build \(previousNumber) → \(build.version), retained shortcut, original app and profile, no downgrade")
    }
}
