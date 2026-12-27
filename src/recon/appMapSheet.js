'use strict';
/*
 * THE APP MAP SHEET, FROM WHAT THE SERVER KEPT (owner 2026-12-27: "the bottom sheet dont get updates after runs and
 * findings"). The sheet used to read the chat's tool steps; the director runs without an agent, so there are none and
 * the sheet stayed at 0 / 51. This turns a target's workspace into the lines the sheet draws.
 *
 * Lines of tab-separated fields, first field the kind (the shared app code has no JSON reader):
 *   G posture score, exploitability grade   V vector id, SAFE|UNSAFE, summary, tested at, evidence…
 *   S subdomain   P port   R route   E path, method, status, security, finding   F title, severity   H title, text   N note
 * A vector is only reported when its check really ran without an error; everything else stays "not run".
 */
const { correlate } = require('./attackChains');

// director source -> the sheet's vector(s)
const VECTOR_OF = {
  perimeter: 'recon_perimeter', service_banners: 'ports_services', tls: 'tls_health', subdomain_takeover: 'subdomain_takeover', headers: 'http_headers',
  policy_quality: 'policy_quality', cookie_isolation: 'cookie_isolation', token_randomness: 'session_randomness', oidc: 'oauth_oidc', oauth_pkce: 'oauth_oidc',
  webauthn: 'webauthn', semantic_surface: 'spa_routes', sensitive_paths: 'spa_routes', subdomains: 'recon_perimeter', openapi: 'openapi_fuzz', canary_reflection: 'canary_ssrf',
  http_smuggling: 'http_smuggling', sqli_timing: 'sqli_timing', polyglot_ssti: 'polyglot_ssti', auth_matrix: 'auth_matrix', api_versions: 'api_versions',
  graphql: 'graphql', web_cache: 'web_cache', mass_assignment: 'mass_assignment', path_traversal: 'path_traversal', cloud_metadata: 'cloud_metadata',
  cswsh: 'cswsh', business_logic: 'business_logic', dom_sinks: 'dom_sinks', postmessage: 'postmessage', browser_behavior: 'browser_behavior',
  known_libs: 'known_libs', storage: 'storage_jwt', vibe_security: 'secret_exposure', sse: 'sse',
  csrf: 'csrf', data_retention: 'data_retention', enumeration: 'account_enumeration', password_reset: 'password_reset', refresh_tokens: 'refresh_tokens',
  session_lifecycle: 'session_lifecycle', uploads: 'uploads',
};
const RANK = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];
const sev = (f) => { const s = String((f && f.severity) || 'INFO').toUpperCase(); return RANK.includes(s) ? s : 'INFO'; };
const cell = (v, max = 300) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const when = (iso) => cell(iso).slice(0, 16).replace('T', ' ') + ' UTC';

/** The findings that are still true: the latest run of the check that made them saw them again. */
function currentFindings(ws) {
  const { checkName } = require('./targetWorkspace');
  const checks = ws.checks || {};
  return (ws.allFindings || []).filter((e) => { const c = checks[checkName(e.source)]; return !c || !c.at || e.lastSeen >= c.at; })
    .map((e) => ({ ...e.finding, source: checkName(e.source) })).sort((a, b) => RANK.indexOf(sev(a)) - RANK.indexOf(sev(b)));
}

function toSheet(ws) {
  if (!ws) return '';
  const out = [], line = (...f) => out.push(f.map((x) => cell(x)).join('\t'));
  const checks = ws.checks || {}, findings = currentFindings(ws), last = (ws.runs || [])[0];
  if (last && last.scores) line('G', last.scores.postureScore, last.scores.exploitabilityGrade);

  const byVector = {};
  for (const [source, c] of Object.entries(checks)) { const id = VECTOR_OF[source]; if (id && c.ok) (byVector[id] = byVector[id] || []).push({ source, ...c }); }
  for (const [id, cs] of Object.entries(byVector)) {
    const fs = findings.filter((f) => cs.some((c) => c.source === f.source));
    const real = fs.filter((f) => sev(f) !== 'INFO');
    line('V', id, real.length ? 'UNSAFE' : 'SAFE', real.length ? `${real.length} found: ${real.map((f) => f.title || f.key).join('; ')}` : 'Ran, nothing found',
      when(cs.map((c) => c.at).sort().pop()), ...fs.slice(0, 12).map((f) => `${sev(f)}: ${f.title || f.key}${typeof f.evidence === 'string' && f.evidence ? ` (${f.evidence})` : ''}`));
  }
  if (last) {
    const chains = correlate(findings).chains;
    line('V', 'attack_chains', chains.length ? 'UNSAFE' : 'SAFE', chains.length ? `${chains.length} possible, not proven: ${chains.map((c) => c.title).join('; ')}` : 'No findings combine into an attack path', when(last.at), ...chains.map((c) => `${c.severity}: ${c.title}`));
  }
  if (ws.lastAudited) {
    const p = ws.perimeter || {}, d = p.dnsHygiene || {}, one = (v) => (Array.isArray(v) ? v.map((x) => (x && x.exchange) || x).join(', ') : v);
    line('N', `Last checked: ${when(ws.lastAudited)}`);
    if (p.apexIp) line('N', `IP address: ${one(p.apexIp)}`);
    if (p.tlsProtocol) line('N', `TLS: ${p.tlsProtocol}`);
    if (p.mx) line('N', `Mail server: ${one(p.mx)}`);
    for (const k of ['spf', 'dmarc', 'caa']) if (d[k]) line('N', `${k.toUpperCase()}: ${one(d[k])}`);
    if (p.wildcardDns) line('N', 'Wildcard DNS is on');
  }
  for (const s of (ws.subdomains || []).slice(0, 200)) line('S', typeof s === 'string' ? s : s.subdomain);
  for (const s of (ws.services || []).slice(0, 100)) line('P', `Port ${s.port}/TCP${s.service ? ` ${s.service}` : ''}${s.banner ? `: ${s.banner}` : ''}`);
  const routes = [...(ws.spaRoutes || []), ...(ws.apiEndpoints || [])].map((r) => (typeof r === 'string' ? r : r && (r.path || r.url || r.endpoint))).filter(Boolean);
  for (const r of [...new Set(routes)].slice(0, 200)) line('R', r);
  for (const e of (ws.probedEndpoints || []).slice(0, 200)) if (e && e.path && e.status) line('E', e.path, e.method || 'GET', e.status, e.securityStatus || 'UNKNOWN', e.finding || '');
  for (const f of findings) line('F', f.title || f.key, sev(f));
  for (const r of ws.runs || []) line('H', `Full recon, ${when(r.at)}`, `${r.modules} checks, ${r.findings} findings (${RANK.filter((s) => (r.counts || {})[s]).map((s) => `${r.counts[s]} ${s.toLowerCase()}`).join(', ') || 'none'})`);
  return out.filter((l) => l.split('\t')[1]).join('\n');
}

module.exports = { toSheet, currentFindings, VECTOR_OF };
