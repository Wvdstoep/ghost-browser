package engineer.myapp.gb.shared

/**
 * The AI providers an account can use with its own key: the same ones, in the same order and with the same words as the
 * platform's settings page. The calls themselves are made by Ghost Browser (ghost-browser/src/llm-providers.js); here is only
 * what a card shows. ai-providers.test.js compares the two.
 */
data class AiProvider(val id: String, val name: String, val blurb: String, val host: String, val keyHint: String, val keysUrl: String)

object AiProviders {
    val ALL = listOf(
        AiProvider("anthropic", "Anthropic (Claude)", "Claude models, on your own Anthropic account", "https://api.anthropic.com/v1", "sk-ant-...", "https://platform.claude.com/settings/keys"),
        AiProvider("openai", "OpenAI (ChatGPT)", "GPT models, on your own OpenAI account", "https://api.openai.com/v1", "sk-...", "https://platform.openai.com/api-keys"),
        AiProvider("gemini", "Google Gemini", "Gemini models, on your own Google account", "https://generativelanguage.googleapis.com/v1beta/openai", "AIza...", "https://aistudio.google.com/apikey"),
        AiProvider("openrouter", "OpenRouter", "Hundreds of models from many makers, pay as you go", "https://openrouter.ai/api/v1", "sk-or-v1-...", "https://openrouter.ai/keys"),
        AiProvider("featherless", "Featherless", "Open models for a fixed price, lanes limit how many run at once", "https://api.featherless.ai/v1", "rc_...", "https://featherless.ai/account/api-keys"),
        AiProvider("ollama", "Ollama", "Ollama Cloud, or a server of your own", "https://ollama.com", "", "https://ollama.com/settings/keys"),
        AiProvider("mistral", "Mistral", "Mistral models, on your own account", "https://api.mistral.ai/v1", "", "https://console.mistral.ai/api-keys"),
        AiProvider("deepseek", "DeepSeek", "DeepSeek models, on your own account", "https://api.deepseek.com", "sk-...", "https://platform.deepseek.com/api_keys"),
        AiProvider("xai", "xAI (Grok)", "Grok models, on your own xAI account", "https://api.x.ai/v1", "xai-...", "https://console.x.ai"),
        AiProvider("groq", "Groq", "Open models, answered very fast", "https://api.groq.com/openai/v1", "gsk_...", "https://console.groq.com/keys"),
        AiProvider("zai", "Z.ai (GLM)", "GLM models, on your own Z.ai account", "https://api.z.ai/api/paas/v4", "", "https://z.ai/manage-apikey/apikey-list"),
    )
    const val PHONE = "phone"

    private fun hostname(url: String) = url.substringAfter("://").substringBefore("/").substringBefore(":").lowercase().removePrefix("www.")
    /** The card an address belongs to. An address of the owner's own is an Ollama server. */
    fun forHost(host: String): AiProvider = ALL.firstOrNull { hostname(it.host) == hostname(host) } ?: ALL.first { it.id == "ollama" }
    fun ownAddress(host: String): Boolean = host.isNotBlank() && ALL.none { hostname(it.host) == hostname(host) }

    /** Which card answers now: the phone's own model, a provider, or none ("" = no model is on). */
    fun active(info: AiModelInfo?, useLocal: Boolean): String = when {
        useLocal -> PHONE
        info == null || info.off || info.model.isBlank() || (!info.keySet && !ownAddress(info.host)) -> ""
        else -> forHost(info.host).id
    }

    /** What is saved for a card. The one in use comes from the settings themselves, so an older Ghost Browser shows it too. */
    fun saved(info: AiModelInfo?, id: String): AiAccount? {
        if (info == null) return null
        val own = info.accounts.values.firstOrNull { ownAddress(it.host) && it.keySet }
        val current = AiAccount(info.host, info.model, info.keySet, info.keyHint)
        return when {
            info.accounts[id] != null && !(id == "ollama" && forHost(info.host).id == id) -> info.accounts[id]
            forHost(info.host).id == id -> info.accounts.values.firstOrNull { it.host == info.host } ?: current
            id == "ollama" -> own
            else -> null
        }
    }

    /** The models that match what is typed: every word must be in the name. At most [max], a list can have a thousand. */
    fun search(models: List<String>, typed: String, max: Int = 60): List<String> {
        val words = typed.lowercase().split(' ').filter { it.isNotBlank() }
        return models.filter { m -> val l = m.lowercase(); words.all { it in l } }.take(max)
    }
}
