package com.vbrajon.drive

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Unlocked listing + MK for the DocumentsProvider, backup and import — they run unattended, so the key
 * must be at hand without the page. Two files: `session.secrets` (mk, token, code, store credentials)
 * sealed under an AndroidKeyStore AES key — hardware-bound, never leaves the device; `disk-session.json`
 * (listing, origin, flags) as a DRV1 object under the MK, so nothing about the drive is readable without
 * the keystore. Background off → no secrets file, and the unattended readers see no session.
 */
object DiskSession {
    private const val ALIAS = "drive-session"
    private val SECRETS = listOf("mk", "token", "code")
    private val CREDS = listOf("user", "pass")

    private fun index(ctx: Context) = File(ctx.filesDir, "disk-session.json")
    private fun secrets(ctx: Context) = File(ctx.filesDir, "session.secrets")
    private fun prefs(ctx: Context) = ctx.getSharedPreferences("drive", Context.MODE_PRIVATE)
    private fun keystore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun key(): SecretKey = keystore().getKey(ALIAS, null) as? SecretKey
        ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setUserAuthenticationRequired(false)
                .build())
        }.generateKey()

    /** iv(12) ‖ gcm(plain); the keystore draws the iv. */
    private fun seal(plain: ByteArray): ByteArray {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        return c.iv + c.doFinal(plain)
    }

    private fun open(blob: ByteArray): ByteArray {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, blob, 0, 12))
        return c.doFinal(blob, 12, blob.size - 12)
    }

    private fun split(src: JSONObject, secret: List<String>): Pair<JSONObject, JSONObject> {
        val pub = JSONObject()
        val sec = JSONObject()
        for (k in src.keys()) (if (k in secret) sec else pub).put(k, src.get(k))
        return pub to sec
    }

    private fun merge(into: JSONObject, from: JSONObject) { for (k in from.keys()) into.put(k, from.get(k)) }

    fun save(ctx: Context, json: JSONObject) {
        val (pub, sec) = split(json, SECRETS)
        json.optJSONObject("store")?.let { val (p, s) = split(it, CREDS); pub.put("store", p); sec.put("store", s) }
        if (background(ctx)) secrets(ctx).writeBytes(seal(sec.toString().toByteArray())) else secrets(ctx).delete()
        val mk = DriveDocumentsProvider.b64u(json.getString("mk"))
        val plain = pub.toString().toByteArray()
        index(ctx).outputStream().use { DriveCrypto.encrypt(mk, plain.inputStream(), it, plain.size.toLong()) }
        ctx.contentResolver.notifyChange(DriveDocumentsProvider.ROOT_URI, null)
    }

    fun load(ctx: Context): JSONObject? {
        val idx = index(ctx)
        if (!idx.exists()) return null
        return try {
            if (String(idx.inputStream().use { DriveCrypto.readN(it, 4) }) != "DRV1") { // clear file from before the keystore: split it once
                val clear = JSONObject(idx.readText())
                if (!clear.has("mk")) return null
                save(ctx, clear)
            }
            val sf = secrets(ctx)
            if (!sf.exists()) return null
            val sec = JSONObject(String(open(sf.readBytes())))
            val mk = DriveDocumentsProvider.b64u(sec.getString("mk"))
            val out = ByteArrayOutputStream()
            idx.inputStream().use { DriveCrypto.decrypt(mk, it, out) }
            val ses = JSONObject(out.toString())
            val creds = sec.remove("store") as? JSONObject
            merge(ses, sec)
            if (creds != null) ses.optJSONObject("store")?.let { merge(it, creds) }
            ses
        } catch (_: Exception) { null }
    }

    fun forget(ctx: Context) {
        index(ctx).delete()
        secrets(ctx).delete()
        keystore().apply { if (containsAlias(ALIAS)) deleteEntry(ALIAS) }
        ctx.contentResolver.notifyChange(DriveDocumentsProvider.ROOT_URI, null)
    }

    fun background(ctx: Context) = prefs(ctx).getBoolean("background", true)

    fun setBackground(ctx: Context, on: Boolean) {
        prefs(ctx).edit().putBoolean("background", on).apply()
        if (!on) secrets(ctx).delete()
    }
}
