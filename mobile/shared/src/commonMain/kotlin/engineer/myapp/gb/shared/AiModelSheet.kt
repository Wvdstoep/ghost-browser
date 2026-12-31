package engineer.myapp.gb.shared

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * THE AI MODEL — one place, and it is Ghost Browser's own setting: the agent runs there, so the model
 * (and the key, kept there and never shown) is configured there. The app reads GET /v1/agent/settings,
 * lists what the host serves (POST /v1/agent/models), proves the trio works (POST /v1/agent/test) and
 * saves (PUT /v1/agent/settings). No model call ever leaves the phone or the desktop.
 */
class AiModelUi {
    /** One answer of the settings read: a failure is shown, and the next good read takes the message away again. */
    fun loaded(i: AiModelInfo?) {
        loading.value = false
        if (i != null) { info.value = i; if (note.value == UNREAD) note.value = "" } else note.value = UNREAD
    }
    companion object { const val UNREAD = "could not read the model from your Ghost Browser" }

    val info = mutableStateOf<AiModelInfo?>(null)       // what the cluster has now
    val models = mutableStateOf<List<String>>(emptyList())
    val busy = mutableStateOf(false)
    val note = mutableStateOf("")                        // last outcome, one line
    val loading = mutableStateOf(false)
    val asked = mutableStateOf("")                       // the provider card the list and the note belong to
}

class AiModelActions(
    val onLoad: () -> Unit,
    val onList: (host: String, key: String) -> Unit,
    val onTest: (host: String, key: String, model: String) -> Unit,
    val onSave: (host: String, key: String, model: String) -> Unit,
    // Save the backup-key ring (llmKeys) — a key from a DIFFERENT account/provider, its own quota.
    // Default no-op keeps existing callers (phone/desktop) compiling until they wire it.
    val onSaveBackups: (backupKeys: String) -> Unit = {},
    /* Any other model setting: llmOff, llmBackground, llmForget (a provider whose key goes). */
    val onSet: (Map<String, Any>) -> Unit = {},
)

@Composable
fun AiModelSheet(ui: AiModelUi, act: AiModelActions, connected: Boolean, onConnect: () -> Unit, onClose: () -> Unit,
    local: LocalModelUi? = null, phone: LocalModelActions? = null) {
    val cs = MaterialTheme.colorScheme
    LaunchedEffect(connected) { if (connected) act.onLoad() }
    Box(Modifier.fillMaxSize().background(Color(0x99000000)).clickable { onClose() }, contentAlignment = Alignment.BottomCenter) {
        Surface(color = cs.surface, contentColor = cs.onSurface, shape = RoundedCornerShape(20.dp, 20.dp, 0.dp, 0.dp), tonalElevation = 6.dp,
            modifier = Modifier.fillMaxWidth().widthIn(max = 560.dp).clickable(enabled = false) {}) {
            Column(Modifier.padding(horizontal = 20.dp, vertical = 14.dp).verticalScroll(rememberScrollState())) {
                Box(Modifier.align(Alignment.CenterHorizontally).width(36.dp).height(4.dp).clip(CircleShape).background(cs.outline))
                Spacer(Modifier.height(10.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("AI model", style = MaterialTheme.typography.titleLarge)
                        Text("Who answers in the chat. Swipe to choose.", color = cs.onSurfaceVariant, fontSize = 12.sp)
                    }
                    IconButton(onClick = onClose) { Icon(Icons.Default.Close, "Close", tint = cs.onSurfaceVariant) }
                }
                Spacer(Modifier.height(14.dp))
                if (!connected) {
                    Text("Connect this device to your Ghost Browser first — the model is set there, once, for every device.", color = cs.onSurfaceVariant, fontSize = 13.sp, lineHeight = 18.sp)
                    Spacer(Modifier.height(12.dp))
                    Button(onClick = onConnect, shape = RoundedCornerShape(12.dp), colors = ButtonDefaults.buttonColors(containerColor = Brand, contentColor = BrandOn)) { Text("Connect") }
                    Spacer(Modifier.height(8.dp))
                    if (phone == null) return@Column   // the phone's own model works without a connection
                }
                AiModelCarousel(ui, act, connected, local, phone)
                Spacer(Modifier.height(8.dp))
            }
        }
    }
}
