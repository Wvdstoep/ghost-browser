package engineer.myapp.gbmobile

import android.accessibilityservice.AccessibilityService
import android.app.ActivityManager
import android.app.ActivityOptions
import android.content.Context
import android.content.Intent
import android.content.res.Resources
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.TypedValue
import android.view.Display
import android.view.WindowInsets
import android.view.WindowManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONArray
import org.json.JSONObject

/*
 * NEXT TO THE OWNER'S APP (owner 2026-12-02). She uses Claude on the same phone; when Ghost Browser opened the
 * target app full screen, Claude went to the background and she could not approve its tool calls. So app_open
 * gets a mode: split (the target fills the other half, her app keeps its half), float (a floating window over
 * her app, movable and resizable), full (as before), auto (her default: float if floating windows work, else
 * split, else full). The controlled app is then shielded from her touches (AppShield); her own app is not.
 */

/** The owner's choices and what the phone can do. */
object AppWindowPrefs {
    private fun sp(ctx: Context) = ctx.getSharedPreferences("gb_apps", Context.MODE_PRIVATE)

    fun defaultMode(ctx: Context): String = AppWindowRules.parseMode(sp(ctx).getString("window_mode", "auto")) ?: "auto"
    fun setDefaultMode(ctx: Context, m: String) { sp(ctx).edit().putString("window_mode", AppWindowRules.parseMode(m) ?: "auto").apply() }

    /** "Lock the app while Ghost Browser works" (default on): the shield. */
    fun lock(ctx: Context): Boolean = sp(ctx).getBoolean("window_lock", true)
    fun setLock(ctx: Context, on: Boolean) { sp(ctx).edit().putBoolean("window_lock", on).apply() }

    private fun globalInt(ctx: Context, k: String) = try { Settings.Global.getInt(ctx.contentResolver, k, 0) } catch (e: Exception) { 0 }
    fun freeformSetting(ctx: Context) = globalInt(ctx, "enable_freeform_support") != 0
    fun forceResizable(ctx: Context) = globalInt(ctx, "force_resizable_activities") != 0
    fun featureDeclared(ctx: Context) = try { ctx.packageManager.hasSystemFeature("android.software.freeform_window_management") } catch (e: Exception) { false }
    fun samsung() = Build.MANUFACTURER.equals("samsung", ignoreCase = true)

    private fun fingerprint(ctx: Context) = AppWindowRules.floatFingerprint(freeformSetting(ctx), forceResizable(ctx), Build.VERSION.RELEASE + "/" + Build.DISPLAY)

    /** The last real float test with the present settings: true, false, or null (none). */
    fun floatTest(ctx: Context): Boolean? {
        val s = sp(ctx)
        if (s.getString("float_test_fp", null) != fingerprint(ctx) || !s.contains("float_test")) return null
        return s.getBoolean("float_test", false)
    }
    fun floatTestAt(ctx: Context): Long = sp(ctx).getLong("float_test_at", 0)
    fun recordFloatTest(ctx: Context, ok: Boolean) {
        sp(ctx).edit().putBoolean("float_test", ok).putString("float_test_fp", fingerprint(ctx)).putLong("float_test_at", System.currentTimeMillis()).apply()
    }

    private fun sysBool(name: String): Boolean? = try {
        val r = Resources.getSystem(); val id = r.getIdentifier(name, "bool", "android"); if (id == 0) null else r.getBoolean(id)
    } catch (e: Exception) { null }

    fun splitVerdict(ctx: Context): AppWindowRules.Verdict {
        val low = try { ctx.getSystemService(ActivityManager::class.java).isLowRamDevice } catch (e: Exception) { false }
        return AppWindowRules.splitCheck(sysBool("config_supportsMultiWindow"), sysBool("config_supportsSplitScreenMultiWindow"), low)
    }

    fun floatVerdict(ctx: Context) = AppWindowRules.floatCheck(freeformSetting(ctx), forceResizable(ctx), featureDeclared(ctx), samsung(), floatTest(ctx))

    /** Can a floating window be moved after it opened, on this phone? Learned from real attempts; null = not tried. */
    fun canMove(ctx: Context): Boolean? {
        val s = sp(ctx)
        if (s.getString("float_move_fp", null) != fingerprint(ctx) || !s.contains("float_move")) return null
        return s.getBoolean("float_move", false)
    }
    /** Before any attempt: Samsung's pop-up view has a handle to drag; stock Android has none. */
    fun canMoveGuess(ctx: Context): Boolean = canMove(ctx) ?: samsung()
    fun recordCanMove(ctx: Context, ok: Boolean) { sp(ctx).edit().putBoolean("float_move", ok).putString("float_move_fp", fingerprint(ctx)).apply() }

    fun savedBounds(ctx: Context, pkg: String, area: IRect): IRect? = AppWindowRules.fromFractions(sp(ctx).getString("float_bounds_$pkg", null), area)
    fun saveBounds(ctx: Context, pkg: String, r: IRect, area: IRect) { sp(ctx).edit().putString("float_bounds_$pkg", AppWindowRules.toFractions(r, area)).apply() }
}

/** The app Ghost Browser has put next to the owner's, while it controls it. */
data class WindowSession(val pkg: String, val label: String, val mode: WinMode, @Volatile var bounds: IRect?)

/**
 * Opens apps split or floating, moves the floating window, and keeps the shield over the controlled app.
 * Lives in the accessibility service (it reads the windows, dispatches gestures and owns the overlay).
 */
class AppWindowControl(private val svc: GbAccessibilityService) : AppShield.Listener {
    @Volatile var session: WindowSession? = null; private set
    /** The owner pressed Take over: no shield until the next command. */
    @Volatile private var takenOver = false
    @Volatile private var lastCommandAt = 0L
    val shield = AppShield(svc).also { it.listener = this }
    private val main = Handler(Looper.getMainLooper())
    private val idle = Runnable { shield.hide() }

    companion object {
        const val IDLE_MS = 90_000L
        /** How long Move lets go, and how often the shield checks where its window is. */
        const val MOVE_MS = 10_000L
        const val TRACK_MS = 250L
        /** ActivityOptions' windowing mode key (ActivityOptions.KEY_LAUNCH_WINDOWING_MODE, hidden setter). */
        private const val KEY_WINDOWING_MODE = "android.activity.windowingMode"
        private const val WINDOWING_MODE_FREEFORM = 5
    }

    private fun dp(v: Float) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, svc.resources.displayMetrics).toInt()
    fun margin() = dp(12f)
    /** Android's minimum size of a floating task (220 dp). */
    fun floor() = dp(220f)

    // ── the screen ──
    fun screen(): IRect {
        val wm = svc.getSystemService(WindowManager::class.java)
        if (Build.VERSION.SDK_INT >= 30) { val b = wm.maximumWindowMetrics.bounds; return IRect(b.left, b.top, b.right, b.bottom) }
        val p = android.graphics.Point(); @Suppress("DEPRECATION") wm.defaultDisplay.getRealSize(p); return IRect(0, 0, p.x, p.y)
    }

    /** The screen without the status bar, the navigation bar and the cutout. */
    fun area(): IRect {
        val s = screen()
        if (Build.VERSION.SDK_INT >= 30) {
            val wm = svc.getSystemService(WindowManager::class.java)
            val i = wm.maximumWindowMetrics.windowInsets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            return IRect(s.l + i.left, s.t + i.top, s.r - i.right, s.b - i.bottom)
        }
        fun dim(n: String) = svc.resources.getIdentifier(n, "dimen", "android").let { if (it == 0) 0 else svc.resources.getDimensionPixelSize(it) }
        return IRect(s.l, s.t + dim("status_bar_height"), s.r, s.b - dim("navigation_bar_height"))
    }

    // ── windows ──
    fun rectOf(w: AccessibilityWindowInfo): IRect { val r = Rect(); w.getBoundsInScreen(r); return IRect(r.left, r.top, r.right, r.bottom) }

    private fun pkgOf(w: AccessibilityWindowInfo): String? = try { w.root?.packageName?.toString() } catch (e: Exception) { null }

    /** The app windows on the screen (the shield and other overlays left out). */
    fun appWindows(): List<AccessibilityWindowInfo> = svc.allWindows().filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }

    /** The biggest window of [pkg] on the screen, or null. */
    fun windowOf(pkg: String): AccessibilityWindowInfo? = appWindows().filter { pkgOf(it) == pkg }.maxByOrNull { rectOf(it).area }

    fun boundsOf(pkg: String): IRect? = windowOf(pkg)?.let { rectOf(it) }

    private val homePkg: String? by lazy {
        try { svc.packageManager.resolveActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME), 0)?.activityInfo?.packageName } catch (e: Exception) { null }
    }

    /** The owner's app: an app window that is not the target, not the app already controlled, not the launcher (focused first, else the biggest). */
    fun ownerWindow(target: String): AccessibilityWindowInfo? {
        val controlled = session?.pkg   // the app Ghost Browser is already using is never the owner's
        val ws = appWindows().filter { val p = pkgOf(it); p != null && p != target && p != controlled && p != homePkg && p != "com.android.systemui" }
        return ws.firstOrNull { it.isFocused } ?: ws.firstOrNull { it.isActive } ?: ws.maxByOrNull { rectOf(it).area }
    }

    private fun waitUntil(ms: Long, ok: () -> Boolean): Boolean {
        val until = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < until) { if (ok()) return true; Thread.sleep(150) }
        return ok()
    }

    // ── launching ──
    private fun freeformOptions(bounds: IRect): Bundle {
        val o = ActivityOptions.makeBasic().setLaunchBounds(Rect(bounds.l, bounds.t, bounds.r, bounds.b))
        if (Build.VERSION.SDK_INT >= 26) o.launchDisplayId = Display.DEFAULT_DISPLAY
        val b = o.toBundle()
        // the public setter is hidden (setLaunchWindowingMode); the key in the options bundle is what the system reads
        b.putInt(KEY_WINDOWING_MODE, WINDOWING_MODE_FREEFORM)
        return b
    }

    /** Full screen, also for an app that floated before (its task would otherwise keep floating). */
    fun fullscreenOptions(): Bundle {
        val b = ActivityOptions.makeBasic().toBundle()
        b.putInt(KEY_WINDOWING_MODE, 1)   // WINDOWING_MODE_FULLSCREEN
        return b
    }

    data class Opened(val ok: Boolean, val bounds: IRect?, val why: String? = null, val kept: Boolean = false)

    /**
     * FLOAT: the target in a freeform window at its remembered (else default) bounds. Taken only when the
     * window really floats (smaller than the screen); otherwise not, with the reason.
     */
    fun openFloat(app: InstalledApps.App, launch: Intent, preferred: IRect? = null, record: Boolean = true): Opened {
        val area = area(); val scr = screen()
        val want = preferred ?: AppWindowPrefs.savedBounds(svc, app.pkg, area) ?: AppWindowRules.defaultBounds(area, margin())
        val cur = boundsOf(app.pkg)
        if (preferred == null && cur != null && AppWindowRules.isFloating(cur, scr) && session?.pkg == app.pkg && session?.mode == WinMode.FLOAT)
            return Opened(true, cur, kept = true)
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try { svc.startActivity(launch, freeformOptions(want)) } catch (e: Exception) { return Opened(false, null, "it did not start (${e.message})") }
        var got: IRect? = null
        val ok = waitUntil(5000) { got = boundsOf(app.pkg); AppWindowRules.isFloating(got, scr) && ownerWindowVisible(app.pkg) }
        if (record && ok) AppWindowPrefs.recordFloatTest(svc, true)   // a failure may be the app's own (not resizable): only Test it records one
        if (!ok) return Opened(false, got, if (got == null) "${app.label} did not appear" else "${app.label} opened full screen, not in a floating window (floating windows are not available on this phone or for this app)")
        begin(WindowSession(app.pkg, app.label, WinMode.FLOAT, got))
        return Opened(true, got)
    }

    private fun ownerWindowVisible(target: String) = ownerWindow(target) != null || appWindows().any { pkgOf(it) != target }

    /**
     * SPLIT: the owner's app keeps its half, the target fills the other. In order, each checked by reading the
     * windows afterwards (both apps visible, side by side):
     *  1. the screen is split already (the owner's app has a half): the target is started with
     *     FLAG_ACTIVITY_LAUNCH_ADJACENT into the other half;
     *  2. Android's accessibility action "toggle split screen" (the app in front takes one half), then 1;
     *  3. the launcher's own split flow, as a person does it: Overview (recents), the owner's app's icon,
     *     "Split screen", then the target's card. The target needs a full-screen card in Overview: when it has
     *     none (or it floats), it is started full screen first and the owner's app brought back (a moment).
     */
    fun openSplit(app: InstalledApps.App, launch: Intent): Opened {
        val scr = screen()
        waitUntil(1500) { ownerWindow(app.pkg) != null }   // the windows list can lag a moment behind a switch of apps
        val owner0 = ownerWindow(app.pkg)
        val ownerPkg = owner0?.let { pkgOf(it) }
        val tb0 = boundsOf(app.pkg)
        if (owner0 != null && AppWindowRules.isSplit(tb0, rectOf(owner0), scr)) {
            begin(WindowSession(app.pkg, app.label, WinMode.SPLIT, tb0)); return Opened(true, tb0, kept = true)
        }
        if (ownerPkg == null) return Opened(false, null, "no app of yours is open to share the screen with")
        val ownerLabel = InstalledApps.label(svc, ownerPkg) ?: ownerPkg
        fun splitNow(): IRect? { val t = boundsOf(app.pkg); return if (AppWindowRules.isSplit(t, boundsOf(ownerPkg), scr)) t else null }
        fun adjacent(): IRect? {
            try { svc.startActivity(Intent(launch).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_LAUNCH_ADJACENT)) } catch (e: Exception) { return null }
            var t: IRect? = null
            waitUntil(4000) { t = splitNow(); t != null }
            return t
        }
        var tb: IRect? = null
        // 1. already split: the other half
        if (AppWindowRules.isHalf(rectOf(owner0), scr)) { tb = adjacent() }
        // 2. the accessibility action
        if (tb == null && boundsOf(ownerPkg)?.let { it.area >= scr.area * 0.75 } != false) {
            if (svc.performGlobalAction(AccessibilityService.GLOBAL_ACTION_TOGGLE_SPLIT_SCREEN)) {
                val halved = waitUntil(3000) { boundsOf(ownerPkg)?.let { it.area < scr.area * 0.75 } == true }
                if (halved) { Thread.sleep(300); tb = adjacent() }
            }
        }
        // 3. the launcher's Overview
        if (tb == null) { tb = overviewSplit(app, launch, ownerPkg, ownerLabel) }
        if (tb == null) {
            return Opened(false, boundsOf(app.pkg), "${app.label} could not be put next to $ownerLabel (this phone's split screen did not take it; the app may not support split screen)")
        }
        begin(WindowSession(app.pkg, app.label, WinMode.SPLIT, tb))
        return Opened(true, tb)
    }

    // ── the launcher's Overview, read and tapped like a person would ──
    private val splitWords = Regex("split|gesplitst|podzielon|podziel|geteilt|écran partagé|pantalla dividida", RegexOption.IGNORE_CASE)

    private fun nodes(pred: (AccessibilityNodeInfo) -> Boolean): List<AccessibilityNodeInfo> {
        val out = ArrayList<AccessibilityNodeInfo>()
        for (w in svc.allWindows()) {
            val root = try { w.root } catch (e: Exception) { null } ?: continue
            val q = ArrayDeque<AccessibilityNodeInfo>(); q.add(root); var n = 0
            while (q.isNotEmpty() && n < 2500) {
                val x = q.removeFirst(); n++
                if (pred(x)) out.add(x)
                for (i in 0 until x.childCount) x.getChild(i)?.let { q.add(it) }
            }
        }
        return out
    }

    private fun nodeRect(n: AccessibilityNodeInfo): IRect { val r = Rect(); n.getBoundsInScreen(r); return IRect(r.left, r.top, r.right, r.bottom) }

    /** A click on the node (or the nearest clickable parent), else a finger tap on its centre. */
    private fun press(n: AccessibilityNodeInfo, climb: Boolean = true): Boolean {
        var t: AccessibilityNodeInfo? = n
        while (climb && t != null && !t.isClickable) t = t.parent
        if (!climb && !n.isClickable) t = null
        if (t?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true) return true
        val r = nodeRect(n)
        return svc.gestureLong(Path().apply { moveTo(r.l + r.w / 2f, r.t + r.h / 2f) }, 0, 60)
    }

    private fun isTaskCard(n: AccessibilityNodeInfo, label: String, scr: IRect): Boolean {
        val d = n.contentDescription?.toString() ?: return false
        if (!d.equals(label, true) && !d.startsWith("$label,", true) && !d.startsWith("$label ", true)) return false
        val r = nodeRect(n)
        return r.h > scr.h / 4 && r.w > scr.w / 12   // a card in Overview, not an icon or a home-screen shortcut
    }

    /** The card of [label] in Overview; the most central one when there are several. */
    private fun card(label: String, scr: IRect): AccessibilityNodeInfo? =
        nodes { isTaskCard(it, label, scr) }.minByOrNull { val r = nodeRect(it); Math.abs((r.l + r.r) / 2 - scr.w / 2) }

    private fun overviewSplit(app: InstalledApps.App, launch: Intent, ownerPkg: String, ownerLabel: String): IRect? {
        val scr = screen()
        val ownerLaunch = svc.packageManager.getLaunchIntentForPackage(ownerPkg)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        fun bringOwnerBack() {
            if (ownerLaunch == null) return
            // full screen: also takes the owner's app out of an earlier split pair (measured on Android 14)
            try { svc.startActivity(Intent(ownerLaunch), fullscreenOptions()) } catch (e: Exception) { return }
            waitUntil(3000) { appWindows().firstOrNull { it.isFocused }?.let { pkgOf(it) == ownerPkg } == true }
        }
        fun leave() { if (ownerLaunch != null) bringOwnerBack() else svc.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK) }
        // the owner's app must be the full-screen app in front (it may share a split with an app used before,
        // or a failed launch-adjacent may have put the target over it)
        // (measured on Android 14: while a split pair is on the screen, starting one of its apps full screen is
        // ignored; once the target covers the pair, the owner's app comes out of it full screen)
        val ob = boundsOf(ownerPkg)
        val ownerInSplit = AppWindowRules.isHalf(ob, scr)
        if (!ownerInSplit && appWindows().firstOrNull { it.isFocused }?.let { pkgOf(it) } != ownerPkg) bringOwnerBack()
        for (attempt in 0..1) {
            if (attempt == 1 || ownerInSplit || AppWindowRules.isFloating(boundsOf(app.pkg), scr)) {
                // no full-screen card for the target: start it full screen, then the owner's app again
                if (ownerLaunch == null) return null
                try { svc.startActivity(Intent(launch).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), fullscreenOptions()) } catch (e: Exception) { return null }
                waitUntil(4000) { boundsOf(app.pkg)?.let { it.area >= scr.area * 0.75 } == true }
                bringOwnerBack()
            }
            if (!svc.performGlobalAction(AccessibilityService.GLOBAL_ACTION_RECENTS)) return null
            if (!waitUntil(3000) { card(ownerLabel, scr) != null }) { leave(); return null }
            Thread.sleep(600)   // Overview settles (the cards slide in)
            if (card(app.label, scr) == null) { leave(); continue }
            // the owner's card: its icon opens the menu with "Split screen"
            val oc = card(ownerLabel, scr) ?: run { leave(); return null }
            val ocr = nodeRect(oc); val launcher = oc.packageName
            // the card's app icon: the launcher's, at the card's top edge (just above it or just inside)
            val icon = nodes { n ->
                n.packageName == launcher && n.viewIdResourceName?.endsWith("/icon") == true &&
                    nodeRect(n).let { r -> r.b >= ocr.t - scr.h / 20 && r.t <= ocr.t + scr.h / 10 && r.l >= ocr.l && r.r <= ocr.r }
            }.firstOrNull()
            if (icon == null || !press(icon, climb = false)) { leave(); return null }
            if (!waitUntil(2000) { nodes { n -> splitWords.containsMatchIn(n.text?.toString() ?: "") }.isNotEmpty() }) { leave(); return null }
            press(nodes { n -> splitWords.containsMatchIn(n.text?.toString() ?: "") }.first())
            // then the target's card
            if (!waitUntil(2500) { card(app.label, scr) != null }) { leave(); return null }
            Thread.sleep(400)
            press(card(app.label, scr) ?: run { leave(); return null })
            var t: IRect? = null
            if (waitUntil(4000) { t = boundsOf(app.pkg); AppWindowRules.isSplit(t, boundsOf(ownerPkg), scr) }) return t
            leave(); return null
        }
        return null
    }

    /** FULL: as before (the session ends: there is nothing of the owner's to keep usable). */
    fun full() { end() }

    // ── the session and the shield ──
    private fun begin(s: WindowSession) { session = s; takenOver = false; touch() }

    fun end() { session = null; main.removeCallbacks(idle); shield.hide() }

    /** A command for the controlled app arrived: the shield is back (even after Take over) for 90 s. */
    fun touch() {
        lastCommandAt = System.currentTimeMillis(); takenOver = false
        main.removeCallbacks(idle); main.postDelayed(idle, IDLE_MS)
        follow()
    }

    fun shieldOn(): Boolean = shield.showing

    /** Puts the shield over the controlled window, wherever it is now (called on every window change). */
    fun follow() {
        val s = session ?: run { if (shield.showing) shield.hide(); return }
        val w = windowOf(s.pkg)
        if (w == null) {
            shield.hide()   // closed, or behind the owner's app: back on top at the next command (ensureVisible)
            return
        }
        val r = rectOf(w); s.bounds = r
        val want = AppWindowPrefs.lock(svc) && !takenOver && System.currentTimeMillis() - lastCommandAt < IDLE_MS &&
            !AppControlState.stopped(svc) && r.area < screen().area * 0.85   // never over a full-screen app
        // never over the status bar or the navigation bar: the owner's home / back gestures stay hers
        val sr = r.intersect(area())
        if (want && !sr.isEmpty && (!shield.showing || shield.bounds != sr)) shield.show(sr, s.mode == WinMode.FLOAT)
        else if (!want && shield.showing && !shield.moving) shield.hide()
        if (shield.showing && !tracking) { tracking = true; main.postDelayed(track, TRACK_MS) }
    }

    override fun onTakeOver() { takenOver = true; shield.hide(); AppControlState.log(svc, session?.pkg ?: "", "window", "the owner took over", null) }

    /** Move: the shield lets go for MOVE_MS so the owner moves/resizes the real window by its own handle and edges. */
    override fun onOwnerMove() {
        shield.moving(true)
        AppControlState.log(svc, session?.pkg ?: "", "window", "the owner is moving the window", null)
        main.removeCallbacks(endMove); main.postDelayed(endMove, MOVE_MS)
    }
    private val endMove = Runnable {
        shield.moving(false)
        session?.let { s -> windowOf(s.pkg)?.let { w -> AppWindowPrefs.saveBounds(svc, s.pkg, rectOf(w), area()) } }
        follow()
    }

    /*
     * THE SHIELD STAYS ON ITS WINDOW (owner, 2026-12-03, Z Fold3): she dragged the pop-up window by One UI's own bar
     * and the shield stayed behind: One UI sends no window-changed event when a pop-up window moves. So while the
     * shield is up, the window's place is also read a few times a second, and the shield follows it.
     */
    @Volatile private var tracking = false
    private val track = object : Runnable {
        override fun run() {
            if (!shield.showing || session == null) { tracking = false; return }
            follow()
            main.postDelayed(this, TRACK_MS)
        }
    }

    /**
     * Before a command in float mode: on stock Android a floating window drops behind the owner's app when she
     * taps her app; bring it back on top at its bounds (her app stays visible around it).
     */
    fun ensureVisible(): Boolean {
        val s = session ?: return true
        if (windowOf(s.pkg) != null) return true
        val launch = svc.packageManager.getLaunchIntentForPackage(s.pkg) ?: return false
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (s.mode == WinMode.SPLIT) return openSplit(InstalledApps.App(s.pkg, s.label), launch).ok   // the owner left the split: split again
        return try {
            svc.startActivity(launch, freeformOptions(s.bounds ?: AppWindowRules.defaultBounds(area(), margin())))
            waitUntil(3000) { windowOf(s.pkg) != null }
        } catch (e: Exception) { false }
    }

    // ── moving and resizing the floating window ──
    data class Placed(val moved: Boolean, val bounds: IRect?, val via: String?, val why: String? = null)

    private fun near(a: IRect?, b: IRect, tol: Int) = a != null && Math.abs(a.l - b.l) <= tol && Math.abs(a.t - b.t) <= tol && Math.abs(a.r - b.r) <= tol && Math.abs(a.b - b.b) <= tol

    /**
     * Places the floating window at [want]. What works differs per phone, so in order, each checked by
     * reading the window's real bounds afterwards:
     *  1. start the app again with the new launch bounds (some phones apply them to the running window);
     *  2. Samsung One UI's pop-up view (or a phone where this worked before): drag the window by the handle at
     *     the top of the pop-up with a finger gesture, then its size by the bottom-right corner. Never on other
     *     phones: there the top of a floating window is the app itself, and a drag would swipe in the app;
     *  3. measured on stock Android 14: a floating window keeps the place it opened at (no handle, and a
     *     running task keeps its bounds). Then the new place is remembered and used when the app next opens
     *     floating, and the answer says so.
     * Whether moving works is learned per phone (AppWindowPrefs.canMove): the owner's Move handle is shown only then.
     */
    fun place(s: WindowSession, want: IRect): Placed {
        val tol = dp(6f)
        val before = boundsOf(s.pkg) ?: return Placed(false, null, null, "${s.label} is not on the screen")
        if (near(before, want, tol)) return Placed(true, before, "none")
        val launch = svc.packageManager.getLaunchIntentForPackage(s.pkg) ?: return Placed(false, before, null, "${s.label} cannot be started from outside")
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        // 1. relaunch with bounds
        try { svc.startActivity(Intent(launch), freeformOptions(want)) } catch (e: Exception) {}
        if (waitUntil(1200) { near(boundsOf(s.pkg), want, tol) }) return done(s, "relaunch")
        // 2. the pop-up handle (One UI), then the corner
        val area = area()
        if (AppWindowPrefs.canMoveGuess(svc)) {
            val cur = boundsOf(s.pkg) ?: before
            if (want.l != cur.l || want.t != cur.t) {
                val hx = cur.l + cur.w / 2f; val hy = maxOf(cur.t + dp(8f), area.t + dp(4f)).toFloat()
                val p = Path().apply { moveTo(hx, hy); lineTo(hx + (want.l - cur.l), hy + (want.t - cur.t)) }
                svc.gestureLong(p, 350, 600)   // hold first: One UI's handle needs a press before it drags
                waitUntil(1200) { boundsOf(s.pkg)?.let { it.l != cur.l || it.t != cur.t } == true }
            }
            val c2 = boundsOf(s.pkg) ?: cur
            if (c2.w != want.w || c2.h != want.h) {
                val cx = c2.r - dp(3f).toFloat(); val cy = c2.b - dp(3f).toFloat()
                val p = Path().apply { moveTo(cx, cy); lineTo(cx + (want.r - c2.r), cy + (want.b - c2.b)) }
                svc.gestureLong(p, 200, 600)
                waitUntil(1200) { boundsOf(s.pkg)?.let { it.w != c2.w || it.h != c2.h } == true }
            }
            val after = boundsOf(s.pkg)
            if (near(after, want, tol * 3)) { AppWindowPrefs.recordCanMove(svc, true); return done(s, "drag") }
            if (after != null && after != before) {
                AppWindowPrefs.recordCanMove(svc, true)
                done(s, "drag"); return Placed(true, after, "drag", "placed as near as the phone allowed")
            }
        }
        // 3. this phone keeps the window where it is: remembered for the next opening
        AppWindowPrefs.recordCanMove(svc, false)
        AppWindowPrefs.saveBounds(svc, s.pkg, want, area)
        main.post { follow() }
        return Placed(false, boundsOf(s.pkg) ?: before, null,
            "this phone keeps a floating window where it opened; the new place is remembered and used the next time ${s.label} opens floating (after it was closed)")
    }

    private fun done(s: WindowSession, via: String): Placed {
        val b = boundsOf(s.pkg); s.bounds = b
        if (b != null) AppWindowPrefs.saveBounds(svc, s.pkg, b, area())
        main.post { follow() }
        return Placed(true, b, via)
    }

    // ── the Setup test ──
    /** Opens Ghost Browser's own small test window floating and says whether it floated. */
    fun testFloat(): Opened {
        val area = area(); val scr = screen()
        val want = AppWindowRules.defaultBounds(area, margin())
        val i = Intent(svc, FloatTestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
        try { svc.startActivity(i, freeformOptions(want)) } catch (e: Exception) { return Opened(false, null, e.message) }
        var got: IRect? = null
        val ok = waitUntil(4000) {
            got = appWindows().filter { pkgOf(it) == svc.packageName && AppWindowRules.isFloating(rectOf(it), scr) }.map { rectOf(it) }.firstOrNull()
            AppWindowRules.isFloating(got, scr)
        }
        AppWindowPrefs.recordFloatTest(svc, ok)
        return Opened(ok, got, if (ok) null else "the test window opened full screen, not as a floating window")
    }

    fun json(): JSONObject? {
        val s = session ?: return null
        val b = s.bounds
        return JSONObject().put("mode", s.mode.wire).put("pkg", s.pkg).put("label", s.label)
            .put("bounds", if (b == null) JSONObject.NULL else boundsJson(b))
            .put("movable", s.mode == WinMode.FLOAT && AppWindowPrefs.canMoveGuess(svc))
    }
}

fun boundsJson(b: IRect): JSONObject = JSONObject().put("x", b.l).put("y", b.t).put("w", b.w).put("h", b.h)
