package ing.deft.app

import org.junit.Assert.assertEquals
import org.junit.Test

class PageEndsTest {
    private fun of(vararg times: Long) = PageEnds().run { times.map { tooMany(it) } }

    @Test fun theThirdWithinTenSecondsIsTooMany() = assertEquals(listOf(false, false, true), of(0, 4_000, 9_999))

    @Test fun endsFarApartNeverAre() = assertEquals(listOf(false, false, false, false), of(0, 6_000, 12_000, 18_000))

    @Test fun afterThatItCountsAnew() = assertEquals(listOf(false, false, true, false, false, true), of(0, 1, 2, 3, 4, 5))
}
