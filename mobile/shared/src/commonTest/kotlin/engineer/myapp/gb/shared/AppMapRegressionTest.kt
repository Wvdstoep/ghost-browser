package engineer.myapp.gb.shared

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class AppMapRegressionTest {
    @Test
    fun emptyHistoryDoesNotInventEvidenceForPreviouslyHardcodedDomains() {
        for (domain in listOf("nexorascientific.com", "my-app.engineer", "example.org")) {
            val map = parseAppMapFromChat("https://$domain", emptyList())
            assertEquals(domain, map.domain)
            assertTrue(map.ports.isEmpty(), domain)
            assertTrue(map.findings.isEmpty(), domain)
            assertTrue(map.probedEndpoints.isEmpty(), domain)
            assertTrue(map.vectors.all { it.status == AuditVectorStatus.PENDING }, domain)
            assertEquals(-1, map.postureScore)
            assertEquals(-1, map.exploitabilityScore)
        }
    }

    @Test
    fun mentioningAnAuditDoesNotInventResults() {
        val turn = AssistantTurn(role = "assistant", text = "Run TLS and SSTI audit for example.org", t = 0)
        val map = parseAppMapFromChat("https://example.org", listOf(turn))
        assertTrue(map.findings.isEmpty())
        assertTrue(map.vectors.all { it.status == AuditVectorStatus.PENDING })
    }

    @Test
    fun noExampleTargetsAreSeededAsAuditedApps() {
        assertTrue(DEFAULT_MANAGED_APPS.isEmpty())
    }

    @Test
    fun endpointWithoutObservedStatusDoesNotBecomeA200() {
        val step = AssistantStep("gb_pipeline_deep_spider", "", "example.org", "GET /api/admin")
        val turn = AssistantTurn(role = "assistant", text = "example.org", t = 0, steps = listOf(step))
        val map = parseAppMapFromChat("https://example.org", listOf(turn))
        assertTrue(map.probedEndpoints.isEmpty())
    }

    @Test
    fun rangeDiscoveryAppRetainsItsEvidenceLink() {
        val source = ManagedAppTarget("range-42", "192.0.2.8", "http://192.0.2.8/", false,
            category = "Range discovery", sourceEvidenceId = 42, sourceCidr = "192.0.2.0/24")
        val decoded = decodeManagedApps(encodeManagedApps(listOf(source))).single()
        assertEquals(source, decoded)
        assertEquals(-1, decodeManagedApps("old|||Legacy|||https://legacy.example").single().sourceEvidenceId)
    }

    @Test
    fun aRunWithoutAnAgentFillsTheSheetFromTheServer() {
        val sheet = "G\t85\tB\nV\thttp_headers\tUNSAFE\t1 found: Missing header\t2026-12-27 17:00 UTC\tLOW: Missing header\n" +
            "V\tpolyglot_ssti\tSAFE\tRan, nothing found\t2026-12-27 17:00 UTC\nV\tnot_a_vector\tSAFE\tx\ty\n" +
            "S\tmail.example.org\nP\tPort 25/TCP smtp\nR\t/login\nE\t/api/x\tGET\t401\tPROTECTED\t\nF\tMissing header\tLOW\nH\tFull recon\t32 checks"
        val map = mergeServerAppMap(parseAppMapFromChat("https://example.org", emptyList()), sheet)
        assertEquals(85, map.postureScore); assertEquals("B", map.exploitabilityGrade)
        assertEquals(2, map.completedVectorsCount); assertEquals(1, map.unsafeVectorsCount); assertEquals(1, map.safeVectorsCount)
        assertEquals(listOf("mail.example.org"), map.subdomains); assertEquals(listOf("Port 25/TCP smtp"), map.ports)
        assertEquals(listOf("/login"), map.routes); assertEquals(401, map.probedEndpoints.single().status)
        assertEquals("Missing header", map.findings.single().first); assertEquals(1, map.historyRuns.size)
    }

    @Test
    fun withoutAServerAnswerTheSheetClaimsNothing() {
        val base = parseAppMapFromChat("https://example.org", emptyList())
        assertEquals(base, mergeServerAppMap(base, null)); assertEquals(base, mergeServerAppMap(base, ""))
    }
}
