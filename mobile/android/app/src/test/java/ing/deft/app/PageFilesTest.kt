package ing.deft.app

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.Base64

class PageFilesTest {
    @get:Rule val folder = TemporaryFolder()
    private val files by lazy { PageFiles(folder.root, limit = 1000) }
    private fun text(bytes: ByteArray) = Base64.getEncoder().encodeToString(bytes)
    private fun left() = folder.root.walk().filter { it.isFile }.count()
    private fun refused(tooLarge: Boolean = false, work: () -> Unit) =
        assertEquals(tooLarge, assertThrows(FileRefused::class.java) { work() }.tooLarge)

    @Test fun piecesBecomeTheFile() {
        val bytes = ByteArray(700) { it.toByte() }
        val id = files.begin("list.csv", "text/csv;charset=utf-8", 700, false)
        files.piece(id, text(bytes.copyOfRange(0, 400)))
        files.piece(id, text(bytes.copyOfRange(400, 700)))
        val whole = files.end(id)
        assertArrayEquals(bytes, whole.file.readBytes())
        assertEquals("list.csv", whole.file.name)
        assertEquals("text/csv", whole.type)
        refused { files.piece(id, "") }
    }

    @Test fun anEmptyFileIsAFile() = assertEquals(0, files.end(files.begin("empty.txt", "", 0, false)).file.length())

    @Test fun twoAtOnceDoNotMix() {
        val (one, two) = files.begin("same.txt", "", 1, false) to files.begin("same.txt", "", 1, false)
        files.piece(two, text(byteArrayOf(2)))
        files.piece(one, text(byteArrayOf(1)))
        assertArrayEquals(byteArrayOf(1), files.end(one).file.readBytes())
        assertArrayEquals(byteArrayOf(2), files.end(two).file.readBytes())
    }

    @Test fun whatIsTooLargeIsRefusedBeforeAnythingIsWritten() {
        refused(tooLarge = true) { files.begin("big", "", 1001, false) }
        refused { files.begin("odd", "", -1, false) }
        assertEquals(0, left())
    }

    @Test fun whatDoesNotFitItsAnnouncementLeavesNothing() {
        val more = files.begin("more", "", 3, false)
        refused { files.piece(more, text(ByteArray(4))) }
        val less = files.begin("less", "", 3, false)
        files.piece(less, text(ByteArray(2)))
        refused { files.end(less) }
        val unreadable = files.begin("unreadable", "", 3, false)
        refused { files.piece(unreadable, null) }
        val notBase64 = files.begin("not-base64", "", 3, false)
        assertThrows(IllegalArgumentException::class.java) { files.piece(notBase64, "?!") }
        refused { files.end(99) }
        assertEquals(0, left())
    }

    @Test fun anotherPageForgetsUnfinishedFiles() {
        val id = files.begin("half", "", 3, false)
        files.forget()
        refused { files.piece(id, "") }
        assertEquals(0, left())
    }

    @Test fun onlyWhatIsLookedAtIsShown() {
        fun shown(type: String) = files.end(files.begin("x", type, 0, true)).show
        listOf("application/pdf", "image/png", "text/plain;charset=utf-8", "audio/mpeg", "video/mp4").forEach { assertTrue(it, shown(it)) }
        listOf("text/html", "image/svg+xml", "application/vnd.android.package-archive", "application/octet-stream", "").forEach { assertFalse(it, shown(it)) }
        assertFalse(files.end(files.begin("x", "application/pdf", 0, false)).show)
    }

    @Test fun fileNames() {
        mapOf(
            "Prices May.pdf" to "Prices May.pdf",
            "Liste für Zoë 🍞.csv" to "Liste für Zoë 🍞.csv",
            "../../shared_prefs/push.xml" to "_.._shared_prefs_push.xml",
            "a\\b:c*d?e\"f<g>h|i.txt" to "a_b_c_d_e_f_g_h_i.txt",
            ".hidden" to "hidden",
            "two\nlines\u0000.txt" to "twolines.txt",
            "invoice\u202Efdp.exe" to "invoicefdp.exe",
            "notes.txt. . " to "notes.txt",
            "half\uD83C.txt" to "half.txt",
            "" to "file",
            " .. " to "file",
            null to "file",
        ).forEach { (name, clean) -> assertEquals(clean, cleanFileName(name)) }
        assertEquals("file.pdf", cleanFileName("", "file.pdf"))
        val long = cleanFileName("ü🍞".repeat(200) + ".xlsx")
        assertTrue(long, long.endsWith(".xlsx") && long.toByteArray().size in 170..180)
        assertEquals(long, cleanFileName(long))
        assertEquals(180, cleanFileName("a." + "b".repeat(400)).length)
    }

    @Test fun whenAPhotoCanAnswer() {
        listOf(arrayOf(), arrayOf(""), arrayOf("image/*"), arrayOf("image/png,image/jpeg"), arrayOf(".csv", ".JPG"), arrayOf("*/*")).forEach {
            assertTrue(it.joinToString(), acceptsPictures(it))
        }
        listOf(arrayOf(".csv,text/csv"), arrayOf("application/json", ".json"), arrayOf("audio/*")).forEach { assertFalse(it.joinToString(), acceptsPictures(it)) }
    }

    @Test fun theColourBehindThePage() {
        assertEquals(0xFF0F0E0D.toInt(), opaqueColour("rgb(15, 14, 13)", "rgb(1, 2, 3)"))
        assertEquals(0xFF0F0E0D.toInt(), opaqueColour("rgba(15, 14, 13, 1)"))
        assertEquals(0xFFFBFAF7.toInt(), opaqueColour("rgba(0, 0, 0, 0)", "rgb(251, 250, 247)"))
        assertEquals(0xFF010203.toInt(), opaqueColour("rgba(9, 9, 9, 0.5)", "rgba(1, 2, 3, 1.0)"))
        assertNull(opaqueColour("", "rgba(0, 0, 0, 0)"))
        assertNull(opaqueColour("null"))
    }
}
