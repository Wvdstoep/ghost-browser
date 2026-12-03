package engineer.myapp.gbmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppWindowRulesTest {
    // a 1080 x 2400 phone: status bar 136, navigation bar 63 (the gbdemo emulator)
    private val area = IRect(0, 136, 1080, 2337)
    private val screen = IRect(0, 0, 1080, 2400)
    private val margin = 32

    // ── the mode ──
    @Test fun parseMode() {
        assertEquals("auto", AppWindowRules.parseMode(null))
        assertEquals("auto", AppWindowRules.parseMode(" "))
        assertEquals("split", AppWindowRules.parseMode("Split"))
        assertEquals("float", AppWindowRules.parseMode("float"))
        assertEquals("full", AppWindowRules.parseMode("FULL"))
        assertNull(AppWindowRules.parseMode("sideways"))
    }

    @Test fun autoIsFloatThenSplitThenFull() {
        val p = AppWindowRules.plan(null, "auto", splitOk = true, floatOk = true)
        assertEquals(listOf(WinMode.FLOAT, WinMode.SPLIT, WinMode.FULL), p.order)
        assertTrue(p.skipped.isEmpty())
    }

    @Test fun autoWithoutFloatGoesSplit() {
        val p = AppWindowRules.plan("auto", "auto", splitOk = true, floatOk = false)
        assertEquals(listOf(WinMode.SPLIT, WinMode.FULL), p.order)
        assertEquals(WinMode.FLOAT, p.skipped.single().first)
    }

    @Test fun autoWithNothingIsFull() {
        assertEquals(listOf(WinMode.FULL), AppWindowRules.plan(null, null, splitOk = false, floatOk = false).order)
    }

    @Test fun theOwnersDefaultCountsWhenNothingIsAsked() {
        assertEquals(WinMode.SPLIT, AppWindowRules.plan(null, "split", splitOk = true, floatOk = true).order.first())
        assertEquals(listOf(WinMode.FULL), AppWindowRules.plan("", "full", splitOk = true, floatOk = true).order)
        // an asked mode beats the default
        assertEquals(WinMode.FLOAT, AppWindowRules.plan("float", "split", splitOk = true, floatOk = true).order.first())
    }

    @Test fun askedSplitFallsBackPerAuto() {
        assertEquals(listOf(WinMode.SPLIT, WinMode.FLOAT, WinMode.FULL), AppWindowRules.plan("split", "auto", true, true).order)
        assertEquals(listOf(WinMode.FLOAT, WinMode.FULL), AppWindowRules.plan("split", "auto", false, true).order)
    }

    @Test fun askedFloatFallsBackToSplit() {
        assertEquals(listOf(WinMode.SPLIT, WinMode.FULL), AppWindowRules.plan("float", "auto", true, false).order)
    }

    @Test fun fullIsOnlyFull() {
        assertEquals(listOf(WinMode.FULL), AppWindowRules.plan("full", "float", true, true).order)
    }

    @Test fun fellBackSaysEveryModeTried() {
        val r = listOf(WinMode.SPLIT to "Clock did not open in the other half")
        assertEquals("split: Clock did not open in the other half", AppWindowRules.fellBack("split", WinMode.FULL, r))
        assertNull(AppWindowRules.fellBack("split", WinMode.SPLIT, emptyList()))
        val two = listOf(WinMode.FLOAT to "is not set up", WinMode.SPLIT to "the app refused")
        assertEquals("float: is not set up; split: the app refused", AppWindowRules.fellBack("auto", WinMode.FULL, two))
        // auto that floated has nothing to explain
        assertNull(AppWindowRules.fellBack("auto", WinMode.FLOAT, emptyList()))
        // auto that split explains why not float
        assertEquals("float: is not set up", AppWindowRules.fellBack("auto", WinMode.SPLIT, listOf(WinMode.FLOAT to "is not set up")))
    }

    // ── where it goes ──
    @Test fun defaultBoundsAreTopRightSixtyByFortyFive() {
        val b = AppWindowRules.defaultBounds(area, margin)
        assertEquals(648, b.w); assertEquals(990, b.h)
        assertEquals(area.r - margin, b.r); assertEquals(area.t + margin, b.t)
        // the owner's bottom (text box, approve buttons) and left edge stay free
        assertTrue(b.b < area.b - area.h / 3); assertTrue(b.l > area.l + area.w / 4)
    }

    @Test fun presetsPlaceInsideTheArea() {
        for (p in AppWindowRules.PRESETS) {
            val r = AppWindowRules.place(p, 600, 800, area, margin)
            assertTrue(p, r.l >= area.l + margin && r.r <= area.r - margin && r.t >= area.t + margin && r.b <= area.b - margin)
            assertEquals(600, r.w); assertEquals(800, r.h)
        }
        assertEquals(IRect.xywh(area.r - margin - 600, area.b - margin - 800, 600, 800), AppWindowRules.place("bottom-right", 600, 800, area, margin))
        assertEquals(IRect.xywh(area.l + margin, area.t + margin, 600, 800), AppWindowRules.place("top-left", 600, 800, area, margin))
        assertEquals((area.w - 600) / 2, AppWindowRules.place("bottom", 600, 800, area, margin).l)
        // unknown preset = the default corner
        assertEquals(AppWindowRules.place("top-right", 600, 800, area, margin), AppWindowRules.place("nowhere", 600, 800, area, margin))
    }

    @Test fun tooBigIsShrunkToTheArea() {
        val r = AppWindowRules.place("top-left", 5000, 5000, area, margin)
        assertEquals(area.w - 2 * margin, r.w); assertEquals(area.h - 2 * margin, r.h)
    }

    @Test fun clampKeepsItOnScreenAndUsable() {
        val off = AppWindowRules.clamp(IRect.xywh(900, 2200, 600, 800), area)
        assertTrue(off.r <= area.r && off.b <= area.b); assertEquals(600, off.w)
        val tiny = AppWindowRules.clamp(IRect.xywh(10, 200, 20, 20), area, floor = 578)
        assertEquals(578, tiny.w)   // Android's 220 dp minimum
        assertEquals(578, tiny.h)   // 25 % of the height is 550: the floor wins
    }

    @Test fun moveResize() {
        val cur = IRect.xywh(401, 168, 648, 990)
        val br = AppWindowRules.moveResize(cur, null, null, null, null, "bottom-right", area, margin)
        assertEquals(IRect.xywh(area.r - margin - 648, area.b - margin - 990, 648, 990), br)
        val sized = AppWindowRules.moveResize(cur, null, null, 560, 760, "bottom-left", area, margin, floor = 578)
        assertEquals(578, sized.w); assertEquals(760, sized.h); assertEquals(area.l + margin, sized.l)
        val moved = AppWindowRules.moveResize(cur, 100, 500, null, null, null, area, margin)
        assertEquals(IRect.xywh(100, 500, 648, 990), moved)
        val out = AppWindowRules.moveResize(cur, 2000, -50, null, null, null, area, margin)
        assertEquals(area.r - 648, out.l); assertEquals(area.t, out.t)
    }

    @Test fun rememberedAsFractionsSurvivesAnotherScreen() {
        val r = AppWindowRules.place("bottom-right", 600, 800, area, margin)
        val f = AppWindowRules.toFractions(r, area)
        assertEquals(r, AppWindowRules.fromFractions(f, area))
        // the Fold opened: same corner, scaled
        val unfolded = IRect(0, 100, 1768, 2108)
        val u = AppWindowRules.fromFractions(f, unfolded)!!
        assertTrue(u.r > unfolded.r - unfolded.w / 10 && u.b > unfolded.b - unfolded.h / 10)
        assertNull(AppWindowRules.fromFractions("garbage", area))
        assertNull(AppWindowRules.fromFractions("0.1,0.1,0.1,0.1", area))
        assertNull(AppWindowRules.fromFractions(null, area))
    }

    // ── did it take ──
    @Test fun floatingIsSmallerThanTheScreen() {
        assertTrue(AppWindowRules.isFloating(IRect.xywh(401, 167, 648, 990), screen))
        assertFalse(AppWindowRules.isFloating(screen, screen))
        assertFalse(AppWindowRules.isFloating(IRect(0, 136, 1080, 2337), screen))   // full screen below the status bar
        assertFalse(AppWindowRules.isFloating(null, screen))
    }

    @Test fun splitIsTwoHalvesSideBySide() {
        val top = IRect(0, 0, 1080, 1188); val bottom = IRect(0, 1213, 1080, 2400)
        assertTrue(AppWindowRules.isSplit(bottom, top, screen))
        assertTrue(AppWindowRules.isSplit(IRect(0, 0, 884, 2208), IRect(884, 0, 1768, 2208), IRect(0, 0, 1768, 2208)))   // Fold, left / right
        assertFalse(AppWindowRules.isSplit(screen, top, screen))            // one is full screen
        assertFalse(AppWindowRules.isSplit(bottom, bottom, screen))         // the same window
        assertFalse(AppWindowRules.isSplit(bottom, null, screen))
        assertFalse(AppWindowRules.isSplit(IRect.xywh(400, 160, 650, 990), screen, screen))   // a float over a full-screen app
    }

    @Test fun aSplitHalfIsNotAFloat() {
        assertTrue(AppWindowRules.isHalf(IRect(0, 0, 1080, 1188), screen))                     // top half
        assertTrue(AppWindowRules.isHalf(IRect(0, 0, 884, 2208), IRect(0, 0, 1768, 2208)))      // Fold, left half
        assertFalse(AppWindowRules.isHalf(IRect.xywh(401, 167, 648, 990), screen))              // a floating window
        assertFalse(AppWindowRules.isHalf(screen, screen))                                       // full screen
        assertFalse(AppWindowRules.isHalf(null, screen))
    }

    @Test fun cropToTheWindowInTheScreenshotsPixels() {
        assertEquals(IRect(0, 1213, 1080, 2400), AppWindowRules.cropFor(IRect(0, 1213, 1080, 2400), 1080, 2400, 1080, 2400))
        assertEquals(IRect(201, 84, 525, 579), AppWindowRules.cropFor(IRect(401, 167, 1049, 1157), 1080, 2400, 540, 1200))
        assertTrue(AppWindowRules.cropFor(IRect(2000, 3000, 2100, 3100), 1080, 2400, 1080, 2400).isEmpty)
    }

    // ── Setup checks ──
    @Test fun splitCheck() {
        assertEquals(AppWindowRules.Check.OK, AppWindowRules.splitCheck(true, true, false).check)
        assertEquals(AppWindowRules.Check.OK, AppWindowRules.splitCheck(null, null, false).check)
        assertEquals(AppWindowRules.Check.NOT_SUPPORTED, AppWindowRules.splitCheck(false, true, false).check)
        assertEquals(AppWindowRules.Check.NOT_SUPPORTED, AppWindowRules.splitCheck(true, true, true).check)
    }

    @Test fun floatCheck() {
        fun c(ff: Boolean, fr: Boolean, feat: Boolean, sam: Boolean, t: Boolean?) = AppWindowRules.floatCheck(ff, fr, feat, sam, t).check
        assertEquals(AppWindowRules.Check.OK, c(false, false, false, false, true))         // a real test passed: that wins
        assertEquals(AppWindowRules.Check.NEEDS_SETUP, c(false, false, false, false, null))
        assertEquals(AppWindowRules.Check.NEEDS_SETUP, c(false, false, false, true, false)) // Samsung tested, did not float
        assertEquals(AppWindowRules.Check.UNTESTED, c(true, false, false, false, null))
        assertEquals(AppWindowRules.Check.UNTESTED, c(false, true, false, false, null))
        assertEquals(AppWindowRules.Check.UNTESTED, c(false, false, true, false, null))
        assertEquals(AppWindowRules.Check.UNTESTED, c(false, false, false, true, null))     // Samsung pop-up view, not tested
        assertEquals(AppWindowRules.Check.FAILED, c(true, true, false, false, false))
        assertTrue(AppWindowRules.floatUsable(AppWindowRules.floatCheck(true, false, false, false, null)))
        assertFalse(AppWindowRules.floatUsable(AppWindowRules.floatCheck(true, true, false, false, false)))
        assertFalse(AppWindowRules.floatUsable(AppWindowRules.floatCheck(false, false, false, false, null)))
    }

    @Test fun aTestCountsOnlyForTheSettingsItRanWith() {
        val a = AppWindowRules.floatFingerprint(true, false, "14")
        assertNotNull(a)
        assertFalse(a == AppWindowRules.floatFingerprint(false, false, "14"))
        assertFalse(a == AppWindowRules.floatFingerprint(true, false, "15"))
        assertEquals(a, AppWindowRules.floatFingerprint(true, false, "14"))
    }
}
