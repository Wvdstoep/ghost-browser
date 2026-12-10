package engineer.myapp.gbmobile

import engineer.myapp.gbmobile.AppAllowRules.Verdict
import org.junit.Assert.*
import org.junit.Test

/** 2026-12-02: Ghost Browser controls the apps the owner allows; the pure rules behind the /v1/app paths. */
class AppControlRulesTest {

    // ── the allow list is the only gate ──
    @Test fun onlyAppsOnTheAllowListMayBeUsed() {
        val allowed = setOf("com.google.android.deskclock", "com.google.android.contacts")
        assertEquals(Verdict.OK, AppAllowRules.check("com.google.android.deskclock", allowed))
        assertEquals(Verdict.NOT_ALLOWED, AppAllowRules.check("com.google.android.apps.messaging", allowed))
        assertEquals(Verdict.NONE, AppAllowRules.check(null, allowed))
        assertEquals(Verdict.NONE, AppAllowRules.check("", allowed))
        assertEquals(Verdict.NOT_ALLOWED, AppAllowRules.check("com.google.android.deskclock", emptySet()))
    }

    @Test fun noAppIsSpecialEveryAppCanBeAllowed() {
        // owner 2026-12-02: "don't add restrictions at all" — banking, Settings and Ghost Browser itself included
        for (p in listOf("engineer.myapp.gbmobile", "com.android.settings", "pl.mbank", "com.x8bit.bitwarden"))
            assertEquals(p, Verdict.OK, AppAllowRules.check(p, setOf(p)))
    }

    @Test fun aRefusalTellsTheOwnerWhereToSwitchTheAppOn() {
        val w = AppAllowRules.refusal(Verdict.NOT_ALLOWED, "Messages", "com.google.android.apps.messaging")
        assertTrue(w, w.startsWith("Messages is not on your allow list"))
        assertTrue(w.contains("Control other apps"))
        assertTrue(AppAllowRules.refusal(Verdict.NONE, null, null).contains("app_open"))
        assertEquals("", AppAllowRules.refusal(Verdict.OK, "x", "x"))
    }

    // ── the node tree as numbered elements ──
    private fun b(x: Int, y: Int, w: Int = 100, h: Int = 50) = intArrayOf(x, y, w, h)

    private val calc = AppNode(className = "android.widget.FrameLayout", bounds = b(0, 0, 1080, 2400), children = listOf(
        AppNode(className = "android.widget.TextView", text = "12", id = "com.calc:id/result", bounds = b(0, 200, 1080, 150)),
        AppNode(className = "android.widget.LinearLayout", bounds = b(0, 800, 1080, 1200), children = listOf(
            AppNode(className = "android.widget.Button", text = "1", clickable = true, id = "com.calc:id/digit_1", bounds = b(0, 800)),
            AppNode(className = "android.widget.ImageButton", desc = "plus", clickable = true, bounds = b(100, 800)),
            AppNode(className = "android.widget.Button", text = "=", clickable = true, bounds = b(200, 800)),
            AppNode(className = "android.view.View", bounds = b(300, 800)),                         // says nothing, does nothing
            AppNode(className = "android.widget.Button", text = "hidden", clickable = true, visible = false, bounds = b(400, 800)),
        )),
        AppNode(className = "android.widget.EditText", hint = "Search contacts", editable = true, clickable = true, focused = true, bounds = b(0, 100, 1080, 80)),
        AppNode(className = "android.widget.EditText", text = "••••", password = true, editable = true, bounds = b(0, 2000, 1080, 80)),
        AppNode(className = "android.widget.Switch", text = "Wi-Fi", checkable = true, checked = true, clickable = true, bounds = b(0, 2100, 1080, 80)),
        AppNode(className = "androidx.recyclerview.widget.RecyclerView", scrollable = true, bounds = b(0, 2200, 1080, 200), children = listOf(
            AppNode(className = "android.widget.LinearLayout", clickable = true, bounds = b(0, 2200, 1080, 100), children = listOf(
                AppNode(className = "android.widget.TextView", text = "Anna", bounds = b(0, 2200)),
                AppNode(className = "android.widget.TextView", text = "+48 600", bounds = b(200, 2200)),
            )),
            AppNode(className = "android.widget.LinearLayout", bounds = b(0, 2300, 1080, 100)),
        )),
    ))

    @Test fun elementsAreNumberedFromOneInTreeOrderWithTheirRoles() {
        val els = AppElements.flatten(calc)
        val brief = els.map { "${it.i}:${it.role}:${it.text.ifBlank { it.desc }}" }
        assertEquals(listOf(
            "1:text:12", "2:button:1", "3:button:plus", "4:button:=", "5:field:", "6:field:••••",
            "7:switch:Wi-Fi", "8:list:", "9:item:Anna +48 600", "10:text:Anna", "11:text:+48 600",
        ), brief)
        assertEquals("com.calc:id/digit_1", els[1].id)
        assertEquals("Search contacts", els[4].hint)
        assertTrue(els[4].focused && els[4].editable)
        assertEquals(true, els[6].checked)
        assertNull(els[0].checked)          // not checkable: null, not false
        assertTrue(els[7].scrollable)
    }

    @Test fun passwordFieldsSayWhatAndroidExposesAndAreMarked() {
        val pw = AppElements.flatten(calc).first { it.password }
        assertEquals("••••", pw.text)
        assertTrue(pw.editable)
    }

    @Test fun hiddenAndEmptyNodesAreLeftOutAndMaxIsRespected() {
        val els = AppElements.flatten(calc)
        assertNull(els.firstOrNull { it.text == "hidden" })
        assertEquals(3, AppElements.flatten(calc, max = 3).size)
        assertTrue(AppElements.flatten(null).isEmpty())
    }

    @Test fun theVisibleTextReadsTopToBottomThenLeftToRight() {
        val t = AppElements.readingText(calc).lines()
        assertEquals("12", t[0])
        assertEquals(listOf("1", "plus", "="), t.subList(1, 4))
        assertTrue(t.indexOf("Anna") < t.indexOf("+48 600"))
    }

    @Test fun tapByTextPrefersExactWordsOnSomethingTappable() {
        val els = AppElements.flatten(calc)
        assertEquals("=", AppElements.findByText(els, "=")!!.text)
        assertEquals("plus", AppElements.findByText(els, "PLUS")!!.desc)
        assertEquals("item", AppElements.findByText(els, "anna")!!.role)     // the row, not its label
        assertNull(AppElements.findByText(els, "nothing like this"))
        assertNull(AppElements.findByText(els, "  "))
    }

    @Test fun aPointFindsTheSmallestElementUnderIt() {
        val els = AppElements.flatten(calc)
        assertEquals("1", AppElements.atPoint(els, 50, 820)!!.text)
        assertEquals("Anna", AppElements.atPoint(els, 50, 2220)!!.text)
        assertNull(AppElements.atPoint(els, 5000, 5000))
    }

    // ── the log never keeps screen or typed text ──
    @Test fun theLogSaysWhatWasDoneNotWhatWasTyped() {
        assertEquals("typed 12 characters", AppLogText.typed(12))
        assertEquals("typed 1 character", AppLogText.typed(1))
        assertEquals("tapped \"Search\"", AppLogText.action("tap", "Search", ""))
        assertEquals("long-pressed \"Anna\"", AppLogText.action("longtap", "Anna", ""))
        assertEquals("read the screen (23 elements)", AppLogText.action("read", "", "23 elements"))
        assertEquals("typed 5 characters into \"Search contacts\"", AppLogText.action("type", "Search contacts", AppLogText.typed(5)))
        assertEquals("scrolled down (moved)", AppLogText.action("scroll", "down", "moved"))
        assertEquals("took a screenshot", AppLogText.action("screenshot", "", ""))
        assertEquals("send_button", AppLogText.target(null, null, "com.app:id/send_button"))
        assertEquals(40, AppLogText.target("x".repeat(100), null, null).length)
    }
}
