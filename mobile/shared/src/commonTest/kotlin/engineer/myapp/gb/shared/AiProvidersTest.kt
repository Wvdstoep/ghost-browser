package engineer.myapp.gb.shared

import kotlin.test.*

class AiProvidersTest {
    private val feather = AiAccount("https://api.featherless.ai/v1", "a/b", true, "…ther")
    private fun info(host: String, model: String = "m", key: Boolean = true, accounts: Map<String, AiAccount> = emptyMap(), off: Boolean = false) =
        AiModelInfo(model, host, key, "…1234", accounts = accounts, off = off)

    @Test fun theCardInUseIsThePhoneOrTheProviderOfTheAddress() {
        assertEquals("phone", AiProviders.active(info("https://ollama.com"), true))
        assertEquals("featherless", AiProviders.active(info("https://api.featherless.ai/v1"), false))
        assertEquals("ollama", AiProviders.active(info("http://192.168.1.5:11434", key = false), false))
        assertEquals("", AiProviders.active(info("https://ollama.com", off = true), false))
        assertEquals("", AiProviders.active(info("https://ollama.com", key = false), false))
        assertEquals("", AiProviders.active(null, false))
        assertEquals("ollama", AiProviders.forHost("https://api.featherless.ai.evil.example/v1").id)   // a look-alike is no provider
    }
    @Test fun aCardShowsWhatIsSavedForItAndNothingOfAnother() {
        val i = info("https://ollama.com", accounts = mapOf("featherless" to feather))
        assertEquals(feather, AiProviders.saved(i, "featherless")); assertEquals("…1234", AiProviders.saved(i, "ollama")?.keyHint)
        assertNull(AiProviders.saved(i, "openai"))
        val own = AiAccount("http://10.0.0.2:11434", "q", true, "…own1")
        assertEquals(own, AiProviders.saved(info(feather.host, accounts = mapOf("featherless" to feather, own.host to own)), "ollama"))
    }
    @Test fun searchTakesEveryWordInAnyOrderAndStaysShort() {
        val l = listOf("TrevorJS/gemma-4-E4B-it-uncensored", "google/gemma-4-E2B-it", "x/llama")
        assertEquals(listOf(l[0]), AiProviders.search(l, "uncensor gemma")); assertEquals(l, AiProviders.search(l, "")); assertEquals(60, AiProviders.search(List(1000) { "m$it" }, "m").size)
    }

    /** The card a swipe ends on, counted from the one it began on. */
    private fun lands(velocity: Float, moved: Int, step: Int = 858): Int = moved.floorDiv(step) + if (snapsForward(velocity, moved, step)) 1 else 0

    @Test fun aSwipeGoesOneCardOnAndASmallDragReturns() {
        assertEquals(1, lands(3000f, 60)); assertEquals(-1, lands(-3000f, -60))
        // No speed was measured at the end (a slow finger, a busy phone): a fifth of a card is enough.
        assertEquals(1, lands(0f, 300)); assertEquals(-1, lands(0f, -300))
        assertEquals(0, lands(0f, 100)); assertEquals(0, lands(0f, -100)); assertEquals(0, lands(0f, 0))
        // Dragged on, then flicked back.
        assertEquals(0, lands(-3000f, 300)); assertEquals(0, lands(3000f, -300))
    }
}
