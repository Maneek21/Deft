package ing.deft.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PrintPanelTest {
    private val heard = mutableListOf<String>()
    private fun open(panel: (closed: () -> Unit) -> String?) = openPanel({ heard += "closed" }, { heard += "failed" }, panel)

    @Test fun thePageHearsWhenThePanelIsClosed() {
        lateinit var close: () -> Unit
        assertEquals("a job", open { close = it; "a job" })
        assertEquals(emptyList<String>(), heard)
        close()
        close()
        assertEquals(listOf("closed"), heard)
    }

    @Test fun noPanelIsSaidAndThePageGoesOn() {
        assertNull(open { null })
        assertEquals(listOf("failed", "closed"), heard)
    }

    @Test fun aRefusalIsSaidAndThePageGoesOn() {
        assertNull(open { throw IllegalStateException() })
        assertEquals(listOf("failed", "closed"), heard)
    }

    @Test fun thePageIsAnsweredOnceWhenAndroidIsDoneAsWell() {
        lateinit var close: () -> Unit
        open { close = it; it(); null }
        close()
        assertEquals(listOf("closed", "failed"), heard)
    }
}
