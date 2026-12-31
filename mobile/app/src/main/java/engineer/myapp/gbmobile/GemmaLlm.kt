package engineer.myapp.gbmobile

import android.content.Context
import engineer.myapp.gb.litertlm.GemmaEngine
import engineer.myapp.gb.shared.GemmaSteps

/**
 * Gemma 4 on the phone, on the graphics chip when that works. A graphics driver that cannot run the model may take the whole
 * app down instead of reporting an error, so "trying" is written before the first load and removed after the first answer: an
 * app that finds it there again goes to the processor and stays there for this model file.
 */
class GemmaLlm(private val ctx: Context, private val modelPath: String, private val trace: (String) -> Unit = {}) : Llm, AutoCloseable {
    private var engine: GemmaEngine? = null
    private val sp get() = ctx.getSharedPreferences("gemma_backend", Context.MODE_PRIVATE)
    private val key = java.io.File(modelPath).let { it.name + ":" + it.length() }
    val backend: String get() = engine?.backend ?: ""

    @Synchronized fun ensure(): GemmaEngine {
        engine?.let { return it }
        val mb = java.io.File(modelPath).length() / 1_000_000
        val info = android.app.ActivityManager.MemoryInfo().also { (ctx.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager).getMemoryInfo(it) }
        GemmaSteps.tooSmall(mb, info.totalMem / 1_000_000)?.let { throw IllegalStateException(it) }
        if (sp.getString(key, "") == "trying") sp.edit().putString(key, "cpu").commit()
        if (sp.getString(key, "") != "cpu") {
            if (sp.getString(key, "") != "gpu") sp.edit().putString(key, "trying").commit()
            trace("loading the model on the graphics chip ($mb MB)")
            try { return GemmaEngine.load(modelPath, true, GemmaSteps.WINDOW, ctx.cacheDir.path).also { engine = it; trace("model loaded on the graphics chip") } }
            catch (e: Throwable) { trace("the graphics chip cannot run it: ${e.message?.take(200)}"); sp.edit().putString(key, "cpu").commit() }
        }
        trace("loading the model on the processor ($mb MB)")
        return GemmaEngine.load(modelPath, false, GemmaSteps.WINDOW, ctx.cacheDir.path).also { engine = it; trace("model loaded on the processor") }
    }

    /** The first answer came: this backend works. */
    fun worked() { if (backend == "GPU" && sp.getString(key, "") == "trying") sp.edit().putString(key, "gpu").apply() }

    /** One question, one answer, no tools (the older agent chat). */
    override fun chat(system: String, user: String): String = try {
        ensure().chat(system, emptyList(), GemmaSteps.ANSWER).use { c -> c.say(user).text.also { worked() } }
    } catch (e: Exception) { throw RuntimeException("on-device model error: " + e.message) }

    override fun close() { try { engine?.close() } catch (e: Exception) {}; engine = null }
}
