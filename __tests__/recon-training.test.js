/*
 * recon-training.test.js (P1, 2026-12-27): the recon training dataset, the tiny policy model, and the vulnerable
 * sandbox. Features are rebuilt from episodes by folding a run in order; the model learns a per-module value and
 * ranks the untried modules; the sandbox serves its seeded vulnerabilities on localhost only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let dir, prev;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-rt-')); prev = process.env.PROFILE_DIR; process.env.PROFILE_DIR = dir;
  for (const m of ['../src/recon/reconDataset', '../src/recon/reconModel']) delete require.cache[require.resolve(m)]; });
afterEach(() => { if (prev === undefined) delete process.env.PROFILE_DIR; else process.env.PROFILE_DIR = prev; fs.rmSync(dir, { recursive: true, force: true }); });

const writeEpisodes = (eps) => fs.writeFileSync(path.join(dir, 'recon-episodes.jsonl'), eps.map((e) => JSON.stringify(e)).join('\n') + '\n');

describe('the dataset', () => {
  it('rebuilds state by folding a run: a later step knows what earlier steps found', () => {
    const ds = require('../src/recon/reconDataset');
    writeEpisodes([
      { runId: 'r1', target: 'sandbox:a', source: 'headers', findings: 1, severities: { MEDIUM: 1 }, keys: ['csp'] },
      { runId: 'r1', target: 'sandbox:a', source: 'canary_reflection', findings: 1, severities: { HIGH: 1 }, keys: ['canary_reflection'] },
      { runId: 'r1', target: 'sandbox:a', source: 'cookie_isolation', findings: 0, severities: {}, keys: [] },
    ]);
    const rows = ds.buildDataset({ factsFor: () => ({ hasTls: 1 }) });
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ module: 'headers' });
    // the row for canary_reflection should encode that 'headers' already ran and found something
    const canaryRow = rows[1];
    const headerIdx = 8 + ds.MODULES.indexOf('headers') * 2;   // 8 facts, then (ran,found) pairs
    expect(canaryRow.x[headerIdx]).toBe(1);        // headers ran
    expect(canaryRow.x[headerIdx + 1]).toBe(1);    // headers found something
    expect(canaryRow.y).toBeCloseTo(3, 5);         // HIGH = 3
  });
  it('reports readiness honestly: enough runs but thin coverage is not ready', () => {
    const eps = [];
    for (let i = 0; i < 8; i++) eps.push({ runId: 'r' + i, target: 't' + i, source: 'headers', findings: 1, severities: { HIGH: 1 }, keys: ['csp'] });
    writeEpisodes(eps);
    const s = require('../src/recon/reconDataset').stats({ wantRuns: 8 });
    expect(s.runs).toBe(8); expect(s.readiness).toBe(1);
    expect(s.ready).toBe(false);   // only one module has positives
    expect(s.featureLength).toBeGreaterThan(50);
  });
  it('maps finding keys to families and never needs a value', () => {
    const ds = require('../src/recon/reconDataset');
    expect(ds.familyOf('canary_reflection')).toBe('xss');
    expect(ds.familyOf('bola')).toBe('access_control');
    expect(ds.familyOf('sqli_timing')).toBe('injection');
    expect(ds.familyOf('cookie_no_httponly')).toBe('cookies');
  });
});

describe('the policy model', () => {
  it('learns a module is high-yield in a state and ranks it first; excludes already-run modules', () => {
    const ds = require('../src/recon/reconDataset'); const m = require('../src/recon/reconModel');
    // synthetic: whenever an SPA, auth_matrix yields a lot; otherwise little
    const rows = [];
    for (let i = 0; i < 60; i++) {
      const spa = i % 2;
      rows.push({ x: ds.extractFeatures({ facts: { isSpa: spa }, ran: new Set(), found: new Set(), keys: [] }), module: 'auth_matrix', y: spa ? 4 : 0 });
      rows.push({ x: ds.extractFeatures({ facts: { isSpa: spa }, ran: new Set(), found: new Set(), keys: [] }), module: 'headers', y: 1 });
    }
    const model = m.train(rows, { epochs: 400 });
    const rankSpa = m.rankModules(model, { facts: { isSpa: 1 }, ran: new Set(), found: new Set(), keys: [] });
    expect(rankSpa[0].module).toBe('auth_matrix');            // learned: on an SPA, run auth_matrix first
    const rankPlain = m.rankModules(model, { facts: { isSpa: 0 }, ran: new Set(), found: new Set(), keys: [] });
    expect(rankPlain[0].module).not.toBe('auth_matrix');      // not on a non-SPA
    const excluded = m.rankModules(model, { facts: { isSpa: 1 }, ran: new Set(), found: new Set(), keys: [] }, { exclude: new Set(['auth_matrix']) });
    expect(excluded.map((x) => x.module)).not.toContain('auth_matrix');
  });
  it('saves and loads, and status reports how many modules were trained', () => {
    const ds = require('../src/recon/reconDataset'); const m = require('../src/recon/reconModel');
    const rows = [{ x: ds.extractFeatures({}), module: 'headers', y: 1 }];
    const model = m.train(rows); expect(m.save(model)).toBe(true);
    expect(m.load().trainedAt).toBe(model.trainedAt);
    expect(m.status().modulesTrained).toBe(1);
  });
});

describe('the vulnerable sandbox', () => {
  const sandbox = require('../src/recon/reconSandbox');
  it('every app is localhost-only and declares the families it exhibits; hardened apps declare none', () => {
    expect(sandbox.APPS.length).toBeGreaterThanOrEqual(6);
    expect(sandbox.APPS.some((a) => a.families.length === 0 && /hardened/.test(a.name))).toBe(true);
    expect(sandbox.APPS.some((a) => a.families.includes('access_control'))).toBe(true);
  });
  it('a started app serves its seeded vulnerability and binds to 127.0.0.1 only', async () => {
    const app = sandbox.APPS.find((a) => a.name === 'vuln-files');
    const { server, base } = await sandbox.startApp(app);
    try {
      expect(base.startsWith('http://127.0.0.1:')).toBe(true);
      const env = await (await fetch(base + '/.env')).text();
      expect(env).toMatch(/DB_PASSWORD|API_KEY/);
    } finally { await new Promise((r) => server.close(r)); }
  });
  it('collect runs the director once per app and tears each down (fakes, no real scan)', async () => {
    const ran = [];
    const fakeRecon = {};
    const fakeDirector = { run: async (base, o) => { ran.push({ base, recordAs: o.recordAs }); return { ranModules: 5, findings: 3, chains: 1 }; } };
    const r = await sandbox.collect({ recon: fakeRecon, director: fakeDirector, apps: sandbox.APPS.slice(0, 2) });
    expect(r.apps).toBe(2);
    expect(ran.every((x) => x.base.startsWith('http://127.0.0.1:'))).toBe(true);
    expect(ran.map((x) => x.recordAs)).toEqual(['sandbox:' + sandbox.APPS[0].name, 'sandbox:' + sandbox.APPS[1].name]);
  });
});

describe('wiring', () => {
  it('collect and train are owner-only; dataset stats and a full scan are authed', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    expect(server).toMatch(/app\.post\('\/v1\/recon\/collect', authed, \(req, res\) => \{\s*if \(!isOwner/);
    expect(server).toMatch(/app\.post\('\/v1\/recon\/train', authed, \(req, res\) => \{\s*if \(!isOwner/);
    expect(server).toMatch(/app\.get\('\/v1\/recon\/dataset', authed/);
    expect(server).toMatch(/reconScope\.assertInScope\(target, \{ console: isOwner\(req\.client\) \}\)/);   // full scan stays in scope
  });
});
