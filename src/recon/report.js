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

module.exports = { buildReport, toMarkdown, retest };
