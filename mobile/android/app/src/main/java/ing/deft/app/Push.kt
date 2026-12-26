package ing.deft.app

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.google.android.gms.tasks.Tasks
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** A refusal the page is told about, with a code from mobile/CONTRACT.md. */
class BridgeError(val code: String, message: String) : Exception(message)

/** Google's token for this installation. Without Firebase values in the build there is none. */
object DeviceToken {
    val firebaseConfigured = listOf(
        BuildConfig.FIREBASE_APP_ID, BuildConfig.FIREBASE_API_KEY, BuildConfig.FIREBASE_PROJECT_ID, BuildConfig.FIREBASE_SENDER_ID,
    ).all { it.isNotEmpty() }

    /** Set only by the tests' debug build; the build file leaves it empty in a release. */
    private val testToken = if (BuildConfig.DEBUG) BuildConfig.TEST_DEVICE_TOKEN else ""

    val available = firebaseConfigured || testToken.isNotEmpty()

    /** Both wait on the network: never on the main thread. */
    fun get(): String = testToken.ifEmpty { Tasks.await(FirebaseMessaging.getInstance().token, 20, TimeUnit.SECONDS) }

    fun forget() {
        if (firebaseConfigured) Tasks.await(FirebaseMessaging.getInstance().deleteToken(), 20, TimeUnit.SECONDS)
    }
}

/** This phone's push subscription: made, kept, replaced and forgotten here. One thing at a time, in order. */
class Push(private val context: Context, private val store: Store) {
    private val work = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val attempts = Attempts()

    /** Called on the main thread when the page has to subscribe again. */
    var onChanged: (() -> Unit)? = null

    private val relay: Origin? = Origin.of(BuildConfig.PUSH_RELAY)
        ?.takeIf { it.scheme == "https" || (BuildConfig.DEBUG && it.host in setOf("localhost", "10.0.2.2")) }

    val available get() = relay != null && DeviceToken.available

    fun subscription(): JSONObject? = store.record()?.subscription()

    /** To be called before the permission question; [enable] then knows whether [disable] came in between. */
    fun startEnabling() = attempts.start()

    /** The caller has asked for permission already. Answers on the main thread. */
    fun enable(attempt: Int, origin: Origin, applicationServerKey: String, done: (JSONObject?, BridgeError?) -> Unit) {
        work.execute {
            val answer = try {
                Result.success(subscribe(attempt, origin, applicationServerKey))
            } catch (error: BridgeError) {
                Result.failure(error)
            } catch (error: Exception) {
                Log.w("Deft", "Notifications could not be turned on: ${error.javaClass.simpleName}")
                Result.failure(BridgeError("PUSH_UNAVAILABLE", "This phone could not be registered for notifications."))
            }
            main.post { done(answer.getOrNull(), answer.exceptionOrNull() as BridgeError?) }
        }
    }

    private fun subscribe(attempt: Int, origin: Origin, applicationServerKey: String): JSONObject {
        val relay = relay
        if (relay == null || !DeviceToken.available) throw unavailable()
        return attempts.subscribe(
            attempt,
            token = DeviceToken::get,
            known = { token -> store.record()?.takeIf { it.token == token && it.applicationServerKey == applicationServerKey } },
            register = { token ->
                val endpoint = register(relay, token, applicationServerKey)
                PushRecord(origin.toString(), endpoint, token, applicationServerKey, WebPush.newKeys())
            },
            save = { record ->
                // The person may have chosen another server while the relay answered.
                if (store.origin != origin) throw unavailable()
                store.saveRecord(record)
                store.pushChanged = false
            },
        ).subscription()
    }

    private fun register(relay: Origin, token: String, applicationServerKey: String): String {
        val failed = BridgeError("RELAY_FAILED", "The notification service did not answer as expected. Try again later.")
        val endpoint = try {
            val connection = URL("$relay/v1/devices").openConnection() as HttpURLConnection
            try {
                connection.requestMethod = "POST"
                connection.connectTimeout = 15_000
                connection.readTimeout = 15_000
                connection.instanceFollowRedirects = false
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                val body = JSONObject().put("platform", "fcm").put("token", token).put("application_server_key", applicationServerKey)
                connection.outputStream.use { it.write(body.toString().toByteArray()) }
                if (connection.responseCode != 201) throw failed
                JSONObject(connection.inputStream.use { String(it.readBytes()) }).optString("endpoint")
            } finally {
                connection.disconnect()
            }
        } catch (_: java.io.IOException) {
            throw failed
        } catch (_: org.json.JSONException) {
            throw failed
        }
        if (Origin.of(endpoint) != relay || !endpoint.startsWith("$relay/v1/push/")) throw failed
        return endpoint
    }

    /** Forgets everything on this phone at once; Google is told in the background. */
    fun disable() {
        attempts.endAll {
            store.clearRecord()
            store.pushChanged = false
            Notifications.removeAll(context)
        }
        work.execute {
            try { DeviceToken.forget() } catch (error: Exception) { Log.w("Deft", "The device token stays: ${error.javaClass.simpleName}") }
        }
    }

    /** At each start: Google may have changed the token while the app was away. */
    fun checkToken() {
        if (!available) return
        work.execute {
            if (store.record() == null) return@execute
            try { compareToken(DeviceToken.get()) } catch (_: Exception) { /* offline: asked again at the next start */ }
        }
    }

    fun tokenChanged(token: String) = work.execute { compareToken(token) }

    private fun compareToken(token: String) {
        val changed = attempts.alone {
            val record = store.record()
            (record != null && record.token != token).also {
                if (!it) return@also
                store.clearRecord()
                store.pushChanged = true
            }
        }
        if (changed) main.post { onChanged?.invoke() }
    }

    /** The app's one way in for a message, however it arrived. [disable] waits for it, so nothing is shown after that. */
    fun receive(d: String?): Unit = attempts.alone {
        val record = store.record() ?: return@alone
        val message = PushMessage.read(d, record.keys) ?: return@alone
        Notifications.show(context, message, record.origin)
    }

    fun unavailable() = BridgeError("PUSH_UNAVAILABLE", "This app was built without notifications.")
}
