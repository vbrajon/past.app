package com.vbrajon.drive

import android.content.Context
import android.content.res.AssetFileDescriptor
import android.database.Cursor
import android.database.MatrixCursor
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.graphics.Point
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsProvider
import android.webkit.MimeTypeMap
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

class DriveDocumentsProvider : DocumentsProvider() {
    companion object {
        const val AUTHORITY = "com.vbrajon.drive.documents"
        val ROOT_URI: Uri = DocumentsContract.buildRootsUri(AUTHORITY)
        private val ROOT = arrayOf(
            DocumentsContract.Root.COLUMN_ROOT_ID, DocumentsContract.Root.COLUMN_DOCUMENT_ID,
            DocumentsContract.Root.COLUMN_TITLE, DocumentsContract.Root.COLUMN_FLAGS,
            DocumentsContract.Root.COLUMN_MIME_TYPES, DocumentsContract.Root.COLUMN_ICON,
        )
        private val DOC = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_FLAGS,
            DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        )

        fun b64u(s: String): ByteArray {
            var b = s.replace('-', '+').replace('_', '/')
            while (b.length % 4 != 0) b += "="
            return android.util.Base64.decode(b, android.util.Base64.DEFAULT)
        }

        fun auth(ses: JSONObject, conn: HttpURLConnection) {
            val store = ses.optJSONObject("store") ?: return
            if (store.optString("kind") == "webdav") {
                val tok = android.util.Base64.encodeToString("${store.getString("user")}:${store.getString("pass")}".toByteArray(), android.util.Base64.NO_WRAP)
                conn.setRequestProperty("Authorization", "Basic $tok")
            }
        }

        fun sign(ctx: Context, ses: JSONObject, method: String, path: String): String {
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

        fun basic(ses: JSONObject): String? {
            val store = ses.optJSONObject("store") ?: return null
            if (store.optString("kind") != "webdav") return null
            return "Basic " + android.util.Base64.encodeToString("${store.getString("user")}:${store.getString("pass")}".toByteArray(), android.util.Base64.NO_WRAP)
        }

        /** A signed `/o/` cap carries a body up to Cloudflare's 100 MB (the pump); a bigger file goes up as parts under
         *  the same cap, `?part=n&of=N&size=S&psize=P`, and reads back as one (server/authz.ts). Direct WebDAV takes it whole. */
        const val PART = 64L * 1024 * 1024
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
            auth(ses, conn)
            if (conn.responseCode == 404) { conn.disconnect(); return false }
            conn.inputStream.use { inn -> FileOutputStream(dest).use { out -> DriveCrypto.decrypt(b64u(ses.getString("mk")), inn, out) } }
            return true
        }

        // A bitmap of about `px` on its long side: a video's frame, or the image sampled down and turned as its EXIF says.
        fun frame(f: File, mime: String, px: Int): Bitmap? {
            if (mime.startsWith("video/")) { val r = MediaMetadataRetriever(); try { r.setDataSource(f.path); return r.getFrameAtTime(-1) } finally { r.release() } }
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(f.path, bounds)
            val sample = BitmapFactory.Options().apply { inSampleSize = maxOf(1, maxOf(bounds.outWidth, bounds.outHeight) / px) }
            val bmp = BitmapFactory.decodeFile(f.path, sample) ?: return null
            val turn = when (ExifInterface(f.path).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
                ExifInterface.ORIENTATION_ROTATE_90 -> 90f
                ExifInterface.ORIENTATION_ROTATE_180 -> 180f
                ExifInterface.ORIENTATION_ROTATE_270 -> 270f
                else -> return bmp
            }
            return Bitmap.createBitmap(bmp, 0, 0, bmp.width, bmp.height, Matrix().apply { postRotate(turn) }, true)
        }
    }

    override fun onCreate(): Boolean = true

    private fun session(): JSONObject? = context?.let { DiskSession.load(it) }

    override fun queryRoots(projection: Array<out String>?): Cursor {
        val c = MatrixCursor(projection ?: ROOT)
        val row = c.newRow()
        row.add(DocumentsContract.Root.COLUMN_ROOT_ID, "drive")
        row.add(DocumentsContract.Root.COLUMN_DOCUMENT_ID, "/")
        row.add(DocumentsContract.Root.COLUMN_TITLE, "Past")
        row.add(DocumentsContract.Root.COLUMN_FLAGS, DocumentsContract.Root.FLAG_SUPPORTS_CREATE)
        row.add(DocumentsContract.Root.COLUMN_MIME_TYPES, "*/*")
        row.add(DocumentsContract.Root.COLUMN_ICON, R.drawable.ic_past)
        return c
    }

    override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor {
        val c = MatrixCursor(projection ?: DOC)
        addDoc(c, documentId)
        return c
    }

    override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor {
        val c = MatrixCursor(projection ?: DOC)
        val parent = if (parentDocumentId == "/") "/" else parentDocumentId.replace(Regex("/+$"), "")
        val prefix = if (parent == "/") "/" else "$parent/"
        val dirs = linkedSetOf<String>()
        val files = mutableListOf<JSONObject>()
        val entries = session()?.optJSONObject("entries") ?: return c
        val keys = entries.keys()
        while (keys.hasNext()) {
            val id = keys.next()
            val e = entries.getJSONObject(id)
            val path = e.optString("path")
            if (parent == "/") {
                val rest = path.trimStart('/')
                if (rest.isEmpty()) continue
                val i = rest.indexOf('/')
                if (i < 0) files.add(e.put("_id", id).put("_name", rest).put("_path", path))
                else dirs.add(rest.substring(0, i))
            } else {
                if (path == parent || !path.startsWith(prefix)) continue
                val rest = path.substring(prefix.length)
                val i = rest.indexOf('/')
                if (i < 0) files.add(e.put("_id", id).put("_name", rest).put("_path", path))
                else dirs.add(rest.substring(0, i))
            }
        }
        for (d in dirs.sorted()) addDir(c, if (parent == "/") "/$d" else "$parent/$d", d)
        for (e in files.sortedBy { it.getString("_name") }) addFile(c, e)
        return c
    }

    // The picker's grid: the drive's own thumb (t/<o>, minted by the page) when there is one, else a frame decoded from
    // the original — one whole download, then a JPEG kept in the cache dir under the object name.
    override fun openDocumentThumbnail(documentId: String, sizeHint: Point, signal: CancellationSignal?): AssetFileDescriptor {
        val ses = session() ?: throw FileNotFoundException(documentId)
        val e = find(ses, documentId) ?: throw FileNotFoundException(documentId)
        val o = e.getString("o")
        val dir = File(context!!.cacheDir, "thumbs").also { it.mkdirs() }
        val thumb = File(dir, "$o.jpg")
        if (!thumb.exists()) {
            val tmp = File(dir, "$o.tmp")
            try {
                if (fetch(context!!, ses, "/t/$o", tmp)) tmp.renameTo(thumb)
                else {
                    if (!fetch(context!!, ses, "/o/$o", tmp)) throw FileNotFoundException(documentId)
                    val bmp = frame(tmp, mimeOf(e.getString("_name")), maxOf(sizeHint.x, sizeHint.y, 256)) ?: throw FileNotFoundException(documentId)
                    FileOutputStream(thumb).use { bmp.compress(Bitmap.CompressFormat.JPEG, 80, it) }
                }
            } finally { tmp.delete() }
        }
        return AssetFileDescriptor(ParcelFileDescriptor.open(thumb, ParcelFileDescriptor.MODE_READ_ONLY), 0, AssetFileDescriptor.UNKNOWN_LENGTH)
    }

    override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
        val ses = session() ?: throw IllegalStateException("unlock Past first")
        if (!mode.contains("w")) {
            val e = find(ses, documentId) ?: throw IllegalArgumentException(documentId)
            val tmp = File.createTempFile("drv", null, context!!.cacheDir)
            if (!fetch(context!!, ses, "/o/${e.getString("o")}", tmp)) throw FileNotFoundException(documentId)
            return ParcelFileDescriptor.open(tmp, ParcelFileDescriptor.MODE_READ_ONLY)
        }
        val tmp = File.createTempFile("up", null, context!!.cacheDir)
        val raf = java.io.RandomAccessFile(tmp, "rw")
        val thread = android.os.HandlerThread("drive-fd").also { it.start() }
        val sm = context!!.getSystemService(android.os.storage.StorageManager::class.java)
        return sm.openProxyFileDescriptor(
            ParcelFileDescriptor.parseMode(mode),
            object : android.os.ProxyFileDescriptorCallback() {
                override fun onGetSize(): Long = raf.length()
                override fun onRead(offset: Long, size: Int, data: ByteArray): Int {
                    raf.seek(offset); return raf.read(data, 0, size).coerceAtLeast(0)
                }
                override fun onWrite(offset: Long, size: Int, data: ByteArray): Int {
                    raf.seek(offset); raf.write(data, 0, size); return size
                }
                override fun onFsync() { raf.fd.sync() }
                override fun onRelease() {
                    try {
                        raf.close()
                        val size = tmp.length()
                        val oid = java.util.UUID.randomUUID().toString().replace("-", "")
                        val sealed = File.createTempFile("seal", null, context!!.cacheDir)
                        val h = FileInputStream(tmp).use { inn -> FileOutputStream(sealed).use { out -> DriveCrypto.encrypt(b64u(ses.getString("mk")), inn, out, size) } }
                        putFile(context!!, ses, "/o/$oid", sealed)
                        val mtime = System.currentTimeMillis()
                        journal(context!!, ses, putRec(ses, oid, documentId, size, h, mtime))
                        ses.getJSONObject("entries").put(oid, JSONObject().put("o", oid).put("path", documentId).put("size", size).put("h", h).put("mtime", mtime))
                        DiskSession.save(context!!, ses)
                        sealed.delete()
                    } finally { tmp.delete(); thread.quitSafely() }
                }
            },
            android.os.Handler(thread.looper),
        )
    }

    override fun createDocument(parentDocumentId: String, mimeType: String, displayName: String): String {
        session() ?: throw IllegalStateException("unlock Past first")
        val parent = if (parentDocumentId == "/") "" else parentDocumentId.replace(Regex("/+$"), "")
        return "$parent/$displayName"
    }

    override fun deleteDocument(documentId: String) {
        val ses = session() ?: return
        val e = find(ses, documentId) ?: return
        // The bytes stay: the entry waits in Trash and other entries may name the object (album links, copies).
        val oid = e.getString("_oid")
        journal(context!!, ses, JSONObject().put("op", "rm").put("id", oid))
        ses.getJSONObject("entries").remove(oid)
        DiskSession.save(context!!, ses)
    }

    private fun addDoc(c: MatrixCursor, documentId: String) {
        if (documentId == "/") { addDir(c, "/", "Past"); return }
        val ses = session() ?: return
        find(ses, documentId)?.let { addFile(c, it) } ?: addDir(c, documentId, documentId.substringAfterLast('/'))
    }

    private fun addDir(c: MatrixCursor, id: String, name: String) {
        val row = c.newRow()
        row.add(DocumentsContract.Document.COLUMN_DOCUMENT_ID, id)
        row.add(DocumentsContract.Document.COLUMN_DISPLAY_NAME, name)
        row.add(DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.MIME_TYPE_DIR)
        row.add(DocumentsContract.Document.COLUMN_FLAGS, DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE)
        row.add(DocumentsContract.Document.COLUMN_SIZE, 0)
        row.add(DocumentsContract.Document.COLUMN_LAST_MODIFIED, 0)
    }

    // The picker filters on the MIME type: an <input type="file" accept="image/*"> shows an empty folder when every file
    // says octet-stream. The extension names the type, as the CLI's WebDAV does.
    private fun mimeOf(name: String) = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"

    private fun addFile(c: MatrixCursor, e: JSONObject) {
        val name = e.getString("_name")
        val mime = mimeOf(name)
        val media = mime.startsWith("image/") || mime.startsWith("video/")
        val row = c.newRow()
        row.add(DocumentsContract.Document.COLUMN_DOCUMENT_ID, e.getString("_path"))
        row.add(DocumentsContract.Document.COLUMN_DISPLAY_NAME, name)
        row.add(DocumentsContract.Document.COLUMN_MIME_TYPE, mime)
        row.add(DocumentsContract.Document.COLUMN_FLAGS, DocumentsContract.Document.FLAG_SUPPORTS_DELETE or (if (media) DocumentsContract.Document.FLAG_SUPPORTS_THUMBNAIL else 0))
        row.add(DocumentsContract.Document.COLUMN_SIZE, e.optLong("size"))
        row.add(DocumentsContract.Document.COLUMN_LAST_MODIFIED, e.optLong("mtime"))
    }

    private fun find(ses: JSONObject, path: String): JSONObject? {
        val entries = ses.optJSONObject("entries") ?: return null
        val keys = entries.keys()
        while (keys.hasNext()) {
            val id = keys.next()
            val e = entries.getJSONObject(id)
            if (e.optString("path") == path) {
                val name = path.substringAfterLast('/')
                return JSONObject(e.toString()).put("_oid", id).put("_name", name).put("_path", path)
            }
        }
        return null
    }

    private fun http(ses: JSONObject, method: String, path: String) {
        val conn = URL(sign(context!!, ses, method, path)).openConnection() as HttpURLConnection
        conn.requestMethod = method
        auth(ses, conn)
        conn.inputStream?.close()
        conn.disconnect()
    }
}
