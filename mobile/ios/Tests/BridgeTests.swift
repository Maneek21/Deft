import CryptoKit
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

    /// The sender's side of RFC 8291, to have a message for these keys.
    private func encrypt(_ text: String, for keys: PushKeys) throws -> String {
        let sender = P256.KeyAgreement.PrivateKey(), salt = Data((0..<16).map { _ in UInt8.random(in: 0...255) })
        let own = sender.publicKey.x963Representation
        let secret = try sender.sharedSecretFromKeyAgreement(with: P256.KeyAgreement.PublicKey(x963Representation: keys.publicKey))
        let input = secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: keys.auth,
                                                   sharedInfo: Data("WebPush: info\0".utf8) + keys.publicKey + own, outputByteCount: 32)
        let key = HKDF<SHA256>.deriveKey(inputKeyMaterial: input, salt: salt, info: Data("Content-Encoding: aes128gcm\0".utf8), outputByteCount: 16)
        let nonce = HKDF<SHA256>.deriveKey(inputKeyMaterial: input, salt: salt, info: Data("Content-Encoding: nonce\0".utf8), outputByteCount: 12)
        let box = try AES.GCM.seal(Data(text.utf8) + [2], using: key, nonce: AES.GCM.Nonce(data: nonce.withUnsafeBytes { Data($0) }))
        return (salt + [0, 0, 16, 0, 65] + own + box.ciphertext + box.tag).base64URL()
    }

    private func throughTheExtension(_ d: String) async -> UNNotificationContent {
        let received = UNMutableNotificationContent()
        received.title = "Deft"
        received.body = "Open Deft to review."
        received.userInfo = ["d": d, NotificationKey.url: "/put-there-by-someone-else"]
        let service = NotificationService()
        let done = expectation(description: "content")
        nonisolated(unsafe) var content: UNNotificationContent?
        service.didReceive(UNNotificationRequest(identifier: "1", content: received, trigger: nil)) { content = $0; done.fulfill() }
        await fulfillment(of: [done], timeout: 10)
        return content!
    }

    func testTheExtensionReplacesTheGeneralText() async throws {
        let record = record
        try PushStore.save(record)
        let content = await throughTheExtension(try encrypt(#"{"title":"Robin Example","body":"Bread is ready","tag":"t1","url":"/chat/1"}"#, for: record.keys))
        XCTAssertEqual(content.title, "Robin Example")
        XCTAssertEqual(content.body, "Bread is ready")
        XCTAssertEqual(content.userInfo[NotificationKey.url] as? String, "/chat/1")
        XCTAssertEqual(content.userInfo[NotificationKey.origin] as? String, saved.description)
    }

    func testTheExtensionKeepsTheGeneralTextForOtherKeysAndWithoutKeys() async throws {
        let message = try encrypt(#"{"title":"Robin Example","body":"Bread is ready"}"#, for: PushKeys())
        let without = await throughTheExtension(message)
        XCTAssertEqual(without.body, "Open Deft to review.")
        try PushStore.save(record)
        let other = await throughTheExtension(message)
        XCTAssertEqual(other.body, "Open Deft to review.")
    }
}
