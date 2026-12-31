package engineer.myapp.gbmobile

import engineer.myapp.gb.shared.GemmaSteps
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class GemmaStepsTest {
    private val page = "1. Chicken | Krasickiego 13 | telefon 506 466 937\n2. Agros | Kołłątaja 20 | telefon 89 527 43 21"

    @Test fun everyToolIsValidJson() {
        for (t in GemmaSteps.TOOLS) { val j = JSONObject(t.json); assertEquals(t.name, j.getString("name")); assertNotNull(j.getJSONObject("parameters").getJSONArray("required")) }
        assertEquals("integer", JSONObject(GemmaSteps.TOOLS.first { it.name == "click" }.json).getJSONObject("parameters").getJSONObject("properties").getJSONObject("index").getString("type"))
    }
    @Test fun aNumberThatIsOnNoPageIsNamed() {
        assertEquals(listOf("600 111 222"), GemmaSteps.notOnAnyPage("Chicken 506 466 937, Nowak 600 111 222", listOf(page)))
        assertTrue(GemmaSteps.checked("Nowak 600 111 222", listOf(page)).contains("did not see 600 111 222"))
    }
    @Test fun aNumberFromThePageMayBeWrittenDifferently() {
        assertEquals(emptyList<String>(), GemmaSteps.notOnAnyPage("Chicken: +48 506466937\nAgros: 89-527-43-21\nKrasickiego 13, 2 of 25", listOf(page)))
        assertEquals("ok", GemmaSteps.checked("ok ", listOf(page)))
    }
    @Test fun aListIsPreferredOverTheText() {
        assertTrue(GemmaSteps.page("T", "https://a.pl", page, "flat").contains("1. Chicken"))
        assertTrue(GemmaSteps.page("T", "https://a.pl", "", "flat  text ".repeat(20)).endsWith("flat text flat text"))
        assertTrue(GemmaSteps.page("T", "https://a.pl", "", "Accept cookies to continue.").contains("Read another result"))
    }
    @Test fun aFullConversationStartsAgainWithTheNewestResults() {
        val r = GemmaSteps.restart("the job", listOf("old ".repeat(3000), "new one"), 500)
        assertTrue(r.startsWith("the job")); assertTrue(r.contains("new one")); assertFalse(r.contains("old old"))
        assertTrue(GemmaSteps.tokensOf(GemmaSteps.restart("j", listOf("x".repeat(90000)), 5000)) < 5200)
    }
    @Test fun aDownloadThatGoesOnKnowsItsFullSize() {
        assertEquals(1000L, resumeTotal(200, 0, 1000, null))
        assertEquals(1000L, resumeTotal(206, 400, 600, "bytes 400-999/1000"))
        assertEquals(1000L, resumeTotal(206, 400, 600, null))
        assertEquals(1000L, resumeTotal(200, 400, 1000, null))   // the server sent it all again
        assertEquals(-1L, resumeTotal(200, 0, -1, null))
    }
    // The three mistakes of the 2026-12-31 job test, and names the model shortened that are right.
    private val list = "9. Pszczółkowski Sp. z o.o. | Olsztyn , Lubelska 1\n25. Truck Motor Wózki Widłowe Sp. z o.o. | Olsztyn , Sprzętowa 3d | telefon 89 533 86 68\n4. Alinal-Med sp.j. NZOZ. Nałysnyk-Gacioch A., Gacioch S. | Centra medyczne | telefon 601 840 640\n5. Agnieszka Górna Gabinet | Różana 5"
    @Test fun aNumberGivenToANeighbourIsCorrected() {
        assertEquals(listOf("89 533 86 68 belongs to Truck Motor Wózki Widłowe Sp. z o.o., not to Pszczółkowski Sp. z o.o."),
            GemmaSteps.misplaced("Pszczółkowski Sp. z o.o.: telefon 89 533 86 68", listOf(list)))
        assertTrue(GemmaSteps.checked("Pszczółkowski Sp. z o.o.: 89 533 86 68", listOf(list)).contains("Correction from the page itself"))
    }
    @Test fun aShortenedNameOrOneWithoutANumberBeforeItIsRight() {
        assertEquals(emptyList<String>(), GemmaSteps.misplaced("Agnieszka Górna Gabinet: nie ma numeru\nAlinal-Med sp.j.: telefon 601 840 640\n\"Truck Motor\" 89 533 86 68", listOf(list)))
        assertEquals(emptyList<String>(), GemmaSteps.misplaced("Sprzętowa 3d: 89 533 86 68", listOf(list)))
    }
    @Test fun aCallTheEngineLeftAsTextIsRead() {
        val r = GemmaSteps.rawCall("<|tool_call>call:finish{answer:<|\"|>Oto lista, 5 firm:\n\n1. **Bożena** {x}\n   Telefon: 502 921 924<|\"|>}")!!
        assertEquals("finish", r.first); assertEquals("Oto lista, 5 firm:\n\n1. **Bożena** {x}\n   Telefon: 502 921 924", r.second["answer"])
        assertEquals(mapOf("index" to "3", "text" to "a, b", "submit" to "true"), GemmaSteps.rawCall("<|tool_call>call:type{index:3,text:<|\"|>a, b<|\"|>,submit:true}<tool_call|>")!!.second)
        assertEquals("cut off", GemmaSteps.rawCall("<|tool_call>call:finish{answer:<|\"|>cut off")!!.second["answer"])
        assertNull(GemmaSteps.rawCall("Just an answer"))
    }

    @Test fun a_number_on_the_business_own_page_is_its_own() {   // emulator, 2026-12-31: a right number was "corrected"
        val own = "Restauracja Gęś i Zając - Olsztyn / Stare Miasto\nhttps://gesizajac.pl/\n\n1. Restauracja Gęś i Zając | ul. Prosta\n2. OFERTA | menu | +48 502 352 183"
        val other = "Restauracje w Olsztynie\nhttps://spis.pl/\n\n1. Restauracja Gęś i Zając | Prosta 38\n2. Loft 2.0 | 89 111 22 33"
        assertEquals(emptyList<String>(), GemmaSteps.misplaced("Restauracja Gęś i Zając - Olsztyn / Stare Miasto\nPhone Number: +48 502 352 183", listOf(other, own)))
        // named in one list, number seen on another page that says nothing about it: no verdict
        assertEquals(emptyList<String>(), GemmaSteps.misplaced("Restauracja Gęś i Zając: +48 502 352 183", listOf(other, "Kontakt\nhttps://x.pl\n\n1. OFERTA | +48 502 352 183")))
        // the real mistake is still caught
        assertEquals(1, GemmaSteps.misplaced("Restauracja Gęś i Zając: 89 111 22 33", listOf(other)).size)
    }

    @Test fun a_number_outside_the_list_is_shown_too() {   // emulator, 2026-12-31: a restaurant's list was its menu, the number stood in the footer
        val menu = (1..6).joinToString("\n") { "$it. DANIE $it | ${it}9,00 zł | ziemniak, sos rybny, borowik, burak" }
        val p = GemmaSteps.page("Menu - Casablanca", "https://c.pl/menu", menu, "DANIE 1\n19,00 zł\nOtwarte 2026-12-31\nRezerwacja: +48 504 438 444\n+48 504 438 444\nZamek 2")
        assertTrue(p, p.endsWith("outside the list: Rezerwacja: +48 504 438 444"))
        val list = "1. A | 89 533 86 68 | Olsztyn, Lubelska 1, warsztat i sklep z częściami\n2. B | 601 840 640 | Olsztyn, Sprzętowa 3, wózki widłowe i serwis maszyn"
        assertFalse(GemmaSteps.page("t", "u", list, "A\n89 533 86 68\nB\n601 840 640").contains("outside the list"))
    }

    @Test fun an_answer_without_the_numbers_asked_for_goes_back() {
        val job = "Find 3 restaurants in Olsztyn and list their phone numbers"
        assertTrue(GemmaSteps.missing(job, "1. Loft 2.0 Phone Number: Not found on the page")!!.contains("0 of 3"))
        assertTrue(GemmaSteps.missing(job, "A 504 438 444, B not found")!!.contains("1 of 3"))
        assertEquals(null, GemmaSteps.missing(job, "A 504 438 444\nB +48 502 352 183\nC 89 533 86 68"))
        assertEquals(null, GemmaSteps.missing("Podaj numer telefonu do piekarni", "tel. 89 533 86 68"))
        assertEquals(null, GemmaSteps.missing("What does the open page sell?", "Bread"))
    }

    @Test fun every_item_numbered_one_becomes_a_count() {
        assertEquals("x\n1. A\n   Address\n2. B", GemmaSteps.numbered("x\n1. A\n   Address\n1. B"))
        assertEquals("1. A\n2. B\n1. C", GemmaSteps.numbered("1. A\n2. B\n1. C"))
    }

    @Test fun a_step_is_named_in_plain_words() {
        assertEquals("Searching Google: restauracja Olsztyn", GemmaSteps.label("google", JSONObject().put("query", "restauracja Olsztyn").toString()))
        assertEquals("Reading tripadvisor.com", GemmaSteps.label("read_page", JSONObject().put("url", "https://www.tripadvisor.com/x").toString()))
        assertEquals("Reading the page", GemmaSteps.label("read_page", "{}"))
    }

    @Test fun two_results_on_one_site_stay_two() {
        val a = engineer.myapp.gb.shared.StudentPrompt.siteResult("https://www.tripadvisor.com", 1)
        assertEquals("https://www.tripadvisor.com/#result-1", a)
        assertNotEquals(a, engineer.myapp.gb.shared.StudentPrompt.siteResult("https://www.tripadvisor.com/", 2))
        assertEquals("", engineer.myapp.gb.shared.StudentPrompt.siteResult("", 3))
    }

    @Test fun a_phone_too_small_for_the_model_is_told_so() {
        assertEquals(null, GemmaSteps.tooSmall(2482, 11600))   // 12 GB phone, E2B
        assertEquals(null, GemmaSteps.tooSmall(3486, 7600))    // 8 GB phone, E4B
        val say = GemmaSteps.tooSmall(2482, 3921)!!
        assertTrue(say, say.contains("3.9 GB") && say.contains("4.9 GB") && !say.contains("cluster"))
    }

    /* The first real job on the owner's phone (2026-12-31): it searched the web for hairdressers and never looked at websites. */
    private val leadJob = "find leads on google maps business that needs a website in Bartoszyce poland"

    @Test fun aLeadJobStartsWithTheBusinessList() {
        assertTrue(GemmaSteps.wantsNoSite(leadJob))
        assertTrue(GemmaSteps.task(leadJob).contains("Start with find_businesses") && GemmaSteps.task(leadJob).contains("six different kinds"))
        for (g in listOf("Zoek bedrijven zonder website in Hilversum", "Znajdź firmy bez strony internetowej w Olsztynie", "plumbers in Leeds that don't have a website", "garages without their own website")) assertTrue(g, GemmaSteps.wantsNoSite(g))
        for (g in listOf("Find 3 restaurants in Olsztyn and list their phone numbers", "Which website sells bread?", "What does the open page sell?")) { assertFalse(g, GemmaSteps.wantsNoSite(g)); assertEquals(g, GemmaSteps.task(g)) }
        assertTrue(GemmaSteps.task("Find 5 businesses in Ede").endsWith("Start with find_businesses."))
        assertEquals("What do leads mean on this page?", GemmaSteps.task("What do leads mean on this page?"))
    }

    @Test fun aPageOnSomebodyElsesSiteIsNoWebsite() {
        for (u in listOf("", "https://www.facebook.com/x", "https://pl-pl.facebook.com/x", "https://booksy.com/pl-pl/1", "https://warsztat.pkt.pl/a", "https://salon.business.site/")) assertFalse(u, GemmaSteps.ownSite(u))
        for (u in listOf("https://bosch-anusewicz.pl/", "http://www.hydraulik-olsztyn.pl?x=1", "https://mybooking.eu", "https://notfacebook.pl")) assertTrue(u, GemmaSteps.ownSite(u))
    }

    private val garages = listOf(
        GemmaSteps.Place("Auto Serwis Ławrynowicz", "Auto repair shop", "Kętrzyńska 43", "+48897620000", "", "4.5", 87),
        GemmaSteps.Place("Bosch Car Service Anusewicz", "Auto repair shop", "Strefowa 1", "+48897621111", "https://www.anusewicz.pl/", "4.7", 91),
        GemmaSteps.Place("Max-Mir", "Mechanic", "Struga 15B", "", "https://facebook.com/maxmir"))

    @Test fun theListSaysWhoHasNoWebsiteAndWhoseNumberIsWhose() {
        val t = GemmaSteps.placesText(listOf("mechanik"), "Bartoszyce", garages, true)
        assertTrue(t, t.startsWith("Google's business list for mechanik in Bartoszyce: 3 businesses, 2 without a website of their own."))
        assertTrue(t, t.contains("1. Auto Serwis Ławrynowicz | Auto repair shop | Kętrzyńska 43 | phone +48897620000 | no website | 4.5 stars (87)"))
        assertTrue(t, t.contains("2. Max-Mir | Mechanic | Struga 15B | no phone number on Google | no website of its own, only a page on facebook.com"))
        assertFalse(t, t.contains("Anusewicz"))
        assertTrue(GemmaSteps.placesText(listOf("mechanik"), "Bartoszyce", garages, false).contains("website anusewicz.pl"))
        assertTrue(GemmaSteps.placesText(listOf("x"), "Y", emptyList(), true).contains("Try another kind"))
        // the check on neighbours' numbers reads this list too
        assertEquals(1, GemmaSteps.misplaced("Max-Mir: +48897620000", listOf(t)).size)
    }

    @Test fun theAnswerToALeadJobIsTheListItself() {
        val a = GemmaSteps.leads(garages)
        assertTrue(a, a.startsWith("2 businesses without a website of their own, out of 3 on Google Maps:") && a.contains("1. Auto Serwis Ławrynowicz") && !a.contains("Anusewicz"))
        assertTrue(GemmaSteps.moreKinds(leadJob, 2, 1)!!.contains("other kinds"))
        assertNull(GemmaSteps.moreKinds(leadJob, 9, 1)); assertNull(GemmaSteps.moreKinds(leadJob, 0, 6)); assertNull(GemmaSteps.moreKinds("Find a baker in Ede", 0, 0))
    }

    @Test fun severalKindsInOneCallAndTheAddressOfTheList() {
        assertEquals(listOf("mechanik", "hydraulik"), GemmaSteps.kinds(" mechanik, hydraulik ,Mechanik,"))
        assertEquals(6, GemmaSteps.kinds("a,b,c,d,e,f,g").size)
        val enc = { s: String -> java.net.URLEncoder.encode(s, "UTF-8") }
        assertEquals("https://www.google.com/search?q=mechanik+Bartoszyce&udm=1&hl=en&gl=pl&start=10", GemmaSteps.placesUrl("mechanik", "Bartoszyce", "PL", 10, enc))
        assertEquals("https://www.google.com/search?q=kapper+Ede&udm=1&hl=en", GemmaSteps.placesUrl("kapper", "Ede", "Netherlands", 0, enc))
        assertEquals("Looking on Google Maps: mechanik in Ede", GemmaSteps.label("find_businesses", "{\"what\":\"mechanik\",\"town\":\"Ede\"}"))
    }
}
