package engineer.myapp.gbmobile

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.graphics.drawable.toBitmap
import engineer.myapp.gbmobile.ui.GbTheme
import engineer.myapp.gbmobile.ui.accentOn
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Settings, Wake Claude (owner 2026-12-03): Ghost Browser watches the notifications of the apps she picks and wakes
 * her Claude routine by her rules; Claude reads and answers. Setup (Notification access, the apps listened to, a test
 * message), Rules and Routines (kept on her Ghost Browser server), Runs (history and replies waiting for her).
 */
class WakeClaudeActivity : ComponentActivity() {
    private val tick = mutableStateOf(0)
    private val tab = mutableStateOf(-1)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        tab.value = intent.getIntExtra("tab", -1)
        val dark = getSharedPreferences("gb", MODE_PRIVATE).getInt("themeMode", 0) != 1
        setContent { GbTheme(dark = dark) { WakeScreen(this, dark, tick.value, tab) { finish() } } }
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); intent.getIntExtra("tab", -1).let { if (it >= 0) tab.value = it } }
    override fun onResume() { super.onResume(); tick.value++ }
}

private val GREEN = Color(0xFF2E9E5B)
private val AMBER = Color(0xFFD08A1C)

private val wakeIcons = HashMap<String, ImageBitmap?>()
private fun wakeIcon(ctx: Context, pkg: String): ImageBitmap? = synchronized(wakeIcons) {
    wakeIcons.getOrPut(pkg) { try { ctx.packageManager.getApplicationIcon(pkg).toBitmap(72, 72).asImageBitmap() } catch (e: Exception) { null } }
}

@Composable
private fun AppIconW(ctx: Context, pkg: String, size: Int) {
    val cs = MaterialTheme.colorScheme
    val bmp = remember(pkg) { if (pkg.isBlank()) null else wakeIcon(ctx, pkg) }
    if (bmp != null) Image(bmp, contentDescription = null, modifier = Modifier.size(size.dp).clip(RoundedCornerShape((size / 4).dp)))
    else Box(Modifier.size(size.dp).clip(RoundedCornerShape((size / 4).dp)).background(cs.surfaceVariant), contentAlignment = Alignment.Center) {
        Text("GB", fontSize = (size / 3).sp, color = cs.onSurfaceVariant)
    }
}

@Composable
private fun Card(content: @Composable ColumnScope.() -> Unit) {
    val cs = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(cs.surface).border(1.dp, cs.outline, RoundedCornerShape(16.dp)).padding(16.dp), content = content)
}

/** The app's switch look (as on Control other apps): the off state stays visible on the dark theme. */
@Composable
private fun WSwitch(checked: Boolean, onCheckedChange: (Boolean) -> Unit) {
    val cs = MaterialTheme.colorScheme
    Switch(checked = checked, onCheckedChange = onCheckedChange, colors = SwitchDefaults.colors(
        uncheckedThumbColor = cs.onSurfaceVariant, uncheckedTrackColor = cs.surfaceVariant, uncheckedBorderColor = cs.onSurfaceVariant))
}

@Composable
private fun Dot(color: Color, size: Int = 10) = Box(Modifier.size(size.dp).clip(CircleShape).background(color))

@Composable
private fun Note(text: String) = Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 12.sp, lineHeight = 16.sp)

@Composable
private fun StepHead(n: Int?, title: String) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        if (n != null) {
            Box(Modifier.size(24.dp).clip(CircleShape).background(MaterialTheme.colorScheme.primary), contentAlignment = Alignment.Center) {
                Text("$n", color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            }
            Spacer(Modifier.width(10.dp))
        }
        Text(title, style = MaterialTheme.typography.titleMedium)
    }
}

private fun openUrl(ctx: Context, url: String) {
    try { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (e: Exception) {}
}

private fun copy(ctx: Context, label: String, text: String) {
    try { (ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText(label, text)) } catch (e: Exception) {}
    android.widget.Toast.makeText(ctx, "Copied", android.widget.Toast.LENGTH_SHORT).show()
}

private fun timeOf(o: JSONObject): Long {
    for (k in listOf("at", "createdAt", "startedAt", "time", "ts", "firedAt")) {
        val v = o.opt(k) ?: continue
        if (v is Number) return v.toLong()
        val s = v.toString()
        s.toLongOrNull()?.let { return it }
        try { return java.time.Instant.parse(s).toEpochMilli() } catch (e: Exception) {}
    }
    return 0
}

private fun whenText(t: Long): String {
    if (t <= 0) return ""
    val d = (System.currentTimeMillis() - t) / 1000
    return when {
        d < 60 -> "just now"
        d < 3600 -> "${d / 60} min ago"
        d < 86400 -> SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(t))
        else -> SimpleDateFormat("d MMM HH:mm", Locale.getDefault()).format(Date(t))
    }
}

@Composable
private fun WakeScreen(ctx: Context, dark: Boolean, resumeTick: Int, tabState: MutableState<Int>, onClose: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    var access by remember { mutableStateOf(WakeState.access(ctx)) }
    var connected by remember { mutableStateOf(WakeState.connected()) }
    var listening by remember { mutableStateOf(WakeState.listening(ctx)) }
    if (tabState.value < 0) tabState.value = if (!WakeState.access(ctx)) 0 else 1
    val tab = tabState.value

    LaunchedEffect(resumeTick) {
        while (true) {
            access = WakeState.access(ctx); connected = WakeState.connected(); listening = WakeState.listening(ctx)
            delay(1500)
        }
    }

    Surface(color = cs.background, contentColor = cs.onBackground, modifier = Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.systemBars).imePadding()) {
            Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 16.dp, top = 8.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = onClose) { Icon(Icons.Default.ArrowBack, contentDescription = "Back") }
                Column(Modifier.weight(1f)) {
                    Text("Wake Claude", style = MaterialTheme.typography.headlineSmall)
                    Text("Claude reads and answers the messages you choose, the way you decide", color = cs.onSurfaceVariant, fontSize = 12.sp)
                }
            }
            // the state, in one line
            Row(
                Modifier.padding(horizontal = 16.dp, vertical = 8.dp).fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(cs.surface)
                    .border(1.dp, cs.outline, RoundedCornerShape(16.dp)).padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val (dot, title, sub) = when {
                    !access -> Triple(cs.onSurfaceVariant, "Off", "Allow notification access to begin")
                    !connected -> Triple(AMBER, "Starting", "Android is connecting Ghost Browser's notification reader")
                    listening.isEmpty() -> Triple(AMBER, "Ready", "No apps picked yet")
                    else -> Triple(GREEN, "Watching", "${listening.size} app${if (listening.size == 1) "" else "s"}: " +
                        listening.map { InstalledApps.label(ctx, it) ?: it }.sorted().joinToString(", "))
                }
                Dot(dot)
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(title, style = MaterialTheme.typography.titleMedium)
                    Text(sub, color = cs.onSurfaceVariant, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                if (!access) Button(onClick = { tabState.value = 0 }, shape = RoundedCornerShape(10.dp)) { Text("Set up") }
            }
            ScrollableTabRow(selectedTabIndex = tab, containerColor = cs.background, contentColor = accentOn(dark), edgePadding = 8.dp) {
                listOf("Setup", "Rules", "Routines", "Runs", "You").forEachIndexed { i, t ->
                    Tab(selected = tab == i, onClick = { tabState.value = i }, text = { Text(t, fontWeight = if (tab == i) FontWeight.SemiBold else FontWeight.Normal, maxLines = 1) })
                }
            }
            when (tab) {
                0 -> SetupTab(ctx, access, connected, listening) { listening = it }
                1 -> RulesTab(ctx, resumeTick) { listening = WakeState.listening(ctx) }
                2 -> RoutinesTab(ctx)
                4 -> ProfileTab(ctx)
                else -> RunsTab(ctx, resumeTick)
            }
        }
    }
}

// ── Setup ───────────────────────────────────────────────────────────────────────────────────────────

@Composable
private fun SetupTab(ctx: Context, access: Boolean, connected: Boolean, listening: Set<String>, onListening: (Set<String>) -> Unit) {
    val cs = MaterialTheme.colorScheme
    var picking by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Card {
            StepHead(null, "What this does")
            Spacer(Modifier.height(6.dp))
            Text("Ghost Browser reads the notifications of the apps you pick here (WhatsApp, Messages, any app). When a message arrives, your Ghost Browser checks your rules and wakes your Claude routine. Claude reads it and, as your rule says, only tells you, writes a reply for you to approve on this phone, or answers by itself, through the notification's own Reply, so it works even when the phone is locked.",
                color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp)
            Spacer(Modifier.height(6.dp))
            Note("Only the apps you pick are read. Message text goes to your own Ghost Browser and your own Claude routine, nowhere else.")
        }
        Card {
            StepHead(1, "Allow restricted settings (Android 13 and newer)")
            Spacer(Modifier.height(6.dp))
            Text("Ghost Browser was installed outside the Play Store, so Android first hides its notification access switch. Open App info, tap the three dots at the top right, then \"Allow restricted settings\". Skip this if the switch in step 2 is not greyed out.",
                color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp)
            Spacer(Modifier.height(10.dp))
            OutlinedButton(onClick = {
                try { ctx.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.packageName)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (e: Exception) {}
            }, shape = RoundedCornerShape(10.dp)) { Text("Open App info") }
        }
        Card {
            StepHead(2, "Allow notification access")
            Spacer(Modifier.height(6.dp))
            Text("Switch on \"Ghost Browser\" (GB Mobile) under Notification access (Device & app notifications on some phones) and confirm.",
                color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp)
            Spacer(Modifier.height(10.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Button(onClick = { openNotificationAccess(ctx) }, shape = RoundedCornerShape(10.dp)) { Text(if (access) "Open Notification access" else "Allow notification access") }
            }
            Spacer(Modifier.height(10.dp))
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(cs.surfaceVariant).padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                Dot(if (access && connected) GREEN else if (access) AMBER else cs.onSurfaceVariant)
                Spacer(Modifier.width(10.dp))
                Text(when {
                    access && connected -> "Allowed, and reading."
                    access -> "Allowed; Android is connecting the reader (a few seconds)."
                    else -> "Not allowed yet."
                }, fontSize = 13.sp)
            }
        }
        Card {
            StepHead(3, "Which apps are read")
            Spacer(Modifier.height(6.dp))
            Text("There is no separate list here. An app is read when it is in one of your rules (its messages wake Claude), or when you allowed it in Control other apps (Claude may read and answer its notifications whenever you ask, no rule needed).",
                color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp)
            Spacer(Modifier.height(8.dp))
            val allowed = remember(listening) { AppControlState.allowed(ctx) }
            val all = (listening + allowed).sortedBy { (InstalledApps.label(ctx, it) ?: it).lowercase() }
            if (all.isEmpty()) Note("None yet: make a rule, or allow an app in Control other apps.")
            all.forEach { p ->
                Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    AppIconW(ctx, p, 32)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text(InstalledApps.label(ctx, p) ?: p, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(listOfNotNull(if (p in listening) "wakes Claude (rule)" else null, if (p in allowed) "Claude may control it" else null).joinToString(" · "),
                            color = cs.onSurfaceVariant, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
        TestCard(ctx, access)
        RecentCard(ctx)
        Spacer(Modifier.height(12.dp))
    }
}

/** "Send a test notification": shown, seen by the reader, delivered to the owner's Ghost Browser, each checked live. */
@Composable
private fun TestCard(ctx: Context, access: Boolean) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var running by remember { mutableStateOf(false) }
    var steps by remember { mutableStateOf<List<Pair<Boolean?, String>>>(emptyList()) }
    Card {
        StepHead(4, "Test it")
        Spacer(Modifier.height(6.dp))
        Text("Shows a chat message from Ghost Browser itself, the way a messenger would, and checks that it is read and reaches your Ghost Browser. Its Reply works too.",
            color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp)
        Spacer(Modifier.height(10.dp))
        Button(enabled = access && !running, onClick = {
            running = true
            scope.launch {
                val t0 = WakeTest.post(ctx)
                steps = listOf(true to "Test message shown", null to "Waiting for the reader…")
                var entry: JSONObject? = null
                val until = System.currentTimeMillis() + 10_000
                while (entry == null && System.currentTimeMillis() < until) {
                    delay(400)
                    entry = withContext(Dispatchers.IO) {
                        val a = NotifStore.all(ctx); (0 until minOf(a.length(), 20)).mapNotNull { a.optJSONObject(it) }
                            .firstOrNull { it.optBoolean("test") && it.optLong("postedAt") >= t0 - 2000 }
                    }
                }
                if (entry == null) { steps = listOf(true to "Test message shown", false to "Not read. Is notification access on (step 2)?"); running = false; return@launch }
                val seen = "Read: \"${entry.optString("sender")}\", ${if (entry.optBoolean("canReply")) "can be answered from the notification" else "no Reply action"}"
                steps = listOf(true to "Test message shown", true to seen, null to "Sending to your Ghost Browser…")
                val eid = entry.optString("eventId")
                var st: String? = null
                val until2 = System.currentTimeMillis() + 20_000
                while (System.currentTimeMillis() < until2) {
                    st = WakeEvents.state(eid)
                    if (st == "delivered" || (st != null && st.startsWith("failed"))) break
                    delay(500)
                }
                steps = listOf(true to "Test message shown", true to seen, when {
                    st == "delivered" -> true to "Delivered to your Ghost Browser"
                    !WakeApi.signedIn(ctx) -> false to "Not sent: sign in to your Ghost Browser first (Settings, Account & sync)"
                    else -> false to "Not delivered yet: ${st ?: "still queued"}. It is kept and sent again automatically."
                })
                running = false
            }
        }, shape = RoundedCornerShape(10.dp)) { Text(if (running) "Testing…" else "Send a test notification") }
        steps.forEach { (ok, line) ->
            Spacer(Modifier.height(6.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (ok == null) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp) else Dot(if (ok) GREEN else cs.error, 8)
                Spacer(Modifier.width(8.dp))
                Text(line, fontSize = 13.sp, color = if (ok == false) cs.error else cs.onSurface)
            }
        }
    }
}

@Composable
private fun RecentCard(ctx: Context) {
    val cs = MaterialTheme.colorScheme
    var items by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var pending by remember { mutableStateOf(0) }
    LaunchedEffect(Unit) {
        while (true) {
            items = withContext(Dispatchers.IO) { val a = NotifStore.all(ctx); (0 until minOf(a.length(), 8)).mapNotNull { a.optJSONObject(it) } }
            pending = withContext(Dispatchers.IO) { WakeEvents.pending(ctx) }
            delay(2000)
        }
    }
    Card {
        Text("Recently read", style = MaterialTheme.typography.titleMedium)
        Spacer(Modifier.height(2.dp))
        Note(if (pending > 0) "$pending waiting to be sent to your Ghost Browser (sent as soon as it can be reached)." else "Kept on this phone only (the last 500).")
        if (items.isEmpty()) { Spacer(Modifier.height(8.dp)); Note("Nothing yet.") }
        items.forEach { o ->
            Row(Modifier.fillMaxWidth().padding(top = 10.dp), verticalAlignment = Alignment.Top) {
                AppIconW(ctx, o.optString("pkg"), 28)
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Row {
                        Text(o.optString("chat").ifBlank { o.optString("app") }, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(whenText(o.optLong("postedAt")), color = cs.onSurfaceVariant, fontSize = 11.sp)
                    }
                    val who = o.optString("sender"); val chat = o.optString("chat")
                    Text((if (who.isNotBlank() && who != chat) "$who: " else "") + o.optString("text"), color = cs.onSurfaceVariant, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

@Composable
private fun AppPicker(ctx: Context, title: String, selected: Set<String>, onDone: (Set<String>) -> Unit, onCancel: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    var apps by remember { mutableStateOf<List<InstalledApps.App>>(emptyList()) }
    var sel by remember { mutableStateOf(selected) }
    var q by remember { mutableStateOf("") }
    LaunchedEffect(Unit) { apps = withContext(Dispatchers.IO) { InstalledApps.list(ctx).filter { it.pkg != ctx.packageName } } }
    val order = remember(apps) { apps.sortedWith(compareBy({ it.pkg !in selected }, { it.label.lowercase() })) }
    val shown = order.filter { q.isBlank() || it.label.contains(q, true) || it.pkg.contains(q, true) }
    AlertDialog(
        onDismissRequest = onCancel,
        title = { Text(title) },
        text = {
            Column {
                OutlinedTextField(value = q, onValueChange = { q = it }, singleLine = true, placeholder = { Text("Search apps") },
                    leadingIcon = { Icon(Icons.Default.Search, null) }, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
                Spacer(Modifier.height(8.dp))
                if (apps.isEmpty()) Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) }
                LazyColumn(Modifier.heightIn(max = 380.dp)) {
                    items(shown, key = { it.pkg }) { a ->
                        val on = a.pkg in sel
                        Row(Modifier.fillMaxWidth().clickable { sel = if (on) sel - a.pkg else sel + a.pkg }.padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                            AppIconW(ctx, a.pkg, 30)
                            Spacer(Modifier.width(10.dp))
                            Text(a.label, fontSize = 14.sp, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Checkbox(checked = on, onCheckedChange = { sel = if (it) sel + a.pkg else sel - a.pkg })
                        }
                        HorizontalDivider(color = cs.outline.copy(alpha = 0.4f))
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = { onDone(sel) }) { Text("Done") } },
        dismissButton = { TextButton(onClick = onCancel) { Text("Cancel") } },
    )
}

// ── Rules ───────────────────────────────────────────────────────────────────────────────────────────

@Composable
private fun ErrorLine(text: String?) { if (text != null) Text(text, color = MaterialTheme.colorScheme.error, fontSize = 13.sp, modifier = Modifier.padding(vertical = 6.dp)) }

@Composable
private fun RulesTab(ctx: Context, resumeTick: Int, onListenChanged: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var rules by remember { mutableStateOf<List<JSONObject>?>(null) }
    var routines by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var editing by remember { mutableStateOf<JSONObject?>(null) }
    var reload by remember { mutableStateOf(0) }

    LaunchedEffect(resumeTick, reload) {
        val r = withContext(Dispatchers.IO) { WakeApi.call(ctx, "GET", "/v1/wake/rules") }
        if (r.ok) {
            rules = r.list("rules"); error = null
            // the apps that wake Claude are exactly the apps in her rules (no second list to keep in step)
            val want = rules!!.flatMap { o -> o.optJSONArray("apps")?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList() }.filter { it.isNotBlank() }.toSet()
            if (want != WakeState.listening(ctx)) { WakeState.setListening(ctx, want); onListenChanged() }
        } else { error = r.error(); if (rules == null) rules = emptyList() }
        val ro = withContext(Dispatchers.IO) { WakeApi.call(ctx, "GET", "/v1/wake/routines") }
        if (ro.ok) routines = ro.list("routines")
    }

    val ed = editing
    if (ed != null) {
        RuleEditor(ctx, ed, routines, onClose = { editing = null }, onSaved = { editing = null; reload++; onListenChanged() })
        return
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Note("A rule says which messages wake Claude, when, and what Claude may do. Rules are kept on your Ghost Browser.")
            }
            ErrorLine(error)
            Spacer(Modifier.height(4.dp))
            Button(onClick = { editing = JSONObject() }, shape = RoundedCornerShape(10.dp)) { Icon(Icons.Default.Add, null, Modifier.size(18.dp)); Spacer(Modifier.width(6.dp)); Text("New rule") }
        }
        if (rules == null) item { Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) } }
        else if (rules!!.isEmpty() && error == null) item { Note("No rules yet. Example: WhatsApp, chats \"Mum\" and \"Work team\", checkpoint, quiet 22:00 to 07:00.") }
        items(rules ?: emptyList(), key = { it.optString("id") + it.optString("name") }) { o ->
            val f = WakeRuleForm.fromJson(o)
            Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(cs.surface).border(1.dp, cs.outline, RoundedCornerShape(14.dp))
                .clickable { editing = o }.padding(14.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(f.name.ifBlank { "(no name)" }, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(f.mode.replaceFirstChar { it.uppercase() } + " · " + listOfNotNull(
                            if (f.chatsInclude.isEmpty()) "all chats" else f.chatsInclude.joinToString(", "),
                            if (f.quietFrom.isNotEmpty()) "quiet ${f.quietFrom}–${f.quietTo}" else null,
                        ).joinToString(" · "), color = cs.onSurfaceVariant, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                    var on by remember(o) { mutableStateOf(f.enabled) }
                    WSwitch(checked = on, onCheckedChange = { v ->
                        on = v
                        scope.launch {
                            val r = withContext(Dispatchers.IO) { WakeApi.call(ctx, "PATCH", "/v1/wake/rules/" + Uri.encode(f.id ?: ""), JSONObject().put("enabled", v)) }
                            if (!r.ok) { on = !v; error = r.error() } else if (v) { WakeState.update(ctx, f.apps, emptyList()); onListenChanged() }
                        }
                    })
                }
                if (f.apps.isNotEmpty()) {
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) { f.apps.take(8).forEach { AppIconW(ctx, it, 22) } }
                }
            }
        }
    }
}

@Composable
private fun Label(t: String) = Text(t, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 14.dp, bottom = 4.dp))

@Composable
private fun RuleEditor(ctx: Context, base: JSONObject, routines: List<JSONObject>, onClose: () -> Unit, onSaved: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    val f0 = remember(base) { WakeRuleForm.fromJson(base) }
    val isNew = f0.id == null
    var name by remember { mutableStateOf(f0.name) }
    var enabled by remember { mutableStateOf(f0.enabled) }
    var apps by remember { mutableStateOf(f0.apps) }
    var include by remember { mutableStateOf(f0.chatsInclude.joinToString(", ")) }
    var exclude by remember { mutableStateOf(f0.chatsExclude.joinToString(", ")) }
    var groups by remember { mutableStateOf(f0.groups) }
    var keywords by remember { mutableStateOf(f0.keywords.joinToString(", ")) }
    var qFrom by remember { mutableStateOf(f0.quietFrom) }
    var qTo by remember { mutableStateOf(f0.quietTo) }
    var bundle by remember { mutableStateOf(f0.bundleSeconds.toString()) }
    var cooldown by remember { mutableStateOf(f0.cooldownMinutes.toString()) }
    var cap by remember { mutableStateOf(f0.dailyCap.toString()) }
    var mode by remember { mutableStateOf(f0.mode) }
    var guidance by remember { mutableStateOf(f0.guidance) }
    var routineId by remember { mutableStateOf(f0.routineId ?: routines.singleOrNull()?.optString("id")) }
    var picking by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var confirmDelete by remember { mutableStateOf(false) }

    // chat suggestions: the chats recently seen in the chosen apps
    val suggestions by produceState(emptyList<String>(), apps) {
        value = withContext(Dispatchers.IO) {
            val a = NotifStore.all(ctx)
            (0 until a.length()).mapNotNull { a.optJSONObject(it) }.filter { apps.isEmpty() || it.optString("pkg") in apps }
                .map { it.optString("chat") }.filter { it.isNotBlank() }.distinct().take(12)
        }
    }

    fun form() = WakeRuleForm(f0.id, name, enabled, apps, WakeRuleForm.splitList(include), WakeRuleForm.splitList(exclude), groups,
        WakeRuleForm.splitList(keywords), WakeRuleForm.normTime(qFrom), WakeRuleForm.normTime(qTo),
        bundle.toIntOrNull() ?: 90, cooldown.toIntOrNull() ?: 5, cap.toIntOrNull() ?: 30, mode, guidance, routineId)

    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = onClose) { Icon(Icons.Default.Close, contentDescription = "Close") }
            Text(if (isNew) "New rule" else "Edit rule", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
            Button(enabled = !saving, onClick = {
                val f = form()
                val p = f.problem()
                if (p != null) { error = p; return@Button }
                if (qFrom.isNotBlank() && f.quietFrom.isEmpty() || qTo.isNotBlank() && f.quietTo.isEmpty()) { error = "Quiet hours: write times like 22:00 and 07:00."; return@Button }
                saving = true; error = null
                scope.launch {
                    val body = f.toJson(TimeZone.getDefault().id)
                    val r = withContext(Dispatchers.IO) {
                        if (isNew) WakeApi.call(ctx, "POST", "/v1/wake/rules", body) else WakeApi.call(ctx, "PATCH", "/v1/wake/rules/" + Uri.encode(f.id!!), body)
                    }
                    saving = false
                    if (r.ok) { WakeState.update(ctx, f.apps, emptyList()); onSaved() } else error = r.error()
                }
            }, shape = RoundedCornerShape(10.dp)) { Text(if (saving) "Saving…" else "Save") }
        }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp)) {
            ErrorLine(error)
            OutlinedTextField(name, { name = it }, label = { Text("Name") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
            Row(Modifier.fillMaxWidth().padding(top = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) { Text("On", fontSize = 15.sp); Note("A new rule starts off; switch it on when it is ready.") }
                WSwitch(checked = enabled, onCheckedChange = { enabled = it })
            }

            Label("Apps")
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                apps.forEach { p -> InputChip(selected = true, onClick = { apps = apps - p }, label = { Text(InstalledApps.label(ctx, p) ?: p, maxLines = 1) },
                    leadingIcon = { AppIconW(ctx, p, 18) }, trailingIcon = { Icon(Icons.Default.Close, null, Modifier.size(14.dp)) }) }
                AssistChip(onClick = { picking = true }, label = { Text(if (apps.isEmpty()) "Pick apps" else "Change") }, leadingIcon = { Icon(Icons.Default.Add, null, Modifier.size(16.dp)) })
            }

            // what "a chat" is depends on the app: a chat in WhatsApp, a sender in Gmail, the title elsewhere (owner 2026-12-03)
            val kinds = remember(apps) { apps.map { WakeAppKind.of(ctx, it) }.toSet() }
            val kind = kinds.singleOrNull() ?: if (kinds.isEmpty()) WakeAppKind.CHAT else WakeAppKind.OTHER
            val (head, only, never, hint) = when (kind) {
                WakeAppKind.CHAT -> listOf("Chats", "Only these chats (empty = all)", "Never these chats", "Names as the app shows them, separated by commas.")
                WakeAppKind.MAIL -> listOf("Senders", "Only mail from (empty = everyone)", "Never mail from", "Sender names as the notification shows them, separated by commas.")
                else -> listOf("From", "Only from (empty = all)", "Never from", "The name or title the notification shows, separated by commas.")
            }
            Label(head)
            OutlinedTextField(include, { include = it }, label = { Text(only) }, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
            if (suggestions.isNotEmpty()) {
                Spacer(Modifier.height(6.dp))
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    suggestions.filter { s -> WakeRuleForm.splitList(include).none { it.equals(s, true) } }.forEach { s ->
                        SuggestionChip(onClick = { include = (WakeRuleForm.splitList(include) + s).joinToString(", ") }, label = { Text(s, maxLines = 1) })
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
            OutlinedTextField(exclude, { exclude = it }, label = { Text(never) }, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
            Note(hint)
            if (WakeAppKind.CHAT in kinds || kinds.isEmpty()) Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) { Text("Group chats too", fontSize = 15.sp); Note("Off: only one-to-one chats wake Claude.") }
                WSwitch(checked = groups, onCheckedChange = { groups = it })
            }

            Label("Keywords (optional)")
            OutlinedTextField(keywords, { keywords = it }, placeholder = { Text("urgent, invoice, tomorrow") }, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
            Note("Only messages with one of these words wake Claude. Empty: every message.")

            Label("Quiet hours (this phone's time, ${TimeZone.getDefault().id})")
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(qFrom, { qFrom = it }, label = { Text("From") }, placeholder = { Text("22:00") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.weight(1f))
                OutlinedTextField(qTo, { qTo = it }, label = { Text("To") }, placeholder = { Text("07:00") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.weight(1f))
            }
            Note("No wake-ups in this window. Leave both empty for none.")

            Label("Pace")
            val num = KeyboardOptions(keyboardType = KeyboardType.Number)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(bundle, { bundle = it.filter(Char::isDigit) }, label = { Text("Bundle (s)") }, singleLine = true, keyboardOptions = num, shape = RoundedCornerShape(12.dp), modifier = Modifier.weight(1f))
                OutlinedTextField(cooldown, { cooldown = it.filter(Char::isDigit) }, label = { Text("Cool-down (min)") }, singleLine = true, keyboardOptions = num, shape = RoundedCornerShape(12.dp), modifier = Modifier.weight(1f))
                OutlinedTextField(cap, { cap = it.filter(Char::isDigit) }, label = { Text("Per day") }, singleLine = true, keyboardOptions = num, shape = RoundedCornerShape(12.dp), modifier = Modifier.weight(1f))
            }
            Note("Bundle: messages within this many seconds wake Claude once. Cool-down: per chat, after a wake-up. Per day: at most this many wake-ups.")

            Label("What Claude may do")
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                WakeRuleForm.MODES.forEach { m -> FilterChip(selected = mode == m, onClick = { mode = m }, label = { Text(m.replaceFirstChar { it.uppercase() }) }) }
            }
            Spacer(Modifier.height(4.dp))
            Note(WakeRuleForm.modeLine(mode))

            Label("Guidance")
            OutlinedTextField(guidance, { guidance = it }, placeholder = { Text("Answer in Dutch, short and friendly. Never agree to appointments; say I will call back.") },
                minLines = 4, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())

            Label("Routine")
            if (routines.isEmpty()) Note("No routine yet: add one on the Routines tab, then pick it here.")
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                routines.forEach { r ->
                    val id = r.optString("id")
                    FilterChip(selected = routineId == id, onClick = { routineId = id }, label = { Text(r.optString("name").ifBlank { id }, maxLines = 1) })
                }
            }

            if (!isNew) {
                Spacer(Modifier.height(20.dp))
                OutlinedButton(onClick = { confirmDelete = true }, shape = RoundedCornerShape(10.dp), colors = ButtonDefaults.outlinedButtonColors(contentColor = cs.error)) { Text("Delete rule") }
            }
            Spacer(Modifier.height(40.dp))
        }
    }
    if (picking) AppPicker(ctx, "Apps for this rule", apps.toSet(), onDone = { apps = it.toList().sortedBy { p -> (InstalledApps.label(ctx, p) ?: p).lowercase() }; picking = false }, onCancel = { picking = false })
    if (confirmDelete) AlertDialog(
        onDismissRequest = { confirmDelete = false },
        title = { Text("Delete this rule?") },
        text = { Text("Its messages no longer wake Claude. The run history stays.") },
        confirmButton = { TextButton(onClick = {
            confirmDelete = false
            scope.launch {
                val r = withContext(Dispatchers.IO) { WakeApi.call(ctx, "DELETE", "/v1/wake/rules/" + Uri.encode(f0.id ?: "")) }
                if (r.ok) onSaved() else error = r.error()
            }
        }) { Text("Delete") } },
        dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
    )
}

// ── You (the owner's profile) ───────────────────────────────────────────────────────────────────────

/** One person in the owner's chats: the chat name as the app shows it, who they are to the owner, notes. */
private class ContactRow(chat: String, relation: String, notes: String) {
    var chat by mutableStateOf(chat); var relation by mutableStateOf(relation); var notes by mutableStateOf(notes)
}

@Composable
private fun ProfileTab(ctx: Context) {
    val scope = rememberCoroutineScope()
    var loaded by remember { mutableStateOf(false) }
    var name by remember { mutableStateOf("") }
    var pronouns by remember { mutableStateOf("") }
    var language by remember { mutableStateOf("") }
    var about by remember { mutableStateOf("") }
    var style by remember { mutableStateOf("") }
    val contacts = remember { mutableStateListOf<ContactRow>() }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var saved by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        val r = withContext(Dispatchers.IO) { WakeApi.call(ctx, "GET", "/v1/wake/profile") }
        val p = r.json()?.optJSONObject("profile")
        if (r.ok && p != null) {
            name = p.optString("name"); pronouns = p.optString("pronouns"); language = p.optString("language")
            about = p.optString("about"); style = p.optString("style")
            contacts.clear()
            val a = p.optJSONArray("contacts")
            if (a != null) for (i in 0 until a.length()) a.optJSONObject(i)?.let { contacts.add(ContactRow(it.optString("chat"), it.optString("relation"), it.optString("notes"))) }
        } else error = r.error()
        loaded = true
    }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Card {
            StepHead(null, "Who Claude writes for")
            Spacer(Modifier.height(6.dp))
            Note("Every time Claude is woken it reads this: who you are, how you write, and who each person in your chats is to you. So it never calls you \"her\" when you are a \"him\", and it talks to your girlfriend differently than to your boss.")
        }
        ErrorLine(error)
        if (!loaded) { Text("Loading…", color = MaterialTheme.colorScheme.onSurfaceVariant); return@Column }
        Card {
            OutlinedTextField(name, { name = it; saved = false }, label = { Text("Your name") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
            Label("You are")
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("he" to "He / him", "she" to "She / her", "they" to "They / them").forEach { (v, t) ->
                    FilterChip(selected = pronouns == v, onClick = { pronouns = if (pronouns == v) "" else v; saved = false }, label = { Text(t) })
                }
            }
            Spacer(Modifier.height(8.dp))
            OutlinedTextField(language, { language = it; saved = false }, label = { Text("Your usual language (e.g. Dutch)") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
            Spacer(Modifier.height(8.dp))
            OutlinedTextField(about, { about = it; saved = false }, label = { Text("About you") }, placeholder = { Text("Age, where you live, work, what you like… whatever helps Claude answer as you") },
                minLines = 3, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
            Spacer(Modifier.height(8.dp))
            OutlinedTextField(style, { style = it; saved = false }, label = { Text("How you write") }, placeholder = { Text("Short, warm, lots of emoji, never formal, \"haha\" instead of \"lol\"…") },
                minLines = 3, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
        }
        Card {
            StepHead(null, "People in your chats")
            Spacer(Modifier.height(4.dp))
            Note("The chat name exactly as the app shows it (* matches anything). Who they are to you, and anything Claude should know.")
            contacts.forEachIndexed { i, c ->
                Column(Modifier.fillMaxWidth().padding(top = 10.dp).border(1.dp, MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(12.dp)).padding(10.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        OutlinedTextField(c.chat, { c.chat = it; saved = false }, label = { Text("Chat name") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.weight(1f))
                        IconButton(onClick = { contacts.removeAt(i); saved = false }) { Icon(Icons.Default.Close, contentDescription = "Remove") }
                    }
                    OutlinedTextField(c.relation, { c.relation = it; saved = false }, label = { Text("Who they are to you (e.g. my girlfriend)") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth().padding(top = 6.dp))
                    OutlinedTextField(c.notes, { c.notes = it; saved = false }, label = { Text("Notes (nickname, language, topics…)") }, minLines = 2, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth().padding(top = 6.dp))
                }
            }
            Spacer(Modifier.height(8.dp))
            OutlinedButton(onClick = { contacts.add(ContactRow("", "", "")); saved = false }, shape = RoundedCornerShape(10.dp)) {
                Icon(Icons.Default.Add, contentDescription = null); Spacer(Modifier.width(6.dp)); Text("Add a person")
            }
        }
        Button(enabled = !saving, onClick = {
            saving = true; error = null
            scope.launch {
                val body = JSONObject().put("name", name.trim()).put("pronouns", pronouns).put("language", language.trim())
                    .put("about", about.trim()).put("style", style.trim())
                    .put("contacts", org.json.JSONArray().apply { contacts.filter { it.chat.isNotBlank() }.forEach { put(JSONObject().put("chat", it.chat.trim()).put("relation", it.relation.trim()).put("notes", it.notes.trim())) } })
                val r = withContext(Dispatchers.IO) { WakeApi.call(ctx, "PUT", "/v1/wake/profile", body) }
                saving = false
                if (r.ok) saved = true else error = r.error()
            }
        }, shape = RoundedCornerShape(10.dp), modifier = Modifier.fillMaxWidth()) { Text(if (saving) "Saving…" else if (saved) "Saved ✓" else "Save") }
        Spacer(Modifier.height(30.dp))
    }
}

// ── Routines ────────────────────────────────────────────────────────────────────────────────────────

@Composable
private fun RoutinesTab(ctx: Context) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var routines by remember { mutableStateOf<List<JSONObject>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableStateOf(0) }
    var prompt by remember { mutableStateOf<String?>(null) }
    var promptSteps by remember { mutableStateOf<List<String>>(emptyList()) }
    var name by remember { mutableStateOf("Wake Claude") }
    var fireUrl by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var showToken by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var tests by remember { mutableStateOf<Map<String, Pair<Boolean?, String>>>(emptyMap()) }

    LaunchedEffect(reload) {
        val r = withContext(Dispatchers.IO) { WakeApi.call(ctx, "GET", "/v1/wake/routines") }
        if (r.ok) { routines = r.list("routines"); error = null } else { error = r.error(); if (routines == null) routines = emptyList() }
    }
    LaunchedEffect(Unit) {
        val r = withContext(Dispatchers.IO) { WakeApi.call(ctx, "GET", "/v1/wake/routine-prompt") }
        if (r.ok) {
            val j = r.json()
            prompt = j?.optString("prompt")?.ifBlank { null } ?: j?.optString("text")?.ifBlank { null } ?: if (j == null) r.text else null
            promptSteps = j?.optJSONArray("steps")?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
        }
    }

    fun test(id: String) {
        tests = tests + (id to (null to "Waking the routine…"))
        scope.launch {
            val r = withContext(Dispatchers.IO) { WakeApi.call(ctx, "POST", "/v1/wake/routines/" + Uri.encode(id) + "/test", JSONObject()) }
            val j = r.json()
            val link = j?.optString("sessionUrl")?.ifBlank { null } ?: j?.optString("claude_code_session_url")?.ifBlank { null } ?: j?.optString("url")?.ifBlank { null }
            tests = tests + (id to if (r.ok && j?.optBoolean("ok", true) != false) (true to (link ?: "Woken. The run shows on claude.ai.")) else (false to r.error()))
        }
    }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Note("A routine is the Claude that wakes up: it runs on claude.ai with your Ghost Browser connector, reads the message and acts by your rule.")
        ErrorLine(error)
        Card {
            StepHead(1, "Make the routine on claude.ai")
            Spacer(Modifier.height(6.dp))
            val steps = promptSteps.ifEmpty { listOf(
                "Copy the routine's instructions (below).",
                "Open claude.ai/code/routines and tap New routine. Name it \"Wake Claude\".",
                "Paste the instructions into the routine's prompt.",
                "Under Connectors, add your Ghost Browser connector (the one your Claude already uses for my-app.engineer).",
                "Under Triggers, add an API trigger and save the routine.",
                "Copy the trigger's URL and its token (the token is shown once) and paste both in step 2.",
            ) }
            steps.forEachIndexed { i, s -> Text("${i + 1}. $s", fontSize = 13.sp, lineHeight = 18.sp, modifier = Modifier.padding(vertical = 2.dp)) }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(enabled = prompt != null, onClick = { prompt?.let { copy(ctx, "Wake Claude routine", it) } }, shape = RoundedCornerShape(10.dp)) { Text("Copy instructions") }
                OutlinedButton(onClick = { openUrl(ctx, "https://claude.ai/code/routines") }, shape = RoundedCornerShape(10.dp)) { Text("Open claude.ai") }
            }
            if (prompt != null) {
                Spacer(Modifier.height(8.dp))
                Text(prompt!!.take(600) + if (prompt!!.length > 600) "…" else "", fontSize = 11.sp, fontFamily = FontFamily.Monospace, color = cs.onSurfaceVariant,
                    modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(cs.surfaceVariant).padding(10.dp))
            } else Note("The instructions load from your Ghost Browser.")
        }
        Card {
            StepHead(2, "Paste the trigger")
            Spacer(Modifier.height(8.dp))
            OutlinedTextField(name, { name = it }, label = { Text("Name") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
            Spacer(Modifier.height(8.dp))
            OutlinedTextField(fireUrl, { fireUrl = it.trim() }, label = { Text("Fire URL") }, placeholder = { Text("https://api.anthropic.com/v1/claude_code/routines/…/fire") }, singleLine = true, keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.Uri, autoCorrectEnabled = false), shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
            Spacer(Modifier.height(8.dp))
            OutlinedTextField(token, { token = it.trim() }, label = { Text("Token") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth(),
                visualTransformation = if (showToken) VisualTransformation.None else PasswordVisualTransformation(), keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.Password),
                trailingIcon = { TextButton(onClick = { showToken = !showToken }) { Text(if (showToken) "Hide" else "Show") } })
            Spacer(Modifier.height(4.dp))
            Note("The token is kept on your Ghost Browser and never shown again.")
            Spacer(Modifier.height(10.dp))
            Button(enabled = !busy && fireUrl.startsWith("https://") && token.isNotBlank(), onClick = {
                busy = true; error = null
                scope.launch {
                    val r = withContext(Dispatchers.IO) { WakeApi.call(ctx, "POST", "/v1/wake/routines", JSONObject().put("name", name.trim().ifBlank { "Wake Claude" }).put("fireUrl", fireUrl).put("token", token)) }
                    busy = false
                    if (r.ok) {
                        fireUrl = ""; token = ""; reload++
                        val id = r.json()?.let { it.optJSONObject("routine")?.optString("id") ?: it.optString("id") }?.ifBlank { null }
                        if (id != null) test(id)
                    } else error = r.error()
                }
            }, shape = RoundedCornerShape(10.dp)) { Text(if (busy) "Saving…" else "Save and test") }
        }
        Card {
            StepHead(3, "Your routines")
            Spacer(Modifier.height(4.dp))
            Note("Test wakes the routine once with a test message; the link opens that run on claude.ai.")
            if (routines == null) Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) }
            else if (routines!!.isEmpty()) { Spacer(Modifier.height(6.dp)); Note("None yet.") }
            routines?.forEach { r ->
                val id = r.optString("id")
                var confirm by remember(id) { mutableStateOf(false) }
                HorizontalDivider(Modifier.padding(vertical = 10.dp), color = cs.outline.copy(alpha = 0.5f))
                Text(r.optString("name").ifBlank { id }, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Text(listOf(r.optString("fire"), r.optString("token").let { if (it.isNotBlank()) "token $it" else "" }).filter { it.isNotBlank() }.joinToString(" · "),
                    color = cs.onSurfaceVariant, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                r.optString("why").takeIf { it.isNotBlank() }?.let { Text(it, color = cs.error, fontSize = 12.sp) }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 6.dp)) {
                    OutlinedButton(onClick = { test(id) }, shape = RoundedCornerShape(10.dp)) { Text("Test") }
                    TextButton(onClick = { confirm = true }) { Text("Delete", color = cs.error) }
                }
                tests[id]?.let { (ok, line) ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (ok == null) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp) else Dot(if (ok) GREEN else cs.error, 8)
                        Spacer(Modifier.width(8.dp))
                        if (ok == true && line.startsWith("http")) Text("Open the run on claude.ai", color = cs.primary, fontSize = 13.sp, modifier = Modifier.clickable { openUrl(ctx, line) })
                        else Text(line, fontSize = 13.sp, color = if (ok == false) cs.error else cs.onSurface)
                    }
                }
                if (confirm) AlertDialog(onDismissRequest = { confirm = false }, title = { Text("Delete this routine?") },
                    text = { Text("Rules that use it stop waking Claude until you pick another one. The routine itself stays on claude.ai.") },
                    confirmButton = { TextButton(onClick = {
                        confirm = false
                        scope.launch { val x = withContext(Dispatchers.IO) { WakeApi.call(ctx, "DELETE", "/v1/wake/routines/" + Uri.encode(id)) }; if (x.ok) reload++ else error = x.error() }
                    }) { Text("Delete") } },
                    dismissButton = { TextButton(onClick = { confirm = false }) { Text("Cancel") } })
            }
        }
        Spacer(Modifier.height(12.dp))
    }
}

// ── Runs ────────────────────────────────────────────────────────────────────────────────────────────

@Composable
private fun RunsTab(ctx: Context, resumeTick: Int) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var runs by remember { mutableStateOf<List<JSONObject>?>(null) }
    var proposals by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableStateOf(0) }
    var editing by remember { mutableStateOf<JSONObject?>(null) }
    var outcome by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(resumeTick, reload) {
        while (true) {
            val r = withContext(Dispatchers.IO) { WakeApi.call(ctx, "GET", "/v1/wake/runs?limit=50") }
            if (r.ok) { runs = r.list("runs"); error = null } else { error = r.error(); if (runs == null) runs = emptyList() }
            val p = withContext(Dispatchers.IO) { WakeApi.call(ctx, "GET", "/v1/wake/proposals?status=pending") }
            if (p.ok) proposals = p.list("proposals").filter { it.optString("status", "pending") == "pending" }
            delay(10_000)
        }
    }

    fun decide(p: JSONObject, decision: String, text: String?) {
        val local = WakeProposals.get(ctx, p.optString("proposalId").ifBlank { p.optString("id") })
        val merged = JSONObject((local ?: p).toString()).apply { if (!has("proposalId")) put("proposalId", p.optString("id")) }
        proposals = proposals.filter { it !== p }
        scope.launch {
            outcome = withContext(Dispatchers.IO) { WakeProposals.decide(ctx, merged, decision, text) }
            delay(1500); reload++
        }
    }

    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item { ErrorLine(error); outcome?.let { Text(it, fontSize = 13.sp, color = if (it.startsWith("Not sent")) cs.error else GREEN) } }
        if (proposals.isNotEmpty()) {
            item { Text("Waiting for you", style = MaterialTheme.typography.titleMedium) }
            items(proposals, key = { "p" + (it.optString("id") + it.optString("proposalId")) }) { p ->
                Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(cs.surface).border(1.dp, AMBER, RoundedCornerShape(14.dp)).padding(14.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        AppIconW(ctx, p.optString("pkg"), 24)
                        Spacer(Modifier.width(8.dp))
                        Text("Reply to ${p.optString("chat").ifBlank { "the chat" }}", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(whenText(timeOf(p)), color = cs.onSurfaceVariant, fontSize = 11.sp)
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(p.optString("text"), fontSize = 14.sp, lineHeight = 19.sp)
                    p.optString("why").takeIf { it.isNotBlank() }?.let { Spacer(Modifier.height(4.dp)); Note(it) }
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = { decide(p, "sent", null) }, shape = RoundedCornerShape(10.dp)) { Text("Send") }
                        OutlinedButton(onClick = { editing = p }, shape = RoundedCornerShape(10.dp)) { Text("Edit") }
                        TextButton(onClick = { decide(p, "discarded", null) }) { Text("Discard") }
                    }
                }
            }
        }
        item { Text("History", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 6.dp)) }
        if (runs == null) item { Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) } }
        else if (runs!!.isEmpty()) item { Note("No runs yet. Each time a message wakes Claude, it shows here with what Claude did.") }
        items(runs ?: emptyList(), key = { "r" + it.optString("id") + timeOf(it) }) { r ->
            val link = r.optString("sessionUrl").ifBlank { r.optString("session_url") }.ifBlank { r.optString("url") }
            val rep = r.optJSONObject("report")
            val out = rep?.optString("outcome")?.ifBlank { null } ?: r.optString("status")
            val bad = out.contains("fail", true) || out.contains("error", true)
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(cs.surface).border(1.dp, cs.outline, RoundedCornerShape(14.dp)).padding(12.dp), verticalAlignment = Alignment.Top) {
                Box(Modifier.padding(top = 5.dp)) { Dot(if (bad) cs.error else if (out.contains("skip", true) || out.contains("quiet", true)) cs.onSurfaceVariant else GREEN, 8) }
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Row {
                        Text(r.optString("chat").ifBlank { r.optString("app") }.ifBlank { "Run" }, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(whenText(timeOf(r)), color = cs.onSurfaceVariant, fontSize = 11.sp)
                    }
                    Text(listOf(r.optString("ruleName").ifBlank { r.optString("rule") }, r.optString("mode"), out).filter { it.isNotBlank() }.joinToString(" · "),
                        color = if (bad) cs.error else cs.onSurfaceVariant, fontSize = 12.sp)
                    (rep?.optString("summary")?.ifBlank { null } ?: r.optString("why")).takeIf { it.isNotBlank() }?.let { Text(it, fontSize = 13.sp, maxLines = 3, overflow = TextOverflow.Ellipsis) }
                    if (link.startsWith("http")) Text("Open on claude.ai", color = cs.primary, fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp).clickable { openUrl(ctx, link) })
                }
            }
        }
    }
    editing?.let { p ->
        var text by remember(p) { mutableStateOf(p.optString("text")) }
        AlertDialog(
            onDismissRequest = { editing = null },
            title = { Text("Reply to ${p.optString("chat").ifBlank { "the chat" }}") },
            text = { OutlinedTextField(text, { text = it }, minLines = 4, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth()) },
            confirmButton = { TextButton(enabled = text.isNotBlank(), onClick = { editing = null; decide(p, "edited-sent", text) }) { Text("Send") } },
            dismissButton = { TextButton(onClick = { editing = null }) { Text("Cancel") } },
        )
    }
}
