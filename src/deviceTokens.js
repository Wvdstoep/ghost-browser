'use strict';
/**
 * deviceTokens.js — a durable per-device login for the app, so the owner signs in ONCE (through the SSO
 * handoff) and the device stays connected to the cluster from then on, with no per-profile sign-in.
 *
 * The friction it removes: the app used to reach the cluster through a hidden WebView carrying the SSO
 * cookie, and that WebView lived inside whichever browsing profile was open — so opening a new platform
 * (a fresh cookie jar) meant signing into the cluster again. A device token is not tied to any browsing
 * profile: it is a normal Bearer key the native HTTP client sends on every call. The browsing profiles
 * then only ever log into the actual platforms.
 *
 * A device token is minted behind the owner's SSO cookie (only the signed-in person can enroll a device
 * for themselves), is answered by the same `keys.get` the bearer auth already asks (extend), and resolves
 * to the owner. Revocable per device.
 *
 * SECURITY AUDIT 2026-12-27 (findings F6, F8):
 *  - STORED AS A HASH. The file held every token in plain text, so anyone who could read the volume (a backup,
 *    a copied profile) held every device's login. Only the SHA-256 is kept now; a plain file is migrated the
 *    first time it is read, and the token itself is shown once, at minting.
 *  - LAST USE AND IDLE EXPIRY. A token records when it was last used; one idle for too long stops working and is
 *    removed (a machine's after 14 days, a phone's or a connector's after 120). Rented GPU workers left a dozen
 *    live tokens behind after their containers were long gone.
 *  - A SCOPE FOR WHAT IS NOT A PERSON. A rented GPU worker (deviceId node-… / gpu-…) and a claude.ai connector
 *    (mcp-…) were given the same owner-level login as the owner's phone: console:true, which passes every
 *    owner-only gate (mint API tokens, widen the recon scope, reset the account). A machine is now scope "node"
 *    (not console, and server.js lets it reach only the device and training routes it uses); a connector is
 *    scope "connector" (it still sees what the owner sees, but cannot administer credentials or the scope).
 *    The owner's own devices are unchanged.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = () => path.join(process.env.PROFILE_DIR || '/profiles', '.device-tokens.json');
const PLAN = { maxConcurrent: 3, label: 'Device' };   // a device is the owner on their phone — same reach as the console
const PREFIX = 'gbd_';
const DAY = 24 * 3600 * 1000;
const IDLE_MS = { node: 14 * DAY, connector: 120 * DAY, '': 120 * DAY };
const TOUCH_MS = 10 * 60 * 1000;                      // last-use is written at most every ten minutes per token
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/** What a deviceId says about who holds the token: a machine, a connector, or one of the owner's devices. */
function scopeOf(deviceId, given) {
  if (given === 'node' || given === 'connector') return given;
  const id = String(deviceId || '');
  if (/^(node-|gpu-)/.test(id)) return 'node';
  if (/^mcp-/.test(id)) return 'connector';
  return '';
}

let cache = { mtime: -1, recs: null };
/* { <sha256>: { hash, owner, deviceId, name, createdAt, lastUsedAt, scope } }. A plain-text file (token as the
   key, token inside) is migrated to hashes on the spot. */
function read() {
  let mtime = -2; try { mtime = fs.statSync(FILE()).mtimeMs; } catch { return {}; }
  if (cache.recs && cache.mtime === mtime) return cache.recs;
  let raw = {}; try { raw = JSON.parse(fs.readFileSync(FILE(), 'utf8')) || {}; } catch { raw = {}; }
  const recs = {}; let migrated = false; const now = Date.now();
  for (const [k, r] of Object.entries(raw)) {
    if (!r || !r.owner) continue;
    if (r.token) {                                       // the old plain record
      const h = hash(r.token);
      recs[h] = { hash: h, owner: r.owner, deviceId: r.deviceId, name: r.name || r.deviceId, createdAt: r.createdAt || now,
        lastUsedAt: r.lastUsedAt || now, scope: scopeOf(r.deviceId, r.scope) };   // never used yet: its idle clock starts now
      migrated = true;
    } else if (r.hash && r.hash === k) recs[k] = { ...r, scope: scopeOf(r.deviceId, r.scope) };
  }
  if (migrated) write(recs);
  else cache = { mtime, recs };
  return recs;
}
function write(recs) {
  try {
    fs.mkdirSync(path.dirname(FILE()), { recursive: true });
    const f = FILE();
    fs.writeFileSync(f + '.tmp', JSON.stringify(recs), { mode: 0o600 });
    fs.renameSync(f + '.tmp', f);
    try { fs.chmodSync(f, 0o600); } catch { /* best effort */ }
  } catch { /* memory only then */ }
  cache = { mtime: -1, recs: null };
}

/** The keys-map entry a device token resolves to. A machine is never the console. */
function entryOf(rec, key) {
  return { key, owner: rec.owner, console: rec.scope !== 'node', device: true, deviceId: rec.deviceId, name: rec.name || rec.deviceId,
    plan: 'device', ...(rec.scope ? { scope: rec.scope } : {}), ...PLAN };
}
const idle = (rec, now = Date.now()) => now - (rec.lastUsedAt || rec.createdAt || 0) > (IDLE_MS[rec.scope || ''] || IDLE_MS['']);

/** Answer one presented token: its entry, or null (unknown, revoked, or idle too long — that one is removed). */
function lookup(token, now = Date.now()) {
  if (typeof token !== 'string' || !token.startsWith(PREFIX)) return null;
  const recs = read(); const h = hash(token); const rec = recs[h];
  if (!rec) return null;
  if (idle(rec, now)) { const all = { ...recs }; delete all[h]; write(all); return null; }
  if (now - (rec.lastUsedAt || 0) > TOUCH_MS) { const all = { ...recs, [h]: { ...rec, lastUsedAt: now } }; write(all); }
  return entryOf(rec, token);
}

/** Make `keys.get` also answer for device tokens (as apiTokens.extend does for minted API tokens). Idempotent. */
function extend(keys) {
  if (keys.__deviceTokens) return keys;
  const base = keys.get.bind(keys);
  keys.get = (k) => base(k) || lookup(k) || undefined;
  Object.defineProperty(keys, '__deviceTokens', { value: true });
  return keys;
}

/** At boot: migrate a plain file, drop what is idle too long, and wire the lookup. Returns how many are live. */
function load(keys, log) {
  extend(keys);
  const recs = read(); const now = Date.now();
  const live = {}; let dropped = 0;
  for (const [h, r] of Object.entries(recs)) { if (idle(r, now)) dropped++; else live[h] = r; }
  if (dropped) write(live);
  const n = Object.keys(live).length;
  if (log && log.info && (n || dropped)) log.info(`[device-token] ${n} device login(s)${dropped ? `, ${dropped} idle too long removed` : ''}`);
  return n;
}

/** Mint (or re-mint) a device's durable login for `owner`. One token per (owner, deviceId): re-enroll rotates it. */
function mint(keys, { owner, deviceId = '', name = '', scope } = {}) {
  if (!owner) throw new Error('owner required');
  if (keys) extend(keys);
  const all = { ...read() };
  const id = String(deviceId || crypto.randomBytes(6).toString('hex'));
  for (const [h, rec] of Object.entries(all)) { if (rec.owner === owner && rec.deviceId === id) delete all[h]; }   // rotate
  const token = PREFIX + crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  const rec = { hash: hash(token), owner, deviceId: id, name: String(name || id).slice(0, 60), createdAt: now, lastUsedAt: now, scope: scopeOf(id, scope) };
  all[rec.hash] = rec; write(all);
  return { token, owner, deviceId: id, name: rec.name, createdAt: now, ...(rec.scope ? { scope: rec.scope } : {}) };
}

/** The owner's devices (never the token or its hash). */
function list(owner) {
  return Object.values(read()).filter((r) => r.owner === owner)
    .map((r) => ({ deviceId: r.deviceId, name: r.name, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt || 0, ...(r.scope ? { scope: r.scope } : {}) }));
}

/** Revoke one device's login (by deviceId), owner-scoped. */
function revoke(_keys, owner, deviceId) {
  const all = { ...read() }; let gone = 0;
  for (const [h, rec] of Object.entries(all)) { if (rec.owner === owner && rec.deviceId === String(deviceId)) { delete all[h]; gone++; } }
  if (gone) write(all);
  return gone;
}

module.exports = { load, mint, list, revoke, lookup, extend, scopeOf, FILE, IDLE_MS, PREFIX };
