package engineer.myapp.gbmobile

import android.app.KeyguardManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/*
 * GHOST BROWSER CONTROLS OTHER APPS, the phone half (owner 2026-12-02).
 *
 * The cluster sends /v1/app/... through the device ring (GbService.dispatch); this answers them with the
 * accessibility service (GbAccessibilityService). What keeps it the owner's:
 *  - the ALLOW LIST: only apps she switched on in Settings, Control other apps, are opened, read or touched.
 *    That is the only gate (owner 2026-12-02: "don't add restrictions at all");
 *  - it is VISIBLE: while it acts, an ongoing high-importance notification "Ghost Browser is controlling <app>"
 *    (heads-up when control starts, then updated with the current action) with a Stop button; Stop holds every
 *    command until she resumes in the app;
 *  - a LOG on the phone of every action (time, app, action, result), never screen text or typed text.
 */
object AppControlState {
    private const val PREFS = "gb_apps"
    private const val LOG_MAX = 500

    private fun sp(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun allowed(ctx: Context): Set<String> = sp(ctx).getStringSet("allowed", emptySet())?.toSet() ?: emptySet()
    fun setAllowed(ctx: Context, pkg: String, on: Boolean) {
        val s = allowed(ctx).toMutableSet(); if (on) s.add(pkg) else s.remove(pkg)
        sp(ctx).edit().putStringSet("allowed", s).apply()
        log(ctx, pkg, "allow", if (on) "put on the allow list" else "taken off the allow list", null)
    }

    fun stopped(ctx: Context): Boolean = sp(ctx).getBoolean("stopped", false)
    fun setStopped(ctx: Context, on: Boolean) {
        sp(ctx).edit().putBoolean("stopped", on).apply()
        log(ctx, "", if (on) "stop" else "resume", if (on) "stopped by the owner" else "resumed by the owner", null)
        if (on) GbAccessibilityService.instance?.win?.let { w -> Thread { try { w.follow() } catch (e: Exception) {} }.start() }   // the shield goes
        AppControlNotice.onStopChanged(ctx, on)
        GbAccessibilityService.instance?.wakeWaiters()
    }

    // ── the log: a JSON array in a file, newest last ──
    private val logLock = Any()
    private fun logFile(ctx: Context) = File(ctx.filesDir, "app-control-log.json")

    /** One entry: {t, app (package), label, path, action ("tapped \"Search\""), ok, error?}. */
    fun log(ctx: Context, pkg: String, path: String, action: String, error: String?) {
        synchronized(logLock) {
            val arr = readLog(ctx)
            val label = if (pkg.isBlank()) "" else InstalledApps.label(ctx, pkg) ?: pkg
            arr.put(JSONObject().put("t", System.currentTimeMillis()).put("app", pkg).put("label", label).put("path", path)
                .put("action", action.take(120)).put("ok", error == null).also { if (error != null) it.put("error", error.take(200)) })
            val keep = JSONArray(); val from = maxOf(0, arr.length() - LOG_MAX)
            for (i in from until arr.length()) keep.put(arr.get(i))
            try { logFile(ctx).writeText(keep.toString()) } catch (e: Exception) {}
        }
    }
    fun readLog(ctx: Context): JSONArray = synchronized(logLock) {
        try { JSONArray(logFile(ctx).readText()) } catch (e: Exception) { JSONArray() }
    }
    fun clearLog(ctx: Context) = synchronized(logLock) { try { logFile(ctx).delete() } catch (e: Exception) {} }
}

/** The launchable apps on this phone (what the owner can allow, and what app_open can start). */
object InstalledApps {
    data class App(val pkg: String, val label: String)

    fun list(ctx: Context): List<App> {
        val pm = ctx.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val ris = try { pm.queryIntentActivities(intent, 0) } catch (e: Exception) { emptyList() }
        return ris.mapNotNull { ri ->
            val p = ri.activityInfo?.packageName ?: return@mapNotNull null
            App(p, ri.loadLabel(pm)?.toString() ?: p)
        }.distinctBy { it.pkg }.sortedBy { it.label.lowercase() }
    }

    fun label(ctx: Context, pkg: String?): String? {
        if (pkg.isNullOrBlank()) return null
        return try { val pm = ctx.packageManager; pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString() }
        catch (e: PackageManager.NameNotFoundException) { pkg } catch (e: Exception) { pkg }
    }

    /** By package, else by label: exact (any case) first, then the one whose label contains it. */
    fun resolve(ctx: Context, pkg: String?, label: String?): App? {
        val all = list(ctx)
        if (!pkg.isNullOrBlank()) return all.firstOrNull { it.pkg == pkg }
        val q = (label ?: "").trim().lowercase()
        if (q.isEmpty()) return null
        return all.firstOrNull { it.label.lowercase() == q } ?: all.firstOrNull { it.label.lowercase().contains(q) }
    }
}

/**
 * The visible side: an ongoing notification ON TOP while Ghost Browser acts, "Ghost Browser is controlling
 * <app>" with the current action and a Stop button. High importance, so it pops up (heads-up) when control
 * starts; later actions update it silently. It goes 90 s after the last action; after Stop it says "Stopped".
 */
object AppControlNotice {
    private const val CHANNEL = "gb_app_control"
    private const val ID = 4401
    const val ACTION_STOP = "engineer.myapp.gbmobile.APP_CONTROL_STOP"
    private val main by lazy { Handler(Looper.getMainLooper()) }
    private val clear = Runnable { appCtx?.let { nm(it).cancel(ID) } }
    @Volatile private var appCtx: Context? = null

    private fun nm(ctx: Context) = ctx.getSystemService(NotificationManager::class.java)
    private fun channel(ctx: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm(ctx).getNotificationChannel(CHANNEL) == null)
            nm(ctx).createNotificationChannel(NotificationChannel(CHANNEL, "Controlling other apps", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "On top while Ghost Browser uses another app for you, with a Stop button"
                setSound(null, null); enableVibration(false)
            })
    }
    private fun openScreen(ctx: Context) = PendingIntent.getActivity(ctx, 4402,
        Intent(ctx, AppControlActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    /** Shown (heads-up the first time) or updated on every action. */
    fun acting(ctx: Context, appLabel: String, action: String) {
        val c = ctx.applicationContext; appCtx = c
        channel(c)
        val stop = PendingIntent.getBroadcast(c, 4403, Intent(c, AppControlStopReceiver::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n = NotificationCompat.Builder(c, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_menu_view)
            .setContentTitle("Ghost Browser is controlling $appLabel")
            .setContentText(action.replaceFirstChar { it.uppercase() })
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setGroup("gb_app_control")   // its own group: never bundled under "connected", so Stop stays in sight
            .setOngoing(true).setOnlyAlertOnce(true).setShowWhen(true).setWhen(System.currentTimeMillis())
            .setContentIntent(openScreen(c))
            .addAction(android.R.drawable.ic_media_pause, "Stop", stop)
            .build()
        try { nm(c).notify(ID, n) } catch (e: SecurityException) {}
        main.removeCallbacks(clear); main.postDelayed(clear, 90_000)
    }

    fun onStopChanged(ctx: Context, stopped: Boolean) {
        val c = ctx.applicationContext; appCtx = c
        main.removeCallbacks(clear)
        if (!stopped) { nm(c).cancel(ID); return }
        channel(c)
        val n = NotificationCompat.Builder(c, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_media_pause)
            .setContentTitle("Ghost Browser stopped controlling apps")
            .setContentText("Nothing is touched until you resume it in Ghost Browser.")
            .setOnlyAlertOnce(true).setAutoCancel(true).setContentIntent(openScreen(c)).build()
        try { nm(c).notify(ID, n) } catch (e: SecurityException) {}
    }
}

/** The Stop button of the notification. Not exported: only our own PendingIntent reaches it. */
class AppControlStopReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == AppControlNotice.ACTION_STOP) AppControlState.setStopped(context, true)
    }
}

/**
 * The /v1/app/... commands. Called from the device ring's thread (GbService.dispatch), one at a time;
 * every answer is JSON, every refusal {"error": "<words the owner can act on>", <flag>: true}.
 */
object AppCommands {
    const val PREFIX = "/v1/app/"
    private val lock = Any()

    /** "app_control" goes into the ring caps only while the accessibility service is on and running. */
    fun addCapsFeature(caps: JSONObject): JSONObject {
        val old = caps.optJSONArray("features") ?: JSONArray()
        val f = JSONArray()   // the app's saved caps may be older than the service's state: take it out, then add it if running
        for (i in 0 until old.length()) if (old.optString(i) != "app_control") f.put(old.get(i))
        if (GbAccessibilityService.instance != null) f.put("app_control")
        caps.put("features", f)
        return caps
    }

    fun handle(ctx: Context, path: String, body: JSONObject): String = synchronized(lock) {
        try { run(ctx.applicationContext, path, body).toString() }
        catch (e: Exception) { err("Controlling the app failed on the phone: ${e.message ?: e.javaClass.simpleName}").toString() }
    }

    private fun err(msg: String, vararg flags: Pair<String, Any?>): JSONObject {
        val o = JSONObject().put("error", msg); for ((k, v) in flags) o.put(k, v ?: JSONObject.NULL); return o
    }
    private fun locked(ctx: Context) = try { ctx.getSystemService(KeyguardManager::class.java).isKeyguardLocked } catch (e: Exception) { false }

    private fun run(ctx: Context, path: String, body: JSONObject): JSONObject {
        val name = path.removePrefix(PREFIX).trim('/')
        val svc = GbAccessibilityService.instance
        when (name) {
            "status" -> return status(ctx, svc)
            "list" -> return list(ctx, body.optString("query", ""))
        }
        // the common rules, in the order the owner would read them; each refusal is in her log too
        fun refuse(msg: String, flag: String): JSONObject {
            AppControlState.log(ctx, "", name, AppLogText.action(name, "", "").let { "refused: $it" }, msg)
            return err(msg, flag to true)
        }
        if (svc == null) return refuse("Control of other apps is off on the phone. Open Ghost Browser: Settings, Control other apps, and turn on the Ghost Browser accessibility service.", "disabled")
        if (AppControlState.stopped(ctx)) return refuse("The owner pressed Stop on the phone. Nothing is touched until she resumes it in Ghost Browser (Settings, Control other apps).", "stopped")
        if (locked(ctx)) return refuse("The phone is locked. Apps can be used once the owner unlocks it.", "locked")

        val allowed = AppControlState.allowed(ctx)
        return when (name) {
            "open" -> open(ctx, svc, body, allowed)
            "window" -> window(ctx, svc, body, allowed)
            "key" -> { svc.win.session?.let { svc.win.ensureVisible(); svc.win.touch() }; key(ctx, svc, body, allowed) }
            "read", "tap", "type", "scroll", "swipe", "screenshot", "wait" -> {
                // split / float: the controlled app is acted on beside the owner's; back on top if she covered it, shield back on
                svc.win.session?.let { svc.win.ensureVisible(); svc.win.touch() }
                val fg = svc.foregroundPkg()
                val label = InstalledApps.label(ctx, fg)
                val verb = if (name == "tap" && body.optBoolean("long", false)) "longtap" else name
                val v = AppAllowRules.check(fg, allowed)
                if (v != AppAllowRules.Verdict.OK) {
                    val why = AppAllowRules.refusal(v, label, fg)
                    AppControlState.log(ctx, fg ?: "", name, AppLogText.action(verb, "", ""), why)
                    return err(why, "notAllowed" to true, "pkg" to fg, "label" to label)
                }
                AppControlNotice.acting(ctx, label ?: fg!!, AppLogText.action(verb, "", ""))
                val out = when (name) {
                    "read" -> svc.read(body.optInt("max", 300).coerceIn(1, 1000))
                    "tap" -> svc.tap(body, allowed)
                    "type" -> svc.type(body)
                    "scroll" -> svc.scroll(body)
                    "swipe" -> svc.swipe(body, allowed)
                    "screenshot" -> svc.screenshot()
                    else -> svc.waitFor(body.optString("text", ""), body.optLong("timeoutMs", 15000).coerceIn(500, 60000))
                }
                val failed = if (out.has("error")) out.optString("error") else if (out.has("ok") && !out.optBoolean("ok")) "did not work" else null
                val action = if (failed != null && name == "type") "tried to type" else AppLogText.action(verb, out.optString("_target", ""), detail(name, out))
                AppControlState.log(ctx, fg!!, name, action, failed)
                if (failed == null) AppControlNotice.acting(ctx, label ?: fg, action)
                out.remove("_target"); out.remove("_typed")
                out
            }
            else -> err("Unknown app command $name. Known: status, list, open, window, read, tap, type, scroll, swipe, key, screenshot, wait.", "unknown" to true)
        }
    }

    /** The detail for the log line: counts only, never what was on the screen or typed. */
    private fun detail(name: String, o: JSONObject): String = when (name) {
        "read" -> "${o.optJSONArray("elements")?.length() ?: 0} elements"
        "type" -> AppLogText.typed(o.optInt("_typed")) + (if (o.optBoolean("submitted")) " and submitted" else "")
        "scroll" -> if (o.optBoolean("moved")) "moved" else "did not move"
        "wait" -> if (o.optBoolean("found")) "found" else "not found"
        else -> ""
    }

    private fun status(ctx: Context, svc: GbAccessibilityService?): JSONObject {
        val allowed = JSONArray()
        for (p in AppControlState.allowed(ctx).sorted()) allowed.put(JSONObject().put("pkg", p).put("label", InstalledApps.label(ctx, p)))
        val fg = svc?.foregroundPkg()
        return JSONObject()
            .put("enabled", svc != null)
            .put("allowedApps", allowed)
            .put("foreground", if (fg == null) JSONObject.NULL else JSONObject().put("pkg", fg).put("label", InstalledApps.label(ctx, fg)))
            .put("screenshot", Build.VERSION.SDK_INT >= 30)
            .put("locked", locked(ctx))
            .put("stopped", AppControlState.stopped(ctx))
            // next to the owner's app (split / float)
            .put("modes", JSONObject().put("split", AppWindowPrefs.splitVerdict(ctx).check == AppWindowRules.Check.OK)
                .put("float", AppWindowRules.floatUsable(AppWindowPrefs.floatVerdict(ctx))))
            .put("defaultMode", AppWindowPrefs.defaultMode(ctx))
            .put("window", svc?.win?.let { w -> w.session?.let { s -> w.boundsOf(s.pkg)?.let { s.bounds = it } }; w.json() } ?: JSONObject.NULL)
            .put("shield", svc?.win?.shieldOn() == true)
    }

    private fun list(ctx: Context, query: String): JSONObject {
        val q = query.trim().lowercase()
        val allowed = AppControlState.allowed(ctx)
        val arr = JSONArray()
        for (a in InstalledApps.list(ctx)) {
            if (q.isNotEmpty() && !a.label.lowercase().contains(q) && !a.pkg.lowercase().contains(q)) continue
            arr.put(JSONObject().put("pkg", a.pkg).put("label", a.label).put("allowed", a.pkg in allowed))
        }
        return JSONObject().put("apps", arr)
    }

    private fun open(ctx: Context, svc: GbAccessibilityService, body: JSONObject, allowed: Set<String>): JSONObject {
        val pkgIn = body.optString("pkg", "").ifBlank { null }
        val labelIn = body.optString("label", "").ifBlank { null }
        val app = InstalledApps.resolve(ctx, pkgIn, labelIn)
            ?: return err("No app ${pkgIn ?: labelIn ?: ""} is installed on the phone (app_list shows what is).", "notFound" to true)
        val v = AppAllowRules.check(app.pkg, allowed)
        if (v != AppAllowRules.Verdict.OK) {
            val why = AppAllowRules.refusal(v, app.label, app.pkg)
            AppControlState.log(ctx, app.pkg, "open", "opened", why)
            return err(why, "notAllowed" to true, "pkg" to app.pkg, "label" to app.label)
        }
        val launch = ctx.packageManager.getLaunchIntentForPackage(app.pkg)
            ?: return err("${app.label} cannot be started from outside (it has no launcher screen).", "notFound" to true)
        val modeIn = body.optString("mode", "")
        if (AppWindowRules.parseMode(modeIn) == null)
            return err("Unknown mode \"$modeIn\". Modes: auto (the owner's default), split, float, full.", "badRequest" to true)
        val preset = body.optString("preset", "").ifBlank { null }
        if (preset != null && preset.lowercase() !in AppWindowRules.PRESETS)
            return err("Unknown preset \"$preset\". Presets: ${AppWindowRules.PRESETS.joinToString(", ")}.", "badRequest" to true)
        val split = AppWindowPrefs.splitVerdict(ctx)
        val fl = AppWindowPrefs.floatVerdict(ctx)
        val plan = AppWindowRules.plan(modeIn, AppWindowPrefs.defaultMode(ctx), split.check == AppWindowRules.Check.OK, AppWindowRules.floatUsable(fl),
            splitWhy = "is not supported on this phone", floatWhy = "is not set up on this phone (Ghost Browser: Settings, Control other apps, Setup)")
        val reasons = plan.skipped.toMutableList()
        AppControlNotice.acting(ctx, app.label, "opening")

        for (m in plan.order) {
            when (m) {
                WinMode.FLOAT -> {
                    // a place asked for with the open: a preset and/or x, y, w, h (else remembered, else top right)
                    val area = svc.win.area()
                    val asked = if (preset != null || body.has("x") || body.has("y") || body.has("w") || body.has("h")) {
                        val base = AppWindowPrefs.savedBounds(ctx, app.pkg, area) ?: AppWindowRules.defaultBounds(area, svc.win.margin())
                        AppWindowRules.moveResize(base, optInt(body, "x"), optInt(body, "y"), optInt(body, "w"), optInt(body, "h"), preset, area, svc.win.margin(), svc.win.floor())
                    } else null
                    val r = svc.win.openFloat(app, Intent(launch), asked)
                    if (r.ok) return opened(ctx, app, m, r.bounds, AppWindowRules.fellBack(plan.asked, m, reasons), r.kept)
                    reasons.add(m to (r.why ?: "did not work"))
                }
                WinMode.SPLIT -> {
                    val r = svc.win.openSplit(app, Intent(launch))
                    if (r.ok) return opened(ctx, app, m, r.bounds, AppWindowRules.fellBack(plan.asked, m, reasons), r.kept)
                    reasons.add(m to (r.why ?: "did not work"))
                }
                WinMode.FULL -> {
                    svc.win.full()
                    val l = Intent(launch).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
                    svc.startActivity(l, svc.win.fullscreenOptions())
                    val inFront = svc.waitForeground(app.pkg, 8000)
                    AppControlState.log(ctx, app.pkg, "open", "opened full screen", if (inFront) null else "started, but not in front after 8 s")
                    AppControlNotice.acting(ctx, app.label, "opened")
                    val out = JSONObject().put("opened", true).put("pkg", app.pkg).put("label", app.label).put("foreground", inFront).put("mode", "full")
                    AppWindowRules.fellBack(plan.asked, m, reasons)?.let { out.put("fellBack", it) }
                    // measured on stock Android: a floating window that is on the screen stays floating when started again
                    val b = svc.win.boundsOf(app.pkg)
                    if (b != null && AppWindowRules.isFloating(b, svc.win.screen()))
                        out.put("mode", "float").put("bounds", boundsJson(b))
                            .put("note", "${app.label} was already floating and the phone keeps it floating; it is used where it is")
                    return out
                }
            }
        }
        return err("${app.label} could not be opened.", "failed" to true)
    }

    private fun optInt(b: JSONObject, k: String): Int? = if (b.has(k) && !b.isNull(k)) b.optInt(k) else null

    private fun opened(ctx: Context, app: InstalledApps.App, m: WinMode, b: IRect?, fellBack: String?, kept: Boolean): JSONObject {
        val how = if (m == WinMode.SPLIT) "opened in split screen" else "opened in a floating window"
        AppControlState.log(ctx, app.pkg, "open", if (kept) how.replace("opened", "kept") else how, null)
        AppControlNotice.acting(ctx, app.label, how)
        val out = JSONObject().put("opened", true).put("pkg", app.pkg).put("label", app.label).put("foreground", true).put("mode", m.wire)
            .put("bounds", if (b == null) JSONObject.NULL else boundsJson(b))
        if (kept) out.put("kept", true)
        fellBack?.let { out.put("fellBack", it) }
        return out
    }

    /**
     * /v1/app/window {x?, y?, w?, h?, preset?}: moves / resizes the floating window and answers where it really is.
     * With nothing to change it only answers the window's state.
     */
    private fun window(ctx: Context, svc: GbAccessibilityService, body: JSONObject, allowed: Set<String>): JSONObject {
        val s = svc.win.session ?: return err("No app is next to the owner's right now. Open one with app_open and mode float (or split).", "noWindow" to true)
        if (AppAllowRules.check(s.pkg, allowed) != AppAllowRules.Verdict.OK)
            return err(AppAllowRules.refusal(AppAllowRules.Verdict.NOT_ALLOWED, s.label, s.pkg), "notAllowed" to true)
        val preset = body.optString("preset", "").ifBlank { null }
        if (preset != null && preset.lowercase() !in AppWindowRules.PRESETS)
            return err("Unknown preset \"$preset\". Presets: ${AppWindowRules.PRESETS.joinToString(", ")}.", "badRequest" to true)
        val change = preset != null || listOf("x", "y", "w", "h").any { body.has(it) }
        svc.win.ensureVisible()
        svc.win.touch()
        val cur = svc.win.boundsOf(s.pkg)
            ?: return err("${s.label} is not on the screen any more (it was closed).", "noWindow" to true)
        if (!change) return JSONObject().put("mode", s.mode.wire).put("pkg", s.pkg).put("label", s.label).put("bounds", boundsJson(cur)).put("shield", svc.win.shieldOn())
        if (s.mode != WinMode.FLOAT)
            return err("${s.label} is in split screen; only a floating window can be moved or resized. Open it with mode float for that.", "notFloating" to true, "mode" to s.mode.wire)
        val area = svc.win.area()
        val want = AppWindowRules.moveResize(cur, optInt(body, "x"), optInt(body, "y"), optInt(body, "w"), optInt(body, "h"), preset, area, svc.win.margin(), svc.win.floor())
        val r = svc.win.place(s, want)
        svc.win.follow()
        val what = preset?.let { "moved the window to the ${it.replace('-', ' ')}" } ?: "moved / resized the window"
        AppControlState.log(ctx, s.pkg, "window", what, if (r.moved) null else r.why)
        if (r.moved) AppControlNotice.acting(ctx, s.label, what)
        val out = JSONObject().put("moved", r.moved).put("mode", "float").put("pkg", s.pkg)
            .put("bounds", r.bounds?.let { boundsJson(it) } ?: JSONObject.NULL).put("requested", boundsJson(want)).put("shield", svc.win.shieldOn())
        r.via?.let { out.put("via", it) }
        r.why?.let { out.put(if (r.moved) "note" else "error", it) }
        return out
    }

    private fun key(ctx: Context, svc: GbAccessibilityService, body: JSONObject, allowed: Set<String>): JSONObject {
        val k = body.optString("key", "").lowercase()
        val fg = svc.foregroundPkg()
        val label = InstalledApps.label(ctx, fg)
        // back, home, recents and the shade are the phone's own keys; enter types into the app in front
        if (k == "enter") {
            val v = AppAllowRules.check(fg, allowed)
            if (v != AppAllowRules.Verdict.OK) {
                val why = AppAllowRules.refusal(v, label, fg)
                AppControlState.log(ctx, fg ?: "", "key", "pressed enter", why)
                return err(why, "notAllowed" to true, "pkg" to fg, "label" to label)
            }
        }
        val out = svc.key(k)
        val action = "pressed ${k.replace('_', ' ')}"
        AppControlState.log(ctx, fg ?: "", "key", action, if (out.has("error")) out.optString("error") else null)
        if (!out.has("error")) AppControlNotice.acting(ctx, label ?: "the phone", action)
        return out
    }
}
