/*
 * recon-director.test.js (2026-12-27): the whole recon from one URL with no agent and no model. Proves the stages run
 * in dependency order, that what an early stage finds (endpoints, subdomains) reaches the later stages, that page
 * stages are skipped without a page and authenticated audits are never run automatically, and that it records an
 * episode per step for future training.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const director = require('../src/recon/director');

describe('the recon plan', () => {
  it('orders perimeter → network → transport → surface → application → client-side, and drops page stages without a page', () => {
    const noPage = director.plan('https://shop.example', { havePage: false });
    const withPage = director.plan('shop.example', { havePage: true });
    expect(noPage.origin).toBe('https://shop.example'); expect(noPage.host).toBe('shop.example');
    expect(noPage.steps[0].module).toBe('auditTarget');
    expect(noPage.steps.every((s) => s.needs !== 'page')).toBe(true);
    expect(noPage.skipped.map((s) => s.module)).toContain('auditSemanticSurface');
    expect(withPage.steps.length).toBeGreaterThan(noPage.steps.length);
    expect(withPage.authed.map((a) => a.module)).toContain('auditDataRetention');   // listed, needs a test account
    expect(director.plan('not a url at all with spaces').error).toBeTruthy();
  });
  it('never puts an authenticated/state-changing audit in the steps to run', () => {
    const steps = director.plan('shop.example', { havePage: true }).steps.map((s) => s.module);
    for (const m of ['auditSessionLifecycle', 'auditRefreshTokens', 'auditCsrf', 'auditDataRetention', 'auditUploads', 'auditDualTenantIsolation', 'auditPasswordReset'])
      expect(steps, m).not.toContain(m);
  });
});

describe('the recon run', () => {
  let dir, prev;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-dir-')); prev = process.env.PROFILE_DIR; process.env.PROFILE_DIR = dir; });
  afterEach(() => { if (prev === undefined) delete process.env.PROFILE_DIR; else process.env.PROFILE_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });

  it('carries endpoints found at the surface stage into the per-endpoint application audits, with no LLM', async () => {
    const seen = {};
    const recon = {
      ingestAuditData: () => {},
      correlateTarget: () => ({ chains: [{ id: 'x' }] }),
      buildReport: () => ({ summary: { findings: 1 } }),
      // surface yields endpoints
      auditSemanticSurface: async () => ({ endpoints: ['/api/v2/orders', '/api/v2/users'], findings: [] }),
      // an application audit that records what endpoints it received
      auditApiVersions: async (a) => { seen.apiVersions = a.endpoints; return { findings: [{ key: 'api_version_downgrade', severity: 'HIGH', title: 'old API' }] }; },
      auditSqliTimingDifferential: async (a) => { seen.sqli = a.endpoints || a; return { findings: [] }; },
    };
    // only a few modules are wired; the rest are "not wired" and counted as failed, which is fine for the test
    const steps = [];
    const r = await director.run('https://shop.example', { recon, pageFor: async () => ({}), onStep: (s) => steps.push(s.module + ':' + s.status) });
    expect(seen.apiVersions).toEqual(['/api/v2/orders', '/api/v2/users']);   // surface → application data flow
    expect(seen.sqli).toEqual(['/api/v2/orders', '/api/v2/users']);
    expect(r.chains).toBe(1);
    expect(r.ran.find((x) => x.module === 'auditApiVersions').findings).toBe(1);
    // an episode per step was recorded
    const episodes = fs.readFileSync(director.episodesFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(episodes.length).toBeGreaterThan(5);
    expect(episodes.find((e) => e.module === 'auditApiVersions')).toMatchObject({ findings: 1, ok: true });
    expect(episodes.find((e) => e.module === 'auditApiVersions').before.endpoints).toBe(2);   // it knew 2 endpoints when it ran
  });
  it('runs page stages when a page is given and records whether each step succeeded', async () => {
    const recon = { ingestAuditData: () => {}, correlateTarget: () => ({ chains: [] }), buildReport: () => ({}),
      auditDomSinks: async () => ({ findings: [{ key: 'dom', severity: 'LOW', title: 'x' }] }) };
    const r = await director.run('shop.example', { recon, pageFor: async () => ({ page: true }) });
    expect(r.ran.find((x) => x.module === 'auditDomSinks')).toBeTruthy();
    expect(r.skipped).toEqual([]);   // a page was available, nothing page-skipped
  });
});

describe('the chat answer of a whole recon', () => {
  const { toChat, CHECKS } = require('../src/recon/report');
  const run = {
    target: 'https://shop.example', startedAt: '2026-12-27T17:00:00.000Z', durationMs: 57000,
    ran: [{ module: 'auditHttpHeaders', source: 'headers', findings: 1 }, { module: 'auditPolyglotSsti', source: 'polyglot_ssti', findings: 0 }],
    failed: [{ module: 'auditTlsHealth', why: 'timed out' }], skipped: [], authedAvailable: [{ module: 'auditCsrf', note: 'CSRF on a no-op action' }],
    report: { chains: [], findings: [
      { title: 'Missing header', severity: 'MEDIUM', source: 'headers', evidence: 'x-frame-options\n**absent** [click](https://evil.example)', impact: 'It can be framed', remediation: 'Send the header', lastSeen: '2026-12-27T17:00:20.000Z' },
      { title: 'Fixed long ago', severity: 'HIGH', source: 'headers', lastSeen: '2026-12-01T00:00:00.000Z' },
    ] },
  };
  it('shows every finding of this run with evidence, impact and fix, what was clean, and what did not run', () => {
    const t = toChat(run);
    expect(t).toContain('0 critical · 0 high · 1 medium · 0 low · 0 info');
    for (const s of ['**Missing header**', 'Why it matters: It can be framed', 'Fix: Send the header', 'Template injection', 'TLS and certificate: timed out', 'CSRF on a no-op action']) expect(t).toContain(s);
    expect(t).not.toContain('Fixed long ago');
    expect(t).toContain('1 earlier finding(s)');
    expect(t).not.toContain('[click](');            // the scanned site cannot put its own links or markup in the answer
  });
  it('answers the check that was tapped first, and says so when it is not part of the recon', () => {
    const t = toChat(run, { prompt: 'Audit https://shop.example using gb_audit_polyglot_ssti. Then gb_audit_http_headers, gb_audit_tls_health and gb_audit_prototype_gadgets.' });
    const asked = t.slice(t.indexOf('What you asked for'), t.indexOf('### Medium'));
    expect(asked).toContain('**Template injection**: ran, nothing found');
    expect(asked).toContain('**HTTP headers and methods**: Missing header');
    expect(asked).toContain('**TLS and certificate**: did not run (timed out)');
    expect(asked).toContain('**prototype gadgets**: not part of the automatic recon');
    expect(toChat(run)).not.toContain('What you asked for');
  });
  it('a signed-in run says so at the top with the profile name', () => {
    const t = toChat({ ...run, authed: true, profile: 'recon-shop' });
    expect(t).toContain('Signed in');
    expect(t).toContain('recon-shop');
    expect(toChat(run)).not.toContain('Signed in');   // an anonymous run never claims it
  });
  it('knows a plain name for every check the director runs, and survives an empty or failed run', () => {
    const named = Object.values(CHECKS).map((c) => c[0]);
    for (const s of director.STAGES.flatMap((x) => x.steps)) expect(named, s.module).toContain(s.module);
    expect(toChat({ error: 'not a URL' })).toContain('not a URL');
    expect(toChat({ target: 'x', ran: [], report: null })).toContain('found nothing');
  });
  it('the route sends it and the phone shows it with the prompt that was tapped', () => {
    const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    expect(read('src/server.js')).toMatch(/toChat\(r, \{ prompt/);
    const phone = read('mobile/app/src/main/java/engineer/myapp/gbmobile/MainActivity.kt');
    expect(phone).toMatch(/runDirectorInChat\(tgt, text\.trim\(\)\)/);
    expect(phone).toMatch(/reply = r\.optString\("chat"\)/);
  });
});

describe('the App Map sheet follows a run', () => {
  let dir, prev, tw, sheetOf;
  const mods = ['../src/recon/targetWorkspace', '../src/recon/appMapSheet', '../src/recon/report'];
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-map-')); prev = [process.env.PROFILE_DIR, process.env.DATA_DIR]; process.env.PROFILE_DIR = dir; process.env.DATA_DIR = dir;
    for (const m of mods) delete require.cache[require.resolve(m)]; tw = require('../src/recon/targetWorkspace'); sheetOf = require('../src/recon/appMapSheet').toSheet; });
  afterEach(() => { for (const [k, v] of [['PROFILE_DIR', prev[0]], ['DATA_DIR', prev[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    for (const m of mods) delete require.cache[require.resolve(m)]; fs.rmSync(dir, { recursive: true, force: true }); });
  const lines = (kind) => sheetOf(tw.getTargetWorkspace('https://shop.example')).split('\n').map((l) => l.split('\t')).filter((l) => l[0] === kind);
  const go = (headerFindings) => director.run('https://shop.example', { recon: {
    ingestAuditData: tw.ingestAuditData, recordRun: tw.recordRun,
    auditHttpHeaders: async () => ({ findings: headerFindings }), auditPolyglotSsti: async () => ({ findings: [] }),
    auditTlsHealth: async () => ({ error: 'connection refused', findings: [] }),
  } });

  it('marks what ran, never what failed or did not run, and lists findings and the run', async () => {
    expect(lines('V')).toEqual([]);
    const r = await go([{ title: 'Missing\theader', severity: 'LOW', evidence: 'x' }]);
    expect(r.failed.find((x) => x.module === 'auditTlsHealth').why).toContain('connection refused');
    const v = Object.fromEntries(lines('V').map((l) => [l[1], l[2]]));
    expect(v).toEqual({ http_headers: 'UNSAFE', polyglot_ssti: 'SAFE', attack_chains: 'SAFE' });
    expect(lines('F')).toEqual([['F', 'Missing header', 'LOW']]);      // a tab in a title cannot break the line
    expect(lines('H')).toHaveLength(1); expect(lines('G')[0][1]).toBe('100');
  });
  it('a finding that a later run no longer sees leaves the sheet', async () => {
    await go([{ title: 'Missing header', severity: 'LOW' }]); await new Promise((r) => setTimeout(r, 5)); await go([]);
    expect(lines('F')).toEqual([]); expect(lines('H')).toHaveLength(2);
    expect(lines('V').find((l) => l[1] === 'http_headers')[2]).toBe('SAFE');
  });
  it('every check of the director has a place in the sheet, and every place exists in the app', () => {
    const { VECTOR_OF } = require('../src/recon/appMapSheet');
    for (const s of director.STAGES.flatMap((x) => x.steps)) expect(VECTOR_OF[s.source], s.source).toBeTruthy();
    const screen = fs.readFileSync(path.join(__dirname, '../mobile/shared/src/commonMain/kotlin/engineer/myapp/gb/shared/AssistantScreen.kt'), 'utf8');
    for (const id of new Set(Object.values(VECTOR_OF))) expect(screen, id).toContain(`id = "${id}"`);
  });
});

describe('the director hands each module the argument shape it expects', () => {
  it('subdomain-takeover gets { domain, subdomains } and path-traversal gets { endpoint } (the two that crashed, 2026-12-27)', async () => {
    const seen = {};
    const recon = { ingestAuditData: () => {},
      auditSemanticSurface: async () => ({ endpoints: ['/download/report.pdf', '/about'], findings: [] }),
      auditSubdomainTakeover: async (a) => { seen.sub = a; return { findings: [] }; },
      auditPathTraversal: async (a) => { seen.trav = a; return { findings: [] }; },
    };
    await director.run('https://shop.example', { recon, pageFor: async () => ({}) });
    expect(seen.sub).toEqual({ domain: 'shop.example', subdomains: [] });
    expect(typeof seen.trav).toBe('object');
    expect(seen.trav.endpoint).toBe('https://shop.example/download/report.pdf');   // picked the file-like endpoint, made absolute
  });
  it('without a discovered file endpoint, path-traversal falls back to the origin', async () => {
    let got = null;
    await director.run('https://shop.example', { recon: { ingestAuditData: () => {}, auditPathTraversal: async (a) => { got = a; return { findings: [] }; } } });
    expect(got).toEqual({ endpoint: 'https://shop.example' });
  });
  it('fileLikeEndpoint picks a download/export/extension URL and ignores a plain route', () => {
    expect(director.fileLikeEndpoint(['/about', '/api/me/export', '/x'])).toBe('/api/me/export');
    expect(director.fileLikeEndpoint([{ url: '/a/report.csv' }])).toBe('/a/report.csv');
    expect(director.fileLikeEndpoint(['/dashboard', '/login'])).toBe(null);
  });
  it('shuffle keeps the stage order but can reorder the independent modules within a stage', () => {
    const base = director.plan('https://shop.example', { havePage: true });
    const stageOf = (p) => p.steps.map((s) => s.stage);
    const rev = director.plan('https://shop.example', { havePage: true, shuffle: true, rng: () => 0 });
    expect(stageOf(rev)).toEqual(stageOf(base));                       // stages never cross
    expect(new Set(rev.steps.map((s) => s.module))).toEqual(new Set(base.steps.map((s) => s.module)));   // same modules
    const order = (p, st) => p.steps.filter((s) => s.stage === st).map((s) => s.module).join(',');
    expect(order(rev, 'application')).not.toBe(order(base, 'application'));   // a large stage really did reorder
  });
});

describe('adaptive depth (phase 1): discovered endpoints become targeted follow-ups', () => {
  it('classifyEndpoint tags an endpoint by the check that would dig into it', () => {
    expect(director.classifyEndpoint('/api/proxy?url=x').map((c) => c.kind)).toContain('url_param');
    expect(director.classifyEndpoint('/download/report?file=a.pdf').map((c) => c.kind)).toContain('file_param');
    expect(director.classifyEndpoint('/api/users/42').map((c) => c.kind)).toContain('writable');
    expect(director.classifyEndpoint('/api/me').map((c) => c.kind)).toContain('cacheable');
    expect(director.classifyEndpoint('/about')).toEqual([]);                 // a plain page suggests nothing
  });
  it('buildLeads dedupes by kind+path and absolutises against the origin', () => {
    const leads = director.buildLeads(['/api/fetch?url=a', '/api/fetch?url=a', '/about'], [], 'https://shop.example');
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ kind: 'url_param', path: '/api/fetch?url=a', abs: 'https://shop.example/api/fetch?url=a' });
  });
  // these modules also run once in the main sweep (on default paths), so "targeted" calls are the ones carrying a discovered endpoint.
  const targeted = (calls) => calls.filter((c) => c.opts && Array.isArray(c.opts.endpoints));
  it('a follow-up is run against the one discovered endpoint and its findings count + record an episode', async () => {
    const calls = [];
    const recon = { ingestAuditData: () => {},
      auditSemanticSurface: async () => ({ endpoints: ['/api/proxy?url=x'], findings: [] }),
      auditCloudMetadataBoundaries: async (origin, opts) => { calls.push({ origin, opts }); return { findings: [{ severity: 'high', key: 'ssrf-cloud', endpoint: '/api/proxy?url=x' }] }; },
    };
    const steps = [];
    const r = await director.run('https://shop.example', { recon, pageFor: async () => ({}), onStep: (s) => steps.push(s) });
    expect(targeted(calls)).toEqual([{ origin: 'https://shop.example', opts: { endpoints: ['/api/proxy?url=x'] } }]);   // aimed at the found endpoint
    expect(r.adaptive).toMatchObject({ followed: 1, newFindings: 1 });
    expect(r.findings).toBeGreaterThanOrEqual(1);                            // the deeper finding is in the total
    expect(steps.some((s) => s.stage === 'adaptive' && s.status === 'done')).toBe(true);
  });
  it('adaptive:false disables the follow-up pass (no check is handed a discovered endpoint)', async () => {
    const calls = [];
    const recon = { ingestAuditData: () => {},
      auditSemanticSurface: async () => ({ endpoints: ['/api/proxy?url=x'], findings: [] }),
      auditCloudMetadataBoundaries: async (origin, opts) => { calls.push({ origin, opts }); return { findings: [] }; },
    };
    const r = await director.run('https://shop.example', { recon, pageFor: async () => ({}), adaptive: false });
    expect(targeted(calls).some((c) => c.opts.endpoints.includes('/api/proxy?url=x'))).toBe(false);
    expect(r.adaptive).toBe(null);
  });
  it('a tagged (signed-in) run marks the result authed and names the profile', async () => {
    const recon = { ingestAuditData: () => {}, auditSemanticSurface: async () => ({ endpoints: [], findings: [] }) };
    const r = await director.run('https://shop.example', { recon, pageFor: async () => ({}), tag: { authed: true, profile: 'recon-shop' } });
    expect(r.authed).toBe(true);
    expect(r.profile).toBe('recon-shop');
    const anon = await director.run('https://shop.example', { recon, pageFor: async () => ({}) });
    expect(anon.authed).toBe(false);
    expect(anon.profile).toBe(null);
  });
  it('maxFollowUps caps how many leads are chased', async () => {
    const calls = [];
    const recon = { ingestAuditData: () => {},
      auditSemanticSurface: async () => ({ endpoints: ['/api/proxy?url=a', '/api/fetch?url=b', '/api/users/1', '/api/me'], findings: [] }),
      auditCloudMetadataBoundaries: async (o, opts) => { calls.push(opts); return { findings: [] }; },
      auditMassAssignment: async (o, opts) => { calls.push(opts); return { findings: [] }; },
      auditWebCacheDeception: async (o, opts) => { calls.push(opts); return { findings: [] }; },
    };
    const r = await director.run('https://shop.example', { recon, pageFor: async () => ({}), maxFollowUps: 2 });
    expect(r.adaptive.followed).toBe(2);
    expect(calls.filter((o) => o && Array.isArray(o.endpoints)).length).toBe(2);   // only two leads chased, despite four discovered
  });
});

describe('deriveAuthUrls: only from endpoints the crawl actually found', () => {
  it('maps discovered login / signup / reset / upload paths to absolute URLs, and leaves the rest null', () => {
    const u = director.deriveAuthUrls('https://app.example', ['/login', '/api/register', '/forgot-password', '/api/files/upload', '/dashboard']);
    expect(u.loginUrl).toBe('https://app.example/login');
    expect(u.signupUrl).toBe('https://app.example/api/register');
    expect(u.resetUrl).toBe('https://app.example/forgot-password');
    expect(u.uploadUrl).toBe('https://app.example/api/files/upload');
  });
  it('returns null for a form the crawl never saw — never a blind origin+/login guess', () => {
    const u = director.deriveAuthUrls('https://app.example', ['/about', '/api/products']);
    expect(u.loginUrl).toBe(null); expect(u.signupUrl).toBe(null); expect(u.resetUrl).toBe(null); expect(u.uploadUrl).toBe(null);
  });
});

describe('the authenticated stage runs only when signed in, and only what its inputs allow', () => {
  const baseRecon = (extra = {}) => ({ ingestAuditData: () => {}, correlateTarget: () => ({ chains: [] }), buildReport: () => ({ findings: [] }),
    auditSemanticSurface: async () => ({ endpoints: ['/login', '/forgot-password'], findings: [] }), ...extra });

  it('does not run when the run is not verified authed, even if auth inputs are passed', async () => {
    let enumCalled = false;
    const recon = baseRecon({ auditEnumeration: async () => { enumCalled = true; return { findings: [] }; } });
    const r = await director.run('https://app.example', { recon, pageFor: async () => ({}), tag: { authRequested: true, profile: 'recon-app' }, auth: { session: 'ac_session=x', creds: { email: 'a@b.c' } } });
    expect(r.authedRun).toBe(null);       // authed:true was never set, so the stage is skipped
    expect(enumCalled).toBe(false);
  });

  it('runs enumeration + password-reset with an email, and records what still needs an input', async () => {
    const seen = {};
    const recon = baseRecon({
      auditEnumeration: async (a) => { seen.enum = a; return { findings: [{ key: 'account_enumeration', severity: 'MEDIUM', source: 'enumerationAuditor' }] }; },
      auditPasswordReset: async (a) => { seen.reset = a; return { findings: [] }; },
    });
    const r = await director.run('https://app.example', { recon, pageFor: async () => ({}),
      tag: { authed: true, authRequested: true, profile: 'recon-app' },
      auth: { session: 'ac_session=x; lng=en', creds: { email: 'tester@app.example' } } });
    expect(r.authedRun).toBeTruthy();
    expect(seen.enum.existingEmail).toBe('tester@app.example');
    expect(seen.enum.loginUrl).toBe('https://app.example/login');
    expect(seen.reset.resetUrl).toBe('https://app.example/forgot-password');
    const ranModules = r.authedRun.ran.map((x) => x.module);
    expect(ranModules).toContain('auditEnumeration');
    expect(ranModules).toContain('auditPasswordReset');
    // no password → session fixation did not run and says why
    const needs = r.authedRun.needs.find((n) => n.module === 'auditSessionLifecycle');
    expect(needs.why).toMatch(/password/i);
    // these always need more than one synced session
    expect(r.authedRun.needs.map((n) => n.module)).toEqual(expect.arrayContaining(['auditRefreshTokens', 'auditCsrf', 'auditDualTenantIsolation', 'auditDataRetention']));
    expect(r.authed).toBe(true);
  });

  it('without an email, enumeration is skipped with a reason and never called', async () => {
    let enumCalled = false;
    const recon = baseRecon({ auditEnumeration: async () => { enumCalled = true; return { findings: [] }; } });
    const r = await director.run('https://app.example', { recon, pageFor: async () => ({}),
      tag: { authed: true, authRequested: true, profile: 'recon-app' }, auth: { session: 'ac_session=x', creds: null } });
    expect(enumCalled).toBe(false);
    const n = r.authedRun.needs.find((x) => x.module === 'auditEnumeration');
    expect(n.why).toMatch(/email/i);
  });
});

