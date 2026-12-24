import UIKit
import UserNotifications

@main
final class AppDelegate: UIResponder, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        Server.clearLeftovers()
        UNUserNotificationCenter.current().delegate = self
        application.shortcutItems = [
            UIApplicationShortcutItem(type: SceneDelegate.changeAddress, localizedTitle: Text.changeAddress),
        ]
        Push.shared.checkToken()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        Push.shared.received(token.map { String(format: "%02x", $0) }.joined())
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Push.shared.received(nil)
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        #if DEBUG
        if await readInSimulator(notification.request) { return [] }
        #endif
        return [.banner, .list, .sound]
    }

    #if DEBUG
    /// The simulator shows a pushed notification without starting the notification extension. In the UI tests' build
    /// the app does the extension's work instead, with the same function, and shows the result a moment later.
    private func readInSimulator(_ request: UNNotificationRequest) async -> Bool {
        guard !BuildSetting.testToken.isEmpty, request.trigger is UNPushNotificationTrigger else { return false }
        let content = PushStore.load().flatMap { readContent(request.content, record: $0) } ?? request.content
        let later = UNTimeIntervalNotificationTrigger(timeInterval: 6, repeats: false)
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: later))
        return true
    }
    #endif

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        open(origin: info[NotificationKey.origin] as? String, url: info[NotificationKey.url] as? String)
    }

    /// The page of a tapped notification, when it is one of the saved server's own.
    @MainActor
    private func open(origin: String?, url: String?) {
        guard let saved = Server.saved, origin == nil || Origin(origin) == saved else { return }
        PendingPage.shared.open(notificationPage(url, saved: saved) ?? "\(saved)\(defaultPage)")
    }
}

/// Holds the page a tap asked for until there is a screen to open it: after a cold start the tap can come first.
@MainActor
final class PendingPage {
    static let shared = PendingPage()
    private var page: String?
    var onOpen: ((String) -> Void)? { didSet { if let page, let onOpen { self.page = nil; onOpen(page) } } }

    func open(_ page: String) {
        if let onOpen { onOpen(page) } else { self.page = page }
    }

    func forget() { page = nil }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    static let changeAddress = "ing.deft.app.change-address"
    var window: UIWindow?
    private var root: RootViewController? { window?.rootViewController as? RootViewController }

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = RootViewController()
        window.tintColor = Colour.link
        window.makeKeyAndVisible()
        self.window = window
        if options.shortcutItem?.type == SceneDelegate.changeAddress { root?.askToChangeAddress() }
    }

    func windowScene(_ scene: UIWindowScene, performActionFor item: UIApplicationShortcutItem) async -> Bool {
        guard item.type == SceneDelegate.changeAddress else { return false }
        root?.askToChangeAddress()
        return true
    }
}
