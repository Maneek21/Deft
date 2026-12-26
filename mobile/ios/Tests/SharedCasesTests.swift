import XCTest
@testable import Deft

/// The cases both apps share: mobile/testing/vectors.json.
final class SharedCasesTests: XCTestCase {
    private lazy var cases: [String: Any] = {
        let file = Bundle(for: SharedCasesTests.self).url(forResource: "vectors", withExtension: "json")!
        return try! JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! [String: Any]
    }()
    private func group(_ name: String) -> (saved: Origin, cases: [[String: Any]]) {
        let group = cases[name] as! [String: Any]
        return (Origin(group["saved"] as? String)!, group["cases"] as! [[String: Any]])
    }

    func testTypedAddresses() {
        for one in cases["addresses"] as! [[String: Any]] {
            let input = one["input"] as! String
            let answer: String
            do { answer = try Origin.typed(input, debug: one["debug"] as? Bool ?? false).description } catch {
                answer = (error as! AddressError).rawValue
            }
            XCTAssertEqual(answer, one["origin"] as? String ?? one["error"] as? String, "typed: \(input)")
        }
    }

    func testNavigationStaysOnTheSavedServer() {
        let (saved, cases) = group("navigation")
        for one in cases {
            let url = one["url"] as! String
            XCTAssertEqual(Destination(url, saved: saved).rawValue, one["goes"] as? String, "goes: \(url)")
        }
        XCTAssertEqual(Destination(nil, saved: saved), .blocked)
    }

    func testANotificationNeverLeavesTheServer() {
        let (saved, cases) = group("notificationUrls")
        for one in cases {
            let url = one["url"] as! String
            XCTAssertEqual(notificationPage(url, saved: saved), one["opens"] as? String, "opens: \(url)")
        }
        XCTAssertNil(notificationPage(nil, saved: saved))
        XCTAssertEqual(notificationPage(defaultPage, saved: saved), "\(saved)\(defaultPage)")
    }

    func testOnlyTheSavedServersPageMayUseTheBridge() {
        let saved = Origin("https://acme.deft.ing")
        XCTAssertTrue(mayUseBridge(saved: saved, source: "https://acme.deft.ing", isMainFrame: true))
        XCTAssertFalse(mayUseBridge(saved: saved, source: "https://acme.deft.ing", isMainFrame: false), "a frame")
        XCTAssertFalse(mayUseBridge(saved: nil, source: "https://acme.deft.ing", isMainFrame: true), "no server saved")
        for source in ["https://acme.deft.ing.example.org", "https://xacme.deft.ing", "http://acme.deft.ing", "https://acme.deft.ing:8443",
                       "https://deft.ing", "null", "", "://", "file://", "about:blank", nil] {
            XCTAssertFalse(mayUseBridge(saved: saved, source: source, isMainFrame: true), "origin \(source ?? "nil")")
        }
    }

    // ---- RFC 8291

    private var example: [String: String] { cases["rfc8291"] as! [String: String] }
    private func bytes(_ name: String) -> Data { Data(base64URL: example[name]!)! }
    private var exampleKeys: PushKeys { PushKeys(privateKey: bytes("privateKey"), publicKey: bytes("publicKey"), auth: bytes("auth")) }

    func testDecryptsTheRfc8291Example() {
        XCTAssertEqual(WebPush.decrypt(bytes("body"), keys: exampleKeys).map { String(decoding: $0, as: UTF8.self) }, example["plaintext"])
    }

    func testRefusesWrongKeysAndChangedBodies() {
        let good = exampleKeys, other = PushKeys(), body = bytes("body")
        XCTAssertNil(WebPush.decrypt(body, keys: PushKeys(privateKey: other.privateKey, publicKey: good.publicKey, auth: good.auth)), "another private key")
        XCTAssertNil(WebPush.decrypt(body, keys: PushKeys(privateKey: good.privateKey, publicKey: other.publicKey, auth: good.auth)), "another public key")
        XCTAssertNil(WebPush.decrypt(body, keys: PushKeys(privateKey: good.privateKey, publicKey: good.publicKey, auth: other.auth)), "another auth secret")
        // A larger record size than the body needs (bytes 16 to 19) changes nothing the encryption protects.
        for at in body.indices where !(16...19).contains(at) {
            var changed = body
            changed[at] ^= 1
            XCTAssertNil(WebPush.decrypt(changed, keys: good), "byte \(at) changed")
        }
        for length in 0..<body.count { XCTAssertNil(WebPush.decrypt(body.prefix(length), keys: good), "cut to \(length)") }
        XCTAssertNil(WebPush.decrypt(body + [0], keys: good), "something after the record")
    }

    func testRefusesARecordSizeTheBodyDoesNotFit() {
        var body = bytes("body")
        body.replaceSubrange(16..<20, with: [0, 0, 0, 20])
        XCTAssertNil(WebPush.decrypt(body, keys: exampleKeys))
    }

    func testNewKeysAreValidAndDifferent() {
        let keys = PushKeys()
        XCTAssertEqual(keys.privateKey.count, 32)
        XCTAssertEqual(keys.auth.count, 16)
        XCTAssertTrue(WebPush.isPublicKey(keys.publicKey))
        XCTAssertNotEqual(keys, PushKeys())
    }

    func testAPointOffTheCurveIsNotAKey() {
        var key = bytes("publicKey")
        XCTAssertTrue(WebPush.isPublicKey(key))
        XCTAssertFalse(WebPush.isPublicKey(key.prefix(64)))
        XCTAssertFalse(WebPush.isPublicKey(nil))
        key[64] ^= 1
        XCTAssertFalse(WebPush.isPublicKey(key))
    }

    func testAnUnreadableMessageIsNotShown() {
        // The example decrypts, but is not Deft's JSON.
        XCTAssertNil(PushMessage(example["body"], keys: exampleKeys))
        XCTAssertNil(PushMessage("not base64 !", keys: exampleKeys))
        XCTAssertNil(PushMessage(nil, keys: exampleKeys))
    }

    func testBase64UrlHasNoPadding() {
        XCTAssertEqual(Data([0xfb, 0xff]).base64URL(), "-_8")
        XCTAssertEqual(Data(base64URL: "-_8="), Data([0xfb, 0xff]))
        XCTAssertNil(Data(base64URL: "+/8"))
    }
}
