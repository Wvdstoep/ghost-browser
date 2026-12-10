'use strict';
/*
 * compliance.js — the Compliance-APK scanner as tools of this browser (2026-11-28).
 *
 * Compliance-APK (since 2026-11-29 inside nis2-wegwijzer.nl, the owner's workspace app compliance-apk/) scans a company
 * website PASSIVELY and keeps a verdict per company. Its spec (compliance-apk/docs/mcp-tools.md) asks for
 * five tools next to the browser tools; they are routes here and MCP tools in mcp.js.
 *
 * THE KEY. The app's API token is stored as the connector "compliance" (connectors.js, mode 0600 on the
 * profile volume), put there by the owner on /compliance-connect.html. It is only ever sent to that one
 * base URL and never returned by any route or tool. The tools are listed only on a browser that has it.
 *
 * THE BROWSER TEST runs here, in-process: a clean session (no profile, no login), one navigation to a
 * public page of the scanned domain, axe-core evaluated in the page, the session closed. axe is fetched
 * from the app's /axe/inject.js and evaluated directly, so a site's Content-Security-Policy cannot block
 * it. No clicks, no forms: exactly the passive rule of the spec. No generic "run a script" tool is exposed.
 */
const CONNECTOR = 'compliance';
const DEFAULT_BASE = 'https://nis2-wegwijzer.nl';   // Compliance-APK runs inside the NIS2-wegwijzer app since 2026-11-29

function err(status, message, code) { return Object.assign(new Error(message), { status, code }); }

/** The host of the URL must be the scan's domain, www. + it, or a subdomain of it (the server says url_mismatch otherwise). */
function belongsTo(url, domain) {
  let h; try { h = new URL(url).hostname.toLowerCase(); } catch { return false; }
  const d = String(domain || '').toLowerCase();
  return !!d && (h === d || h.endsWith('.' + d));
}

/* Trimmed results for the model: the facts, never headers, raw evidence or the token. */
function scanSummary(scan) {
  if (!scan) return null;
  const categories = {};
  for (const [k, c] of Object.entries(scan.categories || {})) {
    categories[k] = { verdict: c.verdict || null, status: c.status || null,
      findings: (scan.findings || []).filter((f) => f.category === k).map((f) => `${f.severity}${f.legal ? ` [${f.legal.status}]` : ''}: ${f.title_nl}${f.count > 1 ? ` (${f.count}x)` : ''}`) };
  }
  return { scanId: scan.id, companyId: scan.companyId, domain: scan.domain, status: scan.status, verdict: scan.verdict ?? null,
    score: scan.score ?? null, counts: scan.counts || null, isWebshop: scan.isWebshop ?? null, withdrawal: scan.withdrawal ?? null,
    consumers: scan.consumers ?? null, summaryNl: scan.summaryNl || null, categories,
    /* What a law requires of THIS company: verplicht / mogelijk (a fact is unknown) / aanbevolen (no legal duty). */
    ...(scan.legal ? { legal: { verdict: scan.legal.verdict, score: scan.legal.score, certain: scan.legal.certain, counts: scan.legal.counts,
      laws: scan.legal.laws, facts: scan.legal.facts, openFacts: scan.legal.openFacts } } : {}),
    ...(scan.error ? { error: scan.error } : {}) };
}

function makeCompliance({ connectors, fetchImpl = (...a) => fetch(...a), pool = null, assertPublicUrl = async () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console } = {}) {
  const conn = () => connectors.get(CONNECTOR);
  const available = () => { const c = conn(); return !!(c && c.apiKey && c.baseUrl); };

  async function api(method, path, body) {
    const c = conn();
    if (!c || !c.apiKey) throw err(409, 'Compliance-APK is not connected to this browser: the owner pastes its API token on /compliance-connect.html', 'not_connected');
    let r;
    try {
      r = await fetchImpl(c.baseUrl + path, { method, headers: { authorization: `Bearer ${c.apiKey}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(75000) });
    } catch (e) { throw err(502, `Compliance-APK did not answer: ${e.message}`, 'unreachable'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = data && data.error;
      throw err(r.status, (e && e.message) || `Compliance-APK answered ${r.status}`, (e && e.code) || 'error');
    }
    return { status: r.status, data };
  }

  /** Poll a scan until done/error (max 2 minutes, every 5 s — the spec). */
  async function waitScan(scanId) {
    const until = Date.now() + 120000;
    for (;;) {
      const { data } = await api('GET', `/api/scans/${encodeURIComponent(scanId)}`);
      const scan = data.scan || data;
      if (scan.status === 'done' || scan.status === 'error' || Date.now() > until) return scan;
      await sleep(5000);
    }
  }

  async function scanSite(input = {}) {
    const url = String(input.url || input.domain || '').trim();
    if (!url) throw err(422, 'give url: a domain or URL, e.g. fietsen.nl', 'invalid_input');
    const body = { url };
    for (const k of ['name', 'sector', 'city', 'kvk', 'leadflowLeadId', 'size', 'consumers', 'cbwSector']) if (input[k]) body[k] = String(input[k]);
    body.source = ['manual', 'leadflow', 'api'].includes(input.source) ? input.source : 'api';
    const { status, data } = await api('POST', '/api/scans?wait=true', body);
    const scan = status === 200 && data.scan ? data.scan : await waitScan(data.scanId);
    return { ...scanSummary(scan), deduplicated: !!data.deduplicated };
  }

  async function browserScan(input = {}, client = {}) {
    if (!pool) throw err(503, 'no browser on this server', 'no_browser');
    let scanId = input.scanId ? String(input.scanId) : '';
    if (!scanId) {
      if (!input.url) throw err(422, 'give scanId of a finished scan, or url to scan first', 'invalid_input');
      scanId = (await scanSite({ url: input.url })).scanId;
    }
    const scan = await waitScan(scanId);
    if (scan.status !== 'done') throw err(409, `scan ${scanId} is ${scan.status}${scan.error ? ` (${scan.error.code || scan.error.message || ''})` : ''}, not done`, 'scan_not_finished');
    const target = String(input.url && input.scanId ? input.url : (scan.finalUrl || scan.url || `https://${scan.domain}/`));
    if (!/^https?:\/\//i.test(target) || !belongsTo(target, scan.domain)) throw err(422, `${target} is not a page of ${scan.domain}`, 'url_mismatch');
    await assertPublicUrl(target);

    const c = conn();
    const axeResp = await fetchImpl(`${c.baseUrl}/axe/inject.js`, { signal: AbortSignal.timeout(20000) });
    if (!axeResp.ok) throw err(502, `could not load axe-core from Compliance-APK (${axeResp.status})`, 'axe_unavailable');
    const axeSource = await axeResp.text();

    let sessionId = null; let keep = null; let results;
    try {
      const o = await pool.createSession({ owner: client.owner || 'compliance', maxConcurrent: client.maxConcurrent || 2 });
      sessionId = o.sessionId;
      const s = pool.get(sessionId);
      keep = setInterval(() => { try { s.lastUsed = Date.now(); } catch { /* gone */ } }, 15000);
      await s.page.goto(target, { waitUntil: 'load', timeout: 45000 });
      await s.page.waitForTimeout(2500);   // late scripts and fonts: contrast is measured on what renders
      results = await s.page.evaluate(async (src) => {
        if (!window.axe) (0, eval)(src);   // eslint-disable-line no-eval
        const r = await window.axe.run(document, { resultTypes: ['violations'] });
        return { tool: 'axe-core', version: window.axe.version, url: location.href,
          violations: r.violations.slice(0, 300).map((v) => ({ id: v.id, impact: v.impact, description: v.description, help: v.help, helpUrl: v.helpUrl,
            nodes: v.nodes.slice(0, 25).map((n) => ({ target: n.target, html: String(n.html || '').slice(0, 300) })) })) };
      }, axeSource);
    } finally {
      if (keep) clearInterval(keep);
      if (sessionId) { try { await pool.close(sessionId, 'compliance browser scan finished'); } catch { /* already gone */ } }
    }
    /* A redirect off the domain (to a parking page, a shop platform's login) is not this company's page. */
    if (!belongsTo(results.url, scan.domain)) results.url = target;
    const { data } = await api('POST', `/api/scans/${encodeURIComponent(scanId)}/browser-results`, results);
    const byImpact = {};
    for (const v of results.violations) byImpact[v.impact || 'unknown'] = (byImpact[v.impact || 'unknown'] || 0) + 1;
    log.info && log.info(`[compliance] browser scan ${scan.domain}: ${results.violations.length} axe violation(s)`);
    return { ...scanSummary(data.scan || data), axe: { version: results.version, url: results.url, violations: results.violations.length, byImpact } };
  }

  async function listCompanies(q = {}) {
    const p = new URLSearchParams();
    for (const k of ['verdict', 'legal', 'q', 'status', 'sector', 'webshop', 'sort']) if (q[k]) p.set(k, String(q[k]));
    p.set('limit', String(Math.min(500, Math.max(1, Number(q.limit) || 50))));
    return (await api('GET', `/api/companies?${p}`)).data;
  }

  async function getCompany(idOrDomain) {
    if (!idOrDomain) throw err(422, 'give idOrDomain', 'invalid_input');
    const { data } = await api('GET', `/api/companies/${encodeURIComponent(String(idOrDomain))}`);
    return { company: data.company, latestScan: scanSummary(data.latestScan), scans: data.scans || [] };
  }

  const PATCHABLE = ['status', 'notes', 'name', 'sector', 'city', 'kvk', 'legalForm', 'leadflowLeadId', 'size', 'consumers', 'cbwSector'];
  async function updateCompany(input = {}) {
    if (!input.id) throw err(422, 'give id (a c_… id or a domain)', 'invalid_input');
    const body = {};
    for (const k of PATCHABLE) if (input[k] !== undefined) body[k] = input[k];
    if (!Object.keys(body).length) throw err(422, `give at least one of ${PATCHABLE.join(', ')}`, 'invalid_input');
    return (await api('PATCH', `/api/companies/${encodeURIComponent(String(input.id))}`, body)).data;
  }

  /** The owner pastes the token; it is checked against the app before it is kept. */
  async function connect({ token, baseUrl = DEFAULT_BASE } = {}) {
    const t = String(token || '').trim();
    if (!/^[A-Za-z0-9_-]{16,200}$/.test(t)) throw err(400, 'paste the API token from Compliance-APK → Instellingen', 'invalid_input');
    let base; try { const u = new URL(baseUrl); if (u.protocol !== 'https:') throw new Error(); base = u.origin; } catch { throw err(400, 'baseUrl must be an https address', 'invalid_input'); }
    const r = await fetchImpl(`${base}/api/companies?limit=1`, { headers: { authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(20000) }).catch((e) => { throw err(502, `Compliance-APK did not answer: ${e.message}`, 'unreachable'); });
    if (r.status === 401) throw err(400, 'Compliance-APK refused this token', 'unauthorized');
    if (!r.ok) throw err(502, `Compliance-APK answered ${r.status}`, 'error');
    connectors.remove(CONNECTOR);
    connectors.create({ key: CONNECTOR, label: 'Compliance-APK', baseUrl: base, apiKey: t, kind: 'compliance' });
    return status();
  }
  function disconnect() { connectors.remove(CONNECTOR); return status(); }
  function status() { const c = conn(); return { connected: available(), baseUrl: c ? c.baseUrl : null }; }

  return { available, scanSite, browserScan, listCompanies, getCompany, updateCompany, connect, disconnect, status };
}

module.exports = { makeCompliance, belongsTo, scanSummary, CONNECTOR };
