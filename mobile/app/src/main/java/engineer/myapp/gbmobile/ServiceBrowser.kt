package engineer.myapp.gbmobile

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.PixelFormat
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * THE CLUSTER'S BROWSER ON THIS PHONE, OWNED BY THE SERVICE — NOT BY THE SCREEN.
 *
 * The ring used the app's own WebView, which lives and dies with the Activity: swiped away there was no
 * browser at all, and reopened in the background it was never laid out (innerWidth 0, measured
 * 2026-10-31), so pages loaded but could not be read or clicked. This WebView sits in its own window,
 * held by GbService through "Display over other apps": fully transparent, never touchable, always the
 * size of the screen. It exists whatever the app is doing — open, in the background, swiped away, locked.
 *
 * It answers the same commands with the same shapes as MainActivity.runDeviceCommand, so the cluster
 * cannot tell which one ran them. Logged-in profiles still run in the app (their cookies live there).
 */
class ServiceBrowser(private val ctx: Context) {
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var web: WebView? = null            // the browser of the profile the current command names
    private val webs = HashMap<String, WebView>()          // one invisible browser per profile, created on first use
    @Volatile private var loadLatch: CountDownLatch? = null
    /** The address the browser last STARTED loading (onPageStarted), so a navigate can tell a new page from the old one. */
    @Volatile private var startedUrl: String = ""
    private val gbJs: String by lazy { try { ctx.assets.open("gb.js").bufferedReader().use { it.readText() } } catch (e: Exception) { "" } }

    /*
     * WHAT THE PAGE SAID. Measured 2026-11-19 (Product Hunt on the SM-F926B): a submit that "did nothing" could
     * only be debugged with a test page that logged its own events, because no tool showed the page's console
     * or its failed requests. WebView hands both to the app natively (no script in the page that a site could
     * notice), so each browser keeps the last ones and /v1/console returns them.
     */
    private val consoleLog = java.util.concurrent.ConcurrentHashMap<WebView, java.util.ArrayDeque<JSONObject>>()
    private fun note(w: WebView, o: JSONObject) {
        val q = consoleLog.getOrPut(w) { java.util.ArrayDeque() }
        synchronized(q) { q.addLast(o.put("t", System.currentTimeMillis())); while (q.size > 300) q.removeFirst() }
    }

    init { live = this }

    companion object {
        /** The service's browser, for the app's "Claude's browser" menu item (null until the ring first used it). */
        @Volatile var live: ServiceBrowser? = null
        val PATHS = setOf("/v1/navigate", "/v1/info", "/v1/content", "/v1/analyze", "/v1/perceive", "/v1/click",
            "/v1/click_text", "/v1/type", "/v1/key", "/v1/scroll", "/v1/screenshot", "/v1/eval", "/v1/console",
            "/v1/file_chooser", "/v1/file_chunk", "/v1/file_pick", "/v1/file_cancel", "/v1/release")
    }

    /*
     * THE PICKER THE PAGE OPENS ITSELF (2026-12-01). Facebook's composer takes a video only from the picker its
     * own "Video" tap opens; a file set on its input from the page arrived and was never shown. Without this a
     * page's picker went nowhere (no onShowFileChooser). Now the tap's picker is held here, the cluster sends the
     * kept file in pieces (/v1/file_chunk, to a file in the app's cache) and /v1/file_pick hands it to the picker
     * as Android's own picker would. /v1/file_chooser says whether one is open; /v1/file_cancel closes it.
     */
    @Volatile private var chooser: android.webkit.ValueCallback<Array<android.net.Uri>>? = null
    @Volatile private var chooserAccept: String = ""
    private val upDir by lazy { java.io.File(ctx.cacheDir, "gb-upload").apply { mkdirs() } }
    private val upPart get() = java.io.File(upDir, "part")

    private fun fileChooser(): String = JSONObject().put("open", chooser != null).put("accept", chooserAccept).toString()
    private fun fileChunk(b64: String, first: Boolean): String {
        if (first) { upDir.listFiles()?.forEach { it.delete() } }
        val bytes = android.util.Base64.decode(b64, android.util.Base64.DEFAULT)
        java.io.FileOutputStream(upPart, !first).use { it.write(bytes) }
        return JSONObject().put("bytes", upPart.length()).toString()
    }
    private fun filePick(name: String, mime: String): String {
        val cb = chooser ?: return "{\"error\":\"no file picker is open on the page\"}"
        if (!upPart.exists() || upPart.length() == 0L) return "{\"error\":\"no file was sent\"}"
        val safe = name.replace(Regex("[^\\w .-]+"), "_").take(80).ifBlank { "upload" }
        val f = java.io.File(upDir, safe); f.delete()
        if (!upPart.renameTo(f)) return "{\"error\":\"the file could not be kept on the phone\"}"
        chooser = null; chooserAccept = ""
        onMain(5) { cb.onReceiveValue(arrayOf(android.net.Uri.fromFile(f))) }
        return JSONObject().put("picked", true).put("bytes", f.length()).put("name", safe).put("mime", mime).toString()
    }
    private fun fileCancel(): String {
        val cb = chooser; chooser = null; chooserAccept = ""
        if (cb != null) onMain(5) { cb.onReceiveValue(null) }
        return JSONObject().put("open", false).toString()
    }

    private fun onMain(timeoutS: Long = 10, block: () -> Unit) {
        // already on the main thread (Hide, the Back key): run it here — waiting for a post to it would block it
        if (Looper.myLooper() == Looper.getMainLooper()) { try { block() } catch (e: Exception) {}; return }
        val l = CountDownLatch(1)
        main.post { try { block() } catch (e: Exception) {} finally { l.countDown() } }
        l.await(timeoutS, TimeUnit.SECONDS)
    }

    /*
     * THE PROFILE THE CALLER CHOSE, AS THE APP KNOWS IT. A session is opened in a profile ("default" = the
     * owner's main one, signed in with their Google account; "p_linkedin" and so on hold other logins), and
     * every command carries it. Each profile gets its own invisible browser on the app's own ProfileStore
     * profile of that name — the same cookies, logins and trust as that profile in the Ghost Browser app.
     * (A jar of its own made this browser a stranger to every shop: AliExpress answered its product clicks
     * with a human check the owner never saw in the app, measured 2026-10-31.)
     * False when the owner has not granted "Display over other apps".
     */
    fun ensure(profile: String = "default"): Boolean {
        val name = profile.ifBlank { "default" }
        webs[name]?.let { web = it; return true }
        if (Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(ctx)) return false
        var made: WebView? = null
        onMain {
            val w = WebView(ctx)
            if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                try {
                    androidx.webkit.ProfileStore.getInstance().getOrCreateProfile(name)
                    WebViewCompat.setProfile(w, name)
                } catch (e: Exception) { /* the built-in jar */ }
            }
            w.settings.javaScriptEnabled = true
            w.settings.databaseEnabled = true
            w.settings.domStorageEnabled = true
            w.settings.useWideViewPort = true
            w.settings.loadWithOverviewMode = true
            try { CookieManager.getInstance().setAcceptThirdPartyCookies(w, true) } catch (e: Exception) {}
            if (Build.VERSION.SDK_INT >= 26) try { w.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false) } catch (e: Exception) {}
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                try { WebViewCompat.addDocumentStartJavaScript(w, MainActivity.VISIBLE_JS, setOf("*")) } catch (e: Exception) {}
            }
            FrameBridge.attach(w, ctx)   // forms in frames of another site (Google's profile editor) — see FrameBridge
            w.webChromeClient = object : android.webkit.WebChromeClient() {
                /*
                 * A PAGE CANNOT REFUSE TO BE LEFT (owner 2026-12-10, 1.15: "solve this at the source"). A Colab notebook asks
                 * "Leave site?" (beforeunload). Nothing answered it, and a window nobody sees cannot show the question, so
                 * Android counted it as "stay": the next session on that profile was told to open LinkedIn, the load never
                 * started, the cluster waited ("device did not respond in time") and the page was still Colab, with no way
                 * for the owner to close it. In Claude's browser every page change is one somebody asked for, so the answer
                 * is always yes.
                 */
                override fun onJsBeforeUnload(view: WebView?, url: String?, message: String?, result: android.webkit.JsResult?): Boolean {
                    result?.confirm(); return true
                }
                override fun onConsoleMessage(m: android.webkit.ConsoleMessage?): Boolean {
                    if (m != null) note(w, JSONObject().put("kind", "console").put("level", m.messageLevel().name.lowercase())
                        .put("text", (m.message() ?: "").take(800)).put("source", (m.sourceId() ?: "").takeLast(160)).put("line", m.lineNumber()))
                    return true
                }
                /* The page opened a file picker (its own "Video"/"Photo" tap): held, not shown — the cluster hands
                   it the kept file through /v1/file_pick (see fileChooser below). */
                override fun onShowFileChooser(view: WebView?, cb: android.webkit.ValueCallback<Array<android.net.Uri>>?,
                                               params: FileChooserParams?): Boolean {
                    try { chooser?.onReceiveValue(null) } catch (e: Exception) {}
                    chooser = cb
                    chooserAccept = (params?.acceptTypes ?: emptyArray()).filter { it.isNotBlank() }.joinToString(",")
                    return true
                }
            }
            w.webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                    startedUrl = url ?: ""
                    note(w, JSONObject().put("kind", "page").put("url", (url ?: "").take(400)))
                }
                override fun onPageFinished(view: WebView?, url: String?) { loadLatch?.countDown() }
                override fun onReceivedHttpError(view: WebView?, request: android.webkit.WebResourceRequest?, response: android.webkit.WebResourceResponse?) {
                    note(w, JSONObject().put("kind", "http").put("status", response?.statusCode ?: 0)
                        .put("url", (request?.url?.toString() ?: "").take(400)).put("main", request?.isForMainFrame == true))
                }
                override fun onReceivedError(view: WebView?, request: android.webkit.WebResourceRequest?, error: android.webkit.WebResourceError?) {
                    val desc = if (Build.VERSION.SDK_INT >= 23) (error?.description?.toString() ?: "") else ""
                    note(w, JSONObject().put("kind", "network").put("status", 0).put("error", desc.take(200))
                        .put("url", (request?.url?.toString() ?: "").take(400)).put("main", request?.isForMainFrame == true))
                }
                // Shops push their own app (aliexpress://…, intent://…) the moment a page loads; following that
                // replaced the page with "Web page not available" (measured 2026-10-31). Only the web is loaded.
                override fun shouldOverrideUrlLoading(view: WebView?, request: android.webkit.WebResourceRequest?): Boolean {
                    val scheme = request?.url?.scheme?.lowercase() ?: return false
                    return scheme != "http" && scheme != "https"
                }
            }
            val dm = ctx.resources.displayMetrics
            val type = if (Build.VERSION.SDK_INT >= 26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                       else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
            val lp = WindowManager.LayoutParams(dm.widthPixels, dm.heightPixels, type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                    WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT)
            lp.gravity = Gravity.TOP or Gravity.START
            lp.alpha = 0f   // invisible: the owner never sees it, the page still has a full-size layout
            val wmgr = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            wmgr.addView(w, lp)
            // a browser opened while Claude's browser is shown would lie above its bar: put the bar back on top
            bar?.let { b -> try { val blp = b.layoutParams; wmgr.removeViewImmediate(b); wmgr.addView(b, blp) } catch (e: Exception) {} }
            made = w
        }
        val w = made ?: return false
        webs[name] = w; web = w
        return true
    }

    /*
     * CLAUDE'S BROWSER, SHOWN ON REQUEST (owner 2026-12-04: "I can't interact or see what you're doing ... I want a
     * menu item I can click to open the session you work with ... keep the app showing where I worked").
     * Every cluster session runs in one of these invisible windows, so the app (which shows the owner's own last
     * tab) never showed it, and a step only the owner can do (a check, a tap Claude asks for) had no place to
     * happen. Menu → "Claude's browser" now shows THAT window, the same browser Claude keeps driving, with a bar
     * on top: which profile and page, and Hide. Hide (or the phone's Back) makes it invisible again; nothing else
     * in the app changes.
     */
    @Volatile var shownProfile: String? = null; private set
    /** host + start of the path, for the bar: "colab.research.google.com/drive/1kz…" */
    private fun shortUrl(u: String?): String {
        val s = (u ?: "").removePrefix("https://").removePrefix("http://").removePrefix("www.")
        return if (s.length > 42) s.take(41) + "…" else s
    }
    private var bar: android.view.View? = null

    /** The browsers Claude has on this phone: profile, address, title (main-thread read). */
    fun sessions(): List<Triple<String, String, String>> {
        val out = ArrayList<Triple<String, String, String>>()
        onMain(3) { for ((p, w) in webs) out.add(Triple(p, w.url ?: "", w.title ?: "")) }
        return out
    }

    fun show(profile: String): Boolean {
        val w = webs[profile] ?: return false
        if (shownProfile != null && shownProfile != profile) hide()
        onMain {
            val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            val dm = ctx.resources.displayMetrics
            val barH = (56 * dm.density).toInt()
            val lp = w.layoutParams as WindowManager.LayoutParams
            lp.flags = WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
            lp.alpha = 1f; lp.y = barH; lp.height = dm.heightPixels - barH
            wm.updateViewLayout(w, lp)
            w.isFocusableInTouchMode = true; w.requestFocus()
            w.setOnKeyListener { _, code, ev -> if (code == android.view.KeyEvent.KEYCODE_BACK && ev.action == android.view.KeyEvent.ACTION_UP) { hide(); true } else false }
            /*
             * HIDE STAYS ON SCREEN (owner 2026-12-04, 1.13): with a long Colab address the label pushed the Hide button
             * out of the bar. Now the button has a fixed place at the right edge, and the address is one line, cut
             * with "…" in the space left of it.
             */
            val btnW = (96 * dm.density).toInt()
            val row = android.widget.FrameLayout(ctx).apply { setBackgroundColor(0xFF0D1117.toInt()) }
            val label = android.widget.TextView(ctx).apply {
                setTextColor(0xFFE6EDF3.toInt()); textSize = 13f; maxLines = 2
                ellipsize = android.text.TextUtils.TruncateAt.END
                text = "Claude's browser · $profile\n${shortUrl(w.url)}"
            }
            row.addView(label, android.widget.FrameLayout.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER_VERTICAL or Gravity.START).apply { leftMargin = (14 * dm.density).toInt(); rightMargin = btnW * 2 + (12 * dm.density).toInt() })
            val hideBtn = android.widget.Button(ctx).apply {
                text = "Hide"; setTextColor(0xFF04130A.toInt()); setBackgroundColor(0xFF3FB950.toInt())
                setOnClickListener { hide() }
            }
            row.addView(hideBtn, android.widget.FrameLayout.LayoutParams(btnW, android.view.ViewGroup.LayoutParams.MATCH_PARENT, Gravity.END))
            /* CLOSE PAGE (owner 2026-12-10, 1.15: "I don't have any way to close it"): Hide only made the view invisible, the
               page stayed open behind it. This empties the page of this profile; its logins stay. */
            val closeBtn = android.widget.Button(ctx).apply {
                text = "Close page"; textSize = 12f; setTextColor(0xFFE6EDF3.toInt()); setBackgroundColor(0xFF30363D.toInt())
                setOnClickListener { closePage(profile) }
            }
            row.addView(closeBtn, android.widget.FrameLayout.LayoutParams(btnW, android.view.ViewGroup.LayoutParams.MATCH_PARENT, Gravity.END).apply { rightMargin = btnW })
            val type = if (Build.VERSION.SDK_INT >= 26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                       else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
            val blp = WindowManager.LayoutParams(dm.widthPixels, barH, type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS, PixelFormat.OPAQUE)
            blp.gravity = Gravity.TOP or Gravity.START
            try { bar?.let { wm.removeView(it) } } catch (e: Exception) {}
            wm.addView(row, blp); bar = row
            // the address follows the page while Claude keeps working
            label.postDelayed(object : Runnable { override fun run() {
                if (shownProfile != profile) return
                label.text = "Claude's browser · $profile\n${shortUrl(w.url)}"; label.postDelayed(this, 1500)
            } }, 1500)
        }
        shownProfile = profile
        return true
    }

    /*
     * HIDE ALWAYS HIDES (owner 2026-12-04, app 1.12: "the Claude view can't close or hide, it stays on the home
     * screen when I open it from the notifications"). 1.12 hid only the one profile it remembered and returned
     * early when it remembered none, so a view whose state was lost stayed on screen with no way out. Now every
     * browser of this service is made invisible and untouchable again and the bar is removed, whatever is
     * remembered; the notification button toggles, so there is always a second way out.
     */
    fun hide() {
        shownProfile = null
        onMain {
            val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            val dm = ctx.resources.displayMetrics
            try { bar?.let { wm.removeViewImmediate(it) } } catch (e: Exception) {}
            bar = null
            for (w in webs.values) {
                try {
                    val lp = w.layoutParams as WindowManager.LayoutParams
                    lp.flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                        WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                    lp.alpha = 0f; lp.y = 0; lp.height = dm.heightPixels
                    wm.updateViewLayout(w, lp)
                    w.setOnKeyListener(null)
                } catch (e: Exception) {}
            }
        }
    }

    /** The notification button: shown → hide; hidden → show the page Claude has open. False when there is none. */
    fun toggle(): Boolean {
        if (shownProfile != null || bar != null) { hide(); return true }
        val first = sessions().firstOrNull { it.second.isNotBlank() && it.second != "about:blank" } ?: return false
        return show(first.first)
    }

    fun close() {
        hide()
        val all = webs.values.toList(); webs.clear(); web = null
        main.post {
            for (w in all) {
                try { (ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager).removeView(w) } catch (e: Exception) {}
                try { w.destroy() } catch (e: Exception) {}
            }
        }
    }

    private fun evalJs(script: String, timeoutS: Long = 20): String {
        val w = web ?: return "null"
        val l = CountDownLatch(1); val out = arrayOfNulls<String>(1)
        main.post { try { w.evaluateJavascript(script) { v -> out[0] = v; l.countDown() } } catch (e: Exception) { l.countDown() } }
        l.await(timeoutS, TimeUnit.SECONDS)
        return out[0] ?: "null"
    }
    private fun evalGb(expr: String) = evalJs(gbJs + "\n" + expr)
    private val ops = FrameOps({ web }, { evalGb(it) }, { tap(it) })

    private fun waitSettle(maxMs: Long) {
        val deadline = System.currentTimeMillis() + maxMs
        while (System.currentTimeMillis() < deadline) {
            if (evalGb("window.__gb.ready()").contains("true")) { Thread.sleep(250); return }
            Thread.sleep(350)
        }
    }

    private fun currentUrl(): String {
        val h = arrayOfNulls<String>(1); onMain(3) { h[0] = web?.url }
        return h[0] ?: ""
    }

    /*
     * A CLOSED SESSION LETS GO OF ITS PAGE (1.15). A profile's browser lives on between sessions, so the page of a
     * session that was closed stayed open in it for days: it kept running (a Colab runtime, a chat that polls) and
     * was the first thing the next session on that profile met. The cluster now sends /v1/release when the last
     * session on a profile closes: the browser goes to an empty page. Its logins stay (they are the profile's).
     */
    private fun release(): String {
        val l = CountDownLatch(1)
        main.post { try { web?.stopLoading(); web?.loadUrl("about:blank") } catch (e: Exception) {} finally { l.countDown() } }
        l.await(3, TimeUnit.SECONDS)
        return "{\"released\":true}"
    }

    /** The owner's own way out (the Close page button in Claude's browser): that profile's page is emptied and the view hidden. */
    fun closePage(profile: String) {
        val w = webs[profile]
        main.post { try { w?.stopLoading(); w?.loadUrl("about:blank") } catch (e: Exception) {} }
        hide()
    }

    /*
     * A NAVIGATE THAT ANSWERS WITH THE PAGE IT WAS ASKED FOR. Measured 2026-11-19: the first navigate of a new
     * session answered with the previous session's page (Product Hunt) and the requested app never got a
     * request. A profile's browser lives on between sessions, so its old page counted as loaded (a late
     * onPageFinished, a settled page). Now the load must have STARTED (onPageStarted) before the wait counts,
     * and a load that never starts is asked for once more.
     */
    private fun navigate(url: String): String {
        var u = url.trim(); if (u.isEmpty()) return currentUrl()
        if (!u.startsWith("http")) u = "https://$u"
        for (attempt in 0..1) {
            startedUrl = ""
            val l = CountDownLatch(1); loadLatch = l
            main.post { web?.loadUrl(u) }
            val until = System.currentTimeMillis() + 8000
            while (startedUrl.isEmpty() && System.currentTimeMillis() < until) Thread.sleep(100)
            if (startedUrl.isEmpty() && attempt == 0) continue   // the load never started: ask once more
            l.await(25, TimeUnit.SECONDS); Thread.sleep(400)
            waitSettle(6000)
            break
        }
        return currentUrl()
    }

    /** The page's console lines and failed requests after [since] (ms), oldest first. */
    private fun console(since: Long): String {
        val w = web ?: return "{\"entries\":[]}"
        val q = consoleLog[w] ?: return JSONObject().put("entries", org.json.JSONArray()).put("native", true).toString()
        val out = org.json.JSONArray()
        synchronized(q) { for (o in q) if (o.optLong("t") > since) out.put(o) }
        return JSONObject().put("entries", out).put("native", true).toString()
    }

    /** A real tap (trusted input) at an element's centre, mapped from CSS px to the view's px. */
    private fun tap(coordsJson: String): String {
        val c = try { JSONObject(if (coordsJson.startsWith("\"")) JSONObject("{\"v\":$coordsJson}").getString("v") else coordsJson) } catch (e: Exception) { return "{\"error\":\"badcoords\"}" }
        if (c.has("err")) return "{\"error\":" + JSONObject.quote(c.optString("err")) + "}"
        val w = web ?: return "{\"error\":\"no browser\"}"
        val iw = c.optDouble("iw", 0.0); val ih = c.optDouble("ih", 0.0)
        if (iw <= 0.0 || ih <= 0.0) return "{\"error\":\"nocoords\"}"
        onMain(5) {
            val x = (c.optDouble("x") * w.width / iw).toFloat(); val y = (c.optDouble("y") * w.height / ih).toFloat()
            val t = SystemClock.uptimeMillis()
            val down = MotionEvent.obtain(t, t, MotionEvent.ACTION_DOWN, x, y, 0)
            val up = MotionEvent.obtain(t, t + 60, MotionEvent.ACTION_UP, x, y, 0)
            w.dispatchTouchEvent(down); w.dispatchTouchEvent(up); down.recycle(); up.recycle()
        }
        Thread.sleep(600)
        return "\"ok\""
    }

    private fun screenshot(): String {
        val holder = arrayOfNulls<String>(1)
        onMain(10) {
            val w = web ?: return@onMain
            if (w.width <= 0 || w.height <= 0) return@onMain
            // A full-resolution PNG of the whole screen was too heavy to send back in time (measured): scale
            // to at most 720 px wide and send a JPEG.
            val scale = minOf(1f, 720f / w.width)
            val b = Bitmap.createBitmap((w.width * scale).toInt().coerceAtLeast(1), (w.height * scale).toInt().coerceAtLeast(1), Bitmap.Config.ARGB_8888)
            /* draw() paints the page in page coordinates: without moving the canvas by the scroll offset a
               scrolled page came back blank (measured 2026-11-19, Product Hunt scrolled down: pure white). */
            val canvas = Canvas(b); canvas.scale(scale, scale)
            canvas.translate(-w.scrollX.toFloat(), -w.scrollY.toFloat()); w.draw(canvas)
            val out = java.io.ByteArrayOutputStream()
            b.compress(Bitmap.CompressFormat.JPEG, 72, out); b.recycle()
            holder[0] = android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)
        }
        return if (holder[0] == null) "{\"error\":\"no screenshot\"}" else "{\"jpeg_base64\":\"${holder[0]}\"}"
    }

    /** One ring command. Same paths, same answers as MainActivity.runDeviceCommand. */
    fun run(path: String, body: JSONObject): String = try {
        when (path) {
            "/v1/navigate" -> "{\"url\":" + JSONObject.quote(navigate(body.optString("url"))) + "}"
            "/v1/info" -> evalGb("window.__gb.info()")
            "/v1/content" -> { waitSettle(4000); ops.text() }
            "/v1/analyze" -> ops.analyze()
            "/v1/perceive" -> { waitSettle(6000); "{\"info\":${evalGb("window.__gb.info()")},\"elements\":${ops.analyze()},\"text\":${ops.text()}}" }
            "/v1/click" -> ops.click(body.optInt("index", -1))
            "/v1/click_text" -> ops.clickText(body.optString("text"), body.optInt("nth", 0))
            "/v1/type" -> ops.type(body.optInt("index", -1), body.optString("text"))
            "/v1/key" -> ops.key(body.optString("key"))
            "/v1/scroll" -> ops.scroll(body.optInt("dy", 600))
            "/v1/screenshot" -> screenshot()
            "/v1/eval" -> evalJs(gbJs + "\n(function(){try{return JSON.stringify((" + body.optString("code") + "))}catch(e){return JSON.stringify({error:String(e)})}})()")
            "/v1/console" -> console(body.optLong("since", 0L))
            "/v1/file_chooser" -> fileChooser()
            "/v1/file_chunk" -> fileChunk(body.optString("b64"), body.optBoolean("first", false))
            "/v1/file_pick" -> filePick(body.optString("name"), body.optString("mime"))
            "/v1/file_cancel" -> fileCancel()
            "/v1/release" -> release()
            else -> "{\"error\":\"unsupported\"}"
        }
    } catch (e: Exception) { "{\"error\":" + JSONObject.quote(e.message ?: "failed") + "}" }
}
