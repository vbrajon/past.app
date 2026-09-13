package com.vbrajon.drive

import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** DRV1 — same layout as www/drive.js. */
object DriveCrypto {
    const val CHUNK = 65536
    fun readN(input: InputStream, n: Int): ByteArray {
        val buf = ByteArray(n)
        var o = 0
        while (o < n) {
            val r = input.read(buf, o, n - o)
            if (r < 0) return buf.copyOf(o)
            o += r
        }
        return buf
    }

    fun nonce(i: Long, final: Boolean): ByteArray {
        val n = ByteArray(12)
        ByteBuffer.wrap(n).order(ByteOrder.LITTLE_ENDIAN).putLong(i)
        n[11] = if (final) 1 else 0
        return n
    }

    fun decrypt(mk: ByteArray, input: InputStream, output: OutputStream) {
        val header = readN(input, 64)
        require(header.size == 64 && String(header, 0, 4) == "DRV1") { "not a DRV1 object" }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, SecretKeySpec(mk, "AES"), GCMParameterSpec(128, header.copyOfRange(4, 16)))
        val fk = SecretKeySpec(c.doFinal(header.copyOfRange(16, 64)), "AES")
        var i = 0L
        // One byte past the chunk tells whether it is the last: a plaintext of exactly n × CHUNK ends on a full one.
        val buf = ByteArray(CHUNK + 16 + 1)
        var carry = 0
        while (true) {
            var got = carry
            while (got < buf.size) {
                val n = input.read(buf, got, buf.size - got)
                if (n < 0) break
                got += n
            }
            if (got == 0) break
            val final = got <= CHUNK + 16
            val len = if (final) got else CHUNK + 16
            val cc = Cipher.getInstance("AES/GCM/NoPadding")
            cc.init(Cipher.DECRYPT_MODE, fk, GCMParameterSpec(128, nonce(i, final)))
            output.write(cc.doFinal(buf, 0, len))
            i++
            if (final) break
            buf[0] = buf[CHUNK + 16]
            carry = 1
        }
    }

    /// Seals input → output; returns `h`, the sha-256 of the plaintext as base64url (what drive.js writes).
    fun encrypt(mk: ByteArray, input: InputStream, output: OutputStream, size: Long): String {
        val fileKey = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val wrapNonce = ByteArray(12).also { SecureRandom().nextBytes(it) }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, SecretKeySpec(mk, "AES"), GCMParameterSpec(128, wrapNonce))
        output.write("DRV1".toByteArray())
        output.write(wrapNonce)
        output.write(c.doFinal(fileKey))
        val fk = SecretKeySpec(fileKey, "AES")
        val sha = java.security.MessageDigest.getInstance("SHA-256")
        val nChunks = if (size <= 0) 1 else ((size + CHUNK - 1) / CHUNK).toInt().coerceAtLeast(1)
        var remaining = size
        val plain = ByteArray(CHUNK)
        for (i in 0 until nChunks) {
            val want = if (size <= 0) 0 else minOf(CHUNK.toLong(), remaining).toInt()
            var got = 0
            while (got < want) {
                val n = input.read(plain, got, want - got)
                if (n < 0) break
                got += n
            }
            remaining -= got
            sha.update(plain, 0, got)
            val cc = Cipher.getInstance("AES/GCM/NoPadding")
            cc.init(Cipher.ENCRYPT_MODE, fk, GCMParameterSpec(128, nonce(i.toLong(), i == nChunks - 1)))
            output.write(cc.doFinal(plain, 0, got))
        }
        return android.util.Base64.encodeToString(sha.digest(), android.util.Base64.URL_SAFE or android.util.Base64.NO_PADDING or android.util.Base64.NO_WRAP)
    }
}
