package ing.deft.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Stands in for Google's delivery in the UI tests; from here on the message takes the app's normal way. */
class DebugPushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = context.deft.push.receive(intent.getStringExtra("d"))
}
