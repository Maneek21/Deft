import UIKit
import UserNotifications

/// A refusal the page is told about, with a code from mobile/CONTRACT.md.
struct BridgeError: Error, Equatable {
    let code: String
    let message: String

    static let unavailable = BridgeError(code: "PUSH_UNAVAILABLE", message: "This app was built without notifications.")
    static let noToken = BridgeError(code: "PUSH_UNAVAILABLE", message: "This phone could not be registered for notifications.")
    static let denied = BridgeError(code: "PERMISSION_DENIED", message: "Notifications are not allowed for Deft on this phone.")
    static let relay = BridgeError(code: "RELAY_FAILED", message: "The notification service did not answer as expected. Try again later.")
    static let badKey = BridgeError(code: "BAD_PARAMS", message: "applicationServerKey must be a P-256 public key in base64url.")
    static let unknown = BridgeError(code: "UNKNOWN_METHOD", message: "This version of the app does not know that method.")
}

/// Values the build put into Info.plist.
enum BuildSetting {
    static func text(_ name: String) -> String {
        (Bundle.main.object(forInfoDictionaryKey: name) as? String ?? "").trimmingCharacters(in: .whitespaces)
    }

    static var isDebug: Bool {
        #if DEBUG
        true
        #else
        false
        #endif
    }

    static let relay: Origin? = Origin(text("DeftPushRelay")).flatMap { $0.scheme == "https" || (isDebug && $0.isLocal) ? $0 : nil }
    /// Tokens of a development build are only good for Apple's sandbox.
    static let sandbox = text("DeftApsEnvironment") == "development"
    /// Lets the UI tests run without an Apple account. Never read in a release.
    static let testToken = isDebug ? text("DeftTestDeviceToken") : ""
}

/// This phone's push subscription: made, kept, replaced and forgotten here.
@MainActor
final class Push {
    static let shared = Push()

    /// Called when the page has to subscribe again.
    var onChanged: (() -> Void)?
    /// The device token changed and the page has not subscribed again yet.
    private(set) var changed: Bool {
        get { UserDefaults.standard.bool(forKey: "push_changed") }
        set { UserDefaults.standard.set(newValue, forKey: "push_changed") }
    }

    private var waiting: [UUID: CheckedContinuation<String?, Never>] = [:]
    /// Goes up with every `disable`, so a subscription that was still being made is thrown away.
    private var generation = 0

    func permission() async -> String {
        switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: return "granted"
        case .notDetermined: return "prompt"
        default: return "denied"
        }
    }

    func subscription(for origin: Origin) -> [String: Any]? {
        record(for: origin)?.subscription
    }

    private func record(for origin: Origin) -> PushRecord? {
        PushStore.load().flatMap { $0.origin == origin.description ? $0 : nil }
    }

    func enable(_ applicationServerKey: String, for origin: Origin) async throws -> [String: Any] {
        guard WebPush.isPublicKey(Data(base64URL: applicationServerKey)) else { throw BridgeError.badKey }
        guard let relay = BuildSetting.relay else { throw BridgeError.unavailable }
        let started = generation
        let center = UNUserNotificationCenter.current()
        guard (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) == true else { throw BridgeError.denied }
        guard let token = await deviceToken() else { throw BridgeError.noToken }
        if let record = record(for: origin), record.token == token, record.applicationServerKey == applicationServerKey {
            return record.subscription
        }
        let keys = PushKeys()
        let endpoint = try await register(token, applicationServerKey, at: relay)
        // The person may have signed out or chosen another server while the relay answered.
        guard started == generation, Server.saved == origin else { throw BridgeError.noToken }
        let record = PushRecord(origin: origin.description, endpoint: endpoint, token: token, applicationServerKey: applicationServerKey, keys: keys)
        do { try PushStore.save(record) } catch {
            NSLog("The push keys could not be kept: %ld", (error as NSError).code)
            throw BridgeError.noToken
        }
        changed = false
        return record.subscription
    }

    private func register(_ token: String, _ applicationServerKey: String, at relay: Origin) async throws -> String {
        var request = URLRequest(url: URL(string: "\(relay)/v1/devices")!, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "platform": "apns", "token": token, "sandbox": BuildSetting.sandbox, "application_server_key": applicationServerKey,
        ] as [String: Any])
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 201,
              let endpoint = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["endpoint"] as? String,
              Origin(endpoint) == relay, endpoint.hasPrefix("\(relay)/v1/push/") else { throw BridgeError.relay }
        return endpoint
    }

    /// Forgets everything on this phone.
    func disable() {
        generation += 1
        PushStore.clear()
        changed = false
        UIApplication.shared.unregisterForRemoteNotifications()
        let center = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
    }

    // ---- Apple's token for this installation

    /// At each start: Apple may have changed the token while the app was away.
    func checkToken() {
        guard BuildSetting.testToken.isEmpty, PushStore.load() != nil else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    private func deviceToken() async -> String? {
        if !BuildSetting.testToken.isEmpty { return BuildSetting.testToken }
        let id = UUID()
        return await withCheckedContinuation { continuation in
            waiting[id] = continuation
            UIApplication.shared.registerForRemoteNotifications()
            Task {
                try? await Task.sleep(nanoseconds: 20_000_000_000)
                waiting.removeValue(forKey: id)?.resume(returning: nil)
            }
        }
    }

    /// The token, or nil when Apple gave none.
    func received(_ token: String?) {
        let all = waiting.values
        waiting = [:]
        all.forEach { $0.resume(returning: token) }
        guard let token, let record = PushStore.load(), record.token != token else { return }
        PushStore.clear()
        changed = true
        onChanged?()
    }
}
