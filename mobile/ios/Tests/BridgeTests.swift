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

    private func page(_ address: String, _ html: String = "<p>page</p>", print: (() async -> Void)? = nil) async -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let bridge = Bridge(origin: saved)
        bridge.onPrint = print
        bridge.attach(to: configuration)
        let web = WKWebView(frame: .zero, configuration: configuration)
        web.navigationDelegate = self
        let loaded = expectation(description: address)
        self.loaded = loaded
        web.loadHTMLString(html, baseURL: URL(string: address))
        await fulfillment(of: [loaded], timeout: 90) // The first web view of a new simulator is slow.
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

    // ---- Printing

    func testPrintOpensThePanelBetweenThePagesEvents() async throws {
        var panels = 0
        let web = await page("https://acme.deft.ing/", print: {
            panels += 1
            try? await Task.sleep(nanoseconds: 300_000_000)
        })
        let events = try await run(web, """
            const seen = [];
            window.onbeforeprint = () => seen.push('before');
            const after = new Promise((resolve) => addEventListener('afterprint', () => { seen.push('after'); resolve(); }));
            window.print(); window.print(); seen.push('open');
            await after;
            return seen.join(' ')
            """)
        XCTAssertEqual(events, "before open after")
        XCTAssertEqual(panels, 1)
    }

    func testOnlyThePageOfTheSavedServerCanPrint() async throws {
        var panels = 0
        let elsewhere = await page("https://deft.ing/", print: { panels += 1 })
        let web = await page("https://acme.deft.ing/", "<iframe srcdoc='<p>frame</p>'></iframe>", print: { panels += 1 })
        let send = "try { await webkit.messageHandlers.deftNative.postMessage({ print: true }); return 'printed' } catch (error) { return 'refused' }"
        let other = try await run(elsewhere, send)
        XCTAssertEqual(other, "refused")
        let frame = try await run(web, "return await document.querySelector('iframe').contentWindow.eval(\"(async () => { \(send) })()\")")
        XCTAssertEqual(frame, "refused")
        XCTAssertEqual(panels, 0)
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

    func testATapOpensOnlyAnAddressThatWasEncrypted() throws {
        let record = record, start = "\(saved)\(defaultPage)"
        let received = UNMutableNotificationContent()
        received.userInfo = ["d": try encrypt(#"{"url":"/chat/1"}"#, for: record.keys)]
        let info = try XCTUnwrap(readContent(received, record: record)).userInfo
        XCTAssertEqual(tappedPage(info, record: record, saved: saved), "\(saved)/chat/1")
        XCTAssertEqual(tappedPage(info, record: nil, saved: saved), start, "signed out")
        XCTAssertEqual(tappedPage(info, record: record, saved: Origin("https://other.deft.ing")!), "https://other.deft.ing\(defaultPage)")
        // The same server, but the address stands outside the encryption, with or without somebody's proof.
        XCTAssertEqual(tappedPage([NotificationKey.url: "/chat/2", NotificationKey.origin: saved.description], record: record, saved: saved), start)
        var changed = info
        changed[NotificationKey.url] = "/chat/2"
        XCTAssertEqual(tappedPage(changed, record: record, saved: saved), start)
        // Encrypted, but somewhere else.
        received.userInfo = ["d": try encrypt(#"{"url":"https://example.org/"}"#, for: record.keys)]
        XCTAssertEqual(tappedPage(try XCTUnwrap(readContent(received, record: record)).userInfo, record: record, saved: saved), start)
    }

    func testTheExtensionAnswersOnce() async throws {
        let record = record
        try PushStore.save(record)
        let received = UNMutableNotificationContent()
        received.body = "Open Deft to review."
        received.userInfo = ["d": try encrypt(#"{"body":"Bread is ready"}"#, for: record.keys), NotificationKey.url: "/put-there-by-someone-else"]
        for _ in 1...50 {
            let service = NotificationService()
            let lock = NSLock()
            nonisolated(unsafe) var answers: [UNNotificationContent] = []
            let out = expectation(description: "time is out")
            out.expectedFulfillmentCount = 4
            for _ in 1...4 {
                DispatchQueue.global().async {
                    service.serviceExtensionTimeWillExpire()
                    out.fulfill()
                }
            }
            service.didReceive(UNNotificationRequest(identifier: "1", content: received, trigger: nil)) { content in lock.withLock { answers.append(content) } }
            service.serviceExtensionTimeWillExpire()
            await fulfillment(of: [out], timeout: 10)
            try await Task.sleep(nanoseconds: 20_000_000)
            let all = lock.withLock { answers }
            XCTAssertEqual(all.count, 1)
            XCTAssertNil(all.first?.userInfo[NotificationKey.url], "whatever it had time for")
        }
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

    private func throughTheExtension(_ d: String, before: @escaping () -> Void = {}) async -> UNNotificationContent {
        let received = UNMutableNotificationContent()
        received.title = "Deft"
        received.body = "Open Deft to review."
        received.sound = .default
        received.userInfo = ["d": d, NotificationKey.url: "/put-there-by-someone-else"]
        let service = NotificationService()
        service.delivered = { answer in
            before()
            answer([])
        }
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
        XCTAssertNotNil(content.sound)
    }

    /// Signed out, or somebody else signed in, between reading a message and showing it.
    func testAMessageReadForSomebodyWhoIsGoneIsNotShown() async throws {
        let first = record, next = record
        let message = try encrypt(#"{"title":"Robin Example","body":"Bread is ready"}"#, for: first.keys)
        let ways: [() -> Void] = [{ PushStore.clear() }, { _ = try? PushStore.save(next) }]
        for way in ways {
            try PushStore.save(first)
            let content = await throughTheExtension(message, before: way)
            XCTAssertEqual(content.title, "Deft")
            XCTAssertEqual(content.body, "Open Deft to review.")
            XCTAssertTrue(content.userInfo.isEmpty)
            XCTAssertNil(content.sound)
        }
    }

    func testTheExtensionKeepsTheGeneralTextForOtherKeysAndWithoutKeys() async throws {
        let message = try encrypt(#"{"title":"Robin Example","body":"Bread is ready"}"#, for: PushKeys())
        let without = await throughTheExtension(message)
        XCTAssertEqual(without.body, "Open Deft to review.")
        XCTAssertTrue(without.userInfo.isEmpty)
        XCTAssertNotNil(without.sound, "a phone that was not unlocked since it started has no keys yet")
        try PushStore.save(record)
        let other = await throughTheExtension(message)
        XCTAssertEqual(other.body, "Open Deft to review.")
        XCTAssertTrue(other.userInfo.isEmpty)
        XCTAssertNil(other.sound, "it was not for whoever has the phone now")
        XCTAssertEqual(other.interruptionLevel, .passive)
    }
}
