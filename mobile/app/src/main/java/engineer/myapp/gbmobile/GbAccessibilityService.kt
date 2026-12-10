package engineer.myapp.gbmobile

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * The hands in other apps (owner 2026-12-02). Android's accessibility service: reads the window of the app in
 * front, taps, types, scrolls, swipes, presses keys and takes screenshots. It does nothing by itself; every
 * action comes from AppCommands, which has already checked the owner's allow list, Stop and the lock screen.
 * Typing into a field never puts its text in the log (only "typed 12 characters"); password fields can be filled.
 */
class GbAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile var instance: GbAccessibilityService? = null
            private set
        private val BACK_WORDS = listOf("navigate up", "back", "terug", "omhoog navigeren", "wstecz", "przejdź wyżej", "nach oben")
    }

    private val changed = Object()
    @Volatile private var lastWindowPkg: String? = null
    /** The elements of the last read, so tap/type/scroll {index} mean what the agent saw. */
    @Volatile private var lastEls: List<AppElement> = emptyList()
    @Volatile private var lastElsPkg: String? = null
    private val shotExec = Executors.newSingleThreadExecutor()
    /** Split / float next to the owner's app, and the shield over the controlled one (AppWindows.kt). */
    val win: AppWindowControl by lazy { AppWindowControl(this) }
    private val mainH = android.os.Handler(android.os.Looper.getMainLooper())
    private val followSoon = Runnable { if (win.session != null) try { win.follow() } catch (e: Exception) {} }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event?.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) event.packageName?.toString()?.let { lastWindowPkg = it }
        if (event?.eventType == AccessibilityEvent.TYPE_WINDOWS_CHANGED && win.session != null) {   // the shield follows its window
            mainH.removeCallbacks(followSoon); mainH.postDelayed(followSoon, 120)
        }
        wakeWaiters()
    }

    fun wakeWaiters() { synchronized(changed) { changed.notifyAll() } }

    override fun onInterrupt() {}

    override fun onUnbind(intent: android.content.Intent?): Boolean { instance = null; try { win.end() } catch (e: Exception) {}; wakeWaiters(); return super.onUnbind(intent) }
    override fun onDestroy() { instance = null; try { win.end() } catch (e: Exception) {}; wakeWaiters(); shotExec.shutdownNow(); super.onDestroy() }

    // ── windows ──────────────────────────────────────────────────────────────────────────────────────
    /**
     * Every window on the screen, the shield and other accessibility overlays left out (they are never the app).
     * With split screen or floating windows these are all the visible windows, focused or not.
     */
    fun allWindows(): List<AccessibilityWindowInfo> {
        val ws = try { windows } catch (e: Exception) { emptyList<AccessibilityWindowInfo>() }
        return ws.filter { it.type != AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY }
    }

    /**
     * The window commands act on: in split or float mode the CONTROLLED app's window (the owner's own app keeps
     * the focus beside it); otherwise the application window in front (focused, else active, else the top one).
     */
    private fun appWindow(): AccessibilityWindowInfo? {
        win.session?.let { s -> win.windowOf(s.pkg)?.let { return it } }
        val ws = allWindows()
        val apps = ws.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
        return apps.firstOrNull { it.isFocused } ?: apps.firstOrNull { it.isActive } ?: apps.maxByOrNull { it.layer }
    }

    private fun appRoot(): AccessibilityNodeInfo? = appWindow()?.root ?: rootInActiveWindow

    fun foregroundPkg(): String? = appRoot()?.packageName?.toString() ?: lastWindowPkg

    fun waitForeground(pkg: String, ms: Long): Boolean {
        val until = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < until) {
            if (foregroundPkg() == pkg) return true
            synchronized(changed) { changed.wait(300) }
        }
        return foregroundPkg() == pkg
    }

    /** The package of the top window at a point; null when it is the app in front's keyboard (that may be tapped). */
    private fun windowPkgAt(x: Int, y: Int): Pair<String?, Int> {
        val r = Rect()
        val ws = allWindows()
        val top = ws.filter { it.getBoundsInScreen(r); r.contains(x, y) }.maxByOrNull { it.layer } ?: return null to -1
        return top.root?.packageName?.toString() to top.type
    }

    /** A system window (the notification shade) over most of the screen: a screenshot would show it. */
    private fun shadeOpen(): Boolean {
        val r = Rect(); val app = Rect()
        appWindow()?.getBoundsInScreen(app)
        val ws = allWindows()
        val appLayer = appWindow()?.layer ?: -1
        return ws.any { w -> w.type == AccessibilityWindowInfo.TYPE_SYSTEM && w.layer > appLayer && w.getBoundsInScreen(r).let { r.height() > app.height() / 2 } }
    }

    // ── the node tree as plain data ──────────────────────────────────────────────────────────────────
    private fun model(n: AccessibilityNodeInfo, depth: Int, budget: IntArray): AppNode {
        budget[0]--
        val r = Rect(); n.getBoundsInScreen(r)
        val kids = ArrayList<AppNode>()
        if (depth < 60) for (i in 0 until n.childCount) {
            if (budget[0] <= 0) break
            val c = try { n.getChild(i) } catch (e: Exception) { null } ?: continue
            kids.add(model(c, depth + 1, budget))
        }
        val rd = try { n.extras?.getCharSequence("AccessibilityNodeInfo.roleDescription")?.toString() } catch (e: Exception) { null }
        val showingHint = Build.VERSION.SDK_INT >= 26 && n.isShowingHintText
        return AppNode(
            className = n.className?.toString() ?: "", text = if (showingHint) null else n.text?.toString(),
            desc = n.contentDescription?.toString(), hint = if (Build.VERSION.SDK_INT >= 26) n.hintText?.toString() else null,
            id = n.viewIdResourceName, roleDescription = rd, clickable = n.isClickable, longClickable = n.isLongClickable,
            editable = n.isEditable, scrollable = n.isScrollable, checkable = n.isCheckable, checked = n.isChecked,
            selected = n.isSelected, enabled = n.isEnabled, focused = n.isFocused, password = n.isPassword,
            visible = n.isVisibleToUser, bounds = intArrayOf(r.left, r.top, r.width(), r.height()), children = kids, ref = n,
        )
    }

    private fun snapshot(max: Int = 300): Triple<String?, AppNode?, List<AppElement>> {
        val root = appRoot() ?: return Triple(null, null, emptyList())
        val m = model(root, 0, intArrayOf(3000))
        return Triple(root.packageName?.toString(), m, AppElements.flatten(m, max))
    }

    private fun json(e: AppElement): JSONObject = JSONObject()
        .put("i", e.i).put("role", e.role).put("text", e.text).put("desc", e.desc).put("hint", e.hint).put("id", e.id)
        .put("clickable", e.clickable).put("longClickable", e.longClickable).put("editable", e.editable).put("scrollable", e.scrollable)
        .put("checked", e.checked ?: JSONObject.NULL).put("selected", e.selected).put("enabled", e.enabled).put("focused", e.focused)
        .put("password", e.password).put("bounds", JSONArray().put(e.bounds[0]).put(e.bounds[1]).put(e.bounds[2]).put(e.bounds[3]))

    private fun err(msg: String, vararg flags: Pair<String, Any>) = JSONObject().put("error", msg).also { o -> flags.forEach { o.put(it.first, it.second) } }

    // ── the commands ─────────────────────────────────────────────────────────────────────────────────
    fun read(max: Int): JSONObject {
        val (pkg, root, els) = snapshot(max)
        lastEls = els; lastElsPkg = pkg
        val arr = JSONArray(); els.forEach { arr.put(json(it)) }
        return JSONObject().put("pkg", pkg).put("label", InstalledApps.label(this, pkg)).put("elements", arr)
            .put("text", AppElements.readingText(root))
    }

    /** Element i of the last read of this app; read now when there was none. */
    private fun element(i: Int): Pair<AppElement?, String?> {
        val pkg = foregroundPkg()
        if (lastElsPkg != pkg || lastEls.isEmpty()) { val (p, _, els) = snapshot(); lastEls = els; lastElsPkg = p }
        val e = lastEls.getOrNull(i - 1) ?: return null to "There is no element $i on the screen; app_read shows the numbers (1..${lastEls.size})."
        val n = e.node.ref as? AccessibilityNodeInfo
        if (n == null || !n.refresh() || !n.isVisibleToUser) return null to "The screen changed since the last app_read; read it again."
        return e to null
    }

    private fun centre(e: AppElement) = (e.bounds[0] + e.bounds[2] / 2) to (e.bounds[1] + e.bounds[3] / 2)

    /** Ghost Browser's own finger: the shield lets it through for the gesture, then swallows the owner's again. */
    private fun gesture(path: Path, ms: Long): Boolean = gestureLong(path, 0, ms)

    fun gestureLong(path: Path, startMs: Long, ms: Long): Boolean {
        val shielded = win.shield.showing
        if (shielded) win.shield.passThrough(true)
        try { return gestureNow(path, startMs, ms) } finally { if (shielded) win.shield.passThrough(false) }
    }

    private fun gestureNow(path: Path, startMs: Long, ms: Long): Boolean {
        val g = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, startMs, ms.coerceIn(1, 10000))).build()
        val done = CountDownLatch(1); var ok = false
        val sent = dispatchGesture(g, object : GestureResultCallback() {
            override fun onCompleted(d: GestureDescription?) { ok = true; done.countDown() }
            override fun onCancelled(d: GestureDescription?) { done.countDown() }
        }, null)
        if (!sent) return false
        done.await(startMs + ms + 3000, TimeUnit.MILLISECONDS)
        return ok
    }

    private fun tapAt(x: Int, y: Int, long: Boolean): Boolean {
        val p = Path().apply { moveTo(x.toFloat(), y.toFloat()) }
        return gesture(p, if (long) 800 else 60)
    }

    /** A point may be tapped when the window there is the allowed app in front, or its keyboard. */
    private fun pointRefusal(x: Int, y: Int, allowed: Set<String>): String? {
        val (pkg, type) = windowPkgAt(x, y)
        if (type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) return null
        if (pkg == null) return "Nothing is at $x,$y on the screen."
        if (pkg == "com.android.systemui") return "A notification or the status bar is over $x,$y right now (the \"controlling\" notification pops up for a few seconds when control starts). Wait a moment and try again."
        val v = AppAllowRules.check(pkg, allowed)
        return if (v == AppAllowRules.Verdict.OK) null else AppAllowRules.refusal(v, InstalledApps.label(this, pkg), pkg) + " (the point $x,$y is on it)"
    }

    fun tap(body: JSONObject, allowed: Set<String>): JSONObject {
        val long = body.optBoolean("long", false)
        val e: AppElement
        if (body.has("index")) {
            val (el, why) = element(body.optInt("index")); e = el ?: return err(why!!, "stale" to true)
        } else if (body.has("text")) {
            val (p, _, els) = snapshot(); lastEls = els; lastElsPkg = p
            e = AppElements.findByText(els, body.optString("text")) ?: return err("Nothing on the screen says \"${body.optString("text").take(60)}\".", "notFound" to true)
        } else if (body.has("x") && body.has("y")) {
            val x = body.optInt("x"); val y = body.optInt("y")
            pointRefusal(x, y, allowed)?.let { return err(it, "notAllowed" to true) }
            val (_, _, els) = snapshot()
            val at = AppElements.atPoint(els, x, y)
            val ok = tapAt(x, y, long)
            return JSONObject().put("ok", ok).put("tapped", JSONObject().put("x", x).put("y", y).put("i", at?.i ?: JSONObject.NULL).put("text", at?.let { it.text.ifBlank { it.desc } } ?: ""))
                .put("_target", AppLogText.target(at?.text, at?.desc, at?.id).ifBlank { "$x,$y" })
        } else return err("Say what to tap: index (from app_read), text, or x and y.", "badRequest" to true)

        val n = e.node.ref as AccessibilityNodeInfo
        val action = if (long) AccessibilityNodeInfo.ACTION_LONG_CLICK else AccessibilityNodeInfo.ACTION_CLICK
        var target: AccessibilityNodeInfo? = n
        while (target != null && !(if (long) target.isLongClickable else target.isClickable)) target = target.parent
        var ok = target?.performAction(action) == true
        var how = "action"
        if (!ok) { val (x, y) = centre(e); pointRefusal(x, y, allowed)?.let { return err(it, "notAllowed" to true) }; ok = tapAt(x, y, long); how = "gesture" }
        return JSONObject().put("ok", ok).put("tapped", JSONObject().put("i", e.i).put("text", e.text.ifBlank { e.desc })).put("via", how)
            .put("_target", AppLogText.target(e.text, e.desc, e.id))
    }

    fun type(body: JSONObject): JSONObject {
        if (!body.has("index")) return err("Say which field to type into: index (from app_read).", "badRequest" to true)
        val (e, why) = element(body.optInt("index")); e ?: return err(why!!, "stale" to true)
        val n = e.node.ref as AccessibilityNodeInfo
        if (!n.isEditable) return err("Element ${e.i} (${e.role} \"${e.text.ifBlank { e.desc }.take(40)}\") is not a text field.", "notEditable" to true)
        val text = body.optString("text", "")
        n.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        val current = if (body.optBoolean("clear", false) || (Build.VERSION.SDK_INT >= 26 && n.isShowingHintText)) "" else (n.text?.toString() ?: "")
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, current + text) }
        val ok = n.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        var submitted = false
        if (ok && body.optBoolean("submit", false)) {
            if (Build.VERSION.SDK_INT >= 30) { n.refresh(); submitted = n.performAction(android.R.id.accessibilityActionImeEnter) }
        }
        val out = JSONObject().put("ok", ok).put("_typed", text.length).put("_target", AppLogText.target(e.hint.ifBlank { null }, e.desc, e.id))
        if (body.optBoolean("submit", false)) out.put("submitted", submitted)
        if (!ok) out.put("error", "The field did not take the text.")
        return out
    }

    private fun screenSignature(): String = snapshot(120).third.joinToString("|") { it.text + "@" + it.bounds[1] }

    fun scroll(body: JSONObject): JSONObject {
        val dir = body.optString("direction", "down").lowercase()
        var node: AccessibilityNodeInfo? = null
        if (body.has("index")) {
            val (e, why) = element(body.optInt("index")); e ?: return err(why!!, "stale" to true)
            node = e.node.ref as AccessibilityNodeInfo
            while (node != null && !node.isScrollable) node = node.parent
        } else {
            val (_, _, els) = snapshot(1000)
            node = els.filter { it.scrollable }.maxByOrNull { it.bounds[2].toLong() * it.bounds[3] }?.node?.ref as? AccessibilityNodeInfo
        }
        val before = screenSignature()
        var acted = false
        if (node != null) {
            val a = when (dir) {
                "up" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP
                "left" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT
                "right" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT
                else -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN
            }
            acted = node.actionList.any { it.id == a.id } && node.performAction(a.id)
            if (!acted) acted = node.performAction(if (dir == "up" || dir == "left") AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD else AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
        }
        if (!acted) {   // no scrollable view said yes: a finger swipe across the middle of the app window
            val r = Rect(); appWindow()?.getBoundsInScreen(r) ?: return err("No app window to scroll.")
            // never through the keyboard: a swipe across it is gesture typing
            val ime = Rect()
            allWindows()
                .firstOrNull { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }?.getBoundsInScreen(ime)
            if (!ime.isEmpty && ime.top > r.top && ime.top < r.bottom) r.bottom = ime.top
            val cx = r.centerX().toFloat(); val cy = r.centerY().toFloat(); val dy = r.height() * 0.3f; val dx = r.width() * 0.3f
            val p = Path()
            when (dir) {
                "up" -> { p.moveTo(cx, cy - dy); p.lineTo(cx, cy + dy) }
                "left" -> { p.moveTo(cx - dx, cy); p.lineTo(cx + dx, cy) }
                "right" -> { p.moveTo(cx + dx, cy); p.lineTo(cx - dx, cy) }
                else -> { p.moveTo(cx, cy + dy); p.lineTo(cx, cy - dy) }
            }
            gesture(p, 350)
        }
        Thread.sleep(450)
        val moved = screenSignature() != before
        return JSONObject().put("ok", true).put("moved", moved).put("_target", dir)
    }

    fun swipe(body: JSONObject, allowed: Set<String>): JSONObject {
        for (k in listOf("x1", "y1", "x2", "y2")) if (!body.has(k)) return err("A swipe needs x1, y1, x2 and y2.", "badRequest" to true)
        val x1 = body.optInt("x1"); val y1 = body.optInt("y1")
        pointRefusal(x1, y1, allowed)?.let { return err(it, "notAllowed" to true) }
        val p = Path().apply { moveTo(x1.toFloat(), y1.toFloat()); lineTo(body.optInt("x2").toFloat(), body.optInt("y2").toFloat()) }
        val ok = gesture(p, body.optLong("ms", 300))
        return JSONObject().put("ok", ok).put("_target", "$x1,$y1 to ${body.optInt("x2")},${body.optInt("y2")}")
    }

    fun key(k: String): JSONObject {
        val ok = when (k) {
            "back" -> {
                // split / float: Android's back goes to the FOCUSED window, which may be the owner's app (Claude);
                // then the controlled app's own back / up button is pressed instead, never her app's back
                val s = win.session
                val w = appWindow()
                if (s != null && s.mode != WinMode.FULL && w != null && !w.isFocused) {
                    val up = snapshot().third.firstOrNull { e ->
                        e.clickable && BACK_WORDS.any { e.desc.equals(it, true) || e.text.equals(it, true) }
                    } ?: return err("${s.label} does not have the focus beside the owner's app, so the phone's back key would go to her app. ${s.label} shows no back button of its own on this screen; tap one of its elements instead (app_read).", "notFocused" to true)
                    return JSONObject().put("ok", (up.node.ref as AccessibilityNodeInfo).performAction(AccessibilityNodeInfo.ACTION_CLICK)).put("via", "the app's own back button")
                }
                performGlobalAction(GLOBAL_ACTION_BACK)
            }
            "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
            "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
            "quick_settings" -> performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS)
            "enter" -> {
                if (Build.VERSION.SDK_INT < 30) return err("Enter needs Android 11 or newer.", "unsupported" to true)
                val f = appRoot()?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
                    ?: return err("No text field has the focus; type into one first.", "noFocus" to true)
                f.performAction(android.R.id.accessibilityActionImeEnter)
            }
            else -> return err("Unknown key \"$k\". Keys: back, home, recents, notifications, quick_settings, enter.", "badRequest" to true)
        }
        return JSONObject().put("ok", ok)
    }

    fun screenshot(): JSONObject {
        if (Build.VERSION.SDK_INT < 30) return err("Screenshots of other apps need Android 11 or newer on the phone.", "unsupported" to true)
        if (shadeOpen()) return err("The notification shade is open over the app; press back first.", "shade" to true)
        // split / float: only the controlled app's window, not the owner's app beside it (nor the shield)
        val s = win.session
        val crop = if (s != null && s.mode != WinMode.FULL) win.windowOf(s.pkg)?.let { win.rectOf(it) } else null
        return win.shield.hiddenFor { shoot(crop) }
    }

    private fun shoot(crop: IRect?): JSONObject {
        repeat(3) { attempt ->
            val done = CountDownLatch(1)
            var out: JSONObject? = null; var code = -1
            takeScreenshot(Display.DEFAULT_DISPLAY, shotExec, object : TakeScreenshotCallback {
                override fun onSuccess(s: ScreenshotResult) {
                    try {
                        val hb = s.hardwareBuffer
                        val hw = Bitmap.wrapHardwareBuffer(hb, s.colorSpace)
                        hb.close()
                        if (hw == null) { code = 1; return }
                        val whole = hw.copy(Bitmap.Config.ARGB_8888, false); hw.recycle()
                        val soft = if (crop == null) whole else {
                            val scr = win.screen()
                            val c = AppWindowRules.cropFor(crop, scr.w, scr.h, whole.width, whole.height)
                            if (c.isEmpty) whole else Bitmap.createBitmap(whole, c.l, c.t, c.w, c.h).also { if (it !== whole) whole.recycle() }
                        }
                        val w = 720.coerceAtMost(soft.width); val h = (soft.height.toLong() * w / soft.width).toInt()
                        val small = if (w == soft.width) soft else Bitmap.createScaledBitmap(soft, w, h, true).also { soft.recycle() }
                        val bos = ByteArrayOutputStream(); small.compress(Bitmap.CompressFormat.JPEG, 70, bos); small.recycle()
                        out = JSONObject().put("jpeg_base64", Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP)).put("width", w).put("height", h)
                        if (crop != null) out!!.put("window", boundsJson(crop))
                    } finally { done.countDown() }
                }
                override fun onFailure(errorCode: Int) { code = errorCode; done.countDown() }
            })
            done.await(8, TimeUnit.SECONDS)
            out?.let { return it }
            if (code == ERROR_TAKE_SCREENSHOT_SECURE_WINDOW) return err("The app protects this screen (FLAG_SECURE); it cannot be photographed. Use app_read for its text.", "secure" to true)
            if (code == ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT && attempt < 2) { Thread.sleep(1100); return@repeat }
            return err("The phone did not give a screenshot (code $code).")
        }
        return err("The phone did not give a screenshot.")
    }

    fun waitFor(text: String, timeoutMs: Long): JSONObject {
        if (text.isBlank()) return err("Say what text to wait for.", "badRequest" to true)
        val until = System.currentTimeMillis() + timeoutMs
        val pkg = foregroundPkg()
        while (true) {
            if (instance == null || AppControlState.stopped(this)) return err("Stopped on the phone while waiting.", "stopped" to true)
            if (foregroundPkg() != pkg) {   // another app came to the front: never read it unless it is allowed
                val v = AppAllowRules.check(foregroundPkg(), AppControlState.allowed(this))
                if (v != AppAllowRules.Verdict.OK) return JSONObject().put("found", false).put("leftApp", true).put("pkg", foregroundPkg()).put("_target", text.take(20))
            }
            val (p, _, els) = snapshot()
            val e = AppElements.findByText(els, text)
            if (e != null) { lastEls = els; lastElsPkg = p; return JSONObject().put("found", true).put("element", json(e)).put("_target", AppLogText.target(e.text, e.desc, e.id)) }
            val left = until - System.currentTimeMillis()
            if (left <= 0) return JSONObject().put("found", false).put("_target", "")
            synchronized(changed) { changed.wait(minOf(left, 500)) }
        }
    }
}
