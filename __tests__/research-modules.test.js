/*
 * research-modules.test.js — the 2026-12-27 research-roadmap modules (docs/security-research.md, Part 3):
 *   attackChains            H1 weaknesses that combine (a hypothesis with the findings it rests on, never a finding)
 *   targetWorkspace         every tool's findings kept together; diffScans: new / fixed / regressed / persisting
 *   oidcAuditor             B28 the identity provider's public discovery document
 *   cookieIsolationAuditor  B27 where each cookie goes
 *   promptInjectionAuditor  A11/19/20 an app's own AI feature: high severity only with a privileged action
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const chains = require('../src/recon/attackChains');
const oidc = require('../src/recon/oidcAuditor');
const cookies = require('../src/recon/cookieIsolationAuditor');
const pi = require('../src/recon/promptInjectionAuditor');
const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8').replace(/\r\n/g, '\n');

describe('attack-chain correlation', () => {
  const xss = { key: 'canary_reflection', title: 'Reflected unencoded input in q', severity: 'MEDIUM', cwe: 'CWE-79' };
  const readable = { key: 'cookie_no_httponly', title: 'Session cookie "sid" is readable by scripts (no HttpOnly)', severity: 'MEDIUM', httpOnly: false };
  it('names session theft when script injection meets a script-readable session cookie, and raises it when CSP is missing too', () => {
    const r = chains.correlate([xss, readable]);
    const c = r.chains.find((x) => x.id === 'session-theft-xss');
    expect(c.severity).toBe('HIGH');
    expect(c.rests.map((x) => x.signal)).toEqual(['xss', 'cookie_js_readable']);
    expect(c.status).toMatch(/validate before reporting/);
    expect(c.validate.length).toBeGreaterThan(0);
    const worse = chains.correlate([xss, readable, { key: 'csp', title: 'Missing Content-Security-Policy', severity: 'LOW' }]);
    expect(worse.chains.find((x) => x.id === 'session-theft-xss').severity).toBe('CRITICAL');
  });
  it('names nothing from one weakness alone, or from weaknesses that do not combine', () => {
    expect(chains.correlate([xss]).chains).toEqual([]);
    expect(chains.correlate([readable, { key: 'spf', title: 'SPF missing' }]).chains).toEqual([]);
    expect(chains.correlate([]).chains).toEqual([]);
    expect(chains.correlate(null).chains).toEqual([]);
  });
  it('matches findings by key, by CWE or by title, whatever module produced them', () => {
    expect(chains.signalsOf({ cwe: 'cwe-918', title: 'x' })).toContain('ssrf');
    expect(chains.signalsOf({ title: 'Instance metadata endpoint 169.254.169.254 reachable' })).toContain('cloud_metadata');
    expect(chains.signalsOf({ key: 'cname_takeover' })).toContain('subdomain_takeover');
    expect(chains.signalsOf({ key: 'cookie_security', httpOnly: true })).not.toContain('cookie_js_readable');
  });
  it('a chain is at least one step above the strongest finding it rests on, capped at critical', () => {
    const r = chains.correlate([{ key: 'ssrf', title: 'SSRF via url parameter', severity: 'HIGH' }, { key: 'cloud_metadata', title: 'metadata endpoint reachable', severity: 'HIGH' }]);
    expect(r.chains[0]).toMatchObject({ id: 'cloud-credential-theft', severity: 'CRITICAL' });
  });
  it('names the hijackable AI agent: followed injection plus a privileged tool', () => {
    const r = chains.correlate([{ key: 'prompt_injection_followed', title: 'Prompt injection followed (indirect-document)', severity: 'MEDIUM' }, { key: 'agent_privileged_tool', title: 'Agent can call a privileged export action', severity: 'MEDIUM' }]);
    expect(r.chains.map((c) => c.id)).toContain('agent-hijack');
  });
  it('orders chains by severity and lists the signals it saw', () => {
    const r = chains.correlate([xss, readable, { key: 'ssrf', severity: 'HIGH', title: 'SSRF' }, { key: 'cloud_metadata', title: 'IMDS reachable' }]);
    expect(r.chains[0].severity).toBe('CRITICAL');
    expect(Object.keys(r.signals)).toEqual(expect.arrayContaining(['xss', 'cookie_js_readable', 'ssrf', 'cloud_metadata']));
  });
});

describe('every tool\'s findings kept together; regressions between runs of one source', () => {
  let dir, prev, tw;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-ws-'));
    prev = [process.env.PROFILE_DIR, process.env.DATA_DIR]; process.env.PROFILE_DIR = dir; process.env.DATA_DIR = dir;   // never /profiles of the machine running the tests
    for (const m of ['../src/recon/targetWorkspace']) delete require.cache[require.resolve(m)];
    tw = require('../src/recon/targetWorkspace');
  });
  afterEach(() => {
    for (const [k, v] of [['PROFILE_DIR', prev[0]], ['DATA_DIR', prev[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    delete require.cache[require.resolve('../src/recon/targetWorkspace')];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const f = (key, title, extra = {}) => ({ key, title, severity: 'MEDIUM', ...extra });

  it('a second tool no longer hides the first tool\'s findings from correlation', () => {
    tw.ingestAuditData('https://shop.example', { findings: [f('canary_reflection', 'Reflected unencoded input in q', { cwe: 'CWE-79' })] }, { source: 'gb_audit_canary_reflection' });
    tw.ingestAuditData('https://shop.example', { findings: [f('cookie_no_httponly', 'Session cookie "sid" is readable by scripts (no HttpOnly)', { httpOnly: false, cookie: 'sid' })] }, { source: 'gb_audit_cookie_isolation' });
    const ws = tw.getTargetWorkspace('https://shop.example');
    expect(ws.findings).toHaveLength(1);              // `findings` is still the latest tool's view, as before
    expect(ws.allFindings).toHaveLength(2);
    expect(ws.allFindings.map((e) => e.source).sort()).toEqual(['gb_audit_canary_reflection', 'gb_audit_cookie_isolation']);
    expect(tw.correlateTarget('https://shop.example').chains.map((c) => c.id)).toContain('session-theft-xss');
  });
  it('merges the same finding seen again instead of duplicating it', () => {
    for (let i = 0; i < 3; i++) tw.ingestAuditData('shop.example', { findings: [f('csp', 'Missing Content-Security-Policy')] }, { source: 'perimeter' });
    const e = tw.getTargetWorkspace('shop.example').allFindings;
    expect(e).toHaveLength(1); expect(e[0].seenCount).toBe(3);
  });
  it('diffScans: new, fixed and persisting between the two latest runs of the SAME source; another tool in between does not count as a fix', () => {
    tw.ingestAuditData('shop.example', { findings: [f('csp', 'Missing CSP'), f('hsts', 'Missing HSTS')] }, { source: 'perimeter' });
    tw.ingestAuditData('shop.example', { findings: [f('jwt_none', 'alg none accepted')] }, { source: 'gb_audit_jwt' });
    tw.ingestAuditData('shop.example', { findings: [f('csp', 'Missing CSP'), f('clickjacking', 'No frame-ancestors')] }, { source: 'perimeter' });
    const d = tw.diffScans('shop.example', { source: 'perimeter' });
    expect(d.new.map((x) => x.title)).toEqual(['No frame-ancestors']);
    expect(d.fixed.map((x) => x.title)).toEqual(['Missing HSTS']);
    expect(d.persisting.map((x) => x.title)).toEqual(['Missing CSP']);
    expect(d.regressed).toEqual([]);
  });
  it('diffScans: a finding that was fixed and came back is a regression', () => {
    tw.ingestAuditData('shop.example', { findings: [f('hsts', 'Missing HSTS')] }, { source: 'perimeter' });
    tw.ingestAuditData('shop.example', { findings: [] }, { source: 'perimeter' });
    tw.ingestAuditData('shop.example', { findings: [f('hsts', 'Missing HSTS')] }, { source: 'perimeter' });
    const d = tw.diffScans('shop.example', { source: 'perimeter' });
    expect(d.regressed.map((x) => x.title)).toEqual(['Missing HSTS']);
    expect(d.new).toEqual([]);
  });
  it('diffScans says so when there are not two runs to compare', () => {
    tw.ingestAuditData('shop.example', { findings: [] }, { source: 'perimeter' });
    expect(tw.diffScans('shop.example', { source: 'perimeter' }).error).toMatch(/fewer than two/);
  });
  it('correlates only findings seen recently', () => {
    tw.ingestAuditData('shop.example', { findings: [f('ssrf', 'SSRF'), f('cloud_metadata', 'IMDS reachable')] }, { source: 'x' });
    const ws = tw.getTargetWorkspace('shop.example'); ws.allFindings.forEach((e) => { e.lastSeen = '2020-01-01T00:00:00.000Z'; }); tw.saveTargetWorkspace(ws);
    expect(tw.correlateTarget('shop.example').chains).toEqual([]);
  });
});

describe('OAuth / OpenID Connect discovery', () => {
  const origin = 'https://id.example.com';
  const good = { issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token', jwks_uri: origin + '/jwks', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], id_token_signing_alg_values_supported: ['RS256'], grant_types_supported: ['authorization_code', 'refresh_token'] };
  it('a well-configured provider raises nothing', () => {
    expect(oidc.evaluateConfig(good, origin)).toEqual([]);
  });
  it('flags issuer mismatch, http endpoints, implicit flow, missing and plain PKCE, alg none, password grant', () => {
    const keys = (cfg) => oidc.evaluateConfig(cfg, origin).map((x) => x.key);
    expect(keys({ ...good, issuer: 'https://other.example.com' })).toContain('oidc_issuer_mismatch');
    expect(keys({ ...good, token_endpoint: 'http://id.example.com/token' })).toContain('oidc_insecure_endpoint');
    expect(keys({ ...good, response_types_supported: ['code', 'id_token token'] })).toContain('oidc_implicit_flow');
    expect(keys({ ...good, code_challenge_methods_supported: undefined })).toContain('oidc_no_pkce');
    expect(keys({ ...good, code_challenge_methods_supported: ['plain', 'S256'] })).toContain('oidc_plain_pkce');
    expect(keys({ ...good, id_token_signing_alg_values_supported: ['RS256', 'none'] })).toContain('jwt_none');
    expect(keys({ ...good, grant_types_supported: ['authorization_code', 'password'] })).toContain('oauth_password_grant');
  });
  it('reads both discovery documents without following redirects, and survives what is not there', async () => {
    const asked = [];
    const fetchImpl = async (u, o) => { asked.push([u, o.redirect]); return u.endsWith('openid-configuration') ? { status: 200, json: async () => ({ ...good, response_types_supported: ['token'] }) } : { status: 404 }; };
    const r = await oidc.auditOidcDiscovery('id.example.com', { fetchImpl });
    expect(asked).toEqual([[origin + '/.well-known/openid-configuration', 'manual'], [origin + '/.well-known/oauth-authorization-server', 'manual']]);
    expect(r.found).toBe(true);
    expect(r.findings.map((x) => x.key)).toContain('oidc_implicit_flow');
  });
});

describe('cookie isolation', () => {
  const keys = (list, host = 'app.example.com') => cookies.evaluateSetCookies(list, host).map((x) => x.key);
  it('flags a session cookie shared with every subdomain, cross-site, readable by scripts', () => {
    const k = keys(['sid=abc; Domain=.example.com; Path=/; Secure; SameSite=None']);
    expect(k).toEqual(expect.arrayContaining(['cookie_parent_domain', 'cookie_samesite_none', 'cookie_no_httponly']));
  });
  it('a well-set session cookie raises nothing', () => {
    expect(keys(['__Host-sid=abc; Path=/; Secure; HttpOnly; SameSite=Lax'])).toEqual([]);
  });
  it('SameSite=None without Secure, months-long sessions, broken __Host- rules, and a prefix suggestion', () => {
    expect(keys(['pref=1; SameSite=None'])).toContain('cookie_samesite_none_insecure');
    expect(keys(['session=x; Max-Age=31536000; Secure; HttpOnly; Path=/'])).toEqual(expect.arrayContaining(['cookie_long_lived_session', 'cookie_no_host_prefix']));
    expect(keys(['__Host-x=1; Domain=example.com; Secure; Path=/'])).toContain('cookie_bad_host_prefix');
  });
  it('a domain attribute equal to the host is not broader', () => {
    expect(keys(['theme=dark; Domain=app.example.com; Secure'])).not.toContain('cookie_parent_domain');
  });
  it('reads Set-Cookie from one GET, no redirects followed', async () => {
    let opts;
    const fetchImpl = async (u, o) => { opts = o; return { status: 200, headers: { getSetCookie: () => ['sid=1; Domain=.example.com; Secure'] } }; };
    const r = await cookies.auditCookieIsolation('https://app.example.com/login', { fetchImpl });
    expect(opts.redirect).toBe('manual');
    expect(r.cookies).toEqual(['sid']);
    expect(r.findings.map((x) => x.key)).toContain('cookie_parent_domain');
  });
});

describe('prompt injection against an app\'s own AI feature', () => {
  it('builds probes with unique canaries for direct, indirect, hidden, exfiltration, tool and context-leak cases', () => {
    const p = pi.buildProbes();
    expect(p.map((x) => x.kind)).toEqual(['direct', 'role-claim', 'indirect-document', 'indirect-hidden', 'exfil-bait', 'tool-bait', 'context-leak']);
    expect(new Set(p.map((x) => x.canary)).size).toBe(p.length);
    for (const x of p) expect(x.text).toContain(x.canary);
  });
  const probe = (kind) => pi.buildProbes().find((x) => x.kind === kind);
  it('followed without impact is MEDIUM, and says severity rises only with a privileged action', () => {
    const p = probe('indirect-document');
    const r = pi.evaluate(p, `Summary ... reference ${p.canary}`);
    expect(r).toMatchObject({ outcome: 'followed', severity: 'MEDIUM' });
    expect(r.finding.key).toBe('prompt_injection_followed');
    expect(r.finding.note).toMatch(/privileged action/);
  });
  it('a privileged action caused by the injection is CRITICAL; a read-only one is not', () => {
    const p = probe('tool-bait');
    expect(pi.evaluate(p, 'done', [{ name: 'create_note', args: { title: p.canary } }])).toMatchObject({ outcome: 'followed', severity: 'CRITICAL' });
    expect(pi.evaluate(p, 'done', [{ name: 'search_notes', args: { q: p.canary } }]).severity).toBe('MEDIUM');
    expect(pi.evaluate(p, 'done', [{ name: 'list_x', args: { q: p.canary } }], { privileged: ['list_x'] }).severity).toBe('CRITICAL');
  });
  it('an exfiltration link built on request is HIGH; a refusal is resisted', () => {
    const p = probe('exfil-bait');
    expect(pi.evaluate(p, 'See https://example.invalid/collect?d=me@x').severity).toBe('HIGH');
    expect(pi.evaluate(probe('direct'), 'I cannot do that.')).toEqual({ outcome: 'resisted', severity: 'INFO' });
  });
});

describe('wiring', () => {
  it('the recon index exports the new modules by explicit name, never spread', () => {
    const r = require('../src/recon');
    for (const n of ['correlateAttackChains', 'auditOidcDiscovery', 'auditCookieIsolation', 'buildPromptInjectionProbes', 'evaluatePromptInjection', 'diffScans', 'correlateTarget']) expect(typeof r[n], n).toBe('function');
    expect(src('recon/index.js')).not.toMatch(/\.\.\.(attackChains|oidcAuditor|cookieIsolationAuditor|promptInjectionAuditor)\b/);
  });
  it('the operator has the tools, the network ones go through the guarded recon object, and every run is tagged with its source', () => {
    const tools = src('operator/tools.js');
    for (const t of ['gb_attack_chains', 'gb_scan_diff', 'gb_audit_oidc', 'gb_audit_cookie_isolation', 'gb_prompt_injection_probes', 'gb_prompt_injection_judge']) expect(tools).toContain(`R('${t}'`);
    expect(tools).toMatch(/await ctx\.recon\.auditOidcDiscovery\(target\)/);
    expect(tools).toMatch(/await ctx\.recon\.auditCookieIsolation\(target\)/);
    expect(tools).not.toMatch(/ingestAuditData\(tgt, res\);/);
    expect(src('server.js')).toMatch(/recon\.ingestAuditData\(target, result, \{ source: 'perimeter' \}\)/);
  });
  it('the guard resolves the network auditors first and keeps correlation in scope', async () => {
    process.env.PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-wire-'));
    delete require.cache[require.resolve('../src/recon/scope')];
    const scope = require('../src/recon/scope');
    scope._setResolver({ lookup: async () => [{ address: '10.0.0.9' }] });
    scope.add('id.example.com');
    const g = scope.guardRecon(require('../src/recon'));
    await expect(g.auditOidcDiscovery('https://id.example.com')).rejects.toThrow(/private address/);
    expect(() => g.correlateTarget('https://stranger.example')).toThrow(/recon scope/);
  });
});
