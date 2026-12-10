package engineer.myapp.gbmobile

import android.content.Context
import android.net.ConnectivityManager
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import engineer.myapp.gbmobile.ui.TranslateActions
import engineer.myapp.gbmobile.ui.TranslateBarUi
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** One tab's translation: what the page is in, what it is being translated to, and how far it got. */
class TabTranslation {
    @Volatile var gen = 0                    // bumps on every new document; work for an older one stops
    @Volatile var key = PageTranslator.newKey()   // the page script's private name in THIS document
    @Volatile var web: WebView? = null
    @Volatile var url = ""
    /** "" (nothing to show) | offer | unsure | same | wifi | download | translating | translated | error */
    @Volatile var phase = ""
    @Volatile var source: String? = null
    @Volatile var sure = false
    @Volatile var target = "en"
    /** The language this tab last translated from: the next page in it is translated without asking. */
    @Volatile var stickyFrom: String? = null
    @Volatile var hidden = false             // the bar was closed; the page stays as it is
    @Volatile var progress = -1
    @Volatile var message = ""
    @Volatile var packMb = 0
    @Volatile var passRunning = false
    @Volatile var pollGen = -1
}

/**
 * WHOLE-PAGE TRANSLATION FOR THE PERSON'S OWN TABS (never the cluster's ServiceBrowser).
 *
 * After a page loads (and after an SPA navigation) a sample of its text goes to ML Kit language-id;
 * when the page is in another language than the target the bar offers translation (or translates
 * straight away for an "always" language). The page's text nodes are read and written through
 * translate.js with evaluateJavascript only: there is no JavaScript interface a page could call.
 */
class PageTranslator(
    private val ctx: Context,
    private val bar: TranslateBarUi,
    private val isActive: (TabTranslation) -> Boolean,
    private val log: (String) -> Unit,
) {
    companion object {
        private val rnd = SecureRandom()
        fun newKey(): String = "__gbtr_" + ByteArray(9).also { rnd.nextBytes(it) }.joinToString("") { "%02x".format(it) }
        private const val NOJS = "__gbtr_none__"
        private const val MAX_ITEMS = 2500
        private const val MAX_TEXT = 6000
    }

    private val main = Handler(Looper.getMainLooper())
    private val detectExec = Executors.newSingleThreadExecutor()
    private val passExec = Executors.newSingleThreadExecutor()
    private val store = TranslateSettingsStore(ctx)
    @Volatile private var settings = store.load()
    private val engine by lazy { TranslateEngine(ctx) }
    private val supported: Set<String> by lazy { engine.supported }
    private val js: String by lazy { try { ctx.assets.open("translate.js").bufferedReader().use { it.readText() } } catch (e: Exception) { "" } }

    private fun deviceLang(): String? = Locale.getDefault().language
    private fun currentTarget() = TranslateRules.targetFor(settings, deviceLang(), supported)

    // ---- the page side -----------------------------------------------------------------------------

    /** Evaluate on the main thread and wait (from a worker). Null when the page did not answer. */
    private fun evalSync(w: WebView, script: String, ms: Long = 15_000): String? {
        val latch = CountDownLatch(1); var out: String? = null
        main.post { try { w.evaluateJavascript(script) { out = it; latch.countDown() } } catch (e: Exception) { latch.countDown() } }
        latch.await(ms, TimeUnit.MILLISECONDS)
        return out
    }

    /** Decode evaluateJavascript's JSON-encoded return value into a string (or null). */
    private fun decode(raw: String?): String? = try { if (raw == null || raw == "null") null else JSONArray("[$raw]").opt(0)?.toString() } catch (e: Exception) { null }

    /** Call window[key].<expr> in the tab's page, installing translate.js there first if the document has none. */
    private fun call(tr: TabTranslation, w: WebView, expr: String): String? {
        val k = JSONObject.quote(tr.key)
        val direct = "(function(){var a=window[$k];if(!a)return '$NOJS';return a.$expr;})()"
        val r = decode(evalSync(w, direct))
        if (r != NOJS) return r
        if (js.isBlank()) return null
        return decode(evalSync(w, "($js)($k);(function(){var a=window[$k];return a?a.$expr:null;})()"))
    }

    // ---- page lifecycle (main thread) ---------------------------------------------------------------

    fun onPageStarted(tr: TabTranslation, w: WebView, url: String?) {
        tr.gen++; tr.key = newKey(); tr.web = w; tr.url = url ?: ""
        tr.phase = ""; tr.progress = -1; tr.hidden = false
        publish(tr)
    }

    fun onPageFinished(tr: TabTranslation, w: WebView, url: String?) {
        tr.web = w; tr.url = url ?: tr.url
        if (!TranslateRules.isWebPage(tr.url) || tr.phase.isNotBlank()) return
        val gen = tr.gen
        main.postDelayed({ if (tr.gen == gen && tr.phase.isBlank()) detect(tr, manual = false) }, 900)
    }

    /** pushState / replaceState / hash: a new "page" without a new document. */
    fun onSpaNavigation(tr: TabTranslation, w: WebView, url: String?) {
        val u = url ?: return
        if (u == tr.url || !TranslateRules.isWebPage(u)) return
        tr.url = u; tr.web = w
        if (tr.phase == "translated" || tr.phase == "translating") { publish(tr); return }   // the observer translates what the app adds
        tr.phase = ""; tr.hidden = false; publish(tr)
        val gen = tr.gen
        main.postDelayed({ if (tr.gen == gen && tr.phase.isBlank() && tr.url == u) detect(tr, manual = false) }, 1500)
    }

    /** The menu's "Translate page": translate now if the language is known, otherwise ask for it. */
    fun translatePage(tr: TabTranslation) {
        tr.hidden = false
        when (tr.phase) {
            "translated", "translating", "download" -> { publish(tr); return }
            "offer" -> { start(tr, tr.source ?: return, currentTarget()); return }
        }
        if (!TranslateRules.isWebPage(tr.url)) { tr.phase = "error"; tr.message = "Only web pages can be translated."; publish(tr); return }
        detect(tr, manual = true)
    }

    // ---- detection ----------------------------------------------------------------------------------

    private fun detect(tr: TabTranslation, manual: Boolean) {
        val w = tr.web ?: return
        val gen = tr.gen
        detectExec.execute {
            try {
                val raw = call(tr, w, "sample(2000)") ?: return@execute
                if (tr.gen != gen) return@execute
                val o = JSONObject(raw)
                if (o.optBoolean("on")) return@execute
                val text = o.optString("text")
                val (ml, conf) = if (text.length >= 8) engine.identify(text) else (null to 0f)
                val d = TranslateRules.resolve(ml, conf, o.optString("lang"), supported)
                val target = currentTarget()
                val site = TranslateRules.siteKey(tr.url)
                val decision = TranslateRules.decide(d, target, site, settings, tr.stickyFrom, o.optBoolean("no"))
                log("🌐 page language: ${d.lang ?: "?"} (ml=$ml ${"%.2f".format(conf)}, lang=\"${o.optString("lang")}\") → $decision")
                main.post {
                    if (tr.gen != gen) return@post
                    tr.source = d.lang; tr.sure = d.sure; tr.target = target
                    if (manual) {
                        when {
                            d.lang != null && d.lang != target -> start(tr, d.lang, target)
                            d.lang == target -> { tr.phase = "same"; publish(tr) }
                            else -> { tr.phase = "unsure"; publish(tr) }
                        }
                    } else when (decision) {
                        TranslateRules.Decision.AUTO -> start(tr, d.lang!!, target)
                        TranslateRules.Decision.OFFER -> { tr.phase = "offer"; publish(tr) }
                        else -> {}
                    }
                }
            } catch (e: Exception) {
                log("! translate detect: ${e.message}")
                if (manual) main.post { if (tr.gen == gen) { tr.phase = "unsure"; publish(tr) } }
            }
        }
    }

    // ---- translation --------------------------------------------------------------------------------

    private fun metered(): Boolean = try {
        (ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).isActiveNetworkMetered
    } catch (e: Exception) { true }

    /** Translate the tab's page from [src] to [tgt]: download what is missing, then pass after pass. */
    fun start(tr: TabTranslation, src: String, tgt: String, allowMetered: Boolean = false) {
        val w = tr.web ?: return
        val gen = tr.gen
        tr.source = src; tr.target = tgt; tr.hidden = false
        if (src == tgt) { tr.phase = "same"; publish(tr); return }
        tr.phase = "translating"; tr.progress = 0; publish(tr)
        passExec.execute {
            try {
                val missing = engine.missing(src, tgt)
                if (missing.isNotEmpty()) {
                    val mb = missing.size * TranslateRules.PACK_MB
                    if (settings.wifiOnly && !allowMetered && metered()) {
                        main.post { if (tr.gen == gen) { tr.phase = "wifi"; tr.packMb = mb; publish(tr) } }
                        return@execute
                    }
                    main.post { if (tr.gen == gen) { tr.phase = "download"; tr.packMb = mb; publish(tr) } }
                    val t0 = System.currentTimeMillis()
                    engine.download(missing, wifiOnly = settings.wifiOnly && !allowMetered)
                    log("🌐 language pack(s) ${missing.joinToString()} downloaded in ${(System.currentTimeMillis() - t0) / 1000}s")
                    main.post { refreshModels() }
                }
                if (tr.gen != gen) return@execute
                main.post { if (tr.gen == gen) { tr.phase = "translating"; tr.progress = 0; publish(tr) } }
                call(tr, w, "start()")
                val t0 = System.currentTimeMillis()
                val chars = pass(tr, w, gen, src, tgt, progress = true)
                log("🌐 translated $src→$tgt: $chars chars in ${System.currentTimeMillis() - t0} ms (joined ${engine.joinedOk}, one-by-one ${engine.joinedFallback})")
                main.post {
                    if (tr.gen != gen || tr.phase != "translating") return@post
                    tr.phase = "translated"; tr.progress = 100; tr.stickyFrom = src; publish(tr); poll(tr, gen)
                }
            } catch (e: Exception) {
                log("! translate: ${e.javaClass.simpleName}: ${e.message}")
                val packs = try { engine.missing(src, tgt).isNotEmpty() } catch (_: Exception) { false }
                main.post {
                    if (tr.gen != gen) return@post
                    tr.phase = "error"
                    tr.message = if (packs) "Couldn't download the ${TranslateEngine.englishName(src)} ↔ ${TranslateEngine.englishName(tgt)} language pack. Check the connection and retry."
                        else "Couldn't translate this page (${e.javaClass.simpleName})."
                    publish(tr)
                }
            }
        }
    }

    /** Collect → translate → write back, until the page has nothing left. Runs on passExec. */
    private fun pass(tr: TabTranslation, w: WebView, gen: Int, src: String, tgt: String, progress: Boolean): Int {
        var done = 0
        tr.passRunning = true
        try {
            while (tr.gen == gen && (tr.phase == "translating" || tr.phase == "translated")) {
                val raw = call(tr, w, "collect(${TranslateRules.BATCH_CHARS})") ?: break
                val o = JSONObject(raw)
                val arr = o.optJSONArray("items") ?: break
                if (arr.length() == 0) break
                // Only what the page handed out for this collect, bounded: ids are ints, texts are strings.
                val ids = ArrayList<Int>(); val texts = ArrayList<String>()
                for (i in 0 until minOf(arr.length(), MAX_ITEMS)) {
                    val it = arr.optJSONObject(i) ?: continue
                    val id = it.optInt("i", -1); val t = it.optString("t", "")
                    if (id <= 0 || t.isBlank() || t.length > MAX_TEXT) continue
                    ids += id; texts += t
                }
                if (ids.isEmpty()) break
                val out = engine.translateAll(src, tgt, texts)
                if (tr.gen != gen) break
                val back = JSONArray()
                for (k in ids.indices) back.put(JSONObject().put("i", ids[k]).put("t", out[k]))
                call(tr, w, "apply($back)")
                done += texts.sumOf { it.length }
                if (progress) {
                    val pct = TranslateRules.percent(done, o.optInt("left", 0))
                    main.post { if (tr.gen == gen && tr.phase == "translating") { tr.progress = pct; publish(tr) } }
                }
            }
        } finally { tr.passRunning = false }
        return done
    }

    /** While a page stays translated: every 1.5 s, translate what the page added (infinite scroll, comments). */
    private fun poll(tr: TabTranslation, gen: Int) {
        if (tr.pollGen == gen) return
        tr.pollGen = gen
        val tick = object : Runnable {
            override fun run() {
                val w = tr.web
                if (tr.gen != gen || tr.pollGen != gen || tr.phase != "translated" || w == null) { if (tr.pollGen == gen) tr.pollGen = -1; return }
                if (!tr.passRunning) {
                    val k = JSONObject.quote(tr.key)
                    try {
                        w.evaluateJavascript("(function(){var a=window[$k];return !!(a&&a.dirty());})()") { r ->
                            if (r == "true" && tr.gen == gen && tr.phase == "translated" && !tr.passRunning) {
                                val src = tr.source ?: return@evaluateJavascript
                                tr.passRunning = true
                                passExec.execute { try { pass(tr, w, gen, src, tr.target, progress = false) } catch (e: Exception) { tr.passRunning = false } }
                            }
                        }
                    } catch (e: Exception) {}
                }
                main.postDelayed(this, 1500)
            }
        }
        main.postDelayed(tick, 1500)
    }

    // ---- bar actions --------------------------------------------------------------------------------

    fun showOriginal(tr: TabTranslation) {
        val w = tr.web ?: return
        tr.stickyFrom = null
        tr.phase = "offer"; tr.progress = -1; publish(tr)
        detectExec.execute { call(tr, w, "restore()") }
    }

    fun dismiss(tr: TabTranslation) {
        tr.hidden = true
        if (tr.phase != "translated" && tr.phase != "translating" && tr.phase != "download") tr.phase = ""
        publish(tr)
    }

    private fun save(s: TranslateSettings) { settings = s; store.save(s); publishSettings() }

    fun setAlways(tr: TabTranslation, on: Boolean) {
        val lang = tr.source ?: return
        save(TranslateRules.withAlways(settings, lang, on))
        if (on && tr.phase in setOf("offer", "unsure", "error", "")) start(tr, lang, currentTarget()) else publish(tr)
    }

    fun setNever(tr: TabTranslation, on: Boolean) {
        val lang = tr.source ?: return
        save(TranslateRules.withNever(settings, lang, on))
        if (on) { if (tr.phase == "translated" || tr.phase == "translating") showOriginal(tr); tr.stickyFrom = null; tr.phase = ""; }
        publish(tr)
    }

    fun setNeverSite(tr: TabTranslation, on: Boolean) {
        val site = TranslateRules.siteKey(tr.url) ?: return
        save(TranslateRules.withNeverSite(settings, site, on))
        if (on) { if (tr.phase == "translated" || tr.phase == "translating") showOriginal(tr); tr.stickyFrom = null; tr.phase = "" }
        publish(tr)
    }

    /** The bar's "Translate to…": becomes the default too (one target, changeable here and in Settings). */
    fun pickTarget(tr: TabTranslation, code: String) {
        save(settings.copy(target = code))
        retranslate(tr, tr.source, code)
    }

    fun pickSource(tr: TabTranslation, code: String) {
        tr.sure = true
        retranslate(tr, code, currentTarget())
    }

    private fun retranslate(tr: TabTranslation, src: String?, tgt: String) {
        tr.target = tgt
        val w = tr.web
        if (src == null) { tr.phase = "unsure"; publish(tr); return }
        if (w != null && (tr.phase == "translated" || tr.phase == "translating")) {
            tr.gen++        // stop the old pass; the document is the same, so the key stays
            tr.phase = "translating"; publish(tr)
            detectExec.execute { call(tr, w, "restore()"); main.post { start(tr, src, tgt) } }
        } else start(tr, src, tgt)
    }

    fun downloadNow(tr: TabTranslation) { start(tr, tr.source ?: return, tr.target, allowMetered = true) }

    fun actionsFor(active: () -> TabTranslation?): TranslateActions = TranslateActions(
        onTranslate = { active()?.let { tr -> val s = tr.source; if (s != null) start(tr, s, currentTarget()) else translatePage(tr) } },
        onShowOriginal = { active()?.let { showOriginal(it) } },
        onDismiss = { active()?.let { dismiss(it) } },
        onDownloadNow = { active()?.let { downloadNow(it) } },
        onAlways = { on -> active()?.let { setAlways(it, on) } },
        onNever = { on -> active()?.let { setNever(it, on) } },
        onNeverSite = { on -> active()?.let { setNeverSite(it, on) } },
        onPickTarget = { c -> active()?.let { pickTarget(it, c) } },
        onPickSource = { c -> active()?.let { pickSource(it, c) } },
        onSetDefaultTarget = { c -> save(settings.copy(target = c)) },
        onRemoveAlways = { l -> save(TranslateRules.withAlways(settings, l, false)) },
        onRemoveNever = { l -> save(TranslateRules.withNever(settings, l, false)) },
        onRemoveSite = { s -> save(TranslateRules.withNeverSite(settings, s, false)) },
        onSetWifiOnly = { on -> save(settings.copy(wifiOnly = on)) },
        onLoadModels = { refreshModels() },
        onDeleteModel = { l -> bar.modelsNote.value = "Deleting…"; detectExec.execute {
            val note = try { engine.delete(l); "" } catch (e: Exception) { "Couldn't delete: ${e.message}" }
            main.post { refreshModels(note) } } },
    )

    // ---- publishing to the Compose bar --------------------------------------------------------------

    /** Show [tr] in the bar when it is the visible tab's. */
    fun publish(tr: TabTranslation) {
        if (Looper.myLooper() != Looper.getMainLooper()) { main.post { publish(tr) }; return }
        if (!isActive(tr)) return
        if (bar.languages.value.isEmpty()) publishSettings()
        val show = !tr.hidden && TranslateRules.isWebPage(tr.url)
        bar.phase.value = if (show) tr.phase else ""
        bar.source.value = tr.source
        bar.target.value = if (tr.phase.isBlank() || tr.phase == "offer" || tr.phase == "unsure" || tr.phase == "same") currentTarget() else tr.target
        bar.site.value = TranslateRules.siteKey(tr.url)
        bar.progress.value = tr.progress
        bar.message.value = tr.message
        bar.packMb.value = tr.packMb
        bar.alwaysOn.value = tr.source != null && tr.source in settings.always
        bar.neverOn.value = tr.source != null && tr.source in settings.never
        bar.neverSiteOn.value = bar.site.value != null && bar.site.value in settings.neverSites
    }

    fun publishSettings() {
        if (bar.languages.value.isEmpty()) bar.languages.value = supported
            .map { Triple(it, TranslateEngine.englishName(it), TranslateEngine.nativeName(it)) }.sortedBy { it.second }
        val s = settings
        bar.defaultTarget.value = s.target
        bar.deviceTarget.value = TranslateRules.targetFor(TranslateSettings(), deviceLang(), supported)
        bar.always.value = s.always.sorted(); bar.never.value = s.never.sorted(); bar.neverSites.value = s.neverSites.sorted()
        bar.wifiOnly.value = s.wifiOnly
    }

    fun refreshModels(note: String = "") {
        publishSettings()
        detectExec.execute {
            val m = engine.downloaded().sortedBy { TranslateEngine.englishName(it) }
            main.post { bar.models.value = m; bar.modelsNote.value = note }
        }
    }

    fun close() { try { engine.close() } catch (_: Exception) {}; detectExec.shutdownNow(); passExec.shutdownNow() }
}
