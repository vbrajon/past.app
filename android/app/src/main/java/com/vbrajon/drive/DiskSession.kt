package com.vbrajon.drive

import android.content.Context
import org.json.JSONObject
import java.io.File

/** Unlocked listing + MK for DocumentsProvider. App-private file; same process as the shell. */
object DiskSession {
    private fun file(ctx: Context) = File(ctx.filesDir, "disk-session.json")

    fun save(ctx: Context, json: JSONObject) {
        file(ctx).writeText(json.toString())
        ctx.contentResolver.notifyChange(DriveDocumentsProvider.ROOT_URI, null)
    }

    fun load(ctx: Context): JSONObject? {
        val f = file(ctx)
        if (!f.exists()) return null
        return try { JSONObject(f.readText()) } catch (_: Exception) { null }
    }
}
