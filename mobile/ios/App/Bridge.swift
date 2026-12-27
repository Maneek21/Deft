import WebKit

/// `window.deftApp`, as mobile/CONTRACT.md describes it, for one web view and one server.
///
/// The script leaves frames and other origins alone. WebKit still shows the native side to every frame, so each call
/// is checked again here, against what WebKit itself says about the frame that sent it.
@MainActor
final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    private static let native = "deftNative"
    private let origin: Origin
    /// Shows the print panel and returns when it is closed.
    var onPrint: (() async -> Void)?

    init(origin: Origin) {
        self.origin = origin
    }

    func attach(to configuration: WKWebViewConfiguration) {
        let content = configuration.userContentController
        content.addUserScript(WKUserScript(source: Bridge.script(for: origin), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        content.addScriptMessageHandler(self, contentWorld: .page, name: Bridge.native)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let source = message.frameInfo.securityOrigin.address
        guard mayUseBridge(saved: origin, source: source, isMainFrame: message.frameInfo.isMainFrame), Server.saved == origin else {
            return replyHandler(nil, "refused")
        }
        let call = message.body as? [String: Any]
        if call?["print"] as? Bool == true {
            Task {
                await onPrint?()
                replyHandler(nil, nil)
            }
            return
        }
        let method = call?["method"] as? String
        let params = call?["params"] as? [String: Any]
        Task {
            do {
                replyHandler(["result": try await answer(method, params)], nil)
            } catch {
                let known = error as? BridgeError ?? .noToken
                replyHandler(["code": known.code, "message": known.message], nil)
            }
        }
    }

    private func answer(_ method: String?, _ params: [String: Any]?) async throws -> [String: Any] {
        switch method {
        case "push.state":
            return ["permission": await Push.shared.permission(), "subscription": Push.shared.subscription(for: origin) ?? NSNull()]
        case "push.enable":
            guard let key = params?["applicationServerKey"] as? String else { throw BridgeError.badKey }
            return ["subscription": try await Push.shared.enable(key, for: origin)]
        case "push.disable":
            Push.shared.disable()
            return [:]
        default:
            throw BridgeError.unknown
        }
    }

    static func script(for origin: Origin) -> String {
        // An origin has only letters, digits, dots, hyphens and colons, so it can stand in quotes as it is.
        """
        (() => {
          const native = window.webkit?.messageHandlers?.\(native);
          if (window.top !== window || location.origin !== '\(origin)' || !native || window.deftApp) return;
          const call = async (method, params) => {
            const reply = await native.postMessage({ method, params: params === undefined ? null : JSON.parse(JSON.stringify(params)) });
            if (reply.code) throw { code: reply.code, message: reply.message };
            return reply.result;
          };
          Object.defineProperty(window, 'deftApp', { value: Object.freeze({ version: 1, platform: 'ios', call }), enumerable: true });
          // A web view has no printing of its own. A browser stops the page while its panel is open; here the page runs
          // on, and hears `afterprint` when the panel is closed.
          let printing = false;
          // WebKit sends both of its own while it lays out the pages, long before the panel is closed: the page hears ours.
          for (const name of ['beforeprint', 'afterprint']) {
            window.addEventListener(name, (event) => { if (event.isTrusted) event.stopImmediatePropagation(); }, true);
          }
          window.print = () => {
            if (printing) return;
            printing = true;
            window.dispatchEvent(new Event('beforeprint'));
            const done = () => { printing = false; window.dispatchEvent(new Event('afterprint')); };
            native.postMessage({ print: true }).then(done, done);
          };
        })();
        """
    }

    /// Tells the page its device token changed. It checks where it runs, because a page can change at any moment.
    static func changedEvent(for origin: Origin) -> String {
        "if (location.origin === '\(origin)') window.dispatchEvent(new Event('deft-app:push-changed'));"
    }
}

extension WKSecurityOrigin {
    var address: String { "\(self.protocol)://\(host)" + (port == 0 ? "" : ":\(port)") }
}
