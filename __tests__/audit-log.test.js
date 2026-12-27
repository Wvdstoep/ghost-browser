/*
 * audit-log.test.js (security audit 2026-12-27, F5/F7): every sensitive action is appended to a hash chain; an
 * edited, removed or inserted entry breaks it where it happened; secrets never enter it; a recon result is
 * recorded by the hash of its content, so a stored finding can be checked against the log.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let log;
beforeEach(() => {
  process.env.PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-auditlog-'));
  delete require.cache[require.resolve('../src/auditLog')];
  log = require('../src/auditLog');
});
const lines = () => fs.readFileSync(log.fileOf(), 'utf8').trim().split('\n');
const rewrite = (arr) => fs.writeFileSync(log.fileOf(), arr.join('\n') + '\n');

describe('the chain', () => {
  it('appends entries that each name the hash of the one before, and verifies', () => {
    log.record('token.mint', { actor: { owner: 'alice', via: 'console' }, target: 't_1' });
    log.record('recon.scope.add', { actor: { owner: 'alice', via: 'console' }, target: 'client.example' });
    const [a, b] = lines().map((l) => JSON.parse(l));
    expect(a.prev).toBe(log.GENESIS); expect(b.prev).toBe(a.hash); expect(b.seq).toBe(2);
    expect(log.verify()).toMatchObject({ ok: true, entries: 2, last: b.hash });
  });
  it('an edited entry breaks the chain at that entry', () => {
    for (const t of ['a', 'b', 'c']) log.record('x', { target: t });
    const all = lines(); const e = JSON.parse(all[1]); e.target = 'changed'; all[1] = JSON.stringify(e); rewrite(all);
    expect(log.verify()).toMatchObject({ ok: false, brokenAt: 2 });
  });
  it('a removed or an inserted entry breaks it too', () => {
    for (const t of ['a', 'b', 'c']) log.record('x', { target: t });
    const all = lines();
    rewrite([all[0], all[2]]);
    expect(log.verify()).toMatchObject({ ok: false, brokenAt: 3 });
    rewrite([all[0], all[1], all[1], all[2]]);
    expect(log.verify().ok).toBe(false);
  });
  it('continues the chain after a restart (it reads its own last entry)', () => {
    log.record('a'); const first = JSON.parse(lines()[0]);
    log._reset();
    log.record('b');
    expect(JSON.parse(lines()[1]).prev).toBe(first.hash);
    expect(log.verify().ok).toBe(true);
  });
  it('never throws, even when it cannot write', () => {
    process.env.PROFILE_DIR = path.join(log.fileOf(), 'not-a-dir', '\u0000');
    log._reset();
    expect(() => log.record('x')).not.toThrow();
  });
});

describe('what goes in', () => {
  it('redacts secret-named fields and masks token-shaped strings anywhere', () => {
    log.record('settings.change', { detail: { llmKey: 'sk-live-123', fields: ['llmKey'], note: 'key gbd_' + 'a'.repeat(48) + ' used', nested: { password: 'x', Authorization: 'Bearer y' } } });
    const text = fs.readFileSync(log.fileOf(), 'utf8');
    expect(text).not.toContain('sk-live-123'); expect(text).not.toContain('a'.repeat(48));
    const e = JSON.parse(lines()[0]);
    expect(e.detail.llmKey).toBe('[redacted]'); expect(e.detail.nested.password).toBe('[redacted]'); expect(e.detail.nested.Authorization).toBe('[redacted]');
    expect(e.detail.fields).toEqual(['llmKey']);
  });
  it('names who did it from the request client, never the key', () => {
    expect(log.actorOf({ owner: 'alice', console: true })).toEqual({ owner: 'alice', via: 'console' });
    expect(log.actorOf({ owner: 'alice', console: true, device: true, deviceId: 'fold', key: 'gbd_x' })).toEqual({ owner: 'alice', via: 'device', deviceId: 'fold' });
    expect(log.actorOf({ owner: 'alice', device: true, scope: 'node', deviceId: 'node-1' }).via).toBe('machine');
    expect(log.actorOf({ owner: 'alice', console: true, device: true, scope: 'connector', deviceId: 'mcp-1' }).via).toBe('connector');
    expect(log.actorOf({ owner: 'tok_ab', tokenId: 't_ab', tokenName: 'ci' })).toEqual({ owner: 'tok_ab', via: 'api-token', tokenId: 't_ab', name: 'ci' });
    expect(log.actorOf({ owner: 'gb_42c3f' }).via).toBe('api-key');
  });
  it('records evidence by the hash of its content: the same finding hashes the same, a changed one does not', () => {
    const finding = { target: 'client.example', findings: [{ id: 'CSP', severity: 'low' }] };
    const h = log.evidenceHash(finding);
    expect(log.evidenceHash({ findings: [{ severity: 'low', id: 'CSP' }], target: 'client.example' })).toBe(h);   // key order does not matter
    expect(log.evidenceHash({ ...finding, findings: [] })).not.toBe(h);
    log.record('recon.scan', { target: 'client.example', detail: { evidence: h } });
    expect(log.list({ action: 'recon.' })[0].detail.evidence).toBe(h);
  });
  it('lists newest first, filtered by action prefix', () => {
    log.record('token.mint'); log.record('recon.scan'); log.record('token.revoke');
    expect(log.list().map((e) => e.action)).toEqual(['token.revoke', 'recon.scan', 'token.mint']);
    expect(log.list({ action: 'token.' }).map((e) => e.action)).toEqual(['token.revoke', 'token.mint']);
  });
});

describe('the anchor on another volume (roadmap I, 2026-12-27)', () => {
  let anchorDir;
  beforeEach(() => { anchorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-anchor-')); process.env.AUDIT_ANCHOR_DIR = anchorDir; process.env.AUDIT_STDOUT = '0'; log._reset(); });
  afterEach(() => { delete process.env.AUDIT_ANCHOR_DIR; delete process.env.AUDIT_STDOUT; });
  it('every entry is anchored, and the chain matches its anchors', () => {
    for (const t of ['a', 'b', 'c']) log.record('x', { target: t });
    expect(fs.readFileSync(log.anchorOf(), 'utf8').trim().split('\n')).toHaveLength(3);
    expect(log.verify()).toMatchObject({ ok: true, anchored: { ok: true, anchors: 3 } });
  });
  it('catches a WHOLE chain rewritten consistently from one entry on, which the chain alone cannot', () => {
    for (const t of ['a', 'b', 'c']) log.record('x', { target: t });
    // the attacker rewrites entry 2 and recomputes every hash after it: the chain itself verifies again
    const all = lines().map((l) => JSON.parse(l));
    all[1].target = 'forged';
    for (let i = 1; i < all.length; i++) { all[i].prev = all[i - 1].hash; const { hash, ...rest } = all[i]; all[i].hash = require('crypto').createHash('sha256').update(log.canonical(rest)).digest('hex'); }
    rewrite(all.map((e) => JSON.stringify(e)));
    const v = log.verify();
    expect(v.ok).toBe(true);                        // the chain alone is fooled
    expect(v.anchored).toMatchObject({ ok: false, brokenAt: 2 });
  });
  it('catches a truncated log', () => {
    for (const t of ['a', 'b', 'c']) log.record('x', { target: t });
    rewrite(lines().slice(0, 2));
    expect(log.verify().anchored).toMatchObject({ ok: false, brokenAt: 3 });
  });
});
