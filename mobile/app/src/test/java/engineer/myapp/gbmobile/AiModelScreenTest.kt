package engineer.myapp.gbmobile

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import engineer.myapp.gb.shared.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The AI model cards really open in the phone's build: in the sheet and on the settings page (both crashed in 1.45 and 1.46). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w400dp-h900dp")
class AiModelScreenTest {
    private val ui = AiModelUi().apply { info.value = AiModelInfo("some/model", "https://api.featherless.ai/v1", true, "…a1b2") }
    private val act = AiModelActions({}, { _, _ -> }, { _, _, _ -> }, { _, _, _ -> })
    private val local = LocalModelUi().apply { labels.value = listOf("Gemma 4 E2B"); status.value = "ready ✓" }

    private fun open(content: @Composable () -> Unit) {
        val c = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        c.get().setContent { GbTheme(true) { content() } }
        repeat(20) { shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(32)) }
        c.pause().stop().destroy()
    }

    @Test fun theSheetOpens() {
        for (useLocal in listOf(true, false)) { local.useLocal.value = useLocal
            open { AiModelSheet(ui, act, connected = true, onConnect = {}, onClose = {}, local = local, phone = LocalModelActions({})) } }
    }
    @Test fun theSheetOpensWithoutAConnection() = open { AiModelSheet(ui, act, connected = false, onConnect = {}, onClose = {}, local = local, phone = LocalModelActions({})) }
    @Test fun theCardsOnTheSettingsPageOpen() = open { AiModelCarousel(ui, act, true, local, LocalModelActions({})) }
    @Test fun theSettingsPageOpens() = open {
        SettingsScreenShared(SettingsState().apply { deviceKind.value = "phone"; connected.value = true; local.value = this@AiModelScreenTest.local }, ui, SettingsHandlers(aiModel = act, onSetUseLocal = {}))
    }
}
