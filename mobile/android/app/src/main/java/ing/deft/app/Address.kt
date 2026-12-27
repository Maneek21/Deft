package ing.deft.app

/** What the person typed did not name a Deft address. */
class AddressError(val code: String) : Exception(code)

/**
 * The one server this phone is connected to, as `https://host[:port]`. Every decision about who may reach the bridge,
 * the keys or a notification compares against this. It is read by hand, not by a URL library, because libraries
 * disagree about odd addresses and the web view's own parser is a third opinion: what is odd is refused here.
 */
data class Origin(val scheme: String, val host: String, val port: Int?) {
    override fun toString() = "$scheme://$host" + (port?.let { ":$it" } ?: "")

    /** For showing to a person: no `https://`. */
    val label get() = host + (port?.let { ":$it" } ?: "")

    companion object {
        private val HOST_LABEL = Regex("[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?")

        /** The origin of an absolute http(s) address, or null when it is anything else or is written oddly. */
        fun of(url: String?): Origin? {
            if (url == null || !isPlain(url)) return null
            val scheme = listOf("https", "http").firstOrNull { startsWithAscii(url, "$it://") } ?: return null
            val authority = url.substring(scheme.length + 3).takeWhile { it != '/' && it != '?' && it != '#' }
            val host = asciiLowercase(authority.substringBefore(':'))
            if (host.length > 253 || !host.split('.').all { HOST_LABEL.matches(it) }) return null
            if (!authority.contains(':')) return Origin(scheme, host, null)
            val digits = authority.substringAfter(':')
            if (digits.isEmpty() || digits.length > 5 || !digits.all { it in '0'..'9' }) return null
            val port = digits.toInt()
            if (port !in 1..65535) return null
            return Origin(scheme, host, port.takeUnless { it == if (scheme == "https") 443 else 80 })
        }

        /** What the person typed on the first screen. Plain http only for this machine, and only in debug builds. */
        fun typed(input: String, debug: Boolean): Origin {
            val text = input.trim()
            if (text.isEmpty()) throw AddressError("empty")
            val hasScheme = text.contains("://")
            val origin = of(if (hasScheme) text else "https://$text") ?: throw AddressError("invalid")
            if (!hasScheme && !origin.host.contains('.')) throw AddressError("invalid")
            if (origin.scheme == "http" && !(debug && origin.host in LOCAL_HOSTS)) throw AddressError("not_https")
            return origin
        }

        private val LOCAL_HOSTS = setOf("localhost", "10.0.2.2")
    }
}

/** No space, control character or backslash: those are where parsers disagree. */
private fun isPlain(url: String) = url.none { it <= ' ' || it == '\\' || it == '\u007f' }

/** Only A to Z change. Kotlin's own functions also take the Kelvin sign for a k and the long s for an s. */
private fun asciiLowercase(text: String) = String(CharArray(text.length) { if (text[it] in 'A'..'Z') text[it] + 32 else text[it] })
private fun startsWithAscii(url: String, start: String) = asciiLowercase(url.take(start.length)) == start

enum class Destination { INSIDE, BROWSER, BLOCKED }

/** Where an address the page wants to go to opens: in the app, in the phone's own apps, or nowhere. */
fun destinationOf(url: String?, saved: Origin): Destination {
    val origin = Origin.of(url)
    return when {
        origin == saved -> Destination.INSIDE
        origin != null -> Destination.BROWSER
        url != null && isPlain(url) && (startsWithAscii(url, "mailto:") || startsWithAscii(url, "tel:")) -> Destination.BROWSER
        else -> Destination.BLOCKED
    }
}

/** The page a notification opens, or null when its address would leave the saved server. */
fun notificationPage(url: String?, saved: Origin): String? {
    if (url == null || !isPlain(url)) return null
    val page = if (url.startsWith("/") && !url.startsWith("//")) "$saved$url" else url
    return page.takeIf { Origin.of(it) == saved }
}

/** Where a notification leads when it names no page of its own, the same as the web app's service worker. */
const val DEFAULT_PAGE = "/inbox?lane=needs_you"

/** Whether a call may use the bridge: the page itself, never a frame in it, on exactly the saved server. */
fun mayUseBridge(saved: Origin?, source: String?, isMainFrame: Boolean) =
    saved != null && isMainFrame && Origin.of(source) == saved

/** Whether a certificate the web view refused belongs to the page itself. The web view reports pictures and scripts too. */
fun isPageOf(saved: Origin, failedUrl: String?, page: String?) =
    failedUrl != null && page != null && Origin.of(failedUrl) == saved && failedUrl.substringBefore('#') == page.substringBefore('#')
