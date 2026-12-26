import XCTest

/// One person's way through the app against a real Deft (mobile/testing). The steps build on each other, in the order
/// of their names; XCTest takes capitals and small letters for the same, so parts of a step are a, b and so on.
final class JourneyTests: XCTestCase {
    private let app = XCUIApplication()
    private let phone = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    private let server = "http://localhost:4010"
    private let otherSite = "http://localhost:4020"
    private var askedBefore = 0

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
        connect("https://localhost:4443") // Its certificate is one nobody trusts.
        find(text(app, "localhost:4443 has no secure connection, so Deft did not open it."))
        picture("02b-certificate-not-trusted")
        // The relay's certificate is one this simulator was told to trust. So the app gets there, and finds no Deft.
        // A simulator that has only just started may take a moment to know the name.
        let there = text(app, "There is no Deft server at push.deft-phone.test")
        for _ in 1...6 where !there.exists {
            connect("https://push.deft-phone.test")
            _ = there.waitForExistence(timeout: 20)
        }
        find(there)
    }

    func test02SignIn() {
        app.activate()
        connect(server)
        find(text(app, "Sign in to your workspace"), 60)
        find(app.buttons["Change address"])
        findOnPage("License & source") // The last line of the page: what is not there now does not come any more.
        XCTAssertFalse(text(app, "Sign up").exists, "a phone app offers no way to sign up")
        XCTAssertFalse(text(app, "have an account").exists)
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

    func test04aTurnOnNotifications() {
        app.activate()
        let refused: ([String: Any]) -> Bool = { ($0["error"] as? [String: Any])?["code"] as? String == "BAD_PARAMS" }
        tap(app.webViews.buttons["Test bad key"]) { refused(self.page()) }
        waitForPage("BAD_PARAMS", refused)
        openCard()
        XCTAssertEqual(devices(), 0, "off at first")
        picture("04b-card-before")
        pressEnable()
        let allow = phone.buttons["Allow"]
        if allow.waitForExistence(timeout: 10) {
            picture("05-permission")
            allow.tap()
        }
        let state = waitForSubscription()
        XCTAssertEqual((state["push"] as? [String: Any])?["permission"] as? String, "granted")
        findOnPage("Enabled")
        findOnPage("iPhone app")
        picture("05b-card-after")
        let device = (seen()["devices"] as? [[String: Any]])?.last
        XCTAssertEqual(device?["platform"] as? String, "apns")
        XCTAssertNotNil((device?["token"] as? String)?.range(of: "^[0-9a-f]{64}$", options: .regularExpression), "the token's shape")
        XCTAssertEqual(device?["sandbox"] as? Bool, true)
        XCTAssertEqual(devices(), 1, "Deft knows this phone")
    }

    func test04bOffAndOnAgainInTheCard() {
        app.activate()
        let first = subscription(page())
        tap(reachOnPage(app.webViews.buttons["Remove device"])) { self.subscription(self.page()) == nil }
        waitForPage("no subscription") { $0["push"] is [String: Any] && self.subscription($0) == nil }
        wait("Deft to forget this phone") { self.devices() == 0 ? true : nil }
        pressEnable(up: true)
        let second = subscription(waitForSubscription())
        wait("Deft to know this phone") { self.devices() == 1 ? true : nil }
        assertNewKeys(first, second)
        findOnPage("Enabled")
    }

    func test05SendAMessageWithTheKeyboardOpen() {
        app.activate()
        openPage("/chat")
        waitForPage("the message box") { $0["composer"] is [String: Any] }
        startTyping(in: messageBox)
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
        tap(sendButton) { (self.messageBox.value as? String)?.contains("Fresh bread") != true }
        wait("an empty message box") { (self.messageBox.value as? String)?.contains("Fresh bread") == true ? nil : true }
        find(text(app.webViews.firstMatch, "Fresh bread at noon"))
        picture("07-message-sent")
    }

    func test06aTapANotificationWithTheAppInTheBackground() {
        var space = ""
        let sent = tapBanner("The oven is ready", from: "Sam Example", picture: "08-notification", leadsTo: { self.path($0).contains(space) }) {
            space = self.say($0)
            XCUIDevice.shared.press(.home)
        }
        conversation(space, sent)
        picture("09-after-the-tap")
    }

    func test06bTapAMentionWithTheAppOpen() {
        var space = ""
        let sent = tapBanner("Is the rye ready?", from: "Sam Example in #general", picture: "09b-mention", leadsTo: { self.path($0).contains(space) }) {
            space = self.say($0, mention: true)
            XCTAssertEqual(self.app.state, .runningForeground)
        }
        conversation(space, sent)
        picture("09c-after-the-tap-on-a-mention")
    }

    func test07TapANotificationFromAColdStart() {
        var space = "", before = 0
        let sent = tapBanner("Order for Saturday", leadsTo: { self.path($0).contains(space) }) {
            space = self.say($0)
            Thread.sleep(forTimeInterval: 4) // The app reads it before its end; it is shown after that.
            before = self.documents().count
            self.app.terminate()
            XCTAssertEqual(self.app.state, .notRunning)
        }
        conversation(space, sent)
        XCTAssertEqual(Array(documents().dropFirst(before)), ["/chat"], "no other page was loaded first")
        picture("10-after-a-cold-start")
        XCTAssertNotNil(subscription(page()), "still signed in and subscribed")
    }

    func test08ANotificationCannotLeaveTheServer() {
        _ = tapBanner("Elsewhere", leadsTo: { self.path($0).hasPrefix("/inbox") }) {
            self.app.activate()
            self.push($0, url: "\(self.otherSite)/elsewhere", tag: "away")
            XCUIDevice.shared.press(.home)
        }
        waitForPage("the inbox instead") { self.path($0).hasPrefix("/inbox") }
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 20)) // The page can be there before the app has slid in.
    }

    /// What it says instead, and that it is quiet, is in the unit tests.
    func test09AMessageTheKeysDoNotFitIsNotRead() {
        app.activate()
        push("Not to be seen", url: "/", tag: "damaged", damaged: true)
        XCUIDevice.shared.press(.home)
        XCTAssertFalse(notification("Not to be seen").waitForExistence(timeout: 25))
        openNotificationCentre()
        XCTAssertFalse(notification("Not to be seen").waitForExistence(timeout: 3))
        picture("11-message-for-other-keys")
    }

    func test10AnotherSiteOpensInTheBrowser() {
        app.activate()
        openPage("/dashboard")
        findOnPage("Nothing due today.") // Whoever leaves while it loads comes back to a page that asks to try again.
        let browser = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        tap(app.webViews.buttons["Test other site"], opens: browser)
        find(text(browser, "Another site"), 60)
        Thread.sleep(forTimeInterval: 3)
        picture("12-another-site")
        app.activate()
        XCTAssertTrue(path(page()).hasPrefix("/dashboard"))
        // From a frame it takes the person's own tap.
        tap(app.webViews.links["Test frame link"], opens: browser)
        app.activate()
        XCTAssertTrue(path(page()).hasPrefix("/dashboard"))
    }

    func test11DarkAndLight() {
        app.activate()
        findOnPage("Nothing due today.")
        picture("13-light")
        setDark(true)
        picture("14-dark")
        XCTAssertLessThan(brightnessBehindTheClock(), 0.25, "the strip is dark, as the page")
        setDark(false)
        XCTAssertGreaterThan(brightnessBehindTheClock(), 0.75, "the strip is light, as the page")
    }

    func test12DownloadAFile() {
        app.activate()
        openPage("/dashboard")
        findOnPage("Nothing due today.")
        tap(app.webViews.buttons["Test file"]) { self.page()["files"] as? Int == 1 }
        waitForPage("the button's click") { $0["files"] as? Int == 1 }
        find(text(app, "2 loaves of rye"), 30)
        find(text(app, "Shopping list"))
        picture("15-file-in-quick-look")
        close()
        find(app.webViews.buttons["Test file"])
        XCTAssertTrue(path(page()).hasPrefix("/dashboard"), "the page stayed")
    }

    func test13aPrint() {
        app.activate()
        openPage("/dashboard")
        findOnPage("Nothing due today.")
        tap(app.webViews.buttons["Test print"]) { self.page()["printed"] as? [String] == ["beforeprint"] }
        waitForPage("beforeprint") { $0["printed"] as? [String] == ["beforeprint"] }
        find(text(app, "Printer"), 30)
        Thread.sleep(forTimeInterval: 3) // The small pages are drawn.
        picture("16-print-panel")
        close()
        waitForPage("afterprint") { $0["printed"] as? [String] == ["beforeprint", "afterprint"] }
    }

    func test13bPrintOneItem() {
        app.activate()
        openPage("/dashboard")
        let before = (page()["printed"] as? [String])?.count ?? 0
        tap(app.webViews.buttons["Test print item"]) { (self.page()["printed"] as? [String])?.count == before + 1 }
        waitForPage("beforeprint") { ($0["printed"] as? [String])?.count == before + 1 }
        find(text(app, "Printer"), 30)
        Thread.sleep(forTimeInterval: 3)
        picture("16b-print-one-item")
        close()
        waitForPage("afterprint") { ($0["printed"] as? [String])?.count == before + 2 }
    }

    func test14Landscape() {
        app.activate()
        openPage("/inbox")
        // Read messages leave this page; the mention stays until somebody answers it.
        findOnPage("Is the rye ready?")
        turn(.landscapeLeft)
        picture("17-landscape")
        turn(.portrait)
    }

    func test15OfflineAndTryAgain() {
        app.activate()
        helper("/__test/offline", ["offline": true])
        helper("/__test/go", ["path": "/inbox"])
        find(app.staticTexts["Deft can’t be reached"], 40)
        picture("18-offline")
        turn(.landscapeLeft)
        reach(app.buttons["Change address"])
        picture("19-offline-landscape")
        turn(.portrait)
        app.buttons["Try again"].tap()
        Thread.sleep(forTimeInterval: 1.5)
        find(app.staticTexts["Deft can’t be reached"], 40)
        helper("/__test/offline", ["offline": false])
        app.buttons["Try again"].tap()
        waitForPage("the page it wanted") { self.path($0).hasPrefix("/inbox") }
        wait("the page instead of the message") { self.app.staticTexts["Deft can’t be reached"].exists ? nil : true }
        findOnPage("Is the rye ready?")
    }

    func test16OfflineWithTheLargestText() {
        helper("/__test/offline", ["offline": true])
        launchWithTheLargestText()
        find(app.staticTexts["Deft can’t be reached"], 40)
        picture("20-offline-largest-text")
        turn(.landscapeLeft)
        reach(app.buttons["Change address"])
        picture("21-offline-largest-text-landscape")
        turn(.portrait)
        helper("/__test/offline", ["offline": false])
        app.terminate()
        app.launchArguments = []
        app.launch()
        waitForPage("the start page") { self.path($0).hasPrefix("/dashboard") }
    }

    func test17SignOut() {
        say("Shown before signing out")
        XCUIDevice.shared.press(.home)
        find(notification("Shown before signing out"), 40)
        Thread.sleep(forTimeInterval: 8) // While it pops up it lies over the page's own buttons.
        app.activate()
        let more = text(app.webViews.firstMatch, "More options") // To iOS it is a pop-up button, not a button.
        let logOut = text(app.webViews.firstMatch, "Log out")
        tap(app.webViews.buttons["Open navigation"]) { more.exists }
        tap(more) { logOut.exists }
        tap(logOut) { self.path(self.page()).hasPrefix("/login") }
        waitForPage("sign-in page, no subscription") {
            self.path($0).hasPrefix("/login") && $0["push"] is [String: Any] && self.subscription($0) == nil
        }
        findOnPage("Sign in to your workspace")
        picture("22-signed-out")
        setDark(true)
        picture("23-sign-in-dark")
        XCTAssertLessThan(brightnessBehindTheClock(), 0.25, "the strip is dark, as the page")
        setDark(false)
        openNotificationCentre()
        XCTAssertFalse(notification("Shown before signing out").waitForExistence(timeout: 3), "shown notifications are gone")
        XCTAssertEqual(devices(), 0, "Deft has forgotten this phone")
        let sent = messages()
        sendAsColleague("Sent after signing out")
        Thread.sleep(forTimeInterval: 16) // Deft waits 10 seconds before it sends a message to a phone.
        XCTAssertEqual(messages(), sent, "Deft sent nothing")
        XCTAssertFalse(notification("Sent after signing out").exists)
        // One was on its way already. iOS shows what Apple still delivers, but without keys nobody can read it.
        app.activate()
        push("On its way while signing out", url: "/", tag: "after")
        XCUIDevice.shared.press(.home)
        XCTAssertFalse(notification("On its way while signing out").waitForExistence(timeout: 25))
    }

    func test18aOnAgainAfterSigningIn() {
        app.activate()
        find(text(app, "Sign in to your workspace"), 30)
        signIn()
        let first = (seen()["subscriptions"] as? [[String: Any]])?.last
        openCard()
        pressEnable()
        assertNewKeys(first, subscription(waitForSubscription()))
        wait("Deft to know this phone") { self.devices() == 1 ? true : nil }
        say("Back at the counter")
        XCUIDevice.shared.press(.home)
        find(notification("Back at the counter"), 40)
        Thread.sleep(forTimeInterval: 0.7)
        picture("23b-notification-after-signing-in-again")
    }

    func test18bDeftSendsNothingMoreToAnEndedPhoneUntilItIsOpened() {
        XCTAssertEqual(devices(), 1)
        helper("/__test/gone", [:])
        sendAsColleague("To a phone that is gone")
        wait("Deft to give up this phone", 60) { self.devices() == 0 ? true : nil }
        // The person never turned notifications off, so the next start brings them back without a question.
        app.activate()
        openPage("/dashboard")
        wait("Deft to know this phone again", 30) { self.devices() == 1 ? true : nil }
        openCard()
        findOnPage("iPhone app")
        XCTAssertFalse(app.webViews.buttons["Enable"].exists)
        picture("23c-card-after-the-phone-is-back")
        say("To a phone that is back")
        XCUIDevice.shared.press(.home)
        find(notification("To a phone that is back"), 40)
    }

    func test19ANewAddressClearsAll() {
        // While the menu of an icon is open, XCTest waits a minute for the home screen before and after each touch.
        executionTimeAllowance = 600
        // The way a person finds it: hold the app's icon.
        let icon = phone.icons["Deft"].firstMatch, item = phone.buttons["Change address"]
        for _ in 1...3 where !item.exists {
            // Held a little too long on a slow machine, the icons can be moved instead of a menu opening. The home button
            // ends that, and pressed again it leads to the first page of icons. Deft's is on one of the next.
            for _ in 1...2 {
                XCUIDevice.shared.press(.home)
                Thread.sleep(forTimeInterval: 2)
            }
            for _ in 1...3 where !icon.isHittable {
                phone.swipeLeft()
                Thread.sleep(forTimeInterval: 2)
            }
            guard icon.isHittable else { continue }
            icon.press(forDuration: 1)
            _ = item.waitForExistence(timeout: 5)
        }
        find(item).tap()
        // The home screen loses a tap now and then: its menu stays open, and iOS never opens Deft.
        if !app.wait(for: .runningForeground, timeout: 20) {
            print("Nothing came of the tap on \(item)")
            find(item).tap()
            XCTAssertTrue(app.wait(for: .runningForeground, timeout: 20), "iOS did not open Deft: \(app.state.rawValue)")
        }
        find(app.staticTexts["Change workspace address?"])
        picture("24-change-address")
        app.alerts.buttons["Change"].tap()
        find(app.staticTexts["Welcome to Deft"])
        connect(server)
        // The old session is gone: the same server asks to sign in again.
        find(text(app, "Sign in to your workspace"), 60)
        waitForPage("no subscription") { self.path($0).hasPrefix("/login") && $0["push"] is [String: Any] && self.subscription($0) == nil }
        picture("25-signed-out-by-the-change")
    }

    func test20TheFirstScreenWithTheLargestText() {
        app.activate()
        find(app.buttons["Change address"], 30).tap()
        find(app.staticTexts["Change workspace address?"])
        app.alerts.buttons["Change"].tap()
        find(app.staticTexts["Welcome to Deft"])
        turn(.landscapeLeft)
        reach(app.buttons["Continue"])
        picture("26-first-screen-landscape")
        turn(.portrait)
        launchWithTheLargestText()
        find(app.staticTexts["Welcome to Deft"])
        picture("27-first-screen-largest-text")
        reach(app.buttons["Continue"])
        picture("28-first-screen-largest-text-end")
    }

    // ---- Tools

    /// The colleague writes while the app is in the background: Deft sends nothing to a phone whose page shows the
    /// message itself. Gives the room.
    @discardableResult
    private func sendAsColleague(_ text: String, mention: Bool = false) -> String {
        XCUIDevice.shared.press(.home)
        // On a slow machine the page hears of it late. What it shows until then, Deft rightly does not send.
        for _ in 1...30 where page()["seen"] as? String != "hidden" { Thread.sleep(forTimeInterval: 0.5) }
        Thread.sleep(forTimeInterval: 1.5)
        return helper("/__test/say", ["text": text, "mention": mention])["space"] as? String ?? "no room"
    }

    /// The same, and what Deft sends arrives with the app in front, where it is read (`readInSimulator`) and shown 12
    /// seconds later. Until then the stand-in for Apple keeps it.
    @discardableResult
    private func say(_ text: String, mention: Bool = false) -> String {
        let before = messages()
        let space = sendAsColleague(text, mention: mention)
        wait("Deft's message at Apple; relay: \(seen()["relay"] ?? "")", 60) { self.messages() > before ? true : nil }
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 20))
        deliver()
        return space
    }

    private func deliver() {
        let answer = helper("/__test/deliver", [:])
        XCTAssertEqual(answer["ok"] as? Bool, true, "\(answer)")
        Thread.sleep(forTimeInterval: 1.5)
    }

    private func conversation(_ space: String, _ part: String) {
        waitForPage("the conversation") { self.path($0).hasPrefix("/chat?") && self.path($0).contains(space) }
        findOnPage(part)
    }

    /// How many messages Apple got from the relay.
    private func messages() -> Int { (seen()["messages"] as? [Any])?.count ?? -1 }

    /// How many devices Deft itself knows for this person.
    private func devices() -> Int { (helper("/__test/account")["devices"] as? [Any])?.count ?? -1 }

    private func assertNewKeys(_ first: [String: Any]?, _ second: [String: Any]?, line: UInt = #line) {
        XCTAssertNotNil(first?["endpoint"], line: line)
        XCTAssertNotEqual(first?["endpoint"] as? String, second?["endpoint"] as? String, line: line)
        let old = first?["keys"] as? [String: String], new = second?["keys"] as? [String: String]
        for key in ["p256dh", "auth"] {
            XCTAssertNotNil(new?[key], line: line)
            XCTAssertNotEqual(old?[key], new?[key], line: line)
        }
    }

    private func pressEnable(up: Bool = false) {
        askedBefore = registrations()
        let ask = phone.buttons["Allow"], refused = text(app.webViews.firstMatch, "Could not reach the notification service")
        tap(reachOnPage(app.webViews.buttons["Enable"], up: up)) {
            self.registrations() > self.askedBefore || ask.exists || refused.exists || self.subscription(self.page()) != nil
        }
    }

    /// How often a phone has asked the relay for an endpoint.
    private func registrations() -> Int { (seen()["devices"] as? [Any])?.count ?? -1 }

    /// After Enable. The simulator loses the relay's made-up name now and then; the card then says to try again in a
    /// moment, and that is what the person does. Only then: a relay that was reached has to be enough the first time.
    private func waitForSubscription(line: UInt = #line) -> [String: Any] {
        let refused = text(app.webViews.firstMatch, "Could not reach the notification service")
        for _ in 1...5 {
            wait("a subscription, or word that there is none", 60, line: line) { self.subscription(self.page()) != nil || refused.exists ? true : nil }
            guard subscription(page()) == nil else { break }
            XCTAssertEqual(registrations(), askedBefore, "the relay was asked, and still there is no subscription", line: line)
            Thread.sleep(forTimeInterval: 5)
            pressEnable()
            Thread.sleep(forTimeInterval: 2) // The old words go when it is pressed.
        }
        return waitForPage("a subscription", line: line) { self.subscription($0) != nil }
    }

    /// The web app's own card for notifications, in the person's settings.
    private func openCard() {
        openPage("/settings/profile")
        findOnPage("Work identity")
        let tab = NSPredicate(format: "label == 'Availability & notifications'")
        let heading = text(app.webViews.firstMatch, "Phone notifications")
        tap(app.webViews.descendants(matching: .any).matching(tab).firstMatch) { heading.exists }
        reachOnPage(heading)
        for _ in 1...3 where heading.frame.minY > app.frame.height * 0.4 { scroll(up: false) }
    }

    /// Scrolls the page until the whole of something can be seen and touched.
    @discardableResult
    private func reachOnPage(_ element: XCUIElement, up: Bool = false, line: UInt = #line) -> XCUIElement {
        find(element, line: line)
        let page = app.frame.insetBy(dx: 0, dy: 130)
        for _ in 1...20 where !page.contains(element.frame) { scroll(up: up) }
        XCTAssertTrue(page.contains(element.frame), "\(element) at \(element.frame) in \(page)", line: line)
        return element
    }

    private func scroll(up: Bool) {
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        from.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: up ? 0.7 : 0.3)))
        Thread.sleep(forTimeInterval: 0.7)
    }

    private func documents() -> [String] { seen()["documents"] as? [String] ?? [] }

    /// Something the page shows once it is loaded, and a moment for it to be drawn.
    private func findOnPage(_ part: String, line: UInt = #line) {
        find(text(app.webViews.firstMatch, part), 40, line: line)
        Thread.sleep(forTimeInterval: 1.5)
    }

    /// The button in the corner of a screen of iOS itself.
    private func close(line: UInt = #line) {
        let names = NSPredicate(format: "label MATCHES[c] 'done|close|cancel'")
        find(app.buttons.matching(names).firstMatch, line: line).tap()
    }

    private func turn(_ way: UIDeviceOrientation) {
        XCUIDevice.shared.orientation = way
        Thread.sleep(forTimeInterval: 2)
    }

    /// Swipes until it can be tapped: it need not fit on the screen, but the screen must scroll to it.
    private func reach(_ element: XCUIElement, line: UInt = #line) {
        find(element, line: line)
        for _ in 1...5 where !(element.isHittable && app.frame.contains(element.frame)) { app.scrollViews.firstMatch.swipeUp() }
        XCTAssertTrue(element.isHittable && app.frame.contains(element.frame), "\(element) at \(element.frame) in \(app.frame)", line: line)
    }

    private func launchWithTheLargestText() {
        app.terminate()
        app.launchArguments = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        app.launch()
    }

    private func setDark(_ dark: Bool) {
        helper("/__test/dark", ["dark": dark])
        waitForPage(dark ? "dark" : "light") { $0["dark"] as? Bool == dark }
        Thread.sleep(forTimeInterval: 1.5)
    }

    /// 0 is black, 1 is white: a point left of the clock, where the page does not reach.
    private func brightnessBehindTheClock() -> CGFloat {
        guard let image = XCUIScreen.main.screenshot().image.cgImage else { return -1 }
        var point: [UInt8] = [0]
        let one = CGContext(data: &point, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 1, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0)
        guard let part = image.cropping(to: CGRect(x: image.width / 30, y: image.height / 30, width: 1, height: 1)) else { return -1 }
        one?.draw(part, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        return CGFloat(point[0]) / 255
    }

    private var messageBox: XCUIElement {
        app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Message #' AND elementType IN %@",
            [XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue])).firstMatch
    }
    private var sendButton: XCUIElement { app.webViews.buttons["Send message"].firstMatch }

    private func text(_ place: XCUIElement, _ part: String) -> XCUIElement {
        place.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch
    }

    private func notification(_ part: String) -> XCUIElement { text(phone, part) }

    /// Taps the banner of the notification that `send` brings, and gives its text. A banner leaves by itself after some 5
    /// seconds, and a slow machine can need longer to see or to tap it. Then the notification is still in the notification
    /// centre, and another one is sent. One that never came fails here. One that is gone from there was tapped: what the
    /// app did with it is for the step to check.
    private func tapBanner(_ text: String, from title: String? = nil, picture name: String? = nil, leadsTo there: ([String: Any]) -> Bool, send: (String) -> Void) -> String {
        for attempt in 1...3 {
            let part = attempt == 1 ? text : "\(text) (\(attempt))"
            send(part)
            let banner = notification(part)
            let seen = banner.waitForExistence(timeout: 40)
            if seen {
                Thread.sleep(forTimeInterval: 0.7) // It slides in.
                if let title { find(notification(title)) }
                if attempt == 1, let name { picture(name) }
                if banner.exists {
                    // By its place: a tap on the element itself first waits for the app in front to be idle.
                    let place = banner.frame
                    phone.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: place.midX, dy: place.midY)).tap()
                }
                for _ in 1...24 {
                    if there(page()) { return part }
                    Thread.sleep(forTimeInterval: 0.5)
                }
            }
            XCUIDevice.shared.press(.home)
            openNotificationCentre()
            guard notification(part).waitForExistence(timeout: 5) else {
                if !seen { XCTFail("neither a banner nor in the notification centre: \(part)") }
                app.activate()
                return part
            }
            print(seen ? "The banner left before the tap: \(part)" : "The banner left before it was seen: \(part)")
        }
        XCTFail("three banners, and none could be tapped: \(text)")
        return text
    }

    private func openNotificationCentre() {
        let top = phone.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.001))
        top.press(forDuration: 0.1, thenDragTo: phone.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.8)))
    }

    @discardableResult
    private func find(_ element: XCUIElement, _ seconds: TimeInterval = 15, line: UInt = #line) -> XCUIElement {
        if !element.waitForExistence(timeout: seconds) { XCTFail("not on the screen: \(element); page: \(page()); app: \(app.debugDescription.prefix(6000))", line: line) }
        return element
    }

    /// Taps something on the page and sees whether that did something. The simulator loses a tap into a web view now and
    /// then, so after a while it is tapped again; the log of the run says so.
    private func tap(_ element: XCUIElement, line: UInt = #line, until done: () -> Bool) {
        find(element, 30, line: line).tap()
        for attempt in 1...3 {
            for _ in 1...30 {
                if done() { return }
                Thread.sleep(forTimeInterval: 0.5)
            }
            // What was tapped is gone: it did do something, and the step checks what.
            guard attempt < 3, element.exists, element.isHittable else { return }
            print("Nothing came of the tap on \(element)")
            element.tap()
        }
    }

    /// The same for a tap that brings another app to the front. Until that is there only its own state is asked: Deft is in
    /// the background by then, and an app there does not answer.
    private func tap(_ element: XCUIElement, opens other: XCUIApplication, line: UInt = #line) {
        find(element, 30, line: line).tap()
        if other.wait(for: .runningForeground, timeout: 60) { return }
        print("Nothing came of the tap on \(element)")
        app.activate()
        find(element, 30, line: line).tap()
        XCTAssertTrue(other.wait(for: .runningForeground, timeout: 60), "\(other) did not come to the front: \(other.state.rawValue)", line: line)
    }

    private func connect(_ address: String) {
        let field = app.textFields["address"]
        find(field).tap()
        // Not by deleting: a tap puts the cursor where it lands, also in the middle of a long address.
        let clear = field.buttons.firstMatch
        if clear.exists { clear.tap() }
        XCTAssertTrue(["", "name.deft.ing", nil].contains(field.value as? String), "left in the field: \(String(describing: field.value))")
        field.typeText(address + "\n")
    }

    /// On a slow machine the first tap into a page may come too early for the keyboard, and what is typed then is lost.
    private func startTyping(in field: XCUIElement, line: UInt = #line) {
        for _ in 1...3 {
            find(field, line: line).tap()
            if app.keyboards.firstMatch.waitForExistence(timeout: 10) { return }
        }
    }

    private func signIn() {
        let email = find(app.webViews.textFields.firstMatch)
        startTyping(in: email)
        email.typeText("robin@example.org")
        // The field can show its text late. Still nothing after a while: the simulator was not ready for keys yet.
        let arrived = { (email.value as? String)?.contains("robin") == true }
        let end = Date().addingTimeInterval(8)
        while !arrived(), Date() < end { Thread.sleep(forTimeInterval: 0.5) }
        if !arrived() { email.typeText("robin@example.org") }
        let password = find(app.webViews.secureTextFields.firstMatch)
        password.tap()
        password.typeText("made-up-pass-1\n")
        waitForPage("dashboard") { self.path($0).hasPrefix("/dashboard") }
        findOnPage("Nothing due today.")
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
        // Going to the page it is on would load it again at any moment of the next step.
        if self.path(page()).hasPrefix(path) { return }
        helper("/__test/go", ["path": path])
        waitForPage(path) { self.path($0).hasPrefix(path) }
    }

    /// What Deft itself never sends, to the same relay. The app is in front, so it is read there and shown 12 seconds later.
    private func push(_ body: String, url: String, tag: String, damaged: Bool = false) {
        let payload = ["title": "Robin Example", "body": body, "url": url, "tag": tag]
        let answer = helper("/__test/push", ["payload": payload, "damaged": damaged])
        XCTAssertEqual(answer["ok"] as? Bool, true, "\(answer)")
        deliver()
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
