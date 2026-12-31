package engineer.myapp.gbmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class CrashLogTest {
    @Test fun aCrashIsKeptForTheNextStartAndStillReachesAndroid() {
        val ctx = RuntimeEnvironment.getApplication(); val was = Thread.getDefaultUncaughtExceptionHandler()
        try {
            var passedOn: Throwable? = null
            Thread.setDefaultUncaughtExceptionHandler { _, e -> passedOn = e }
            CrashLog.install(ctx); CrashLog.install(ctx)
            val e = NoSuchMethodError("HorizontalPager")
            Thread.getDefaultUncaughtExceptionHandler()!!.uncaughtException(Thread.currentThread(), e)
            assertEquals(e, passedOn)
            val lines = CrashLog.take(ctx)
            assertTrue(lines[0].contains("crashed on thread"))
            assertTrue(lines.any { it.contains("NoSuchMethodError: HorizontalPager") })
            assertTrue("told once", CrashLog.take(ctx).isEmpty())
        } finally { Thread.setDefaultUncaughtExceptionHandler(was) }
    }
}
