package com.vbrajon.drive

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.os.PowerManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.time.Instant

// Settings › History › Debug on Android, as Diag.swift on iOS: one log (the shell's lines and the page's, `diagNote`),
// the device's numbers, and how the app last died — ApplicationExitInfo (crash, native crash, ANR, low memory), the
// system's own record, handed over at the next launch as MetricKit's are. The page's crash reports (apps/reporter.js)
// read the same `diag`.
object Diag {
    private const val LOG_MAX = 128 * 1024
    private const val CRASHES_MAX = 10
    private val BAD = mapOf(
        ApplicationExitInfo.REASON_CRASH to "crash", ApplicationExitInfo.REASON_CRASH_NATIVE to "native crash",
        ApplicationExitInfo.REASON_ANR to "anr", ApplicationExitInfo.REASON_LOW_MEMORY to "low memory",
        ApplicationExitInfo.REASON_SIGNALED to "signaled", ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE to "excessive resources",
        ApplicationExitInfo.REASON_INITIALIZATION_FAILURE to "initialization failure",
    )
    private fun file(ctx: Context) = File(ctx.filesDir, "diag.log")

    @Synchronized
    fun note(ctx: Context, line: String) {
        val f = file(ctx)
        f.appendText("${Instant.now()} $line\n")
        // Over the cap: keep the newest half, at a line boundary.
        if (f.length() > LOG_MAX) f.readText().let { t -> f.writeText(t.substring(t.indexOf('\n', t.length / 2) + 1)) }
    }

    fun report(ctx: Context): JSONObject {
        val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val pm = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
        val mem = ActivityManager.MemoryInfo().also { am.getMemoryInfo(it) }
        val rt = Runtime.getRuntime()
        val crashes = JSONArray()
        if (Build.VERSION.SDK_INT >= 30) {
            for (e in am.getHistoricalProcessExitReasons(null, 0, 0)) {
                val kind = BAD[e.reason] ?: continue
                if (crashes.length() == CRASHES_MAX) break
                crashes.put(JSONObject().put("kind", kind).put("at", Instant.ofEpochMilli(e.timestamp).toString()).put("diagnosticMetaData", JSONObject()
                    .put("terminationReason", listOfNotNull(e.description, "pss ${e.pss / 1024} MB", "rss ${e.rss / 1024} MB", if (e.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND) "foreground" else "background").joinToString(" · "))
                    .put("appVersion", ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName)
                    .put("osVersion", Build.VERSION.RELEASE).put("deviceType", Build.MODEL)))
            }
        }
        val lines = file(ctx).takeIf { it.exists() }?.readLines()?.takeLast(200) ?: emptyList()
        return JSONObject()
            .put("cpu", JSONObject().put("cores", rt.availableProcessors()))
            .put("ram", JSONObject().put("app", (rt.totalMemory() - rt.freeMemory()) / 1_048_576).put("available", mem.availMem / 1_048_576).put("device", mem.totalMem / 1_048_576))
            .put("thermal", if (Build.VERSION.SDK_INT >= 29) listOf("nominal", "light", "moderate", "severe", "critical", "emergency", "shutdown").getOrElse(pm.currentThermalStatus) { "?" } else JSONObject.NULL)
            .put("lowPower", pm.isPowerSaveMode)
            .put("crashes", crashes)
            .put("metrics", JSONObject.NULL)
            .put("log", JSONArray(lines))
    }
}
