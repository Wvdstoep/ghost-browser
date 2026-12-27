/*
 * compliance.test.js (2026-11-28): Compliance-APK's five tools on this browser (spec: the owner's workspace
 * compliance-apk/docs/mcp-tools.md). The token is the owner's, kept as a connector, sent only to the app;
 * the tools are listed only on a connected browser; the browser test is one page, axe evaluated in it, closed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import mcp from '../src/mcp.js';
import { parseKeys } from '../src/keys.js';
import fs from 'fs';
import path from 'path';

const { makeCompliance, belongsTo } = require('../src/compliance');

/* An in-memory connector store with the same contract as connectors.js. */
function memConnectors() {
  const rows = new Map();
  return { get: (k) => rows.get(k) || null, create: (r) => { rows.set(r.key, { ...r }); return { key: r.key }; }, remove: (k) => rows.delete(k), rows };
}
const json = (status, data) => ({ ok: status < 400, status, json: async () => data, text: async () => JSON.stringify(data) });
const TOKEN = 'a'.repeat(48);
const SCAN = { id: 's_1', companyId: 'c_1', domain: 'fietsen.nl', url: 'https://fietsen.nl/', status: 'done', score: 41, verdict: 'ROOD',
  counts: { hoog: 3, midden: 2, laag: 5 }, isWebshop: true, withdrawal: 'geen', summaryNl: 'Bij fietsen.nl …',
  categories: { email: { verdict: 'ROOD', status: 'gecontroleerd' } },
  findings: [{ id: 'dmarc-missing', category: 'email', severity: 'hoog', title_nl: 'Geen DMARC-record', evidence: 'TXT _dmarc: geen', count: 1 }] };

function fakeApp(over = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', auth: opts.headers && opts.headers.authorization, body: opts.body ? JSON.parse(opts.body) : undefined });
    const u = new URL(url);
    if (over[u.pathname]) return over[u.pathname](u, opts);
    if (u.pathname === '/axe/inject.js') return { ok: true, status: 200, text: async () => 'window.axe = { version: "4.14.1", run: async () => ({ violations: [] }) };' };
    if (u.pathname === '/api/scans' && opts.method === 'POST') return json(200, { scanId: 's_1', companyId: 'c_1', deduplicated: false, scan: SCAN });
    if (u.pathname === '/api/scans/s_1') return json(200, { scan: SCAN });
    if (u.pathname === '/api/scans/s_1/browser-results') return json(200, { scan: { ...SCAN, score: 30, categories: { toegankelijkheid: { verdict: 'ROOD', status: 'volledige browser-test' } } } });
    if (u.pathname === '/api/companies') return json(200, { count: 0, companies: [] });
    if (u.pathname.startsWith('/api/companies/')) return opts.method === 'PATCH' ? json(200, { company: { id: 'c_1', ...JSON.parse(opts.body) } }) : json(200, { company: { id: 'c_1' }, latestScan: SCAN, scans: [] });
    return json(404, { error: { code: 'not_found', message: 'nope' } });
  };
  return { calls, fetchImpl };
}

function fakePool(violations = [{ id: 'color-contrast', impact: 'serious', description: 'd', help: 'h', helpUrl: 'u', nodes: [{ target: ['.btn'], html: '<a>' }] }]) {
  const log = { goto: [], evaluated: 0, closed: [] };
  const page = {
    goto: async (u) => { log.goto.push(u); },
    waitForTimeout: async () => {},
    evaluate: async (_fn, src) => { log.evaluated++; log.src = src; return { tool: 'axe-core', version: '4.14.1', url: log.goto.at(-1), violations }; },
  };
  return { log, createSession: async () => ({ sessionId: 's-x-1' }), get: () => ({ page }), close: async (id) => { log.closed.push(id); } };
}

describe('connecting', () => {
  it('checks the token against the app before keeping it, and keeps it only as the compliance connector', async () => {
    const connectors = memConnectors(); const app = fakeApp({ '/api/companies': (u, o) => json(o.headers.authorization === `Bearer ${TOKEN}` ? 200 : 401, {}) });
    const c = makeCompliance({ connectors, fetchImpl: app.fetchImpl });
    await expect(c.connect({ token: 'b'.repeat(48) })).rejects.toThrow(/refused this token/);
    expect(c.available()).toBe(false);
    await expect(c.connect({ token: 'short' })).rejects.toThrow(/paste the API token/);
    await expect(c.connect({ token: TOKEN, baseUrl: 'http://nis2-wegwijzer.nl' })).rejects.toThrow(/https/);
    const st = await c.connect({ token: TOKEN });
    expect(st).toEqual({ connected: true, baseUrl: 'https://nis2-wegwijzer.nl' });
    expect(JSON.stringify(st)).not.toContain(TOKEN);
    expect(connectors.get('compliance').apiKey).toBe(TOKEN);
    expect(c.disconnect().connected).toBe(false);
  });
  it('a tool on an unconnected browser says how to connect', async () => {
    const c = makeCompliance({ connectors: memConnectors(), fetchImpl: fakeApp().fetchImpl });
    await expect(c.scanSite({ url: 'fietsen.nl' })).rejects.toMatchObject({ status: 409, code: 'not_connected' });
  });
});

describe('the tools', () => {
  const connected = (app, pool) => { const connectors = memConnectors(); connectors.create({ key: 'compliance', baseUrl: 'https://nis2-wegwijzer.nl', apiKey: TOKEN }); return makeCompliance({ connectors, fetchImpl: app.fetchImpl, pool, sleep: async () => {} }); };

  it('scan_site posts to /api/scans?wait=true with the token and returns the trimmed verdict, never evidence or the token', async () => {
    const app = fakeApp(); const c = connected(app);
    const r = await c.scanSite({ url: 'fietsen.nl', name: 'Fietsen BV', source: 'leadflow', leadflowLeadId: 'lf_1', bogus: 'x' });
    expect(app.calls[0]).toMatchObject({ url: 'https://nis2-wegwijzer.nl/api/scans?wait=true', method: 'POST', auth: `Bearer ${TOKEN}` });
    expect(app.calls[0].body).toEqual({ url: 'fietsen.nl', name: 'Fietsen BV', source: 'leadflow', leadflowLeadId: 'lf_1' });
    expect(r).toMatchObject({ scanId: 's_1', verdict: 'ROOD', score: 41, withdrawal: 'geen', summaryNl: 'Bij fietsen.nl …' });
    expect(r.categories.email.findings).toEqual(['hoog: Geen DMARC-record']);
    expect(JSON.stringify(r)).not.toContain('TXT _dmarc');
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });
  it('scan_site polls a 202 until the scan is done', async () => {
    let n = 0;
    const app = fakeApp({ '/api/scans': () => json(202, { scanId: 's_1', companyId: 'c_1', status: 'running' }),
      '/api/scans/s_1': () => json(200, { scan: ++n < 3 ? { ...SCAN, status: 'running' } : SCAN }) });
    const r = await connected(app).scanSite({ url: 'fietsen.nl' });
    expect(n).toBe(3); expect(r.status).toBe('done');
  });
  it('the app\'s error comes back with its code', async () => {
    const app = fakeApp({ '/api/scans': () => json(422, { error: { code: 'blocked_target', message: 'Domein wijst naar een niet-publiek adres' } }) });
    await expect(connected(app).scanSite({ url: '10.0.0.1' })).rejects.toMatchObject({ status: 422, code: 'blocked_target' });
  });
  it('browser_scan: one clean session, one page of the scanned domain, axe from the app evaluated in it, closed, results posted', async () => {
    const app = fakeApp(); const pool = fakePool(); const c = connected(app, pool);
    const r = await c.browserScan({ scanId: 's_1' }, { owner: 'o' });
    expect(pool.log.goto).toEqual(['https://fietsen.nl/']);
    expect(pool.log.evaluated).toBe(1);
    expect(pool.log.src).toContain('window.axe');
    expect(pool.log.closed).toEqual(['s-x-1']);
    const posted = app.calls.find((x) => x.url.endsWith('/browser-results'));
    expect(posted.body).toMatchObject({ tool: 'axe-core', version: '4.14.1', url: 'https://fietsen.nl/' });
    expect(posted.body.violations[0]).toMatchObject({ id: 'color-contrast', impact: 'serious' });
    expect(r).toMatchObject({ score: 30, axe: { violations: 1, byImpact: { serious: 1 } } });
  });
  it('browser_scan refuses a page of another domain and an unfinished scan, and closes the session when the page fails', async () => {
    const pool = fakePool();
    await expect(connected(fakeApp(), pool).browserScan({ scanId: 's_1', url: 'https://evil.example/' })).rejects.toMatchObject({ code: 'url_mismatch' });
    expect(pool.log.goto).toEqual([]);
    const running = fakeApp({ '/api/scans/s_1': () => json(200, { scan: { ...SCAN, status: 'error', error: { code: 'timeout' } } }) });
    await expect(connected(running, pool).browserScan({ scanId: 's_1' })).rejects.toMatchObject({ code: 'scan_not_finished' });
    const broken = fakePool(); broken.get = () => ({ page: { goto: async () => { throw new Error('net::ERR'); }, waitForTimeout: async () => {}, evaluate: async () => ({}) } });
    await expect(connected(fakeApp(), broken).browserScan({ scanId: 's_1' })).rejects.toThrow('net::ERR');
    expect(broken.log.closed).toEqual(['s-x-1']);
  });
  it('list, get and update map to the app API; update sends only the changed fields', async () => {
    const app = fakeApp(); const c = connected(app);
    await c.listCompanies({ verdict: 'ROOD', webshop: 'zonder-knop', limit: 9999 });
    expect(app.calls.at(-1).url).toBe('https://nis2-wegwijzer.nl/api/companies?verdict=ROOD&webshop=zonder-knop&limit=500');
    const g = await c.getCompany('www.fietsen.nl');
    expect(app.calls.at(-1).url).toBe('https://nis2-wegwijzer.nl/api/companies/www.fietsen.nl');
    expect(g.latestScan.verdict).toBe('ROOD');
    await c.updateCompany({ id: 'c_1', status: 'benaderd', notes: 'mail 1', evil: true });
    expect(app.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { status: 'benaderd', notes: 'mail 1' } });
    await expect(c.updateCompany({ id: 'c_1' })).rejects.toMatchObject({ code: 'invalid_input' });
  });
  it('the legal check reaches the model: each finding marked verplicht/mogelijk/aanbevolen, the legal verdict and the open facts', async () => {
    const legalScan = { ...SCAN, consumers: 'ja',
      findings: [{ ...SCAN.findings[0], legal: { status: 'aanbevolen', law: null, why: 'Geen wet' } },
        { id: 'herroep-geen', category: 'herroeping', severity: 'hoog', title_nl: 'Geen herroepingsknop gevonden', legal: { status: 'verplicht', law: 'Herroepingsknop, art. 6:230oa BW' } }],
      categories: { ...SCAN.categories, herroeping: { verdict: 'ROOD', status: 'gecontroleerd' } },
      legal: { verdict: 'ROOD', score: 85, certain: true, counts: { verplicht: 1, mogelijk: 0, aanbevolen: 1 }, laws: ['Herroepingsknop, art. 6:230oa BW'],
        facts: { webshop: true, consumers: 'ja', size: 'onbekend', cbwSector: 'onbekend' }, openFacts: [{ field: 'cbwSector', question: '?' }] } };
    const app = fakeApp({ '/api/scans': () => json(200, { scanId: 's_1', companyId: 'c_1', scan: legalScan }) }); const c = connected(app);
    const r = await c.scanSite({ url: 'fietsen.nl', size: 'micro', consumers: 'ja', cbwSector: '' });
    expect(app.calls[0].body).toEqual({ url: 'fietsen.nl', source: 'api', size: 'micro', consumers: 'ja' });
    expect(r.categories.email.findings).toEqual(['hoog [aanbevolen]: Geen DMARC-record']);
    expect(r.categories.herroeping.findings).toEqual(['hoog [verplicht]: Geen herroepingsknop gevonden']);
    expect(r.legal).toMatchObject({ verdict: 'ROOD', certain: true, counts: { verplicht: 1 }, openFacts: [{ field: 'cbwSector' }] });
    expect(r.consumers).toBe('ja');
    await c.listCompanies({ legal: 'ROOD' });
    expect(app.calls.at(-1).url).toBe('https://nis2-wegwijzer.nl/api/companies?legal=ROOD&limit=50');
    await c.updateCompany({ id: 'c_1', size: 'klein', consumers: '' });
    expect(app.calls.at(-1)).toMatchObject({ method: 'PATCH', body: { size: 'klein', consumers: '' } });
  });
  it('belongsTo: the domain, www. and subdomains only', () => {
    expect(belongsTo('https://www.fietsen.nl/x', 'fietsen.nl')).toBe(true);
    expect(belongsTo('https://shop.fietsen.nl', 'fietsen.nl')).toBe(true);
    expect(belongsTo('https://fietsen.nl.evil.com', 'fietsen.nl')).toBe(false);
    expect(belongsTo('https://notfietsen.nl', 'fietsen.nl')).toBe(false);
  });
});

describe('over MCP', () => {
  let http, url, calls, connected = false;
  beforeAll(async () => {
    calls = [];
    const app = express(); app.use(express.json());
    mcp.mount(app, { keys: parseKeys('key-one:solo'), complianceConnected: () => connected, requestApi: async (req) => { calls.push(req); return { ok: true, data: { verdict: 'ROOD' } }; } });
    http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    url = new URL(`http://127.0.0.1:${http.address().port}/mcp`);
  });
  const open = [];
  afterAll(async () => { for (const c of open) await c.close().catch(() => {}); http.closeAllConnections(); await new Promise((resolve) => http.close(resolve)); });
  const client = async () => { const c = new Client({ name: 't', version: '1' }); open.push(c); await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: 'Bearer key-one' } } })); return c; };

  it('lists the five tools only on a connected browser, and refuses a call to them otherwise', async () => {
    connected = false;
    let c = await client();
    expect((await c.listTools()).tools.some((t) => t.name.startsWith('compliance_'))).toBe(false);
    const refused = await c.callTool({ name: 'compliance_list_companies', arguments: {} });
    expect(refused.isError).toBe(true);
    connected = true;
    c = await client();
    const names = (await c.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith('compliance_')).sort();
    expect(names).toEqual(['compliance_browser_scan', 'compliance_get_company', 'compliance_list_companies', 'compliance_scan_site', 'compliance_update_company']);
  });
  it('maps each tool to its route and validates enums and the KvK pattern', async () => {
    connected = true; const c = await client(); calls.length = 0;
    await c.callTool({ name: 'compliance_scan_site', arguments: { url: 'fietsen.nl', source: 'leadflow' } });
    await c.callTool({ name: 'compliance_browser_scan', arguments: { scanId: 's_1' } });
    await c.callTool({ name: 'compliance_list_companies', arguments: { verdict: 'ROOD', limit: 5 } });
    await c.callTool({ name: 'compliance_get_company', arguments: { idOrDomain: 'fietsen.nl' } });
    await c.callTool({ name: 'compliance_update_company', arguments: { id: 'c_1', status: 'benaderd' } });
    expect(calls.map((x) => `${x.method} ${x.path}`)).toEqual([
      'POST /v1/compliance/scan', 'POST /v1/compliance/browser-scan', 'GET /v1/compliance/companies?verdict=ROOD&limit=5',
      'GET /v1/compliance/companies/fietsen.nl', 'PATCH /v1/compliance/companies/c_1']);
    expect(calls[4].body).toEqual({ status: 'benaderd' });
    calls.length = 0;
    expect((await c.callTool({ name: 'compliance_update_company', arguments: { id: 'c_1', status: 'gewonnen' } })).isError).toBe(true);
    expect((await c.callTool({ name: 'compliance_scan_site', arguments: { url: 'x.nl', kvk: '123' } })).isError).toBe(true);
    expect((await c.callTool({ name: 'compliance_update_company', arguments: { id: 'c_1', size: 'enorm' } })).isError).toBe(true);
    expect(calls).toEqual([]);
    // the legal facts and filter pass through; '' (unknown) is a valid value
    await c.callTool({ name: 'compliance_update_company', arguments: { id: 'c_1', size: 'micro', consumers: '', cbwSector: 'nee' } });
    await c.callTool({ name: 'compliance_list_companies', arguments: { legal: 'ROOD' } });
    expect(calls[0].body).toEqual({ size: 'micro', consumers: '', cbwSector: 'nee' });
    expect(calls[1].path).toBe('/v1/compliance/companies?legal=ROOD');
  });
});

describe('the wiring in server.js', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  it('only the signed-in owner connects or disconnects; no route returns the token', () => {
    expect(src).toMatch(/app\.post\('\/v1\/compliance\/connect', authed, async \(req, res\) => \{ if \(consoleOnly\(req, res\)\) return;/);
    expect(src).toMatch(/app\.delete\('\/v1\/compliance\/connect', authed, \(req, res\) => \{ if \(consoleOnly\(req, res\)\) return;/);
    expect(src).toMatch(/const consoleOnly = \(req, res\) => isOwner\(req\.client\)/);   // not a connector or machine (audit 2026-12-27)
  });
});
