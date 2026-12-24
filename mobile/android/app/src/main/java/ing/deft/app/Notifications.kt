package ing.deft.app

import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

object Notifications {
    const val CHANNEL = "messages"

    fun show(context: Context, message: PushMessage, origin: String) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled()) return
        val open = Intent(context, OpenNotificationActivity::class.java)
            .setAction("open:${message.tag}") // One pending intent for each tag, not one shared by all.
            .putExtra("origin", origin)
            .putExtra("url", message.url)
        val tap = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification = Notification.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(context.getColor(R.color.accent))
            .setContentTitle(message.title)
            .setContentText(message.body)
            .setStyle(Notification.BigTextStyle().bigText(message.body))
            .setContentIntent(tap)
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .build()
        manager.notify(message.tag, 1, notification)
    }

    fun removeAll(context: Context) = context.getSystemService(NotificationManager::class.java).cancelAll()
}

/** Not exported, so no other app can ask for a page: only a notification of ours leads here. */
class OpenNotificationActivity : Activity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        intent.getStringExtra("origin")?.let { deft.pendingPage = PendingPage(it, intent.getStringExtra("url")) }
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        finish()
    }
}

class DeftMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) = deft.push.receive(message.data["d"])
    override fun onNewToken(token: String) = deft.push.tokenChanged(token)
}
