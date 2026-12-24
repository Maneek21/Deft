import UserNotifications
import WebKit
import XCTest
@testable import Deft

/// The bridge in a real web view. `loadHTMLString` gives a page any origin without a network.
@MainActor
final class BridgeTests: XCTestCase, WKNavigationDelegate {
    private let saved = Origin("https://acme.deft.ing")!
    private var before: Origin?
    private var loaded: XCTestExpectation?

    override func setUp() async throws {
        before = Server.saved
        Server.saved = saved
        PushStore.clear()
    }

    override func tearDown() async throws {
        PushStore.clear()
        Server.saved = before
    }

    private func page(_ address: String, _ html: String = "<p>page</p>") async -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        Bridge(origin: saved).attach(to: configuration)
        let web = WKWebView(frame: .zero, configuration: configuration)
        web.navigationDelegate = self
        let loaded = expectation(description: address)
        self.loaded = loaded
        web.loadHTMLString(html, baseURL: URL(string: address))
        await fulfillment(of: [loaded], timeout: 20)
        return web
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded?.fulfill() }

    private func run(_ web: WKWebView, _ script: String) async throws -> String? {
        try await web.callAsyncJavaScript(script, contentWorld: .page) as? String
    }

    private let direct = """
        try { return JSON.stringify(await webkit.messageHandlers.deftNative.postMessage({ method: 'push.state' })) }
        catch (error) { return 'refused' }
        """

    func testTheSavedServerHasTheBridge() async throws {
        let web = await page("https://acme.deft.ing/chat")
        let about = try await run(web, "return deftApp.platform + deftApp.version + location.origin")
        XCTAssertEqual(about, "ios1https://acme.deft.ing")
        let state = try await run(web, "const s = await deftApp.call('push.state'); return typeof s.permission + ' ' + s.subscription")
        XCTAssertEqual(state, "string null")
    }

    func testOtherOriginsHaveNeitherTheBridgeNorTheNativeSide() async throws {
        for address in ["https://acme.deft.ing.example.org/", "https://xacme.deft.ing/", "http://acme.deft.ing/", "https://acme.deft.ing:8443/",
                        "https://deft.ing/", "about:blank"] {
            let web = await page(address)
            let bridge = try await run(web, "return typeof window.deftApp")
            XCTAssertEqual(bridge, "undefined", address)
            let answer = try await run(web, direct)
            XCTAssertEqual(answer, "refused", address)
        }
    }

    func testAFrameOnTheSameServerIsRefused() async throws {
        let web = await page("https://acme.deft.ing/", "<iframe srcdoc='<p>frame</p>'></iframe>")
        let script = """
            const frame = document.querySelector('iframe').contentWindow;
            if (frame.deftApp) return 'bridge';
            try { return JSON.stringify(await frame.webkit.messageHandlers.deftNative.postMessage({ method: 'push.state' })) }
            catch (error) { return 'refused' }
            """
        let answer = try await run(web, script)
        XCTAssertEqual(answer, "refused")
    }

    func testNothingAnswersOnceAnotherServerIsSaved() async throws {
        let web = await page("https://acme.deft.ing/")
        Server.saved = Origin("https://other.deft.ing")
        let answer = try await run(web, direct)
        XCTAssertEqual(answer, "refused")
    }

    func testErrorsHaveACodeAndAMessage() async throws {
        let web = await page("https://acme.deft.ing/")
        let call = { (what: String) in "try { await deftApp.call(\(what)); return 'no error' } catch (e) { return e.code + (e.message ? '' : ' without message') }" }
        let expected = ["'push.nothing'": "UNKNOWN_METHOD", "'push.enable'": "BAD_PARAMS", "'push.enable', { applicationServerKey: 'AAAA' }": "BAD_PARAMS",
                        "'push.enable', { applicationServerKey: 7 }": "BAD_PARAMS", "undefined": "UNKNOWN_METHOD"]
        for (what, code) in expected {
            let answer = try await run(web, call(what))
            XCTAssertEqual(answer, code, what)
        }
    }

    // ---- Keys and notifications

    private var record: PushRecord {
        PushRecord(origin: saved.description, endpoint: "https://relay.example.org/v1/push/1", token: "t", applicationServerKey: "k", keys: PushKeys())
    }

    func testTheRecordIsKeptInTheSharedGroupAndForgotten() async throws {
        let record = record
        try PushStore.save(record)
        XCTAssertEqual(PushStore.load(), record)
        XCTAssertNotNil(Push.shared.subscription(for: saved))
        XCTAssertNil(Push.shared.subscription(for: Origin("https://other.deft.ing")!), "another server's page never sees it")
        let web = await page("https://acme.deft.ing/")
        let text = try await run(web, "return JSON.stringify((await deftApp.call('push.state')).subscription)")
        XCTAssertFalse(try XCTUnwrap(text).contains(record.keys.privateKey.base64URL()), "the private key stays")
        _ = try await run(web, "await deftApp.call('push.disable'); return ''")
        XCTAssertNil(PushStore.load())
    }

    func testAChangedTokenAsksThePageToSubscribeAgain() throws {
        try PushStore.save(record)
        var told = 0
        Push.shared.onChanged = { told += 1 }
        defer { Push.shared.onChanged = nil }
        Push.shared.received("t")
        XCTAssertEqual(told, 0)
        Push.shared.received("another")
        XCTAssertEqual(told, 1)
        XCTAssertTrue(Push.shared.changed)
        XCTAssertNil(PushStore.load())
        Push.shared.disable()
        XCTAssertFalse(Push.shared.changed)
    }

    func testAMessageThatCannotBeReadKeepsTheGeneralText() {
        let received = UNMutableNotificationContent()
        received.userInfo = ["d": "AAAA"]
        XCTAssertNil(readContent(received, record: record))
        received.userInfo = [:]
        XCTAssertNil(readContent(received, record: record))
    }
}
