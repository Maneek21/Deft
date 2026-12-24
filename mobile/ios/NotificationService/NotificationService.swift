import UserNotifications
#if DEFT_TESTS
@testable import Deft // Only in the unit tests, which run this class inside the app.
#endif

/// Replaces Apple's general text with the decrypted message. If anything is wrong, the general text stays.
final class NotificationService: UNNotificationServiceExtension {
    private var deliver: ((UNNotificationContent) -> Void)?
    private var original: UNNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        deliver = contentHandler
        original = request.content
        guard let record = PushStore.load(), let content = readContent(request.content, record: record) else {
            return finish(request.content)
        }
        // As in a browser, a newer message with the same tag takes the older one's place.
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { shown in
            let older = shown.filter { $0.request.content.threadIdentifier == content.threadIdentifier }.map(\.request.identifier)
            center.removeDeliveredNotifications(withIdentifiers: older)
            self.finish(content)
        }
    }

    override func serviceExtensionTimeWillExpire() {
        if let original { finish(original) }
    }

    private func finish(_ content: UNNotificationContent) {
        deliver?(content)
        deliver = nil
    }
}
