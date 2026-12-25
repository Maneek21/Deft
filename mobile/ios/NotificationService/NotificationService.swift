import UserNotifications
#if DEFT_TESTS
@testable import Deft // Only in the unit tests, which run this class inside the app.
#endif

/// Replaces Apple's general text with the decrypted message. If anything is wrong, the general text stays.
final class NotificationService: UNNotificationServiceExtension {
    // The system's calls come on different threads, also at the same moment.
    private let lock = NSLock()
    private var deliver: ((UNNotificationContent) -> Void)?
    private var general: UNNotificationContent?
    /// The decrypted message, and the keys it was read with.
    private var read: (content: UNNotificationContent, record: PushRecord)?

    /// What is shown already. The unit tests put their own answer here.
    var delivered: (@escaping @Sendable ([UNNotification]) -> Void) -> Void = {
        UNUserNotificationCenter.current().getDeliveredNotifications(completionHandler: $0)
    }

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        let received = request.content
        lock.withLock {
            deliver = contentHandler
            general = generalContent(received)
        }
        guard let record = PushStore.load() else { return finish() }
        let content = readContent(received, record: record)
        lock.withLock {
            general = generalContent(received, quiet: true)
            read = content.map { (content: $0, record: record) }
        }
        guard let content else { return finish() }
        // As in a browser, a newer message with the same tag takes the older one's place.
        delivered { shown in
            let older = shown.filter { $0.request.content.threadIdentifier == content.threadIdentifier }.map(\.request.identifier)
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: older)
            self.finish()
        }
    }

    override func serviceExtensionTimeWillExpire() {
        finish()
    }

    /// Answers with the best there is so far. Only the first call finds someone to answer.
    private func finish() {
        let (deliver, general, read) = lock.withLock {
            defer { self.deliver = nil }
            return (self.deliver, self.general, self.read)
        }
        guard let deliver, let general else { return }
        // Its person may have signed out since it was read.
        if let read, PushStore.load() == read.record { deliver(read.content) } else { deliver(general) }
    }
}
