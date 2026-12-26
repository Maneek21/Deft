package ing.deft.app

import android.annotation.SuppressLint
import android.os.Handler
import android.os.Looper
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONException
import org.json.JSONObject
import java.util.concurrent.Executor

/** What the bridge needs from the screen: the permission question. */
interface NotificationPermission {
    /** `granted`, `denied` or `prompt`. */
    fun state(): String
    fun ask(done: (granted: Boolean) -> Unit)
}

/** What else the page can ask of the screen. Called on the main thread. */
interface PageRequests {
    /** [closed] is called when the print panel is gone, or at once when there is none. */
    fun print(closed: () -> Unit)
    fun received(file: PageFile)
    fun refused(tooLarge: Boolean)
    /** The session ended, or notifications were turned off. */
    fun forgotten()
}

/**
 * `window.deftApp`, as mobile/CONTRACT.md describes it, for one web view and one server.
 *
 * Three checks, each enough on its own: the web view offers the native side only to pages of the saved origin; the
 * script leaves frames and other origins alone; and every call is checked again here. On a phone whose web view is too
 * old for the first, there is no bridge at all: the older `addJavascriptInterface` would reach every frame.
 *
 * The same script does what a web view leaves out: files the page made itself, and `window.print()`. Those calls are the
 * script's own, not part of the contract, and take the same way through the same checks.
 */
class Bridge(
    private val origin: Origin,
    private val store: Store,
    private val push: Push,
    private val permission: NotificationPermission,
    private val requests: PageRequests,
    private val files: PageFiles,
    private val fileWork: Executor,
) {
    private val main = Handler(Looper.getMainLooper())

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

    /** The page that was handing files over is gone. */
    fun forgetFiles() = fileWork.execute { files.forget() }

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
                val attempt = push.startEnabling()
                permission.ask { granted ->
                    if (!granted) return@ask refuse(BridgeError("PERMISSION_DENIED", "Notifications are not allowed for Deft on this phone."))
                    push.enable(attempt, origin, key) { subscription, error ->
                        if (error != null) refuse(error) else answer(JSONObject().put("subscription", subscription))
                    }
                }
            }
            "push.disable" -> {
                push.disable()
                requests.forgotten()
                answer(JSONObject())
            }
            "print" -> requests.print { answer(JSONObject()) }
            "file.begin", "file.piece", "file.end" -> {
                val params = call.optJSONObject("params") ?: JSONObject()
                fileWork.execute {
                    val result = runCatching { onFile(call.getString("method"), params) }
                    main.post {
                        result.onSuccess(::answer).onFailure { error ->
                            requests.refused((error as? FileRefused)?.tooLarge == true)
                            refuse(BridgeError("FILE_FAILED", "The app could not take this file."))
                        }
                    }
                }
            }
            else -> refuse(BridgeError("UNKNOWN_METHOD", "This version of the app does not know that method."))
        }
    }

    private fun onFile(method: String, params: JSONObject): JSONObject {
        fun text(name: String) = params.opt(name) as? String
        val id = params.optInt("file")
        when (method) {
            "file.begin" -> {
                val type = text("type")
                val ending = MimeTypeMap.getSingleton().getExtensionFromMimeType(type?.substringBefore(';'))
                val nameless = if (ending == null) "file" else "file.$ending"
                return JSONObject().put("file", files.begin(text("name"), type, params.optLong("size", -1), params.optBoolean("show"), nameless))
            }
            "file.piece" -> files.piece(id, text("data"))
            else -> files.end(id).let { file -> main.post { requests.received(file) } }
        }
        return JSONObject()
    }

    companion object {
        private const val NATIVE = "deftNative"

        /** Bytes of a file in one call; as text it is a third longer. */
        private const val PIECE = 384 * 1024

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

              // A browser stops the page while its print panel is open; here the page runs on, and hears `afterprint`
              // when the panel is closed. The web view sends both of its own each time it lays out the pages, which is
              // long before that and more than once: the page hears ours.
              let printing = false;
              for (const name of ['beforeprint', 'afterprint']) {
                window.addEventListener(name, (event) => { if (event.isTrusted) event.stopImmediatePropagation(); }, true);
              }
              window.print = () => {
                if (printing) return;
                printing = true;
                window.dispatchEvent(new Event('beforeprint'));
                const done = () => { printing = false; window.dispatchEvent(new Event('afterprint')); };
                call('print').then(done, done);
              };

              // Files the page made itself are `blob:` links, which no other app can read and a web view does not save.
              // They are often withdrawn right after the click, so the file behind each link is remembered while it is valid.
              const blobs = new Map();
              const { createObjectURL, revokeObjectURL } = URL;
              URL.createObjectURL = (object) => {
                const link = createObjectURL.call(URL, object);
                if (object instanceof Blob) blobs.set(link, object);
                return link;
              };
              URL.revokeObjectURL = (link) => {
                blobs.delete(String(link));
                revokeObjectURL.call(URL, link);
              };
              const read = (part) => new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(part);
              });
              const handOver = async (blob, name, show) => {
                let file;
                try {
                  ({ file } = await call('file.begin', { name, type: blob.type, size: blob.size, show }));
                  for (let at = 0; at < blob.size; at += $PIECE) {
                    const data = await read(blob.slice(at, at + $PIECE)).catch(() => null);
                    await call('file.piece', { file, data });
                  }
                  await call('file.end', { file });
                } catch { /* The app has told the person. */ }
              };
              const onLink = (link, event) => {
                const blob = blobs.get(link.href.split('#')[0]);
                const show = !link.hasAttribute('download');
                if (!blob || (show && link.target !== '_blank')) return;
                const name = link.download;
                // After the page's own handlers, which may have stopped the click.
                setTimeout(() => { if (!event.defaultPrevented) handOver(blob, name, show); });
              };
              window.addEventListener('click', (event) => {
                const link = event.composedPath().find((element) => element instanceof HTMLAnchorElement);
                if (link) onLink(link, event);
              }, true);
              // A link that was never put into the page: its click does not come past the window.
              const click = HTMLElement.prototype.click;
              HTMLElement.prototype.click = function () {
                if (this instanceof HTMLAnchorElement && !this.isConnected) {
                  this.addEventListener('click', (event) => onLink(this, event), { once: true });
                }
                click.call(this);
              };

              Object.defineProperty(window, 'deftApp', { value: Object.freeze({ version: 1, platform: 'android', call }), enumerable: true });
            })();
        """.trimIndent()

        /** Tells the page its device token changed. It checks where it runs, because a page can change at any moment. */
        fun changedEvent(origin: Origin) =
            "if (location.origin === ${JSONObject.quote(origin.toString())}) window.dispatchEvent(new Event('deft-app:push-changed'));"
    }
}
