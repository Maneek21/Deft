package ing.deft.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Everything about this phone's one push subscription. */
class PushRecord(
    val origin: String,
    val endpoint: String,
    val token: String,
    val applicationServerKey: String,
    val keys: PushKeys,
) {
    /** What the page gets, the same as a browser's `PushSubscription.toJSON()`. No private key in it. */
    fun subscription(): JSONObject = JSONObject()
        .put("endpoint", endpoint)
        .put("keys", JSONObject().put("p256dh", keys.publicKey.base64Url()).put("auth", keys.auth.base64Url()))
}

/**
 * The saved server, and the push keys. The keys are encrypted with a key that never leaves the Android Keystore; the
 * Keystore itself can do the key agreement only from Android 12, and the app runs from Android 8.
 */
class Store(context: Context) {
    private val settings = context.getSharedPreferences("server", Context.MODE_PRIVATE)
    private val secrets = context.getSharedPreferences("push", Context.MODE_PRIVATE)

    var origin: Origin?
        get() = Origin.of(settings.getString("origin", null))
        set(value) = settings.edit().putString("origin", value?.toString()).apply()

    /** The last server's data is still being removed. If the app ended in the middle, it goes on at the next start. */
    var clearing: Boolean
        get() = settings.getBoolean("clearing", false)
        set(value) = settings.edit().putBoolean("clearing", value).apply()

    var askedForNotifications: Boolean
        get() = settings.getBoolean("asked", false)
        set(value) = settings.edit().putBoolean("asked", value).apply()

    /** The device token changed and the page has not subscribed again yet. */
    var pushChanged: Boolean
        get() = settings.getBoolean("push_changed", false)
        set(value) = settings.edit().putBoolean("push_changed", value).apply()

    @Synchronized
    fun saveRecord(record: PushRecord) {
        val plain = JSONObject()
            .put("origin", record.origin)
            .put("endpoint", record.endpoint)
            .put("token", record.token)
            .put("application_server_key", record.applicationServerKey)
            .put("private_key", record.keys.privateKey.base64Url())
            .put("public_key", record.keys.publicKey.base64Url())
            .put("auth", record.keys.auth.base64Url())
            .toString().toByteArray()
        val cipher = Cipher.getInstance(CIPHER).apply { init(Cipher.ENCRYPT_MODE, wrappingKey()) }
        val sealed = cipher.iv + cipher.doFinal(plain)
        secrets.edit().putString("record", Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()
    }

    /** The subscription, only if it belongs to the server that is saved now. */
    @Synchronized
    fun record(): PushRecord? {
        val sealed = secrets.getString("record", null) ?: return null
        return try {
            val bytes = Base64.decode(sealed, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(CIPHER)
            cipher.init(Cipher.DECRYPT_MODE, wrappingKey(), GCMParameterSpec(128, bytes, 0, IV))
            val json = JSONObject(String(cipher.doFinal(bytes, IV, bytes.size - IV)))
            fun bytes(name: String) = fromBase64Url(json.getString(name))!!
            PushRecord(
                json.getString("origin"),
                json.getString("endpoint"),
                json.getString("token"),
                json.getString("application_server_key"),
                PushKeys(bytes("private_key"), bytes("public_key"), bytes("auth")),
            ).takeIf { it.origin == origin?.toString() }
        } catch (error: Exception) {
            // The Keystore key is gone (a restored phone, a reset lock): the record can never be read again.
            Log.w("Deft", "The push keys could not be read: ${error.javaClass.simpleName}")
            clearRecord()
            pushChanged = true
            null
        }
    }

    @Synchronized
    fun clearRecord() {
        secrets.edit().clear().commit()
    }

    private fun wrappingKey(): SecretKey {
        val keystore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (keystore.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build(),
            )
            generateKey()
        }
    }

    private companion object {
        const val ALIAS = "deft-push"
        const val CIPHER = "AES/GCM/NoPadding"
        const val IV = 12
    }
}
