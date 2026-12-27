/*
 * recon-sandbox-detect.test.js (2026-12-27): every vulnerable sandbox app is scanned by the REAL auditor the training
 * data needs, so "collect" actually produces positive episodes for that module. Boots each app on 127.0.0.1, runs the
 * matching auditor against it, asserts a finding, and tears it down. Pure localhost, a few seconds.
 */
import { describe, it, expect } from 'vitest';
const sandbox = require('../src/recon/reconSandbox');
const recon = require('../src/recon');

async function withApp(name, fn) {
  const app = sandbox.APPS.find((a) => a.name === name);
  expect(app, name).toBeTruthy();
  const { server, base } = await sandbox.startApp(app);
  try { return await fn(base); } finally { await new Promise((r) => server.close(r)); }
}
const keys = (r) => (r.findings || []).map((f) => (f.key || f.title || '').toString());

describe('each sandbox app triggers its auditor', () => {
  it('vuln-ssti: template injection evaluates 31*37', async () => {
    const r = await withApp('vuln-ssti', (b) => recon.auditPolyglotSsti(b));
    expect(r.findings.length, JSON.stringify(r).slice(0, 300)).toBeGreaterThan(0);
  });
  it('vuln-ssrf: cloud-metadata SSRF', async () => {
    const r = await withApp('vuln-ssrf', (b) => recon.auditCloudMetadataBoundaries(b));
    expect(r.findings.length).toBeGreaterThan(0);
  });
  it('vuln-authz: unauth access (auth matrix) and mass assignment', async () => {
    const am = await withApp('vuln-authz', (b) => recon.auditAuthMatrix(b));
    expect(am.findings.length).toBeGreaterThan(0);
    const ma = await withApp('vuln-authz', (b) => recon.auditMassAssignment(b));
    expect(ma.findings.length).toBeGreaterThan(0);
  });
  it('vuln-cache2: web cache deception', async () => {
    const r = await withApp('vuln-cache2', (b) => recon.auditWebCacheDeception(b));
    expect(r.findings.length).toBeGreaterThan(0);
  });
  it('vuln-sqli: blind SQL injection by timing', async () => {
    const r = await withApp('vuln-sqli', (b) => recon.auditSqliTimingDifferential(b));
    expect(r.findings.length).toBeGreaterThan(0);
  }, 20000);
  it('vuln-session: weak cookies and a guessable token', async () => {
    const ci = await withApp('vuln-session', (b) => recon.auditCookieIsolation(b));
    expect(keys(ci).some((k) => /cookie_(no_httponly|parent_domain|samesite_none)/.test(k))).toBe(true);
    const tr = await withApp('vuln-session', (b) => recon.auditTokenRandomness(b));
    expect(keys(tr).some((k) => /session_token/.test(k))).toBe(true);
  });
  it('vuln-identity: weak OpenID configuration', async () => {
    const r = await withApp('vuln-identity', (b) => recon.auditOidcDiscovery(b));
    expect(r.findings.length).toBeGreaterThan(1);
  });
  it('vuln-files: path traversal to a benign marker via the director arg shape', async () => {
    const r = await withApp('vuln-files', (b) => recon.auditPathTraversal({ endpoint: b }));
    expect(keys(r)).toContain('path_traversal');
  });
});
