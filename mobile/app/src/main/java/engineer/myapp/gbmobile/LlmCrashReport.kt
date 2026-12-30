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
                        // The tombstone is a protobuf on Android 12+: decode the CRASHING thread (tid) and the abort message,
                        // not the first threads that happen to be listed (1.33-1.35 showed CCodecWatchdog/SurfaceSync frames).
                        val t = Tombstone.parse(trace)
                        if (t != null) sb.append(t) else {
                            val text = String(trace, Charsets.ISO_8859_1).split(Regex("[^\\x20-\\x7e\\n]+"))
                                .map { it.trim() }.filter { it.length >= 6 }.joinToString("\n").take(1800)
                            if (text.isNotBlank()) sb.append("Trace:\n").append(text)
                        }
                    }
                } else sb.append("Android kept no exit record for it.")
            } catch (x: Exception) { sb.append("Exit record unreadable: ${x.message}") }
        }
        // What the crashed run wrote to the system log just before it died: MediaPipe/TFLite say WHY there
        // ("Check failed: ..."), and an app may read its own uid's lines, the previous run included.
        try {
            val p = Runtime.getRuntime().exec(arrayOf("logcat", "-d", "-v", "time", "-t", "3000"))
            val lines = p.inputStream.bufferedReader().readLines()
            p.destroy()
            val keep = Regex("(?i)( F/| E/|abort|check failed|mediapipe|tflite|xnnpack|llm|genai|libc|DEBUG|fatal|signal 6)")
            // Android's own dump (F/DEBUG, crash_dump) is ~60 lines and pushed the engine's reason out in 1.36; the
            // crashed thread is decoded above, so only what the app and the engine wrote themselves is kept.
            val hits = lines.filter { keep.containsMatchIn(it) && !it.contains("/DEBUG") && !it.contains("crash_dump") }.takeLast(60)
            if (hits.isNotEmpty()) sb.append("\nSystem log of the crashed run:\n").append(hits.joinToString("\n"))
        } catch (x: Exception) { sb.append("\n(system log unreadable: ${x.message})") }
        return sb.toString()
    }
}

/** A minimal reader for Android's tombstone protobuf (system/core/debuggerd/proto/tombstone.proto): the crashing
 *  tid (field 6), the abort message (14), and that thread's name and backtrace (map 16 -> Thread{2 name, 4 current_backtrace; 5 is raw memory},
 *  BacktraceFrame{4 function_name, 5 function_offset, 6 file_name}). Null when the bytes are not a tombstone. */
internal object Tombstone {
    private class R(val b: ByteArray, var i: Int = 0, val end: Int = b.size) {
        fun more() = i < end
        fun varint(): Long { var r = 0L; var s = 0; while (i < end) { val x = b[i++].toInt() and 0xff; r = r or ((x and 0x7f).toLong() shl s); if (x < 0x80) return r; s += 7 }; return r }
        fun skip(wt: Int) { when (wt) { 0 -> varint(); 1 -> i += 8; 2 -> { val n = varint().toInt(); i += n }; 5 -> i += 4; else -> i = end } }
        fun bytes(): ByteArray { val n = varint().toInt(); val o = b.copyOfRange(i, minOf(end, i + n)); i += n; return o }
    }
    fun parse(b: ByteArray): String? = try { parseOrNull(b) } catch (e: Exception) { null }

    private fun parseOrNull(b: ByteArray): String? {
        val r = R(b); var tid = -1L; var abortMsg = ""; val threads = HashMap<Long, ByteArray>()
        while (r.more()) {
            val key = r.varint(); val f = (key shr 3).toInt(); val wt = (key and 7).toInt()
            when {
                f == 6 && wt == 0 -> tid = r.varint()
                f == 14 && wt == 2 -> abortMsg = String(r.bytes())
                f == 16 && wt == 2 -> { val e = R(r.bytes()); var k = -1L; var v: ByteArray? = null
                    while (e.more()) { val kk = e.varint(); val ff = (kk shr 3).toInt(); val ww = (kk and 7).toInt()
                        if (ff == 1 && ww == 0) k = e.varint() else if (ff == 2 && ww == 2) v = e.bytes() else e.skip(ww) }
                    if (k >= 0 && v != null) threads[k] = v }
                else -> r.skip(wt)
            }
        }
        val th = threads[tid] ?: return null
        val tr = R(th); var name = ""; val frames = ArrayList<String>()
        while (tr.more()) {
            val k = tr.varint(); val f = (k shr 3).toInt(); val wt = (k and 7).toInt()
            if (f == 2 && wt == 2) name = String(tr.bytes())
            else if (f == 4 && wt == 2) { val fr = R(tr.bytes()); var fn = ""; var off = 0L; var file = ""
                while (fr.more()) { val kk = fr.varint(); val ff = (kk shr 3).toInt(); val ww = (kk and 7).toInt()
                    when { ff == 4 && ww == 2 -> fn = String(fr.bytes()); ff == 5 && ww == 0 -> off = fr.varint(); ff == 6 && ww == 2 -> file = String(fr.bytes()); else -> fr.skip(ww) } }
                frames.add("  ${file.substringAfterLast('/')}  ${fn.ifBlank { "?" }}${if (off > 0) "+$off" else ""}") }
            else tr.skip(wt)
        }
        buildString {
            append("Crashed thread: ").append(name.ifBlank { "tid $tid" }).append('\n')
            if (abortMsg.isNotBlank()) append("Abort message: ").append(abortMsg).append('\n')
            append(frames.take(30).joinToString("\n"))
        }.let { return it }
    }
}
