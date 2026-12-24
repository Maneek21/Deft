import UserNotifications
#if DEFT_TESTS
@testable import Deft // Only in the unit tests, which run this class inside the app.
#endif

/// Replaces Apple's general text with the decrypted message. If anything is wrong, the general text stays.
final class NotificationService: UNNotificationServiceExtension {
    // The system's calls come on different threads, also at the same moment.
    private let lock = NSLock()
    private var deliver: ((UNNotificationContent) -> Void)?
    private var best: UNNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        let general = generalContent(request.content)
        lock.withLock {
            deliver = contentHandler
            best = general
        }
        guard let record = PushStore.load(), let content = readContent(request.content, record: record) else { return finish() }
        lock.withLock { best = content }
        // As in a browser, a newer message with the same tag takes the older one's place.
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { shown in
            let older = shown.filter { $0.request.content.threadIdentifier == content.threadIdentifier }.map(\.request.identifier)
            center.removeDeliveredNotifications(withIdentifiers: older)
            self.finish()
        }
    }

    override func serviceExtensionTimeWillExpire() {
        finish()
    }

    /// Answers with the best there is so far. Only the first call finds someone to answer.
    private func finish() {
        let (deliver, content) = lock.withLock {
            defer { self.deliver = nil }
            return (self.deliver, best)
        }
        if let content { deliver?(content) }
    }
}
