package ing.deft.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** push.disable while push.enable waits: nothing is saved, and nothing is sent after it. */
class AttemptsTest {
    private val attempts = Attempts()
    private val done = mutableListOf<String>()

    private fun subscribe(attempt: Int, offDuring: String = "", known: String? = null): String {
        fun step(name: String) {
            done += name
            if (name == offDuring) attempts.endAll { done += "off" }
        }
        return attempts.subscribe(
            attempt,
            token = { step("token"); "a token" },
            known = { known },
            register = { step("relay"); "an endpoint for $it" },
            save = { step("save") },
        )
    }

    private fun refused(work: () -> Unit) = assertEquals("PUSH_UNAVAILABLE", assertThrows(BridgeError::class.java) { work() }.code)

    @Test fun withoutAnInterruptionItIsSaved() {
        assertEquals("an endpoint for a token", subscribe(attempts.start()))
        assertEquals(listOf("token", "relay", "save"), done)
    }

    @Test fun whatIsKnownIsNotSentAgain() {
        assertEquals("the old one", subscribe(attempts.start(), known = "the old one"))
        assertEquals(listOf("token"), done)
    }

    @Test fun offDuringThePermissionQuestion() {
        val attempt = attempts.start()
        attempts.endAll {}
        refused { subscribe(attempt) }
        assertTrue("not even a token is asked for", done.isEmpty())
    }

    @Test fun offWhileGoogleAnswers() {
        refused { subscribe(attempts.start(), offDuring = "token") }
        assertEquals(listOf("token", "off"), done)
    }

    @Test fun offWhileTheRelayAnswers() {
        refused { subscribe(attempts.start(), offDuring = "relay") }
        assertEquals(listOf("token", "relay", "off"), done)
    }

    @Test fun onAgainAfterOffCounts() {
        attempts.start()
        attempts.endAll {}
        subscribe(attempts.start())
        assertEquals(listOf("token", "relay", "save"), done)
    }
}
