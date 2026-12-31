import Foundation
import UserNotifications

// Only the signed GUI app instantiates the system backend. Tests link a
// memory-only replacement and never access the user's notification center.
@MainActor
final class MacNotifications: NSObject, AlertBackend, UNUserNotificationCenterDelegate {
    private let center = UNUserNotificationCenter.current()
    var open: ((UUID?, UUID?) -> Void)?

    func install() {
        center.delegate = self
    }

    func request() async throws -> Bool {
        try await center.requestAuthorization(options: [.alert])
    }

    func authorized() async -> Bool {
        await center.notificationSettings().authorizationStatus == .authorized
    }

    func deliver(_ notice: MacNotice) async throws {
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.body = notice.body
        content.threadIdentifier = notice.group
        if let thread = notice.thread {
            content.userInfo = ["thread": thread.uuidString]
        }
        try await center.add(UNNotificationRequest(identifier: notice.id, content: content, trigger: nil))
    }

    func clear() {
        center.removeAllPendingNotificationRequests()
        center.removeAllDeliveredNotifications()
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                             willPresent notification: UNNotification,
                                             withCompletionHandler reply: @escaping (UNNotificationPresentationOptions) -> Void) {
        reply([.banner, .list])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                             didReceive response: UNNotificationResponse,
                                             withCompletionHandler reply: @escaping () -> Void) {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return reply() }
        let request = response.notification.request
        let id = request.identifier
        let thread = request.content.userInfo["thread"] as? String
        Task { @MainActor in
            MacNotice.respond(id: id, thread: thread) { self.open?($0, $1) }
            reply()
        }
    }
}
