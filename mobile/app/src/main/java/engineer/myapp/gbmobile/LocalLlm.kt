package engineer.myapp.gbmobile

import android.content.Context
import com.google.mediapipe.tasks.genai.llminference.LlmInference
import com.google.mediapipe.tasks.genai.llminference.LlmInference.LlmInferenceOptions
import com.google.mediapipe.tasks.genai.llminference.LlmInferenceSession
import com.google.mediapipe.tasks.genai.llminference.LlmInferenceSession.LlmInferenceSessionOptions

/** On-device brain: runs a small LLM on the phone via MediaPipe LLM Inference — no key, no network.
 *  [family] picks the chat template ("chatml" for Qwen and most open models, "gemma" for Gemma).
 *  [maxTokens] is prompt + answer and must fit the model's KV cache: 4096 for the trained gb-agent (converted with
 *  a 4096 window, the window it was trained in), 1024 for the stock 1280-cache files.
 *  [greedy] decodes with top-k 1, the way the trained model was judged: MediaPipe's default samples (top-k 40,
 *  temperature 0.8), and for a model whose whole answer is one tool call a sampled token can derail the step. */
class LocalLlm(
    private val ctx: Context,
    private val modelPath: String,
    private val family: String = "chatml",
    private val maxTokens: Int = 1024,
    private val greedy: Boolean = false,
) : Llm {
    @Volatile private var engine: LlmInference? = null

    private fun ensure(): LlmInference {
        engine?.let { return it }
        val opts = LlmInferenceOptions.builder()
            .setModelPath(modelPath)
            .setMaxTokens(maxTokens)
            .build()
        val e = LlmInference.createFromOptions(ctx, opts)
        engine = e
        return e
    }

    override fun chat(system: String, user: String): String {
        val prompt = if (family == "gemma")
            "<start_of_turn>user\n" + system + "\n\n" + user + "<end_of_turn>\n<start_of_turn>model\n"
        else  // ChatML (Qwen etc.)
            "<|im_start|>system\n" + system + "<|im_end|>\n<|im_start|>user\n" + user + "<|im_end|>\n<|im_start|>assistant\n"
        return try {
            val e = ensure()
            if (!greedy) e.generateResponse(prompt) ?: ""
            else {
                val s = LlmInferenceSession.createFromOptions(e, LlmInferenceSessionOptions.builder().setTopK(1).setTemperature(0.0f).build())
                try { s.addQueryChunk(prompt); s.generateResponse() ?: "" } finally { try { s.close() } catch (x: Exception) {} }
            }
        } catch (e: Exception) { throw RuntimeException("on-device model error: " + e.message) }
    }

    fun close() { try { engine?.close() } catch (e: Exception) {}; engine = null }
}
