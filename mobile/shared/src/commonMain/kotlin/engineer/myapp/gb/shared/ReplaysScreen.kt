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
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*

/** A saved job, as GET /v1/replays gives it. */
data class ReplayInput(val name: String, val example: String, val description: String, val optional: Boolean)
data class ReplayInfo(
    val id: String, val name: String, val description: String, val where: String, val inputs: List<ReplayInput>,
    val sends: Boolean, val columns: List<String>, val health: String, val schedule: String,
)

/** A job Claude did lately that is not a replay yet. */
data class Recording(val sessionId: String, val at: String, val site: String, val steps: List<String>, val inputs: List<ReplayInput>)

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

    /** No answer from the hub itself: a gateway page, nothing, or the app's own "did not answer". */
    fun away(raw: String): Boolean { val o = obj(raw) ?: return true; return o.s("error").let { it.startsWith("The hub did not answer") || it == "no answer from the cluster" } }

    fun replays(raw: String): List<ReplayInfo>? = obj(raw)?.takeIf { it["replays"] is JsonArray }?.list("replays")?.map { r ->
        ReplayInfo(r.s("replayId"), r.s("name"), r.s("description"), r.s("app").ifBlank { r.s("site") },
            r.list("inputs").map { ReplayInput(it.s("name"), it.s("example"), it.s("description"), it.s("optional") == "true") },
            r.s("sends") == "true", r.words("returnsRows"), r.s("health"), r.s("schedule"))
    }

    fun recordings(raw: String): List<Recording>? = obj(raw)?.takeIf { it["recordings"] is JsonArray }?.list("recordings")?.map { r ->
        Recording(r.s("sessionId"), r.s("at").take(16).replace('T', ' '), r.s("site"), r.words("stepList"), r.list("inputs").map { ReplayInput(it.s("name"), it.s("example"), "", false) })
    }

    /** What a schedule found lately, newest first. */
    fun finds(raw: String): List<Map<String, String>> = (obj(raw)?.get("scheduled") as? JsonObject)?.list("newest")?.map { r -> r.entries.associate { (k, v) -> k to ((v as? JsonPrimitive)?.content ?: "") } } ?: emptyList()

    /** "Lead type" becomes lead_type: what the hub accepts as the name of an input. */
    fun inputName(raw: String): String = raw.trim().lowercase().map { if (it in 'a'..'z' || it in '0'..'9') it else '_' }.joinToString("").replace(Regex("_+"), "_").trim('_').dropWhile { it !in 'a'..'z' }.take(31)

    fun saveBody(sessionId: String, name: String, inputs: List<Pair<String, String>>): String = buildJsonObject {
        put("sessionId", sessionId); put("name", name.trim())
        put("inputs", buildJsonArray { inputs.forEach { (n, example) -> add(buildJsonObject { put("name", n); put("example", example) }) } })
    }.toString()

    fun renameBody(name: String): String = buildJsonObject { put("name", name.trim()) }.toString()

    fun scheduleBody(every: String, at: String, hours: Int, sets: List<Map<String, String>>): String = buildJsonObject {
        put("every", every)
        if (every == "day") put("at", at)
        if (every == "hour") put("n", hours)
        if (every != "off") put("runs", buildJsonArray { sets.forEach { m -> add(buildJsonObject { m.forEach { (k, v) -> put(k, v) } }) } })
    }.toString()
    fun isTime(s: String): Boolean = Regex("^([01][0-9]|2[0-3]):[0-5][0-9]$").matches(s)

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
internal const val HUB_AWAY = "The hub is not answering. It may be restarting, which takes about a minute. Trying again by itself…"

/** Asks again every five seconds, two minutes long, while the hub is away (it restarts at every update). Only for calls that may be repeated. */
internal suspend fun askPatiently(call: suspend (String, String, String?) -> String, method: String, path: String, body: String?, onAway: () -> Unit): String {
    var raw = call(method, path, body)
    var n = 0
    while (ReplayJson.away(raw) && n++ < 24) { onAway(); delay(5000); raw = call(method, path, body) }
    return raw
}

@Composable
fun ReplaysScreen(call: suspend (method: String, path: String, body: String?) -> String, onEvidence: () -> Unit, modifier: Modifier = Modifier) {
    val clipboard = LocalClipboardManager.current
    val copy: (String) -> Unit = { clipboard.setText(AnnotatedString(it)) }
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var replays by remember { mutableStateOf<List<ReplayInfo>?>(null) }
    var error by remember { mutableStateOf("") }
    var open by remember { mutableStateOf("") }
    fun load() { scope.launch { val raw = askPatiently(call, "GET", "/v1/replays", null) { error = HUB_AWAY }; val got = ReplayJson.replays(raw); if (got != null) { replays = got; error = "" } else error = ReplayJson.error(raw) } }
    LaunchedEffect(Unit) { load() }

    Column(modifier.background(cs.background).verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.fillMaxWidth()) {
            Column(Modifier.weight(1f)) {
                Text("Replays", style = MaterialTheme.typography.headlineSmall, color = cs.onSurface)
                Text("Jobs done once, repeated with other inputs. No AI needed.", style = MaterialTheme.typography.bodyMedium, color = cs.onSurfaceVariant)
            }
            TextButton(onClick = { load() }) { Text("Refresh", color = Brand) }
        }
        NewReplay(call) { load() }
        if (error.isNotBlank()) Text(error, color = cs.error, style = MaterialTheme.typography.bodyMedium)
        val list = replays
        if (list == null && error.isBlank()) Text("Loading…", color = cs.onSurfaceVariant)
        if (list != null && list.isEmpty()) Text("No replays yet. Let Claude do a job in the browser once, then choose it under New replay.", color = cs.onSurfaceVariant)
        list?.forEach { r ->
            key(r.id) { ReplayCard(r, open == r.id, { open = if (open == r.id) "" else r.id }, call, copy, onChanged = { load() }) }
        }
        TextButton(onClick = onEvidence, contentPadding = PaddingValues(0.dp)) { Text("Action recordings and run evidence", fontSize = 12.sp) }
    }
}

/** The jobs Claude did lately, in words. Choose one, tick what changes each time, give it a name. */
@Composable
private fun NewReplay(call: suspend (String, String, String?) -> String, onSaved: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var open by remember { mutableStateOf(false) }
    var list by remember { mutableStateOf<List<Recording>?>(null) }
    var error by remember { mutableStateOf("") }
    var chosen by remember { mutableStateOf("") }
    if (!open) {
        OutlinedButton(onClick = { open = true; list = null; error = ""; scope.launch { val raw = call("GET", "/v1/replays/recordings", null); list = ReplayJson.recordings(raw); if (list == null) error = ReplayJson.error(raw) } }) { Text("New replay") }
        return
    }
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).border(1.dp, cs.outline, RoundedCornerShape(12.dp)).padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth()) {
            Text("Choose a job Claude did", Modifier.weight(1f).padding(top = 12.dp), style = MaterialTheme.typography.titleMedium, color = cs.onSurface)
            TextButton(onClick = { open = false; chosen = "" }) { Text("Close") }
        }
        if (error.isNotBlank()) Text(error, color = cs.error, style = MaterialTheme.typography.bodyMedium)
        val jobs = list
        if (jobs == null) { if (error.isBlank()) Text("Loading…", color = cs.onSurfaceVariant); return@Column }
        if (jobs.isEmpty()) Text("There are no new jobs. Ask Claude to do the job once in Ghost Browser; it is recorded by itself and stays here for 14 days.", color = cs.onSurfaceVariant)
        jobs.forEach { j ->
            key(j.sessionId) {
                val mine = chosen == j.sessionId
                Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).background(cs.surfaceVariant).padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(j.site, color = cs.onSurface)
                    Text("${j.at} UTC · ${j.steps.size} steps" + (j.inputs.firstOrNull()?.let { " · \"${it.example.take(40)}\"" } ?: ""), fontSize = 12.sp, color = cs.onSurfaceVariant)
                    if (!mine) TextButton(onClick = { chosen = j.sessionId; error = "" }, contentPadding = PaddingValues(0.dp)) { Text("Use this", color = Brand) }
                    else {
                        var name by remember { mutableStateOf("") }
                        var busy by remember { mutableStateOf(false) }
                        val on = remember { mutableStateMapOf<Int, Boolean>().apply { j.inputs.indices.forEach { put(it, true) } } }
                        val names = remember { mutableStateMapOf<Int, String>().apply { j.inputs.forEachIndexed { i, x -> put(i, x.name) } } }
                        Text(j.steps.joinToString("\n"), fontSize = 12.sp, color = cs.onSurfaceVariant)
                        OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Name of the replay") })
                        if (j.inputs.isNotEmpty()) Text("What changes each time?", color = cs.onSurface)
                        j.inputs.forEachIndexed { i, x ->
                            Row(Modifier.fillMaxWidth()) {
                                Checkbox(on[i] == true, { on[i] = it }, enabled = !busy)
                                OutlinedTextField(names[i].orEmpty(), { names[i] = it }, Modifier.weight(1f), enabled = on[i] == true && !busy, singleLine = true, label = { Text("\"${x.example.take(40)}\" is the") })
                            }
                        }
                        val picked = j.inputs.indices.filter { on[it] == true }.map { ReplayJson.inputName(names[it].orEmpty()) to j.inputs[it].example }
                        val fine = name.isNotBlank() && picked.all { it.first.isNotBlank() } && picked.map { it.first }.distinct().size == picked.size
                        Button(enabled = fine && !busy, colors = ButtonDefaults.buttonColors(containerColor = Brand, contentColor = BrandOn), onClick = {
                            busy = true; error = ""
                            scope.launch {
                                val raw = call("POST", "/v1/replays", ReplayJson.saveBody(j.sessionId, name, picked)); busy = false
                                if (raw.contains("\"saved\"")) { open = false; chosen = ""; onSaved() } else error = ReplayJson.error(raw)
                            }
                        }) { Text(if (busy) "Saving…" else "Save replay") }
                    }
                }
            }
        }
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
            // a job that sends is never started a second time by itself: the first call may have arrived
            var raw = if (r.sends) call("POST", "/v1/replays/run", body) else askPatiently(call, "POST", "/v1/replays/run", body) { problem = HUB_AWAY }
            var got = ReplayJson.run(raw)
            while (got != null && got.state == "running") { run = got; problem = ""; raw = askPatiently(call, "GET", "/v1/replays/runs/${got.runId}", null) { problem = HUB_AWAY }; got = ReplayJson.run(raw) }
            if (got != null) { run = got; problem = "" } else problem = ReplayJson.error(raw)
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
        ReplayManage(r, sets, ready, call, onChanged)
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

/** Plan, rename and delete one replay. */
@Composable
private fun ReplayManage(r: ReplayInfo, sets: List<Map<String, String>>, ready: Boolean, call: suspend (String, String, String?) -> String, onChanged: () -> Unit) {
    val cs = MaterialTheme.colorScheme
    val scope = rememberCoroutineScope()
    var part by remember(r.id) { mutableStateOf("") }   // "", plan, rename, delete
    var problem by remember(r.id) { mutableStateOf("") }
    var busy by remember(r.id) { mutableStateOf(false) }
    var finds by remember(r.id) { mutableStateOf<List<Map<String, String>>>(emptyList()) }
    LaunchedEffect(r.id, r.schedule) { finds = if (r.schedule.isBlank()) emptyList() else ReplayJson.finds(call("GET", "/v1/replays/${r.id}", null)) }
    fun send(method: String, path: String, body: String?, sign: String) {
        busy = true; problem = ""
        scope.launch { val raw = call(method, "/v1/replays/${r.id}$path", body); busy = false; if (raw.contains("\"$sign\"")) { part = ""; onChanged() } else problem = ReplayJson.error(raw) }
    }
    if (finds.isNotEmpty()) {
        Text("Found lately", style = MaterialTheme.typography.titleSmall, color = cs.onSurface)
        SelectionContainer { Column { finds.take(20).forEach { f -> Text(f.filterKeys { it != "foundAt" }.values.filter { it.isNotBlank() }.joinToString(" · ").take(300), fontSize = 12.sp, color = cs.onSurface) } } }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (!r.sends) TextButton(onClick = { part = if (part == "plan") "" else "plan" }, contentPadding = PaddingValues(0.dp)) { Text("Schedule", color = Brand) }
        TextButton(onClick = { part = if (part == "rename") "" else "rename" }, contentPadding = PaddingValues(0.dp)) { Text("Rename", color = Brand) }
        TextButton(onClick = { part = if (part == "delete") "" else "delete" }, contentPadding = PaddingValues(0.dp)) { Text("Delete", color = cs.error) }
    }
    when (part) {
        "plan" -> {
            var every by remember { mutableStateOf("day") }
            var at by remember { mutableStateOf("08:00") }
            var hours by remember { mutableStateOf("6") }
            Text("It runs with what is filled in above. You get a notification only when there is something new, or when it stops working.", fontSize = 12.sp, color = cs.onSurfaceVariant)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(selected = every == "day", onClick = { every = "day" }, label = { Text("Every day") })
                FilterChip(selected = every == "hour", onClick = { every = "hour" }, label = { Text("Every few hours") })
            }
            if (every == "day") OutlinedTextField(at, { at = it.take(5) }, singleLine = true, isError = !ReplayJson.isTime(at), label = { Text("Time, e.g. 08:00") })
            else OutlinedTextField(hours, { v -> hours = v.filter { it.isDigit() }.take(3) }, singleLine = true, label = { Text("Every how many hours") })
            val n = hours.toIntOrNull() ?: 0
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(enabled = !busy && ready && (if (every == "day") ReplayJson.isTime(at) else n in 1..168), colors = ButtonDefaults.buttonColors(containerColor = Brand, contentColor = BrandOn),
                    onClick = { send("POST", "/schedule", ReplayJson.scheduleBody(every, at, n, sets), "replayId") }) { Text("Save schedule") }
                if (r.schedule.isNotBlank()) TextButton(enabled = !busy, onClick = { send("POST", "/schedule", ReplayJson.scheduleBody("off", "", 0, emptyList()), "replayId") }) { Text("Stop it") }
            }
            if (!ready) Text("Fill in the fields above first.", fontSize = 12.sp, color = cs.onSurfaceVariant)
        }
        "rename" -> {
            var name by remember { mutableStateOf(r.name) }
            OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Name") })
            Button(enabled = !busy && name.isNotBlank() && name.trim() != r.name, colors = ButtonDefaults.buttonColors(containerColor = Brand, contentColor = BrandOn), onClick = { send("POST", "", ReplayJson.renameBody(name), "replayId") }) { Text("Save name") }
        }
        "delete" -> {
            Text("Delete \"${r.name}\" for good? Claude can no longer use it either.", color = cs.onSurface)
            Button(enabled = !busy, colors = ButtonDefaults.buttonColors(containerColor = cs.error, contentColor = cs.onError), onClick = { send("DELETE", "", null, "deleted") }) { Text("Delete replay") }
        }
    }
    if (problem.isNotBlank()) Text(problem, color = cs.error, style = MaterialTheme.typography.bodyMedium)
}
