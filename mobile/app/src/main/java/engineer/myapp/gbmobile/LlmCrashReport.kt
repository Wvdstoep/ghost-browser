package engineer.myapp.gbmobile

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import java.io.File

/**
 * WHY THE APP STOPPED LAST TIME, AND WHERE THE ON-DEVICE MODEL WAS.
 *
 * Owner 2026-12-30: app 1.32 crashed hard on the first prompt with the 4096-window trained model, and nothing
 * reached the hub. A native crash inside MediaPipe kills the process before any Java handler runs, so two things
 * are kept on the phone instead: a breadcrumb written before every risky step of LocalLlm (load, session, generate),
 * and Android's own exit record (ApplicationExitInfo: native crash, low memory, Java crash). On the next start the
 * two together say what happened and at which step; the app shows them once so the owner can screenshot them.
 */
object LlmCrashReport {
    private fun file(ctx: Context) = File(ctx.filesDir, "llm-breadcrumb.txt")
    private const val IDLE = "idle"

    /** Written before each step; IDLE when a turn ended normally. */
    fun crumb(ctx: Context, step: String) {
        try { file(ctx).writeText("${System.currentTimeMillis()}|$step") } catch (e: Exception) {}
    }
    fun idle(ctx: Context) = crumb(ctx, IDLE)

    private fun reasonName(r: Int): String = when (r) {
        ApplicationExitInfo.REASON_CRASH_NATIVE -> "native crash"
        ApplicationExitInfo.REASON_CRASH -> "Java crash"
        ApplicationExitInfo.REASON_LOW_MEMORY -> "killed: low memory"
        ApplicationExitInfo.REASON_SIGNALED -> "killed by a signal"
        ApplicationExitInfo.REASON_ANR -> "not responding (ANR)"
        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "killed: excessive resource use"
        ApplicationExitInfo.REASON_USER_REQUESTED -> "stopped by the user"
        ApplicationExitInfo.REASON_EXIT_SELF -> "exited itself"
        else -> "reason $r"
    }

    /**
     * The report for a crash that happened while the model was mid-step, or null. Read once: the breadcrumb is
     * reset to IDLE so the same crash is not shown twice.
     */
    fun takeReport(ctx: Context): String? {
        val f = file(ctx)
        val raw = try { if (f.exists()) f.readText() else "" } catch (e: Exception) { "" }
        if (raw.isBlank()) return null
        val at = raw.substringBefore('|').toLongOrNull() ?: 0L
        val step = raw.substringAfter('|', "")
        if (step == IDLE) return null
        idle(ctx)
        val sb = StringBuilder("The on-device model stopped the app while: $step\n")
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                val am = ctx.getSystemService(ActivityManager::class.java)
                // The APP's own record: WebView helper processes ("isolated not needed") exit too and came first (1.33).
                val recent = am.getHistoricalProcessExitReasons(ctx.packageName, 0, 10).filter { it.timestamp >= at - 5_000 }
                val e = recent.firstOrNull { it.processName == ctx.packageName } ?: recent.firstOrNull()
                if (e != null) {
                    sb.append("Android says: ${reasonName(e.reason)}")
                    if (!e.description.isNullOrBlank()) sb.append(" — ${e.description}")
                    sb.append("\nMemory at exit: ${e.rss / 1024} MB resident, ${e.pss / 1024} MB proportional\n")
                    val trace = try { e.traceInputStream?.use { s -> s.readBytes() } } catch (x: Exception) { null }
                    if (trace != null && trace.isNotEmpty()) {
                        // A native tombstone is binary on newer Android; keep only the readable runs (signal, abort message, frames).
                        val text = String(trace, Charsets.ISO_8859_1).split(Regex("[^\\x20-\\x7e\\n]+"))
                            .map { it.trim() }.filter { it.length >= 6 }.joinToString("\n").take(1800)
                        if (text.isNotBlank()) sb.append("Trace:\n").append(text)
                    }
                } else sb.append("Android kept no exit record for it.")
            } catch (x: Exception) { sb.append("Exit record unreadable: ${x.message}") }
        }
        return sb.toString()
    }
}
