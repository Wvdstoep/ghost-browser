package engineer.myapp.gbmobile

import engineer.myapp.gb.shared.StudentPrompt
import org.junit.Assert.*
import org.junit.Test

class StudentStepsTest {
    @Test fun theSameCallInARowIsCountedAndAnotherResetsIt() {
        val r = StudentPrompt.Repeats()
        assertEquals(listOf(0, 1, 2, 0, 0), listOf("a", "a", "a", "b", "a").map { r.say("google", it) })
    }
    @Test fun scrollingAgainIsNotALoop() { val r = StudentPrompt.Repeats(); repeat(5) { assertEquals(0, r.say("scroll", "{}")) } }
    @Test fun resultsReachTheModelNumberedWithTheirAddress() {
        val o = StudentPrompt.googleObs("x", listOf(StudentPrompt.Hit("Katalog", "https://24bartoszyce.pl/", "24b", "firmy")))
        assertEquals("google \"x\" — 1 result(s)", o.text)
        assertTrue(o.content!!.contains("[1] Katalog  (24b)\n    https://24bartoszyce.pl/\n    firmy"))
        assertTrue(StudentPrompt.soFar(listOf(o)).contains("24bartoszyce.pl"))
    }
}
