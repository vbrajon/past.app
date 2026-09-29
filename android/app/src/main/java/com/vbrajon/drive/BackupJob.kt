package com.vbrajon.drive

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.SecureRandom
import java.util.Calendar

/** Periodic camera-roll backup: each new photo/video → DRV1 object + journal record.
 *  Same /photos/<year>/<name> contract as iOS and the page; skips paths already in the session. */
class BackupJob : JobService() {
    @Volatile private var cancelled = false

    companion object {
        private const val JOB_ID = 2
        fun schedule(ctx: Context) {
            val js = ctx.getSystemService(JobScheduler::class.java)
            if (js.getPendingJob(JOB_ID) != null) return
            js.schedule(
                JobInfo.Builder(JOB_ID, ComponentName(ctx, BackupJob::class.java))
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPeriodic(6 * 3600_000L)
                    .setPersisted(true)
                    .build()
            )
        }

        /** A photo as it was shot: Android zeroes the GPS of a media file it hands over unless the app holds
         *  ACCESS_MEDIA_LOCATION and asks for the original — the backup would store the picture without where it was
         *  taken. Without the grant (asked with the photos, never required), the file as Android gives it. */
        fun original(ctx: Context, uri: Uri): Uri =
            if (Build.VERSION.SDK_INT >= 29 && ctx.checkSelfPermission(android.Manifest.permission.ACCESS_MEDIA_LOCATION) == PackageManager.PERMISSION_GRANTED) MediaStore.setRequireOriginal(uri) else uri
    }

    override fun onStartJob(params: JobParameters): Boolean {
        cancelled = false
        Thread {
            val retry = try { backup() } catch (e: Exception) { Log.w("BackupJob", "backup", e); true }
            if (!cancelled) jobFinished(params, retry)
        }.start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        cancelled = true
        return true // interrupted mid-scan: reschedule
    }

    private fun granted(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    /** Returns true when a reschedule is wanted (some item failed). */
    private fun backup(): Boolean {
        val ses = DiskSession.load(this) ?: return false
        val mk = ses.optString("mk").takeIf { it.isNotEmpty() }?.let { DriveDocumentsProvider.b64u(it) } ?: return false
        val entries = ses.optJSONObject("entries") ?: JSONObject().also { ses.put("entries", it) }
        val have = HashSet<String>()
        for (k in entries.keys()) have.add(entries.getJSONObject(k).optString("path"))
        val legacy = Build.VERSION.SDK_INT < 33 && granted(android.Manifest.permission.READ_EXTERNAL_STORAGE)
        val sources = listOf(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI to (legacy || granted(android.Manifest.permission.READ_MEDIA_IMAGES)),
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI to (legacy || granted(android.Manifest.permission.READ_MEDIA_VIDEO)),
        ).filter { it.second }.map { it.first }
        if (sources.isEmpty()) return false
        val proj = arrayOf(MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.DATE_TAKEN, MediaStore.MediaColumns.DATE_MODIFIED)
        var failed = false
        for (collection in sources) {
            contentResolver.query(collection, proj, null, null, null)?.use { c ->
                while (c.moveToNext()) {
                    if (cancelled) return true
                    val name = c.getString(1) ?: continue
                    val taken = c.getLong(2)
                    val mtime = if (taken > 0) taken else c.getLong(3) * 1000
                    val year = Calendar.getInstance().apply { timeInMillis = mtime }.get(Calendar.YEAR)
                    val path = "/photos/$year/$name"
                    if (!have.add(path)) continue
                    if (!upload(ses, mk, ContentUris.withAppendedId(collection, c.getLong(0)), path, mtime)) { have.remove(path); failed = true }
                }
            }
        }
        return failed
    }

    private fun upload(ses: JSONObject, mk: ByteArray, item: Uri, path: String, mtime: Long): Boolean {
        val tmp = File.createTempFile("bk", null, cacheDir)
        val sealed = File.createTempFile("seal", null, cacheDir)
        return try {
            contentResolver.openInputStream(original(this, item))?.use { inn -> FileOutputStream(tmp).use { inn.copyTo(it) } } ?: return false
            val size = tmp.length()
            val h = FileInputStream(tmp).use { inn -> FileOutputStream(sealed).use { out -> DriveCrypto.encrypt(mk, inn, out, size) } }
            val oid = ByteArray(16).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
            DriveDocumentsProvider.putFile(this, ses, "/o/$oid", sealed)
            val rec = DriveDocumentsProvider.putRec(ses, oid, path, size, h, mtime)
            for ((k, v) in fileMeta(path.substringAfterLast('/'), tmp)) rec.put(k, v)
            DriveDocumentsProvider.journal(this, ses, rec)
            ses.getJSONObject("entries").put(oid, JSONObject().put("o", oid).put("path", path).put("size", size).put("h", h).put("mtime", mtime))
            DiskSession.save(this, ses) // after every item: crash-resumable
            true
        } catch (e: Exception) {
            Log.w("BackupJob", "$path: $e")
            false
        } finally { tmp.delete(); sealed.delete() }
    }

    /** The page's fileMeta (www/apps/media/embed.js), as Android reads a still: a screenshot (a PNG, or named so), a
     *  camera (it wrote its make and model — the camera, the make once), else received; and where, when the file says. */
    private fun fileMeta(name: String, file: File): Map<String, Any> {
        if (!Regex("""\.(jpe?g|hei[cf]|png)$""", RegexOption.IGNORE_CASE).containsMatchIn(name)) return emptyMap()
        if (name.endsWith(".png", true) || name.startsWith("screenshot", true)) return mapOf("shot" to "screenshot")
        val x = ExifInterface(file.path)
        val make = x.getAttribute(ExifInterface.TAG_MAKE)?.trim().orEmpty()
        val model = x.getAttribute(ExifInterface.TAG_MODEL)?.trim().orEmpty()
        val cam = when {
            make.isEmpty() -> model
            model.isEmpty() -> make
            model.lowercase().startsWith(make.split(" ")[0].lowercase()) -> model
            else -> "$make $model"
        }
        val out = mutableMapOf<String, Any>("shot" to if (cam.isEmpty()) "received" else "camera")
        if (cam.isNotEmpty()) out["cam"] = cam
        val ll = FloatArray(2)
        if (x.getLatLong(ll) && (ll[0] != 0f || ll[1] != 0f)) out["ll"] = JSONArray().put(Math.round(ll[0] * 1e5) / 1e5).put(Math.round(ll[1] * 1e5) / 1e5)
        return out
    }
}
