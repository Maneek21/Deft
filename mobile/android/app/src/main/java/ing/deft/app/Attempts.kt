package ing.deft.app

/** Turning notifications off always wins over a turning-on that still waits for a person, for Google or for the relay. */
class Attempts {
    private var round = 0

    /** Taken at the very start, before the first wait. */
    @Synchronized fun start() = round

    /** Ends everything that began before. Nothing can be saved while [work] runs. */
    @Synchronized fun endAll(work: () -> Unit) {
        round++
        work()
    }

    @Synchronized fun <T> alone(work: () -> T): T = work()

    /** Does [work] only while the attempt still counts. */
    @Synchronized fun <T> during(attempt: Int, work: () -> T): T {
        if (attempt != round) throw BridgeError("PUSH_UNAVAILABLE", "Notifications were turned off in the meantime.")
        return work()
    }

    /** The steps of turning on. Before each one that leaves the phone, and before saving, it is asked again. */
    fun <T : Any> subscribe(attempt: Int, token: () -> String, known: (String) -> T?, register: (String) -> T, save: (T) -> Unit): T {
        during(attempt) {}
        val device = token()
        during(attempt) { known(device) }?.let { return it }
        val made = register(device)
        during(attempt) { save(made) }
        return made
    }
}
