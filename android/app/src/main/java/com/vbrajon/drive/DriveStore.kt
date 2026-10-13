package com.vbrajon.drive

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

/** The drive's store from the shell, twin of ios/Shared/DriveStore.swift: sign, put, journal and fetch with the
 *  session the page published (DiskSession). Used by the Files provider, backup, import and memories. */
object DriveStore {
    fun b64u(s: String): ByteArray {
        var b = s.replace('-', '+').replace('_', '/')
        while (b.length % 4 != 0) b += "="
        return android.util.Base64.decode(b, android.util.Base64.DEFAULT)
    }

    private fun sign(ctx: Context, ses: JSONObject, method: String, path: String): String {
        val store = ses.optJSONObject("store")
        if (store?.optString("kind") == "webdav") return store.getString("url").trimEnd('/') + path
        val origin = ses.getString("origin")
        fun ask(): HttpURLConnection {
            val conn = URL("$origin/sign?method=$method&path=${java.net.URLEncoder.encode(path, "UTF-8")}").openConnection() as HttpURLConnection
            conn.setRequestProperty("Authorization", "Bearer ${ses.getString("token")}")
            return conn
        }
        var conn = ask()
        if (conn.responseCode == 401 && refresh(ctx, ses)) conn = ask()
        val body = conn.inputStream.use { it.readBytes().toString(Charsets.UTF_8) }
        return JSONObject(body).getString("url").let { if (it.startsWith("http")) it else origin + it }
    }

    // Expired token → fresh one from the device code, like the shell keychain flow (POST /recover).
    private fun refresh(ctx: Context, ses: JSONObject): Boolean {
        val code = ses.optString("code").lowercase().filter { it in "0123456789abcdef" }
        if (code.length != 32) return false
        fun hmac(key: ByteArray, msg: ByteArray): ByteArray = javax.crypto.Mac.getInstance("HmacSHA256")
            .apply { init(javax.crypto.spec.SecretKeySpec(key, "HmacSHA256")) }.doFinal(msg)
        // proof = HKDF-SHA256(code, zero salt, "drive-recovery-proof", 32) — single expand block.
        val proof = hmac(hmac(ByteArray(32), code.toByteArray()), "drive-recovery-proof".toByteArray() + byteArrayOf(1))
        val conn = URL("${ses.getString("origin")}/recover").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        val b64 = android.util.Base64.encodeToString(proof, android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP or android.util.Base64.NO_PADDING)
        conn.outputStream.use { it.write(JSONObject().put("proof", b64).toString().toByteArray()) }
        if (conn.responseCode != 200) return false
        val token = JSONObject(conn.inputStream.use { it.readBytes().toString(Charsets.UTF_8) }).optString("token")
        if (token.isEmpty()) return false
        ses.put("token", token)
        DiskSession.save(ctx, ses)
        return true
    }

    fun putFile(ctx: Context, ses: JSONObject, path: String, f: File) = upload(sign(ctx, ses, "PUT", path), f, basic(ses))

    private fun basic(ses: JSONObject): String? {
        val store = ses.optJSONObject("store") ?: return null
        if (store.optString("kind") != "webdav") return null
        return "Basic " + android.util.Base64.encodeToString("${store.getString("user")}:${store.getString("pass")}".toByteArray(), android.util.Base64.NO_WRAP)
    }

    /** A signed `/o/` cap carries a body up to Cloudflare's 100 MB (the pump); a bigger file goes up as parts under
     *  the same cap, `?part=n&of=N&size=S&psize=P`, and reads back as one (server/authz.ts). Direct WebDAV takes it whole. */
    private const val PART = 64L * 1024 * 1024
    fun upload(url: String, f: File, auth: String?) {
        val size = f.length()
        if (size <= PART || !url.contains("m=PUT")) return send(url, auth, size) { out -> FileInputStream(f).use { it.copyTo(out) } }
        val of = ((size + PART - 1) / PART).toInt()
        java.io.RandomAccessFile(f, "r").use { raf ->
            for (n in 1..of) {
                val len = minOf(PART, size - (n - 1) * PART)
                send("$url&part=$n&of=$of&size=$size&psize=$PART", auth, len) { out ->
                    raf.seek((n - 1) * PART)
                    val buf = ByteArray(1 shl 20)
                    var left = len
                    while (left > 0) { val got = raf.read(buf, 0, minOf(buf.size.toLong(), left).toInt()); if (got < 0) break; out.write(buf, 0, got); left -= got }
                }
            }
        }
    }
    private fun send(url: String, auth: String?, len: Long, body: (java.io.OutputStream) -> Unit) {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.requestMethod = "PUT"
        conn.doOutput = true
        conn.connectTimeout = 3_600_000
        conn.readTimeout = 3_600_000
        conn.setRequestProperty("Content-Type", "application/octet-stream")
        conn.setFixedLengthStreamingMode(len)
        if (auth != null) conn.setRequestProperty("Authorization", auth)
        conn.outputStream.use(body)
        val status = conn.responseCode
        conn.disconnect()
        if (status !in 200..299) throw java.io.IOException("PUT ${URL(url).path} -> $status")
    }

    /** A put record as the page writes it; `by` = the device id the page published with the session. */
    fun putRec(ses: JSONObject, id: String, path: String, size: Long, h: String, mtime: Long): JSONObject {
        val rec = JSONObject().put("op", "put").put("id", id).put("o", id).put("path", path).put("size", size).put("h", h).put("mtime", mtime)
        ses.optString("device").takeIf { it.isNotEmpty() }?.let { rec.put("by", it) }
        return rec
    }

    fun journal(ctx: Context, ses: JSONObject, rec: JSONObject) {
        val key = "${System.currentTimeMillis()}-${UUID.randomUUID().toString().replace("-", "").take(6)}"
        val plain = rec.toString().toByteArray()
        val tmp = File.createTempFile("j", null, ctx.cacheDir)
        try {
            FileOutputStream(tmp).use { out -> DriveCrypto.encrypt(b64u(ses.getString("mk")), plain.inputStream(), out, plain.size.toLong()) }
            putFile(ctx, ses, "/j/$key", tmp)
        } finally { tmp.delete() }
    }

    // GET + decrypt into `dest`; false on 404 (a thumb not minted yet).
    fun fetch(ctx: Context, ses: JSONObject, path: String, dest: File): Boolean {
        val conn = URL(sign(ctx, ses, "GET", path)).openConnection() as HttpURLConnection
        basic(ses)?.let { conn.setRequestProperty("Authorization", it) }
        if (conn.responseCode == 404) { conn.disconnect(); return false }
        conn.inputStream.use { inn -> FileOutputStream(dest).use { out -> DriveCrypto.decrypt(b64u(ses.getString("mk")), inn, out) } }
        return true
    }
}
