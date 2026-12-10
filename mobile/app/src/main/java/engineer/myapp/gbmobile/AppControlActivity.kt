package engineer.myapp.gbmobile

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
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.font.FontWeight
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
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

/**
 * Settings, Control other apps (owner 2026-12-02): set up the accessibility service, pick the apps Ghost Browser
 * may use (the only gate), Stop / Resume, and the activity timeline of everything it did.
 */
class AppControlActivity : ComponentActivity() {
    private val tick = mutableStateOf(0)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val dark = getSharedPreferences("gb", MODE_PRIVATE).getInt("themeMode", 0) != 1
        setContent { GbTheme(dark = dark) { AppControlScreen(this, dark, tick.value) { finish() } } }
    }

    override fun onResume() { super.onResume(); tick.value++ }
}

private data class LogEntry(val t: Long, val pkg: String, val label: String, val path: String, val action: String, val ok: Boolean, val error: String?)

private fun readEntries(ctx: Context): List<LogEntry> {
    val arr = AppControlState.readLog(ctx)
    return (0 until arr.length()).mapNotNull { i ->
        val o = arr.optJSONObject(i) ?: return@mapNotNull null
        LogEntry(o.optLong("t"), o.optString("app"), o.optString("label"), o.optString("path"),
            o.optString("action").ifBlank { o.optString("path") }, o.optBoolean("ok", true), o.optString("error").ifBlank { null })
    }.reversed()   // newest first
}

private val iconCache = HashMap<String, ImageBitmap?>()
private fun appIcon(ctx: Context, pkg: String): ImageBitmap? = synchronized(iconCache) {
    iconCache.getOrPut(pkg) {
        try { ctx.packageManager.getApplicationIcon(pkg).toBitmap(72, 72).asImageBitmap() } catch (e: Exception) { null }
    }
}

@Composable
private fun AppControlScreen(ctx: Context, dark: Boolean, resumeTick: Int, onClose: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    var enabled by remember { mutableStateOf(GbAccessibilityService.instance != null) }
    var stopped by remember { mutableStateOf(AppControlState.stopped(ctx)) }
    var allowed by remember { mutableStateOf(AppControlState.allowed(ctx)) }
    var apps by remember { mutableStateOf<List<InstalledApps.App>>(emptyList()) }
    var entries by remember { mutableStateOf<List<LogEntry>>(emptyList()) }
    var tab by remember { mutableStateOf(if (GbAccessibilityService.instance == null) 2 else 0) }

    LaunchedEffect(resumeTick) { apps = withContext(Dispatchers.IO) { InstalledApps.list(ctx) } }
    LaunchedEffect(resumeTick) {
        while (true) {   // live: the service state, Stop from the notification, new log lines
            enabled = GbAccessibilityService.instance != null
            stopped = AppControlState.stopped(ctx)
            allowed = AppControlState.allowed(ctx)
            entries = withContext(Dispatchers.IO) { readEntries(ctx) }
            delay(1500)
        }
    }

    Surface(color = cs.background, contentColor = cs.onBackground, modifier = Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.systemBars)) {
            Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 16.dp, top = 8.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = onClose) { Icon(Icons.Default.ArrowBack, contentDescription = "Back") }
                Column(Modifier.weight(1f)) {
                    Text("Control other apps", style = MaterialTheme.typography.headlineSmall)
                    Text("Ghost Browser uses the apps you allow, like you would", color = cs.onSurfaceVariant, fontSize = 12.sp)
                }
            }
            StateCard(enabled, stopped, allowed.size, dark,
                onStop = { AppControlState.setStopped(ctx, true); stopped = true },
                onResume = { AppControlState.setStopped(ctx, false); stopped = false },
                onSetup = { tab = 2 })
            TabRow(selectedTabIndex = tab, containerColor = cs.background, contentColor = accentOn(dark)) {
                listOf("Apps", "Activity", "Setup").forEachIndexed { i, t ->
                    Tab(selected = tab == i, onClick = { tab = i }, text = { Text(t, fontWeight = if (tab == i) FontWeight.SemiBold else FontWeight.Normal) })
                }
            }
            when (tab) {
                0 -> AllowList(ctx, apps, allowed) { pkg, on -> AppControlState.setAllowed(ctx, pkg, on); allowed = AppControlState.allowed(ctx) }
                1 -> Timeline(ctx, entries, dark) { AppControlState.clearLog(ctx); entries = emptyList() }
                else -> Onboarding(ctx, enabled, dark)
            }
        }
    }
}

@Composable
private fun StateCard(enabled: Boolean, stopped: Boolean, allowedCount: Int, dark: Boolean, onStop: () -> Unit, onResume: () -> Unit, onSetup: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    val green = Color(0xFF2E9E5B); val amber = Color(0xFFD08A1C)
    val (dot, title, sub) = when {
        !enabled -> Triple(cs.onSurfaceVariant, "Off", "Turn on the Ghost Browser accessibility service to begin")
        stopped -> Triple(amber, "Stopped", "Nothing is touched until you resume")
        else -> Triple(green, "Ready", if (allowedCount == 0) "No apps allowed yet" else "$allowedCount app${if (allowedCount == 1) "" else "s"} allowed")
    }
    Row(
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp).fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(cs.surface)
            .border(1.dp, cs.outline, RoundedCornerShape(16.dp)).padding(14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(10.dp).clip(CircleShape).background(dot))
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleMedium)
            Text(sub, color = cs.onSurfaceVariant, fontSize = 12.sp)
        }
        when {
            !enabled -> Button(onClick = onSetup, shape = RoundedCornerShape(10.dp)) { Text("Set up") }
            stopped -> Button(onClick = onResume, shape = RoundedCornerShape(10.dp)) { Text("Resume") }
            else -> Button(onClick = onStop, shape = RoundedCornerShape(10.dp), colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFD93025), contentColor = Color.White)) { Text("Stop all") }
        }
    }
}

@Composable
private fun SearchBox(value: String, placeholder: String, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value, onValueChange = onChange, singleLine = true, placeholder = { Text(placeholder) },
        leadingIcon = { Icon(Icons.Default.Search, contentDescription = null) },
        shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth(),
    )
}

@Composable
private fun AllowList(ctx: Context, apps: List<InstalledApps.App>, allowed: Set<String>, onSet: (String, Boolean) -> Unit) {
    val cs = MaterialTheme.colorScheme
    var q by remember { mutableStateOf("") }
    // allowed apps first, in the order of when the list loaded: a switch never moves its row under the finger
    val order = remember(apps) { val a = AppControlState.allowed(ctx); apps.sortedWith(compareBy({ it.pkg !in a }, { it.label.lowercase() })) }
    val shown = order.filter { q.isBlank() || it.label.contains(q, true) || it.pkg.contains(q, true) }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        Spacer(Modifier.height(12.dp))
        SearchBox(q, "Search apps") { q = it }
        Spacer(Modifier.height(6.dp))
        Text("Only the apps switched on here can be opened, read or touched. Everything else stays out of reach.", color = cs.onSurfaceVariant, fontSize = 12.sp)
        Spacer(Modifier.height(6.dp))
        if (apps.isEmpty()) Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) }
        LazyColumn(Modifier.fillMaxSize()) {
            items(shown, key = { it.pkg }) { a ->
                val on = a.pkg in allowed
                Row(Modifier.fillMaxWidth().clickable { onSet(a.pkg, !on) }.padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                    AppIcon(ctx, a.pkg, 36)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text(a.label, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(a.pkg, color = cs.onSurfaceVariant, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Switch(checked = on, onCheckedChange = { onSet(a.pkg, it) }, colors = SwitchDefaults.colors(
                        uncheckedThumbColor = cs.onSurfaceVariant, uncheckedTrackColor = cs.surfaceVariant, uncheckedBorderColor = cs.onSurfaceVariant))
                }
                HorizontalDivider(color = cs.outline.copy(alpha = 0.5f))
            }
        }
    }
}

@Composable
private fun AppIcon(ctx: Context, pkg: String, size: Int) {
    val cs = MaterialTheme.colorScheme
    val bmp = remember(pkg) { if (pkg.isBlank()) null else appIcon(ctx, pkg) }
    if (bmp != null) Image(bmp, contentDescription = null, modifier = Modifier.size(size.dp).clip(RoundedCornerShape((size / 4).dp)))
    else Box(Modifier.size(size.dp).clip(RoundedCornerShape((size / 4).dp)).background(cs.surfaceVariant), contentAlignment = Alignment.Center) {
        Text("GB", fontSize = (size / 3).sp, color = cs.onSurfaceVariant)
    }
}

private fun dayKey(t: Long): String {
    val c = Calendar.getInstance(); val today = c.get(Calendar.YEAR) * 1000 + c.get(Calendar.DAY_OF_YEAR)
    c.timeInMillis = t; val d = c.get(Calendar.YEAR) * 1000 + c.get(Calendar.DAY_OF_YEAR)
    return when {
        d == today -> "Today"
        d == today - 1 -> "Yesterday"
        else -> SimpleDateFormat("EEEE d MMMM", Locale.getDefault()).format(Date(t))
    }
}

/** One card per run of actions in the same app, under its day. */
private data class Group(val day: String, val pkg: String, val label: String, val items: List<LogEntry>)

private fun group(entries: List<LogEntry>): List<Group> {
    val out = ArrayList<Group>()
    var cur: MutableList<LogEntry>? = null; var day = ""; var pkg = ""
    for (e in entries) {
        val d = dayKey(e.t)
        if (cur == null || d != day || e.pkg != pkg || (cur.last().t - e.t) > 10 * 60_000) {
            cur = ArrayList(); day = d; pkg = e.pkg
            out.add(Group(d, e.pkg, e.label.ifBlank { if (e.pkg.isBlank()) "Ghost Browser" else e.pkg }, cur))
        }
        cur.add(e)
    }
    return out
}

@Composable
private fun Timeline(ctx: Context, entries: List<LogEntry>, dark: Boolean, onClear: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    var q by remember { mutableStateOf("") }
    var appFilter by remember { mutableStateOf<String?>(null) }
    var confirmClear by remember { mutableStateOf(false) }
    val appsInLog = entries.filter { it.pkg.isNotBlank() }.distinctBy { it.pkg }.map { it.pkg to it.label.ifBlank { it.pkg } }
    val shown = entries.filter { e ->
        (appFilter == null || e.pkg == appFilter) &&
            (q.isBlank() || e.action.contains(q, true) || e.label.contains(q, true) || (e.error ?: "").contains(q, true))
    }
    val groups = group(shown)
    val fmt = remember { SimpleDateFormat("HH:mm:ss", Locale.getDefault()) }

    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) { SearchBox(q, "Search the activity") { q = it } }
            TextButton(onClick = { confirmClear = true }, enabled = entries.isNotEmpty()) { Text("Clear") }
        }
        Spacer(Modifier.height(8.dp))
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(selected = appFilter == null, onClick = { appFilter = null }, label = { Text("All apps") })
            appsInLog.forEach { (p, l) ->
                FilterChip(selected = appFilter == p, onClick = { appFilter = if (appFilter == p) null else p },
                    leadingIcon = { AppIcon(ctx, p, 18) }, label = { Text(l, maxLines = 1) })
            }
        }
        if (groups.isEmpty()) {
            Box(Modifier.fillMaxWidth().padding(top = 48.dp), contentAlignment = Alignment.Center) {
                Text(if (entries.isEmpty()) "Nothing yet. Actions appear here the moment they happen." else "Nothing matches.", color = cs.onSurfaceVariant)
            }
        }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 8.dp)) {
            item(key = "note") { Text("Each action Ghost Browser took, newest first. What was on the screen and what was typed are never kept.", color = cs.onSurfaceVariant, fontSize = 11.sp) }
            var lastDay = ""
            groups.forEachIndexed { gi, g ->
                if (g.day != lastDay) {
                    lastDay = g.day
                    item(key = "day-$gi") { Text(g.day, style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 14.dp, bottom = 6.dp)) }
                }
                item(key = "g-$gi-${g.items.first().t}") {
                    Column(Modifier.fillMaxWidth().padding(bottom = 10.dp).clip(RoundedCornerShape(14.dp)).background(cs.surface)
                        .border(1.dp, cs.outline, RoundedCornerShape(14.dp)).padding(12.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            AppIcon(ctx, g.pkg, 28)
                            Spacer(Modifier.width(10.dp))
                            Text(g.label, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text("${g.items.size} action${if (g.items.size == 1) "" else "s"}", color = cs.onSurfaceVariant, fontSize = 11.sp)
                        }
                        Spacer(Modifier.height(8.dp))
                        g.items.forEachIndexed { i, e ->
                            Row(Modifier.fillMaxWidth().padding(vertical = 5.dp), verticalAlignment = Alignment.Top) {
                                // the timeline rail
                                Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.width(28.dp)) {
                                    Box(Modifier.padding(top = 5.dp).size(8.dp).clip(CircleShape).background(if (e.ok) Color(0xFF2E9E5B) else cs.error))
                                }
                                Column(Modifier.weight(1f)) {
                                    Text(e.action.replaceFirstChar { it.uppercase() }, fontSize = 14.sp)
                                    if (!e.ok && e.error != null) Text(e.error, color = cs.error, fontSize = 12.sp)
                                }
                                Spacer(Modifier.width(8.dp))
                                Text(fmt.format(Date(e.t)), color = cs.onSurfaceVariant, fontSize = 11.sp)
                            }
                            if (i < g.items.size - 1) HorizontalDivider(Modifier.padding(start = 28.dp), color = cs.outline.copy(alpha = 0.4f))
                        }
                    }
                }
            }
        }
    }
    if (confirmClear) AlertDialog(
        onDismissRequest = { confirmClear = false },
        title = { Text("Clear the activity?") },
        text = { Text("Every logged action on this phone is removed.") },
        confirmButton = { TextButton(onClick = { confirmClear = false; onClear() }) { Text("Clear") } },
        dismissButton = { TextButton(onClick = { confirmClear = false }) { Text("Cancel") } },
    )
}

@Composable
private fun Onboarding(ctx: Context, enabled: Boolean, dark: Boolean) {
    val cs = MaterialTheme.colorScheme
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
        Step(null, "What this does",
            "Your AI (through Ghost Browser's connector) can open the apps you allow on this phone, read what is on their screen, tap, type, scroll and take screenshots, the way you would with your finger. While it works, a notification at the top says which app it is using, with a Stop button.")
        Spacer(Modifier.height(12.dp))
        Step(1, "Allow restricted settings (Android 13 and newer)",
            "Ghost Browser was installed outside the Play Store, so Android first hides its accessibility switch. Open App info, tap the three dots at the top right, then \"Allow restricted settings\". Skip this if the switch in step 2 is not greyed out.") {
            OutlinedButton(onClick = {
                try { ctx.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.packageName)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (e: Exception) {}
            }, shape = RoundedCornerShape(10.dp)) { Text("Open App info") }
        }
        Spacer(Modifier.height(12.dp))
        Step(2, "Turn on the Ghost Browser service",
            "In Accessibility, open Downloaded apps (or Installed services), choose \"Ghost Browser: control other apps\" and switch it on.") {
            Button(onClick = {
                try { ctx.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (e: Exception) {}
            }, shape = RoundedCornerShape(10.dp)) { Text("Open Accessibility settings") }
        }
        Spacer(Modifier.height(12.dp))
        Step(3, "Choose the apps", "On the Apps tab, switch on each app Ghost Browser may use. Nothing else can be opened, read or touched.")
        Spacer(Modifier.height(16.dp))
        Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(cs.surfaceVariant).padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(10.dp).clip(CircleShape).background(if (enabled) Color(0xFF2E9E5B) else cs.onSurfaceVariant))
            Spacer(Modifier.width(10.dp))
            Text(if (enabled) "The service is on and running." else "The service is off.", fontSize = 13.sp)
            Spacer(Modifier.weight(1f))
            Text(if (Build.VERSION.SDK_INT >= 30) "screenshots: yes" else "screenshots: Android 11+", color = cs.onSurfaceVariant, fontSize = 11.sp)
        }
        Spacer(Modifier.height(20.dp))
        NextToYourApp(ctx, enabled, dark)
    }
}

/**
 * Setup, "Next to your app" (owner 2026-12-02): the controlled app beside the one she is using (split screen) or
 * floating over it, with live checks like the accessibility one, fix buttons, a real Test it, the default mode
 * and the lock (the shield).
 */
@Composable
private fun NextToYourApp(ctx: Context, enabled: Boolean, dark: Boolean) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var tick by remember { mutableStateOf(0) }
    LaunchedEffect(Unit) { while (true) { delay(1500); tick++ } }   // live: the switches can change in Developer options
    val split = remember(tick) { AppWindowPrefs.splitVerdict(ctx) }
    val fl = remember(tick) { AppWindowPrefs.floatVerdict(ctx) }
    val freeform = remember(tick) { AppWindowPrefs.freeformSetting(ctx) }
    val resizable = remember(tick) { AppWindowPrefs.forceResizable(ctx) }
    var mode by remember { mutableStateOf(AppWindowPrefs.defaultMode(ctx)) }
    var lock by remember { mutableStateOf(AppWindowPrefs.lock(ctx)) }
    var testing by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<String?>(null) }

    Text("Next to your app", style = MaterialTheme.typography.titleLarge)
    Spacer(Modifier.height(4.dp))
    Text("So you can keep using your own app (for example Claude, to approve what it does) while Ghost Browser works in another one: side by side in split screen, or in a floating window on top. The app it works in is locked for your finger while it works, so nothing gets in its way.",
        color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp)
    Spacer(Modifier.height(12.dp))

    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(cs.surface).border(1.dp, cs.outline, RoundedCornerShape(16.dp)).padding(16.dp)) {
        Check(if (enabled) AppWindowRules.Check.OK else AppWindowRules.Check.NEEDS_SETUP, "Accessibility service",
            if (enabled) "On and running." else "Off. Turn it on in step 2 above.")
        HorizontalDivider(Modifier.padding(vertical = 10.dp), color = cs.outline.copy(alpha = 0.5f))
        Check(split.check, "Split screen", split.message)
        HorizontalDivider(Modifier.padding(vertical = 10.dp), color = cs.outline.copy(alpha = 0.5f))
        Check(fl.check, "Floating windows", fl.message)
        Spacer(Modifier.height(8.dp))
        Text("In Developer options, turn on:", fontSize = 13.sp)
        SwitchState("Enable freeform windows", freeform)
        SwitchState("Force activities to be resizable", resizable)
        Spacer(Modifier.height(4.dp))
        Text("If Developer options are hidden: Settings → About phone → Software information → tap Build number 7 times. Samsung phones also have their own pop-up view, which Test it finds without these switches.",
            color = cs.onSurfaceVariant, fontSize = 12.sp, lineHeight = 16.sp)
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = {
                try { ctx.startActivity(Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                catch (e: Exception) { try { ctx.startActivity(Intent(Settings.ACTION_DEVICE_INFO_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (x: Exception) {} }
            }, shape = RoundedCornerShape(10.dp)) { Text("Open Developer options") }
            Button(enabled = enabled && !testing, onClick = {
                testing = true; testResult = null
                scope.launch {
                    val r = withContext(Dispatchers.IO) { GbAccessibilityService.instance?.win?.testFloat() }
                    testResult = when {
                        r == null -> "Turn on the accessibility service first."
                        r.ok -> "Passed: a floating window opened (${r.bounds?.w} × ${r.bounds?.h}) over this screen."
                        else -> "Did not pass: ${r.why ?: "the window did not float"}."
                    }
                    testing = false; tick++
                }
            }, shape = RoundedCornerShape(10.dp)) { Text(if (testing) "Testing…" else "Test it") }
        }
        testResult?.let { Spacer(Modifier.height(6.dp)); Text(it, fontSize = 13.sp, color = if (it.startsWith("Passed")) Color(0xFF2E9E5B) else cs.error) }
    }

    Spacer(Modifier.height(12.dp))
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(cs.surface).border(1.dp, cs.outline, RoundedCornerShape(16.dp)).padding(16.dp)) {
        Text("How Ghost Browser opens an app", style = MaterialTheme.typography.titleMedium)
        Spacer(Modifier.height(4.dp))
        Text("Your AI can still ask for another way each time.", color = cs.onSurfaceVariant, fontSize = 12.sp)
        Spacer(Modifier.height(8.dp))
        val opts = listOf("auto" to "Auto", "split" to "Split", "float" to "Float", "full" to "Full screen")
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            opts.forEach { (k, l) -> FilterChip(selected = mode == k, onClick = { mode = k; AppWindowPrefs.setDefaultMode(ctx, k) }, label = { Text(l) }) }
        }
        Spacer(Modifier.height(6.dp))
        Text(when (mode) {
            "auto" -> "Floating if floating windows work here, else split screen, else full screen."
            "split" -> "Side by side with the app you are using (floating, then full screen if split is not possible)."
            "float" -> "A floating window over your app (split, then full screen if floating is not possible)."
            else -> "Takes the whole screen, as before; your app goes to the background."
        }, color = cs.onSurfaceVariant, fontSize = 12.sp)
        HorizontalDivider(Modifier.padding(vertical = 12.dp), color = cs.outline.copy(alpha = 0.5f))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Lock the app while Ghost Browser works", fontSize = 15.sp)
                Text("In split screen and floating windows your finger cannot touch it (Take over on the frame, or Stop in the notification, gives it back). Your own app stays fully usable.",
                    color = cs.onSurfaceVariant, fontSize = 12.sp, lineHeight = 16.sp)
            }
            Spacer(Modifier.width(8.dp))
            Switch(checked = lock, onCheckedChange = { lock = it; AppWindowPrefs.setLock(ctx, it); GbAccessibilityService.instance?.win?.let { w -> Thread { try { w.follow() } catch (e: Exception) {} }.start() } })
        }
    }
    Spacer(Modifier.height(24.dp))
}

@Composable
private fun Check(state: AppWindowRules.Check, title: String, body: String) {
    val cs = MaterialTheme.colorScheme
    val (mark, color) = when (state) {
        AppWindowRules.Check.OK -> "✓" to Color(0xFF2E9E5B)
        AppWindowRules.Check.UNTESTED -> "?" to Color(0xFFD08A1C)
        AppWindowRules.Check.NOT_SUPPORTED -> "–" to cs.onSurfaceVariant
        else -> "!" to cs.error
    }
    Row(verticalAlignment = Alignment.Top) {
        Box(Modifier.size(22.dp).clip(CircleShape).background(color), contentAlignment = Alignment.Center) {
            Text(mark, color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.width(10.dp))
        Column {
            Text(title, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Text(body, color = cs.onSurfaceVariant, fontSize = 12.sp, lineHeight = 16.sp)
        }
    }
}

@Composable
private fun SwitchState(name: String, on: Boolean) {
    val cs = MaterialTheme.colorScheme
    Row(Modifier.padding(start = 4.dp, top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(8.dp).clip(CircleShape).background(if (on) Color(0xFF2E9E5B) else cs.onSurfaceVariant))
        Spacer(Modifier.width(8.dp))
        Text("\"$name\"", fontSize = 13.sp, modifier = Modifier.weight(1f))
        Text(if (on) "on" else "off", fontSize = 12.sp, color = if (on) Color(0xFF2E9E5B) else cs.onSurfaceVariant)
    }
}

@Composable
private fun Step(n: Int?, title: String, body: String, action: (@Composable () -> Unit)? = null) {
    val cs = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(cs.surface).border(1.dp, cs.outline, RoundedCornerShape(16.dp)).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (n != null) {
                Box(Modifier.size(24.dp).clip(CircleShape).background(MaterialTheme.colorScheme.primary), contentAlignment = Alignment.Center) {
                    Text("$n", color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                }
                Spacer(Modifier.width(10.dp))
            }
            Text(title, style = MaterialTheme.typography.titleMedium)
        }
        Spacer(Modifier.height(6.dp))
        Text(body, color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp)
        if (action != null) { Spacer(Modifier.height(10.dp)); action() }
    }
}
