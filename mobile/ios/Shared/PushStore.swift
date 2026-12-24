import Foundation
import Security

/// Everything about this phone's one push subscription.
struct PushRecord: Codable, Equatable {
    let origin: String
    let endpoint: String
    let token: String
    let applicationServerKey: String
    let keys: PushKeys

    /// What the page gets, the same as a browser's `PushSubscription.toJSON()`. No private key in it.
    var subscription: [String: Any] {
        ["endpoint": endpoint, "keys": ["p256dh": keys.publicKey.base64URL(), "auth": keys.auth.base64URL()]]
    }
}

/// The record in the Keychain, in the group the app shares with its notification extension. It is readable once the
/// phone was unlocked after a restart, because notifications arrive while it is locked, and it never leaves this phone.
enum PushStore {
    private static var item: [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: "ing.deft.app.push",
            kSecAttrAccount: "subscription",
            kSecAttrAccessGroup: Bundle.main.object(forInfoDictionaryKey: "DeftKeychainGroup") as? String ?? "",
            kSecUseDataProtectionKeychain: true,
        ]
    }

    static func load() -> PushRecord? {
        var query = item
        query[kSecReturnData] = true
        var found: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess, let data = found as? Data else { return nil }
        return try? JSONDecoder().decode(PushRecord.self, from: data)
    }

    static func save(_ record: PushRecord) throws {
        clear()
        var new = item
        new[kSecValueData] = try JSONEncoder().encode(record)
        new[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(new as CFDictionary, nil)
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    static func clear() {
        SecItemDelete(item as CFDictionary)
    }
}
