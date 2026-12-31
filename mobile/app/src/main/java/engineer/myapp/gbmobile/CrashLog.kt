package engineer.myapp.gbmobile

import android.content.Context
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter

/**
 * ANY CRASH OF THE APP REACHES THE HUB'S LOG. LlmCrashReport only covers a crash during a step of the on-device model; when a
 * screen crashed on opening (1.45, 1.46) the log held nothing. The stack trace is kept on the phone and sent on the next start.
 */
object CrashLog {
    private fun file(ctx: Context) = File(ctx.filesDir, "last-crash.txt")

    /** Writes the trace, then lets Android handle the crash as before. Installed once per process. */
    fun install(ctx: Context) {
        val before = Thread.getDefaultUncaughtExceptionHandler()
        if (before is Keeper) return
        Thread.setDefaultUncaughtExceptionHandler(Keeper(ctx.applicationContext, before))
    }

    /** The lines of the last crash, once; empty when there was none. */
    fun take(ctx: Context): List<String> {
        val f = file(ctx)
        val text = try { if (f.exists()) f.readText() else "" } catch (e: Exception) { "" }
        try { f.delete() } catch (e: Exception) {}
        return text.lines().filter { it.isNotBlank() }
    }

    private class Keeper(private val ctx: Context, private val before: Thread.UncaughtExceptionHandler?) : Thread.UncaughtExceptionHandler {
        override fun uncaughtException(t: Thread, e: Throwable) {
            try {
                val w = StringWriter(); e.printStackTrace(PrintWriter(w, true))
                // The head names the error; a cause further down is kept by its own line.
                val lines = w.toString().lines(); val causes = lines.drop(40).filter { it.startsWith("Caused by") }
                file(ctx).writeText("app ${ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName} crashed on thread ${t.name}\n" + (lines.take(40) + causes).joinToString("\n") { it.take(400) })
            } catch (x: Throwable) {}
            before?.uncaughtException(t, e)
        }
    }
}
