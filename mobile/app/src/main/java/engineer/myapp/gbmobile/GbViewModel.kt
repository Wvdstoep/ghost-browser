package engineer.myapp.gbmobile

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.MutableLiveData
import java.util.UUID

/**
 * MVVM state for GB Mobile — config, profiles, agent/cluster status and the activity log live here
 * (survive config changes, persist across launches), while the Activity owns the WebView and wiring.
 */
class GbViewModel(app: Application) : AndroidViewModel(app) {

    private val sp = app.getSharedPreferences("gb", Application.MODE_PRIVATE)

    // --- Ollama config (standalone agent) ---
    var endpoint: String get() = sp.getString("endpoint", "") ?: ""
        set(v) { sp.edit().putString("endpoint", v).apply() }
    var apiKey: String get() = sp.getString("key", "") ?: ""
        set(v) { sp.edit().putString("key", v).apply() }
    var model: String get() = sp.getString("model", "glm-4") ?: "glm-4"
        set(v) { sp.edit().putString("model", v).apply() }
    var task: String get() = sp.getString("task", "") ?: ""
        set(v) { sp.edit().putString("task", v).apply() }

    // --- on-device model ---
    // Never chosen: Gemma 4, unless this phone already runs the old default.
    var selectedModel: String get() = sp.getString("selModel", null) ?: if (ModelManager(getApplication()).isReady("qwen-0_5b")) "qwen-0_5b" else "gemma4-e2b"
        set(v) { sp.edit().putString("selModel", v).apply() }
    var customUrl: String get() = sp.getString("customUrl", "") ?: ""
        set(v) { sp.edit().putString("customUrl", v).apply() }
    var useLocal: Boolean get() = sp.getBoolean("useLocal", false)
        set(v) { sp.edit().putBoolean("useLocal", v).apply() }
    var hfToken: String get() = sp.getString("hfToken", "") ?: ""
        set(v) { sp.edit().putString("hfToken", v).apply() }

    // --- appearance --- (0 = follow system, 1 = light, 2 = dark)
    var themeMode: Int get() = sp.getInt("themeMode", 0)
        set(v) { sp.edit().putInt("themeMode", v).apply() }

    // --- cluster (my-app.engineer SSO) ---
    var clusterUrl: String get() = sp.getString("clusterUrl", "") ?: ""
        set(v) { sp.edit().putString("clusterUrl", v).apply() }
    var approvedCookieSync: Set<String>
        get() = sp.getStringSet("approvedCookieSync", emptySet())?.toSet() ?: emptySet()
        set(v) { sp.edit().putStringSet("approvedCookieSync", v.toSet()).apply() }
    var syncSecurityRecon: Boolean get() = sp.getBoolean("syncSecurityRecon", false)
        set(v) { sp.edit().putBoolean("syncSecurityRecon", v).apply() }

    // --- cached cluster data (so fetched platforms/flows persist across launches) ---
    var platformsJson: String get() = sp.getString("platformsCache", "") ?: ""
        set(v) { sp.edit().putString("platformsCache", v).apply() }
    var flowsJson: String get() = sp.getString("flowsCache", "") ?: ""
        set(v) { sp.edit().putString("flowsCache", v).apply() }
    var agentChatsJson: String get() = sp.getString("agentChats", "") ?: ""
        set(v) { sp.edit().putString("agentChats", v).apply() }
    // roles per profile (like the platform GB): {profileName: roleName}, + cached /v1/agent/roles
    var profileRolesJson: String get() = sp.getString("profileRoles", "{}") ?: "{}"
        set(v) { sp.edit().putString("profileRoles", v).apply() }
    var rolesCacheJson: String get() = sp.getString("rolesCache", "") ?: ""
        set(v) { sp.edit().putString("rolesCache", v).apply() }

    // --- open tabs (restored across launches, like a real browser) ---
    var tabsJson: String get() = sp.getString("tabs", "") ?: ""
        set(v) { sp.edit().putString("tabs", v).apply() }
    var activeTabIndex: Int get() = sp.getInt("activeTab", 0)
        set(v) { sp.edit().putInt("activeTab", v).apply() }

    // --- device token (cluster mode) ---
    val deviceToken: String by lazy {
        var t = sp.getString("token", null)
        if (t == null) { t = UUID.randomUUID().toString().replace("-", "").substring(0, 24); sp.edit().putString("token", t).apply() }
        t
    }

    // --- durable cluster login (Bearer): minted ONCE behind the SSO sign-in, then every cluster call
    //     uses it natively, independent of any browsing profile — no per-profile re-sign-in. ---
    var clusterKey: String get() = sp.getString("clusterKey", "") ?: ""
        set(v) { sp.edit().putString("clusterKey", v).apply() }

    // --- profiles: ProfileRegistry is the one list; created on the Profiles page only ---
    /** This phone's profiles, each with the cookie store behind it and where it lives. The 0.91
     *  layout (a comma list of stores + per-cluster share approvals) moves over once, losing no store. */
    internal var registry: List<PhoneProfile> = loadRegistry()
        private set
    val profiles = MutableLiveData<List<String>>(registry.map { it.name })
    val currentProfile = MutableLiveData((sp.getString("profile", ProfileRegistry.DEFAULT) ?: ProfileRegistry.DEFAULT).let { saved ->
        (registry.firstOrNull { it.name == saved } ?: registry.firstOrNull { it.jar == saved })?.name ?: ProfileRegistry.DEFAULT
    })

    private fun loadRegistry(): List<PhoneProfile> {
        val stored = sp.getString(ProfileRegistry.PREF, null)
        val list = ProfileRegistry.load(stored, sp.getString("profiles", null), approvedCookieSync, clusterUrl)
        if (stored == null) sp.edit().putString(ProfileRegistry.PREF, ProfileRegistry.serialize(list)).apply()
        return list
    }
    internal fun saveRegistry(list: List<PhoneProfile>) {
        registry = list
        sp.edit().putString(ProfileRegistry.PREF, ProfileRegistry.serialize(list)).apply()
        profiles.value = list.map { it.name }
        if (ProfileRegistry.find(list, currentProfile.value ?: "") == null) selectProfile(ProfileRegistry.DEFAULT)
    }
    /** The WebView store behind a profile name ("default" when the phone does not have it). */
    fun jarOf(name: String?): String = ProfileRegistry.jarOf(registry, name ?: "") ?: ProfileRegistry.DEFAULT
    fun selectProfile(name: String) {
        sp.edit().putString("profile", name).apply(); currentProfile.value = name
    }

    // --- live UI state ---
    val agentRunning = MutableLiveData(false)
    val clusterOn = MutableLiveData(false)
    val clusterInfo = MutableLiveData("Cluster: off")
    fun expireDeviceLogin() {
        clusterKey = ""
        clusterOn.value = false
        clusterInfo.value = "Sign in with MyApp.Engineer to reconnect"
    }
    val logText = MutableLiveData("")

    // When connected to the cluster, the Activity sets this to mirror each log line to the backend
    // (so the operator/master can watch this device). Cleared on disconnect. Best-effort.
    @Volatile var logSink: ((String) -> Unit)? = null

    /* Every line also waits here for the hub (MainActivity.startLogShipper -> POST /v1/device/log, kept on disk by
       deviceLogStore), so the owner can read the phone's log from the hub at any time, crashes included. */
    val logOutbox = java.util.concurrent.LinkedBlockingDeque<String>()

    fun log(line: String) {
        logOutbox.offerLast("${java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.US).format(java.util.Date())} $line")
        while (logOutbox.size > 2000) logOutbox.pollFirst()
        val cur = logText.value ?: ""
        val next = (cur + line + "\n")
        logText.postValue(if (next.length > 12000) next.takeLast(12000) else next)
        try { logSink?.invoke(line) } catch (e: Exception) {}
    }
    fun clearLog() { logText.value = "" }
}
