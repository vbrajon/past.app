package com.vbrajon.drive

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.webkit.JavascriptInterface
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import androidx.credentials.CreatePublicKeyCredentialRequest
import androidx.credentials.CreatePublicKeyCredentialResponse
import androidx.credentials.CredentialManager
import androidx.credentials.CredentialManagerCallback
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetCredentialResponse
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.CreateCredentialException
import androidx.credentials.exceptions.GetCredentialException
import org.json.JSONObject

// Emulator only (goldfish/ranchu), like the iOS simulator: `adb reverse tcp:8090 tcp:8090` to `past serve`. A phone, debug or not, opens the real drive.
val DEFAULT_URL = if (Build.HARDWARE in setOf("goldfish", "ranchu")) "http://localhost:8090" else "https://drive.past.app"
// First path segments that are not a handle on past.app: RESERVED in server/hosted/account.ts, plus the demo.
val NOT_A_DRIVE = setOf("marketing", "board", "design", "importer", "import", "vendor", "photos", "files", "drive", "s", "o", "t", "j", "x", "health", "store", "challenge", "register", "enroll", "login", "envelope", "creds", "cred", "recovery", "recover", "sign", "share", "ls", "www", "box", "copy", "img", "variants", "api", "models", "welcome", "join", "stripe", "ideas", "demo")
const val BROWSER = "browser"
const val OPEN = "open" // an intent extra: a page of this drive to load as given (a memory's search, Memories.kt)

/** Shell: the E2EE gallery (served by the authorizer) in a WebView — one UI for every OS.
 *  WebView has no WebAuthn: the DriveShell bridge delegates the ceremony to
 *  CredentialManager (same WebAuthn JSON); protocol, envelopes and crypto stay
 *  in the page (drive.js). Crypto needs a secure context → http://localhost. */
class ExplorerActivity : Activity() {
    private lateinit var web: WebView
    private var filePicker: ValueCallback<Array<Uri>>? = null
    private var pendingList: String? = null
    private var pendingDelete: Pair<String, Int>? = null
    private val bridge = Bridge()
    val files = FilesBridge(this) { cb, ok, err -> bridge.done(cb, ok, err) }


    inner class Bridge {
        private val storeConns = java.util.concurrent.ConcurrentHashMap<String, java.net.HttpURLConnection>()
        private val storeCancel = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
        private val credMan by lazy { CredentialManager.create(this@ExplorerActivity) }

        fun done(cbId: String, ok: String?, err: String?) = runOnUiThread {
            val okJs = if (ok == null) "null" else JSONObject.quote(ok)
            val errJs = if (err == null) "null" else JSONObject.quote(err)
            web.evaluateJavascript("window.__driveNativeDone(${JSONObject.quote(cbId)}, $okJs, $errJs)", null)
        }

        @JavascriptInterface
        fun webauthnCreate(requestJson: String, cbId: String) {
            credMan.createCredentialAsync(this@ExplorerActivity, CreatePublicKeyCredentialRequest(requestJson),
                CancellationSignal(), mainExecutor,
                object : CredentialManagerCallback<androidx.credentials.CreateCredentialResponse, CreateCredentialException> {
                    override fun onResult(result: androidx.credentials.CreateCredentialResponse) =
                        done(cbId, (result as CreatePublicKeyCredentialResponse).registrationResponseJson, null)
                    override fun onError(e: CreateCredentialException) = done(cbId, null, e.message ?: e.type)
                })
        }

        @JavascriptInterface
        fun webauthnGet(requestJson: String, cbId: String) {
            credMan.getCredentialAsync(this@ExplorerActivity,
                GetCredentialRequest(listOf(GetPublicKeyCredentialOption(requestJson)), preferImmediatelyAvailableCredentials = true),
                CancellationSignal(), mainExecutor,
                object : CredentialManagerCallback<GetCredentialResponse, GetCredentialException> {
                    override fun onResult(result: GetCredentialResponse) {
                        val cred = result.credential
                        if (cred is PublicKeyCredential) done(cbId, cred.authenticationResponseJson, null)
                        else done(cbId, null, "unexpected credential: ${cred.type}")
                    }
                    override fun onError(e: GetCredentialException) = done(cbId, null, e.message ?: e.type)
                })
        }
        @JavascriptInterface
        fun filesOp(op: String, payload: String, cbId: String) = files.filesOp(op, payload, cbId)


        // ---- photos bridge: OS lists/reads/deletes; the page encrypts/uploads/journals. ----
        // Responses = JSON values (the page handler parses).
        @JavascriptInterface
        fun photosList(payload: String, cbId: String) {
            val read = if (Build.VERSION.SDK_INT >= 33) arrayOf("android.permission.READ_MEDIA_IMAGES", "android.permission.READ_MEDIA_VIDEO")
            else arrayOf("android.permission.READ_EXTERNAL_STORAGE")
            // Where each photo was taken comes with it (BackupJob.original): asked beside the photos, never required.
            val perm = if (Build.VERSION.SDK_INT >= 29) read + "android.permission.ACCESS_MEDIA_LOCATION" else read
            if (perm.any { checkSelfPermission(it) != android.content.pm.PackageManager.PERMISSION_GRANTED }) {
                pendingList = cbId
                runOnUiThread { requestPermissions(perm, 3) }
                return
            }
            listNow(cbId)
        }

        fun listNow(cbId: String) = Thread {
            try {
                val arr = org.json.JSONArray()
                // Camera roll = DCIM/ + Pictures/ (emulator camera lands in Pictures/).
                val selection = if (Build.VERSION.SDK_INT >= 29)
                    "${android.provider.MediaStore.MediaColumns.RELATIVE_PATH} LIKE 'DCIM/%' OR ${android.provider.MediaStore.MediaColumns.RELATIVE_PATH} LIKE 'Pictures/%'"
                else "${android.provider.MediaStore.MediaColumns.DATA} LIKE '%/DCIM/%' OR ${android.provider.MediaStore.MediaColumns.DATA} LIKE '%/Pictures/%'"
                for (base in listOf(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI, android.provider.MediaStore.Video.Media.EXTERNAL_CONTENT_URI)) {
                    contentResolver.query(base, arrayOf(
                        android.provider.MediaStore.MediaColumns._ID, android.provider.MediaStore.MediaColumns.DISPLAY_NAME,
                        android.provider.MediaStore.MediaColumns.SIZE, android.provider.MediaStore.MediaColumns.DATE_TAKEN, android.provider.MediaStore.MediaColumns.DATE_ADDED,
                    ), selection, null, null)?.use { c ->
                        while (c.moveToNext()) {
                            val size = c.getLong(2)
                            if (size < 0) continue
                            val taken = c.getLong(3).takeIf { it > 0 } ?: (c.getLong(4) * 1000)
                            arr.put(JSONObject()
                                .put("id", "${if (base == android.provider.MediaStore.Video.Media.EXTERNAL_CONTENT_URI) "v" else "i"}${c.getLong(0)}")
                                .put("name", c.getString(1)).put("size", size).put("mtime", taken))
                        }
                    }
                }
                done(cbId, arr.toString(), null)
            } catch (e: Exception) { done(cbId, null, e.message ?: "listing failed") }
        }.start()

        @JavascriptInterface
        fun photosRead(payload: String, cbId: String) = Thread {
            try {
                val o = JSONObject(payload)
                val uri = mediaUri(o.getString("id"))
                val offset = o.optLong("offset", 0)
                val length = o.optInt("length", -1)
                val bytes = contentResolver.openInputStream(BackupJob.original(this@ExplorerActivity, uri))!!.use { inn ->
                    inn.skip(offset)
                    if (length < 0) inn.readBytes() else DriveCrypto.readN(inn, length)
                }
                val b64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
                done(cbId, JSONObject.quote(b64), null)
            } catch (e: Exception) { done(cbId, null, e.message ?: "read failed") }
        }.start()

        // The original into a cache file, as iOS does: the page seals it by ranges (filesRead), nothing large crosses the bridge.
        @JavascriptInterface
        fun photosExport(payload: String, cbId: String) = Thread {
            val f = java.io.File.createTempFile("drv-ph-", null, cacheDir)
            try {
                val uri = mediaUri(JSONObject(payload).getString("id"))
                contentResolver.openInputStream(BackupJob.original(this@ExplorerActivity, uri))!!.use { inn -> f.outputStream().use { inn.copyTo(it) } }
                done(cbId, JSONObject().put("id", f.name).put("path", f.path).put("size", f.length()).toString(), null)
            } catch (e: Exception) { f.delete(); done(cbId, null, e.message ?: "export failed") }
        }.start()

        @JavascriptInterface
        fun photosDelete(payload: String, cbId: String) {
            try {
                val ids = JSONObject(payload).getJSONArray("ids")
                val uris = (0 until ids.length()).map { mediaUri(ids.getString(it)) }
                pendingDelete = cbId to uris.size
                // SYSTEM confirmation (user sees and approves the delete).
                val pi = android.provider.MediaStore.createDeleteRequest(contentResolver, uris)
                startIntentSenderForResult(pi.intentSender, 2, null, 0, 0, 0)
            } catch (e: Exception) { done(cbId, null, e.message ?: "delete failed") }
        }

        @JavascriptInterface
        fun store(payload: String, cbId: String) {
            val o = JSONObject(payload)
            if (o.optString("method") == "CANCEL") {
                storeCancel.add(cbId)
                storeConns.remove(cbId)?.disconnect()
                return
            }
            Thread {
                var conn: java.net.HttpURLConnection? = null
                try {
                    val method = o.getString("method")
                    val path = o.getString("path").trimStart('/')
                    val base = o.getString("url").trimEnd('/')
                    val segs = if (path.isEmpty()) "" else path.split("/").joinToString("/") { android.net.Uri.encode(it) }
                    val url = java.net.URL(if (segs.isEmpty()) base else "$base/$segs")
                    if (cbId in storeCancel) return@Thread
                    val http = (url.openConnection() as java.net.HttpURLConnection).apply {
                        connectTimeout = 30_000
                        readTimeout = 120_000
                        setRequestProperty("Authorization", "Basic " + android.util.Base64.encodeToString(
                            "${o.getString("user")}:${o.getString("pass")}".toByteArray(), android.util.Base64.NO_WRAP))
                        instanceFollowRedirects = false
                        if (method == "LIST") {
                            try { requestMethod = "PROPFIND" }
                            catch (_: Exception) {
                                val f = java.net.HttpURLConnection::class.java.getDeclaredField("method")
                                f.isAccessible = true
                                f.set(this, "PROPFIND")
                            }
                            setRequestProperty("Depth", "infinity")
                            setRequestProperty("Content-Type", "application/xml")
                            doOutput = true
                        } else {
                            requestMethod = method
                            if (method == "PUT") {
                                doOutput = true
                                setRequestProperty("Content-Type", "application/octet-stream")
                            } else if (method == "GET") {
                                val range = o.optJSONObject("range")
                                if (range != null) {
                                    val from = range.getLong("from")
                                    val to = range.getLong("to")
                                    if (from < to) setRequestProperty("Range", "bytes=$from-${to - 1}")
                                }
                            }
                        }
                    }
                    conn = http
                    storeConns[cbId] = http
                    if (cbId in storeCancel) return@Thread
                    if (method == "LIST") {
                        http.outputStream.use { it.write("<?xml version=\"1.0\"?><propfind xmlns=\"DAV:\"><prop><getcontentlength/><getlastmodified/><resourcetype/></prop></propfind>".toByteArray()) }
                    } else if (method == "PUT" && o.has("body") && !o.isNull("body")) {
                        val bytes = android.util.Base64.decode(o.getString("body"), android.util.Base64.DEFAULT)
                        http.outputStream.use { it.write(bytes) }
                    }
                    val status = http.responseCode
                    if (cbId in storeCancel) return@Thread
                    val result = JSONObject().put("status", status)
                    val ranged = method == "GET" && o.optJSONObject("range") != null
                    if (method == "GET") {
                        http.getHeaderField("Content-Range")?.let { result.put("contentRange", it) }
                        if ((!ranged && status in 200..299) || status == 206) {
                            val bytes = http.inputStream.use { it.readBytes() }
                            result.put("body", android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP))
                        }
                    }
                    if (method == "LIST" && status in 200..299) {
                        val xml = http.inputStream.use { it.readBytes().toString(Charsets.UTF_8) }
                        result.put("entries", parsePropfind(xml, base))
                    }
                    if (cbId in storeCancel) return@Thread
                    done(cbId, result.toString(), null)
                } catch (e: Exception) {
                    if (cbId in storeCancel) return@Thread
                    done(cbId, null, e.message ?: "store failed")
                } finally {
                    storeConns.remove(cbId)
                    storeCancel.remove(cbId)
                    try { conn?.disconnect() } catch (_: Exception) {}
                }
            }.start()
        }

        private fun parsePropfind(xml: String, base: String): org.json.JSONArray {
            val root = try { java.net.URL(base).path.trim('/') } catch (_: Exception) { "" }
            val arr = org.json.JSONArray()
            for (block in xml.split(Regex("(?i)<[\\w.-]*:?response[\\s>]"))) {
                if (Regex("(?i)<[\\w.-]*:?collection\\b").containsMatchIn(block)) continue
                val href = Regex("(?i)<[\\w.-]*:?href[^>]*>([^<]+)").find(block)?.groupValues?.get(1) ?: continue
                var path = java.net.URLDecoder.decode(href.replace(Regex("^https?://[^/]+"), ""), "UTF-8").trim('/')
                if (root.isNotEmpty() && path.startsWith(root)) path = path.removePrefix(root).trim('/')
                if (path.isEmpty()) continue
                val size = Regex("(?i)<[\\w.-]*:?getcontentlength[^>]*>([^<]+)").find(block)?.groupValues?.get(1)?.toLongOrNull() ?: 0L
                arr.put(JSONObject().put("path", "/$path").put("size", size).put("mtime", 0))
            }
            return arr
        }

        private fun mediaUri(id: String): Uri {
            val base = if (id.startsWith("v")) android.provider.MediaStore.Video.Media.EXTERNAL_CONTENT_URI else android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            return android.content.ContentUris.withAppendedId(base, id.drop(1).toLong())
        }
    }

    // The drive to open: the last past.app/<handle> link this device received (a claim link first of
    // all), else DEFAULT_URL — the cookie's drive, or the public demo. The link is loaded as given so a
    // claim sets its cookie; a second link while running (onNewIntent) switches drives the same way.
    // The manifest cannot exclude paths (no negative pattern), so a past.app link that is not a drive —
    // a share page, the site, the demo — is handed to the browser; BROWSER = handled, nothing to load.
    private fun adopt(intent: Intent?): String? {
        val link = intent?.data ?: return null
        if (link.scheme != "https" || link.host != "past.app") return null
        val handle = link.pathSegments.firstOrNull()
        if (handle == null || handle in NOT_A_DRIVE || !Regex("^[a-z0-9][a-z0-9-]{0,31}$").matches(handle)) {
            startActivity(Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_BROWSER).setData(link))
            return BROWSER
        }
        getSharedPreferences("drive", Context.MODE_PRIVATE).edit().putString("url", "https://past.app/$handle").apply()
        return link.toString()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        adopt(intent)?.let { if (it != BROWSER) web.loadUrl(it) }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val link = intent.getStringExtra(OPEN) ?: adopt(intent)
        if (link == BROWSER) { finish(); return }
        val base = getSharedPreferences("drive", Context.MODE_PRIVATE).getString("url", DEFAULT_URL)!!.trimEnd('/')
        web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.setSupportZoom(false)
        web.settings.builtInZoomControls = false
        web.settings.displayZoomControls = false
        web.settings.userAgentString += " DriveShell"
        web.addJavascriptInterface(bridge, "DriveShell")
        // The bridge (photos, files, fetch) is for the drive's pages only: a main-frame navigation to any other host,
        // Stripe's billing portal or a link in a note, opens in the browser instead, as iOS does with WKAppBoundDomains.
        val home = android.net.Uri.parse(base).host
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: android.webkit.WebResourceRequest): Boolean {
                val host = request.url.host ?: return false
                if (!request.isForMainFrame || host == home || host == "past.app" || host.endsWith(".past.app")) return false
                startActivity(Intent(Intent.ACTION_VIEW, request.url))
                return true
            }
            // The renderer died (killed for memory, or crashed): left alone, the app goes with it. The line is what the
            // page's crash report sends at the next open; a new activity brings a new WebView.
            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                Diag.note(this@ExplorerActivity, "webcontent gone didCrash=${detail.didCrash()} priority=${detail.rendererPriorityAtExit()}")
                (view.parent as? android.view.ViewGroup)?.removeView(view)
                recreate()
                return true
            }
        }
        // DevTools would read the master key out of the page's memory: never outside debug.
        if (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) WebView.setWebContentsDebuggingEnabled(true)
        // targetSdk 35: edge-to-edge is mandatory — otherwise the page goes UNDER the status bar.
        // WebView IGNORES its own padding: the CONTAINER takes the top inset
        // (mirror of iOS: notch respected, immersive bottom). Background matches the page.
        val night = (resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) == android.content.res.Configuration.UI_MODE_NIGHT_YES
        // API 29+ contrast scrim tints the bars away from --bg; 35 ignores statusBarColor.
        if (Build.VERSION.SDK_INT >= 29) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        val bg = if (night) 0xFF0C0C0B.toInt() else 0xFFEFECE6.toInt()
        window.statusBarColor = bg
        window.navigationBarColor = bg
        val root = android.widget.FrameLayout(this)
        root.setBackgroundColor(bg)
        web.setBackgroundColor(bg)
        root.addView(web)
        // Edge-to-edge is enforced from Android 15 (targetSdk 35): the WebView sits between the status and the
        // navigation bars, so the page's footer rests on the nav bar, never under it (the WebView's env() reports 0).
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(androidx.core.view.WindowInsetsCompat.Type.statusBars() or androidx.core.view.WindowInsetsCompat.Type.navigationBars())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        web.webChromeClient = object : WebChromeClient() {
            // web alert/confirm/prompt -> native dialogs (otherwise WebView swallows them).
            override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult): Boolean {
                AlertDialog.Builder(this@ExplorerActivity).setMessage(message)
                    .setPositiveButton("OK") { _, _ -> result.confirm() }
                    .setOnCancelListener { result.cancel() }.show()
                return true
            }
            override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult): Boolean {
                AlertDialog.Builder(this@ExplorerActivity).setMessage(message)
                    .setPositiveButton("OK") { _, _ -> result.confirm() }
                    .setNegativeButton("Annuler") { _, _ -> result.cancel() }
                    .setOnCancelListener { result.cancel() }.show()
                return true
            }
            override fun onJsPrompt(view: WebView?, url: String?, message: String?, defaultValue: String?, result: JsPromptResult): Boolean {
                val input = EditText(this@ExplorerActivity).apply { setText(defaultValue ?: "") }
                AlertDialog.Builder(this@ExplorerActivity).setTitle(message).setView(input)
                    .setPositiveButton("OK") { _, _ -> result.confirm(input.text.toString()) }
                    .setNegativeButton("Annuler") { _, _ -> result.cancel() }
                    .setOnCancelListener { result.cancel() }.show()
                return true
            }
            // Gallery ➕ (file input): without this WebView ignores the click.
            override fun onShowFileChooser(view: WebView?, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                filePicker?.onReceiveValue(null)
                filePicker = callback
                startActivityForResult(params.createIntent().apply { putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true) }, 1)
                return true
            }
        }
        // The timeline rail hugs the right edge where the system back gesture lives;
        // exclude that strip so rail drags reach the page (system caps this at 200dp).
        if (Build.VERSION.SDK_INT >= 29) web.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
            val rail = (56 * resources.displayMetrics.density).toInt()
            v.systemGestureExclusionRects = listOf(Rect(v.width - rail, 0, v.width, v.height))
        }
        setContentView(root)
        web.loadUrl(link ?: (base + "/"))
        BackupJob.schedule(this)
        Import.schedule(this) // a plan the service left unfinished
        Memories.schedule(this)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        when (requestCode) {
            1 -> {
                val uris = when {
                    data?.clipData != null -> Array(data.clipData!!.itemCount) { data.clipData!!.getItemAt(it).uri }
                    data?.data != null -> arrayOf(data.data!!)
                    else -> null
                }
                filePicker?.onReceiveValue(uris)
                filePicker = null
            }
            2 -> {
                // Return from the system delete confirmation.
                val (cbId, count) = pendingDelete ?: return
                pendingDelete = null
                if (resultCode == RESULT_OK) bridge.done(cbId, "{\"deleted\":$count}", null)
                else bridge.done(cbId, null, "delete denied")
            }
            4 -> files.onTreePicked(if (resultCode == RESULT_OK) data?.data else null)
            5 -> files.onZipsPicked(if (resultCode == RESULT_OK) data else null)
            else -> super.onActivityResult(requestCode, resultCode, data)
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != 3) return
        val cbId = pendingList ?: return
        pendingList = null
        val photos = permissions.indices.filter { permissions[it] != "android.permission.ACCESS_MEDIA_LOCATION" }
        if (photos.all { grantResults[it] == android.content.pm.PackageManager.PERMISSION_GRANTED }) bridge.listNow(cbId)
        else bridge.done(cbId, null, "photos access denied")
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (web.canGoBack()) web.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        web.destroy()
        super.onDestroy()
    }
}
