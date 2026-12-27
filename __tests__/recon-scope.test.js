/*
 * recon-scope.test.js (2026-11-28): the recon routes, a workflow's recon step, the agent's recon tools and the
 * operator's ~60 recon functions scanned ANY target for ANY key — the token a Claude connector holds included.
 * Now only the account's own apps and domains the owner declared, and only the signed-in owner widens that.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let dir, prev, scope;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-scope-'));
  prev = process.env.PROFILE_DIR; process.env.PROFILE_DIR = dir;
  fs.writeFileSync(path.join(dir, 'cluster-apps.json'), JSON.stringify([{ id: 'a', host: 'shop.my-app.engineer', url: 'https://shop.my-app.engineer' }]));
  delete require.cache[require.resolve('../src/recon/scope')];
  scope = require('../src/recon/scope');
});
afterEach(() => { if (prev === undefined) delete process.env.PROFILE_DIR; else process.env.PROFILE_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });

describe('what is in scope', () => {
  it('refuses a stranger, allows an own app (exactly that host) and a declared domain with its subdomains', () => {
    expect(scope.check('https://example.org').ok).toBe(false);
    expect(scope.check('https://shop.my-app.engineer/x').ok).toBe(true);
    expect(scope.check('other.my-app.engineer').ok).toBe(false);   // another account's app is NOT own
    scope.add('Client.NL', { note: 'contract' });
    expect(scope.check('client.nl').ok).toBe(true);
    expect(scope.check('https://api.client.nl:8443/v1').ok).toBe(true);
    expect(scope.check('evilclient.nl').ok).toBe(false);
    expect(scope.check('client.nl.evil.com').ok).toBe(false);
    scope.remove('client.nl');
    expect(scope.check('client.nl').ok).toBe(false);
  });
  it('refuses what is not a host at all', () => {
    expect(scope.check('').ok).toBe(false);
    expect(scope.check('localhost').ok).toBe(false);
    expect(() => scope.add('not a domain')).toThrow();
  });
  it('assertInScope throws 403 for a key and lets the signed-in owner through', () => {
    let err; try { scope.assertInScope(['https://shop.my-app.engineer', 'https://example.org']); } catch (e) { err = e; }
    expect(err && err.status).toBe(403);
    expect(() => scope.assertInScope('https://example.org', { console: true })).not.toThrow();
  });
});

describe('the operator recon object', () => {
  const calls = [];
  const fake = () => ({
    auditTarget: (t) => { calls.push(t); return 'scanned'; },
    auditBola: (o) => { calls.push(o.targetUrl); return 'bola'; },
    auditPolyglotSsti: (t, o) => 'ssti',
    executeSecurityScript: (profile, script) => 'ran',
    ingestAuditData: (t) => 'kept',
  });
  it('finds targets as a first-argument domain, in target-named fields and as any http(s) address', () => {
    expect(scope.targetsIn(['example.org'])).toEqual(['example.org']);
    expect(scope.targetsIn(['default', { targetUrl: 'https://a.example' }])).toEqual(['https://a.example']);
    expect(scope.targetsIn(['shop.my-app.engineer', { endpoints: ['https://b.example/graphql'] }])).toEqual(['shop.my-app.engineer', 'https://b.example/graphql']);
    expect(scope.targetsIn(['facebook', 'document.cookie'])).toEqual([]);   // a profile and a script are no targets
  });
  it('refuses an out-of-scope call before it runs, and runs an in-scope one (resolved first: audit 2026-12-27)', async () => {
    scope._setResolver({ lookup: async () => [{ address: '93.184.216.34' }] });
    const r = scope.guardRecon(fake());
    calls.length = 0;
    expect(() => r.auditTarget('example.org')).toThrow(/recon scope/);
    expect(() => r.auditBola({ targetUrl: 'https://example.org/api' })).toThrow(/recon scope/);
    expect(() => r.auditPolyglotSsti('shop.my-app.engineer', { endpoints: ['https://example.org/x'] })).toThrow(/recon scope/);
    expect(calls).toEqual([]);
    await expect(r.auditTarget('shop.my-app.engineer')).resolves.toBe('scanned');
    expect(r.executeSecurityScript('facebook', 'document.cookie')).toBe('ran');
    expect(r.ingestAuditData('example.org')).toBe('kept');   // bookkeeping touches no target
  });
});

describe('the agent tools', () => {
  it('recon_scan and session_invalidation_probe refuse an out-of-scope target without scanning', async () => {
    const security = require('../src/tools/security');
    const seen = [];
    const ctx = { page: () => null, step: () => {}, observe: (t) => seen.push(t) };
    await security.recon_scan(ctx, { target: 'example.org' });
    await security.session_invalidation_probe(ctx, { loginUrl: 'https://shop.my-app.engineer/login', passwordChangeUrl: 'https://shop.my-app.engineer/pw', protectedUrl: 'https://example.org/me' });
    expect(seen).toHaveLength(2);
    for (const s of seen) expect(s).toMatch(/refused: .*recon scope/);
  });
});

describe('the wiring in server.js', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  it('guards both recon routes, the workflow recon step and the operator recon object', () => {
    expect(src).toMatch(/app\.post\('\/v1\/recon\/scan'[\s\S]{0,400}await reconScope\.assertReachable\(target, \{ console: isOwner\(req\.client\) \}\)/);
    expect(src).toMatch(/app\.post\('\/v1\/recon\/session-probe'[\s\S]{0,500}await reconScope\.assertReachable\(\[loginUrl, passwordChangeUrl, protectedUrl\], \{ console: isOwner\(req\.client\) \}\)/);
    expect(src).toMatch(/function makeRunRecon\(\)[\s\S]{0,600}await require\('\.\/recon\/scope'\)\.assertReachable\(parsed\.origin\)/);
    expect(src).toMatch(/recon: require\('\.\/recon\/scope'\)\.guardRecon\(\{/);
  });
  it('the two page-bound operator functions are held to the scope of the page they run on (audit 2026-12-27)', () => {
    expect(src).toMatch(/auditActivePage: async \(profile\) => \{[\s\S]{0,200}assertPageInScope\(s\.page\);\s*return recon\.auditActivePage/);
    expect(src).toMatch(/executeSecurityScript: async \(profile, script\) => \{[\s\S]{0,200}assertPageInScope\(s\.page\);\s*return recon\.executeSecurityScript/);
  });
  it('lets only the signed-in owner change the scope', () => {
    const post = src.match(/app\.post\('\/v1\/recon\/scope'[\s\S]{0,200}/)[0];
    const del = src.match(/app\.delete\('\/v1\/recon\/scope'[\s\S]{0,200}/)[0];
    expect(post).toMatch(/if \(!isOwner\(req\.client\)\) return res\.status\(403\)/);   // not a connector (audit 2026-12-27)
    expect(del).toMatch(/if \(!isOwner\(req\.client\)\) return res\.status\(403\)/);
  });
});
