package engineer.myapp.gbmobile

import android.content.Context
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.common.model.DownloadConditions
import com.google.mlkit.common.model.RemoteModelManager
import com.google.mlkit.nl.languageid.LanguageIdentification
import com.google.mlkit.nl.languageid.LanguageIdentificationOptions
import com.google.mlkit.nl.translate.TranslateLanguage
import com.google.mlkit.nl.translate.TranslateRemoteModel
import com.google.mlkit.nl.translate.Translation
import com.google.mlkit.nl.translate.Translator
import com.google.mlkit.nl.translate.TranslatorOptions
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * ML KIT ON THE PHONE: language-id and translation, both offline once a language pack is here.
 * Page text never leaves the device; the only network traffic is the one-time download of a
 * language pack from Google's ML Kit servers. Every call here BLOCKS: run it off the main thread.
 */
class TranslateEngine(context: Context) {
    val supported: Set<String> = TranslateLanguage.getAllLanguages().toSet()
    private val models = RemoteModelManager.getInstance()
    private val langId = LanguageIdentification.getClient(
        LanguageIdentificationOptions.Builder().setConfidenceThreshold(0.01f).build())
    private val translators = HashMap<String, Translator>()
    /** Translations already made, per language pair (menus, headers and footers repeat on every page). */
    private val cache = object : LinkedHashMap<String, String>(512, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?) = size > 6000
    }
    @Volatile var joinedOk = 0; @Volatile var joinedFallback = 0

    private fun cacheKey(src: String, tgt: String, s: String) = "$src>$tgt|$s"

    /** The most likely language of [text] and how sure ML Kit is (0..1); null when it cannot tell. */
    fun identify(text: String): Pair<String?, Float> {
        if (text.isBlank()) return null to 0f
        val list = Tasks.await(langId.identifyPossibleLanguages(text.take(4000)), 20, TimeUnit.SECONDS)
        val top = list.maxByOrNull { it.confidence } ?: return null to 0f
        if (top.languageTag == "und") return null to 0f
        return top.languageTag to top.confidence
    }

    /** The language packs on this phone. */
    fun downloaded(): Set<String> = try {
        Tasks.await(models.getDownloadedModels(TranslateRemoteModel::class.java), 20, TimeUnit.SECONDS).map { it.language }.toSet()
    } catch (e: Exception) { emptySet() }

    /** The packs a pair still needs. */
    fun missing(src: String, tgt: String): List<String> { val have = downloaded(); return listOf(src, tgt).distinct().filter { it !in have } }

    /** Download the packs; [wifiOnly] waits for an unmetered network inside ML Kit. */
    fun download(langs: List<String>, wifiOnly: Boolean) {
        val cond = if (wifiOnly) DownloadConditions.Builder().requireWifi().build() else DownloadConditions.Builder().build()
        for (l in langs) Tasks.await(models.download(TranslateRemoteModel.Builder(l).build(), cond), 15, TimeUnit.MINUTES)
    }

    fun delete(lang: String) {
        synchronized(translators) { translators.keys.filter { it.startsWith("$lang>") || it.endsWith(">$lang") }.forEach { translators.remove(it)?.close() } }
        Tasks.await(models.deleteDownloadedModel(TranslateRemoteModel.Builder(lang).build()), 60, TimeUnit.SECONDS)
    }

    private fun translator(src: String, tgt: String): Translator = synchronized(translators) {
        translators.getOrPut("$src>$tgt") {
            Translation.getClient(TranslatorOptions.Builder().setSourceLanguage(src).setTargetLanguage(tgt).build())
        }
    }

    private fun one(t: Translator, text: String): String = Tasks.await(t.translate(text), 60, TimeUnit.SECONDS)

    /** Many texts at once: every ML Kit task is started first, then all are awaited. */
    private fun many(t: Translator, texts: List<String>): List<String> {
        val tasks = texts.map { t.translate(it) }
        return tasks.mapIndexed { i, task -> try { Tasks.await(task, 60, TimeUnit.SECONDS) } catch (e: Exception) { texts[i] } }
    }

    /** A text with line breaks of its own (pre-formatted): line by line, so the breaks stay where they were. */
    private fun lines(t: Translator, text: String): String {
        val ls = text.split('\n')
        val idx = ls.indices.filter { ls[it].isNotBlank() }
        val tr = many(t, idx.map { ls[it].trim() })
        val out = ls.toMutableList()
        idx.forEachIndexed { k, i -> val line = ls[i]; val c = line.trim(); val at = line.indexOf(c); out[i] = line.substring(0, at) + tr[k] + line.substring(at + c.length) }
        return out.joinToString("\n")
    }

    /**
     * Joining texts into one call is only worth it while ML Kit keeps the breaks between them. Measured
     * on the emulator (2026-12-02): it merged single newlines every time. After a few misses with no hit
     * it stops trying, so a page does not pay for a joined call that is thrown away.
     */
    private fun joinWorth() = joinedOk > 0 || joinedFallback < 3

    /**
     * Translate [texts] in order. Repeated texts (menus, footers) are translated once and cached per
     * language pair; texts with line breaks of their own go line by line.
     */
    fun translateAll(src: String, tgt: String, texts: List<String>): List<String> {
        val t = translator(src, tgt)
        val out = arrayOfNulls<String>(texts.size)
        val todo = ArrayList<Int>()
        synchronized(cache) { texts.forEachIndexed { i, s -> val c = cache[cacheKey(src, tgt, s)]; if (c != null) out[i] = c else todo += i } }
        val uniq = todo.map { texts[it] }.distinct()
        val done = HashMap<String, String>()
        val singles = ArrayList<String>()
        for (g in TranslateRules.groups(uniq)) {
            val part = g.map { uniq[it] }
            if (part.size == 1 && part[0].contains('\n')) { done[part[0]] = lines(t, part[0]); continue }
            if (part.size == 1 || !joinWorth()) { singles += part; continue }
            val joined = one(t, part.joinToString("\n\n")).replace(Regex("\n\\s*\n"), "\n")
            val split = TranslateRules.splitJoined(joined, part.size)
            if (split != null) { joinedOk++; part.forEachIndexed { k, s -> done[s] = split[k].trim().ifBlank { s } } }
            else { joinedFallback++; singles += part }
        }
        if (singles.isNotEmpty()) many(t, singles).forEachIndexed { k, r -> done[singles[k]] = r }
        synchronized(cache) { done.forEach { (s, r) -> cache[cacheKey(src, tgt, s)] = r } }
        for (i in todo) out[i] = done[texts[i]] ?: texts[i]
        return out.map { it ?: "" }
    }

    fun close() {
        synchronized(translators) { translators.values.forEach { try { it.close() } catch (_: Exception) {} }; translators.clear() }
        try { langId.close() } catch (_: Exception) {}
    }

    companion object {
        /** "Polish": the app's own language (English) for the page's language. */
        fun englishName(code: String): String = Locale.forLanguageTag(code).getDisplayLanguage(Locale.ENGLISH).ifBlank { code }
        /** "Nederlands": a language in its own words, for the language a page is translated into. */
        fun nativeName(code: String): String {
            val l = Locale.forLanguageTag(code)
            return l.getDisplayLanguage(l).replaceFirstChar { it.titlecase(l) }.ifBlank { englishName(code) }
        }
    }
}

/** The owner's translate choices, kept like the app's other small settings (SharedPreferences). */
class TranslateSettingsStore(context: Context) {
    private val p = context.getSharedPreferences("gb_translate", Context.MODE_PRIVATE)

    fun load(): TranslateSettings = TranslateSettings(
        target = p.getString("target", null)?.ifBlank { null },
        always = p.getStringSet("always", emptySet())!!.toSet(),
        never = p.getStringSet("never", emptySet())!!.toSet(),
        neverSites = p.getStringSet("neverSites", emptySet())!!.toSet(),
        wifiOnly = p.getBoolean("wifiOnly", true),
    )

    fun save(s: TranslateSettings) {
        p.edit()
            .putString("target", s.target ?: "")
            .putStringSet("always", HashSet(s.always))
            .putStringSet("never", HashSet(s.never))
            .putStringSet("neverSites", HashSet(s.neverSites))
            .putBoolean("wifiOnly", s.wifiOnly)
            .apply()
    }
}
