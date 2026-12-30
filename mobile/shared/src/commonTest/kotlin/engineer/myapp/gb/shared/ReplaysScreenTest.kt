package engineer.myapp.gb.shared

import kotlin.test.*

class ReplaysScreenTest {
    private val inputs = listOf(ReplayInput("lead_type", "kapper", "", false), ReplayInput("city", "Ede", "", false))

    @Test fun readsTheSavedJobsAndTellsAnErrorFromAnEmptyList() {
        val got = ReplayJson.replays("""{"replays":[{"replayId":"rp-1","name":"Leads","site":"google.com","inputs":[{"name":"city","example":"Ede"}],"returnsRows":["name","phone"],"sends":false,"health":"worked 2 of 2 times"}]}""")!!
        assertEquals("google.com", got[0].where); assertEquals(listOf("name", "phone"), got[0].columns); assertFalse(got[0].sends)
        assertEquals(0, ReplayJson.replays("""{"replays":[]}""")!!.size)
        assertNull(ReplayJson.replays("""{"error":"Unauthorized"}""")); assertEquals("Unauthorized", ReplayJson.error("""{"error":"Unauthorized"}"""))
        assertTrue(ReplayJson.error("<html>").isNotBlank())
    }

    @Test fun manyCitiesBecomeOneRunEachWithoutDoublesOrEmptyLines() {
        val sets = ReplayJson.sets(inputs, mapOf("lead_type" to "kapper", "city" to "Ede\n\n Zwolle \nEde"), "city")
        assertEquals(listOf("Ede", "Zwolle"), sets.map { it["city"] }); assertTrue(sets.all { it["lead_type"] == "kapper" })
        assertEquals("""{"replayId":"rp-1","runs":[{"lead_type":"kapper","city":"Ede"},{"lead_type":"kapper","city":"Zwolle"}]}""", ReplayJson.body("rp-1", sets))
        assertEquals(1, ReplayJson.sets(inputs, mapOf("lead_type" to "a\nb"), "").size)
    }

    @Test fun aRecentJobBecomesAReplayAndASchedule() {
        val r = ReplayJson.recordings("""{"recordings":[{"sessionId":"s-1","at":"2026-12-30T22:28:12.336Z","site":"facebook.com","stepList":["1. open x"],"inputs":[{"name":"search","example":"bouw"}]}]}""")!![0]
        assertEquals("2026-12-30 22:28", r.at); assertEquals("bouw", r.inputs[0].example); assertNull(ReplayJson.recordings("<html>"))
        assertEquals("lead_type", ReplayJson.inputName(" Lead type ")); assertEquals("city", ReplayJson.inputName("2 City!")); assertEquals("", ReplayJson.inputName("12"))
        assertEquals("""{"sessionId":"s-1","name":"Groups","inputs":[{"name":"topic","example":"bouw"}]}""", ReplayJson.saveBody("s-1", " Groups ", listOf("topic" to "bouw")))
        assertEquals("""{"every":"day","at":"07:30","runs":[{"topic":"a"}]}""", ReplayJson.scheduleBody("day", "07:30", 0, listOf(mapOf("topic" to "a"))))
        assertEquals("""{"every":"off"}""", ReplayJson.scheduleBody("off", "", 0, emptyList()))
        assertTrue(ReplayJson.isTime("23:59")); assertFalse(ReplayJson.isTime("24:00")); assertFalse(ReplayJson.isTime("8:00"))
        assertEquals("A", ReplayJson.finds("""{"scheduled":{"newest":[{"name":"A"}]}}""")[0]["name"]); assertEquals(0, ReplayJson.finds("{}").size)
    }

    @Test fun aRunIsToldInWordsAndItsTableIsSafeForASpreadsheet() {
        val held = ReplayJson.run("""{"runId":"rr-1","state":"waiting_to_send","steps":"4 of 6 done"}""")!!
        assertTrue(held.message.contains("Nothing was sent"))
        val done = ReplayJson.run("""{"runId":"rb-1","state":"done","finished":"2 of 2","rows":[{"name":"A \"B\"","phone":"+48 1"}],"runs":[{"state":"failed","error":"signed out"}]}""")!!
        assertEquals("signed out", done.message)
        assertEquals("\"name\",\"phone\"\r\n\"A \"\"B\"\"\",\"'+48 1\"", ReplayJson.csv(done.columns, done.rows))
        assertNull(ReplayJson.run("""{"error":"x"}"""))
    }

    @Test fun aHubThatRestartsIsAskedAgain() {
        assertTrue(ReplayJson.away("") && ReplayJson.away("Bad Gateway") && ReplayJson.away("""{"error":"The hub did not answer. Try again in a moment."}"""))
        assertFalse(ReplayJson.away("""{"error":"topic is missing"}""") || ReplayJson.away("""{"replays":[]}"""))
    }
}
