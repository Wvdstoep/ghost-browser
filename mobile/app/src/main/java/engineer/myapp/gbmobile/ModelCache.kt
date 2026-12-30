package engineer.myapp.gbmobile

import java.io.File

/**
 * THE ENGINE'S WEIGHT CACHE BELONGS TO ONE MODEL FILE.
 *
 * MediaPipe (XNNPACK) prepares a model's weights once and keeps them in "<model file name>....cache" in the app's
 * cache folder. It finds that cache by NAME only. When a model was downloaded again under the same name, the old
 * cache was used with the new weights and the engine aborted the whole app while loading: "Cannot reserve space in
 * a cache that isn't building" (2026-12-30, apps 1.32-1.36; the first download always worked, every replacement crashed).
 *
 * So a stamp of the model file (size + time) is kept beside it, and when the file is not the one the cache was built
 * for, or there is no stamp yet, the cache is thrown away before the engine starts. It is rebuilt at that load.
 */
object ModelCache {
    private fun stampFile(model: File) = File(model.parentFile, model.name + ".cachestamp")
    private fun stampOf(model: File) = "${model.length()}|${model.lastModified()}"

    /** Cache files of exactly this model: "gb-agent.task" + something with "cache", never the model or another model's. */
    fun filesOf(model: File, dirs: List<File>): List<File> = (dirs + listOfNotNull(model.parentFile)).distinct()
        .flatMap { it.listFiles()?.toList() ?: emptyList() }
        .filter { it.isFile && it.name.startsWith(model.name) && it.name != model.name && it.name != stampFile(model).name && it.name.contains("cache", ignoreCase = true) }

    /** Call before every load. Returns how many stale cache files were removed. */
    fun prepare(model: File, dirs: List<File>): Int {
        val known = try { stampFile(model).readText() } catch (e: Exception) { "" }
        if (known == stampOf(model)) return 0
        val stale = filesOf(model, dirs)
        val gone = stale.count { it.delete() }
        // Only a clean slate is stamped: if one could not be removed, the next load tries again.
        if (gone == stale.size) try { stampFile(model).writeText(stampOf(model)) } catch (e: Exception) {}
        return gone
    }
}
