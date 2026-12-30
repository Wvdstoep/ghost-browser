package engineer.myapp.gbmobile

import android.content.Context
import com.google.mediapipe.tasks.genai.llminference.LlmInference
import com.google.mediapipe.tasks.genai.llminference.LlmInference.LlmInferenceOptions
import com.google.mediapipe.tasks.genai.llminference.LlmInferenceSession
import com.google.mediapipe.tasks.genai.llminference.LlmInferenceSession.LlmInferenceSessionOptions

/** On-device brain: runs a small LLM on the phone via MediaPipe LLM Inference — no key, no network.
 *  [family] picks the chat template ("chatml" for Qwen and most open models, "gemma" for Gemma).
 *  [maxTokens] is prompt + answer and must stay BELOW the file's KV cache: MediaPipe aborts (SIGABRT, no exception)
 *  while loading when it equals it (1280 on a 1280 file in app 1.34, 4096 on a 4096 file in 1.32). 1024 on the
 *  1280-cache files, trained or stock.
 *  [greedy] decodes with top-k 1, the way the trained model was judged: MediaPipe's default samples (top-k 40,
 *  temperature 0.8), and for a model whose whole answer is one tool call a sampled token can derail the step. */
class LocalLlm(
    private val ctx: Context,
    private val modelPath: String,
    private val family: String = "chatml",
    private val maxTokens: Int = 1024,
    private val greedy: Boolean = false,
    /** Breadcrumbs before each risky step (LlmCrashReport): a native crash in MediaPipe leaves no other trace. */
    private val trace: (String) -> Unit = {},
) : Llm {
    @Volatile private var engine: LlmInference? = null

    private fun ensure(): LlmInference {
        engine?.let { return it }
        trace("loading the model (maxTokens=$maxTokens, ${java.io.File(modelPath).length() / 1_000_000} MB)")
        val opts = LlmInferenceOptions.builder()
            .setModelPath(modelPath)
            .setMaxTokens(maxTokens)
            .build()
        val e = LlmInference.createFromOptions(ctx, opts)
        engine = e
        trace("model loaded")
        return e
    }

    override fun chat(system: String, user: String): String {
        val prompt = if (family == "gemma")
            "<start_of_turn>user\n" + system + "\n\n" + user + "<end_of_turn>\n<start_of_turn>model\n"
        else  // ChatML (Qwen etc.)
            "<|im_start|>system\n" + system + "<|im_end|>\n<|im_start|>user\n" + user + "<|im_end|>\n<|im_start|>assistant\n"
        return try {
            val e = ensure()
            if (!greedy) { trace("generating (prompt ${prompt.length} chars)"); e.generateResponse(prompt) ?: "" }
            else {
                trace("creating a greedy session")
                val s = LlmInferenceSession.createFromOptions(e, LlmInferenceSessionOptions.builder().setTopK(1).setTemperature(0.0f).build())
                try {
                    trace("adding the prompt (${prompt.length} chars)"); s.addQueryChunk(prompt)
                    trace("generating (prompt ${prompt.length} chars)"); val out = s.generateResponse() ?: ""
                    trace("answered (${out.length} chars)"); out
                } finally { try { s.close() } catch (x: Exception) {} }
            }
        } catch (e: Exception) { throw RuntimeException("on-device model error: " + e.message) }
    }

    fun close() { try { engine?.close() } catch (e: Exception) {}; engine = null }
}
