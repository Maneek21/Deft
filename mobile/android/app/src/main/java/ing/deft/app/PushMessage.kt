package ing.deft.app

import org.json.JSONException
import org.json.JSONObject

/** What a notification says. `url` is not trusted: it goes through [notificationPage] when it is opened. */
data class PushMessage(val title: String, val body: String, val tag: String, val url: String?) {
    companion object {
        val GENERAL = PushMessage("Deft", "Open Deft to review.", "deft-attention", null)

        /**
         * The message in `d`, or null when these keys do not fit: it was for somebody who used this phone before, or for
         * keys that were replaced. A browser shows nothing then either.
         */
        fun read(d: String?, keys: PushKeys): PushMessage? {
            val plain = d?.let(::fromBase64Url)?.let { WebPush.decrypt(it, keys) } ?: return null
            return try {
                val json = JSONObject(String(plain, Charsets.UTF_8))
                fun text(name: String) = (json.opt(name) as? String)?.takeIf { it.isNotEmpty() }
                PushMessage(
                    title = text("title") ?: GENERAL.title,
                    body = text("body") ?: GENERAL.body,
                    tag = text("tag") ?: GENERAL.tag,
                    url = text("url"),
                )
            } catch (_: JSONException) {
                GENERAL
            }
        }
    }
}
