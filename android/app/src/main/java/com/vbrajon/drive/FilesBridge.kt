package com.vbrajon.drive

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL

class FilesBridge(private val act: ExplorerActivity, private val done: (String, String?, String?) -> Unit) {
    var pendingPick: String? = null
    var pendingImport: String? = null

    @JavascriptInterface
    fun filesOp(op: String, payload: String, cbId: String) {
        Thread {
            try {
                val p = if (payload.isEmpty() || payload == "null") JSONObject() else JSONObject(payload)
                when (op) {
                    "filesPickTree" -> act.runOnUiThread { pickTree(cbId) }
                    "filesTrees" -> done(cbId, trees().toString(), null)
                    "filesList" -> done(cbId, list(p.getString("treeId")).toString(), null)
                    "filesRead" -> read(p, cbId)
                    "filesDelete" -> delete(p, cbId)
                    "diag" -> done(cbId, Diag.report(act).toString(), null) // Settings › Debug, crash reports
                    "diagNote" -> { Diag.note(act, "page ${p.optString("msg")}"); done(cbId, JSONObject().put("ok", true).toString(), null) }
                    "tempCreate" -> {
                        val f = File.createTempFile("drv", ".bin", act.cacheDir)
                        done(cbId, JSONObject().put("id", f.name).toString(), null)
                    }
                    "tempAppend" -> {
                        val f = File(act.cacheDir, p.getString("id"))
                        val bytes = android.util.Base64.decode(p.getString("body"), android.util.Base64.DEFAULT)
                        FileOutputStream(f, true).use { it.write(bytes) }
                        done(cbId, JSONObject().put("ok", true).toString(), null)
                    }
                    "tempPut" -> { tempPut(p); done(cbId, JSONObject().put("ok", true).toString(), null) }
                    "tempRm" -> { File(act.cacheDir, p.getString("id")).delete(); done(cbId, JSONObject().put("ok", true).toString(), null) }
                    "publishDisk" -> { DiskSession.save(act, p); done(cbId, JSONObject().put("ok", true).toString(), null) }
                    "sessionForget" -> { DiskSession.forget(act); Memories.clear(act); done(cbId, JSONObject().put("ok", true).toString(), null) }
                    "backgroundGet" -> done(cbId, JSONObject().put("on", DiskSession.background(act)).toString(), null)
                    "backgroundSet" -> { // off: nothing runs unattended — and no memories
                        DiskSession.setBackground(act, p.getBoolean("on"))
                        if (!DiskSession.background(act)) Memories.clear(act)
                        done(cbId, JSONObject().put("ok", true).toString(), null)
                    }
                    "memoriesGet" -> done(cbId, Memories.state(act).toString(), null)
                    "memoriesSet" -> { // Settings › Photos: on or off, and the hour of the day's notification
                        val on = p.optBoolean("on")
                        if (on && Build.VERSION.SDK_INT >= 33 && act.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                            act.requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 7)
                        }
                        Memories.set(act, on, p.optInt("hour", Memories.hour(act)))
                        done(cbId, Memories.state(act).toString(), null)
                    }
                    "bgStart" -> {
                        val i = Intent(act, BackupService::class.java).putExtra("title", p.optString("title", "Backup in progress"))
                        if (Build.VERSION.SDK_INT >= 26) act.startForegroundService(i) else act.startService(i)
                        done(cbId, JSONObject().put("ok", true).toString(), null)
                    }
                    "bgEnd" -> { act.stopService(Intent(act, BackupService::class.java)); done(cbId, JSONObject().put("ok", true).toString(), null) }
                    "deviceModel" -> done(cbId, JSONObject().put("model", Build.MODEL).toString(), null)
                    "importPick" -> act.runOnUiThread { pickZips(cbId) }
                    "importRead" -> {
                        val buf = Import.read(act, p.getString("id"), p.optLong("offset", 0), p.optInt("length", 0))
                        done(cbId, JSONObject().put("body", android.util.Base64.encodeToString(buf, android.util.Base64.NO_WRAP)).toString(), null)
                    }
                    "importStart" -> {
                        if (Build.VERSION.SDK_INT >= 33 && act.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                            act.requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 6)
                        }
                        Import.start(act, p.getJSONArray("items"))
                        done(cbId, JSONObject().put("ok", true).toString(), null)
                    }
                    "importState" -> done(cbId, Import.state(act)?.toString() ?: "null", null)
                    "importCancel" -> { Import.cancel(act); done(cbId, JSONObject().put("ok", true).toString(), null) }
                    else -> done(cbId, null, "unknown op: $op")
                }
            } catch (e: Exception) { done(cbId, null, e.message ?: "files failed") }
        }.start()
    }

    private fun pickTree(cbId: String) {
        pendingPick = cbId
        act.startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).addFlags(
            Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
        ), 4)
    }

    fun onTreePicked(uri: Uri?) {
        val cbId = pendingPick ?: return
        pendingPick = null
        if (uri == null) { done(cbId, null, "cancelled"); return }
        try {
            act.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        } catch (_: Exception) {}
        val trees = trees()
        val name = uri.lastPathSegment?.substringAfterLast(':') ?: "tree"
        var found = false
        for (i in 0 until trees.length()) if (trees.getJSONObject(i).optString("treeId") == uri.toString()) found = true
        if (!found) trees.put(JSONObject().put("treeId", uri.toString()).put("name", name))
        act.getSharedPreferences("drive", Activity.MODE_PRIVATE).edit().putString("trees", trees.toString()).apply()
        done(cbId, JSONObject().put("treeId", uri.toString()).put("name", name).toString(), null)
    }

    // Takeout zips: copied into the app on return, so the plan and the background run read plain files.
    private fun pickZips(cbId: String) {
        pendingImport = cbId
        act.startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).setType("application/zip").addCategory(Intent.CATEGORY_OPENABLE)
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true), 5)
    }

    fun onZipsPicked(data: Intent?) {
        val cbId = pendingImport ?: return
        pendingImport = null
        val uris = when {
            data?.clipData != null -> List(data.clipData!!.itemCount) { data.clipData!!.getItemAt(it).uri }
            data?.data != null -> listOf(data.data!!)
            else -> { done(cbId, null, "cancelled"); return }
        }
        Thread {
            try { done(cbId, Import.adopt(act, uris).toString(), null) }
            catch (e: Exception) { done(cbId, null, e.message ?: "copy failed") }
        }.start()
    }

    private fun trees(): JSONArray {
        val s = act.getSharedPreferences("drive", Activity.MODE_PRIVATE).getString("trees", "[]")
        return try { JSONArray(s) } catch (_: Exception) { JSONArray() }
    }

    private fun list(treeId: String): JSONArray {
        val tree = Uri.parse(treeId)
        val out = JSONArray()
        walk(tree, DocumentsContract.getTreeDocumentId(tree), "", out)
        return out
    }

    private fun walk(tree: Uri, docId: String, rel: String, out: JSONArray) {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId)
        act.contentResolver.query(children, arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        ), null, null, null)?.use { c ->
            while (c.moveToNext()) {
                val id = c.getString(0)
                val name = c.getString(1) ?: continue
                val mime = c.getString(2) ?: ""
                val childRel = if (rel.isEmpty()) name else "$rel/$name"
                val dir = mime == DocumentsContract.Document.MIME_TYPE_DIR
                out.put(JSONObject()
                    .put("id", "${tree}|$id")
                    .put("name", name)
                    .put("relpath", childRel)
                    .put("size", c.getLong(3))
                    .put("mtime", c.getLong(4))
                    .put("dir", dir)
                    .put("treeId", tree.toString()))
                if (dir) walk(tree, id, childRel, out)
            }
        }
    }

    private fun read(p: JSONObject, cbId: String) {
        val (tree, doc) = split(p.getString("id"))
        val uri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(tree), doc)
        val offset = p.optLong("offset", 0)
        val length = p.optInt("length", -1)
        act.contentResolver.openInputStream(uri)!!.use { inn ->
            inn.skip(offset)
            val buf = if (length < 0) inn.readBytes() else DriveCrypto.readN(inn, length)
            done(cbId, JSONObject().put("body", android.util.Base64.encodeToString(buf, android.util.Base64.NO_WRAP)).toString(), null)
        }
    }

    private fun delete(p: JSONObject, cbId: String) {
        val ids = p.getJSONArray("ids")
        var n = 0
        for (i in 0 until ids.length()) {
            val (tree, doc) = split(ids.getString(i))
            val uri = DocumentsContract.buildDocumentUriUsingTree(Uri.parse(tree), doc)
            if (DocumentsContract.deleteDocument(act.contentResolver, uri)) n++
        }
        done(cbId, JSONObject().put("deleted", n).toString(), null)
    }

    private fun split(id: String): Pair<String, String> {
        val i = id.indexOf('|')
        return id.substring(0, i) to id.substring(i + 1)
    }

    private fun tempPut(p: JSONObject) {
        val auth = if (p.has("user")) "Basic " + android.util.Base64.encodeToString("${p.getString("user")}:${p.getString("pass")}".toByteArray(), android.util.Base64.NO_WRAP) else null
        DriveDocumentsProvider.upload(p.getString("url"), File(act.cacheDir, p.getString("id")), auth)
    }
}
