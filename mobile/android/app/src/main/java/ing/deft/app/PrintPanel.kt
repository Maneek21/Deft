package ing.deft.app

/**
 * Opens the print panel and gives the job, or null when there is none: then [failed] tells the person. The page hears
 * [closed] once, whichever way it ends; Android may say that it is done and still open nothing.
 */
fun <Job : Any> openPanel(closed: () -> Unit, failed: () -> Unit, open: (closed: () -> Unit) -> Job?): Job? {
    var answered = false
    val answer = {
        if (!answered) {
            answered = true
            closed()
        }
    }
    val job = try { open(answer) } catch (_: RuntimeException) { null }
    if (job == null) {
        failed()
        answer()
    }
    return job
}
