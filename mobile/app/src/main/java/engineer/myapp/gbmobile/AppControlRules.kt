package engineer.myapp.gbmobile

/*
 * GHOST BROWSER CONTROLS OTHER APPS (owner 2026-12-02): "start and control other apps as if it were me".
 *
 * The pure parts, kept apart from Android so they are tested on the JVM:
 *  - which app may be read or touched (the owner's allow list is the only gate),
 *  - how a window's node tree becomes the numbered element list an agent reads.
 */

/** May Ghost Browser act on this app? The owner's allow list is the only gate (owner 2026-12-02: no other restrictions). */
object AppAllowRules {
    enum class Verdict { OK, NOT_ALLOWED, NONE }

    fun check(pkg: String?, allowed: Set<String>): Verdict = when {
        pkg.isNullOrBlank() -> Verdict.NONE
        pkg in allowed -> Verdict.OK
        else -> Verdict.NOT_ALLOWED
    }

    /** Words the owner can act on, for a refusal. */
    fun refusal(v: Verdict, label: String?, pkg: String?): String = when (v) {
        Verdict.NONE -> "No app is in the foreground. Open an allowed app first (app_open)."
        Verdict.NOT_ALLOWED -> "${label ?: pkg ?: "This app"} is not on your allow list. To let Ghost Browser use it, open Ghost Browser on the phone: Settings, Control other apps, and switch it on."
        Verdict.OK -> ""
    }
}

/** A window's node, read from the accessibility tree, without Android types. */
data class AppNode(
    val className: String = "",
    val text: String? = null,
    val desc: String? = null,
    val hint: String? = null,
    val id: String? = null,
    val roleDescription: String? = null,
    val clickable: Boolean = false,
    val longClickable: Boolean = false,
    val editable: Boolean = false,
    val scrollable: Boolean = false,
    val checkable: Boolean = false,
    val checked: Boolean = false,
    val selected: Boolean = false,
    val enabled: Boolean = true,
    val focused: Boolean = false,
    val password: Boolean = false,
    val visible: Boolean = true,
    val bounds: IntArray = intArrayOf(0, 0, 0, 0),   // x, y, w, h on screen
    val children: List<AppNode> = emptyList(),
    /** Opaque handle back to the live node (the service keeps it to act on index i). */
    val ref: Any? = null,
)

/** One numbered element as the agent sees it. */
data class AppElement(
    val i: Int,
    val role: String,
    val text: String,
    val desc: String,
    val hint: String,
    val id: String,
    val clickable: Boolean,
    val longClickable: Boolean,
    val editable: Boolean,
    val scrollable: Boolean,
    val checked: Boolean?,
    val selected: Boolean,
    val enabled: Boolean,
    val focused: Boolean,
    val password: Boolean,
    val bounds: IntArray,
    val node: AppNode,
)

object AppElements {
    fun role(n: AppNode): String {
        val c = n.className.substringAfterLast('.')
        val rd = (n.roleDescription ?: "").lowercase()
        return when {
            n.editable || c.contains("EditText") -> "field"
            c.contains("Switch") || c.contains("ToggleButton") || rd == "switch" -> "switch"
            c.contains("CheckBox") || rd == "checkbox" -> "checkbox"
            c.contains("RadioButton") || rd == "radio button" -> "checkbox"
            rd == "tab" || c.contains("TabView") || c == "Tab" -> "tab"
            c.contains("Button") || rd == "button" -> "button"
            c.contains("RecyclerView") || c.contains("ListView") || c.contains("GridView") || c.contains("ScrollView") || c.contains("ViewPager") || (n.scrollable && n.children.size > 1) -> "list"
            c.contains("Image") -> if (n.clickable) "button" else "image"
            rd == "link" || c.contains("URLSpan") -> "link"
            c.contains("TextView") || c == "Text" -> if (n.clickable) "button" else "text"
            n.clickable && n.children.isNotEmpty() -> "item"
            n.clickable -> "button"
            !n.text.isNullOrBlank() -> "text"
            else -> "other"
        }
    }

    /** Worth listing: says something, or can be acted on. */
    private fun interesting(n: AppNode): Boolean = n.visible && n.bounds[2] > 0 && n.bounds[3] > 0 && (
        !n.text.isNullOrBlank() || !n.desc.isNullOrBlank() || n.clickable || n.longClickable ||
        n.editable || n.scrollable || n.checkable)

    /**
     * The numbered elements of a window, in tree order (which is reading order for nearly every app), at most
     * [max]. A password field gives what Android exposes for it (masked dots). A clickable container without its own words borrows the
     * words of its children, so "item" rows say what they are.
     */
    fun flatten(root: AppNode?, max: Int = 300): List<AppElement> {
        val out = ArrayList<AppElement>()
        fun walk(n: AppNode) {
            if (out.size >= max) return
            if (interesting(n)) {
                var text = (n.text ?: "").trim()
                if (text.isEmpty() && (n.desc ?: "").isBlank() && (n.clickable || n.longClickable) && n.children.isNotEmpty())
                    text = childWords(n).take(120)
                val r = role(n)
                out.add(AppElement(
                    i = out.size + 1, role = r, text = text.take(500), desc = (n.desc ?: "").trim().take(300),
                    hint = (n.hint ?: "").trim().take(200), id = n.id ?: "",
                    clickable = n.clickable, longClickable = n.longClickable, editable = n.editable, scrollable = n.scrollable,
                    checked = if (n.checkable || r == "switch" || r == "checkbox") n.checked else null,
                    selected = n.selected, enabled = n.enabled, focused = n.focused, password = n.password,
                    bounds = n.bounds, node = n,
                ))
            }
            for (c in n.children) walk(c)
        }
        if (root != null) walk(root)
        return out
    }

    private fun childWords(n: AppNode): String {
        val sb = StringBuilder()
        fun w(c: AppNode) {
            if (!c.visible) return
            val t = (c.text ?: c.desc ?: "").trim()
            if (t.isNotEmpty()) { if (sb.isNotEmpty()) sb.append(' '); sb.append(t) }
            for (k in c.children) w(k)
        }
        for (c in n.children) w(c)
        return sb.toString()
    }

    /** The visible text of a window in reading order (top to bottom, then left to right). */
    fun readingText(root: AppNode?, maxChars: Int = 8000): String {
        if (root == null) return ""
        val parts = ArrayList<Pair<IntArray, String>>()
        fun walk(n: AppNode) {
            if (!n.visible) return
            val t = (n.text?.trim()?.takeIf { it.isNotEmpty() } ?: n.desc?.trim()?.takeIf { it.isNotEmpty() && n.children.isEmpty() } ?: "")
            if (t.isNotEmpty() && n.bounds[2] > 0 && n.bounds[3] > 0) parts.add(n.bounds to t)
            for (c in n.children) walk(c)
        }
        walk(root)
        // rows: elements whose top is within 12 px count as one line, then left to right
        val sorted = parts.sortedWith(compareBy<Pair<IntArray, String>>({ it.first[1] / 12 }, { it.first[0] }))
        val sb = StringBuilder()
        for ((_, t) in sorted) { if (sb.length + t.length > maxChars) break; if (sb.isNotEmpty()) sb.append('\n'); sb.append(t) }
        return sb.toString()
    }

    /** The element to tap for the words an agent gave: something tappable that says them (exactly, then containing), else any. */
    fun findByText(els: List<AppElement>, q: String): AppElement? {
        val s = q.trim().lowercase()
        if (s.isEmpty()) return null
        fun eq(e: AppElement) = e.text.lowercase() == s || e.desc.lowercase() == s
        fun has(e: AppElement) = e.text.lowercase().contains(s) || e.desc.lowercase().contains(s)
        return els.firstOrNull { eq(it) && (it.clickable || it.editable) } ?: els.firstOrNull { has(it) && (it.clickable || it.editable) }
            ?: els.firstOrNull { eq(it) } ?: els.firstOrNull { has(it) }
    }

    /** Deepest element whose bounds hold the point (for a tap at x, y). */
    fun atPoint(els: List<AppElement>, x: Int, y: Int): AppElement? = els.filter {
        x >= it.bounds[0] && y >= it.bounds[1] && x < it.bounds[0] + it.bounds[2] && y < it.bounds[1] + it.bounds[3]
    }.minByOrNull { it.bounds[2].toLong() * it.bounds[3] }
}

/**
 * What one action says in the owner's log: never screen text or typed text, only what was done
 * ("tapped \"Search\"", "typed 12 characters", "read 23 elements").
 */
object AppLogText {
    fun target(text: String?, desc: String?, id: String?): String {
        val t = (text?.takeIf { it.isNotBlank() } ?: desc?.takeIf { it.isNotBlank() } ?: id?.substringAfter(":id/") ?: "").trim()
        return if (t.length > 40) t.take(39) + "…" else t
    }
    fun typed(n: Int) = if (n == 1) "typed 1 character" else "typed $n characters"

    /** The action line for a command and its answer. */
    fun action(path: String, target: String, detail: String): String = when (path) {
        "open" -> "opened"
        "read" -> "read the screen" + (if (detail.isNotBlank()) " ($detail)" else "")
        "tap" -> if (target.isNotBlank()) "tapped \"$target\"" else "tapped"
        "longtap" -> if (target.isNotBlank()) "long-pressed \"$target\"" else "long-pressed"
        "type" -> detail.ifBlank { "typed" } + (if (target.isNotBlank()) " into \"$target\"" else "")
        "scroll" -> "scrolled $target" + (if (detail.isNotBlank()) " ($detail)" else "")
        "swipe" -> "swiped"
        "key" -> "pressed $target"
        "screenshot" -> "took a screenshot"
        "wait" -> "waited for text" + (if (detail.isNotBlank()) " ($detail)" else "")
        else -> path + (if (target.isNotBlank()) " $target" else "")
    }
}
