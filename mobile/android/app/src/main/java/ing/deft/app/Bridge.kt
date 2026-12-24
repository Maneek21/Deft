package ing.deft.app

import android.annotation.SuppressLint
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONException
import org.json.JSONObject

/** What the bridge needs from the screen: the permission question. */
interface NotificationPermission {
    /** `granted`, `denied` or `prompt`. */
    fun state(): String
    fun ask(done: (granted: Boolean) -> Unit)
}

/**
 * `window.deftApp`, as mobile/CONTRACT.md describes it, for one web view and one server.
 *
 * Three checks, each enough on its own: the web view offers the native side only to pages of the saved origin; the
 * script leaves frames and other origins alone; and every call is checked again here. On a phone whose web view is too
 * old for the first, there is no bridge at all: the older `addJavascriptInterface` would reach every frame.
 */
class Bridge(private val origin: Origin, private val store: Store, private val push: Push, private val permission: NotificationPermission) {
    @SuppressLint("RequiresFeature")
    fun attach(view: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
        val rules = setOf(origin.toString())
        WebViewCompat.addWebMessageListener(view, NATIVE, rules) { _, message, source, isMainFrame, reply ->
            if (mayUseBridge(origin, source.toString(), isMainFrame) && store.origin == origin) onMessage(message, reply)
        }
        WebViewCompat.addDocumentStartJavaScript(view, script(origin), rules)
    }

    private fun onMessage(message: WebMessageCompat, reply: JavaScriptReplyProxy) {
        if (message.type != WebMessageCompat.TYPE_STRING) return
        val call = try { JSONObject(message.data ?: return) } catch (_: JSONException) { return }
        val id = call.optInt("id")
        fun answer(result: JSONObject) = reply.postMessage(JSONObject().put("id", id).put("result", result).toString())
        fun refuse(error: BridgeError) =
            reply.postMessage(JSONObject().put("id", id).put("code", error.code).put("message", error.message).toString())

        when (call.opt("method")) {
            "push.state" -> answer(
                JSONObject().put("permission", permission.state()).put("subscription", push.subscription() ?: JSONObject.NULL),
            )
            "push.enable" -> {
                val key = call.optJSONObject("params")?.opt("applicationServerKey") as? String
                if (key == null || !WebPush.isPublicKey(fromBase64Url(key))) {
                    return refuse(BridgeError("BAD_PARAMS", "applicationServerKey must be a P-256 public key in base64url."))
                }
                if (!push.available) return refuse(push.unavailable())
                permission.ask { granted ->
                    if (!granted) return@ask refuse(BridgeError("PERMISSION_DENIED", "Notifications are not allowed for Deft on this phone."))
                    push.enable(origin, key) { subscription, error ->
                        if (error != null) refuse(error) else answer(JSONObject().put("subscription", subscription))
                    }
                }
            }
            "push.disable" -> {
                push.disable()
                answer(JSONObject())
            }
            else -> refuse(BridgeError("UNKNOWN_METHOD", "This version of the app does not know that method."))
        }
    }

    companion object {
        private const val NATIVE = "deftNative"

        fun script(origin: Origin) = """
            (() => {
              const native = window.$NATIVE;
              if (window.top !== window || location.origin !== ${JSONObject.quote(origin.toString())} || !native || window.deftApp) return;
              const waiting = new Map();
              let last = 0;
              native.onmessage = (event) => {
                const reply = JSON.parse(event.data);
                const call = waiting.get(reply.id);
                if (!call) return;
                waiting.delete(reply.id);
                if (reply.code) call.reject({ code: reply.code, message: reply.message });
                else call.resolve(reply.result);
              };
              const call = (method, params) => new Promise((resolve, reject) => {
                const id = ++last;
                const text = JSON.stringify({ id, method, params });
                waiting.set(id, { resolve, reject });
                native.postMessage(text);
              });
              Object.defineProperty(window, 'deftApp', { value: Object.freeze({ version: 1, platform: 'android', call }), enumerable: true });
            })();
        """.trimIndent()

        /** Tells the page its device token changed. It checks where it runs, because a page can change at any moment. */
        fun changedEvent(origin: Origin) =
            "if (location.origin === ${JSONObject.quote(origin.toString())}) window.dispatchEvent(new Event('deft-app:push-changed'));"
    }
}
