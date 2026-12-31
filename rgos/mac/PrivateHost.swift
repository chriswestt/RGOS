import Foundation
import ServiceManagement
import IOKit.ps

// No persistent daemon or system-wide power preference. Login is managed by
// macOS. Only this app's worker may hold the temporary idle-sleep activity.
enum LoginItemState: String {
    case off = "Off", enabled = "On", approval = "Needs approval", unsupported = "Unavailable"
}

@MainActor
protocol HostSystem: AnyObject {
    var login: LoginItemState { get }
    var onAC: Bool { get }
    func setLogin(_ enabled: Bool) throws
    func holdIdleSleep(_ enabled: Bool)
}

@MainActor
final class MacHostSystem: HostSystem {
    private var activity: NSObjectProtocol?
    var login: LoginItemState {
        guard #available(macOS 13, *) else { return .unsupported }
        switch SMAppService.mainApp.status {
        case .notRegistered: return .off
        case .enabled: return .enabled
        case .requiresApproval: return .approval
        default: return .unsupported
        }
    }
    func setLogin(_ enabled: Bool) throws {
        guard #available(macOS 13, *) else { return }
        if enabled { try SMAppService.mainApp.register() }
        else { try SMAppService.mainApp.unregister() }
    }
    var onAC: Bool {
        guard let source = IOPSGetProvidingPowerSourceType(nil)?.takeUnretainedValue() else { return false }
        return (source as String) == kIOPMACPowerKey
    }
    func holdIdleSleep(_ enabled: Bool) {
        if enabled && activity == nil {
            activity = ProcessInfo.processInfo.beginActivity(options: [.idleSystemSleepDisabled],
                                                             reason: "Private RGOS host on AC power")
        } else if !enabled, let current = activity {
            ProcessInfo.processInfo.endActivity(current)
            activity = nil
        }
    }
}

@MainActor
final class PrivateHost {
    let system: any HostSystem
    private var monitor: Task<Void, Never>?
    private var pending: Task<Void, Never>?
    private var attempts: [TimeInterval] = []
    private(set) var awake = false
    private(set) var delay: Int?
    var recover: Bool { didSet { if !recover { cancelRecovery() } } }
    var keepAwake: Bool

    init(system: any HostSystem, recover: Bool = false, keepAwake: Bool = false) {
        self.system = system
        self.recover = recover
        self.keepAwake = keepAwake
    }

    func syncPower(ownsServer: Bool) {
        let watch = ownsServer && keepAwake
        let hold = watch && system.onAC
        if hold != awake {
            awake = hold
            system.holdIdleSleep(hold)
        }
        if !watch {
            monitor?.cancel()
            monitor = nil
        } else if monitor == nil {
            monitor = Task { [weak self] in
                while !Task.isCancelled {
                    do { try await Task.sleep(nanoseconds: 15_000_000_000) } catch { return }
                    guard let self else { return }
                    self.syncPower(ownsServer: true)
                }
            }
        }
    }

    // Keep the crash history across successful relaunches so a worker that
    // starts and immediately exits cannot create an endless restart loop.
    func scheduleRecovery(now: TimeInterval = ProcessInfo.processInfo.systemUptime,
                          retry: @MainActor @escaping () -> Void) -> Int? {
        guard recover else { return nil }
        if let delay { return delay }
        attempts.removeAll { now - $0 >= 300 }
        let intervals = [3, 15, 60]
        guard attempts.count < intervals.count else { return nil }
        let seconds = intervals[attempts.count]
        attempts.append(now)
        delay = seconds
        pending = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: UInt64(seconds) * 1_000_000_000) }
            catch { return }
            guard let self, self.recover, !Task.isCancelled else { return }
            self.delay = nil
            self.pending = nil
            retry()
        }
        return seconds
    }

    func cancelRecovery(reset: Bool = true) {
        pending?.cancel()
        pending = nil
        delay = nil
        if reset { attempts.removeAll() }
    }

    func shutdown() {
        cancelRecovery()
        syncPower(ownsServer: false)
    }

    var powerLabel: String {
        if !keepAwake { return "System settings" }
        return awake ? "Idle sleep paused on AC" : "Waiting for power or local worker"
    }
}
