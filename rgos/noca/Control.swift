// A small app that owns the macOS permissions for NVIDIA NOCA's controller.
// macOS asks for "RGOS Computer Control" by name, and the controller it starts
// inherits the answer. It restarts the controller once access is allowed.
import ApplicationServices
import Foundation

let args = CommandLine.arguments
// macOS can keep an old answer for the life of a process. Ask from a new one.
if args.count == 2, args[1] == "--check" {
    exit(CGPreflightScreenCaptureAccess() && AXIsProcessTrusted() ? 0 : 1)
}
guard args.count == 2 else { exit(2) }
let controller = args[1]

func allowed() -> Bool {
    let check = Process()
    check.executableURL = URL(fileURLWithPath: Bundle.main.executablePath ?? args[0])
    check.arguments = ["--check"]
    do { try check.run() } catch { return false }
    check.waitUntilExit()
    return check.terminationStatus == 0
}
func start() -> Process {
    let child = Process()
    child.executableURL = URL(fileURLWithPath: controller)
    do { try child.run() } catch { exit(1) }
    return child
}

var ready = allowed()
var child = start()
signal(SIGTERM, SIG_IGN)
let stop = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
stop.setEventHandler { child.terminate(); exit(0) }
stop.resume()
if !ready {
    if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
    let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
    _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
}
while true {
    Thread.sleep(forTimeInterval: ready ? 5 : 2)
    if !child.isRunning { exit(1) } // launchd starts both again
    if !ready && allowed() {
        ready = true
        child.terminate()
        child.waitUntilExit()
        child = start()
    }
}
