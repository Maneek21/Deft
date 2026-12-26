import CryptoKit
import UserNotifications

/// Where a tapped notification leads, kept with the notification itself.
enum NotificationKey {
    static let url = "deft_url"
    static let origin = "deft_origin"
    static let proof = "deft_proof"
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
    info[NotificationKey.proof] = message.url.map { proof($0, keys: record.keys) }
    content.userInfo = info
    return content
}

/// Apple's general text, for a message that cannot be read. Nothing that came with it is kept.
///
/// `quiet` when this phone has keys and they do not fit: the message was for somebody who used the phone before, or for
/// keys that were replaced. iOS lets no app drop it without a special permission, so it only stands in the list, without
/// a sound and without lighting up the screen.
func generalContent(_ received: UNNotificationContent, quiet: Bool = false) -> UNNotificationContent {
    guard let content = received.mutableCopy() as? UNMutableNotificationContent else { return UNNotificationContent() }
    content.userInfo = [:]
    if quiet {
        content.sound = nil
        content.interruptionLevel = .passive
    }
    return content
}

/// Shows that an address came out of a decrypted message: it needs the subscription's secret.
private func proof(_ url: String, keys: PushKeys) -> String {
    Data(HMAC<SHA256>.authenticationCode(for: Data(url.utf8), using: SymmetricKey(data: keys.auth))).base64URL()
}

/// The page a tapped notification opens: its own, when it was encrypted for this phone and is on the saved server,
/// or else the default page.
func tappedPage(_ info: [AnyHashable: Any], record: PushRecord?, saved: Origin) -> String {
    guard let record, record.origin == saved.description, let url = info[NotificationKey.url] as? String,
          info[NotificationKey.proof] as? String == proof(url, keys: record.keys),
          let page = notificationPage(url, saved: saved) else { return "\(saved)\(defaultPage)" }
    return page
}
