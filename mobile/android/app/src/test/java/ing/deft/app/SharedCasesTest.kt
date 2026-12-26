package ing.deft.app

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** The cases both apps share: mobile/testing/vectors.json. */
class SharedCasesTest {
    private val cases = JSONObject(File(System.getProperty("deft.vectors")!!).readText())
    private fun list(json: JSONObject, name: String) = json.getJSONArray(name).let { all -> (0 until all.length()).map(all::getJSONObject) }

    @Test fun typedAddresses() = list(cases, "addresses").forEach { case ->
        val input = case.getString("input")
        val answer = try { Origin.typed(input, case.optBoolean("debug")).toString() } catch (error: AddressError) { error.code }
        assertEquals("typed: $input", if (case.has("origin")) case.getString("origin") else case.getString("error"), answer)
    }

    @Test fun lettersThatOnlyLookLikeAsciiAreNotTaken() {
        // Kotlin's own lower case of the Kelvin sign is a plain k.
        assertNull(Origin.of("https://chec\u212a.example.org"))
        assertEquals(Destination.BLOCKED, destinationOf("https://chec\u212a.example.org/", Origin.of("https://check.example.org")!!))
    }

    @Test fun aRefusedCertificateBelongsToThePageOrNot() {
        val saved = Origin.of("https://acme.deft.ing")!!
        val page = "https://acme.deft.ing/chat/1"
        assertTrue(isPageOf(saved, page, page))
        assertTrue("a place in the page", isPageOf(saved, page, "$page#m2"))
        assertFalse("a picture of the page", isPageOf(saved, "https://acme.deft.ing/logo.png", page))
        assertFalse("another server", isPageOf(saved, "https://example.org/", "https://example.org/"))
        assertFalse(isPageOf(saved, null, page))
        assertFalse(isPageOf(saved, page, null))
    }

    @Test fun navigationStaysOnTheSavedServer() {
        val group = cases.getJSONObject("navigation")
        val saved = Origin.of(group.getString("saved"))!!
        list(group, "cases").forEach { case ->
            assertEquals("goes: ${case.getString("url")}", case.getString("goes"), destinationOf(case.getString("url"), saved).name.lowercase())
        }
        assertEquals(Destination.BLOCKED, destinationOf(null, saved))
    }

    @Test fun onlyTheSavedServersPageMayUseTheBridge() {
        val saved = Origin.of("https://acme.deft.ing")!!
        assertTrue(mayUseBridge(saved, "https://acme.deft.ing", true))
        assertFalse("a frame", mayUseBridge(saved, "https://acme.deft.ing", false))
        assertFalse("no server saved", mayUseBridge(null, "https://acme.deft.ing", true))
        listOf("https://acme.deft.ing.example.org", "https://xacme.deft.ing", "http://acme.deft.ing", "https://acme.deft.ing:8443",
            "https://deft.ing", "null", "", null, "file://", "about:blank").forEach {
            assertFalse("origin $it", mayUseBridge(saved, it, true))
        }
    }

    @Test fun aNotificationNeverLeavesTheServer() {
        val group = cases.getJSONObject("notificationUrls")
        val saved = Origin.of(group.getString("saved"))!!
        list(group, "cases").forEach { case ->
            val expected = if (case.isNull("opens")) null else case.getString("opens")
            assertEquals("opens: ${case.getString("url")}", expected, notificationPage(case.getString("url"), saved))
        }
        assertNull(notificationPage(null, saved))
        assertEquals("$saved$DEFAULT_PAGE", notificationPage(DEFAULT_PAGE, saved))
    }

    private val example = cases.getJSONObject("rfc8291")
    private fun bytes(name: String) = fromBase64Url(example.getString(name))!!
    private fun exampleKeys() = PushKeys(bytes("privateKey"), bytes("publicKey"), bytes("auth"))

    @Test fun decryptsTheRfc8291Example() =
        assertEquals(example.getString("plaintext"), String(WebPush.decrypt(bytes("body"), exampleKeys())!!))

    @Test fun refusesWrongKeysAndChangedBodies() {
        val good = exampleKeys()
        val body = bytes("body")
        val other = WebPush.newKeys()
        assertNull("another private key", WebPush.decrypt(body, PushKeys(other.privateKey, good.publicKey, good.auth)))
        assertNull("another public key", WebPush.decrypt(body, PushKeys(good.privateKey, other.publicKey, good.auth)))
        assertNull("another auth secret", WebPush.decrypt(body, PushKeys(good.privateKey, good.publicKey, other.auth)))
        for (at in body.indices) {
            // A larger record size than the body needs changes nothing the encryption protects.
            if (at in 16..19) continue
            val changed = body.clone().also { it[at] = (it[at].toInt() xor 1).toByte() }
            assertNull("byte $at changed", WebPush.decrypt(changed, good))
        }
        for (length in body.indices) assertNull("cut to $length", WebPush.decrypt(body.copyOf(length), good))
        assertNull("something after the record", WebPush.decrypt(body + 0, good))
    }

    @Test fun refusesARecordSizeTheBodyDoesNotFit() {
        val body = bytes("body").also { it[16] = 0; it[17] = 0; it[18] = 0; it[19] = 20 }
        assertNull(WebPush.decrypt(body, exampleKeys()))
    }

    @Test fun newKeysAreValidAndDifferent() {
        repeat(50) {
            val keys = WebPush.newKeys()
            assertEquals(32, keys.privateKey.size)
            assertEquals(16, keys.auth.size)
            assertTrue(WebPush.isPublicKey(keys.publicKey))
        }
        assertNotEquals(WebPush.newKeys().privateKey.base64Url(), WebPush.newKeys().privateKey.base64Url())
    }

    @Test fun aPointOffTheCurveIsNotAKey() {
        val key = bytes("publicKey")
        assertTrue(WebPush.isPublicKey(key))
        assertFalse(WebPush.isPublicKey(key.clone().also { it[64] = (it[64].toInt() xor 1).toByte() }))
        assertFalse(WebPush.isPublicKey(key.copyOf(64)))
        assertFalse(WebPush.isPublicKey(null))
    }

    @Test fun aMessageForOtherKeysIsNoMessage() {
        val keys = exampleKeys()
        assertNull("somebody else's", PushMessage.read(example.getString("body"), WebPush.newKeys()))
        assertNull(PushMessage.read("not base64 !", keys))
        assertNull(PushMessage.read(null, keys))
        // The example decrypts, but is not Deft's JSON.
        assertEquals(PushMessage.GENERAL, PushMessage.read(example.getString("body"), keys))
        assertEquals("Open Deft to review.", PushMessage.GENERAL.body)
    }

    @Test fun base64UrlHasNoPadding() {
        assertEquals("-_8", byteArrayOf(-5, -1).base64Url())
        assertArrayEquals(byteArrayOf(-5, -1), fromBase64Url("-_8="))
        assertNull(fromBase64Url("+/8"))
    }
}
