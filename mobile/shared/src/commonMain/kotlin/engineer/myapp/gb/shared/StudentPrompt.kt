package engineer.myapp.gb.shared

/**
 * THE PROMPT THE TRAINED ON-DEVICE MODEL SEES, IN THE SHAPE IT WAS TRAINED ON.
 *
 * The phone's trained model (gb-agent.task) learned from turns built by the hub's
 * ghost-browser/src/localPrompt.js (systemFor/userFor) with the windows of student.js observedOf:
 *   system  "You are Ghost Browser working as <role> in the <site> profile. ... TOOLS <catalogue> ..."
 *   user    "GOAL: <goal>\n\nSEEN SO FAR:\n- <kind>: <text>" (newest numbered list / page in full)
 *   answer  exactly one {"tool":"<name>","args":{...}}; a job ends with finish(summary)
 * Until 2026-12-30 the phone sent it AgentCore's own prompt (other tool names, {"reply":...}, a
 * 1024-token cap) and the model answered with unrelated text. This file is a line-for-line port of
 * those two JS functions; when localPrompt.js changes, this changes with it.
 */
object StudentPrompt {

    /** The window a training turn gets (traceset.turnsOf / student.observedOf defaults). */
    const val MAX_OBS = 600
    const val MAX_MARKS = 6000
    const val MAX_CONTENT = 6000
    const val MAX_HISTORY = 6

    /** How many tool calls one goal may take before the phone stops and reports. */
    const val MAX_TURNS = 24

    /**
     * The tools this phone runs, worded EXACTLY as the hub's general-role catalogue words them
     * (localPrompt.catalogue: signature, then one clipped line) and in the hub's order.
     */
    val CATALOGUE: List<String> = listOf(
        "look() — The CONTROLS on this page",
        "read() — The WORDS on this page",
        "click_text(text) — Click a control by the words ON it, when look() did not list it",
        "run_script(script) — Run JavaScript IN THIS PAGE / BROWSER CONSOLE and get its value back as DATA",
        "press_key(key) — Press one key",
        "wait_for(text, gone?, seconds?) — Wait until some TEXT appears on the page",
        "open(url) — Go to a web address",
        "click(index, why?) — Click a numbered element",
        "type(index, text, submit?) — Type into a numbered field",
        "scroll(direction?, amount?) — Scroll down to make the feed load more",
        "back() — Go back to the previous page",
        "current_url() — Report the URL (and title) of the page you are on right now",
        "google(query, recentDays?) — Search Google and get the results as a list",
        "dig(url) — Open one result and read what it actually says",
        "note(text) — Tell the person watching what you are thinking or why you are stuck",
        "finish(summary) — The job is done or cannot go further. Say what you found and what you would do next",
    )

    /** Tool names, for refusing a call to a tool this phone does not have. */
    val TOOL_NAMES: Set<String> = CATALOGUE.map { it.substringBefore('(') }.toSet()

    /** One observation, as traceset records it: only these kinds reach the model (traceset.OBSERVE). */
    data class Obs(val kind: String, val text: String, val marks: String? = null, val content: String? = null)

    val OBSERVE = setOf("read", "open", "look", "click", "scroll", "note", "blocked")

    /** localPrompt.systemFor, for the general role (no playbook, no notes, as in training). */
    fun systemFor(role: String = "general", site: String = ""): String {
        val who = "You are Ghost Browser working as $role" + (if (site.isNotBlank()) " in the $site profile" else "") + "."
        return listOf(
            who,
            "",
            "You act inside a real browser that is already signed in. You see a page by calling look, which",
            "numbers everything clickable; you act by those numbers, and they are only valid until the page",
            "changes. When you are not sure what is on screen, look again.",
            "",
            "TOOLS",
            CATALOGUE.joinToString("\n"),
            "",
            "Answer with exactly one JSON object and nothing else:",
            "{\"tool\":\"<name>\",\"args\":{...}}",
        ).joinToString("\n")
    }

    /** Keep the last MAX_HISTORY observations, each clipped to the training window (student.observedOf). */
    fun window(all: List<Obs>): List<Obs> = all.filter { it.kind in OBSERVE && it.text.isNotBlank() }.map {
        Obs(it.kind, it.text.take(MAX_OBS), it.marks?.take(MAX_MARKS), it.content?.take(MAX_CONTENT))
    }.takeLast(MAX_HISTORY)

    /** localPrompt.userFor: the newest numbered list in full, the newest page in full when it is newer. */
    fun userFor(goal: String, observed: List<Obs>): String {
        val rows = window(observed)
        val lastMarksAt = rows.indexOfLast { it.marks != null }
        val lastContentAt = rows.indexOfLast { it.content != null }
        val seen = rows.mapIndexed { i, o ->
            when {
                i == lastMarksAt -> "- ${o.kind}: ${o.text}\n${o.marks}"
                i == lastContentAt && i > lastMarksAt -> "- ${o.kind}: ${o.text}\n${o.content}"
                else -> "- ${o.kind}: ${o.text}"
            }
        }
        return "GOAL: $goal\n\nSEEN SO FAR:\n" + (if (seen.isEmpty()) "- nothing yet" else seen.joinToString("\n"))
    }

    /**
     * THE PROMPT FITTED TO THE PHONE'S WINDOW, the way the hub fits a training turn (evaluate.fit_messages): the
     * oldest observations go first, the end of the newest page or list last, so the decision always has the latest
     * state in front of it. [budgetChars] is for system + user together; see budgetFor.
     */
    fun userFitted(goal: String, observed: List<Obs>, systemChars: Int, budgetChars: Int): String {
        var rows = window(observed)
        while (true) {
            val text = userFor(goal, rows)
            if (systemChars + text.length <= budgetChars) return text
            if (rows.size > 1) { rows = rows.drop(1); continue }
            if (rows.isEmpty()) return text.take(maxOf(200, budgetChars - systemChars))
            val o = rows[0]
            val bare = userFor(goal, listOf(Obs(o.kind, o.text))).length
            val room = maxOf(200, budgetChars - systemChars - bare - 1)
            return userFor(goal, listOf(Obs(o.kind, o.text, o.marks?.take(room), if (o.marks == null) o.content?.take(room) else o.content)))
        }
    }

    /** Characters a prompt may take for a model window of [maxTokens]: 160 tokens kept for the answer, 4 characters a
     *  token as the ceiling. The app then shrinks it until the engine's own token count fits (LocalLlm.fits). */
    fun budgetFor(maxTokens: Int): Int = (maxTokens - 160) * 4

    /** {tool, args} out of the model's answer (student.parseCall), args as raw JSON text. Null when unusable. */
    fun parseCall(reply: String): Pair<String, String>? {
        val obj = AgentCore.firstJsonObject(unthink(reply)) ?: return null
        val name = (AgentCore.stringField(obj, "tool") ?: AgentCore.stringField(obj, "name"))?.trim()
        if (name.isNullOrEmpty()) return null
        val args = AgentCore.objectField(obj, "args") ?: AgentCore.objectField(obj, "arguments") ?: "{}"
        return name to args
    }

    /** A closed <think> block is dropped; an unclosed one means no answer (student.unthink). */
    fun unthink(s: String): String {
        if (!s.contains("<think>")) return s
        val out = s.replace(Regex("<think>[\\s\\S]*?</think>\\s*"), "")
        return if (out.contains("<think>")) "" else out
    }

    /** One search result as the model sees it. */
    data class Hit(val title: String, val url: String, val source: String, val snippet: String)

    /** google(query), worded as agent.js words it: the one-line summary and the numbered results. */
    /** The address shown for a result known only by its site: numbered, so two results on one site stay two. */
    fun siteResult(site: String, n: Int): String = if (site.isBlank()) "" else site.trimEnd('/') + "/#result-$n"

    fun googleObs(q: String, hits: List<Hit>): Obs {
        if (hits.isEmpty()) return Obs("read", "google \"$q\" — 0 result(s)", content = "Nothing came back for \"$q\". Try different words, or fewer of them.")
        val list = hits.mapIndexed { i, x -> "[${i + 1}] ${x.title}" + (if (x.source.isNotBlank()) "  (${x.source})" else "") + "\n    ${x.url}\n    ${x.snippet}" }.joinToString("\n\n")
        return Obs("read", "google \"$q\" — ${hits.size} result(s)", content = "${hits.size} result(s) for \"$q\":\n\n$list")
    }

    /** The same call again right after itself changes nothing, and a greedy model never leaves such a loop by itself
     *  (2026-12-30: one search repeated 24 times). Scrolling and going back are meant to be repeated. */
    const val MAX_REPEATS = 3
    class Repeats {
        private var last = ""; private var n = 0
        /** 0 the first time, then how many times in a row it has been repeated. */
        fun say(tool: String, args: String): Int {
            val call = "$tool $args"
            n = if (call == last && tool !in setOf("scroll", "back", "press_key")) n + 1 else 0
            last = call
            return n
        }
    }

    /** What was found before stopping, for the person: the last thing that was read, else the last steps. */
    fun soFar(seen: List<Obs>): String {
        val read = seen.lastOrNull { it.kind == "read" && !it.content.isNullOrBlank() && !it.text.endsWith("— 0 result(s)") }
        return if (read != null) "The last thing I read:\n${read.content!!.take(1200)}" else "I found nothing I can report."
    }

    /** What the read tool hands the model (resight.contentFor). */
    fun readContent(url: String, text: String): String =
        "You are on: $url\n\nPage text:\n" + text.replace(Regex("\n{3,}"), "\n\n").take(5000)
}
