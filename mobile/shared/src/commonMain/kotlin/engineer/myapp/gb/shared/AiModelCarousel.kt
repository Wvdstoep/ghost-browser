package engineer.myapp.gb.shared

import androidx.compose.foundation.BorderStroke
import androidx.compose.animation.core.animate
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.FlingBehavior
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.gestures.ScrollScope
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ChevronLeft
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

/** What the phone's own card can do; null on a device without an on-device model. */
class LocalModelActions(
    val onUse: (Boolean) -> Unit,
    val onSelect: (Int) -> Unit = {},
    val onDownload: () -> Unit = {},
    val onCustomUrl: (String) -> Unit = {},
)

/**
 * THE AI MODEL AS CARDS (owner 2026-12-31: "a carousel that i can swipe left and right with the choices i have on the platform").
 * One card per choice: the phone's own model first, then every provider of the platform's settings page, each with its key, its
 * model list and its own save. Saving proves the model answers first; a key stays with the provider it belongs to.
 */
@Composable
fun AiModelCarousel(ui: AiModelUi, act: AiModelActions, connected: Boolean, local: LocalModelUi? = null, phone: LocalModelActions? = null) {
    val cs = MaterialTheme.colorScheme
    val info = ui.info.value
    val hasPhone = local != null && phone != null
    val ids = remember(hasPhone) { (if (hasPhone) listOf(AiProviders.PHONE) else emptyList()) + AiProviders.ALL.map { it.id } }
    val active = AiProviders.active(info, hasPhone && local!!.useLocal.value)
    val row = rememberLazyListState()
    val current by remember(ids) { derivedStateOf { row.nearest() } }
    val snap = remember(row) { SnapToCard(row) }
    LaunchedEffect(row) { row.interactionSource.interactions.collect { if (it is DragInteraction.Start) snap.from = row.nearest() } }
    val scope = rememberCoroutineScope()
    // What is typed on a card stays there while other cards are looked at; it is never written to disk here.
    val keys = remember { mutableStateMapOf<String, String>() }
    val models = remember { mutableStateMapOf<String, String>() }
    val hosts = remember { mutableStateMapOf<String, String>() }
    // Open on the card in use, once: the settings arrive after the first frame.
    var placed by remember { mutableStateOf(false) }
    LaunchedEffect(active) { if (!placed && active.isNotBlank()) { placed = true; row.scrollToItem(ids.indexOf(active).coerceAtLeast(0)) } }

    Column(Modifier.fillMaxWidth()) {
        val now = when (active) {
            "" -> if (info == null && ui.note.value == AiModelUi.UNREAD) "Could not reach your Ghost Browser. Close and open this again." else if (info == null && connected) "Loading…" else "No model is on. Swipe to a card and save it."
            AiProviders.PHONE -> "Now: on this phone · ${local!!.labels.value.getOrElse(local.index.value) { "" }.substringBefore(" —")}"
            else -> "Now: ${AiProviders.forHost(info!!.host).name} · ${info.model}"
        }
        Text(now, color = if (active.isBlank()) cs.onSurfaceVariant else cs.secondary, fontSize = 13.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
            IconButton(onClick = { scope.launch { row.animateScrollToItem((current - 1).coerceAtLeast(0)) } }, enabled = current > 0) { Icon(Icons.Default.ChevronLeft, "Previous choice") }
            ids.forEachIndexed { i, id ->
                val here = i == current
                Box(Modifier.padding(horizontal = 3.dp).height(7.dp).width(if (here) 18.dp else 7.dp).clip(CircleShape)
                    .background(if (here) Brand else if (id == active) Brand.copy(alpha = 0.45f) else cs.outline).clickable { scope.launch { row.animateScrollToItem(i) } })
            }
            IconButton(onClick = { scope.launch { row.animateScrollToItem((current + 1).coerceAtMost(ids.size - 1)) } }, enabled = current < ids.size - 1) { Icon(Icons.Default.ChevronRight, "Next choice") }
        }
        Spacer(Modifier.height(4.dp))
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val card = maxWidth - 28.dp   // the next card peeks in from the right
            LazyRow(state = row, flingBehavior = snap, contentPadding = PaddingValues(end = 28.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.Top, modifier = Modifier.fillMaxWidth()) {
                items(ids, key = { it }) { id ->
                    val on = id == active
                    Surface(color = if (on) Brand.copy(alpha = 0.08f) else cs.surfaceVariant.copy(alpha = 0.45f), shape = RoundedCornerShape(18.dp),
                        border = BorderStroke(if (on) 1.5.dp else 1.dp, if (on) Brand else cs.outline.copy(alpha = 0.6f)), modifier = Modifier.width(card)) {
                        Column(Modifier.padding(16.dp)) {
                            if (id == AiProviders.PHONE) PhoneCard(on, local!!, phone!!)
                            else ProviderCard(AiProviders.ALL.first { it.id == id }, on, connected, ui, act, keys, models, hosts)
                        }
                    }
                }
            }
        }
    }
}

/** The card nearest to the left edge. */
private fun LazyListState.nearest(): Int {
    val first = layoutInfo.visibleItemsInfo.firstOrNull { it.index == firstVisibleItemIndex } ?: return firstVisibleItemIndex
    return if (firstVisibleItemScrollOffset > first.size / 2) firstVisibleItemIndex + 1 else firstVisibleItemIndex
}

/**
 * A swipe always ends on a card: a flick, or a drag over a fifth of a card, goes one further; less returns to the card it began
 * on. Not foundation's HorizontalPager: this module is
 * compiled against Compose 1.6 and the phone runs 1.7, where that call no longer exists; app 1.45 and 1.46 crashed on opening
 * this section (2026-12-31). SharedLinksTest checks every such call now.
 */
private class SnapToCard(private val state: LazyListState) : FlingBehavior {
    /** The card the finger went down on. */
    var from = 0

    override suspend fun ScrollScope.performFling(initialVelocity: Float): Float {
        val first = state.layoutInfo.visibleItemsInfo.firstOrNull { it.index == state.firstVisibleItemIndex } ?: return 0f
        val off = state.firstVisibleItemScrollOffset; val step = first.size + state.layoutInfo.mainAxisItemSpacing
        val moved = (state.firstVisibleItemIndex - from) * step + off
        val forward = snapsForward(initialVelocity, moved, step)
        var done = 0f
        animate(0f, if (forward) (step - off).toFloat() else -off.toFloat()) { v, _ -> scrollBy(v - done); done = v }
        return 0f
    }
}

/** Whether the row goes on to the card right of its left edge ([moved]: how far it was dragged from the card it began on). */
internal fun snapsForward(velocity: Float, moved: Int, step: Int): Boolean = when {
    velocity > 400f -> true
    velocity < -400f -> false
    moved > step / 5 -> true
    else -> moved < 0 && moved > -step / 5
}

@Composable
private fun CardHead(title: String, blurb: String, mark: @Composable () -> Unit, state: String) {
    val cs = MaterialTheme.colorScheme
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(42.dp).clip(RoundedCornerShape(12.dp)).background(Brand.copy(alpha = 0.16f)), contentAlignment = Alignment.Center) { mark() }
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(title, color = cs.onSurface, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (state.isNotBlank()) Text("● $state", color = if (state == "Key saved") cs.onSurfaceVariant else cs.secondary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
        }
    }
    Spacer(Modifier.height(8.dp))
    Text(blurb, color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp)
    Spacer(Modifier.height(14.dp))
}

@Composable
private fun MainButton(label: String, enabled: Boolean = true, onClick: () -> Unit) {
    Button(onClick, enabled = enabled, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp), shape = RoundedCornerShape(12.dp),
        colors = ButtonDefaults.buttonColors(containerColor = Brand, contentColor = BrandOn)) { Text(label) }
}

@Composable
private fun ProviderCard(p: AiProvider, on: Boolean, connected: Boolean, ui: AiModelUi, act: AiModelActions,
    keys: MutableMap<String, String>, models: MutableMap<String, String>, hosts: MutableMap<String, String>) {
    val cs = MaterialTheme.colorScheme
    val info = ui.info.value
    val saved = AiProviders.saved(info, p.id)
    val uri = LocalUriHandler.current
    CardHead(p.name, p.blurb, { Text(p.name.take(1), color = cs.secondary, fontSize = 19.sp, fontWeight = FontWeight.Bold) }, if (on) "In use" else if (saved?.keySet == true) "Key saved" else "")
    if (!connected) { Text("Sign in under Account first. Your key is kept in your own Ghost Browser, for all your devices.", color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp); return }

    val key = keys[p.id].orEmpty(); val host = hosts[p.id] ?: saved?.host?.ifBlank { null } ?: p.host
    val model = models[p.id] ?: saved?.model.orEmpty()
    val mine = ui.asked.value == p.id
    val round = RoundedCornerShape(12.dp)
    if (p.id == "ollama") {
        OutlinedTextField(host, { hosts[p.id] = it.trim() }, label = { Text("Address") }, singleLine = true, modifier = Modifier.fillMaxWidth(), shape = round)
        Spacer(Modifier.height(8.dp))
    }
    OutlinedTextField(key, { keys[p.id] = it.trim() }, singleLine = true, modifier = Modifier.fillMaxWidth(), shape = round,
        label = { Text(if (saved?.keySet == true) "API key, saved ${saved.keyHint}" else "API key") },
        placeholder = { if (p.keyHint.isNotBlank()) Text(p.keyHint) },
        visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
    TextButton(onClick = { runCatching { uri.openUri(p.keysUrl) } }, contentPadding = PaddingValues(horizontal = 4.dp)) { Text("Create a key at ${p.name}", color = cs.secondary, fontSize = 12.sp) }

    val canAsk = key.isNotBlank() || saved?.keySet == true || AiProviders.ownAddress(host) || p.id == "openrouter"
    val list = if (mine) ui.models.value else emptyList()
    // The field is the search and the choice in one: a name that is not in the list can be typed too.
    var typed by remember(model) { mutableStateOf(model) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        OutlinedTextField(typed, { typed = it; models[p.id] = it.trim() }, label = { Text(if (list.isEmpty()) "Model" else "Model, type to search") }, singleLine = true, modifier = Modifier.weight(1f), shape = round)
        Spacer(Modifier.width(8.dp))
        OutlinedButton(onClick = { ui.asked.value = p.id; ui.models.value = emptyList(); ui.note.value = ""; ui.busy.value = true; act.onList(host, key) },
            enabled = canAsk && !ui.busy.value, shape = round, contentPadding = PaddingValues(horizontal = 14.dp), modifier = Modifier.padding(top = 6.dp).height(52.dp)) { Text(if (list.isEmpty()) "Load" else "Reload", color = if (canAsk && !ui.busy.value) cs.secondary else cs.onSurfaceVariant) }
    }
    if (list.isNotEmpty()) {
        // An exact name shows the whole list again, so another one can be picked without clearing the field.
        val hits = AiProviders.search(list, if (typed in list) "" else typed)
        Spacer(Modifier.height(6.dp))
        LazyColumn(Modifier.fillMaxWidth().heightIn(max = 210.dp).clip(round).background(cs.surface)) {
            items(hits) { m ->
                val picked = m == model
                Row(Modifier.fillMaxWidth().clickable { models[p.id] = m }.background(if (picked) Brand.copy(alpha = 0.14f) else Color.Transparent).padding(horizontal = 12.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(m, Modifier.weight(1f), color = cs.onSurface, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (picked) Icon(Icons.Default.Check, "Chosen", tint = cs.secondary, modifier = Modifier.size(16.dp))
                }
            }
        }
    }
    if (mine && ui.note.value.isNotBlank()) {
        Spacer(Modifier.height(8.dp))
        Text(ui.note.value, color = if (ui.note.value.startsWith("✓")) cs.secondary else if (ui.note.value.startsWith("✗") || ui.note.value.startsWith("no models")) cs.error else cs.onSurfaceVariant, fontSize = 12.sp, lineHeight = 16.sp)
    }
    Spacer(Modifier.height(12.dp))
    val changed = key.isNotBlank() || model != saved?.model.orEmpty() || host != (saved?.host?.ifBlank { null } ?: p.host)
    if (mine && ui.busy.value) LinearProgressIndicator(Modifier.fillMaxWidth().padding(bottom = 10.dp), color = cs.secondary)
    MainButton(if (on) "Save" else if (changed) "Save and use" else "Use this", enabled = canAsk && model.isNotBlank() && !ui.busy.value && (changed || !on)) {
        ui.asked.value = p.id; ui.busy.value = true; act.onSave(host, key, model); keys.remove(p.id)
    }
    if (on) {
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("Also for automations", color = cs.onSurface, fontSize = 13.sp)
                Text("Off: only what you ask yourself uses this key", color = cs.onSurfaceVariant, fontSize = 11.sp)
            }
            Switch(info?.background == true, { act.onSet(mapOf("llmBackground" to it)) })
        }
    }
    if (on || saved?.keySet == true) Row {
        if (on) TextButton(onClick = { act.onSet(mapOf("llmOff" to true)) }, contentPadding = PaddingValues(horizontal = 4.dp)) { Text("Switch off", color = cs.onSurfaceVariant, fontSize = 12.sp) }
        Spacer(Modifier.weight(1f))
        if (saved?.keySet == true) {
            var sure by remember { mutableStateOf(false) }
            TextButton(onClick = { if (sure) { act.onSet(mapOf("llmForget" to if (AiProviders.ownAddress(saved.host)) saved.host.trimEnd('/') else p.id)); sure = false } else sure = true }, contentPadding = PaddingValues(horizontal = 4.dp)) {
                Text(if (sure) "Tap again to remove" else "Remove key", color = if (sure) cs.error else cs.onSurfaceVariant, fontSize = 12.sp)
            }
        }
    }
}

@Composable
private fun PhoneCard(on: Boolean, local: LocalModelUi, act: LocalModelActions) {
    val cs = MaterialTheme.colorScheme
    val ready = local.status.value.contains("✓"); val busy = local.progress.value in 0..100
    CardHead("On this phone", "Free and private: the model runs on the phone itself, no key needed", { Icon(Icons.Default.PhoneAndroid, null, tint = cs.secondary) }, if (on) "In use" else "")
    if (local.labels.value.isNotEmpty()) {
        var open by remember { mutableStateOf(false) }
        Box {
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(cs.surface).clickable { open = true }.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(local.labels.value.getOrElse(local.index.value) { "Choose a model" }, color = cs.onSurface, fontSize = 13.sp, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text("▾", color = cs.onSurfaceVariant)
            }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                local.labels.value.forEachIndexed { i, l -> DropdownMenuItem(text = { Text(l, fontSize = 13.sp) }, onClick = { open = false; act.onSelect(i) }) }
            }
        }
    }
    if (local.isCustom.value) {
        Spacer(Modifier.height(8.dp))
        OutlinedTextField(local.customUrl.value, { local.customUrl.value = it; act.onCustomUrl(it.trim()) }, label = { Text("Model .task URL (https://...)") }, singleLine = true, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp))
    }
    Spacer(Modifier.height(10.dp))
    Text(local.status.value + (if (local.freeMemMb.value >= 0) " · ${local.freeMemMb.value} MB memory free" + (if (local.totalMemMb.value > 0) " of ${local.totalMemMb.value}" else "") else ""), color = if (ready) cs.secondary else cs.onSurfaceVariant, fontSize = 12.sp)
    if (busy) { Spacer(Modifier.height(8.dp)); LinearProgressIndicator(progress = { local.progress.value / 100f }, modifier = Modifier.fillMaxWidth(), color = cs.secondary) }
    Spacer(Modifier.height(12.dp))
    if (!ready) MainButton(if (busy) "Downloading…" else "Download", enabled = !busy) { act.onDownload() }
    else if (!on) MainButton("Use this") { act.onUse(true) }
    Row {
        if (on) TextButton(onClick = { act.onUse(false) }, contentPadding = PaddingValues(horizontal = 4.dp)) { Text("Switch off", color = cs.onSurfaceVariant, fontSize = 12.sp) }
        Spacer(Modifier.weight(1f))
        if (ready && !busy) TextButton(onClick = act.onDownload, contentPadding = PaddingValues(horizontal = 4.dp)) { Text("Download again", color = cs.onSurfaceVariant, fontSize = 12.sp) }
    }
    Text("Gemma 4 needs about 2.5 GB of space and up to a minute per job. The small models are quicker, but often loop on jobs with several steps. A security scan needs no model.", color = cs.onSurfaceVariant, fontSize = 11.sp, lineHeight = 15.sp)
}
