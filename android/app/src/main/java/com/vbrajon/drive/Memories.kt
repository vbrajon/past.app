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

/** "N years ago", twin of ios/Drive/Memories.swift: the photos taken on this day in earlier years, for the widget and one
 *  notification a day, picked on the phone from the published entries — same picks, same plan.json. The plan (30 days,
 *  thumbs fetched ahead) comes from MemoriesJob twice a day; the alarm that posts the day's notification and turns the
 *  widget over at midnight reads files only, no network. Opt-in (Settings › Photos), and only while background is on. */
object Memories {
    private const val AHEAD = 30
    private const val PER_DAY = 3
    private const val SHARP_DAYS = 2 // days whose photos come from their originals too, on every run: today and tomorrow
    private const val SHARP_DAYS_CHARGING = 7
    private const val JOB_ID = 4
    private const val NOTE_ID = 4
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

    private class Shot(val o: String, val y: Int, val size: Long)
    private class Row(val count: Int, val shots: List<Shot>)
    private class Pick(val day: String, val exact: Boolean, val rows: List<Row>)

    /** The next AHEAD days from the published entries, the first days' photos sharpened from their originals (a week of
     *  them with `sharpen`, on the charger). A run that cannot read the session leaves the last plan. */
    @Synchronized
    fun plan(ctx: Context, sharpen: Boolean = false, stop: () -> Boolean = { false }): Boolean {
        if (!on(ctx) || !DiskSession.background(ctx)) { clear(ctx); return true }
        val ses = DiskSession.load(ctx) ?: return false
        val origin = ses.optString("origin").ifEmpty { return false }
        val dir = dir(ctx).apply { mkdirs() }
        val cal = Calendar.getInstance()

        // The gallery's stills by month-day and by month, one per object (an album's copy is the same photo). The date is
        // the gallery's: `t` taken, else `mtime`, which a camera-roll backup and an import set to it too.
        val byDay = HashMap<Int, MutableList<Shot>>()
        val byMonth = HashMap<Int, MutableList<Shot>>()
        val seen = HashSet<String>()
        val entries = ses.optJSONObject("entries") ?: JSONObject()
        for (id in entries.keys()) {
            val e = entries.optJSONObject(id) ?: continue
            val path = e.optString("path")
            val o = e.optString("o")
            val name = path.substringAfterLast('/')
            if (o.isEmpty() || !path.startsWith("/photos/", ignoreCase = true) || !STILL.containsMatchIn(name) || SCREENSHOT.containsMatchIn(name)) continue
            val ms = if (e.has("t")) e.optDouble("t") else e.optDouble("mtime")
            if (!(ms > 0) || !seen.add(o)) continue
            cal.timeInMillis = ms.toLong()
            val s = Shot(o, cal.get(Calendar.YEAR), e.optLong("size"))
            byDay.getOrPut((cal.get(Calendar.MONTH) + 1) * 100 + cal.get(Calendar.DAY_OF_MONTH)) { mutableListOf() }.add(s)
            byMonth.getOrPut(cal.get(Calendar.MONTH) + 1) { mutableListOf() }.add(s)
        }

        // Each day's candidates, in the order they would be shown, a spare behind each in case its thumb is missing.
        // Exact: the years with the most photos that day first, one photo each. Else: one year's month, turned by the day.
        val picks = ArrayList<Pick>()
        val day0 = Calendar.getInstance().apply { set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0) }
        for (i in 0 until AHEAD) {
            val date = (day0.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, i) }
            val y = date.get(Calendar.YEAR)
            val m = date.get(Calendar.MONTH) + 1
            val key = dayKey.format(date.time)
            val that = byDay[m * 100 + date.get(Calendar.DAY_OF_MONTH)].orEmpty().filter { it.y < y }
            val pool = that.ifEmpty { byMonth[m].orEmpty().filter { it.y < y } }
            if (pool.isEmpty()) continue
            val years = pool.groupBy { it.y }
            fun shuffled(year: Int) = years.getValue(year).sortedBy { hash(key + it.o) }
            if (that.isNotEmpty()) {
                val order = years.keys.sortedWith(compareByDescending<Int> { years.getValue(it).size }.thenBy { it })
                picks.add(Pick(key, true, order.take(PER_DAY).map { Row(years.getValue(it).size, shuffled(it).take(2)) }))
            } else {
                val year = years.keys.sorted()[(hash(key) % years.size.toULong()).toInt()]
                picks.add(Pick(key, false, shuffled(year).take(PER_DAY + 2).map { Row(years.getValue(year).size, listOf(it)) }))
            }
        }

        // The thumbs not on the disk yet, a few at a time.
        fun thumb(o: String) = File(dir, "$o.jpg")
        val need = picks.flatMap { p -> p.rows.flatMap { r -> r.shots.map { it.o } } }.distinct().filter { !thumb(it).exists() }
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
        for (p in picks) {
            val photos = JSONArray()
            for (r in p.rows) {
                if (photos.length() >= PER_DAY) break
                val s = r.shots.firstOrNull { thumb(it.o).exists() } ?: continue
                sizes[s.o] = s.size
                photos.put(JSONObject().put("o", s.o).put("year", s.y).put("count", r.count).put("hd", File(dir, "${s.o}-hd.jpg").exists()))
            }
            if (photos.length() > 0) days.put(JSONObject().put("day", p.day).put("exact", p.exact).put("photos", photos))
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

    private fun ymd(day: JSONObject) = day.getString("day").split("-").map { it.toInt() }
    /** "5 years ago", or "September 2019". */
    fun title(day: JSONObject, p: JSONObject): String {
        if (!day.getBoolean("exact")) return "${MONTHS[ymd(day)[1] - 1]} ${p.getInt("year")}"
        val n = ymd(day)[0] - p.getInt("year")
        return if (n == 1) "1 year ago" else "$n years ago"
    }
    /** "Sep 26, 2021 · 12 photos", or "12 photos". */
    fun subtitle(day: JSONObject, p: JSONObject): String {
        val c = p.getInt("count")
        val n = if (c == 1) "1 photo" else "$c photos"
        val (_, m, d) = ymd(day)
        return if (day.getBoolean("exact")) "${MONTHS[m - 1].take(3)} $d, ${p.getInt("year")} · $n" else n
    }
    /** The page's metadata search for it (photos.js metaHits): "sep 26" is that day in every year, "2019-09" the month. */
    fun link(origin: String, day: JSONObject, p: JSONObject): String {
        val (_, m, d) = ymd(day)
        val q = if (day.getBoolean("exact")) "${MONTHS[m - 1].take(3).lowercase()} $d" else String.format(Locale.US, "%04d-%02d", p.getInt("year"), m)
        return "$origin/photos?q=${Uri.encode(q)}"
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
            if (plan != null && day != null && day.getBoolean("exact")) post(ctx, plan.getString("origin"), day)
        }
        arm(ctx)
    }

    /** Private on a locked screen: the words there, the photo once unlocked. */
    private fun post(ctx: Context, origin: String, day: JSONObject) {
        if (Build.VERSION.SDK_INT >= 33 && ctx.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val mgr = ctx.getSystemService(NotificationManager::class.java)
        mgr.createNotificationChannel(NotificationChannel("memories", "Memories", NotificationManager.IMPORTANCE_DEFAULT))
        val p = day.getJSONArray("photos").getJSONObject(0)
        val title = "${title(day, p)} today"
        val public = Notification.Builder(ctx, "memories").setContentTitle(title).setContentText("A memory from today").setSmallIcon(R.drawable.ic_drive).build()
        val n = Notification.Builder(ctx, "memories").setContentTitle(title).setContentText(subtitle(day, p)).setSmallIcon(R.drawable.ic_drive)
            .setContentIntent(open(ctx, link(origin, day, p), 0)).setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(public)
        bitmap(ctx, p, 1000)?.let { n.setLargeIcon(it).setStyle(Notification.BigPictureStyle().bigPicture(it).bigLargeIcon(null as Bitmap?)) }
        mgr.notify(NOTE_ID, n.build())
    }

    // ---- the widget

    fun widgets(ctx: Context) {
        val mgr = AppWidgetManager.getInstance(ctx)
        render(ctx, mgr, mgr.getAppWidgetIds(ComponentName(ctx, MemoriesWidget::class.java)))
    }

    /** Today's photos, a new one every three hours (the provider's update period). */
    fun render(ctx: Context, mgr: AppWidgetManager, ids: IntArray) {
        if (ids.isEmpty()) return
        val plan = if (on(ctx)) load(ctx) else null
        val day = today(plan)
        val photos = day?.getJSONArray("photos")
        val p = photos?.getJSONObject((Calendar.getInstance().get(Calendar.HOUR_OF_DAY) / 3) % photos.length())
        val bmp = p?.let { bitmap(ctx, it, 800) }
        for (id in ids) {
            val v = RemoteViews(ctx.packageName, R.layout.memories_widget)
            v.setTextViewText(R.id.memories_title, if (p != null) title(day!!, p) else "Memories")
            v.setTextViewText(R.id.memories_sub, if (p != null) subtitle(day!!, p) else if (plan != null) "None today" else "Turn on in Settings › Photos")
            v.setViewVisibility(R.id.memories_photo, if (bmp != null) View.VISIBLE else View.GONE)
            v.setViewVisibility(R.id.memories_shade, if (bmp != null) View.VISIBLE else View.GONE)
            if (bmp != null) v.setImageViewBitmap(R.id.memories_photo, bmp)
            v.setOnClickPendingIntent(R.id.memories_root, open(ctx, if (p != null) link(plan!!.getString("origin"), day!!, p) else null, id + 1))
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
    override fun onUpdate(ctx: Context, mgr: AppWidgetManager, ids: IntArray) = Memories.render(ctx, mgr, ids)
}
