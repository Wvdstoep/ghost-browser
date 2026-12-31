package engineer.myapp.gbmobile

import android.content.Context
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/** A few on-device models the user can pick by device strength, and a downloader with progress.
 *  [family] selects the chat template LocalLlm wraps prompts in ("chatml" for Qwen, "gemma" for Gemma).
 *  Defaults are UNGATED (Apache-2.0) so they download with no token; Gemma stays available for anyone
 *  who supplies a free Hugging Face token after accepting Google's licence. */
object ModelCatalog {
    /** [maxTokens]: prompt + answer the file's KV cache holds (the trained file holds 1280). [trained]: it speaks
     *  the hub's student protocol (StudentPrompt), not AgentCore's. */
    data class Model(val id: String, val label: String, val sizeMb: Int, val url: String, val note: String, val family: String = "chatml", val gated: Boolean = false,
                     val maxTokens: Int = 1024, val trained: Boolean = false)
    val models = listOf(
        Model(
            "gemma4-e2b", "Gemma 4 · E2B — best, does real jobs · no token · ~2.5 GB", 2482,
            "https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm",
            "The strongest model for this phone (8 GB+ RAM). Slower to answer than the small ones, but it finishes jobs.", "gemma4"
        ),
        Model(
            "gemma4-e4b", "Gemma 4 · E4B — most accurate, slower · no token · ~3.5 GB", 3486,
            "https://huggingface.co/litert-community/gemma-4-E4B-it-litert-lm/resolve/main/gemma-4-E4B-it.litertlm",
            "Fewer mistakes than E2B and about half the speed. For phones with 12 GB of memory.", "gemma4"
        ),
        Model(
            "gb-agent", "Ghost Browser agent — trained · no token · ~520 MB", 522,
            "https://my-app.engineer/download/ghost-browser/model/gb-agent.task",
            "The agent brain, trained on real Ghost Browser sessions. The best pick for running the agent on your phone. No login needed.", "chatml",
            maxTokens = 1280, trained = true
        ),
        Model(
            "qwen-0_5b", "Qwen 2.5 · 0.5B — fast · no token · ~550 MB", 547,
            "https://huggingface.co/litert-community/Qwen2.5-0.5B-Instruct/resolve/main/Qwen2.5-0.5B-Instruct_multi-prefill-seq_q8_ekv1280.task",
            "Runs on most modern phones (4 GB+ RAM). No login needed.", "chatml"
        ),
        Model(
            "qwen-1_5b", "Qwen 2.5 · 1.5B — stronger · no token · ~1.6 GB", 1600,
            "https://huggingface.co/litert-community/Qwen2.5-1.5B-Instruct/resolve/main/Qwen2.5-1.5B-Instruct_multi-prefill-seq_q8_ekv1280.task",
            "For strong phones (6 GB+ RAM). Slower but sharper. No login needed.", "chatml"
        ),
        Model(
            "gemma3-1b", "Gemma 3 · 1B — needs free HF token · ~550 MB", 555,
            "https://huggingface.co/litert-community/Gemma3-1B-IT/resolve/main/Gemma3-1B-IT_multi-prefill-seq_q4_ekv1280.task",
            "Google Gemma: accept the licence on huggingface.co once, then paste a HF read token above.", "gemma", true
        ),
        Model(
            "custom", "Custom — paste a .task URL below", 0, "",
            "Any MediaPipe LLM .task URL. Assumes a ChatML-style model (Qwen/most); Gemma files use the Gemma option.", "chatml"
        )
    )
    fun byId(id: String) = models.firstOrNull { it.id == id } ?: models.first()
}

class ModelManager(private val ctx: Context) {
    fun file(id: String): File = File(ctx.filesDir, "models/$id." + if (ModelCatalog.byId(id).family == "gemma4") "litertlm" else "task")
    fun isReady(id: String): Boolean = file(id).let { it.exists() && it.length() > 10_000_000 }
    fun path(id: String): String = file(id).absolutePath

    /** Download [url] into this model's file, reporting 0..100 progress. Runs on a background thread. A dropped connection goes
     *  on where it stopped, also after the app was closed: the .part file is kept with the address it came from. */
    fun download(id: String, url: String, sizeMb: Int, token: String?, onProgress: (Int) -> Unit, onDone: (Boolean, String) -> Unit) {
        Thread {
            try {
                if (url.isBlank()) { onDone(false, "no URL — pick a model or paste a .task URL"); return@Thread }
                val out = file(id); out.parentFile?.mkdirs()
                val tmp = File(out.parentFile, out.name + ".part"); val from = File(out.parentFile, out.name + ".part.url")
                if (!tmp.exists() || !from.exists() || from.readText() != url) { tmp.delete(); from.writeText(url) }
                val need = sizeMb * 1_000_000L - tmp.length()
                if (out.parentFile!!.usableSpace < need + 300_000_000L) { onDone(false, "not enough free space: this model needs ${sizeMb} MB"); return@Thread }
                var total = -1L; var drops = 0
                while (total < 0 || tmp.length() < total) {
                    val had = tmp.length()
                    try {
                        val conn = URL(url).openConnection() as HttpURLConnection
                        conn.instanceFollowRedirects = true
                        conn.connectTimeout = 20000; conn.readTimeout = 60000
                        if (had > 0) conn.setRequestProperty("Range", "bytes=$had-")
                        if (!token.isNullOrBlank()) conn.setRequestProperty("Authorization", "Bearer " + token.trim())
                        val code = conn.responseCode
                        if (code == 416) { tmp.delete(); if (++drops > 8) { onDone(false, "HTTP 416"); return@Thread }; continue }
                        if (code !in 200..299) { onDone(false, "HTTP $code — model may be license-gated; add a token or use a Custom URL"); return@Thread }
                        val append = code == 206 && had > 0
                        total = resumeTotal(code, had, conn.contentLengthLong, conn.getHeaderField("Content-Range"))
                        val shown = if (total > 0) total else sizeMb.toLong() * 1024 * 1024
                        conn.inputStream.use { ins ->
                            java.io.FileOutputStream(tmp, append).use { os ->
                                val buf = ByteArray(1 shl 16); var read = if (append) had else 0L; var n: Int
                                while (ins.read(buf).also { n = it } >= 0) {
                                    os.write(buf, 0, n); read += n
                                    onProgress(((read * 100) / shown).toInt().coerceIn(0, 100))
                                }
                            }
                        }
                        if (total <= 0) break   // the server never said how long it is: the end of the stream is the end
                    } catch (e: java.io.IOException) {
                        if (tmp.length() > had) drops = 0
                        if (++drops > 8) { onDone(false, "the connection keeps dropping (${e.message}). Press Download again: it goes on where it stopped"); return@Thread }
                        Thread.sleep(3000L * drops)
                    }
                }
                if (tmp.length() < 10_000_000) { tmp.delete(); onDone(false, "downloaded file too small (${tmp.length()} bytes) — wrong URL?"); return@Thread }
                if (out.exists()) out.delete()
                if (!tmp.renameTo(out)) { onDone(false, "could not store the model"); return@Thread }
                from.delete()
                onDone(true, "ready")
            } catch (e: Exception) { onDone(false, e.message ?: "download failed") }
        }.start()
    }
}

/** The full size of a file being downloaded in pieces, or -1 when the server does not say. */
internal fun resumeTotal(code: Int, had: Long, length: Long, range: String?): Long =
    if (code == 206) range?.substringAfterLast('/')?.trim()?.toLongOrNull() ?: (if (length > 0) had + length else -1L) else if (length > 0) length else -1L
