package ing.deft.app

import java.io.File
import java.io.IOException
import java.util.Base64
import java.util.UUID

/** A whole file from the page, alone in a folder of its own. `show` is for a look in another app instead of saving. */
class PageFile(val file: File, val type: String, val show: Boolean)

class FileRefused(val tooLarge: Boolean) : Exception()

/**
 * Files the page made, such as an export: they exist only inside the web view, so the page hands them over in pieces.
 * Every size is checked against what was announced. Used from one background thread.
 */
class PageFiles(private val folder: File, private val limit: Long = LIMIT) {
    private class Coming(val file: File, val type: String, val size: Long, val show: Boolean) { var received = 0L }

    private val coming = HashMap<Int, Coming>()
    private var last = 0

    /** The number the page names the file by from here on. */
    fun begin(name: String?, type: String?, size: Long, show: Boolean, nameless: String = "file"): Int {
        if (size > limit) throw FileRefused(tooLarge = true)
        if (size < 0 || coming.size >= AT_ONCE) throw FileRefused(tooLarge = false)
        val own = File(folder, UUID.randomUUID().toString())
        val file = File(own, cleanFileName(name, nameless))
        if (!own.mkdirs() || !file.createNewFile()) throw IOException("no room")
        coming[++last] = Coming(file, type.orEmpty().substringBefore(';').trim(), size, show)
        return last
    }

    fun piece(id: Int, data: String?) {
        val one = coming[id] ?: throw FileRefused(tooLarge = false)
        try {
            if (data == null || data.length > PIECE) throw FileRefused(tooLarge = false)
            val bytes = Base64.getDecoder().decode(data)
            one.received += bytes.size
            if (one.received > one.size) throw FileRefused(tooLarge = false)
            one.file.appendBytes(bytes)
        } catch (error: Exception) {
            drop(id)
            throw error
        }
    }

    fun end(id: Int): PageFile {
        val one = coming[id] ?: throw FileRefused(tooLarge = false)
        if (one.received != one.size) {
            drop(id)
            throw FileRefused(tooLarge = false)
        }
        coming.remove(id)
        return PageFile(one.file, one.type, one.show && mayBeShown(one.type))
    }

    /** The page is gone: what it had not finished never will be. */
    fun forget() = coming.keys.toList().forEach(::drop)

    private fun drop(id: Int) {
        coming.remove(id)?.file?.parentFile?.deleteRecursively()
    }

    companion object {
        const val LIMIT_MB = 200
        private const val LIMIT = LIMIT_MB * 1024L * 1024L
        private const val AT_ONCE = 8
        private const val PIECE = 1024 * 1024
    }
}

/** Only what is looked at. Anything else, such as a web page or an app package, is saved instead of started. */
fun mayBeShown(type: String) = type in setOf("application/pdf", "text/plain", "image/png", "image/jpeg", "image/gif", "image/webp") ||
    type.startsWith("audio/") || type.startsWith("video/")

/** A name any storage on the phone takes: no folders, nothing invisible, not hidden, not too long, its ending kept. */
fun cleanFileName(name: String?, nameless: String = "file"): String {
    val clean = StringBuilder()
    name.orEmpty().codePoints().forEach { point ->
        when {
            point < 0x10000 && point.toChar() in "/\\:*?\"<>|" -> clean.append('_')
            // Among the format characters are those that turn the direction of text and so disguise an ending.
            Character.getType(point).toByte() in setOf(Character.CONTROL, Character.FORMAT, Character.SURROGATE, Character.UNASSIGNED) -> Unit
            else -> clean.appendCodePoint(point)
        }
    }
    val text = clean.toString().trim { it == '.' || it.isWhitespace() }.ifEmpty { return nameless }
    val ending = text.substringAfterLast('.', "").let { if (it.isEmpty() || it.length > 16) "" else ".$it" }
    var start = text.removeSuffix(ending)
    while ((start + ending).toByteArray().size > 180) start = start.substring(0, start.offsetByCodePoints(start.length, -1))
    return start + ending
}

/** Whether a page's file question can be answered with a photo. `accept` holds types and endings, or nothing for any file. */
fun acceptsPictures(accept: Array<String>): Boolean {
    val wanted = accept.flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
    return wanted.isEmpty() || wanted.any { it == "*/*" || it.startsWith("image/") || it in setOf(".jpg", ".jpeg", ".png", ".webp", ".heic") }
}

/** The first of the page's background colours that hides what is behind it, as 0xFFRRGGBB, or null. */
fun opaqueColour(vararg css: String): Int? = css.firstNotNullOfOrNull { text ->
    Regex("""rgba?\((\d{1,3}), (\d{1,3}), (\d{1,3})(, 1(\.0+)?)?\)""").matchEntire(text.trim())
        ?.let { found -> (1..3).fold(0xFF) { all, at -> all shl 8 or found.groupValues[at].toInt().coerceAtMost(255) } }
}
