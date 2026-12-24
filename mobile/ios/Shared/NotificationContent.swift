import UserNotifications

/// Where a tapped notification leads, kept with the notification itself.
enum NotificationKey {
    static let url = "deft_url"
    static let origin = "deft_origin"
}

/// The decrypted notification, or nil when the message cannot be read with this phone's keys.
func readContent(_ received: UNNotificationContent, record: PushRecord) -> UNNotificationContent? {
    guard let message = PushMessage(received.userInfo["d"] as? String, keys: record.keys),
          let content = received.mutableCopy() as? UNMutableNotificationContent else { return nil }
    content.title = message.title
    content.body = message.body
    content.threadIdentifier = message.tag
    var info: [String: Any] = [NotificationKey.origin: record.origin]
    info[NotificationKey.url] = message.url
    content.userInfo = info
    return content
}
