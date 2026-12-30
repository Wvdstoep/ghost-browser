package engineer.myapp.gbmobile

import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.file.Files

class ModelCacheTest {
    private val root = Files.createTempDirectory("mc").toFile()
    private val cache = File(root, "cache").apply { mkdirs() }
    private val model = File(File(root, "models").apply { mkdirs() }, "gb-agent.task").apply { writeText("first") }
    private fun cacheFile() = File(cache, "gb-agent.task.xnnpack_cache")

    @Test fun aReplacedModelLosesItsOldCacheAndOnlyThat() {
        ModelCache.prepare(model, listOf(cache)); cacheFile().writeText("weights of first")
        val other = File(cache, "qwen-0_5b.task.xnnpack_cache").apply { writeText("other") }
        model.writeText("second, longer")
        assertEquals(1, ModelCache.prepare(model, listOf(cache)))
        assertFalse(cacheFile().exists()); assertTrue(other.exists()); assertTrue(model.exists())
    }
    @Test fun theSameModelKeepsItsCache() {
        ModelCache.prepare(model, listOf(cache)); cacheFile().writeText("weights")
        assertEquals(0, ModelCache.prepare(model, listOf(cache))); assertTrue(cacheFile().exists())
    }
    /** The phones that crash today: a stale cache and no stamp from an older app. */
    @Test fun aCacheFromBeforeTheStampIsNotTrusted() {
        cacheFile().writeText("weights of an older file")
        assertEquals(1, ModelCache.prepare(model, listOf(cache))); assertFalse(cacheFile().exists())
    }
}
