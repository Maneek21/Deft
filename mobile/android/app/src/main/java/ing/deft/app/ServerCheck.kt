package ing.deft.app

import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import javax.net.ssl.SSLException

sealed interface ServerAnswer {
    data object Deft : ServerAnswer
    data object Other : ServerAnswer
    data object Unreachable : ServerAnswer
    data object Insecure : ServerAnswer
    data class Moved(val to: Origin) : ServerAnswer
}

/** Asks an address whether a Deft server is there. Not on the main thread. */
object ServerCheck {
    fun ask(origin: Origin): ServerAnswer = try {
        // `/health` answers where the web app and the API share an address; the web app's own worker file anywhere else.
        val health = get(origin, "/health")
        if (health is Page.Found && isHealth(health.text)) ServerAnswer.Deft
        else when (val worker = get(origin, "/deft-sw.js")) {
            is Page.Found -> if (worker.text.contains("deft-attention")) ServerAnswer.Deft else ServerAnswer.Other
            is Page.Elsewhere -> ServerAnswer.Moved(worker.to)
            Page.Missing -> ServerAnswer.Other
        }
    } catch (_: SSLException) {
        ServerAnswer.Insecure
    } catch (_: IOException) {
        ServerAnswer.Unreachable
    }

    private fun isHealth(text: String) = try {
        JSONObject(text).run { optString("status") == "ok" && has("release") && has("schema_head") }
    } catch (_: JSONException) {
        false
    }

    private sealed interface Page {
        data class Found(val text: String) : Page
        data class Elsewhere(val to: Origin) : Page
        data object Missing : Page
    }

    private fun get(origin: Origin, path: String): Page {
        val connection = URL("$origin$path").openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 10_000
            connection.readTimeout = 10_000
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            return when (connection.responseCode) {
                200 -> Page.Found(connection.inputStream.use { stream ->
                    val bytes = ByteArray(64 * 1024)
                    var size = 0
                    while (size < bytes.size) {
                        val read = stream.read(bytes, size, bytes.size - size)
                        if (read < 0) break
                        size += read
                    }
                    String(bytes, 0, size)
                })
                in 300..399 -> Origin.of(connection.getHeaderField("Location"))?.takeIf { it != origin }?.let { Page.Elsewhere(it) } ?: Page.Missing
                else -> Page.Missing
            }
        } finally {
            connection.disconnect()
        }
    }
}
