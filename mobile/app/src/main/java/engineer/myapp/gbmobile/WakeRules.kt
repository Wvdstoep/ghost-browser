package engineer.myapp.gbmobile

import org.json.JSONArray
import org.json.JSONObject

/*
 * WAKE CLAUDE, the phone half (owner 2026-12-03): "Ghost Browser keeps an eye on the notifications; when a
 * WhatsApp arrives it wakes Claude to check it and respond if needed, as I decide in the scheduler".
 *
 * The pure parts, kept apart from Android so they are tested on the JVM:
 *  - which notification becomes an event (only apps on the owner's LISTEN list; never ongoing, progress,
 *    foreground-service or group-summary ones; never Ghost Browser's own, except its test message);
 *  - the event's data (MessagingStyle: chat, sender and text of the newest message, the last 10 messages);
 *  - one event per new message: a re-post of the same message (read, re-sorted, "only alert once") is not news;
 *  - the listen list and the /v1/notif/list filter.
 * The rules themselves (chats, keywords, quiet hours, bundle window, cool-down, cap, mode) live on the server.
 */

/** One message of a MessagingStyle notification. [fromSelf]: written by the owner (the app's own reply line). */
data class NotifMsg(val sender: String, val text: String, val at: Long, val fromSelf: Boolean = false)

/** A posted notification, read into plain values (see NotifExtract for the Android side). */
data class NotifSnap(
    val key: String,
    val pkg: String,
    val app: String,
    val postedAt: Long,
    val title: String = "",
    val text: String = "",
    val conversationTitle: String? = null,
    val isGroup: Boolean = false,
    val messages: List<NotifMsg> = emptyList(),
    val canReply: Boolean = false,
    val category: String? = null,
    val ongoing: Boolean = false,
    val foregroundService: Boolean = false,
    val groupSummary: Boolean = false,
    val progress: Boolean = false,
    val test: Boolean = false,
)

object WakeRules {
    const val MAX_MESSAGES = 10
    private val SKIP_CATEGORIES = setOf("progress", "service", "transport", "sys", "call", "navigation", "stopwatch", "location_sharing")

    /** Why this notification is NOT an event (null = it is one). */
    fun skipReason(n: NotifSnap, ownPkg: String, listening: Set<String>): String? = when {
        n.pkg == ownPkg && !n.test -> "own"
        n.pkg != ownPkg && n.pkg !in listening -> "not listening"
        n.groupSummary -> "group summary"
        n.ongoing -> "ongoing"
        n.foregroundService -> "foreground service"
        n.progress -> "progress"
        n.category != null && n.category in SKIP_CATEGORIES -> "category ${n.category}"
        newest(n)?.fromSelf == true -> "the owner's own message"
        newestText(n).isBlank() -> "no text"
        else -> null
    }

    fun newest(n: NotifSnap): NotifMsg? = n.messages.lastOrNull()
    private fun newestText(n: NotifSnap): String = newest(n)?.text ?: n.text

    /** The chat: the conversation title (groups, and apps that name the chat), else the title (the sender in a 1:1 chat). */
    fun chat(n: NotifSnap): String = n.conversationTitle?.takeIf { it.isNotBlank() } ?: n.title

    /** Who wrote the newest message: its sender, else the title. */
    fun sender(n: NotifSnap): String = newest(n)?.sender?.takeIf { it.isNotBlank() } ?: n.title

    /** One per message: the same message re-posted (read, updated silently) has the same signature. */
    fun signature(n: NotifSnap): String {
        val m = newest(n)
        return if (m != null) "${n.pkg}|${chat(n)}|${m.sender}|${m.at}|${m.text}" else "${n.pkg}|${n.key}|${n.title}|${n.text}"
    }

    /** The event's data (contract A, type "notification"). */
    fun eventData(n: NotifSnap): JSONObject {
        val o = JSONObject()
            .put("key", n.key).put("pkg", n.pkg).put("app", n.app).put("postedAt", n.postedAt)
            .put("chat", chat(n)).put("sender", sender(n)).put("text", newestText(n))
            .put("isGroup", n.isGroup).put("canReply", n.canReply)
            .put("category", n.category ?: JSONObject.NULL).put("ongoing", false)
        if (n.messages.isNotEmpty()) {
            val arr = JSONArray()
            for (m in n.messages.takeLast(MAX_MESSAGES)) {
                val mo = JSONObject().put("sender", m.sender).put("text", m.text).put("at", m.at)
                if (m.fromSelf) mo.put("fromSelf", true)
                arr.put(mo)
            }
            o.put("messages", arr)
        }
        if (n.test) o.put("test", true)
        return o
    }

    /** The listen list after {add, remove}; blanks dropped. */
    fun listenUpdate(current: Set<String>, add: List<String>, remove: List<String>): Set<String> =
        (current + add.map { it.trim() }.filter { it.isNotEmpty() }) - remove.map { it.trim() }.toSet()

    /** /v1/notif/list's filter on a stored notification: pkg exact, chat contains (any case), posted since. */
    fun listMatches(o: JSONObject, pkg: String?, chat: String?, since: Long?): Boolean {
        if (!pkg.isNullOrBlank() && o.optString("pkg") != pkg) return false
        if (!chat.isNullOrBlank() && !o.optString("chat").contains(chat.trim(), ignoreCase = true)) return false
        if (since != null && since > 0 && o.optLong("postedAt") < since) return false
        return true
    }

    fun clampLimit(limit: Int?): Int = when { limit == null || limit <= 0 -> 30; limit > 200 -> 200; else -> limit }
}

/** Remembers the last [max] signatures: the same message seen again is not a new event. */
class NotifDeduper(private val max: Int = 400) {
    private val seen = object : LinkedHashMap<String, Boolean>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?) = size > max
    }

    /** True the first time this signature is seen. */
    @Synchronized fun firstTime(sig: String): Boolean {
        if (seen.containsKey(sig)) { seen[sig] = true; return false }
        seen[sig] = true
        return true
    }

    @Synchronized fun seed(sigs: Iterable<String>) { for (s in sigs) if (s.isNotEmpty()) seen[s] = true }
}

/** The retry wait for an undelivered event: 2 s doubling to 5 min. */
object WakeBackoff {
    fun delayMs(tries: Int): Long = (2000L shl (tries.coerceIn(0, 8))).coerceAtMost(300_000L)
}

/**
 * One rule as the Rules editor shows it. The rules live on the server (GET/POST/PATCH /v1/wake/rules, wake.js), whose
 * schema is: name, enabled, apps, chats {include, exclude}, groups, keywords, quiet {from, to, tz} | null, bundleSec,
 * cooldownSec, dailyCap (1..500), mode, guidance, routineId. The server refuses any other field, so exactly these
 * are written. The editor shows the cool-down in minutes.
 */
data class WakeRuleForm(
    val id: String? = null,
    val name: String = "",
    val enabled: Boolean = false,
    val apps: List<String> = emptyList(),
    val chatsInclude: List<String> = emptyList(),
    val chatsExclude: List<String> = emptyList(),
    val groups: Boolean = false,
    val keywords: List<String> = emptyList(),
    val quietFrom: String = "",
    val quietTo: String = "",
    val bundleSeconds: Int = 90,
    val cooldownMinutes: Int = 5,
    val dailyCap: Int = 30,
    val mode: String = "checkpoint",
    val guidance: String = "",
    val routineId: String? = null,
) {
    companion object {
        val MODES = listOf("observe", "checkpoint", "act")
        fun modeLine(m: String): String = when (m) {
            "observe" -> "Claude reads and tells you what matters; it never answers."
            "act" -> "Claude answers by itself, following your guidance."
            else -> "Claude writes a reply; you approve it on the phone (Send, Edit or Discard)."
        }

        private fun strs(o: JSONObject?, key: String): List<String> {
            val a = o?.optJSONArray(key) ?: return emptyList()
            return (0 until a.length()).map { a.optString(it).trim() }.filter { it.isNotEmpty() }
        }

        /** "Mum, Work team; Anna" -> [Mum, Work team, Anna] (commas, semicolons or new lines). */
        fun splitList(s: String): List<String> = s.split(',', ';', '\n').map { it.trim() }.filter { it.isNotEmpty() }.distinct()

        /** "7:5" -> "07:05"; anything else -> "" (no quiet hours). */
        fun normTime(s: String): String {
            val m = Regex("""^\s*(\d{1,2})[:.h](\d{1,2})\s*$""").find(s) ?: Regex("""^\s*(\d{1,2})\s*$""").find(s) ?: return ""
            val h = m.groupValues[1].toInt(); val mi = m.groupValues.getOrNull(2)?.takeIf { it.isNotEmpty() }?.toInt() ?: 0
            if (h !in 0..23 || mi !in 0..59) return ""
            return "%02d:%02d".format(h, mi)
        }

        fun fromJson(o: JSONObject): WakeRuleForm {
            val chats = o.optJSONObject("chats")
            val quiet = o.optJSONObject("quiet")
            return WakeRuleForm(
                id = o.optString("id").ifBlank { null },
                name = o.optString("name"),
                enabled = o.optBoolean("enabled", false),
                apps = strs(o, "apps"),
                chatsInclude = strs(chats, "include"),
                chatsExclude = strs(chats, "exclude"),
                groups = o.optBoolean("groups", false),
                keywords = strs(o, "keywords"),
                quietFrom = normTime(quiet?.optString("from") ?: ""),
                quietTo = normTime(quiet?.optString("to") ?: ""),
                bundleSeconds = o.optInt("bundleSec", 90),
                cooldownMinutes = (o.optInt("cooldownSec", 300) + 59) / 60,
                dailyCap = o.optInt("dailyCap", 30),
                mode = o.optString("mode").takeIf { it in MODES } ?: "checkpoint",
                guidance = o.optString("guidance"),
                routineId = o.optString("routineId").takeIf { it.isNotBlank() && !o.isNull("routineId") },
            )
        }
    }

    /** What the editor can save. Null = fine, else the reason in her words. */
    fun problem(): String? = when {
        name.isBlank() -> "Give the rule a name."
        apps.isEmpty() -> "Pick at least one app."
        (quietFrom.isEmpty()) != (quietTo.isEmpty()) -> "Quiet hours need both a start and an end (or neither)."
        enabled && routineId == null -> "Pick a routine before switching the rule on."
        else -> null
    }

    /** The body for POST / PATCH /v1/wake/rules. [tz]: the phone's time zone id, for the quiet hours. */
    fun toJson(tz: String): JSONObject = JSONObject()
        .put("name", name.trim().take(80)).put("enabled", enabled)
        .put("apps", JSONArray(apps))
        .put("chats", JSONObject().put("include", JSONArray(chatsInclude)).put("exclude", JSONArray(chatsExclude)))
        .put("groups", groups).put("keywords", JSONArray(keywords))
        .put("quiet", if (quietFrom.isNotEmpty() && quietTo.isNotEmpty()) JSONObject().put("from", quietFrom).put("to", quietTo).put("tz", tz) else JSONObject.NULL)
        .put("bundleSec", bundleSeconds.coerceIn(0, 3600)).put("cooldownSec", (cooldownMinutes * 60).coerceIn(0, 86400))
        .put("dailyCap", dailyCap.coerceIn(1, 500)).put("mode", mode).put("guidance", guidance.trim())
        .put("routineId", routineId ?: JSONObject.NULL)
}

/**
 * What kind of app a rule is about, so the editor asks the right thing (owner 2026-12-03: a Gmail rule showed
 * "chats" and "group chats"). Known chat and mail apps by package; else what its notifications said they were.
 */
enum class WakeAppKind {
    CHAT, MAIL, OTHER;
    companion object {
        private val CHAT_PKGS = setOf(
            "com.whatsapp", "com.whatsapp.w4b", "com.facebook.orca", "com.facebook.mlite", "org.telegram.messenger", "org.thoughtcrime.securesms",
            "com.google.android.apps.messaging", "com.samsung.android.messaging", "com.android.mms", "com.viber.voip", "com.instagram.android",
            "com.discord", "com.Slack", "com.microsoft.teams", "com.snapchat.android", "com.tencent.mm", "jp.naver.line.android", "com.google.android.apps.dynamite")
        private val MAIL_PKGS = setOf(
            "com.google.android.gm", "com.microsoft.office.outlook", "com.samsung.android.email.provider", "ch.protonmail.android",
            "com.yahoo.mobile.client.android.mail", "com.readdle.spark", "com.fsck.k9", "net.thunderbird.android", "com.google.android.gm.lite")

        /** By package; [category] is the Android notification category seen for it ("msg", "email"), if any. */
        fun of(pkg: String, category: String? = null): WakeAppKind = when {
            pkg in CHAT_PKGS -> CHAT
            pkg in MAIL_PKGS -> MAIL
            category == "msg" -> CHAT
            category == "email" -> MAIL
            else -> OTHER
        }

        fun of(ctx: android.content.Context, pkg: String): WakeAppKind {
            val a = NotifStore.all(ctx)
            val cat = (a.length() - 1 downTo 0).asSequence().mapNotNull { a.optJSONObject(it) }.firstOrNull { it.optString("pkg") == pkg }?.optString("category")
            return of(pkg, cat)
        }
    }
}
