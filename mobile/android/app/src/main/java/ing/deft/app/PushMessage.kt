package ing.deft.app

import org.json.JSONException
import org.json.JSONObject

/** What a notification says. `url` is not trusted: it goes through [notificationPage] when it is opened. */
data class PushMessage(val title: String, val body: String, val tag: String, val url: String?) {
    companion object {
        val GENERAL = PushMessage("Deft", "Open Deft to review.", "deft-attention", null)

        /** The message in `d`, or the general text when it cannot be read. */
        fun read(d: String?, keys: PushKeys): PushMessage {
            val plain = d?.let(::fromBase64Url)?.let { WebPush.decrypt(it, keys) } ?: return GENERAL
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
