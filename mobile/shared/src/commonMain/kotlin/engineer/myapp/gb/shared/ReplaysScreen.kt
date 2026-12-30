package engineer.myapp.gb.shared

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*

/** A saved job, as GET /v1/replays gives it. */
data class ReplayInput(val name: String, val example: String, val description: String, val optional: Boolean)
data class ReplayInfo(
    val id: String, val name: String, val description: String, val where: String, val inputs: List<ReplayInput>,
    val sends: Boolean, val columns: List<String>, val health: String, val schedule: String,
)

/** What a run answered: its state in the owner's words, the table, and what there is to do. */
data class ReplayRun(
    val runId: String, val state: String, val progress: String, val message: String,
    val columns: List<String>, val rows: List<Map<String, String>>, val text: String,
)

/** The hub's answers, read without a compiler plugin (the shared module has none). Bad JSON is an error text, never a crash. */
object ReplayJson {
    private fun obj(raw: String): JsonObject? = try { Json.parseToJsonElement(raw) as? JsonObject } catch (e: Throwable) { null }
    private fun JsonObject.s(k: String): String = (this[k] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content ?: ""
    private fun JsonObject.list(k: String): List<JsonObject> = (this[k] as? JsonArray)?.mapNotNull { it as? JsonObject } ?: emptyList()
    private fun JsonObject.words(k: String): List<String> = (this[k] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content } ?: emptyList()

    fun error(raw: String): String = obj(raw)?.s("error") ?: "The hub gave no answer. Check the connection."

    fun replays(raw: String): List<ReplayInfo>? = obj(raw)?.takeIf { it["replays"] is JsonArray }?.list("replays")?.map { r ->
        ReplayInfo(r.s("replayId"), r.s("name"), r.s("description"), r.s("app").ifBlank { r.s("site") },
            r.list("inputs").map { ReplayInput(it.s("name"), it.s("example"), it.s("description"), it.s("optional") == "true") },
            r.s("sends") == "true", r.words("returnsRows"), r.s("health"), r.s("schedule"))
    }

    fun run(raw: String): ReplayRun? {
        val o = obj(raw) ?: return null
        val id = o.s("runId"); if (id.isBlank()) return null
        val rows = o.list("rows").map { r -> r.entries.associate { (k, v) -> k to ((v as? JsonPrimitive)?.content ?: "") } }
        val pages = o.list("result").map { it.s("text") }.filter { it.isNotBlank() }
        val state = o.s("state")
        val lines = listOf(o.s("error"), o.s("stopped")) + o.words("doubts") + (if (state == "waiting_to_send") listOf("Everything is filled in. Nothing was sent yet.") else emptyList()) +
            o.list("runs").filter { it.s("error").isNotBlank() }.map { it.s("error") } + o.words("notes") + o.words("skipped").map { "Skipped: $it" }
        return ReplayRun(id, state, o.s("steps").ifBlank { o.s("finished") }, lines.filter { it.isNotBlank() }.distinct().joinToString("\n"),
            rows.flatMap { it.keys }.distinct(), rows, pages.joinToString("\n\n").take(6000))
    }

    /** The runs to do: one, or one for every line of the input that was marked "many". */
    fun sets(inputs: List<ReplayInput>, values: Map<String, String>, many: String): List<Map<String, String>> {
        val on = inputs.firstOrNull { it.name == many } ?: return listOf(values.filterValues { it.isNotBlank() })
        val list = values[on.name].orEmpty().lines().map { it.trim() }.filter { it.isNotBlank() }.distinct()
        return (if (list.isEmpty()) listOf("") else list).map { v -> (values + (on.name to v)).filterValues { it.isNotBlank() } }
    }

    fun body(replayId: String, sets: List<Map<String, String>>): String = buildJsonObject {
        put("replayId", replayId)
        fun inputs(m: Map<String, String>) = buildJsonObject { m.forEach { (k, v) -> put(k, v) } }
        if (sets.size == 1) put("inputs", inputs(sets[0])) else put("runs", buildJsonArray { sets.forEach { add(inputs(it)) } })
    }.toString()

    fun csv(columns: List<String>, rows: List<Map<String, String>>): String {
        // a value that starts with = + - @ is a formula to a spreadsheet; a phone number keeps its plus behind a quote mark
        fun cell(v: String) = "\"" + (if (v.isNotEmpty() && v[0] in "=+-@") "'" else "") + v.replace("\"", "\"\"") + "\""
        return (listOf(columns) + rows.map { r -> columns.map { r[it].orEmpty() } }).joinToString("\r\n") { l -> l.joinToString(",") { cell(it) } }
    }
}

/**
 * Replays: jobs Claude did once, run again from here with other inputs and without any AI. Phone, desktop and web
 * share this screen; each gives only `call` (method, path, body → the answer's text).
 */
@Composable
fun ReplaysScreen(call: suspend (method: String, path: String, body: String?) -> String, onEvidence: () -> Unit, modifier: Modifier = Modifier) {
    val clipboard = LocalClipboardManager.current
    val copy: (String) -> Unit = { clipboard.setText(AnnotatedString(it)) }
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var replays by remember { mutableStateOf<List<ReplayInfo>?>(null) }
    var error by remember { mutableStateOf("") }
    var open by remember { mutableStateOf("") }
    fun load() { scope.launch { val raw = call("GET", "/v1/replays", null); val got = ReplayJson.replays(raw); if (got != null) { replays = got; error = "" } else error = ReplayJson.error(raw) } }
    LaunchedEffect(Unit) { load() }

    Column(modifier.background(cs.background).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.fillMaxWidth()) {
            Column(Modifier.weight(1f)) {
                Text("Replays", style = MaterialTheme.typography.headlineSmall, color = cs.onSurface)
                Text("Jobs done once, repeated with other inputs. No AI needed.", style = MaterialTheme.typography.bodyMedium, color = cs.onSurfaceVariant)
            }
            TextButton(onClick = { load() }) { Text("Refresh", color = Brand) }
        }
        if (error.isNotBlank()) Text(error, color = cs.error, style = MaterialTheme.typography.bodyMedium)
        val list = replays
        if (list == null && error.isBlank()) Text("Loading…", color = cs.onSurfaceVariant)
        if (list != null && list.isEmpty()) Text("No replays yet. Let Claude do a job in the browser once and ask it to save the job as a replay. It then shows here.", color = cs.onSurfaceVariant)
        list?.forEach { r ->
            key(r.id) { ReplayCard(r, open == r.id, { open = if (open == r.id) "" else r.id }, call, copy, onChanged = { load() }) }
        }
        TextButton(onClick = onEvidence, contentPadding = PaddingValues(0.dp)) { Text("Action recordings and run evidence", fontSize = 12.sp) }
    }
}

@Composable
private fun ReplayCard(r: ReplayInfo, open: Boolean, toggle: () -> Unit, call: suspend (String, String, String?) -> String, copy: (String) -> Unit, onChanged: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    val values = remember(r.id) { mutableStateMapOf<String, String>() }
    var run by remember(r.id) { mutableStateOf<ReplayRun?>(null) }
    var busy by remember(r.id) { mutableStateOf(false) }
    var problem by remember(r.id) { mutableStateOf("") }
    var many by remember(r.id) { mutableStateOf("") }

    /* The hub answers after 40 seconds at the latest; a long run is asked for again until it stops. */
    fun go(body: String) {
        busy = true; problem = ""
        scope.launch {
            var raw = call("POST", "/v1/replays/run", body); var got = ReplayJson.run(raw)
            while (got != null && got.state == "running") { run = got; raw = call("GET", "/v1/replays/runs/${got.runId}", null); got = ReplayJson.run(raw) }
            if (got != null) run = got else problem = ReplayJson.error(raw)
            busy = false; onChanged()
        }
    }

    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(cs.surface).border(1.dp, cs.outline, RoundedCornerShape(12.dp)).padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(r.name, style = MaterialTheme.typography.titleMedium, color = cs.onSurface)
        Text(listOf(r.where, r.health).filter { it.isNotBlank() }.joinToString(" · "), fontSize = 12.sp, color = cs.onSurfaceVariant)
        if (r.schedule.isNotBlank()) Text("Runs by itself: ${r.schedule}", fontSize = 12.sp, color = cs.onSurfaceVariant)
        if (r.description.isNotBlank()) Text(r.description, style = MaterialTheme.typography.bodyMedium, color = cs.onSurface, maxLines = if (open) 20 else 2, overflow = TextOverflow.Ellipsis)
        if (!open) { TextButton(onClick = toggle, contentPadding = PaddingValues(0.dp)) { Text("Open", color = Brand) }; return@Column }

        r.inputs.forEach { i ->
            val list = many == i.name
            OutlinedTextField(values[i.name].orEmpty(), { values[i.name] = it }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = !list && i.example.length < 60, minLines = if (list) 4 else 1,
                label = { Text(i.name.replace('_', ' ') + if (list) " (one per line)" else "") }, placeholder = { Text(i.example.take(60)) },
                supportingText = if (i.description.isBlank()) null else ({ Text(i.description) }))
        }
        // more than one value at once, for jobs that send nothing
        if (!r.sends && r.inputs.isNotEmpty()) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            r.inputs.filter { it.example.length < 60 }.take(3).forEach { i ->
                FilterChip(selected = many == i.name, enabled = !busy, onClick = { many = if (many == i.name) "" else i.name }, label = { Text("Many: ${i.name.replace('_', ' ')}") })
            }
        }
        val sets = ReplayJson.sets(r.inputs, values, many)
        val ready = r.inputs.all { i -> i.optional || sets.all { !it[i.name].isNullOrBlank() } } && sets.size <= 25
        if (sets.size > 25) Text("At most 25 at once.", color = cs.error, fontSize = 12.sp)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = { run = null; go(ReplayJson.body(r.id, sets)) }, enabled = !busy && ready, colors = ButtonDefaults.buttonColors(containerColor = Brand, contentColor = BrandOn)) {
                Text(if (busy) "Working…" else if (r.sends) "Prepare" else if (sets.size > 1) "Run ${sets.size} times" else "Run")
            }
            TextButton(onClick = toggle) { Text("Close") }
        }
        if (problem.isNotBlank()) Text(problem, color = cs.error, style = MaterialTheme.typography.bodyMedium)

        run?.let { x ->
            HorizontalDivider(color = cs.outline)
            Text(when (x.state) {
                "running" -> "Working: ${x.progress}"; "done" -> "Done"; "done_with_doubts" -> "Done, but check the result"
                "waiting_to_send" -> "Ready to send"; else -> "Stopped: ${x.progress}"
            }, style = MaterialTheme.typography.titleMedium, color = if (x.state == "failed" || x.state == "stopped") cs.error else cs.onSurface)
            if (x.message.isNotBlank()) Text(x.message, style = MaterialTheme.typography.bodyMedium, color = cs.onSurfaceVariant)
            if (x.state == "waiting_to_send" && !busy) Button(onClick = { go("{\"runId\":\"${x.runId}\",\"send\":true}") }) { Text("Send it") }
            if (x.state == "failed" && !busy) TextButton(onClick = { go("{\"runId\":\"${x.runId}\"}") }) { Text("Go on from here", color = Brand) }
            if (x.rows.isNotEmpty()) {
                Row { Text("${x.rows.size} rows", Modifier.weight(1f).padding(top = 12.dp), color = cs.onSurface); TextButton(onClick = { copy(ReplayJson.csv(x.columns, x.rows)) }) { Text("Copy as table (CSV)", color = Brand) } }
                SelectionContainer {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        x.rows.take(100).forEach { row ->
                            Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(cs.surfaceVariant).padding(10.dp)) {
                                x.columns.filter { !row[it].isNullOrBlank() }.forEachIndexed { n, c -> Text(if (n == 0) row[c]!! else "$c: ${row[c]}", fontSize = if (n == 0) 14.sp else 12.sp, color = cs.onSurface) }
                            }
                        }
                        if (x.rows.size > 100) Text("…and ${x.rows.size - 100} more in the copied table", fontSize = 12.sp, color = cs.onSurfaceVariant)
                    }
                }
            } else if (x.text.isNotBlank()) SelectionContainer { Text(x.text, fontSize = 12.sp, color = cs.onSurface) }
        }
    }
}
