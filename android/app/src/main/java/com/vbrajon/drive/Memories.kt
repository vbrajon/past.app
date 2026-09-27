package com.vbrajon.drive

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.util.Log
import android.view.View
import android.widget.RemoteViews
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale
import java.util.concurrent.Executors

/** "N years ago", twin of ios/Drive/Memories.swift: photos of this month in earlier years, this date's weighing most, for
 *  the widget, and one notification on the days that hold photos of that very date — picked on the phone from the
 *  published entries, same picks, same plan.json. The plan (30 days, thumbs fetched ahead) comes from MemoriesJob twice a day; the alarm that posts the day's notification and turns the
 *  widget over at midnight reads files only, no network. Opt-in (Settings › Photos), and only while background is on. */
object Memories {
    private const val AHEAD = 30
    private const val PER_DAY = 6 // photos a day: the widget turns through them, every three hours or at a tap of its switch
    private const val SHARP_DAYS = 2 // days whose photos come from their originals too, on every run: today and tomorrow
    private const val SHARP_DAYS_CHARGING = 7
    private const val JOB_ID = 4
    private const val NOTE_ID = 4
    private val IMAGE = Regex("\\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp)$", RegexOption.IGNORE_CASE) // app.js IMAGE and VIDEO: what the gallery counts
    private val VIDEO = Regex("\\.(mov|mp4|m4v|avi)$", RegexOption.IGNORE_CASE)
    private val STILL = Regex("\\.(jpe?g|heic|heif|webp|tiff?)$", RegexOption.IGNORE_CASE) // no PNG: a phone's PNG is a screenshot
    private val SCREENSHOT = Regex("screenshot|screen shot", RegexOption.IGNORE_CASE)
    private val MONTHS = listOf("January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December")
    private val dayKey get() = SimpleDateFormat("yyyy-MM-dd", Locale.US)

    fun dir(ctx: Context) = File(ctx.filesDir, "memories")
    private fun prefs(ctx: Context) = ctx.getSharedPreferences("drive", Context.MODE_PRIVATE)
    fun on(ctx: Context) = prefs(ctx).getBoolean("memories", false)
    fun hour(ctx: Context) = prefs(ctx).getInt("memoriesHour", 9)
    fun state(ctx: Context): JSONObject = JSONObject().put("on", on(ctx)).put("hour", hour(ctx)).put("background", DiskSession.background(ctx))

    /** Settings › Photos. On plans now and keeps planning; off takes everything back. */
    fun set(ctx: Context, on: Boolean, hour: Int) {
        prefs(ctx).edit().putBoolean("memories", on).putInt("memoriesHour", hour.coerceIn(0, 23)).apply()
        if (!on) { clear(ctx); return }
        schedule(ctx)
        Thread { try { plan(ctx) } catch (e: Exception) { Log.w("Memories", "plan", e) } }.start()
    }

    fun schedule(ctx: Context) {
        if (!on(ctx)) return
        val js = ctx.getSystemService(JobScheduler::class.java)
        if (js.getPendingJob(JOB_ID) == null) js.schedule(
            JobInfo.Builder(JOB_ID, ComponentName(ctx, MemoriesJob::class.java))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(12 * 3600_000L)
                .setPersisted(true)
                .build()
        )
        arm(ctx)
    }

    /** Everything off the disk, out of the shade and off the home screen: memories off, background off, session forgotten. */
    fun clear(ctx: Context) {
        dir(ctx).deleteRecursively()
        ctx.getSystemService(JobScheduler::class.java).cancel(JOB_ID)
        ctx.getSystemService(AlarmManager::class.java).cancel(alarm(ctx))
        ctx.getSystemService(NotificationManager::class.java).cancel(NOTE_ID)
        widgets(ctx)
    }

    // ---- the plan

    /** A photo of the month: its object, when it was taken, and what says it is worth showing. */
    private class Shot(val o: String, val y: Int, val m: Int, val d: Int, val size: Long, val fav: Boolean, val people: Boolean) {
        val taken get() = String.format(Locale.US, "%04d-%02d-%02d", y, m, d)
    }
    private const val TINY = 100_000L // bytes: below, a photo is a forward, a meme, a thumbnail of something — never shown

    /** How much a photo of the month is worth on `day`: its own date weighs most and fades within a week (1 on the day,
     *  0.4 three days off, 0.02 far — a month holds many more far days than near ones), a favourite ×3, people tagged
     *  ×1.5, a small file ×0.4. Twin of Memories.swift. */
    private fun weight(s: Shot, day: Int) =
        (Math.exp(-Math.abs(s.d - day) / 3.0) + 0.02) * (if (s.fav) 3.0 else 1.0) * (if (s.people) 1.5 else 1.0) * (if (s.size in 1 until 300_000) 0.4 else 1.0)

    /** `count` photos of `pool` for `day`: a weighted draw without replacement, the same for the same day on every run
     *  and platform (a key of −ln(u)/w, u from the photo's FNV hash), then a first pass taking one photo per year. */
    private fun pick(pool: List<Shot>, day: Int, key: String, count: Int): List<Shot> {
        val drawn = pool.map { s -> s to -Math.log(((hash(key + s.o) shr 11).toDouble() + 1) / 9_007_199_254_740_993.0) / weight(s, day) }.sortedBy { it.second }.map { it.first }
        val years = HashSet<Int>()
        val (first, rest) = drawn.partition { years.add(it.y) }
        return (first + rest).take(count)
    }

    /** The next AHEAD days from the published entries, the first days' photos sharpened from their originals (a week of
     *  them with `sharpen`, on the charger). A run that cannot read the session leaves the last plan. */
    @Synchronized
    fun plan(ctx: Context, sharpen: Boolean = false, stop: () -> Boolean = { false }): Boolean {
        if (!on(ctx) || !DiskSession.background(ctx)) { clear(ctx); return true }
        val ses = DiskSession.load(ctx) ?: return false
        val origin = ses.optString("origin").ifEmpty { return false }
        val dir = dir(ctx).apply { mkdirs() }

        // How many photos each day holds, counted as the gallery's search for it will show them (photos.js mediaOf,
        // metaHits): every image and video under /photos, a Live Photo's clip folded into its still, dated by `t`
        // taken else `mtime` (a camera-roll backup and an import set it to the taken time too).
        val all = ses.optJSONObject("entries") ?: JSONObject()
        val entries = all.keys().asSequence().mapNotNull { all.optJSONObject(it) }.toList()
        fun dated(e: JSONObject): Calendar? {
            val t = e.optDouble("t").takeIf { it > 0 } ?: e.optDouble("mtime")
            return if (t > 0) Calendar.getInstance().apply { timeInMillis = t.toLong() } else null
        }
        fun base(path: String) = path.replace(Regex("\\.[^./]+$"), "").lowercase()
        fun inGallery(path: String) = path.startsWith("/photos/", ignoreCase = true)
        val stills = entries.map { it.optString("path") }.filter { inGallery(it) && IMAGE.containsMatchIn(it) }.map(::base).toHashSet()
        val perDate = HashMap<String, Int>()
        for (e in entries) {
            val path = e.optString("path")
            if (!inGallery(path) || !(IMAGE.containsMatchIn(path) || VIDEO.containsMatchIn(path) && base(path) !in stills)) continue
            val c = dated(e) ?: continue
            val key = String.format(Locale.US, "%04d-%02d-%02d", c.get(Calendar.YEAR), c.get(Calendar.MONTH) + 1, c.get(Calendar.DAY_OF_MONTH))
            perDate[key] = (perDate[key] ?: 0) + 1
        }

        // The candidates: the gallery's stills by month, one per object (an album's copy is the same photo), no
        // screenshot, no PNG, nothing under TINY.
        val byMonth = HashMap<Int, MutableList<Shot>>()
        val seen = HashSet<String>()
        for (e in entries) {
            val path = e.optString("path")
            val o = e.optString("o")
            val name = path.substringAfterLast('/')
            if (o.isEmpty() || !inGallery(path) || !STILL.containsMatchIn(name) || SCREENSHOT.containsMatchIn(name)) continue
            val size = e.optLong("size")
            val c = dated(e) ?: continue
            if (size in 1 until TINY || !seen.add(o)) continue
            val s = Shot(o, c.get(Calendar.YEAR), c.get(Calendar.MONTH) + 1, c.get(Calendar.DAY_OF_MONTH), size, e.optBoolean("fav"), (e.optJSONArray("people")?.length() ?: 0) > 0)
            byMonth.getOrPut(s.m) { mutableListOf() }.add(s)
        }

        // Each day's candidates, in the order the widget shows them: the month's photos of earlier years in a weighted
        // draw (pick), the years taking turns, a spare behind them in case a thumb is missing.
        val picks = ArrayList<Pair<String, List<Shot>>>()
        val day0 = Calendar.getInstance().apply { set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0) }
        for (i in 0 until AHEAD) {
            val date = (day0.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, i) }
            val key = dayKey.format(date.time)
            val shots = pick(byMonth[date.get(Calendar.MONTH) + 1].orEmpty().filter { it.y < date.get(Calendar.YEAR) }, date.get(Calendar.DAY_OF_MONTH), key, PER_DAY + 2)
            if (shots.isNotEmpty()) picks.add(key to shots)
        }

        // The thumbs not on the disk yet, a few at a time.
        fun thumb(o: String) = File(dir, "$o.jpg")
        val need = picks.flatMap { p -> p.second.map { it.o } }.distinct().filter { !thumb(it).exists() }
        val pool = Executors.newFixedThreadPool(4)
        try {
            pool.invokeAll(need.map { o ->
                java.util.concurrent.Callable {
                    if (stop()) return@Callable
                    val tmp = File(dir, "$o.tmp")
                    try {
                        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                        if (DriveDocumentsProvider.fetch(ctx, ses, "/t/$o", tmp)) { BitmapFactory.decodeFile(tmp.path, bounds); if (bounds.outWidth > 0) tmp.renameTo(thumb(o)) }
                    } catch (e: Exception) { Log.w("Memories", "thumb $o: ${e.message}") } // no thumb yet: the page mints them, a later run takes it
                    finally { tmp.delete() }
                }
            })
        } finally { pool.shutdown() }

        // The days, from what landed.
        val sizes = HashMap<String, Long>()
        val days = JSONArray()
        for ((day, shots) in picks) {
            val photos = JSONArray()
            for (s in shots.filter { thumb(it.o).exists() }.take(PER_DAY)) {
                sizes[s.o] = s.size
                photos.put(JSONObject().put("o", s.o).put("taken", s.taken).put("count", perDate[s.taken] ?: 1).put("hd", File(dir, "${s.o}-hd.jpg").exists()))
            }
            if (photos.length() > 0) days.put(JSONObject().put("day", day).put("photos", photos))
        }

        // The thumb is 384 px, soft on any widget: the first days' photos from their originals, 1000 px. Two days on every
        // run — the widget and the notification never show a thumb for today — a week on the charger. One at a time.
        var ok = true
        sharp@ for (d in 0 until minOf(if (sharpen) SHARP_DAYS_CHARGING else SHARP_DAYS, days.length())) {
            val photos = days.getJSONObject(d).getJSONArray("photos")
            for (i in 0 until photos.length()) {
                val p = photos.getJSONObject(i)
                if (p.getBoolean("hd")) continue
                if (stop()) { ok = false; break@sharp }
                val o = p.getString("o")
                if ((sizes[o] ?: 0) >= 40L shl 20) continue
                val tmp = File(dir, "$o.orig")
                try {
                    if (!DriveDocumentsProvider.fetch(ctx, ses, "/o/$o", tmp)) continue
                    val bmp = DriveDocumentsProvider.frame(tmp, "image/*", 1000) ?: continue
                    FileOutputStream(File(dir, "$o-hd.jpg")).use { bmp.compress(Bitmap.CompressFormat.JPEG, 80, it) }
                    p.put("hd", true)
                } catch (e: Exception) { Log.w("Memories", "original $o: ${e.message}") }
                finally { tmp.delete() }
            }
        }

        val plan = JSONObject().put("origin", origin).put("days", days)
        val old = load(ctx)?.toString()
        File(dir, "plan.json").writeText(plan.toString())
        // Files no day names any more: a day gone by, a photo left out.
        val keep = HashSet<String>().apply {
            add("plan.json")
            for (d in 0 until days.length()) { val ps = days.getJSONObject(d).getJSONArray("photos"); for (i in 0 until ps.length()) { val o = ps.getJSONObject(i).getString("o"); add("$o.jpg"); add("$o-hd.jpg") } }
        }
        dir.listFiles()?.forEach { if (it.name !in keep) it.delete() }
        if (plan.toString() != old) widgets(ctx)
        arm(ctx)
        Log.i("Memories", "plan: ${days.length()} days, ${need.size} thumbs asked, ok=$ok")
        return ok
    }

    fun load(ctx: Context): JSONObject? = try { JSONObject(File(dir(ctx), "plan.json").readText()) } catch (_: Exception) { null }

    private fun today(plan: JSONObject?): JSONObject? {
        val key = dayKey.format(Calendar.getInstance().time)
        val days = plan?.optJSONArray("days") ?: return null
        return (0 until days.length()).map { days.getJSONObject(it) }.firstOrNull { it.getString("day") == key }
    }

    // ---- words, ios/Shared/MemoriesPlan.swift's twins

    private fun ymd(s: String) = s.split("-").map { it.toInt() }
    /** Taken on this very date in an earlier year: the day's notification. */
    private fun exact(day: String, p: JSONObject) = ymd(p.getString("taken")).drop(1) == ymd(day).drop(1)
    /** "5 years ago". */
    fun title(day: String, p: JSONObject): String {
        val n = ymd(day)[0] - ymd(p.getString("taken"))[0]
        return if (n == 1) "1 year ago" else "$n years ago"
    }
    /** "Sep 26, 2021 · 12 photos". */
    fun subtitle(p: JSONObject): String {
        val c = p.getInt("count")
        val (y, m, d) = ymd(p.getString("taken"))
        return "${MONTHS[m - 1].take(3)} $d, $y · ${if (c == 1) "1 photo" else "$c photos"}"
    }
    /** The page's metadata search for its day (photos.js metaHits): "sep 26 2021". */
    fun link(origin: String, p: JSONObject): String {
        val (y, m, d) = ymd(p.getString("taken"))
        return "$origin/photos?q=${Uri.encode("${MONTHS[m - 1].take(3).lowercase()} $d $y")}"
    }

    private fun bitmap(ctx: Context, p: JSONObject, px: Int): Bitmap? {
        val o = p.getString("o")
        val f = File(dir(ctx), if (p.optBoolean("hd")) "$o-hd.jpg" else "$o.jpg")
        return if (f.exists()) DriveDocumentsProvider.frame(f, "image/jpeg", px) else null
    }

    /** The app on the day's search. The link is the drive's own page (the plan's origin): loaded as given, never
     *  through `adopt`, which sends a past.app link it cannot place (the demo, a self-hosted drive) to the browser. */
    private fun open(ctx: Context, url: String?, code: Int): PendingIntent {
        val i = Intent(ctx, ExplorerActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        if (url != null) i.putExtra(OPEN, url)
        return PendingIntent.getActivity(ctx, code, i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    // ---- the alarm: the day's notification at `hour`, the widget turned over at midnight

    private fun alarm(ctx: Context) = PendingIntent.getBroadcast(ctx, 0, Intent(ctx, MemoriesAlarm::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    /** The next of: today's notification (not posted yet), tomorrow's first minute. Inexact: within the hour on 12+. */
    fun arm(ctx: Context) {
        if (!on(ctx)) return
        val now = Calendar.getInstance()
        val at = (now.clone() as Calendar).apply { set(Calendar.HOUR_OF_DAY, hour(ctx)); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0) }
        val midnight = (now.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, 1); set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 1); set(Calendar.SECOND, 0) }
        val due = at.after(now) && prefs(ctx).getString("memoriesNotified", "") != dayKey.format(now.time)
        ctx.getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, (if (due) at else midnight).timeInMillis, alarm(ctx))
    }

    fun fire(ctx: Context) {
        if (!on(ctx)) return
        widgets(ctx)
        val now = Calendar.getInstance()
        val key = dayKey.format(now.time)
        if (now.get(Calendar.HOUR_OF_DAY) >= hour(ctx) && prefs(ctx).getString("memoriesNotified", "") != key) {
            prefs(ctx).edit().putString("memoriesNotified", key).apply()
            val plan = load(ctx)
            val day = today(plan)
            val photos = day?.getJSONArray("photos")
            val p = photos?.let { ps -> (0 until ps.length()).map { ps.getJSONObject(it) }.firstOrNull { exact(key, it) } }
            if (plan != null && p != null) post(ctx, plan.getString("origin"), key, p)
        }
        arm(ctx)
    }

    /** A photo taken on this very date, private on a locked screen: the words there, the photo once unlocked. */
    private fun post(ctx: Context, origin: String, day: String, p: JSONObject) {
        if (Build.VERSION.SDK_INT >= 33 && ctx.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val mgr = ctx.getSystemService(NotificationManager::class.java)
        mgr.createNotificationChannel(NotificationChannel("memories", "Memories", NotificationManager.IMPORTANCE_DEFAULT))
        val title = "${title(day, p)} today"
        val public = Notification.Builder(ctx, "memories").setContentTitle(title).setContentText("A memory from today").setSmallIcon(R.drawable.ic_drive).build()
        val n = Notification.Builder(ctx, "memories").setContentTitle(title).setContentText(subtitle(p)).setSmallIcon(R.drawable.ic_drive)
            .setContentIntent(open(ctx, link(origin, p), 0)).setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(public)
        bitmap(ctx, p, 1000)?.let { n.setLargeIcon(it).setStyle(Notification.BigPictureStyle().bigPicture(it).bigLargeIcon(null as Bitmap?)) }
        mgr.notify(NOTE_ID, n.build())
    }

    // ---- the widget

    fun widgets(ctx: Context) {
        val mgr = AppWidgetManager.getInstance(ctx)
        render(ctx, mgr, mgr.getAppWidgetIds(ComponentName(ctx, MemoriesWidget::class.java)))
    }

    /** The widget's switch: how many photos of today were turned past (a tap on its button), today's only. */
    private fun skipped(ctx: Context, day: String) = prefs(ctx).getString("memoriesSkip", "")!!.split(":").let { if (it[0] == day) it.getOrNull(1)?.toIntOrNull() ?: 0 else 0 }
    fun skip(ctx: Context) {
        val day = dayKey.format(Calendar.getInstance().time)
        prefs(ctx).edit().putString("memoriesSkip", "$day:${skipped(ctx, day) + 1}").apply()
        widgets(ctx)
    }

    /** Today's photos, a new one every three hours (the provider's update period) or at a tap of the switch. */
    fun render(ctx: Context, mgr: AppWidgetManager, ids: IntArray) {
        if (ids.isEmpty()) return
        val plan = if (on(ctx)) load(ctx) else null
        val key = dayKey.format(Calendar.getInstance().time)
        val photos = today(plan)?.getJSONArray("photos")
        val p = photos?.getJSONObject((Calendar.getInstance().get(Calendar.HOUR_OF_DAY) / 3 + skipped(ctx, key)) % photos.length())
        val bmp = p?.let { bitmap(ctx, it, 800) }
        val next = PendingIntent.getBroadcast(ctx, 1, Intent(ctx, MemoriesWidget::class.java).setAction(MemoriesWidget.NEXT), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        for (id in ids) {
            val v = RemoteViews(ctx.packageName, R.layout.memories_widget)
            v.setTextViewText(R.id.memories_title, if (p != null) title(key, p) else "Memories")
            v.setTextViewText(R.id.memories_sub, if (p != null) subtitle(p) else if (plan != null) "None this month" else "Turn on in Settings › Photos")
            v.setViewVisibility(R.id.memories_photo, if (bmp != null) View.VISIBLE else View.GONE)
            v.setViewVisibility(R.id.memories_shade, if (bmp != null) View.VISIBLE else View.GONE)
            v.setViewVisibility(R.id.memories_next, if ((photos?.length() ?: 0) > 1) View.VISIBLE else View.GONE)
            if (bmp != null) v.setImageViewBitmap(R.id.memories_photo, bmp)
            v.setOnClickPendingIntent(R.id.memories_root, open(ctx, if (p != null) link(plan!!.getString("origin"), p) else null, id + 1))
            v.setOnClickPendingIntent(R.id.memories_next, next)
            mgr.updateAppWidget(id, v)
        }
    }

    /** FNV-1a: the same day always shows the same photos, whichever run (or platform) planned it. */
    private fun hash(s: String): ULong {
        var h = 0xcbf29ce484222325UL
        for (b in s.toByteArray()) h = (h xor b.toUByte().toULong()) * 0x100000001b3UL
        return h
    }
}

/** Twice a day, on any network: the plan topped up, its first two days sharp; on the charger, a week of them. */
class MemoriesJob : JobService() {
    @Volatile private var cancelled = false

    override fun onStartJob(params: JobParameters): Boolean {
        cancelled = false
        Thread {
            val charging = getSystemService(BatteryManager::class.java).isCharging
            val ok = try { Memories.plan(this, charging) { cancelled } } catch (e: Exception) { Log.w("Memories", "plan", e); false }
            if (!cancelled) jobFinished(params, !ok)
        }.start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        cancelled = true
        return true
    }
}

/** The alarm (today's notification, midnight's widget), and a boot: the alarm and the job come back. */
class MemoriesAlarm : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED) Memories.schedule(ctx)
        Memories.fire(ctx)
    }
}

class MemoriesWidget : AppWidgetProvider() {
    companion object { const val NEXT = "com.vbrajon.drive.MEMORY_NEXT" } // the switch: the next of today's photos
    override fun onUpdate(ctx: Context, mgr: AppWidgetManager, ids: IntArray) = Memories.render(ctx, mgr, ids)
    override fun onReceive(ctx: Context, intent: Intent) { if (intent.action == NEXT) Memories.skip(ctx) else super.onReceive(ctx, intent) }
}
