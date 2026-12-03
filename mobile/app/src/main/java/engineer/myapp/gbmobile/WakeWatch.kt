package engineer.myapp.gbmobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/*
 * WAKE CLAUDE, the phone half (owner 2026-12-03).
 *
 *  - GbNotificationListener reads the notifications of the apps on the owner's LISTEN list (nothing else is read),
 *    keeps the last 500 on the phone (NotifStore) and pushes each new message to her own Ghost Browser server as a
 *    "notification" event (WakeEvents: POST /v1/device/event with the ring's own device auth, queued and retried).
 *    Her server's rules decide whether Claude is woken.
 *  - The server answers through the device ring: /v1/notif/status, list, reply (the notification's own Reply action,
 *    so it works on a locked phone without opening the app), propose (Claude's draft as a notification with Send,
 *    Edit and Discard), listen (NotifCommands).
 */

private const val TAG = "GBWAKE"

/** The listen list and the rest of the phone's Wake Claude state. */
object WakeState {
    private const val PREFS = "gb_wake"
    private fun sp(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun listening(ctx: Context): Set<String> = sp(ctx).getStringSet("listening", emptySet())?.toSet() ?: emptySet()
    fun setListening(ctx: Context, s: Set<String>) { sp(ctx).edit().putStringSet("listening", s).apply() }
    fun update(ctx: Context, add: List<String>, remove: List<String>): Set<String> = synchronized(this) {
        val next = WakeRules.listenUpdate(listening(ctx), add, remove); setListening(ctx, next); next
    }

    /** Is Ghost Browser allowed to read notifications (Android's Notification access)? */
    fun access(ctx: Context): Boolean = try { NotificationManagerCompat.getEnabledListenerPackages(ctx).contains(ctx.packageName) } catch (e: Exception) { false }
    fun connected(): Boolean = GbNotificationListener.instance != null
}

/** Reads a posted notification into a NotifSnap (MessagingStyle first, then the plain title and text). */
object NotifExtract {
    const val EXTRA_TEST = "engineer.myapp.gbmobile.wakeTest"

    fun snap(ctx: Context, sbn: StatusBarNotification): NotifSnap =
        snap(sbn.key, sbn.packageName, InstalledApps.label(ctx, sbn.packageName) ?: sbn.packageName, sbn.postTime, sbn.notification)

    fun snap(key: String, pkg: String, app: String, postTime: Long, n: Notification): NotifSnap {
        val ex: Bundle = n.extras ?: Bundle()
        fun cs(k: String): String = ex.getCharSequence(k)?.toString()?.trim() ?: ""
        val style = try { NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(n) } catch (e: Exception) { null }
        val msgs = style?.messages?.mapNotNull { m ->
            val t = m.text?.toString()?.trim() ?: return@mapNotNull null
            val p: Person? = m.person
            // the owner's own line: no sender (the platform's way), or the style's user by key, else by name when neither has a key
            val self = p == null || (style.user.key != null && p.key == style.user.key) ||
                (p.key == null && style.user.key == null && !p.name.isNullOrBlank() && p.name.toString() == style.user.name?.toString())
            NotifMsg(sender = if (self) (style.user.name?.toString()?.ifBlank { null } ?: "You") else (p?.name?.toString() ?: ""), text = t, at = m.timestamp, fromSelf = self)
        } ?: emptyList()
        val title = cs(Notification.EXTRA_TITLE_BIG).ifBlank { cs(Notification.EXTRA_TITLE) }
        val lines = ex.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)
        val text = cs(Notification.EXTRA_BIG_TEXT).ifBlank { cs(Notification.EXTRA_TEXT) }.ifBlank { lines?.lastOrNull()?.toString()?.trim() ?: "" }
        val flags = n.flags
        val progress = ex.getInt(Notification.EXTRA_PROGRESS_MAX, 0) > 0 || ex.getBoolean(Notification.EXTRA_PROGRESS_INDETERMINATE, false)
        return NotifSnap(
            key = key, pkg = pkg, app = app, postedAt = postTime,
            title = title, text = text,
            conversationTitle = style?.conversationTitle?.toString()?.trim()?.ifBlank { null },
            isGroup = style?.isGroupConversation ?: false,
            messages = msgs,
            canReply = replyAction(n) != null,
            category = n.category,
            ongoing = (flags and Notification.FLAG_ONGOING_EVENT) != 0,
            foregroundService = (flags and Notification.FLAG_FOREGROUND_SERVICE) != 0,
            groupSummary = (flags and Notification.FLAG_GROUP_SUMMARY) != 0,
            progress = progress,
            test = ex.getBoolean(EXTRA_TEST, false),
        )
    }

    /** The action that takes typed text (the Reply): on the notification, else on its Wear extender (WhatsApp puts it there too). */
    fun replyAction(n: Notification): NotificationCompat.Action? {
        fun ok(a: NotificationCompat.Action?) = a != null && a.actionIntent != null && (a.remoteInputs?.any { it.allowFreeFormInput } == true)
        val count = try { NotificationCompat.getActionCount(n) } catch (e: Exception) { 0 }
        val actions = (0 until count).mapNotNull { try { NotificationCompat.getAction(n, it) } catch (e: Exception) { null } }
        actions.firstOrNull { ok(it) && it.semanticAction == NotificationCompat.Action.SEMANTIC_ACTION_REPLY }?.let { return it }
        actions.firstOrNull { ok(it) }?.let { return it }
        val wear = try { NotificationCompat.WearableExtender(n).actions } catch (e: Exception) { emptyList() }
        return wear.firstOrNull { ok(it) }
    }

    fun markReadAction(n: Notification): NotificationCompat.Action? {
        val count = try { NotificationCompat.getActionCount(n) } catch (e: Exception) { 0 }
        return (0 until count).mapNotNull { try { NotificationCompat.getAction(n, it) } catch (e: Exception) { null } }
            .firstOrNull { it.semanticAction == NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ && it.actionIntent != null }
    }
}

/** The last 500 notifications of the listened apps, newest first, in a file on the phone (never anywhere else). */
object NotifStore {
    private const val MAX = 500
    private val lock = Any()
    private fun file(ctx: Context) = File(ctx.filesDir, "wake-notifications.json")

    fun all(ctx: Context): JSONArray = synchronized(lock) { try { JSONArray(file(ctx).readText()) } catch (e: Exception) { JSONArray() } }

    fun add(ctx: Context, entry: JSONObject) = synchronized(lock) {
        val old = all(ctx)
        val out = JSONArray().put(entry)
        for (i in 0 until minOf(old.length(), MAX - 1)) out.put(old.get(i))
        try { file(ctx).writeText(out.toString()) } catch (e: Exception) {}
    }

    fun byKey(ctx: Context, key: String): JSONObject? {
        val a = all(ctx); for (i in 0 until a.length()) { val o = a.optJSONObject(i) ?: continue; if (o.optString("key") == key) return o }
        return null
    }

    fun signatures(ctx: Context): List<String> { val a = all(ctx); return (0 until a.length()).map { a.optJSONObject(it)?.optString("sig") ?: "" } }
    fun clear(ctx: Context) = synchronized(lock) { try { file(ctx).delete() } catch (e: Exception) {} }
}

/**
 * The push channel to the owner's Ghost Browser server: POST {clusterUrl}/v1/device/event with the ring's own
 * device auth (Authorization: Bearer clusterKey, body.deviceId = the ring's device token), as /v1/device/poll and
 * /v1/device/result do. Queued in a file (200 at most, oldest dropped) and retried with backoff while offline.
 */
object WakeEvents {
    private const val MAX = 200
    private val lock = Object()
    @Volatile private var thread: Thread? = null
    private val results = object : LinkedHashMap<String, String>() { override fun removeEldestEntry(e: MutableMap.MutableEntry<String, String>?) = size > 300 }
    @Volatile var lastDelivered: Long = 0; private set
    @Volatile var lastError: String? = null; private set

    private fun file(ctx: Context) = File(ctx.filesDir, "wake-events.json")
    private fun read(ctx: Context): JSONArray = try { JSONArray(file(ctx).readText()) } catch (e: Exception) { JSONArray() }
    private fun write(ctx: Context, a: JSONArray) { try { file(ctx).writeText(a.toString()) } catch (e: Exception) {} }

    fun pending(ctx: Context): Int = synchronized(lock) { read(ctx).length() }

    /** "queued", "delivered" or "failed: …" for an event id this process queued. */
    fun state(id: String): String? = synchronized(results) { results[id] }

    fun enqueue(ctx: Context, type: String, data: JSONObject): String {
        val c = ctx.applicationContext
        val id = "e" + System.currentTimeMillis().toString(36) + java.util.UUID.randomUUID().toString().take(6)
        synchronized(lock) {
            val a = read(c)
            a.put(JSONObject().put("id", id).put("type", type).put("data", data).put("at", System.currentTimeMillis()).put("tries", 0))
            val keep = JSONArray(); val from = maxOf(0, a.length() - MAX)
            for (i in from until a.length()) keep.put(a.get(i))
            write(c, keep)
            lock.notifyAll()
        }
        synchronized(results) { results[id] = "queued" }
        Log.i(TAG, "queued $type $id ${data.toString().take(600)}")
        start(c)
        return id
    }

    /** Wake the sender now (the network came back, the owner signed in). */
    fun kick(ctx: Context) { synchronized(lock) { lock.notifyAll() }; start(ctx.applicationContext) }

    @Synchronized private fun start(ctx: Context) {
        if (thread?.isAlive == true) return
        thread = Thread({ loop(ctx) }, "gb-wake-events").apply { isDaemon = true; start() }
    }

    private fun loop(ctx: Context) {
        var tries = 0
        while (true) {
            val head = synchronized(lock) {
                val a = read(ctx)
                if (a.length() == 0) { try { lock.wait(60_000) } catch (e: InterruptedException) {}; null } else a.optJSONObject(0)
            } ?: continue
            val id = head.optString("id")
            val sp = ctx.getSharedPreferences("gb", Context.MODE_PRIVATE)
            val url = (sp.getString("clusterUrl", "") ?: "").trim().trimEnd('/')
            val key = sp.getString("clusterKey", "") ?: ""
            var notRegistered = false
            val outcome: Int = if (url.isEmpty() || key.isBlank()) { lastError = "Not signed in to your Ghost Browser"; -1 } else try {
                val body = JSONObject().put("deviceId", deviceToken(ctx)).put("type", head.optString("type")).put("data", head.optJSONObject("data") ?: JSONObject())
                var (code, txt) = post(url, key, "/v1/device/event", body)
                // 404 "register first": the server restarted or the ring has not registered yet. Register as the ring does
                // (same device id, same caps), then send again at once.
                if (code == 404 && txt.contains("register first")) {
                    val reg = post(url, key, "/v1/device/register", JSONObject().put("deviceId", deviceToken(ctx)).put("name", Build.MODEL).put("caps", ringCaps(ctx)))
                    Log.i(TAG, "re-registered for events -> ${reg.first}")
                    if (reg.first in 200..299) { val again = post(url, key, "/v1/device/event", body); code = again.first; txt = again.second }
                    notRegistered = code == 404 && txt.contains("register first")
                }
                Log.i(TAG, "POST /v1/device/event $id -> $code ${txt.take(200)}")
                if (code !in 200..299) lastError = "HTTP $code ${txt.take(120)}"
                code
            } catch (e: Exception) { lastError = e.message ?: e.javaClass.simpleName; Log.i(TAG, "POST /v1/device/event $id failed: $lastError"); -1 }

            // 2xx: done. 400/413/422, or 404 for anything but "register first" (an unknown proposal): this event can never be
            // accepted, drop it. Anything else (offline, 401, 403, not registered, 429, 5xx): keep it, retry with backoff.
            val drop = outcome in 200..299 || outcome == 400 || outcome == 413 || outcome == 422 || (outcome == 404 && !notRegistered)
            if (drop) {
                synchronized(lock) {
                    val a = read(ctx); val keep = JSONArray()
                    for (i in 0 until a.length()) { val o = a.optJSONObject(i) ?: continue; if (o.optString("id") != id) keep.put(o) }
                    write(ctx, keep)
                }
                synchronized(results) { results[id] = if (outcome in 200..299) "delivered" else "failed: HTTP $outcome (dropped)" }
                if (outcome in 200..299) { lastDelivered = System.currentTimeMillis(); lastError = null }
                tries = 0
            } else {
                synchronized(results) { results[id] = "failed: ${lastError ?: "HTTP $outcome"} (will retry)" }
                val wait = WakeBackoff.delayMs(tries++)
                synchronized(lock) { try { lock.wait(wait) } catch (e: InterruptedException) {} }
            }
        }
    }

    private fun post(url: String, key: String, path: String, body: JSONObject): Pair<Int, String> {
        val c = java.net.URL(url + path).openConnection() as java.net.HttpURLConnection
        c.requestMethod = "POST"; c.connectTimeout = 15000; c.readTimeout = 20000; c.doOutput = true
        c.setRequestProperty("Authorization", "Bearer $key"); c.setRequestProperty("Accept", "application/json")
        c.setRequestProperty("Content-Type", "application/json")
        c.outputStream.use { it.write(body.toString().toByteArray()) }
        val code = c.responseCode
        val txt = try { (if (code in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: "" } catch (e: Exception) { "" }
        return code to txt
    }

    /** The caps the ring registers with (GbService.caps): the app's saved ones plus the live features. */
    private fun ringCaps(ctx: Context): JSONObject {
        val saved = try { JSONObject(ctx.getSharedPreferences("gb", Context.MODE_PRIVATE).getString("ringCaps", null) ?: "") } catch (e: Exception) {
            JSONObject().put("platform", "android").put("mobileApp", true).put("model", false).put("realIp", true)
                .put("profiles", JSONArray().put("default")).put("features", JSONArray().put("native_tap"))
        }
        return NotifCommands.addCapsFeature(AppCommands.addCapsFeature(saved))
    }

    /** The ring's device id: the same token GbService registers with (created the same way if the ring never ran). */
    fun deviceToken(ctx: Context): String {
        val sp = ctx.getSharedPreferences("gb", Context.MODE_PRIVATE)
        var t = sp.getString("token", null)
        if (t == null) { t = java.util.UUID.randomUUID().toString().replace("-", "").substring(0, 24); sp.edit().putString("token", t).apply() }
        return t
    }
}

/**
 * Android's notification listener. Bound by the system once the owner grants Notification access; it lives in the
 * app's process, so events flow even when the app and the ring are closed.
 */
class GbNotificationListener : NotificationListenerService() {
    companion object {
        @Volatile var instance: GbNotificationListener? = null
        val dedupe = NotifDeduper()
        @Volatile private var seeded = false
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        instance = this
        if (!seeded) { seeded = true; dedupe.seed(NotifStore.signatures(applicationContext)) }
        Log.i(TAG, "listener connected")
        WakeEvents.kick(applicationContext)
    }

    override fun onListenerDisconnected() {
        instance = null
        Log.i(TAG, "listener disconnected")
        super.onListenerDisconnected()
    }

    override fun onDestroy() { if (instance === this) instance = null; super.onDestroy() }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        sbn ?: return
        val ctx = applicationContext
        // Read: the apps in her Wake Claude rules (they wake Claude) and the apps she allowed in Control other apps
        // (Claude may read and answer their notifications over MCP, no rule needed; owner 2026-12-03). Nothing else.
        val ruleApps = WakeState.listening(ctx)
        val readable = ruleApps + AppControlState.allowed(ctx)
        // cheap first gate: nothing is read from an app the owner did not pick
        if (sbn.packageName != ctx.packageName && sbn.packageName !in readable) return
        try {
            val s = NotifExtract.snap(ctx, sbn)
            val why = WakeRules.skipReason(s, ctx.packageName, readable)
            if (why != null) {
                if (why == "the owner's own message") remember(ctx, s, null)   // the conversation as it is now, for /v1/notif/list
                if (s.pkg != ctx.packageName) Log.d(TAG, "skip ${s.pkg}: $why")
                return
            }
            if (!dedupe.firstTime(WakeRules.signature(s))) return
            // an allowed app without a rule: kept on the phone for app_notifications, never sent to wake anyone
            if (s.pkg != ctx.packageName && s.pkg !in ruleApps) { remember(ctx, s, null); return }
            val data = WakeRules.eventData(s)
            val eventId = WakeEvents.enqueue(ctx, "notification", data)
            remember(ctx, s, eventId)
        } catch (e: Exception) { Log.w(TAG, "read failed for ${sbn.packageName}: ${e.message}") }
    }

    private fun remember(ctx: Context, s: NotifSnap, eventId: String?) {
        val o = WakeRules.eventData(s).put("sig", WakeRules.signature(s))
        if (eventId != null) o.put("eventId", eventId) else o.put("noEvent", true)
        NotifStore.add(ctx, o)
    }

    fun activeByKey(key: String): StatusBarNotification? = try { activeNotifications?.firstOrNull { it.key == key } } catch (e: Exception) { null }
    fun activeKeys(): Set<String> = try { activeNotifications?.map { it.key }?.toSet() ?: emptySet() } catch (e: Exception) { emptySet() }
    fun active(): List<StatusBarNotification> = try { activeNotifications?.toList() ?: emptyList() } catch (e: Exception) { emptyList() }
}

/** The device paths /v1/notif/... (contract B), called by GbService.dispatch from the ring. */
object NotifCommands {
    const val PREFIX = "/v1/notif/"

    /** "notif_watch" goes into the ring caps only while the listener is connected. */
    fun addCapsFeature(caps: JSONObject): JSONObject {
        val old = caps.optJSONArray("features") ?: JSONArray()
        val f = JSONArray()
        for (i in 0 until old.length()) if (old.optString(i) != "notif_watch") f.put(old.get(i))
        if (WakeState.connected()) f.put("notif_watch")
        caps.put("features", f)
        return caps
    }

    fun handle(ctx: Context, path: String, body: JSONObject): String =
        try { run(ctx.applicationContext, path.removePrefix(PREFIX).trim('/'), body).toString() }
        catch (e: Exception) { JSONObject().put("error", "Reading notifications failed on the phone: ${e.message ?: e.javaClass.simpleName}").toString() }

    private fun err(msg: String, vararg flags: Pair<String, Any>): JSONObject { val o = JSONObject().put("error", msg); for ((k, v) in flags) o.put(k, v); return o }
    private const val OFF = "Notification access is off for Ghost Browser on the phone. Open Ghost Browser: Settings, Wake Claude, Setup, and allow it."

    private fun listeningJson(ctx: Context): JSONArray {
        val a = JSONArray()
        for (p in WakeState.listening(ctx).sorted()) a.put(JSONObject().put("pkg", p).put("label", InstalledApps.label(ctx, p) ?: p))
        return a
    }

    fun run(ctx: Context, name: String, body: JSONObject): JSONObject = when (name) {
        "status" -> JSONObject().put("access", WakeState.access(ctx)).put("connected", WakeState.connected())
            .put("listening", listeningJson(ctx)).put("recent", NotifStore.all(ctx).length()).put("pendingEvents", WakeEvents.pending(ctx))
        "list" -> list(ctx, body)
        "reply" -> reply(ctx, body.optString("key"), body.optString("text"), body.optBoolean("markRead", false))
        "propose" -> WakeProposals.show(ctx, body)
        "listen" -> {
            fun strs(k: String) = body.optJSONArray(k)?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
            WakeState.update(ctx, strs("add"), strs("remove"))
            JSONObject().put("listening", listeningJson(ctx))
        }
        else -> err("Unknown notification command $name. Known: status, list, reply, propose, listen.", "unknown" to true)
    }

    private fun list(ctx: Context, body: JSONObject): JSONObject {
        val limit = WakeRules.clampLimit(if (body.has("limit")) body.optInt("limit") else null)
        val pkg = body.optString("pkg", "").ifBlank { null }
        val chat = body.optString("chat", "").ifBlank { null }
        val since = if (body.has("since")) body.optLong("since") else null
        val active = GbNotificationListener.instance?.activeKeys() ?: emptySet()
        val all = NotifStore.all(ctx); val out = JSONArray()
        for (i in 0 until all.length()) {
            if (out.length() >= limit) break
            val o = all.optJSONObject(i) ?: continue
            if (!WakeRules.listMatches(o, pkg, chat, since)) continue
            val c = JSONObject(o.toString()); c.remove("sig"); c.remove("eventId"); c.remove("noEvent")
            out.put(c.put("active", o.optString("key") in active))
        }
        return JSONObject().put("notifications", out).put("access", WakeState.access(ctx))
    }

    /**
     * Answer through the notification's own Reply action: the text goes into its RemoteInput and its PendingIntent fires,
     * exactly what the Reply button in the shade does. No app is opened, so it works on a locked phone.
     * If that notification is gone, an active one of the same chat (same app) is used; else {gone:true}.
     */
    fun reply(ctx: Context, key: String, text: String, markRead: Boolean): JSONObject {
        if (text.isBlank()) return err("Nothing to send: text is empty.")
        val l = GbNotificationListener.instance ?: return err(OFF, "access" to false, "noAccess" to true)
        val exact = if (key.isNotBlank()) l.activeByKey(key) else null
        var sbn = exact
        if (sbn == null || NotifExtract.replyAction(sbn.notification) == null) {
            val known = NotifStore.byKey(ctx, key)
            if (known != null) {
                val chat = known.optString("chat"); val pkg = known.optString("pkg")
                sbn = l.active().firstOrNull { it.packageName == pkg && NotifExtract.replyAction(it.notification) != null &&
                    WakeRules.chat(NotifExtract.snap(ctx, it)) == chat }
            } else sbn = null
        }
        if (sbn == null && exact != null) return err("That notification has no Reply action: answer in the app itself (app control).", "noReply" to true)
        if (sbn == null) return err("That notification is no longer on the phone (read, dismissed or replaced), so it cannot be answered from the notification. Open the app instead (app control).", "gone" to true)
        val action = NotifExtract.replyAction(sbn.notification) ?: return err("That notification has no Reply action: answer in the app itself (app control).", "noReply" to true)
        val inputs = action.remoteInputs ?: emptyArray()
        val intent = Intent()
        val results = Bundle()
        for (ri in inputs) if (ri.allowFreeFormInput) results.putCharSequence(ri.resultKey, text)
        RemoteInput.addResultsToIntent(inputs, intent, results)
        try { RemoteInput.setResultsSource(intent, RemoteInput.SOURCE_FREE_FORM_INPUT) } catch (e: Exception) {}
        try { action.actionIntent!!.send(ctx, 0, intent) }
        catch (e: PendingIntent.CanceledException) { return err("The app no longer accepts replies from that notification.", "gone" to true) }
        var markedRead = false
        if (markRead) NotifExtract.markReadAction(sbn.notification)?.actionIntent?.let { pi -> try { pi.send(); markedRead = true } catch (e: Exception) {} }
        Log.i(TAG, "replied to ${sbn.packageName} key=${sbn.key} (${text.length} chars)")
        return JSONObject().put("ok", true).put("sent", true).put("key", sbn.key).put("markedRead", markedRead)
    }
}

/**
 * CHECKPOINT MODE: Claude's draft as a heads-up notification "Claude's reply to <chat> (<app>)" with Send, Edit and
 * Discard. Send and Edit answer through the ORIGINAL notification's Reply action; the decision goes back to the server
 * as a "proposal.decided" event. If the original is gone, nothing is sent behind her back: the draft is copied and a
 * notification opens the app so she can paste it; the server hears "failed" with the reason (gone / noReply).
 */
object WakeProposals {
    private const val CHANNEL = "gb_wake_proposals"
    private const val PREFS = "gb_wake_proposals"
    const val ACTION_SEND = "engineer.myapp.gbmobile.WAKE_SEND"
    const val ACTION_EDIT = "engineer.myapp.gbmobile.WAKE_EDIT"
    const val ACTION_DISCARD = "engineer.myapp.gbmobile.WAKE_DISCARD"
    const val EXTRA_ID = "proposalId"
    const val INPUT_KEY = "gb_wake_edit"

    private fun sp(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun nm(ctx: Context) = ctx.getSystemService(NotificationManager::class.java)
    private fun notifId(id: String) = 5500 + (id.hashCode() and 0xFFFF)

    fun channel(ctx: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm(ctx).getNotificationChannel(CHANNEL) == null)
            nm(ctx).createNotificationChannel(NotificationChannel(CHANNEL, "Claude's replies to approve", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "A reply Claude wrote, with Send, Edit and Discard"
            })
    }

    fun get(ctx: Context, id: String): JSONObject? = sp(ctx).getString(id, null)?.let { try { JSONObject(it) } catch (e: Exception) { null } }

    fun show(ctx: Context, body: JSONObject): JSONObject {
        val id = body.optString("proposalId").ifBlank { return JSONObject().put("error", "proposalId is required") }
        val text = body.optString("text")
        if (text.isBlank()) return JSONObject().put("error", "text is required")
        val p = JSONObject().put("proposalId", id).put("key", body.optString("key")).put("pkg", body.optString("pkg"))
            .put("app", body.optString("app").ifBlank { InstalledApps.label(ctx, body.optString("pkg")) ?: body.optString("pkg") })
            .put("chat", body.optString("chat")).put("text", text).put("why", body.optString("why")).put("at", System.currentTimeMillis())
        sp(ctx).edit().putString(id, p.toString()).apply()
        return try { post(ctx, p); JSONObject().put("shown", true) }
        catch (e: SecurityException) { JSONObject().put("error", "Notifications are not allowed for Ghost Browser on this phone.").put("shown", false) }
    }

    private fun pi(ctx: Context, action: String, id: String, mutable: Boolean): PendingIntent {
        val i = Intent(ctx, WakeProposalReceiver::class.java).setAction(action).putExtra(EXTRA_ID, id)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (mutable && Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else if (mutable) 0 else PendingIntent.FLAG_IMMUTABLE)
        return PendingIntent.getBroadcast(ctx, (action + id).hashCode(), i, flags)
    }

    private fun post(ctx: Context, p: JSONObject) {
        channel(ctx)
        val id = p.optString("proposalId"); val chat = p.optString("chat").ifBlank { "the chat" }; val app = p.optString("app")
        val text = p.optString("text"); val why = p.optString("why")
        val big = if (why.isNotBlank()) "$text\n\n($why)" else text
        val open = PendingIntent.getActivity(ctx, ("open$id").hashCode(),
            Intent(ctx, WakeClaudeActivity::class.java).putExtra("tab", 3).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val edit = NotificationCompat.Action.Builder(android.R.drawable.ic_menu_edit, "Edit", pi(ctx, ACTION_EDIT, id, true))
            .addRemoteInput(RemoteInput.Builder(INPUT_KEY).setLabel("Your reply to $chat").build())
            .setAllowGeneratedReplies(false).build()
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle("Claude's reply to $chat" + if (app.isNotBlank()) " ($app)" else "")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(big))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(false).setOnlyAlertOnce(true)
            .setContentIntent(open)
            .addAction(android.R.drawable.ic_menu_send, "Send", pi(ctx, ACTION_SEND, id, false))
            .addAction(edit)
            .addAction(android.R.drawable.ic_menu_delete, "Discard", pi(ctx, ACTION_DISCARD, id, false))
            .build()
        nm(ctx).notify(notifId(id), n)
    }

    private fun done(ctx: Context, id: String, title: String, text: String, open: PendingIntent?) {
        channel(ctx)
        val b = NotificationCompat.Builder(ctx, CHANNEL).setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle(title).setContentText(text).setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(NotificationCompat.PRIORITY_LOW).setOnlyAlertOnce(true).setAutoCancel(true)
        if (open != null) b.setContentIntent(open).setTimeoutAfter(10 * 60_000L) else b.setTimeoutAfter(5000)
        try { nm(ctx).notify(notifId(id), b.build()) } catch (e: SecurityException) {}
    }

    /**
     * The owner decided (in the notification or on the Runs tab). [p] is the stored proposal, or the server's copy when
     * this phone never showed it. Returns the outcome in her words.
     */
    fun decide(ctx: Context, p: JSONObject, decision: String, edited: String?): String {
        val id = p.optString("proposalId").ifBlank { p.optString("id") }
        val chat = p.optString("chat").ifBlank { "the chat" }
        val app = p.optString("app").ifBlank { InstalledApps.label(ctx, p.optString("pkg")) ?: "the app" }
        val text = (edited ?: p.optString("text")).trim()
        sp(ctx).edit().remove(id).apply()
        if (decision == "discarded" || text.isEmpty()) {
            WakeEvents.enqueue(ctx, "proposal.decided", JSONObject().put("proposalId", id).put("decision", "discarded"))
            try { nm(ctx).cancel(notifId(id)) } catch (e: Exception) {}
            return "Discarded."
        }
        val r = NotifCommands.reply(ctx, p.optString("key"), text, false)
        return if (r.optBoolean("sent")) {
            val d = if (edited != null && edited.trim() != p.optString("text").trim()) "edited-sent" else "sent"
            WakeEvents.enqueue(ctx, "proposal.decided", JSONObject().put("proposalId", id).put("decision", d).put("text", text))
            done(ctx, id, "Sent to $chat", text, null)
            "Sent to $chat."
        } else {
            // Not behind her back: the reply is copied, a tap opens the app to paste it; the server hears why.
            try { (ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("Claude's reply", text)) } catch (e: Exception) {}
            val launch = ctx.packageManager.getLaunchIntentForPackage(p.optString("pkg"))?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val open = launch?.let { PendingIntent.getActivity(ctx, ("paste$id").hashCode(), it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT) }
            val why = r.optString("error")
            WakeEvents.enqueue(ctx, "proposal.decided", JSONObject().put("proposalId", id).put("decision", "failed")
                .put("reason", if (r.optBoolean("gone")) "gone" else if (r.optBoolean("noReply")) "noReply" else "error").put("error", why).put("text", text))
            val reason = if (r.optBoolean("noReply")) "the $app notification has no Reply" else if (r.optBoolean("gone")) "the $app notification is gone" else why
            done(ctx, id, "Not sent to $chat", "Not sent: $reason. The reply is copied: tap to open $app and paste it there.", open)
            "Not sent: $reason. The reply is copied; open $app and paste it."
        }
    }
}

/** Send / Edit / Discard on a proposal notification. */
class WakeProposalReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val ctx = context.applicationContext
        val id = intent.getStringExtra(WakeProposals.EXTRA_ID) ?: return
        val p = WakeProposals.get(ctx, id) ?: return
        val decision = when (intent.action) { WakeProposals.ACTION_SEND -> "sent"; WakeProposals.ACTION_EDIT -> "edited-sent"; else -> "discarded" }
        val edited = if (intent.action == WakeProposals.ACTION_EDIT) RemoteInput.getResultsFromIntent(intent)?.getCharSequence(WakeProposals.INPUT_KEY)?.toString() else null
        if (intent.action == WakeProposals.ACTION_EDIT && edited.isNullOrBlank()) return
        val pending = goAsync()
        Thread { try { WakeProposals.decide(ctx, p, decision, edited) } finally { pending.finish() } }.start()
    }
}

/**
 * Setup, "Send a test notification": a chat message from Ghost Browser itself, built like a messenger's (MessagingStyle,
 * a Reply action), marked as a test so the listener lets it through though it is Ghost Browser's own. Its Reply works:
 * the answer appears in the conversation, the way a messenger shows it.
 */
object WakeTest {
    private const val CHANNEL = "gb_wake_test"
    const val ACTION_REPLY = "engineer.myapp.gbmobile.WAKE_TEST_REPLY"
    const val INPUT_KEY = "gb_wake_test_reply"
    const val TAG_TEST = "gb_wake_test"
    private const val ID = 5401
    private val history = ArrayList<NotificationCompat.MessagingStyle.Message>()
    private val me = Person.Builder().setName("You").setKey("me").build()
    private val anna = Person.Builder().setName("Anna (test)").setKey("anna").build()

    private fun nm(ctx: Context) = ctx.getSystemService(NotificationManager::class.java)

    fun post(ctx: Context, reply: String? = null): Long {
        val c = ctx.applicationContext
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm(c).getNotificationChannel(CHANNEL) == null)
            nm(c).createNotificationChannel(NotificationChannel(CHANNEL, "Wake Claude test", NotificationManager.IMPORTANCE_DEFAULT))
        val now = System.currentTimeMillis()
        synchronized(history) {
            if (reply == null) { history.clear(); history.add(NotificationCompat.MessagingStyle.Message("Hi! This is a test message from Ghost Browser. Are you free tomorrow?", now, anna)) }
            else history.add(NotificationCompat.MessagingStyle.Message(reply, now, null as Person?))
        }
        val style = NotificationCompat.MessagingStyle(me)
        synchronized(history) { history.forEach { style.addMessage(it) } }
        val replyPi = PendingIntent.getBroadcast(c, 5402, Intent(c, WakeTestReplyReceiver::class.java).setAction(ACTION_REPLY),
            PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0))
        val action = NotificationCompat.Action.Builder(android.R.drawable.ic_menu_send, "Reply", replyPi)
            .addRemoteInput(RemoteInput.Builder(INPUT_KEY).setLabel("Reply").build())
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY).setShowsUserInterface(false).build()
        val extras = Bundle().apply { putBoolean(NotifExtract.EXTRA_TEST, true) }
        val n = NotificationCompat.Builder(c, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setStyle(style)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .addAction(action).addExtras(extras)
            .setOnlyAlertOnce(reply != null)
            .build()
        try { nm(c).notify(TAG_TEST, ID, n) } catch (e: SecurityException) {}
        return now
    }
}

class WakeTestReplyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(WakeTest.INPUT_KEY)?.toString() ?: return
        Log.i(TAG, "test chat got a reply (${text.length} chars)")
        WakeTest.post(context, text)
    }
}

/** The system's Notification access screen, straight at Ghost Browser's switch where the phone has that page. */
fun openNotificationAccess(ctx: Context) {
    val cn = ComponentName(ctx, GbNotificationListener::class.java).flattenToString()
    val detail = if (Build.VERSION.SDK_INT >= 30) Intent(android.provider.Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
        .putExtra(android.provider.Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, cn) else null
    for (i in listOfNotNull(detail, Intent(android.provider.Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)))
        try { ctx.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return } catch (e: Exception) {}
}
