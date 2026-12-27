'use strict';
/*
 * THE AUDIT LOG (security audit 2026-12-27, finding F5).
 *
 * Nothing recorded who minted a token, widened the recon scope, enrolled a device, changed a setting or approved
 * a public action. A token handed to a script, a connector or a rented GPU worker could do any of those, and
 * afterwards there was no way to tell it had happened.
 *
 * Every sensitive action is appended to /profiles/audit-log.jsonl, one JSON object a line. Each entry carries
 * the hash of the one before it (prev) and its own hash over its content, so an entry that is edited, removed or
 * inserted afterwards breaks the chain at that point, and verify() says where. A recon result is recorded with the
 * SHA-256 of its content, which makes a stored finding checkable against the log (tamper-evident evidence).
 *
 * What it is not: a defence against someone with write access to the volume rewriting the WHOLE chain from the
 * first changed entry on. Exporting the latest hash elsewhere (the owner's console shows it) is what closes that.
 *
 * Values that look like secrets never enter the log: keys named token/secret/password/key/cookie/authorization are
 * replaced by "[redacted]", and long token-shaped strings anywhere are masked.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const fileOf = () => path.join(process.env.PROFILE_DIR || '/profiles', 'audit-log.jsonl');
/*
 * THE ANCHOR, OFF THIS VOLUME (roadmap I, 2026-12-27). A chain on one volume proves an entry was not changed on its
 * own; it cannot prove the WHOLE chain was not rewritten from some entry on. Every entry's seq and hash is also
 * appended to a file on another volume (the recordings volume in the pod, AUDIT_ANCHOR_DIR to choose) and written to
 * stdout, so a rewrite of the log has to match a second copy it cannot reach from the profiles volume. verify()
 * checks the chain against the anchors.
 */
const anchorOf = () => {
  const dir = process.env.AUDIT_ANCHOR_DIR || (fs.existsSync('/recordings') ? '/recordings' : '');
  return dir ? path.join(dir, '.audit-anchor.jsonl') : '';
};
const MAX_BYTES = 10 * 1024 * 1024;     // then the file rolls to audit-log.1.jsonl; the chain continues across it
const GENESIS = '0'.repeat(64);
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// A field whose NAME ends in one of these holds a secret (llmKey, accessToken, password); tokenId or tokenName do not.
const SECRET_KEY = /(token|secret|password|passwd|passphrase|authorization|cookie|cookies|key|credential|credentials)$/i;
// Fields that are hashes by design (evidence, the chain itself): never masked as token-shaped.
const HASH_KEY = /^(evidence|hash|prev|sha256|digest)$/i;
const TOKEN_SHAPE = /\b(gb[a-z]?_[A-Za-z0-9_\-]{16,}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}|[A-Za-z0-9_\-]{40,})\b/g;

/** A copy safe to keep: secret-named fields replaced, token-shaped strings masked, depth and size bounded. */
function redact(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return value.replace(TOKEN_SHAPE, (m) => m.slice(0, 4) + '…[masked]').slice(0, 500);
  if (typeof value !== 'object') return value;
  if (depth > 3) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value).slice(0, 50)) {
    out[k] = SECRET_KEY.test(k) ? '[redacted]' : (HASH_KEY.test(k) && typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)) ? v : redact(v, depth + 1);
  }
  return out;
}

/** Stable JSON (sorted keys), so the same entry always hashes the same. */
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
const hashOf = (entry) => { const { hash, ...rest } = entry; return sha256(canonical(rest)); };

/** Who did it, from the request's client (never the key itself). */
function actorOf(client) {
  const c = client || {};
  const via = c.tokenId ? 'api-token' : c.device ? (c.scope === 'node' ? 'machine' : c.scope === 'connector' ? 'connector' : 'device')
    : c.console ? 'console' : c.watchKey ? 'watch-key' : c.owner ? 'api-key' : 'unknown';
  return redact({ owner: c.owner || '', via, ...(c.deviceId ? { deviceId: c.deviceId } : {}), ...(c.tokenId ? { tokenId: c.tokenId } : {}), ...(c.tokenName ? { name: c.tokenName } : {}) });
}

let state = null;   // { seq, last } — read from the file's last line once
function lastLine(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size; if (!size) return null;
      const len = Math.min(size, 64 * 1024); const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n').filter(Boolean);
      return lines.length ? JSON.parse(lines[lines.length - 1]) : null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}
function current() {
  if (state) return state;
  const tail = lastLine(fileOf()) || lastLine(fileOf().replace(/\.jsonl$/, '.1.jsonl'));
  state = tail ? { seq: tail.seq, last: tail.hash } : { seq: 0, last: GENESIS };
  return state;
}

/**
 * Append one entry. Never throws: an action is never refused because it could not be logged (the failure is
 * returned so a caller can show it).
 *   action  "token.mint", "recon.scope.add", ...      actor  actorOf(req.client) or a plain object
 *   target  what it was done to                         detail anything else worth keeping (redacted here)
 */
function record(action, { actor = {}, target = '', detail = undefined, outcome = 'ok' } = {}) {
  try {
    const s = current();
    const entry = { seq: s.seq + 1, at: new Date().toISOString(), action: String(action).slice(0, 80), outcome,
      actor: redact(actor), target: redact(String(target || '')).slice(0, 300), ...(detail === undefined ? {} : { detail: redact(detail) }), prev: s.last };
    entry.hash = hashOf(entry);
    const file = fileOf();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl')); } catch { /* no file yet */ }
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
    state = { seq: entry.seq, last: entry.hash };
    const anchor = anchorOf();
    if (anchor) { try { fs.appendFileSync(anchor, JSON.stringify({ seq: entry.seq, hash: entry.hash, at: entry.at }) + '\n', { mode: 0o600 }); } catch { /* the log itself is written */ } }
    if (process.env.AUDIT_STDOUT !== '0') { try { process.stdout.write(`[audit] #${entry.seq} ${entry.action} ${entry.outcome} ${entry.hash}\n`); } catch { /* never */ } }
    return { ok: true, seq: entry.seq, hash: entry.hash };
  } catch (e) { return { ok: false, error: e.message }; }
}

/** The SHA-256 a piece of evidence is recorded under (canonical JSON for objects). */
const evidenceHash = (v) => sha256(typeof v === 'string' ? v : canonical(v));

function readAll() {
  const out = [];
  for (const f of [fileOf().replace(/\.jsonl$/, '.1.jsonl'), fileOf()]) {
    let text = ''; try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) { if (!line.trim()) continue; try { out.push(JSON.parse(line)); } catch { out.push({ unreadable: true, raw: line.slice(0, 80) }); } }
  }
  return out;
}

/** Walk the chain. → { ok, entries, last, brokenAt?, why? } */
function verify() {
  const all = readAll();
  let prev = all.length && all[0].prev && all[0].seq > 1 ? all[0].prev : GENESIS;   // after a roll the kept file starts mid-chain
  for (const e of all) {
    if (e.unreadable) return { ok: false, entries: all.length, brokenAt: null, why: 'an unreadable line' };
    if (e.prev !== prev) return { ok: false, entries: all.length, brokenAt: e.seq, why: 'its prev does not match the entry before it (one was removed, inserted or edited)' };
    if (hashOf(e) !== e.hash) return { ok: false, entries: all.length, brokenAt: e.seq, why: 'its content does not match its hash (it was edited)' };
    prev = e.hash;
  }
  return { ok: true, entries: all.length, last: prev, anchored: checkAnchors(all) };
}

/** The chain against its off-volume anchors: every anchored seq still has the anchored hash, and none is missing. */
function checkAnchors(all) {
  const anchor = anchorOf();
  if (!anchor) return { ok: null, why: 'no anchor volume' };
  let text = ''; try { text = fs.readFileSync(anchor, 'utf8'); } catch { return { ok: all.length === 0, anchors: 0, ...(all.length ? { why: 'entries exist but no anchors were found' } : {}) }; }
  const bySeq = new Map(all.map((e) => [e.seq, e.hash]));
  const first = all.length ? all[0].seq : Infinity;    // entries before a roll are no longer in the files
  let n = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let a; try { a = JSON.parse(line); } catch { continue; }
    n++;
    if (a.seq < first) continue;
    if (!bySeq.has(a.seq)) return { ok: false, anchors: n, brokenAt: a.seq, why: 'an anchored entry is missing from the log (it was truncated or rewritten)' };
    if (bySeq.get(a.seq) !== a.hash) return { ok: false, anchors: n, brokenAt: a.seq, why: 'the log entry differs from its anchor (the chain was rewritten)' };
  }
  return { ok: true, anchors: n };
}

/** Newest first, optionally one action (prefix) only. */
function list({ limit = 100, action = '' } = {}) {
  const all = readAll().filter((e) => !action || String(e.action || '').startsWith(action));
  return all.slice(-Math.min(Math.max(Number(limit) || 100, 1), 1000)).reverse();
}

function _reset() { state = null; }

module.exports = { checkAnchors, anchorOf, record, actorOf, redact, verify, list, evidenceHash, canonical, GENESIS, _reset, fileOf };
