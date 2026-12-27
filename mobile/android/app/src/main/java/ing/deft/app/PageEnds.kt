package ing.deft.app

/** When the web view's own process ended, lately. A page that ends it again and again is not loaded again by itself. */
class PageEnds {
    private var ends = emptyList<Long>()

    /** Whether the end at [now] is one too many: more than two within ten seconds. Then the count starts again. */
    fun tooMany(now: Long): Boolean {
        ends = ends.filter { now - it < 10_000 } + now
        return (ends.size > 2).also { if (it) ends = emptyList() }
    }
}
