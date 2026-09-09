package com.vbrajon.drive

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.security.SecureRandom
import java.util.concurrent.locks.ReentrantLock
import java.util.zip.ZipFile
import kotlin.concurrent.withLock

/** Takeout import, the shell's half. The page planned (www/apps/import-zip.js, `nativePlan`) and handed flat
 *  items — zip, entry name, destination, sidecar, twin hashes, the entry a new version supersedes. This inflates,
 *  seals, PUTs and journals each one like BackupJob: in a foreground service right away (`kick`), then as a
 *  JobScheduler job whenever the process was gone, a notification at the end. plan.json is the checkpoint —
 *  one save per item, a killed run resumes at the next. Every rule stayed in the page. */
object Import {
    private const val JOB_ID = 3
    private val lock = ReentrantLock()
    @Volatile private var cancelled = false // pause: the job was stopped, the user cancelled — stop after this item
    @Volatile private var dropped = false // the user cancelled: nothing is written back

    fun dir(ctx: Context) = File(ctx.filesDir, "import").apply { mkdirs() }
    private fun planFile(ctx: Context) = File(dir(ctx), "plan.json")

    // ---- bridge (FilesBridge.kt) ----

    /** The picked zips are copied in (a content: URI may not outlive the activity); the previous batch goes. */
    fun adopt(ctx: Context, uris: List<android.net.Uri>): JSONArray {
        clear(ctx)
        val out = JSONArray()
        uris.forEachIndexed { i, uri ->
            val name = ctx.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)
                ?.use { if (it.moveToFirst()) it.getString(0) else null } ?: uri.lastPathSegment ?: "takeout.zip"
            val id = "$i-$name"
            val dst = File(dir(ctx), id)
            ctx.contentResolver.openInputStream(uri)?.use { inn -> FileOutputStream(dst).use { inn.copyTo(it) } } ?: return@forEachIndexed
            out.put(JSONObject().put("id", id).put("name", name).put("size", dst.length()))
        }
        return out
    }

    fun read(ctx: Context, id: String, offset: Long, length: Int): ByteArray =
        java.io.RandomAccessFile(File(dir(ctx), id), "r").use { raf ->
            raf.seek(offset)
            val buf = ByteArray(minOf(length.toLong(), maxOf(0L, raf.length() - offset)).toInt())
            raf.readFully(buf)
            buf
        }

    fun start(ctx: Context, items: JSONArray) {
        cancelled = false
        dropped = false
        save(ctx, JSONObject().put("items", items))
        kick(ctx)
    }

    /** { total, done, failed, finished, errors } while a plan exists. */
    fun state(ctx: Context): JSONObject? {
        val items = load(ctx)?.optJSONArray("items") ?: return null
        var done = 0
        val errors = JSONArray()
        for (i in 0 until items.length()) {
            val it = items.getJSONObject(i)
            if (!it.optBoolean("done")) continue
            done++
            if (it.has("err") && errors.length() < 5) errors.put(it.getString("err"))
        }
        var failed = 0
        for (i in 0 until items.length()) if (items.getJSONObject(i).has("err")) failed++
        return JSONObject().put("total", items.length()).put("done", done).put("failed", failed).put("finished", done == items.length()).put("errors", errors)
    }

    fun cancel(ctx: Context) {
        cancelled = true
        dropped = true
        clear(ctx)
    }
    fun stop() { cancelled = true }

    // ---- run ----

    /** Foreground run: a service with a notification keeps the process alive while the app is open or just left. */
    fun kick(ctx: Context) {
        val i = Intent(ctx, ImportService::class.java)
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
    }

    fun schedule(ctx: Context) {
        if (!planFile(ctx).exists()) return
        ctx.getSystemService(JobScheduler::class.java).schedule(
            JobInfo.Builder(JOB_ID, ComponentName(ctx, ImportJob::class.java))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPersisted(true)
                .build()
        )
    }

    /** Every item not yet done, in order. One run at a time: a second caller waits, then sees the flag.
     *  True when the plan is finished — errors included, each after three tries. */
    fun run(ctx: Context): Boolean = lock.withLock {
        val plan = load(ctx) ?: return true
        val items = plan.getJSONArray("items")
        fun left() = (0 until items.length()).any { !items.getJSONObject(it).optBoolean("done") }
        if (!left()) return true
        val ses = DiskSession.load(ctx) ?: return false
        val mk = ses.optString("mk").takeIf { it.isNotEmpty() }?.let { DriveDocumentsProvider.b64u(it) } ?: return false
        var n = 0
        for (i in 0 until items.length()) {
            if (cancelled) return false
            val it = items.getJSONObject(i)
            if (it.optBoolean("done")) continue
            try {
                upload(ctx, ses, mk, it)
                it.put("done", true)
            } catch (e: Exception) {
                Log.w("Import", "${it.optString("path")}: $e")
                val tries = it.optInt("tries") + 1
                it.put("tries", tries)
                if (tries >= 3) it.put("done", true).put("err", "${it.optString("path")}: ${e.message}")
            }
            save(ctx, plan)
            if (++n % 10 == 0) DiskSession.save(ctx, ses) // the page, if open, repaints as files land
        }
        DiskSession.save(ctx, ses)
        if (left()) return false // flaky items: next run retries
        dir(ctx).listFiles()?.filter { it.name != "plan.json" }?.forEach { it.delete() }
        var failed = 0
        for (i in 0 until items.length()) if (items.getJSONObject(i).has("err")) failed++
        notify(ctx, "${items.length() - failed} files imported" + if (failed > 0) ", $failed failed" else "")
        return true
    }

    /** One item: zip entry → sealed temp → PUT o/ + journal put (rm of the superseded entry first).
     *  A twin by `h` means the bytes already live on the drive under another name: nothing is written. */
    private fun upload(ctx: Context, ses: JSONObject, mk: ByteArray, it: JSONObject) {
        val sealed = File.createTempFile("imp", null, ctx.cacheDir)
        try {
            val size = it.getLong("size")
            val h = entry(ctx, it).use { inn -> FileOutputStream(sealed).use { out -> DriveCrypto.encrypt(mk, inn, out, size) } }
            val twins = it.optJSONArray("twins")
            if (twins != null && (0 until twins.length()).any { twins.getString(it) == h }) return
            var meta = it.optJSONObject("meta") ?: JSONObject()
            if (meta.length() == 0) it.optJSONObject("sidecar")?.let { s -> meta = sidecarMeta(ctx, s) }
            val oid = ByteArray(16).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
            DriveDocumentsProvider.putFile(ctx, ses, "/o/$oid", sealed)
            if (it.has("old")) DriveDocumentsProvider.journal(ctx, ses, JSONObject().put("op", "rm").put("id", it.getString("old")))
            val rec = JSONObject().put("op", "put").put("id", oid).put("o", oid).put("path", it.getString("path")).put("size", size).put("h", h)
                .put("mtime", if (meta.has("t")) meta.getLong("t") else it.getLong("mtime"))
            for (k in meta.keys()) rec.put(k, meta.get(k))
            DriveDocumentsProvider.journal(ctx, ses, rec)
            ses.getJSONObject("entries").put(oid, JSONObject().put("o", oid).put("path", it.getString("path")).put("size", size).put("h", h).put("mtime", rec.getLong("mtime")))
        } finally { sealed.delete() }
    }

    /** The entry's plain bytes: ZipFile handles zip64 and inflates; the entry name came from the central directory. */
    private fun entry(ctx: Context, it: JSONObject): InputStream {
        val zf = ZipFile(File(dir(ctx), it.getString("zip")))
        val e = zf.getEntry(it.getString("name")) ?: run { zf.close(); throw java.io.IOException("entry missing") }
        val inn = zf.getInputStream(e)
        return object : InputStream() {
            override fun read() = inn.read()
            override fun read(b: ByteArray, off: Int, len: Int) = inn.read(b, off, len)
            override fun close() { inn.close(); zf.close() }
        }
    }

    /** What www/apps/import-zip.js `sidecarMeta` reads: taken time `t` (ms) and place `ll`, 5 decimals. */
    private fun sidecarMeta(ctx: Context, s: JSONObject): JSONObject {
        val out = JSONObject()
        val j = try { JSONObject(entry(ctx, s).use { it.readBytes().toString(Charsets.UTF_8) }) } catch (_: Exception) { return out }
        val t = (j.optJSONObject("photoTakenTime")?.optString("timestamp")?.toDoubleOrNull() ?: 0.0).let { (it * 1000).toLong() }
        if (t > 315_532_800_000L && t < System.currentTimeMillis() + 86_400_000L) out.put("t", t)
        for (key in listOf("geoData", "geoDataExif")) {
            val g = j.optJSONObject(key) ?: continue
            val lat = g.optDouble("latitude", 0.0)
            val lon = g.optDouble("longitude", 0.0)
            if (lat == 0.0 && lon == 0.0) continue
            out.put("ll", JSONArray().put("%.5f".format(java.util.Locale.ROOT, lat).toDouble()).put("%.5f".format(java.util.Locale.ROOT, lon).toDouble()))
            break
        }
        return out
    }

    private fun notify(ctx: Context, text: String) {
        val mgr = ctx.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) mgr.createNotificationChannel(NotificationChannel("import", "Drive import", NotificationManager.IMPORTANCE_DEFAULT))
        mgr.notify(3, Notification.Builder(ctx, "import").setContentTitle("Import finished").setContentText(text).setSmallIcon(R.drawable.ic_drive).setAutoCancel(true).build())
    }

    private fun load(ctx: Context): JSONObject? {
        val f = planFile(ctx)
        if (!f.exists()) return null
        return try { JSONObject(f.readText()) } catch (_: Exception) { null }
    }
    private fun save(ctx: Context, plan: JSONObject) {
        if (dropped) return
        val tmp = File(dir(ctx), "plan.json.tmp")
        tmp.writeText(plan.toString())
        tmp.renameTo(planFile(ctx))
    }
    private fun clear(ctx: Context) { dir(ctx).deleteRecursively() }
}

/** Runs the import while the app is alive: a dataSync foreground service with a notification, gone when the run stops. */
class ImportService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val mgr = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) mgr.createNotificationChannel(NotificationChannel("backup", "Drive backup", NotificationManager.IMPORTANCE_LOW))
        startForeground(2, Notification.Builder(this, "backup").setContentTitle("Drive").setContentText("Import in progress").setSmallIcon(R.drawable.ic_drive).setOngoing(true).build())
        Thread {
            val finished = try { Import.run(this) } catch (e: Exception) { Log.w("Import", "run", e); false }
            if (!finished) Import.schedule(this)
            stopSelf()
        }.start()
        return START_NOT_STICKY
    }
}

/** Resumes a plan the service did not finish (process killed, network gone): ~10 min per run, rescheduled until done. */
class ImportJob : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        Thread {
            val finished = try { Import.run(this) } catch (e: Exception) { Log.w("Import", "job", e); false }
            jobFinished(params, !finished)
        }.start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        Import.stop()
        return true // interrupted mid-plan: reschedule
    }
}
