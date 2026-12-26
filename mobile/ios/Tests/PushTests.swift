import XCTest
@testable import Deft

/// `push.enable` and `push.disable` against each other, and the request to the relay.
@MainActor
final class PushTests: XCTestCase {
    private let saved = Origin("https://acme.deft.ing")!
    private let key = PushKeys().publicKey.base64URL()
    private var before: Origin?
    private var ask: (() async -> Bool)!
    private var register: ((String, String, Origin) async throws -> String)!

    override func setUp() async throws {
        before = Server.saved
        Server.saved = saved
        PushStore.clear()
        (ask, register) = (Push.shared.ask, Push.shared.register)
        Push.shared.ask = { true }
        Push.shared.register = { _, _, relay in "\(relay)/v1/push/1" }
    }

    override func tearDown() async throws {
        Push.shared.disable()
        (Push.shared.ask, Push.shared.register) = (ask, register)
        Server.saved = before
    }

    private func enable() -> Task<Result<String, BridgeError>, Never> {
        Task {
            do { return .success(try await Push.shared.enable(key, for: saved)["endpoint"] as? String ?? "") } catch {
                return .failure(error as? BridgeError ?? .noToken)
            }
        }
    }

    private func moment() async throws { try await Task.sleep(nanoseconds: 200_000_000) }

    func testOneAtATime() async throws {
        var now = 0, most = 0, times = 0
        Push.shared.register = { _, _, relay in
            now += 1; most = max(most, now); times += 1
            try await Task.sleep(nanoseconds: 100_000_000)
            now -= 1
            return "\(relay)/v1/push/\(times)"
        }
        let calls = [enable(), enable(), enable()]
        for call in calls {
            let answer = await call.value
            XCTAssertEqual(answer, .success("\(BuildSetting.relay!)/v1/push/1"))
        }
        XCTAssertEqual(most, 1)
        XCTAssertEqual(times, 1, "the later calls get the same subscription")
    }

    func testDisableEndsWaitingCallsAtOnce() async throws {
        // Each wait in turn: the person's answer, then the relay's.
        for slow in ["person", "relay"] {
            Push.shared.ask = { if slow == "person" { try? await Task.sleep(nanoseconds: 3_000_000_000) }; return true }
            Push.shared.register = { _, _, relay in
                // Not cut short by a cancelled task, as an answer that is already on its way.
                await withCheckedContinuation { done in DispatchQueue.main.asyncAfter(deadline: .now() + 2) { done.resume() } }
                return "\(relay)/v1/push/late"
            }
            let calls = [enable(), enable()]
            try await moment()
            let start = Date()
            Push.shared.disable()
            for call in calls {
                let answer = await call.value
                XCTAssertEqual(answer, .failure(.stopped), slow)
            }
            XCTAssertLessThan(Date().timeIntervalSince(start), 1, slow)
            // A call after it does not wait for the old ones, and what they still bring is thrown away.
            Push.shared.ask = { true }
            Push.shared.register = { _, _, relay in "\(relay)/v1/push/new" }
            let next = await enable().value
            XCTAssertEqual(next, .success("\(BuildSetting.relay!)/v1/push/new"))
            try await Task.sleep(nanoseconds: 3_500_000_000)
            XCTAssertEqual(PushStore.load()?.endpoint, "\(BuildSetting.relay!)/v1/push/new", slow)
            Push.shared.disable()
        }
    }

    func testAnotherServerEndsIt() async throws {
        Push.shared.ask = {
            Server.saved = Origin("https://other.deft.ing")
            return true
        }
        var asked = false
        Push.shared.register = { _, _, relay in asked = true; return "\(relay)/v1/push/1" }
        let answer = await enable().value
        XCTAssertEqual(answer, .failure(.stopped))
        XCTAssertFalse(asked, "the relay is not told")
        XCTAssertNil(PushStore.load())
    }

    func testTheRelayIsNotFollowedElsewhere() async throws {
        let server = try await TinyServer(["/v1/devices": .init(status: "307 Temporary Redirect", headers: ["Location": "/elsewhere", "Set-Cookie": "a=b"], body: "")])
        for _ in 1...2 {
            do {
                _ = try await Relay.register("t", key, at: Origin(server.address)!)
                XCTFail("an endpoint")
            } catch { XCTAssertEqual(error as? BridgeError, .relay) }
        }
        XCTAssertEqual(server.paths, ["/v1/devices", "/v1/devices"])
        XCTAssertNil(HTTPCookieStorage.shared.cookies(for: URL(string: server.address)!)?.first { $0.name == "a" })
    }
}
