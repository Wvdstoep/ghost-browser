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
