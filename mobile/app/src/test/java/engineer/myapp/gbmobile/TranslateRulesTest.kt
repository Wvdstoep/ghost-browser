package engineer.myapp.gbmobile

import engineer.myapp.gbmobile.TranslateRules.Decision
import engineer.myapp.gbmobile.TranslateRules.Detected
import org.junit.Assert.*
import org.junit.Test

/** 1.03 (2026-12-02): whole-page translation on the phone; the rules the translate bar follows. */
class TranslateRulesTest {
    private val supported = setOf("en", "nl", "pl", "de", "he", "id", "no", "zh")

    @Test fun languageCodesFromAndroidAndMlKitMeanTheSameLanguage() {
        assertEquals("pl", TranslateRules.normalize("pl-PL"))
        assertEquals("nl", TranslateRules.normalize("nl_BE"))
        assertEquals("he", TranslateRules.normalize("iw"))          // Android's old Hebrew
        assertEquals("id", TranslateRules.normalize("in"))
        assertEquals("no", TranslateRules.normalize("nb"))
        assertEquals("zh", TranslateRules.normalize("zh-Latn"))
        assertNull(TranslateRules.normalize("und"))
        assertNull(TranslateRules.normalize(""))
        assertNull(TranslateRules.normalize(null))
    }

    @Test fun theTargetIsTheChosenLanguageElseTheDevicesElseEnglish() {
        assertEquals("nl", TranslateRules.targetFor(TranslateSettings(target = "nl"), "pl", supported))
        assertEquals("pl", TranslateRules.targetFor(TranslateSettings(), "pl", supported))
        assertEquals("en", TranslateRules.targetFor(TranslateSettings(), "xx", supported))   // a device language ML Kit lacks
        assertEquals("pl", TranslateRules.targetFor(TranslateSettings(target = "xx"), "pl", supported))
    }

    @Test fun aSiteIsItsHostWithoutWwwOrPort() {
        assertEquals("gov.pl", TranslateRules.siteKey("https://www.gov.pl/web/gov?x=1#a"))
        assertEquals("nos.nl", TranslateRules.siteKey("http://user@NOS.nl:8080/x"))
        assertNull(TranslateRules.siteKey("file:///android_asset/home.html"))
        assertNull(TranslateRules.siteKey(null))
        assertTrue(TranslateRules.isWebPage("https://a.b"))
        assertFalse(TranslateRules.isWebPage("file:///android_asset/home.html"))
    }

    @Test fun mlKitDecidesWhenSureThePagesOwnLangOnlyBacksItUp() {
        assertEquals(Detected("pl", true), TranslateRules.resolve("pl", 0.93f, "", supported))
        assertEquals(Detected("pl", true), TranslateRules.resolve("pl", 0.40f, "pl-PL", supported))   // unsure, page agrees
        assertEquals(Detected("pl", false), TranslateRules.resolve("pl", 0.40f, "en", supported))
        assertEquals(Detected("nl", false), TranslateRules.resolve(null, 0f, "nl", supported))        // ML Kit had nothing
        assertEquals(Detected(null, false), TranslateRules.resolve("xx", 0.99f, "", supported))       // not translatable
    }

    @Test fun theBarOffersAutoTranslatesOrStaysQuiet() {
        val s = TranslateSettings(always = setOf("de"), never = setOf("en"), neverSites = setOf("nos.nl"))
        assertEquals(Decision.OFFER, TranslateRules.decide(Detected("pl", true), "nl", "gov.pl", s))
        assertEquals(Decision.AUTO, TranslateRules.decide(Detected("de", true), "nl", "spiegel.de", s))
        assertEquals(Decision.SAME, TranslateRules.decide(Detected("nl", true), "nl", "nu.nl", s))
        assertEquals(Decision.NEVER_LANG, TranslateRules.decide(Detected("en", true), "nl", "bbc.co.uk", s))
        assertEquals(Decision.NEVER_SITE, TranslateRules.decide(Detected("pl", true), "en", "nos.nl", s))
        assertEquals(Decision.UNSURE, TranslateRules.decide(Detected("pl", false), "nl", "x.pl", s))
        assertEquals(Decision.UNSURE, TranslateRules.decide(Detected(null, false), "nl", "x.pl", s))
        assertEquals(Decision.PAGE_SAYS_NO, TranslateRules.decide(Detected("pl", true), "nl", "x.pl", s, pageSaysNo = true))
        // Like Chrome: the next page in the language this tab was translated from is translated without asking.
        assertEquals(Decision.AUTO, TranslateRules.decide(Detected("pl", true), "nl", "gov.pl", s, stickyFrom = "pl"))
        assertTrue(TranslateRules.showsBar(Decision.OFFER)); assertTrue(TranslateRules.showsBar(Decision.AUTO))
        assertFalse(TranslateRules.showsBar(Decision.SAME)); assertFalse(TranslateRules.showsBar(Decision.UNSURE))
    }

    @Test fun alwaysAndNeverExcludeEachOther() {
        var s = TranslateSettings(never = setOf("pl"))
        s = TranslateRules.withAlways(s, "pl", true)
        assertEquals(setOf("pl"), s.always); assertEquals(emptySet<String>(), s.never)
        s = TranslateRules.withNever(s, "pl", true)
        assertEquals(emptySet<String>(), s.always); assertEquals(setOf("pl"), s.never)
        s = TranslateRules.withNever(s, "pl", false)
        assertEquals(emptySet<String>(), s.never)
        s = TranslateRules.withNeverSite(s, "gov.pl", true)
        assertEquals(setOf("gov.pl"), s.neverSites)
        assertEquals(emptySet<String>(), TranslateRules.withNeverSite(s, "gov.pl", false).neverSites)
    }

    @Test fun textsAreGroupedUnderTheLimitAndPreformattedOrLongOnesGoAlone() {
        val texts = listOf("a".repeat(400), "b".repeat(400), "c".repeat(400), "line1\nline2", "d", "e".repeat(1200), "f")
        val g = TranslateRules.groups(texts, maxChars = 1000)
        assertEquals(listOf(listOf(0, 1), listOf(2), listOf(3), listOf(4), listOf(5), listOf(6)), g)
        // every text exactly once, in order
        assertEquals(texts.indices.toList(), g.flatten())
        for (grp in g) if (grp.size > 1) assertTrue(grp.sumOf { texts[it].length + 1 } <= 1000)
        assertEquals(emptyList<List<Int>>(), TranslateRules.groups(emptyList()))
    }

    @Test fun aJoinedTranslationIsOnlyTrustedWhenTheLinesStillMatch() {
        assertEquals(listOf("Hallo", "Wereld"), TranslateRules.splitJoined("Hallo\nWereld", 2))
        assertNull(TranslateRules.splitJoined("Hallo Wereld", 2))          // the translator merged the lines
        assertNull(TranslateRules.splitJoined("a\nb\nc", 2))
    }

    @Test fun progressCountsDoneAgainstWhatIsLeft() {
        assertEquals(0, TranslateRules.percent(0, 100))
        assertEquals(75, TranslateRules.percent(300, 100))
        assertEquals(100, TranslateRules.percent(10, 0))
        assertEquals(100, TranslateRules.percent(0, 0))
    }
}
