/**
 * A durable device login: minted once behind the owner's sign-in, answered by the same keys.get the bearer
 * auth checks (so it resolves to the owner), survives a restart via its file, rotates on re-enrol, and
 * revokes per device. No server, no cluster — the module against a temp file.
 *
 * Security audit 2026-12-27: the file keeps only hashes (a plain file is migrated), a token records its last
 * use and dies after too long idle, and a machine (node-/gpu-) or a connector (mcp-) gets a scope instead of
 * the owner-level login the owner's own phone has.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dt; let dir;
beforeEach(async () => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-')); process.env.PROFILE_DIR = dir; dt = await import('../src/deviceTokens.js?' + Math.random()); });
const fresh = () => dt.extend(new Map());

describe('durable device login', () => {
  it('mints an owner-scoped token that resolves like the console, and persists it', () => {
    const keys = fresh();
    const rec = dt.mint(keys, { owner: 'alice', deviceId: 'fold', name: 'Alice Fold' });
    expect(rec.token).toMatch(/^gbd_[0-9a-f]{48}$/);
    const entry = keys.get(rec.token);
    expect(entry).toMatchObject({ owner: 'alice', console: true, device: true, deviceId: 'fold', name: 'Alice Fold', plan: 'device' });
    expect(entry.scope).toBeUndefined();
    expect(entry.maxConcurrent).toBe(3);
    expect(fs.existsSync(dt.FILE())).toBe(true);
    expect(dt.list('alice')).toEqual([{ deviceId: 'fold', name: 'Alice Fold', createdAt: rec.createdAt, lastUsedAt: rec.createdAt }]);
    expect(JSON.stringify(dt.list('alice'))).not.toContain(rec.token);
  });
  it('load() wires a fresh keys map after a restart', () => {
    const rec = dt.mint(null, { owner: 'alice', deviceId: 'fold' });
    const keys2 = new Map(); expect(dt.load(keys2)).toBe(1);
    expect(keys2.get(rec.token)).toMatchObject({ owner: 'alice', console: true });
  });
  it('re-enrolling the same device rotates the token (the old one stops working)', () => {
    const keys = fresh();
    const a = dt.mint(keys, { owner: 'alice', deviceId: 'fold' });
    const b = dt.mint(keys, { owner: 'alice', deviceId: 'fold' });
    expect(b.token).not.toBe(a.token);
    expect(keys.get(a.token)).toBeUndefined(); expect(keys.get(b.token)).toBeTruthy();
    expect(dt.list('alice').length).toBe(1);
  });
  it('revoke removes one device, owner-scoped, and only that owner\'s', () => {
    const keys = fresh();
    const a = dt.mint(keys, { owner: 'alice', deviceId: 'fold' });
    dt.mint(keys, { owner: 'alice', deviceId: 'laptop' });
    dt.mint(keys, { owner: 'someone', deviceId: 'fold' });
    expect(dt.revoke(keys, 'alice', 'fold')).toBe(1);
    expect(keys.get(a.token)).toBeUndefined();
    expect(dt.list('alice').map((d) => d.deviceId)).toEqual(['laptop']);
    expect(dt.revoke(keys, 'alice', 'nope')).toBe(0);
    expect(dt.list('someone').length).toBe(1);
  });
  it('an environment key still wins over the device lookup', () => {
    const keys = new Map([['env-key', { owner: 'gb_1', plan: 'team' }]]); dt.extend(keys);
    expect(keys.get('env-key')).toMatchObject({ owner: 'gb_1' });
    expect(keys.get('gbd_nope')).toBeUndefined();
  });
});

describe('security audit 2026-12-27', () => {
  it('the file never holds a token, only its hash, and is readable by the owner only', () => {
    const rec = dt.mint(null, { owner: 'alice', deviceId: 'fold' });
    const text = fs.readFileSync(dt.FILE(), 'utf8');
    expect(text).not.toContain(rec.token);
    expect(text).toContain(require('crypto').createHash('sha256').update(rec.token).digest('hex'));
    if (process.platform !== 'win32') expect(fs.statSync(dt.FILE()).mode & 0o077).toBe(0);
  });
  it('migrates a plain-text file to hashes the first time it is read, and the old tokens keep working', () => {
    const token = 'gbd_' + 'a'.repeat(48);
    fs.writeFileSync(dt.FILE(), JSON.stringify({ [token]: { token, owner: 'alice', deviceId: 'fold', name: 'Fold', createdAt: 1 } }));
    const keys = new Map(); dt.load(keys);
    expect(fs.readFileSync(dt.FILE(), 'utf8')).not.toContain(token);
    expect(keys.get(token)).toMatchObject({ owner: 'alice', console: true });
  });
  it('a token idle too long stops working and is removed: a machine after 14 days, a phone after 120', () => {
    const machine = dt.mint(null, { owner: 'alice', deviceId: 'node-modal-1' });
    const phone = dt.mint(null, { owner: 'alice', deviceId: 'fold' });
    const later = (d) => Date.now() + d * 24 * 3600 * 1000;
    expect(dt.lookup(machine.token, later(13))).toBeTruthy();       // used at day 13: its clock restarts
    expect(dt.lookup(machine.token, later(13 + 15))).toBeNull();    // then idle 15 days
    expect(dt.list('alice').map((d) => d.deviceId)).toEqual(['fold']);
    expect(dt.lookup(phone.token, later(100))).toBeTruthy();
    expect(dt.lookup(phone.token, later(100 + 121))).toBeNull();
  });
  it('a rented GPU worker is a machine: never the console, scope node', () => {
    const keys = fresh();
    for (const deviceId of ['node-modal-c36d1ca57a5e', 'gpu-runpod']) {
      const rec = dt.mint(keys, { owner: 'alice', deviceId, name: 'Modal T4' });
      expect(rec.scope).toBe('node');
      expect(keys.get(rec.token)).toMatchObject({ owner: 'alice', console: false, device: true, scope: 'node' });
    }
  });
  it('a claude.ai connector is scope connector; the owner\'s phone has no scope', () => {
    const keys = fresh();
    expect(keys.get(dt.mint(keys, { owner: 'alice', deviceId: 'mcp-abc123', name: 'Claude (connector)' }).token)).toMatchObject({ console: true, scope: 'connector' });
    expect(keys.get(dt.mint(keys, { owner: 'alice', deviceId: 'SM-F926B' }).token).scope).toBeUndefined();
    expect(dt.scopeOf('node-1')).toBe('node'); expect(dt.scopeOf('mcp-x')).toBe('connector'); expect(dt.scopeOf('pixel')).toBe('');
  });
  it('a plain file\'s machine records are migrated as machines', () => {
    const token = 'gbd_' + 'b'.repeat(48);
    fs.writeFileSync(dt.FILE(), JSON.stringify({ [token]: { token, owner: 'alice', deviceId: 'node-modal-x', createdAt: 1 } }));
    const keys = new Map(); dt.load(keys);
    expect(keys.get(token)).toMatchObject({ console: false, scope: 'node' });
  });
});
