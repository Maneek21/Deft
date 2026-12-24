import XCTest

/// One person's way through the app against a real Deft (mobile/testing). The steps build on each other, in order.
final class JourneyTests: XCTestCase {
    private let app = XCUIApplication()
    private let phone = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    private let server = "http://localhost:4010"
    private let otherSite = "http://localhost:4020"

    override func setUp() { continueAfterFailure = false }

    override func record(_ issue: XCTIssue) {
        picture("failed-\(name.filter { $0.isLetter || $0.isNumber })")
        super.record(issue)
    }

    // ---- Steps

    func test01FirstScreenRefusesWhatIsNotADeftServer() {
        app.launch()
        find(app.staticTexts["Welcome to Deft"])
        picture("01-first-screen")
        connect("http://example.org")
        find(app.staticTexts["The address must start with https://."])
        connect("\(otherSite)/")
        find(text(app, "There is no Deft server at localhost:4020"))
        picture("02-not-a-deft-server")
        connect("http://localhost:4999")
        find(text(app, "does not answer"))
    }

    func test02SignIn() {
        front()
        connect(server)
        find(text(app, "Sign in to your workspace"), 60)
        find(app.buttons["Change address"])
        picture("03-sign-in")
        signIn()
        picture("04-signed-in")
        let bridge = page()["bridge"] as? [String: Any]
        XCTAssertEqual(bridge?["platform"] as? String, "ios")
        XCTAssertEqual(bridge?["version"] as? Int, 1)
    }

    func test03AFrameHasNoWayToTheBridge() throws {
        let frame = try XCTUnwrap(wait("the frame's report") { self.seen()["frame"] as? [String: Any] })
        XCTAssertEqual(frame["bridge"] as? Bool, false)
        XCTAssertEqual(frame["answer"] as? String, "refused")
    }

    func test04TurnOnNotifications() {
        front()
        find(app.webViews.buttons["Test bad key"]).tap()
        waitForPage("BAD_PARAMS") { ($0["error"] as? [String: Any])?["code"] as? String == "BAD_PARAMS" }
        find(app.webViews.buttons["Test alerts on"]).tap()
        let allow = phone.buttons["Allow"]
        if allow.waitForExistence(timeout: 10) {
            picture("05-permission")
            allow.tap()
        }
        let state = waitForPage("a subscription") { self.subscription($0) != nil }
        XCTAssertEqual((state["push"] as? [String: Any])?["permission"] as? String, "granted")
        let device = (seen()["devices"] as? [[String: Any]])?.last
        XCTAssertEqual(device?["platform"] as? String, "apns")
        XCTAssertEqual(device?["token"] as? String, "ui-test-token")
        XCTAssertEqual(device?["sandbox"] as? Bool, true)
    }

    func test05SendAMessageWithTheKeyboardOpen() {
        front()
        openPage("/chat")
        waitForPage("the message box") { $0["composer"] is [String: Any] }
        find(messageBox).tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 15))
        messageBox.typeText("Fresh bread at noon")
        Thread.sleep(forTimeInterval: 1)
        picture("06-keyboard-open")
        let box = messageBox.frame, send = sendButton.frame, top = keyboard.frame.minY
        XCTAssertGreaterThan(box.height, 0)
        XCTAssertLessThanOrEqual(box.maxY, top, "message box \(box) is above the keyboard \(keyboard.frame)")
        XCTAssertLessThanOrEqual(send.maxY, top, "send button \(send) is above the keyboard \(keyboard.frame)")
        // The page is made smaller, not pushed up: its top stays where it was.
        XCTAssertEqual((page()["visible"] as? [String: Any])?["top"] as? Int, 0)
        sendButton.tap()
        wait("an empty message box") { (self.messageBox.value as? String)?.contains("Fresh bread") == true ? nil : true }
        find(text(app.webViews.firstMatch, "Fresh bread at noon"))
        picture("07-message-sent")
    }

    func test06TapANotification() {
        front()
        push("The oven is ready", url: "/inbox?lane=needs_you", tag: "tap")
        XCUIDevice.shared.press(.home)
        let shown = find(notification("The oven is ready"), 20)
        picture("08-notification")
        shown.tap()
        waitForPage("the inbox") { self.path($0).hasPrefix("/inbox") }
        picture("09-after-the-tap")
    }

    func test07TapANotificationFromAColdStart() {
        front()
        push("Order for Saturday", url: "/settings/profile", tag: "cold")
        app.terminate()
        XCTAssertEqual(app.state, .notRunning)
        find(notification("Order for Saturday"), 20).tap()
        waitForPage("the profile page") { self.path($0).hasPrefix("/settings/profile") }
        picture("10-after-a-cold-start")
        XCTAssertNotNil(subscription(page()), "still signed in and subscribed")
    }

    func test08ANotificationCannotLeaveTheServer() {
        front()
        push("Elsewhere", url: "\(otherSite)/elsewhere", tag: "away")
        XCUIDevice.shared.press(.home)
        find(notification("Elsewhere"), 20).tap()
        waitForPage("the inbox instead") { self.path($0).hasPrefix("/inbox") }
        XCTAssertEqual(app.state, .runningForeground)
    }

    func test09ADamagedMessageShowsTheGeneralText() {
        front()
        push("Not to be seen", url: "/", tag: "damaged", damaged: true)
        XCUIDevice.shared.press(.home)
        find(notification("Open Deft to review."), 20)
        XCTAssertFalse(notification("Not to be seen").exists)
        picture("11-general-text")
    }

    func test10AnotherSiteOpensInTheBrowser() {
        front()
        openPage("/dashboard")
        find(app.webViews.buttons["Test other site"], 30).tap()
        let browser = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        XCTAssertTrue(browser.wait(for: .runningForeground, timeout: 60), "browser: \(browser.state.rawValue), app: \(app.state.rawValue), page: \(page())")
        Thread.sleep(forTimeInterval: 3)
        // Taken from the Mac: the simulator's screen can stand still while the browser starts, and XCUITest would call
        // its own late picture a failure of the app. What is tested is the line above.
        helper("/__test/picture", ["name": "12-another-site"])
        front()
        XCTAssertTrue(path(page()).hasPrefix("/dashboard"))
    }

    func test11DarkAndLight() {
        for round in 1...6 {
            if round > 1 {
                XCUIApplication(bundleIdentifier: "com.apple.mobilesafari").activate()
                Thread.sleep(forTimeInterval: 2)
            }
            front()
            let dark = page()["dark"] as? Bool ?? false
            let answer = helper("/__test/dark", ["dark": !dark])
            let end = Date().addingTimeInterval(20)
            while Date() < end, page()["dark"] as? Bool == dark { Thread.sleep(forTimeInterval: 0.3) }
            let now = page()
            print("Test Case DIAG round \(round) was \(dark) now \(now["dark"] ?? "?") native \(now["native"] ?? "?") vis \(now["visibility"] ?? "?") app \(app.state.rawValue) cmd \(answer)".replacingOccurrences(of: "\n", with: " "))
            if round == 1 { picture("13-dark") }
        }
        helper("/__test/dark", ["dark": false])
    }

    func test12OfflineAndTryAgain() {
        front()
        helper("/__test/offline", ["offline": true])
        helper("/__test/go", ["path": "/inbox"])
        find(app.staticTexts["Deft can’t be reached"], 40)
        picture("14-offline")
        app.buttons["Try again"].tap()
        Thread.sleep(forTimeInterval: 1.5)
        find(app.staticTexts["Deft can’t be reached"], 40)
        helper("/__test/offline", ["offline": false])
        app.buttons["Try again"].tap()
        waitForPage("the page it wanted") { self.path($0).hasPrefix("/inbox") }
        XCTAssertFalse(app.staticTexts["Deft can’t be reached"].exists)
    }

    func test13SignOut() {
        front()
        push("Shown before signing out", url: "/", tag: "last")
        XCUIDevice.shared.press(.home)
        find(notification("Shown before signing out"), 20)
        Thread.sleep(forTimeInterval: 8) // While it pops up it lies over the page's own buttons.
        front()
        find(app.webViews.buttons["Open navigation"], 30).tap()
        find(text(app.webViews.firstMatch, "More options")).tap() // To iOS it is a pop-up button, not a button.
        find(text(app.webViews.firstMatch, "Log out")).tap()
        waitForPage("sign-in page, no subscription") {
            self.path($0).hasPrefix("/login") && $0["push"] is [String: Any] && self.subscription($0) == nil
        }
        picture("15-signed-out")
        openNotificationCentre()
        XCTAssertFalse(notification("Shown before signing out").waitForExistence(timeout: 3), "shown notifications are gone")
        // The server may not know yet. iOS shows what Apple still delivers, but without keys nobody can read it.
        front()
        push("Sent after signing out", url: "/", tag: "after")
        XCUIDevice.shared.press(.home)
        XCTAssertFalse(notification("Sent after signing out").waitForExistence(timeout: 12))
    }

    func test14NewKeysAfterSigningInAgainAndANewAddressClearsAll() {
        front()
        find(text(app, "Sign in to your workspace"), 30)
        signIn()
        find(app.webViews.buttons["Test alerts on"]).tap()
        waitForPage("a subscription") { self.subscription($0) != nil }
        let all = seen()["subscriptions"] as? [[String: Any]] ?? []
        XCTAssertGreaterThan(all.count, 1)
        XCTAssertNotEqual(all.first?["endpoint"] as? String, all.last?["endpoint"] as? String)
        let first = all.first?["keys"] as? [String: String], last = all.last?["keys"] as? [String: String]
        XCTAssertNotEqual(first?["p256dh"], last?["p256dh"])
        XCTAssertNotEqual(first?["auth"], last?["auth"])

        // The way a person finds it: hold the app's icon.
        XCUIDevice.shared.press(.home)
        let icon = phone.icons["Deft"].firstMatch
        let change = phone.buttons["Change address"]
        for _ in 1...3 {
            find(icon).press(forDuration: 0.8)
            if change.waitForExistence(timeout: 5) && !phone.buttons["Done"].exists { break }
            XCUIDevice.shared.press(.home) // Held too long, iOS lets the person move icons instead; this ends that.
        }
        find(change).tap()
        find(app.staticTexts["Change workspace address?"])
        picture("16-change-address")
        app.alerts.buttons["Change"].tap()
        find(app.staticTexts["Welcome to Deft"])
        connect(server)
        // The old session is gone: the same server asks to sign in again.
        find(text(app, "Sign in to your workspace"), 60)
        waitForPage("no subscription") { self.path($0).hasPrefix("/login") && $0["push"] is [String: Any] && self.subscription($0) == nil }
        picture("17-signed-out-by-the-change")
    }

    // ---- Tools

    private var messageBox: XCUIElement {
        app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Message #' AND elementType IN %@",
            [XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue])).firstMatch
    }
    private var sendButton: XCUIElement { app.webViews.buttons["Send message"].firstMatch }

    private func text(_ place: XCUIElement, _ part: String) -> XCUIElement {
        place.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch
    }

    private func notification(_ part: String) -> XCUIElement { text(phone, part) }

    /// Brings the app to the front and makes sure of it: a busy simulator can answer `activate` and leave the app behind.
    private func front(line: UInt = #line) {
        for _ in 1...4 {
            app.activate()
            if app.wait(for: .runningForeground, timeout: 20) { return }
        }
        XCTFail("the app does not come to the front: \(app.state.rawValue)", line: line)
    }

    private func openNotificationCentre() {
        let top = phone.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.001))
        top.press(forDuration: 0.1, thenDragTo: phone.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.8)))
    }

    @discardableResult
    private func find(_ element: XCUIElement, _ seconds: TimeInterval = 15, line: UInt = #line) -> XCUIElement {
        if !element.waitForExistence(timeout: seconds) { XCTFail("not on the screen: \(element); page: \(page())", line: line) }
        return element
    }

    private func connect(_ address: String) {
        let field = app.textFields["address"]
        find(field).tap()
        if let old = field.value as? String, !old.isEmpty, old != "name.deft.ing" {
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count))
        }
        field.typeText(address + "\n")
    }

    private func signIn() {
        let email = find(app.webViews.textFields.firstMatch)
        email.tap()
        email.typeText("robin@example.org")
        let password = find(app.webViews.secureTextFields.firstMatch)
        password.tap()
        password.typeText("made-up-pass-1\n")
        waitForPage("dashboard") { self.path($0).hasPrefix("/dashboard") }
        // iOS may offer to keep the password.
        for place in [phone, app] {
            let later = place.buttons["Not Now"]
            if later.waitForExistence(timeout: 3) { later.tap() }
        }
    }

    @discardableResult
    private func wait<T>(_ what: String, _ seconds: TimeInterval = 30, line: UInt = #line, _ look: () -> T?) -> T? {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if let found = look() { return found }
            Thread.sleep(forTimeInterval: 0.3)
        }
        XCTFail("waited \(Int(seconds)) s for \(what); page: \(page())", line: line)
        return nil
    }

    @discardableResult
    private func waitForPage(_ what: String, line: UInt = #line, _ matches: @escaping ([String: Any]) -> Bool) -> [String: Any] {
        wait(what, 60, line: line) { matches(self.page()) ? self.page() : nil } ?? [:]
    }

    private func path(_ page: [String: Any]) -> String { page["path"] as? String ?? "" }
    private func subscription(_ page: [String: Any]) -> [String: Any]? { (page["push"] as? [String: Any])?["subscription"] as? [String: Any] }
    private func page() -> [String: Any] { seen()["page"] as? [String: Any] ?? [:] }
    private func seen() -> [String: Any] { helper("/__test/seen") }

    private func openPage(_ path: String) {
        helper("/__test/go", ["path": path])
        waitForPage(path) { self.path($0).hasPrefix(path) }
    }

    /// Sends it while the app is in front: it is read there and shown 6 seconds later (`readInSimulator`).
    private func push(_ body: String, url: String, tag: String, damaged: Bool = false) {
        let payload = ["title": "Robin Example", "body": body, "url": url, "tag": tag]
        let answer = helper("/__test/push", ["payload": payload, "damaged": damaged])
        XCTAssertEqual(answer["ok"] as? Bool, true, "\(answer)")
        Thread.sleep(forTimeInterval: 1.5)
    }

    @discardableResult
    private func helper(_ path: String, _ body: [String: Any]? = nil) -> [String: Any] {
        var request = URLRequest(url: URL(string: server + path)!, timeoutInterval: 40)
        if let body {
            request.httpMethod = "POST"
            request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        var answer: [String: Any] = [:]
        let done = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: request) { data, _, error in
            answer = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? ["failed": "\(String(describing: error))"]
            done.signal()
        }.resume()
        done.wait()
        return answer
    }

    private func picture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
