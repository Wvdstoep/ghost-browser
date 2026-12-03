package engineer.myapp.gbmobile

import android.app.Notification
import android.app.PendingIntent
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** 2026-12-03, Wake Claude: which notification becomes an event, what the event says, one event per message. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class WakeRulesTest {
    private val own = "engineer.myapp.gbmobile"
    private val wa = "com.whatsapp"
    private val ctx get() = RuntimeEnvironment.getApplication()

    private fun chat(vararg msgs: NotifMsg, conv: String? = null, group: Boolean = false, key: String = "0|com.whatsapp|1|anna|10", pkg: String = wa) =
        NotifSnap(key = key, pkg = pkg, app = "WhatsApp", postedAt = 1000, title = "Anna", text = msgs.lastOrNull()?.text ?: "",
            conversationTitle = conv, isGroup = group, messages = msgs.toList(), canReply = true, category = "msg")

    // ── which notifications are events ──
    @Test fun onlyAppsOnTheListenListAreEvents() {
        val n = chat(NotifMsg("Anna", "Hoi", 1))
        assertNull(WakeRules.skipReason(n, own, setOf(wa)))
        assertEquals("not listening", WakeRules.skipReason(n, own, setOf("org.telegram.messenger")))
        assertEquals("not listening", WakeRules.skipReason(n, own, emptySet()))
    }

    @Test fun ongoingProgressServiceAndSummariesAreNeverEvents() {
        val base = chat(NotifMsg("Anna", "Hoi", 1))
        assertEquals("ongoing", WakeRules.skipReason(base.copy(ongoing = true), own, setOf(wa)))
        assertEquals("foreground service", WakeRules.skipReason(base.copy(foregroundService = true), own, setOf(wa)))
        assertEquals("group summary", WakeRules.skipReason(base.copy(groupSummary = true), own, setOf(wa)))
        assertEquals("progress", WakeRules.skipReason(base.copy(progress = true), own, setOf(wa)))
        assertEquals("category progress", WakeRules.skipReason(base.copy(category = "progress"), own, setOf(wa)))
        assertEquals("no text", WakeRules.skipReason(NotifSnap("k", wa, "WhatsApp", 1, title = "Checking for new messages"), own, setOf(wa)))
    }

    @Test fun ghostBrowsersOwnAreSkippedExceptItsTestMessage() {
        val mine = chat(NotifMsg("Anna (test)", "Hi", 1), pkg = own)
        assertEquals("own", WakeRules.skipReason(mine, own, setOf(own)))
        assertNull(WakeRules.skipReason(mine.copy(test = true), own, emptySet()))
    }

    @Test fun theOwnersOwnReplyIsNotAnEvent() {
        // after a reply from the notification, Messages re-posts it with the owner's line last: no wake-up for that
        val n = chat(NotifMsg("Anna", "Ben je er morgen?", 1), NotifMsg("You", "Ja, tot morgen", 2, fromSelf = true))
        assertEquals("the owner's own message", WakeRules.skipReason(n, own, setOf(wa)))
    }

    // ── the event's data ──
    @Test fun messagingStyleGivesChatSenderAndTheLastTenMessages() {
        val msgs = (1..12).map { NotifMsg(if (it % 2 == 0) "Piet" else "Anna", "m$it", it.toLong()) }.toTypedArray()
        val d = WakeRules.eventData(chat(*msgs, conv = "Familie", group = true))
        assertEquals("Familie", d.getString("chat"))
        assertEquals("Piet", d.getString("sender"))
        assertEquals("m12", d.getString("text"))
        assertTrue(d.getBoolean("isGroup"))
        assertTrue(d.getBoolean("canReply"))
        assertFalse(d.getBoolean("ongoing"))
        val arr = d.getJSONArray("messages")
        assertEquals(10, arr.length())
        assertEquals("m3", arr.getJSONObject(0).getString("text"))
        assertEquals(12L, arr.getJSONObject(9).getLong("at"))
        for (k in listOf("key", "pkg", "app", "postedAt", "category")) assertTrue(k, d.has(k))
        assertFalse(d.has("test"))
    }

    @Test fun oneToOneChatIsNamedAfterTheTitleAndPlainNotificationsUseTitleAndText() {
        assertEquals("Anna", WakeRules.chat(chat(NotifMsg("Anna", "Hoi", 1))))
        val plain = NotifSnap("k", "com.google.android.gm", "Gmail", 5, title = "Jan de Vries", text = "Offerte Q1")
        val d = WakeRules.eventData(plain)
        assertEquals("Jan de Vries", d.getString("chat")); assertEquals("Jan de Vries", d.getString("sender")); assertEquals("Offerte Q1", d.getString("text"))
        assertFalse(d.has("messages"))
    }

    // ── dedupe ──
    @Test fun theSameMessageRepostedIsOneEventANewMessageIsAnother() {
        val dd = NotifDeduper()
        val a = chat(NotifMsg("Anna", "Hoi", 100))
        assertTrue(dd.firstTime(WakeRules.signature(a)))
        assertFalse(dd.firstTime(WakeRules.signature(a.copy(postedAt = 2000))))   // re-posted silently
        val b = chat(NotifMsg("Anna", "Hoi", 100), NotifMsg("Anna", "Ben je er?", 200))
        assertTrue(dd.firstTime(WakeRules.signature(b)))
        // same text, sent again later: a new message
        assertTrue(dd.firstTime(WakeRules.signature(chat(NotifMsg("Anna", "Hoi", 300)))))
    }

    @Test fun dedupeForgetsTheOldestAndCanBeSeeded() {
        val dd = NotifDeduper(max = 2)
        dd.seed(listOf("a", "b"))
        assertFalse(dd.firstTime("a"))
        assertTrue(dd.firstTime("c"))      // b is now the eldest and goes
        assertTrue(dd.firstTime("b"))
    }

    // ── listen list, list filter, backoff ──
    @Test fun listenListAddsAndRemoves() {
        assertEquals(setOf(wa, "org.telegram.messenger"), WakeRules.listenUpdate(setOf(wa), listOf("org.telegram.messenger", " "), emptyList()))
        assertEquals(emptySet<String>(), WakeRules.listenUpdate(setOf(wa), emptyList(), listOf(wa)))
    }

    @Test fun listFilterAndLimit() {
        val o = JSONObject().put("pkg", wa).put("chat", "Familie Jansen").put("postedAt", 500L)
        assertTrue(WakeRules.listMatches(o, wa, "jansen", 400))
        assertFalse(WakeRules.listMatches(o, "com.google.android.apps.messaging", null, null))
        assertFalse(WakeRules.listMatches(o, null, "Piet", null))
        assertFalse(WakeRules.listMatches(o, null, null, 600))
        assertEquals(30, WakeRules.clampLimit(null)); assertEquals(200, WakeRules.clampLimit(999)); assertEquals(5, WakeRules.clampLimit(5))
    }

    @Test fun backoffDoublesUpToFiveMinutes() {
        assertEquals(2000L, WakeBackoff.delayMs(0)); assertEquals(4000L, WakeBackoff.delayMs(1)); assertEquals(300_000L, WakeBackoff.delayMs(20))
    }

    // ── the Android side: a real MessagingStyle notification read back ──
    @Test fun extractsAMessengerNotificationWithItsReplyAction() {
        val me = Person.Builder().setName("You").setKey("me").build()
        val anna = Person.Builder().setName("Anna").setKey("anna").build()
        val style = NotificationCompat.MessagingStyle(me).setConversationTitle("Familie").setGroupConversation(true)
            .addMessage("Eten om 6?", 100, anna).addMessage("Ja!", 200, null as Person?).addMessage("Neem jij brood mee?", 300, anna)
        val pi = PendingIntent.getBroadcast(ctx, 1, Intent("x"), PendingIntent.FLAG_MUTABLE)
        val reply = NotificationCompat.Action.Builder(0, "Reply", pi).addRemoteInput(RemoteInput.Builder("r").setLabel("Reply").build())
            .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY).build()
        val n: Notification = NotificationCompat.Builder(ctx, "c").setSmallIcon(android.R.drawable.ic_dialog_email)
            .setStyle(style).addAction(reply).setCategory(Notification.CATEGORY_MESSAGE).build()
        val s = NotifExtract.snap("key1", wa, "WhatsApp", 999, n)
        assertEquals("Familie", WakeRules.chat(s))
        assertTrue(s.isGroup); assertTrue(s.canReply)
        assertEquals(3, s.messages.size)
        assertTrue(s.messages[1].fromSelf)
        assertFalse(s.messages[2].fromSelf)
        assertEquals("Anna", WakeRules.sender(s))
        assertNull(WakeRules.skipReason(s, own, setOf(wa)))
        val d = WakeRules.eventData(s)
        assertEquals("Neem jij brood mee?", d.getString("text"))
        assertEquals("msg", d.getString("category"))
    }

    @Test fun extractsAPlainNotificationAndFlagsOngoingAndSummaries() {
        val n = NotificationCompat.Builder(ctx, "c").setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle("Jan").setContentText("kort").setStyle(NotificationCompat.BigTextStyle().bigText("de hele tekst")).build()
        val s = NotifExtract.snap("k", "com.example", "Example", 1, n)
        assertEquals("Jan", s.title); assertEquals("de hele tekst", s.text); assertFalse(s.canReply); assertTrue(s.messages.isEmpty())
        val sum = NotificationCompat.Builder(ctx, "c").setSmallIcon(android.R.drawable.ic_dialog_email).setContentTitle("2 new").setGroup("g").setGroupSummary(true).build()
        assertTrue(NotifExtract.snap("k2", wa, "WhatsApp", 1, sum).groupSummary)
        val ong = NotificationCompat.Builder(ctx, "c").setSmallIcon(android.R.drawable.ic_dialog_email).setContentTitle("Backup").setOngoing(true).setProgress(100, 5, false).build()
        val so = NotifExtract.snap("k3", wa, "WhatsApp", 1, ong)
        assertTrue(so.ongoing); assertTrue(so.progress)
    }

    // ── the rule editor's form, against the server's schema ──
    @Test fun ruleFormRoundTripsTheServersSchema() {
        val server = JSONObject("""{"id":"wr_abc","name":"WhatsApp family","enabled":true,"apps":["com.whatsapp"],
            "chats":{"include":["Mum","Familie"],"exclude":["Work"]},"groups":true,"keywords":[],"quiet":{"from":"22:00","to":"07:00","tz":"Europe/Warsaw"},
            "bundleSec":90,"cooldownSec":600,"dailyCap":20,"mode":"act","guidance":"short","routineId":"rt_abcd1234","routine":"Wake Claude","createdAt":1}""")
        val f = WakeRuleForm.fromJson(server)
        assertEquals("wr_abc", f.id); assertEquals(listOf("Mum", "Familie"), f.chatsInclude); assertEquals("22:00", f.quietFrom)
        assertEquals(10, f.cooldownMinutes); assertEquals("act", f.mode); assertEquals("rt_abcd1234", f.routineId)
        val out = f.toJson("Europe/Warsaw")
        val allowed = setOf("name", "enabled", "apps", "chats", "groups", "keywords", "quiet", "bundleSec", "cooldownSec", "dailyCap", "mode", "guidance", "routineId")
        assertEquals(allowed, out.keys().asSequence().toSet())   // the server refuses any other field
        assertEquals(600, out.getInt("cooldownSec"))
        assertEquals("Mum", out.getJSONObject("chats").getJSONArray("include").getString(0))
        assertEquals("Europe/Warsaw", out.getJSONObject("quiet").getString("tz"))
        assertTrue(WakeRuleForm(name = "x", apps = listOf(wa)).toJson("UTC").isNull("quiet"))
        assertTrue(WakeRuleForm(name = "x", apps = listOf(wa)).toJson("UTC").isNull("routineId"))
    }

    @Test fun ruleFormChecksAndNormalises() {
        assertEquals("Give the rule a name.", WakeRuleForm(apps = listOf(wa)).problem())
        assertEquals("Pick at least one app.", WakeRuleForm(name = "x").problem())
        assertNotNull(WakeRuleForm(name = "x", apps = listOf(wa), quietFrom = "22:00").problem())
        assertNotNull(WakeRuleForm(name = "x", apps = listOf(wa), enabled = true).problem())
        assertNull(WakeRuleForm(name = "x", apps = listOf(wa), enabled = true, routineId = "rt_x1234").problem())
        assertEquals("07:05", WakeRuleForm.normTime("7:5")); assertEquals("22:00", WakeRuleForm.normTime("22")); assertEquals("", WakeRuleForm.normTime("25:00"))
        assertEquals(listOf("Mum", "Work team", "Anna"), WakeRuleForm.splitList("Mum, Work team; Anna,,Mum"))
    }

    @org.junit.Test fun `a rule asks about chats for chat apps, senders for mail, and the title for other apps`() {
        assertEquals(WakeAppKind.CHAT, WakeAppKind.of("com.whatsapp"))
        assertEquals(WakeAppKind.MAIL, WakeAppKind.of("com.google.android.gm"))
        assertEquals(WakeAppKind.CHAT, WakeAppKind.of("com.example.chat", "msg"))
        assertEquals(WakeAppKind.MAIL, WakeAppKind.of("com.example.mail", "email"))
        assertEquals(WakeAppKind.OTHER, WakeAppKind.of("com.example.bank", null))
    }
}
