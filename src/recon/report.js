'use strict';
/*
 * THE CLIENT REPORT AND THE RETEST (2026-12-27).
 *
 * buildReport() turns everything kept for a target — every tool's findings (targetWorkspace.allFindings), the attack
 * chains over them, and the scorecard — into one structured report and a Markdown rendering: an executive summary in
 * plain words, findings grouped by severity with their evidence hash, the attack chains with their containment advice,
 * and (if a retest was run) what is fixed and what is still open. It writes nothing out; the caller exports it (the
 * connector, the console, a PDF). retest() re-runs the recorded tools against the target and says, per finding,
 * whether it survived — the "fixed / still open" document a second visit produces.
 */
const workspace = require('./targetWorkspace');
const chainsMod = require('./attackChains');

const SEV_ORDER = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];
const sevRank = (s) => { const i = SEV_ORDER.indexOf(String(s || 'INFO').toUpperCase()); return i < 0 ? 4 : i; };

/** → { target, generatedAt, summary, scores, findings:[by severity], chains, retest } */
function buildReport(targetUrl, { engagement = null, retest = null, days = 3650 } = {}) {
  const ws = workspace.getTargetWorkspace(targetUrl);
  if (!ws) return { error: 'no recon recorded for this target' };
  const since = Date.now() - days * 24 * 3600 * 1000;
  const entries = (ws.allFindings || []).filter((e) => Date.parse(e.lastSeen) >= since);
  const findings = entries.map((e) => ({ ...e.finding, fingerprint: e.fingerprint, source: e.source, firstSeen: e.firstSeen, lastSeen: e.lastSeen }))
    .sort((a, b) => sevRank(a.severity) - sevRank(b.severity));
  const bySev = {}; for (const s of SEV_ORDER) bySev[s] = findings.filter((f) => String(f.severity || 'INFO').toUpperCase() === s);
  const chains = chainsMod.correlate(findings.map((f) => ({ ...f }))).chains;
  const counts = Object.fromEntries(SEV_ORDER.map((s) => [s, bySev[s].length]));
  const exploitable = findings.filter((f) => (f.category || '') === 'EXPLOITABLE_VULNERABILITY' && sevRank(f.severity) <= 2).length;
  const summary = {
    headline: counts.CRITICAL || counts.HIGH ? `${counts.CRITICAL} critical and ${counts.HIGH} high findings need attention` : exploitable ? 'some exploitable weaknesses were found' : findings.length ? 'only hardening items were found' : 'no findings recorded',
    findings: findings.length, exploitable, chains: chains.length,
    scanned: (ws.history || []).length, sources: [...new Set(entries.map((e) => e.source))],
  };
  return {
    target: ws.domain || targetUrl, generatedAt: new Date().toISOString(),
    engagement: engagement ? { id: engagement.id, client: engagement.client, authorisedBy: engagement.authorisedBy, window: engagement.window } : null,
    scores: ws.scores || null, summary, counts,
    findings: SEV_ORDER.flatMap((s) => bySev[s]),
    chains: chains.map((c) => ({ id: c.id, title: c.title, severity: c.severity, why: c.why, rests: c.rests, validate: c.validate, contain: c.contain, status: c.status })),
    retest: retest || null,
  };
}

function toMarkdown(r) {
  if (!r || r.error) return `# Security report\n\n${(r && r.error) || 'no data'}\n`;
  const L = [];
  L.push(`# Security audit — ${r.target}`);
  if (r.engagement) L.push(`\nClient: ${r.engagement.client}  ·  Authorised by: ${r.engagement.authorisedBy || '—'}  ·  Window: ${r.engagement.window || '—'}`);
  L.push(`\nGenerated ${r.generatedAt.slice(0, 16).replace('T', ' ')} UTC.`);
  L.push(`\n## Summary\n\n${r.summary.headline}. ${r.summary.findings} findings (${r.counts.CRITICAL} critical, ${r.counts.HIGH} high, ${r.counts.MEDIUM} medium, ${r.counts.LOW} low), ${r.summary.chains} attack chain(s), across ${r.summary.scanned} scan run(s).`);
  L.push('\n> Findings are evidence-backed leads. Confirm each before acting. A clean section means the checks that ran found nothing, not that none exists.');
  if (r.chains.length) {
    L.push('\n## Attack chains (validate before reporting as exploited)');
    for (const c of r.chains) { L.push(`\n### [${c.severity}] ${c.title}`); L.push(c.why); L.push(`\nRests on: ${c.rests.map((x) => x.title).join('; ')}.`); if (c.contain && c.contain.length) L.push(`\nContain first: ${c.contain.join('; ')}.`); }
  }
  L.push('\n## Findings');
  for (const s of SEV_ORDER) {
    const fs = r.findings.filter((f) => String(f.severity || 'INFO').toUpperCase() === s);
    if (!fs.length) continue;
    L.push(`\n### ${s} (${fs.length})`);
    for (const f of fs) L.push(`- **${f.title || f.key}**${f.cwe ? ` (${f.cwe})` : ''} — source: ${f.source}; evidence: ${f.fingerprint}`);
  }
  if (r.retest) {
    L.push('\n## Retest');
    L.push(`\nFixed: ${r.retest.fixed.length}. Still open: ${r.retest.stillOpen.length}. Could not re-check: ${r.retest.notRescanned.length}.`);
    for (const x of r.retest.stillOpen) L.push(`- STILL OPEN: ${x.title}`);
    for (const x of r.retest.fixed) L.push(`- fixed: ${x.title}`);
  }
  return L.join('\n') + '\n';
}

/**
 * Re-run the tools that produced a target's findings, then say per finding whether it survived.
 * runTool(source, target) must run that source's audit again (the operator wires it); findings are re-ingested, then
 * compared with what was there. → { fixed, stillOpen, notRescanned }
 */
async function retest(targetUrl, { runTool } = {}) {
  const before = workspace.getTargetWorkspace(targetUrl);
  if (!before) return { error: 'no recon recorded for this target' };
  const sources = [...new Set((before.allFindings || []).map((e) => e.source))].filter((s) => s && s !== 'manual' && s !== 'unknown');
  const priorByFp = new Map((before.allFindings || []).map((e) => [e.fingerprint, e.finding]));
  if (typeof runTool === 'function') { for (const s of sources) { try { await runTool(s, targetUrl); } catch { /* keep going */ } } }
  const fixed = [], stillOpen = [], notRescanned = [];
  for (const [fp, finding] of priorByFp) {
    const v = workspace.verifyFix(targetUrl, { finding: fp });
    const title = finding.title || finding.key || fp;
    if (v.status === 'verified-fixed') fixed.push({ fingerprint: fp, title });
    else if (v.status === 'still-present' || v.status === 'came-back') stillOpen.push({ fingerprint: fp, title, status: v.status });
    else notRescanned.push({ fingerprint: fp, title, why: v.why });
  }
  return { target: before.domain || targetUrl, rescanned: sources, fixed, stillOpen, notRescanned };
}

/*
 * THE CHAT ANSWER of a whole recon (owner 2026-12-27: "this is all what happens now, nothing more" — ten findings were
 * counted and none was shown). Written here once, so every surface shows the same: what the tapped prompt asked for
 * first, then every finding of THIS run with its evidence and fix, what came back clean, and what did not run.
 */
// gb_ tool -> [module, plain name]. The names in the App Map prompts; recon-director.test.js checks them against the director.
const CHECKS = {
  gb_recon: ['auditTarget', 'Perimeter (DNS, TLS, ports, headers)'], gb_audit_subdomains: ['auditPassiveSubdomains', 'Subdomains'],
  gb_audit_tls_health: ['auditTlsHealth', 'TLS and certificate'], gb_audit_service_banners: ['auditServiceBanners', 'Service versions'],
  gb_audit_subdomain_takeover: ['auditSubdomainTakeover', 'Subdomain takeover'], gb_audit_http_headers: ['auditHttpHeaders', 'HTTP headers and methods'],
  gb_audit_policy_quality: ['auditPolicyQuality', 'Security policy quality'], gb_audit_cookie_isolation: ['auditCookieIsolation', 'Cookie isolation'],
  gb_audit_token_randomness: ['auditTokenRandomness', 'Token randomness'], gb_audit_oidc: ['auditOidcDiscovery', 'OpenID configuration'],
  gb_audit_oauth_pkce: ['auditOAuthPkceAndState', 'OAuth state and PKCE'], gb_audit_webauthn: ['auditWebauthn', 'Passkeys'],
  gb_audit_semantic_surface: ['auditSemanticSurface', 'Routes and endpoints'], gb_audit_sensitive_paths: ['auditSensitivePaths', 'Sensitive files'],
  gb_audit_openapi_fuzz: ['auditOpenApiContractFuzzing', 'OpenAPI contract'], gb_audit_canary_reflection: ['auditCanaryReflections', 'Input reflection'],
  gb_audit_http_smuggling: ['auditHttpRequestSmuggling', 'HTTP request smuggling'], gb_audit_sqli_timing: ['auditSqliTimingDifferential', 'SQL injection'],
  gb_audit_polyglot_ssti: ['auditPolyglotSsti', 'Template injection'], gb_audit_auth_matrix: ['auditAuthMatrix', 'Access control'],
  gb_audit_api_versions: ['auditApiVersions', 'Old API versions'], gb_audit_graphql_resilience: ['auditGraphqlResilience', 'GraphQL limits'],
  gb_audit_web_cache: ['auditWebCacheDeception', 'Web cache deception'], gb_audit_mass_assignment: ['auditMassAssignment', 'Mass assignment'],
  gb_audit_path_traversal: ['auditPathTraversal', 'Path traversal'], gb_audit_cloud_metadata: ['auditCloudMetadataBoundaries', 'Cloud metadata access'],
  gb_audit_cswsh: ['auditCrossSiteWebSocketHijacking', 'WebSocket hijacking'], gb_audit_business_logic: ['auditBusinessLogic', 'Business logic'],
  gb_audit_dom_sinks: ['auditDomSinks', 'DOM sinks'], gb_audit_postmessage: ['auditPostMessages', 'Window messages'],
  gb_audit_browser_behavior: ['auditBrowserBehavior', 'In-browser behaviour'], gb_audit_known_libs: ['auditKnownVulnLibs', 'Known vulnerable libraries'],
  gb_audit_storage: ['auditStorageHygiene', 'Browser storage'], gb_audit_vibe_security: ['auditVibeSecurity', 'Secrets in client code'],
  gb_audit_sse: ['auditSseStreams', 'Event streams'],
};
const nameOf = (module) => { const c = Object.values(CHECKS).find((x) => x[0] === module); return c ? c[1] : module; };
// Evidence comes from the scanned site: one line, no markup of its own, a sane length.
const plain = (v, max = 320) => { const s = String(v == null ? '' : v).replace(/\s+/g, ' ').replace(/\[/g, '(').replace(/\]/g, ')').replace(/[*`|]/g, '').trim(); return s.length > max ? s.slice(0, max - 1) + '…' : s; };
const evidenceOf = (f) => plain(typeof f.evidence === 'string' ? f.evidence : f.evidence ? JSON.stringify(f.evidence)
  : f.detail && typeof f.detail === 'object' ? Object.entries(f.detail).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(' ') : typeof v === 'object' ? JSON.stringify(v) : v}`).join('; ') : f.detail);
const fixOf = (f) => { const r = f.remediation || f.fix; return plain(typeof r === 'string' ? r : r && typeof r === 'object' ? r.secondaryDefense || r.summary || '' : ''); };

/** The chat answer for a director run. `prompt` is what the person tapped or typed. → Markdown */
function toChat(r, { prompt = '' } = {}) {
  if (!r || r.error) return `Could not scan: ${plain((r && r.error) || 'no result')}`;
  const rep = r.report || {};
  const all = Array.isArray(rep.findings) ? rep.findings : [];
  // the report keeps every finding ever seen on the target; the answer is about this run
  const now = r.startedAt ? all.filter((f) => !f.lastSeen || f.lastSeen >= r.startedAt) : all;
  const older = all.length - now.length;
  const of = (s) => now.filter((f) => String(f.severity || 'INFO').toUpperCase() === s);
  const ran = r.ran || [], failed = r.failed || [], skipped = r.skipped || [];
  const L = [`### Recon on ${plain(r.target)}`];
  if (r.authed) L.push(`🔓 **Signed in** as the test account${r.profile ? ` (profile "${plain(r.profile, 40)}")` : ''} — the crawl reached pages a visitor never sees.`);
  else if (r.authedRequested) L.push(`⚠️ **Signed-in run requested, but no active login was found**${r.profile ? ` in profile "${plain(r.profile, 40)}"` : ''} — this crawl ran as a visitor. Open the sign-in browser, log in with the test account, then run again.`);
  L.push(`**${SEV_ORDER.map((s) => `${of(s).length} ${s.toLowerCase()}`).join(' · ')}**`);
  L.push(`${ran.length} checks ran in ${Math.max(1, Math.round((r.durationMs || 0) / 1000))} seconds, without an AI model.`);
  if (r.adaptive && r.adaptive.followed) L.push(`Then ${r.adaptive.followed} deeper probe(s) on endpoints the scan found` + (r.adaptive.newFindings ? ` — ${r.adaptive.newFindings} more finding(s).` : '.'));

  const tools = [...new Set(String(prompt).match(/gb_[a-z_]+[a-z]/g) || [])];
  if (tools.length) {
    L.push('', '### What you asked for');
    for (const t of tools) {
      const c = CHECKS[t];
      if (!c) { L.push(`- **${t.replace(/^gb_(audit_|pipeline_)?/, '').replace(/_/g, ' ')}**: not part of the automatic recon, so it was not run`); continue; }
      const hit = ran.find((x) => x.module === c[0]);
      const miss = failed.find((x) => x.module === c[0]) || skipped.find((x) => x.module === c[0]);
      const titles = hit ? now.filter((f) => f.source === hit.source).map((f) => plain(f.title || f.key, 120)) : [];
      L.push(`- **${c[1]}**: ${hit ? (titles.length ? titles.join('; ') : hit.findings ? `${hit.findings} finding(s)` : 'ran, nothing found') : 'did not run' + (miss ? ` (${plain(miss.why, 120)})` : '')}`);
    }
  }
  const chains = rep.chains || [];
  if (chains.length) {
    L.push('', '### Possible attack paths (not proven)');
    for (const c of chains) {
      L.push(`**${c.severity}: ${plain(c.title)}**`, '', plain(c.why), '');
      L.push(`- Based on: ${(c.rests || []).map((x) => plain(x.title, 120)).join('; ')}`);
      if ((c.validate || []).length) L.push(`- To confirm: ${c.validate.map((x) => plain(x)).join('; ')}`);
      if ((c.contain || []).length) L.push(`- First step: ${plain(c.contain[0])}`);
      L.push('');
    }
  }
  for (const s of SEV_ORDER) {
    const list = of(s); if (!list.length) continue;
    L.push('', `### ${s[0]}${s.slice(1).toLowerCase()} (${list.length})`);
    for (const f of list) {
      L.push('', `**${plain(f.title || f.key, 160)}**`, '');
      const ev = evidenceOf(f), why = plain(f.impact), fix = fixOf(f);
      if (ev) L.push(`- Found: ${ev}`);
      if (why) L.push(`- Why it matters: ${why}`);
      if (fix) L.push(`- Fix: ${fix}`);
      if (!ev && !why && !fix) L.push(`- Source: ${nameOf((ran.find((x) => x.source === f.source) || {}).module || f.source)}`);
    }
  }
  if (!now.length) L.push('', 'These checks found nothing. That does not prove there is nothing.');
  const clean = ran.filter((x) => !x.findings).map((x) => nameOf(x.module));
  if (clean.length) L.push('', `### Checked, nothing found (${clean.length})`, clean.join(', ') + '.');
  const not = [...failed, ...skipped];
  if (not.length) { L.push('', `### Did not run (${not.length})`); for (const x of not) L.push(`- ${nameOf(x.module)}: ${plain(x.why, 140)}`); }
  if (r.authedRun) {
    // the signed-in run DID run the state-changing modules it had inputs for; their findings are already in the sections above
    const ar = r.authedRun;
    if ((ar.ran || []).length) L.push('', `### Authenticated checks (signed in)`, (ar.ran).map((a) => `${plain(a.note || a.module)}${a.findings ? ` — ${a.findings} finding(s)` : ' — nothing found'}`).join('; ') + '.');
    if ((ar.needs || []).length) { L.push('', '### Still needs an input', 'These signed-in checks did not run — each needs something a crawl cannot invent:'); for (const n of ar.needs) L.push(`- ${plain(n.note || n.module)}: ${plain(n.why, 160)}`); }
  } else if ((r.authedAvailable || []).length) L.push('', '### Needs a test account', r.authedAvailable.map((a) => plain(a.note || a.module)).join(', ') + '.');
  if (older > 0) L.push('', `${older} earlier finding(s) on this target did not come back in this run.`);
  return L.join('\n') + '\n';
}

module.exports = { buildReport, toMarkdown, toChat, CHECKS, retest };
