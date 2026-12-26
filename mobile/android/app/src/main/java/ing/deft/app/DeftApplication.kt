package ing.deft.app

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

class DeftApplication : Application() {
    lateinit var store: Store
        private set
    lateinit var push: Push
        private set

    /** Work on files, in order. It outlives a screen, so a file being saved is finished. */
    val fileWork: ExecutorService = Executors.newSingleThreadExecutor()

    /** The page a tapped notification asked for, until the main screen takes it. */
    var pendingPage: PendingPage? = null

    override fun onCreate() {
        super.onCreate()
        store = Store(this)
        push = Push(this, store)
        if (DeviceToken.firebaseConfigured) {
            FirebaseApp.initializeApp(
                this,
                FirebaseOptions.Builder()
                    .setApplicationId(BuildConfig.FIREBASE_APP_ID)
                    .setApiKey(BuildConfig.FIREBASE_API_KEY)
                    .setProjectId(BuildConfig.FIREBASE_PROJECT_ID)
                    .setGcmSenderId(BuildConfig.FIREBASE_SENDER_ID)
                    .build(),
            )
        }
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(Notifications.CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_HIGH),
        )
        push.checkToken()
    }
}

/** `origin` is the server the notification came from; it is opened only while that is still the saved one. */
data class PendingPage(val origin: String, val url: String?)

val Context.deft get() = applicationContext as DeftApplication
