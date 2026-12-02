package engineer.myapp.gbmobile

/**
 * WHOLE-PAGE TRANSLATION, THE PARTS THAT ARE ONLY RULES (owner 2026-12-02: on the phone, with ML Kit).
 *
 * Nothing here touches Android, ML Kit or a WebView, so every decision the translate bar makes can be
 * tested on the JVM: which language a page is in, whether to offer, translate by itself or stay quiet,
 * how a page's text is cut into pieces the translator takes, and what a site is called in the lists.
 */

/** What the owner chose, as plain data (read from [TranslateSettingsStore]). */
data class TranslateSettings(
    /** The language pages are translated into; null = the device's language. */
    val target: String? = null,
    val always: Set<String> = emptySet(),
    val never: Set<String> = emptySet(),
    val neverSites: Set<String> = emptySet(),
    val wifiOnly: Boolean = true,
)

object TranslateRules {
    /** Below this, ML Kit's guess is not trusted on its own. */
    const val CONFIDENT = 0.6f
    /** One piece handed to the page bridge and translated in one go. */
    const val BATCH_CHARS = 3000

    /** ML Kit language-id and Android speak slightly different codes; translation wants the bare language. */
    fun normalize(code: String?): String? {
        if (code.isNullOrBlank()) return null
        val base = code.trim().replace('_', '-').substringBefore('-').lowercase()
        if (base.isBlank() || base == "und") return null
        return when (base) {
            "iw" -> "he"      // old Android codes
            "in" -> "id"
            "ji" -> "yi"
            "nb", "nn" -> "no"
            "fil" -> "tl"
            else -> base
        }
    }

    /** The language a page is translated into: the chosen one, else the device's, else English. */
    fun targetFor(s: TranslateSettings, deviceLang: String?, supported: Set<String>): String {
        normalize(s.target)?.takeIf { it in supported }?.let { return it }
        normalize(deviceLang)?.takeIf { it in supported }?.let { return it }
        return "en"
    }

    /** A site as the lists name it: the host without "www." and without a port. */
    fun siteKey(url: String?): String? {
        if (url.isNullOrBlank()) return null
        val m = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://([^/?#]+)").find(url.trim()) ?: return null
        val host = m.groupValues[1].substringAfterLast('@').substringBefore(':').lowercase().removePrefix("www.")
        return host.ifBlank { null }
    }

    /** Only real web pages are translated (not the new-tab page, files or data). */
    fun isWebPage(url: String?): Boolean = url != null && (url.startsWith("http://") || url.startsWith("https://"))

    /** The page's language: ML Kit when it is sure; the page's own lang attribute when ML Kit is not. */
    data class Detected(val lang: String?, val sure: Boolean)

    fun resolve(mlLang: String?, mlConfidence: Float, htmlLang: String?, supported: Set<String>): Detected {
        val ml = normalize(mlLang)?.takeIf { it in supported }
        val html = normalize(htmlLang)?.takeIf { it in supported }
        if (ml != null && mlConfidence >= CONFIDENT) return Detected(ml, true)
        // Unsure, but the page says the same: good enough.
        if (ml != null && html != null && ml == html) return Detected(ml, true)
        if (ml != null) return Detected(ml, false)
        if (html != null) return Detected(html, false)
        return Detected(null, false)
    }

    enum class Decision { OFFER, AUTO, SAME, NEVER_LANG, NEVER_SITE, UNSURE, PAGE_SAYS_NO }

    /**
     * What happens when a page has loaded. [stickyFrom] is the language this TAB was last translated
     * from: like Chrome, the next page in that language is translated without asking again.
     */
    fun decide(d: Detected, target: String, site: String?, s: TranslateSettings, stickyFrom: String? = null, pageSaysNo: Boolean = false): Decision {
        val lang = d.lang ?: return Decision.UNSURE
        if (lang == target) return Decision.SAME
        if (site != null && site in s.neverSites) return Decision.NEVER_SITE
        if (lang in s.never) return Decision.NEVER_LANG
        if (pageSaysNo) return Decision.PAGE_SAYS_NO
        if (!d.sure) return Decision.UNSURE
        if (lang in s.always || lang == stickyFrom) return Decision.AUTO
        return Decision.OFFER
    }

    /** Whether a bar shows for a decision on its own (a manual "Translate page" always shows one). */
    fun showsBar(d: Decision): Boolean = d == Decision.OFFER || d == Decision.AUTO

    /** Setting "Always translate X" removes X from "Never", and the other way round. */
    fun withAlways(s: TranslateSettings, lang: String, on: Boolean): TranslateSettings =
        if (on) s.copy(always = s.always + lang, never = s.never - lang) else s.copy(always = s.always - lang)

    fun withNever(s: TranslateSettings, lang: String, on: Boolean): TranslateSettings =
        if (on) s.copy(never = s.never + lang, always = s.always - lang) else s.copy(never = s.never - lang)

    fun withNeverSite(s: TranslateSettings, site: String, on: Boolean): TranslateSettings =
        if (on) s.copy(neverSites = s.neverSites + site) else s.copy(neverSites = s.neverSites - site)

    /**
     * Cut texts into groups the translator takes in one call: each group's texts joined by a newline
     * stay under [maxChars]. A text that has a newline of its own (pre-formatted) is always alone, so a
     * joined result can be split back by lines; an over-long text is alone too.
     */
    fun groups(texts: List<String>, maxChars: Int = 1000): List<List<Int>> {
        val out = mutableListOf<List<Int>>()
        var cur = mutableListOf<Int>(); var len = 0
        fun flush() { if (cur.isNotEmpty()) { out += cur; cur = mutableListOf(); len = 0 } }
        texts.forEachIndexed { i, t ->
            if (t.contains('\n') || t.length >= maxChars) { flush(); out += listOf(i); return@forEachIndexed }
            if (len + t.length + 1 > maxChars) flush()
            cur += i; len += t.length + 1
        }
        flush()
        return out
    }

    /** A joined translation split back; null when the translator merged or split lines (then one by one). */
    fun splitJoined(translated: String, expected: Int): List<String>? {
        val parts = translated.split('\n')
        return if (parts.size == expected) parts else null
    }

    /** Progress of a page, 0..100, from the characters done and the characters the page says are left. */
    fun percent(doneChars: Int, leftChars: Int): Int {
        val total = doneChars + leftChars
        if (total <= 0) return 100
        return (doneChars * 100L / total).toInt().coerceIn(0, 100)
    }

    /** Approximate size of one ML Kit translation language pack (Google documents ~30 MB). */
    const val PACK_MB = 30
}
