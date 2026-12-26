package ing.deft.app

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECFieldFp
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

fun ByteArray.base64Url(): String = Base64.getUrlEncoder().withoutPadding().encodeToString(this)

fun fromBase64Url(text: String): ByteArray? =
    try { Base64.getUrlDecoder().decode(text.trimEnd('=')) } catch (_: IllegalArgumentException) { null }

/** The phone's half of a push subscription. */
class PushKeys(val privateKey: ByteArray, val publicKey: ByteArray, val auth: ByteArray)

/** Web Push message encryption (RFC 8291 over RFC 8188), the receiving side. */
object WebPush {
    private const val POINT = 65
    private const val HEADER = 16 + 4 + 1 + POINT
    private const val TAG = 16

    private val curve: ECParameterSpec = AlgorithmParameters.getInstance("EC")
        .apply { init(ECGenParameterSpec("secp256r1")) }
        .getParameterSpec(ECParameterSpec::class.java)

    fun newKeys(): PushKeys {
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val point = (pair.public as ECPublicKey).w
        return PushKeys(
            privateKey = (pair.private as ECPrivateKey).s.fixed(),
            publicKey = byteArrayOf(4) + point.affineX.fixed() + point.affineY.fixed(),
            auth = ByteArray(16).also { SecureRandom().nextBytes(it) },
        )
    }

    /** True for an uncompressed point that lies on P-256. */
    fun isPublicKey(bytes: ByteArray?): Boolean = bytes != null && pointOf(bytes) != null

    /** The plain text, or null for anything that was not encrypted, whole and unchanged, for these keys. */
    fun decrypt(body: ByteArray, keys: PushKeys): ByteArray? {
        if (body.size < HEADER + TAG + 1) return null
        val salt = body.copyOfRange(0, 16)
        val recordSize = body.copyOfRange(16, 20).fold(0L) { size, byte -> (size shl 8) or (byte.toLong() and 0xff) }
        if (body[20].toInt() != POINT) return null
        val sender = body.copyOfRange(21, HEADER)
        val sealed = body.copyOfRange(HEADER, body.size)
        // RFC 8291, section 4: one record only.
        if (recordSize < 18 || sealed.size > recordSize) return null
        val point = pointOf(sender) ?: return null
        return try {
            val factory = KeyFactory.getInstance("EC")
            val secret = KeyAgreement.getInstance("ECDH").run {
                init(factory.generatePrivate(ECPrivateKeySpec(BigInteger(1, keys.privateKey), curve)))
                doPhase(factory.generatePublic(ECPublicKeySpec(point, curve)), true)
                generateSecret()
            }
            val input = expand(hmac(keys.auth, secret), "WebPush: info\u0000".toByteArray() + keys.publicKey + sender, 32)
            val base = hmac(salt, input)
            val key = expand(base, "Content-Encoding: aes128gcm\u0000".toByteArray(), 16)
            val nonce = expand(base, "Content-Encoding: nonce\u0000".toByteArray(), 12)
            val padded = Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG * 8, nonce))
                doFinal(sealed)
            }
            // The last record ends in 2 and then any number of zeros.
            val end = padded.indexOfLast { it.toInt() != 0 }
            if (end < 0 || padded[end].toInt() != 2) null else padded.copyOf(end)
        } catch (_: java.security.GeneralSecurityException) {
            null
        }
    }

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }.doFinal(data)

    /** HKDF-Expand for at most one block, all this format needs. */
    private fun expand(key: ByteArray, info: ByteArray, length: Int) = hmac(key, info + 1).copyOf(length)

    private fun pointOf(bytes: ByteArray): ECPoint? {
        if (bytes.size != POINT || bytes[0].toInt() != 4) return null
        val x = BigInteger(1, bytes.copyOfRange(1, 33))
        val y = BigInteger(1, bytes.copyOfRange(33, POINT))
        val p = (curve.curve.field as ECFieldFp).p
        if (x >= p || y >= p) return null
        // Checked here, not left to the provider: a point off the curve could give the private key away.
        val right = x.pow(3).add(curve.curve.a.multiply(x)).add(curve.curve.b).mod(p)
        return if (y.multiply(y).mod(p) == right) ECPoint(x, y) else null
    }

    private fun BigInteger.fixed(): ByteArray {
        val bytes = toByteArray()
        return if (bytes.size >= 32) bytes.copyOfRange(bytes.size - 32, bytes.size) else ByteArray(32 - bytes.size) + bytes
    }
}
