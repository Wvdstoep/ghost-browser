package engineer.myapp.gb.shared

/**
 * HOW GEMMA 4 DOES A JOB ON THE PHONE (2026-12-31).
 *
 * Gemma 4 E2B in the job test: right page 7 of 7, always finished, no invented numbers; the trained 0.5B and 1.5B did 0 of 7.
 * It calls tools in its own format (the engine parses it), so it does not use StudentPrompt. The prompt, the tool wording and
 * the greedy decoding are the ones of that test. What the engine hands back is plain data; everything here is testable.
 */
object GemmaSteps {
    /** Prompt + answers of one conversation. The file allows more; memory on the phone does not. */
    const val WINDOW = 8192
    const val ANSWER = 1200
    const val MAX_TURNS = 20

    /** A phone whose memory cannot hold the model closes the app without a word (seen on a 4 GB emulator). Said first instead:
     *  the phone needs about twice the model file, for the model, its working memory and the browser. */
    fun tooSmall(modelMb: Long, phoneMb: Long): String? =
        if (phoneMb >= modelMb * 2) null
        else "this phone has ${gb(phoneMb)} GB of memory and this model needs about ${gb(modelMb * 2)} GB. Choose a smaller model in Settings ▸ AI model."

    /** What a step is called in the chat while it runs. */
    fun label(name: String, argsJson: String): String {
        fun arg(k: String) = Regex("\"$k\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"").find(argsJson)?.groupValues?.get(1)?.replace("\\/", "/").orEmpty()
        val site = arg("url").substringAfter("://").substringBefore("/").removePrefix("www.")
        return when (name) {
            "google" -> "Searching Google: ${arg("query")}"
            "find_businesses" -> "Looking on Google Maps: ${arg("what")} in ${arg("town")}"
            "read_page" -> if (site.isBlank()) "Reading the page" else "Reading $site"
            "look" -> "Looking at the page"
            "click" -> "Clicking"
            "type" -> "Typing"
            "scroll" -> "Scrolling down"
            else -> name
        }
    }
    private fun gb(mb: Long): String = "${mb / 1000}.${mb % 1000 / 100}"

    val SYSTEM = """You are Ghost Browser, an agent on the owner's phone. You do the owner's job on the web with your tools.
How to work:
1. A job about businesses, shops, companies or leads in a town: use find_businesses. It reads the list of Google Maps with phone numbers and says who has no website. Use the words of that country (in Poland: mechanik samochodowy, hydraulik, fryzjer, piekarnia, dentysta, restauracja). When the job names no kind of business, give six different kinds, separated by commas.
2. Any other job: search with google, then open the most useful result with read_page.
3. As soon as a page holds what the owner asked for, call finish. A page that does not hold it: read the next result. Never do the same step twice.
A job about the page that is open now starts with read_page without a url. Use look, click and type only when a page must be operated.
Rules for finish: write only names, addresses and phone numbers that stand literally on a page you read, each phone number with the business it stands under. If something is not on the page, say that it is not there. Never guess. A page with a list comes as one line per business: everything on a line belongs to that business only. Write the answer in the language the job is written in, not in the language of the page."""

    class Tool(val name: String, val about: String, val params: List<Triple<String, String, Boolean>>, val type: Map<String, String> = emptyMap()) {
        val json: String get() = "{\"name\":\"$name\",\"description\":\"$about\",\"parameters\":{\"type\":\"object\",\"properties\":{" +
            params.joinToString(",") { "\"${it.first}\":{\"type\":\"${type[it.first] ?: "string"}\",\"description\":\"${it.second}\"}" } +
            "},\"required\":[" + params.filter { it.third }.joinToString(",") { "\"${it.first}\"" } + "]}}"
    }

    val TOOLS = listOf(
        Tool("find_businesses", "The list of businesses in a town from Google Maps: name, address, phone number, website or no website", listOf(
            Triple("what", "The kind of business in the language of the country, or several kinds separated by commas", true), Triple("town", "The town", true),
            Triple("country", "The country as two letters, such as PL, NL or DE", false), Triple("only_without_website", "true = only businesses without a website of their own", false)), mapOf("only_without_website" to "boolean")),
        Tool("google", "Search Google and get the results as a list", listOf(Triple("query", "The words to search", true))),
        Tool("read_page", "Open a web page from the results and read its text", listOf(Triple("url", "The address of the page. Leave it out to read the page that is open now", false))),
        Tool("look", "List the buttons, links and fields of the open page, each with a number", emptyList()),
        Tool("click", "Click a numbered element of the last look", listOf(Triple("index", "The number", true)), mapOf("index" to "integer")),
        Tool("type", "Type into a numbered field of the last look", listOf(Triple("index", "The number", true), Triple("text", "What to type", true), Triple("submit", "Press Enter after it", false)), mapOf("index" to "integer", "submit" to "boolean")),
        Tool("scroll", "Scroll down so the page loads more", emptyList()),
        Tool("finish", "The job is done, or cannot go further. Give the full answer for the owner", listOf(Triple("answer", "The answer, with everything that was found", true))),
    )

    /** One business of Google's list, as gb.js places() reads it. */
    data class Place(val name: String, val category: String, val address: String, val phone: String, val website: String, val rating: String = "", val ratings: Int = 0)

    /** A page on somebody else's site is not a website of their own: Google shows a Facebook page or a booking site under "Website" too. */
    private val NOT_OWN = Regex("(^|\\.)(facebook|fb|instagram|tiktok|linkedin|youtube|booksy|treatwell|salonized|panoramafirm|oferteo|fixly|allegro|olx|aleo|yelp|tripadvisor|booking|pyszne|thuisbezorgd|ubereats|wolt|glovoapp|google|whatsapp|wa|linktr|znanylekarz)\\.[a-z.]+$|(^|\\.)(pkt\\.pl|business\\.site)$")
    fun hostOf(url: String): String = url.substringAfter("://").substringBefore("/").substringBefore("?").substringBefore(":").lowercase().removePrefix("www.")
    fun ownSite(url: String): Boolean = url.isNotBlank() && !NOT_OWN.containsMatchIn(hostOf(url))

    /** Does the owner look for businesses that have no website? Read from the job itself, so it does not depend on the model. */
    fun wantsNoSite(goal: String): Boolean = Regex(
        "(needs?|need|without|no|missing|lacks?|lacking|(don.?t|doesn.?t|not) have|haven.?t|hasn.?t)\\s+(got\\s+)?((a|an|any|their|own|new|good|yet)\\s+)*(web ?sites?|web ?pages?)\\b|" +
        "(zonder|geen)\\s+(eigen\\s+)?(web)?sites?\\b|website\\s+nodig|" +
        "(bez|brak\\w*|potrzebuj\\w*|nie\\s+maj?ą?)\\s+(własnej\\s+|swojej\\s+)?(stron\\w*|witryn\\w*|www)", RegexOption.IGNORE_CASE).containsMatchIn(goal)

    /** A job for Google's business list. */
    fun aboutBusinesses(goal: String): Boolean = !Regex("https?://|(this|open|current) page|deze pagina|t(a|ej) stron", RegexOption.IGNORE_CASE).containsMatchIn(goal) && (wantsNoSite(goal) ||
        Regex("\\b(google )?maps\\b|\\bleads?\\b|\\bprospects?\\b|\\bbusinesses\\b|\\bbedrijven\\b|\\bfirmy?\\b", RegexOption.IGNORE_CASE).containsMatchIn(goal))

    /** The job as the model gets it. The first real job on the owner's phone said "google maps" and it searched the web for hairdressers. */
    fun task(goal: String): String = if (!aboutBusinesses(goal)) goal else goal + "\n\nStart with find_businesses." +
        (if (wantsNoSite(goal)) " Only businesses without a website count. If the job names no kind of business, give six different kinds." else "")

    /** The kinds of business in one call: at most six, no double ones. */
    fun kinds(what: String): List<String> = what.split(',', ';', '\n').map { it.trim() }.filter { it.isNotEmpty() }.distinctBy { it.lowercase() }.take(6)

    /** The Places tab of Google Search: ten a page, where Google Maps itself stops at six. Read in English, in the market of the town. */
    fun placesUrl(what: String, town: String, country: String, start: Int, enc: (String) -> String): String =
        "https://www.google.com/search?q=" + enc("$what $town") + "&udm=1&hl=en" + (if (Regex("^[A-Za-z]{2}$").matches(country.trim())) "&gl=" + country.trim().lowercase() else "") + (if (start > 0) "&start=$start" else "")

    fun line(p: Place): String = listOf(p.name, p.category, p.address, if (p.phone.isBlank()) "no phone number on Google" else "phone ${p.phone}",
        when { p.website.isBlank() -> "no website"; ownSite(p.website) -> "website ${hostOf(p.website)}"; else -> "no website of its own, only a page on ${hostOf(p.website)}" },
        if (p.rating.isBlank()) "" else "${p.rating} stars" + (if (p.ratings > 0) " (${p.ratings})" else "")).filter { it.isNotBlank() }.joinToString(" | ") { it.replace(" | ", " ") }

    /** What find_businesses hands the model: a list with one business a line, like read_page. */
    fun placesText(kinds: List<String>, town: String, all: List<Place>, noSiteOnly: Boolean): String {
        val without = all.count { !ownSite(it.website) }; val show = if (noSiteOnly) all.filter { !ownSite(it.website) } else all
        val head = "Google's business list for ${kinds.joinToString(", ")} in $town: ${all.size} businesses, $without without a website of their own."
        return if (show.isEmpty()) "$head\n\n" + (if (all.isEmpty()) "Nothing found. Try another kind of business, or the name of the town as Google writes it." else "Every one of them has a website. Try other kinds of business.")
            else head + "\n\n" + show.take(30).mapIndexed { i, p -> "${i + 1}. ${line(p)}" }.joinToString("\n").take(7000)
    }

    /** A job for businesses without a website is answered from the list itself: a small model that copies thirty lines drops or mixes some. */
    fun leads(all: Collection<Place>): String {
        val rows = all.filter { !ownSite(it.website) }.sortedBy { it.phone.isBlank() }
        return "${rows.size} businesses without a website of their own, out of ${all.size} on Google Maps:\n\n" + rows.take(60).mapIndexed { i, p -> "${i + 1}. ${line(p)}" }.joinToString("\n") +
            (if (rows.size > 60) "\n\nand ${rows.size - 60} more" else "") + "\n\n\"No website\" means that Google shows none. Search the name once before you call."
    }

    /** Fewer than this after one or two kinds of business: look at more kinds first. */
    fun moreKinds(goal: String, without: Int, kindsTried: Int): String? = if (!wantsNoSite(goal) || without >= 5 || kindsTried >= 6) null else
        "Not finished: $without businesses without a website so far. Call find_businesses again for other kinds of business in the same town that are not searched yet, several separated by commas."

    const val AGAIN = "You did this step before; the result is the same. Do another step, or call finish with what you have read."

    /** What read_page hands the model: the list on the page when it has one (gb.js entries), otherwise its text. */
    fun page(title: String, url: String, entries: String, text: String): String {
        val body = if (entries.isNotBlank()) entries.take(7000) else text.replace(Regex("[ \\t]+"), " ").replace(Regex("\\n\\s*\\n+"), "\n").trim().take(7000)
        // A cookie wall or a sign-in page: the 4B model reported "not found" after one of these with good results still unread.
        return if (body.length < 120) "This page shows almost nothing (\"${body.take(100)}\"). Read another result with read_page." else "$title\n$url\n\n$body" + (if (entries.isBlank()) "" else outside(entries, text))
    }

    /** Phone numbers that stand outside the list, as in the footer of a restaurant whose list is its menu (emulator, 2026-12-31). */
    private fun outside(entries: String, text: String): String {
        val seen = digits(entries)
        val lines = text.split('\n').map { it.replace(Regex("\\s+"), " ").trim() }
            .filter { l -> l.length <= 200 && phones(l).any { it.takeLast(8) !in seen } }.distinctBy { digits(it).takeLast(8) }.take(5)
        return if (lines.isEmpty()) "" else "\n\nPhone numbers on this page outside the list: " + lines.joinToString(" | ")
    }

    /** The phone numbers in a text, digits only. Nine digits at least and not a date or a price: "89,00" and "2026-12-31" are none. */
    private fun phones(s: String): List<String> = PHONE.findAll(s).map { it.value.trim() }
        .filterNot { Regex("^\\d{4}-\\d{2}-\\d{2}|^\\d{2}[.-]\\d{2}[.-]\\d{4}").containsMatchIn(it) }.map { digits(it) }.filter { it.length in 9..13 }.distinct().toList()

    /**
     * What is still missing when the model wants to finish: the owner asked for phone numbers and the answer has fewer than asked.
     * Null = good enough. The E2B model finished with "not found on the page" six times after two pages, with nothing looked up.
     */
    fun missing(goal: String, answer: String): String? {
        if (!Regex("phone|telefon|telefoon|\\btel\\b|numery? tel|call them", RegexOption.IGNORE_CASE).containsMatchIn(goal)) return null
        val want = Regex("\\b(\\d{1,2})\\b").find(goal)?.groupValues?.get(1)?.toInt()?.coerceIn(1, 10) ?: 1
        val have = numbers(answer)
        return if (have >= want) null else "Not finished: the owner asks for phone numbers and your answer has $have of $want. Take a business without a number, search google for its name plus the town and the word telefon, and read its own page. Then call finish with everything you found."
    }
    fun numbers(answer: String): Int = phones(answer).size

    /** Small models number every item "1."; the owner sees 1, 2, 3. */
    fun numbered(answer: String): String {
        val lines = answer.split('\n'); val one = Regex("^1\\. ")
        if (lines.count { one.containsMatchIn(it) } < 2 || lines.any { Regex("^2\\. ").containsMatchIn(it) }) return answer
        var n = 0
        return lines.joinToString("\n") { l -> if (one.containsMatchIn(l)) l.replaceFirst(one, "${++n}. ") else l }
    }

    /** A token estimate on the safe side: Polish takes about three characters a token. */
    fun tokensOf(s: String): Int = s.length * 2 / 5 + 8

    /** When the conversation is full a new one starts with the job and the newest results that still fit. */
    fun restart(goal: String, results: List<String>, roomTokens: Int): String {
        var left = roomTokens - tokensOf(goal); val keep = ArrayList<String>()
        for (r in results.asReversed()) {
            val t = tokensOf(r)
            if (t <= left) { keep.add(0, r); left -= t } else { if (keep.isEmpty()) keep.add(r.take(maxOf(400, left * 2))); break }
        }
        return "$goal\n\nWhat you have read so far:\n\n" + keep.joinToString("\n\n---\n\n")
    }

    private val PHONE = Regex("(?:\\+?\\d{1,3}[ -]?)?(?:\\(?\\d{2,4}\\)?[ .-]?){2,4}\\d{2,4}")
    private fun digits(s: String) = s.filter { it.isDigit() }

    /**
     * Numbers in the answer that stand on no page that was read. The model is told not to guess; this is the check that does
     * not depend on it. Only what looks like a phone number (8 to 13 digits), compared without spaces and country code.
     */
    fun notOnAnyPage(answer: String, pages: List<String>): List<String> {
        val seen = pages.joinToString("\n") { digits(it) }
        return PHONE.findAll(answer).map { it.value.trim() }.filter { m -> val d = digits(m); d.length in 8..13 && !seen.contains(d.takeLast(8)) }.distinct().toList()
    }

    private fun norm(s: String) = s.lowercase().map { if (it.isLetterOrDigit()) it else ' ' }.joinToString("").split(' ').filter { it.isNotEmpty() }.joinToString(" ")
    private fun nameOf(line: String) = line.substringBefore(" | ").replace(Regex("^\\d+\\. "), "").trim()
    /** The first two words of a name: enough to recognise it when the model writes it shorter. */
    private fun start(name: String) = norm(name).split(' ').take(2).joinToString(" ")

    /**
     * Numbers the answer gives to a neighbour: in the job test the three mistakes left were all of this kind (a business without
     * a number got the last number of the list). Each entry stands on its own line, so the page itself says whose number it is.
     * Only said when the text before the number names another entry of the SAME page and not the owner of the number. A page
     * about one business is no list: its parts have headings such as "Menu", and the number under one is that business's own.
     */
    fun misplaced(answer: String, pages: List<String>): List<String> {
        val out = ArrayList<String>(); var from = 0
        for (m in PHONE.findAll(answer)) {
            val d = digits(m.value); if (d.length !in 8..13) continue
            val before = " " + norm(answer.substring(from, m.range.first)) + " "; from = m.range.last + 1
            val on = pages.map { p -> p to p.split('\n').filter { " | " in it } }
                .mapNotNull { (p, lines) -> lines.filter { l -> l.split(" | ").any { digits(it).endsWith(d.takeLast(8)) } }.takeIf { it.isNotEmpty() }?.let { Triple(p.substringBefore('\n'), lines, it) } }
            fun named(n: String) = start(n).isNotBlank() && " " + start(n) + " " in before
            if (on.isEmpty() || on.any { (title, _, own) -> named(title) || own.any { named(nameOf(it)) } }) continue
            val (own, said) = on.firstNotNullOfOrNull { (_, lines, own) ->
                lines.filter { named(nameOf(it)) }.maxByOrNull { before.lastIndexOf(" " + start(nameOf(it)) + " ") }?.let { own[0] to it } } ?: continue
            out.add("${m.value.trim()} belongs to ${nameOf(own)}, not to ${nameOf(said)}")
        }
        return out.distinct()
    }

    /** The answer as the owner gets it, with what the pages say against it. */
    fun checked(answer: String, pages: List<String>): String {
        val bad = notOnAnyPage(answer, pages); val moved = misplaced(answer, pages)
        return numbered(answer.trim()) + (if (moved.isEmpty()) "" else "\n\nCorrection from the page itself: " + moved.joinToString("; ") + ".") +
            (if (bad.isEmpty()) "" else "\n\nCheck these: I did not see " + bad.joinToString(", ") + " on the pages I read.")
    }

    /**
     * A tool call the engine left as text: its parser gives up on an answer of several lines (seen with 0.20.1 on every finish).
     * Gemma writes <|tool_call>call:name{key:<|"|>value<|"|>,other:3}. Null when the text is not such a call.
     */
    fun rawCall(text: String): Pair<String, Map<String, String>>? {
        val m = Regex("<\\|tool_call>\\s*call:([\\w.-]+)\\s*\\{").find(text) ?: return null
        val q = "<|\"|>"; var rest = text.substring(m.range.last + 1).substringBefore("<tool_call|>"); val args = LinkedHashMap<String, String>()
        while (true) {
            val k = Regex("^[\\s,]*(\\w+):").find(rest) ?: break
            rest = rest.substring(k.range.last + 1)
            if (rest.startsWith(q)) { rest = rest.substring(q.length); args[k.groupValues[1]] = rest.substringBefore(q); rest = rest.substringAfter(q, "") }
            else { val v = rest.takeWhile { it != ',' && it != '}' }; args[k.groupValues[1]] = v.trim(); rest = rest.substring(v.length) }
        }
        return m.groupValues[1] to args
    }
}
