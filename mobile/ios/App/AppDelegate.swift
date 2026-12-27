import UIKit
import UserNotifications

@main
final class AppDelegate: UIResponder, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        Server.clearLeftovers()
        Downloads.clearLeftovers()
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
        let record = PushStore.load()
        let content = record.flatMap { readContent(request.content, record: $0) } ?? generalContent(request.content, quiet: record != nil)
        let later = UNTimeIntervalNotificationTrigger(timeInterval: 12, repeats: false)
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: later))
        return true
    }
    #endif

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        PendingPage.shared.open(response)
    }
}

/// Holds the page a tap asked for until there is a screen to open it: at a cold start the tap comes first.
@MainActor
final class PendingPage {
    static let shared = PendingPage()
    private var page: String?
    private var opened = ""
    var onOpen: ((String) -> Void)? { didSet { if let onOpen, let page = take() { onOpen(page) } } }

    /// The page of a tapped notification, when it belongs to the saved server. At a cold start iOS tells of the same
    /// tap twice, with the new screen and to the app.
    func open(_ response: UNNotificationResponse) {
        let notification = response.notification
        let this = "\(notification.request.identifier) \(notification.date.timeIntervalSince1970)"
        guard this != opened, let saved = Server.saved else { return }
        opened = this
        let info = notification.request.content.userInfo
        if let origin = info[NotificationKey.origin] as? String, Origin(origin) != saved { return }
        open(tappedPage(info, record: PushStore.load(), saved: saved))
    }

    func open(_ page: String) {
        if let onOpen { onOpen(page) } else { self.page = page }
    }

    func take() -> String? {
        defer { page = nil }
        return page
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    static let changeAddress = "ing.deft.app.change-address"
    var window: UIWindow?
    private var root: RootViewController? { window?.rootViewController as? RootViewController }

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        // Before the screen is made, so that the tapped page is the first one it loads.
        if let response = options.notificationResponse { PendingPage.shared.open(response) }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = RootViewController()
        window.tintColor = Colour.link
        window.makeKeyAndVisible()
        self.window = window
        if options.shortcutItem?.type == SceneDelegate.changeAddress { root?.askToChangeAddress() }
    }

    func sceneDidBecomeActive(_ scene: UIScene) { Push.shared.removeStrayNotifications() }

    func windowScene(_ scene: UIWindowScene, performActionFor item: UIApplicationShortcutItem) async -> Bool {
        guard item.type == SceneDelegate.changeAddress else { return false }
        root?.askToChangeAddress()
        return true
    }
}
