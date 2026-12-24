import Foundation

/// What a notification says. `url` is not trusted: it goes through `notificationPage` when it is opened.
struct PushMessage: Equatable {
    var title = "Deft"
    var body = "Open Deft to review."
    var tag = "deft-attention"
    var url: String?

    /// The message in `d`, or nil when it cannot be read: then the general text Apple delivered stays.
    init?(_ d: String?, keys: PushKeys) {
        guard let d, let body = Data(base64URL: d), let plain = WebPush.decrypt(body, keys: keys),
              let json = try? JSONSerialization.jsonObject(with: plain) as? [String: Any] else { return nil }
        func text(_ name: String) -> String? { (json[name] as? String).flatMap { $0.isEmpty ? nil : $0 } }
        title = text("title") ?? title
        self.body = text("body") ?? self.body
        tag = text("tag") ?? tag
        url = text("url")
    }
}
