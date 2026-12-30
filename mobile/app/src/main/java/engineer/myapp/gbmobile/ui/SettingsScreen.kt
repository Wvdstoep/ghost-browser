package engineer.myapp.gbmobile.ui

import engineer.myapp.gb.shared.DeviceOpt
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * S5 — the redesigned settings, in Compose. Replaces the old bottom-sheet "chaos" with six structured
 * sections (Account & sync · Profiles · Devices & ring · Automations & roles · Network & exit ·
 * Appearance). Every value is a reactive [SettingsUi] MutableState the Activity keeps in sync; every
 * action is a lambda in [SettingsActions]. The old view-based panel stays until S6 reaches full parity.
 */

/** Reactive state the Activity updates; the screen recomposes off it. */
class SettingsUi {
    val clusterStatus = mutableStateOf("Cluster: off")
    val connected = mutableStateOf(false)
    var clusterUrl = ""

    val profiles = mutableStateOf<List<String>>(listOf("default"))
    val currentProfile = mutableStateOf("default")
    val roleNames = mutableStateOf<List<String>>(listOf("(none)"))
    val roleForCurrent = mutableStateOf("(none)")
    val platforms = mutableStateOf<List<PlatformOpt>>(emptyList())

    val phoneCaps = mutableStateOf("")
    val devices = mutableStateOf<List<DeviceOpt>>(emptyList())
    val useLocal = mutableStateOf(false)
    val modelLabels = mutableStateOf<List<String>>(emptyList())
    val modelIndex = mutableStateOf(0)
    val modelStatus = mutableStateOf("not downloaded")
    val modelProgress = mutableStateOf(-1)   // -1 hidden, else 0..100
    val customUrl = mutableStateOf("")        // the .task URL for the Custom model
    val endpoint = mutableStateOf(""); val apiKey = mutableStateOf(""); val ollamaModel = mutableStateOf(""); var hfToken = ""
    val ollamaModels = mutableStateOf<List<String>>(emptyList())   // fetched from the endpoint
    val ollamaBusy = mutableStateOf(false)
    val ollamaNote = mutableStateOf("")

    val log = mutableStateOf("")             // live activity log (restored)

    val themeMode = mutableStateOf(0)        // 0 dark, 1 light

    /* The two Android permissions background work needs; the Activity refreshes them on every resume. */
    val needOverlay = mutableStateOf(false)
    val needBattery = mutableStateOf(false)
}

/** Actions wired to the Activity's existing logic (so both UIs drive the same code paths). */
class SettingsActions(
    /* Settings ▸ Security (2026-12-27): the state the activity fills, and its four actions. */
    val security: engineer.myapp.gb.shared.SecurityUi? = null,
    val onLoadSecurity: (() -> Unit)? = null,
    val onRevokeDevice: ((String) -> Unit)? = null,
    val onOpenAuditPage: (() -> Unit)? = null,
    val onOpenScopePage: (() -> Unit)? = null,
    val onLoadReconTraining: (() -> Unit)? = null,
    val onReconCollect: (() -> Unit)? = null,
    val onReconTrain: (() -> Unit)? = null,
    val onReconScan: ((String) -> Unit)? = null,
    val onSaveClusterUrl: (String) -> Unit,
    val onSignIn: () -> Unit,
    val onSignOut: () -> Unit = {},
    val onConnectToggle: () -> Unit,
    val onResync: () -> Unit,
    val onOpenHub: () -> Unit,
    /* Defaulted so adding the pipeline page touched no other construction site. */
    val onOpenTraining: () -> Unit = {},
    val trainingLine: () -> String = { "" },
    val onSwitchProfile: (String) -> Unit,
    val onSetRole: (String) -> Unit,
    val onLoadRoles: () -> Unit,
    val onLoadPlatforms: () -> Unit,
    val onOpenPlatform: (String, String) -> Unit,
    val onSetCookieSync: (String, Boolean) -> Unit = { _, _ -> },
    val onSetUseLocal: (Boolean) -> Unit,
    val onSelectModelIndex: (Int) -> Unit,
    val onDownloadModel: () -> Unit,
    val onSetCustomModelUrl: (String) -> Unit = {},
    val onSaveOllama: (endpoint: String, apiKey: String, model: String, hfToken: String) -> Unit,
    val onFetchModels: (endpoint: String, apiKey: String) -> Unit,
    val onPullClusterConfig: () -> Unit,
    val onOpenDownloads: () -> Unit = {},
    val onRefreshDevices: () -> Unit,
    val onOpenTailscale: () -> Unit,
    val onSetTheme: (Int) -> Unit,
    val onClearLog: () -> Unit,
    /* The password that opens the instance without the platform, set from the phone too. */
    val onSetPassword: (String) -> Unit = {},
    /* Open the Android screen for each background permission — only ever from a tap here. */
    val onAllowOverlay: () -> Unit = {},
    val onAllowBattery: () -> Unit = {},
    /* Control other apps (2026-12-02): the allow list, Stop and the activity log, on a screen of its own. */
    val onOpenAppControl: () -> Unit = {},
    /* Wake Claude (2026-12-03): notifications of the apps the owner picks wake her Claude routine. */
    val onOpenWakeClaude: () -> Unit = {},
)

@Composable
fun SettingsScreen(visible: Boolean, ui: SettingsUi, act: SettingsActions, onClose: () -> Unit) {
    if (!visible) return
    val cs = MaterialTheme.colorScheme
    Surface(color = cs.background, contentColor = cs.onBackground, modifier = Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.statusBars)) {
            // Header
            Row(
                Modifier.fillMaxWidth().padding(start = 20.dp, end = 12.dp, top = 16.dp, bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Settings", style = MaterialTheme.typography.headlineSmall)
                    Text("Everything for this device and your account", color = cs.onSurfaceVariant, fontSize = 12.sp)
                }
                IconButton(onClick = onClose) { Icon(Icons.Default.Close, contentDescription = "Close") }
            }
            HorizontalDivider(color = cs.outline)

            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {

                // 1 ─ Account & sync ------------------------------------------------------------------
                SectionCard("☁", "Account & sync", "Sign in to my-app.engineer, connect this device, keep data in sync") {
                    StatusPill(ui.connected.value, ui.clusterStatus.value)
                    Spacer(Modifier.height(12.dp))
                    Primary("Sign in with MyApp.Engineer", Modifier.fillMaxWidth(), act.onSignIn)
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Ghost("Re-sync now", Modifier.weight(1f), act.onResync)
                        Ghost("Open Device Hub", Modifier.weight(1f), act.onOpenHub)
                    }
                    /*
                     * THE PIPELINE, FROM THE PHONE AS WELL AS THE DESKTOP.
                     *
                     * The round runs on a laptop, but the question "is it learning, and from what"
                     * gets asked wherever the phone happens to be. One UI means it answers here too.
                     */
                    Spacer(Modifier.height(10.dp))
                    val tl = act.trainingLine()
                    if (tl.isNotBlank()) { Note(tl); Spacer(Modifier.height(6.dp)) }
                    Ghost("Training pipeline", Modifier.fillMaxWidth(), act.onOpenTraining)
                    Note("Browser automations and roles load from the cluster on sign-in. Security Recon flows and watchers stay on this phone unless sharing is enabled in Security Recon.")
                }

                // 1b ─ Downloads: every file the cluster browser captured, like any browser's list ------
                SectionCard("⬇", "Downloads", "Files your Ghost Browser captured — songs, pictures, exports. Play, save to this device, or delete") {
                    Primary("Open downloads", Modifier.fillMaxWidth(), act.onOpenDownloads)
                }

                // 2 ─ Profiles ------------------------------------------------------------------------
                SectionCard("👤", "Profiles", "Isolated browser identities — each its own cookies and role") {
                    Text("Open a platform", color = cs.onSurfaceVariant, fontSize = 12.sp)
                    Spacer(Modifier.height(6.dp))
                    if (ui.platforms.value.isEmpty()) Text("Load your platforms from the cluster to open & sign in here.", color = cs.onSurfaceVariant, fontSize = 12.sp)
                    else Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        ui.platforms.value.forEach { p ->
                            Row(
                                Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(cs.surfaceVariant)
                                    .clickable { act.onOpenPlatform(p.profile, p.site) }.padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(p.label, fontSize = 14.sp)
                                    Text(if (p.signedIn) "signed in on this phone" else "tap to open & sign in", color = if (p.signedIn) GbGreen else cs.onSurfaceVariant, fontSize = 11.sp)
                                }
                                Box(Modifier.size(9.dp).clip(RoundedCornerShape(5.dp)).background(if (p.signedIn) GbGreen else cs.onSurfaceVariant))
                            }
                        }
                    }
                    TextButton(onClick = act.onLoadPlatforms) { Text("Load platforms from cluster") }
                    Spacer(Modifier.height(8.dp)); HorizontalDivider(color = cs.outline); Spacer(Modifier.height(12.dp))
                    Text("Active", color = cs.onSurfaceVariant, fontSize = 12.sp)
                    Spacer(Modifier.height(6.dp))
                    FlowChips(ui.profiles.value, ui.currentProfile.value) { act.onSwitchProfile(it) }
                    Spacer(Modifier.height(12.dp))
                    Text("New profiles are added on the Profiles page, where you choose where each one is kept.", color = cs.onSurfaceVariant, fontSize = 12.sp)
                    Spacer(Modifier.height(14.dp))
                    Text("Role for “${ui.currentProfile.value}”", color = cs.onSurfaceVariant, fontSize = 12.sp)
                    Spacer(Modifier.height(6.dp))
                    Dropdown(ui.roleNames.value, ui.roleNames.value.indexOf(ui.roleForCurrent.value).coerceAtLeast(0)) { i ->
                        act.onSetRole(ui.roleNames.value.getOrElse(i) { "(none)" })
                    }
                    TextButton(onClick = act.onLoadRoles) { Text("Reload roles from cluster") }
                }

                // 3 ─ Devices & ring ------------------------------------------------------------------
                SectionCard("📱", "Devices & ring", "What this phone can do, the on-device model, and the connected devices") {
                    Text("This phone", color = cs.onSurfaceVariant, fontSize = 12.sp)
                    Spacer(Modifier.height(4.dp))
                    Text(ui.phoneCaps.value.ifBlank { "android · native touch · real IP" }, fontFamily = FontFamily.Monospace, fontSize = 12.sp)
                    Spacer(Modifier.height(14.dp))

                    ToggleRow("Use on-device model", "Run the agent locally on this phone (no cluster needed)", ui.useLocal.value) { act.onSetUseLocal(it) }
                    Spacer(Modifier.height(10.dp))
                    Dropdown(ui.modelLabels.value, ui.modelIndex.value) { act.onSelectModelIndex(it) }
                    Spacer(Modifier.height(8.dp))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(ui.modelStatus.value, color = if (ui.modelStatus.value.contains("✓")) GbGreen else cs.onSurfaceVariant, fontSize = 12.sp, modifier = Modifier.weight(1f))
                        Primary(if (ui.modelStatus.value.contains("✓")) "Re-download" else "Download", onClick = act.onDownloadModel)
                    }
                    if (ui.modelProgress.value in 0..100) {
                        Spacer(Modifier.height(8.dp))
                        LinearProgressIndicator(progress = { ui.modelProgress.value / 100f }, modifier = Modifier.fillMaxWidth(), color = GbGreen)
                    }
                    Spacer(Modifier.height(14.dp))
                    Text("Or a cloud model (Ollama Cloud / OpenAI-compatible)", color = cs.onSurfaceVariant, fontSize = 12.sp)
                    Text("A capable cloud model is far stronger than the on-device one for real flows.", color = cs.onSurfaceVariant, fontSize = 11.sp)
                    Spacer(Modifier.height(8.dp))
                    if (ui.endpoint.value.isBlank()) ui.endpoint.value = "https://ollama.com/v1"
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Primary("Use Ollama Cloud", Modifier.weight(1f)) { ui.endpoint.value = "https://ollama.com/v1"; act.onFetchModels(ui.endpoint.value, ui.apiKey.value) }
                        Ghost("Self-hosted", Modifier.weight(1f)) { act.onPullClusterConfig() }
                    }
                    Spacer(Modifier.height(8.dp))
                    Field("Endpoint", ui.endpoint.value, { ui.endpoint.value = it }, mono = true)
                    Spacer(Modifier.height(8.dp)); PasswordField("API key", ui.apiKey.value) { ui.apiKey.value = it }
                    Spacer(Modifier.height(8.dp))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Model", color = cs.onSurfaceVariant, fontSize = 12.sp, modifier = Modifier.weight(1f))
                        if (ui.ollamaBusy.value) CircularProgressIndicator(Modifier.size(15.dp), color = GbGreen, strokeWidth = 2.dp)
                        else TextButton(onClick = { act.onFetchModels(ui.endpoint.value, ui.apiKey.value) }) { Text("Fetch models") }
                    }
                    if (ui.ollamaModels.value.isNotEmpty()) {
                        Dropdown(ui.ollamaModels.value, ui.ollamaModels.value.indexOf(ui.ollamaModel.value).coerceAtLeast(0)) { i -> ui.ollamaModel.value = ui.ollamaModels.value.getOrElse(i) { ui.ollamaModel.value } }
                    } else Field("Model name", ui.ollamaModel.value, { ui.ollamaModel.value = it }, mono = true)
                    if (ui.ollamaNote.value.isNotBlank()) { Spacer(Modifier.height(4.dp)); Text(ui.ollamaNote.value, color = cs.onSurfaceVariant, fontSize = 11.sp) }
                    Spacer(Modifier.height(10.dp))
                    Primary("Save cloud model", Modifier.fillMaxWidth()) { act.onSaveOllama(ui.endpoint.value, ui.apiKey.value, ui.ollamaModel.value, ui.hfToken) }

                    Spacer(Modifier.height(16.dp))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Connected devices", color = cs.onSurfaceVariant, fontSize = 12.sp, modifier = Modifier.weight(1f))
                        TextButton(onClick = act.onRefreshDevices) { Text("Refresh") }
                    }
                    val ds = ui.devices.value.filter { it.id != "local" && it.id != "cluster" && it.id != "auto" }
                    if (ds.isEmpty()) Text("No other devices online.", color = cs.onSurfaceVariant, fontSize = 12.sp)
                    else Column(verticalArrangement = Arrangement.spacedBy(8.dp)) { ds.forEach { DeviceRow(it) } }
                }

                // 4 ─ Activity ------------------------------------------------------------------------
                SectionCard("📜", "Activity", "What this device and the agent are doing right now") {
                    Surface(color = cs.surfaceVariant, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth()) {
                        val log = ui.log.value
                        Text(
                            if (log.isBlank()) "No activity yet." else log.takeLast(4000),
                            modifier = Modifier.heightIn(min = 80.dp, max = 220.dp).verticalScroll(rememberScrollState()).padding(12.dp),
                            color = cs.onSurfaceVariant, fontFamily = FontFamily.Monospace, fontSize = 11.sp, lineHeight = 15.sp,
                        )
                    }
                    TextButton(onClick = act.onClearLog) { Text("Clear") }
                }

                // 5 ─ Network & exit ------------------------------------------------------------------
                SectionCard("🛡", "Network & exit", "Stealth exit and the residential IP this device operates on") {
                    Text("This phone operates on its own real mobile IP — the strongest fingerprint for Cloudflare-gated sites.", fontSize = 13.sp)
                    Spacer(Modifier.height(10.dp))
                    Ghost("Open Tailscale (exit node)", Modifier.fillMaxWidth(), act.onOpenTailscale)
                    Note("The cluster's GB keeps its own in-image exit node; on-device runs use this device's network directly.")
                }

                // 6 ─ Appearance ----------------------------------------------------------------------
                SectionCard("🎨", "Appearance", "Theme for the app") {
                    Segmented(listOf("Dark", "Light"), ui.themeMode.value) { act.onSetTheme(it) }
                }

                Spacer(Modifier.height(28.dp))
                Text("Ghost Browser Mobile", color = cs.onSurfaceVariant, fontSize = 11.sp, modifier = Modifier.align(Alignment.CenterHorizontally))
                Spacer(Modifier.height(20.dp))
            }
        }
    }
}

/* ── building blocks ───────────────────────────────────────────────────────────────────────── */

@Composable
private fun SectionCard(emoji: String, title: String, sub: String, content: @Composable ColumnScope.() -> Unit) {
    val cs = MaterialTheme.colorScheme
    Surface(
        color = cs.surface, contentColor = cs.onSurface, shape = RoundedCornerShape(18.dp),
        border = androidx.compose.foundation.BorderStroke(1.dp, cs.outline),
        modifier = Modifier.fillMaxWidth().padding(bottom = 14.dp),
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(emoji, fontSize = 18.sp, modifier = Modifier.padding(end = 10.dp))
                Column(Modifier.weight(1f)) {
                    Text(title, style = MaterialTheme.typography.titleMedium)
                    Text(sub, color = cs.onSurfaceVariant, fontSize = 12.sp)
                }
            }
            Spacer(Modifier.height(14.dp))
            content()
        }
    }
}

@Composable
private fun Field(label: String, value: String, onChange: (String) -> Unit, mono: Boolean = false) {
    OutlinedTextField(
        value = value, onValueChange = onChange, label = { Text(label) },
        singleLine = true, modifier = Modifier.fillMaxWidth(),
        textStyle = if (mono) LocalTextStyle.current.copy(fontFamily = FontFamily.Monospace, fontSize = 13.sp) else LocalTextStyle.current,
    )
}

@Composable
private fun PasswordField(label: String, value: String, onChange: (String) -> Unit) {
    var show by remember { mutableStateOf(false) }
    OutlinedTextField(
        value = value, onValueChange = onChange, label = { Text(label) }, singleLine = true,
        modifier = Modifier.fillMaxWidth(),
        visualTransformation = if (show) androidx.compose.ui.text.input.VisualTransformation.None else androidx.compose.ui.text.input.PasswordVisualTransformation(), keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.Password),
        trailingIcon = { TextButton(onClick = { show = !show }) { Text(if (show) "Hide" else "Show", fontSize = 11.sp) } },
        textStyle = LocalTextStyle.current.copy(fontFamily = FontFamily.Monospace, fontSize = 13.sp),
    )
}

@Composable
private fun Note(text: String) {
    Spacer(Modifier.height(10.dp))
    Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 11.sp, lineHeight = 15.sp)
}

@Composable
private fun Primary(label: String, modifier: Modifier = Modifier, onClick: () -> Unit) {
    Button(onClick = onClick, modifier = modifier, shape = RoundedCornerShape(12.dp),
        colors = ButtonDefaults.buttonColors(containerColor = GbGreen, contentColor = BrandOn)) { Text(label) }
}

@Composable
private fun Ghost(label: String, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    OutlinedButton(onClick = onClick, modifier = modifier, shape = RoundedCornerShape(12.dp),
        border = androidx.compose.foundation.BorderStroke(1.dp, cs.outline)) { Text(label, color = cs.onSurface) }
}

@Composable
private fun StatusPill(on: Boolean, text: String) {
    val cs = MaterialTheme.colorScheme
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(9.dp).clip(RoundedCornerShape(5.dp)).background(if (on) GbGreen else cs.onSurfaceVariant))
        Spacer(Modifier.width(8.dp))
        Text(text, fontSize = 12.sp, color = cs.onSurface, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun ToggleRow(title: String, sub: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    val cs = MaterialTheme.colorScheme
    Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title, fontSize = 14.sp)
            Text(sub, color = cs.onSurfaceVariant, fontSize = 11.sp)
        }
        Switch(checked = checked, onCheckedChange = onChange,
            colors = SwitchDefaults.colors(checkedTrackColor = GbGreen, checkedThumbColor = Color.White))
    }
}

@Composable
private fun FlowChips(items: List<String>, selected: String, onPick: (String) -> Unit) {
    val cs = MaterialTheme.colorScheme
    FlowRowSimple {
        items.forEach { name ->
            val on = name == selected
            Surface(
                color = if (on) GbGreenGhost else cs.surfaceVariant,
                border = androidx.compose.foundation.BorderStroke(1.dp, if (on) GbGreen else cs.outline),
                shape = RoundedCornerShape(20.dp),
                modifier = Modifier.padding(end = 8.dp, bottom = 8.dp).clickable { onPick(name) },
            ) {
                Text(name, color = if (on) GbGreen else cs.onSurface, fontSize = 13.sp,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp))
            }
        }
    }
}

/** Minimal wrap layout (avoids depending on the experimental FlowRow API). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FlowRowSimple(content: @Composable () -> Unit) {
    androidx.compose.foundation.layout.FlowRow(modifier = Modifier.fillMaxWidth()) { content() }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Dropdown(options: List<String>, selectedIndex: Int, onSelect: (Int) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    val label = options.getOrElse(selectedIndex) { options.firstOrNull() ?: "" }
    ExposedDropdownMenuBox(expanded = expanded, onExpandedChange = { expanded = it }) {
        OutlinedTextField(
            value = label, onValueChange = {}, readOnly = true,
            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = expanded) },
            modifier = Modifier.fillMaxWidth().menuAnchor(),
        )
        ExposedDropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            options.forEachIndexed { i, opt ->
                DropdownMenuItem(text = { Text(opt) }, onClick = { expanded = false; onSelect(i) })
            }
        }
    }
}

@Composable
private fun Segmented(options: List<String>, selected: Int, onSelect: (Int) -> Unit) {
    val cs = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp))
            .border(1.dp, cs.outline, RoundedCornerShape(12.dp)),
    ) {
        options.forEachIndexed { i, opt ->
            val on = i == selected
            Box(
                Modifier.weight(1f).background(if (on) GbGreen else Color.Transparent)
                    .clickable { onSelect(i) }.padding(vertical = 12.dp),
                contentAlignment = Alignment.Center,
            ) { Text(opt, color = if (on) BrandOn else cs.onSurface, fontSize = 13.sp) }
        }
    }
}

@Composable
private fun DeviceRow(d: DeviceOpt) {
    val cs = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(cs.surfaceVariant).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(d.emoji, fontSize = 16.sp, modifier = Modifier.padding(end = 10.dp))
        Column(Modifier.weight(1f)) {
            Text(d.name, fontSize = 14.sp)
            Text(d.sub, color = cs.onSurfaceVariant, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Box(Modifier.size(9.dp).clip(RoundedCornerShape(5.dp)).background(if (d.online) GbGreen else cs.onSurfaceVariant))
    }
}
