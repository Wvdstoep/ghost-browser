package engineer.myapp.gbmobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * THE TRANSLATE BAR, Chrome-like, at the foot of the page: offer, download, progress, "Translated
 * from Polish" with Show original, and a menu (always / never / never this site / languages).
 * Everything it shows is the ACTIVE tab's state, which the Activity publishes into [TranslateBarUi].
 */
class TranslateBarUi {
    /** offer | unsure | same | wifi | download | translating | translated | error; "" = no bar */
    val phase = mutableStateOf("")
    val source = mutableStateOf<String?>(null)
    val target = mutableStateOf("en")
    val site = mutableStateOf<String?>(null)
    val progress = mutableStateOf(-1)
    val message = mutableStateOf("")
    val packMb = mutableStateOf(0)
    val alwaysOn = mutableStateOf(false)
    val neverOn = mutableStateOf(false)
    val neverSiteOn = mutableStateOf(false)
    /** (code, English name, own name), sorted by English name; for the pickers. */
    val languages = mutableStateOf<List<Triple<String, String, String>>>(emptyList())

    // --- the settings card ---
    val defaultTarget = mutableStateOf<String?>(null)        // null = device language
    val deviceTarget = mutableStateOf("en")
    val always = mutableStateOf<List<String>>(emptyList())
    val never = mutableStateOf<List<String>>(emptyList())
    val neverSites = mutableStateOf<List<String>>(emptyList())
    val wifiOnly = mutableStateOf(true)
    val models = mutableStateOf<List<String>>(emptyList())
    val modelsNote = mutableStateOf("")
}

class TranslateActions(
    val onTranslate: () -> Unit = {},
    val onShowOriginal: () -> Unit = {},
    val onDismiss: () -> Unit = {},
    val onDownloadNow: () -> Unit = {},
    val onAlways: (Boolean) -> Unit = {},
    val onNever: (Boolean) -> Unit = {},
    val onNeverSite: (Boolean) -> Unit = {},
    val onPickTarget: (String) -> Unit = {},
    val onPickSource: (String) -> Unit = {},
    // settings
    val onSetDefaultTarget: (String?) -> Unit = {},
    val onRemoveAlways: (String) -> Unit = {},
    val onRemoveNever: (String) -> Unit = {},
    val onRemoveSite: (String) -> Unit = {},
    val onSetWifiOnly: (Boolean) -> Unit = {},
    val onLoadModels: () -> Unit = {},
    val onDeleteModel: (String) -> Unit = {},
)

private fun en(ui: TranslateBarUi, code: String?) = code?.let { c -> ui.languages.value.firstOrNull { it.first == c }?.second ?: c } ?: "an unknown language"
private fun own(ui: TranslateBarUi, code: String) = ui.languages.value.firstOrNull { it.first == code }?.third ?: code

@Composable
fun TranslateBar(ui: TranslateBarUi, act: TranslateActions, modifier: Modifier = Modifier) {
    val phase = ui.phase.value
    if (phase.isBlank()) return
    val cs = MaterialTheme.colorScheme
    var menu by remember { mutableStateOf(false) }
    var pick by remember { mutableStateOf("") }      // "target" | "source" | ""
    val src = ui.source.value
    val srcName = en(ui, src)
    val tgtName = own(ui, ui.target.value)
    val text = when (phase) {
        "offer" -> "This page is in $srcName. Translate to $tgtName?"
        "unsure" -> if (src != null) "This page may be in $srcName. Translate to $tgtName?" else "Couldn't tell this page's language. Choose it to translate to $tgtName."
        "same" -> "This page is already in $tgtName."
        "wifi" -> "Waiting for Wi‑Fi to download the language pack (≈${ui.packMb.value} MB)."
        "download" -> "Downloading $srcName ↔ ${en(ui, ui.target.value)} (≈${ui.packMb.value} MB, once)…"
        "translating" -> "Translating to $tgtName…" + if (ui.progress.value in 0..99) " ${ui.progress.value}%" else ""
        "translated" -> "Translated from $srcName"
        "error" -> ui.message.value.ifBlank { "Couldn't translate this page." }
        else -> ""
    }
    Surface(
        color = cs.surface, contentColor = cs.onSurface, shape = RoundedCornerShape(16.dp), tonalElevation = 3.dp, shadowElevation = 6.dp,
        border = androidx.compose.foundation.BorderStroke(1.dp, cs.outline),
        modifier = modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 8.dp),
    ) {
        Column(Modifier.padding(start = 14.dp, end = 4.dp, top = 6.dp, bottom = 6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.Translate, null, tint = Brand, modifier = Modifier.size(20.dp))
                Spacer(Modifier.width(10.dp))
                Text(text, color = cs.onSurface, fontSize = 14.sp, lineHeight = 18.sp, maxLines = 3, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                val (label, onClick) = when (phase) {
                    "offer" -> "Translate" to act.onTranslate
                    "unsure" -> if (src != null) "Translate" to act.onTranslate else "Choose" to { pick = "source" }
                    "same" -> "Translate to…" to { pick = "target" }
                    "wifi" -> "Download now" to act.onDownloadNow
                    "translated" -> "Show original" to act.onShowOriginal
                    "error" -> "Retry" to act.onTranslate
                    else -> "" to {}
                }
                if (label.isNotBlank()) TextButton(onClick = onClick, contentPadding = PaddingValues(horizontal = 10.dp)) {
                    Text(label, color = Brand, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                }
                Box {
                    IconButton(onClick = { menu = true }, modifier = Modifier.size(40.dp)) { Icon(Icons.Default.MoreVert, "Translate options", tint = cs.onSurfaceVariant) }
                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                        if (src != null) {
                            CheckItem("Always translate $srcName", ui.alwaysOn.value) { menu = false; act.onAlways(!ui.alwaysOn.value) }
                            CheckItem("Never translate $srcName", ui.neverOn.value) { menu = false; act.onNever(!ui.neverOn.value) }
                        }
                        ui.site.value?.let { site -> CheckItem("Never translate $site", ui.neverSiteOn.value) { menu = false; act.onNeverSite(!ui.neverSiteOn.value) } }
                        HorizontalDivider(color = cs.outline)
                        DropdownMenuItem(text = { Text("Translate to… ($tgtName)") }, onClick = { menu = false; pick = "target" })
                        DropdownMenuItem(text = { Text("Page language… ($srcName)") }, onClick = { menu = false; pick = "source" })
                    }
                }
                IconButton(onClick = act.onDismiss, modifier = Modifier.size(40.dp)) { Icon(Icons.Default.Close, "Close translate bar", tint = cs.onSurfaceVariant) }
            }
            if (phase == "download" || phase == "translating") {
                Spacer(Modifier.height(4.dp))
                if (phase == "translating" && ui.progress.value in 0..100)
                    LinearProgressIndicator(progress = { ui.progress.value / 100f }, color = Brand, trackColor = cs.surfaceVariant, modifier = Modifier.fillMaxWidth().padding(end = 10.dp, bottom = 4.dp))
                else LinearProgressIndicator(color = Brand, trackColor = cs.surfaceVariant, modifier = Modifier.fillMaxWidth().padding(end = 10.dp, bottom = 4.dp))
            }
        }
    }
    if (pick.isNotBlank()) LanguagePicker(
        title = if (pick == "target") "Translate to" else "Page language",
        ui = ui, selected = if (pick == "target") ui.target.value else src,
        onPick = { c -> val p = pick; pick = ""; if (p == "target") act.onPickTarget(c) else act.onPickSource(c) },
        onClose = { pick = "" },
    )
}

@Composable
private fun CheckItem(label: String, on: Boolean, onClick: () -> Unit) {
    DropdownMenuItem(text = { Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis) }, onClick = onClick,
        trailingIcon = { if (on) Icon(Icons.Default.Check, null, tint = Brand) })
}

/** A language list: English name, and the language in its own words. */
@Composable
fun LanguagePicker(title: String, ui: TranslateBarUi, selected: String?, onPick: (String) -> Unit, onClose: () -> Unit, extraTop: (@Composable () -> Unit)? = null) {
    val cs = MaterialTheme.colorScheme
    // Opens at the current choice, a little above it, instead of at Afrikaans.
    val at = ui.languages.value.indexOfFirst { it.first == selected }
    val list = androidx.compose.foundation.lazy.rememberLazyListState(initialFirstVisibleItemIndex = (at + (if (extraTop != null) 1 else 0) - 2).coerceAtLeast(0))
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title) },
        text = {
            LazyColumn(Modifier.heightIn(max = 420.dp), state = list) {
                if (extraTop != null) item { extraTop() }
                items(ui.languages.value, key = { it.first }) { (code, english, native) ->
                    Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).clickable { onPick(code) }.padding(horizontal = 8.dp, vertical = 11.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(english, color = cs.onSurface, fontSize = 15.sp)
                            if (native != english) Text(native, color = cs.onSurfaceVariant, fontSize = 12.sp)
                        }
                        if (code == selected) Icon(Icons.Default.Check, null, tint = Brand)
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onClose) { Text("Cancel", color = Brand) } },
    )
}

/** Settings → Browser → Translate pages. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TranslateSettingsCard(ui: TranslateBarUi, act: TranslateActions) {
    val cs = MaterialTheme.colorScheme
    var pick by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { act.onLoadModels() }
    Surface(color = cs.surface, shape = RoundedCornerShape(15.dp), border = androidx.compose.foundation.BorderStroke(1.dp, cs.outline), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(17.dp)) {
            Text("Translate pages", style = MaterialTheme.typography.titleMedium, color = cs.onSurface, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(3.dp))
            Text("Whole-page translation on this phone, like Chrome. Also in the menu: Translate page.", color = cs.onSurfaceVariant, fontSize = 12.sp, lineHeight = 16.sp)
            Spacer(Modifier.height(14.dp))

            Text("Translate into", color = cs.onSurfaceVariant, fontSize = 12.sp)
            Spacer(Modifier.height(6.dp))
            val cur = ui.defaultTarget.value
            Surface(color = cs.surfaceVariant, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).clickable { pick = true }) {
                Row(Modifier.padding(horizontal = 14.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(if (cur == null) "Device language (${own(ui, ui.deviceTarget.value)})" else "${en(ui, cur)} (${own(ui, cur)})",
                        color = cs.onSurface, fontSize = 14.sp, modifier = Modifier.weight(1f))
                    Icon(Icons.Default.ArrowDropDown, null, tint = cs.onSurfaceVariant)
                }
            }

            ListBlock("Always translate", ui.always.value.map { it to en(ui, it) }, "None yet: choose \"Always translate\" in the translate bar's menu.") { act.onRemoveAlways(it) }
            ListBlock("Never translate", ui.never.value.map { it to en(ui, it) }, "None.") { act.onRemoveNever(it) }
            ListBlock("Never translate these sites", ui.neverSites.value.map { it to it }, "None.") { act.onRemoveSite(it) }

            Spacer(Modifier.height(14.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Download language packs on Wi‑Fi only", fontSize = 14.sp, color = cs.onSurface)
                    Text("Each language is about 30 MB, downloaded once.", color = cs.onSurfaceVariant, fontSize = 11.sp)
                }
                Switch(checked = ui.wifiOnly.value, onCheckedChange = act.onSetWifiOnly,
                    colors = SwitchDefaults.colors(checkedTrackColor = Brand, checkedThumbColor = Color.White))
            }

            Spacer(Modifier.height(14.dp))
            Text("Language packs on this phone", color = cs.onSurfaceVariant, fontSize = 12.sp)
            Spacer(Modifier.height(6.dp))
            if (ui.models.value.isEmpty()) Text(ui.modelsNote.value.ifBlank { "None yet. A pack downloads the first time you translate from or into a language." }, color = cs.onSurfaceVariant, fontSize = 12.sp)
            ui.models.value.forEach { code ->
                Row(Modifier.fillMaxWidth().padding(vertical = 2.dp).clip(RoundedCornerShape(10.dp)).background(cs.surfaceVariant).padding(start = 12.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
                        Text(if (en(ui, code) == own(ui, code)) en(ui, code) else "${en(ui, code)} (${own(ui, code)})", fontSize = 14.sp, color = cs.onSurface)
                        Text(if (code == "en") "≈30 MB · built in: every translation goes through English" else "≈30 MB", color = cs.onSurfaceVariant, fontSize = 11.sp)
                    }
                    // English is ML Kit's pivot language, kept by ML Kit itself.
                    if (code != "en") TextButton(onClick = { act.onDeleteModel(code) }) { Text("Delete", color = cs.error) }
                    else Spacer(Modifier.height(48.dp))
                }
            }
            if (ui.models.value.isNotEmpty() && ui.modelsNote.value.isNotBlank()) Text(ui.modelsNote.value, color = cs.onSurfaceVariant, fontSize = 11.sp)

            Spacer(Modifier.height(12.dp))
            Text("Private: pages are translated on this phone by Google ML Kit. No page text is sent anywhere, so it works on signed-in pages and offline. The only download is each language pack, once, from Google's ML Kit servers.",
                color = cs.onSurfaceVariant, fontSize = 11.sp, lineHeight = 15.sp)
        }
    }
    if (pick) LanguagePicker("Translate into", ui, ui.defaultTarget.value, onPick = { pick = false; act.onSetDefaultTarget(it) }, onClose = { pick = false },
        extraTop = {
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).clickable { pick = false; act.onSetDefaultTarget(null) }.padding(horizontal = 8.dp, vertical = 11.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text("Device language (${own(ui, ui.deviceTarget.value)})", color = cs.onSurface, fontSize = 15.sp, modifier = Modifier.weight(1f))
                if (ui.defaultTarget.value == null) Icon(Icons.Default.Check, null, tint = Brand)
            }
        })
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ListBlock(title: String, items: List<Pair<String, String>>, empty: String, onRemove: (String) -> Unit) {
    val cs = MaterialTheme.colorScheme
    Spacer(Modifier.height(14.dp))
    Text(title, color = cs.onSurfaceVariant, fontSize = 12.sp)
    Spacer(Modifier.height(6.dp))
    if (items.isEmpty()) { Text(empty, color = cs.onSurfaceVariant, fontSize = 12.sp); return }
    FlowRow(Modifier.fillMaxWidth()) {
        items.forEach { (key, label) ->
            Surface(color = BrandSoft, shape = RoundedCornerShape(20.dp), modifier = Modifier.padding(end = 8.dp, bottom = 8.dp).border(1.dp, Brand, RoundedCornerShape(20.dp))) {
                Row(Modifier.padding(start = 12.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(label, color = cs.onSurface, fontSize = 13.sp)
                    IconButton(onClick = { onRemove(key) }, modifier = Modifier.size(30.dp)) { Icon(Icons.Default.Close, "Remove $label", tint = cs.onSurfaceVariant, modifier = Modifier.size(16.dp)) }
                }
            }
        }
    }
}
