'use strict';
/*
 * WHAT CLAUDE DID, KEPT WELL ENOUGH TO DO IT AGAIN (replays, owner 2026-12-30).
 *
 * mcpCapture keeps connector runs as training data: "click [29]" beside the list it was read from. This keeps
 * the same calls as a repeatable recording: which control number 29 WAS. One file per session, so a job can be
 * saved as a replay after the session is closed and after a restart. Nothing typed into a password or code
 * field is ever kept.
 */
const fs = require('fs');
const path = require('path');
const { describe, nameOf, isField } = require('./replayMatch');

const MAX_STEPS = 300;
const KEEP_MS = 14 * 24 * 3600 * 1000;
const SECRET = /passw|wachtwoord|has[łl]o|kennwort|contrase|one.?time|\botp\b|2fa|verification code|security code|verificatiecode|\bcvc\b|\bcvv\b|\bpin\b|card number|kaartnummer|numer karty/i;
const SID = /^s-[a-z0-9]+-[a-z0-9]+$/;

const d0 = (o, k) => String((o && o[k]) || '').slice(0, 2000);

function createRecorder({ dir, now = Date.now }) {
  const open = new Map();   // sessionId -> recording; `els` (the last list) stays in memory only
  const file = (sid) => path.join(dir, `${sid}.json`);

  function load(sid) {
    if (!SID.test(String(sid || ''))) return null;
    if (open.has(sid)) return open.get(sid);
    try { const r = JSON.parse(fs.readFileSync(file(sid), 'utf8')); open.set(sid, r); return r; } catch { return null; }
  }
  function persist(r) {
    fs.mkdirSync(dir, { recursive: true });
    const { els, ...keep } = r;
    fs.writeFileSync(`${file(r.sessionId)}.tmp`, JSON.stringify(keep), { mode: 0o600 });
    fs.renameSync(`${file(r.sessionId)}.tmp`, file(r.sessionId));
  }
  function sweep() {
    try {
      for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        if (now() - fs.statSync(p).mtimeMs > KEEP_MS) { fs.unlinkSync(p); open.delete(f.replace(/\.json$/, '')); }
      }
    } catch { /* no recordings yet */ }
    if (open.size > 200) for (const k of [...open.keys()].slice(0, open.size - 200)) open.delete(k);
  }

  const elementAt = (r, index) => (r.els || []).find((e) => Number(e.index) === Number(index));
  const isSecret = (e) => !!e && (e.type === 'password' || SECRET.test(`${nameOf(e)} ${e.placeholder || ''} ${e.id || ''}`));

  function toStep(r, tool, a, data) {
    const el = a.index != null ? elementAt(r, a.index) : null;
    const target = el ? describe(el, r.els) : (a.index != null ? { name: '', unknown: true } : null);
    switch (tool) {
      case 'app_open': return { do: 'app', pkg: String(a.pkg || ''), label: String(a.label || ''), ...(a.mode ? { mode: a.mode } : {}) };
      case 'app_scroll': return { do: 'scroll', direction: String(a.direction) };
      case 'app_swipe': return { do: 'swipe', x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2, ...(a.ms ? { ms: a.ms } : {}) };
      case 'browser_navigate': return { do: 'open', url: String(a.url || '') };
      case 'browser_click':
        r.focus = el ? { secret: isSecret(el), name: nameOf(el), field: isField(el) } : null;
        return a.text != null ? { do: 'click', target: { kind: 'text', name: String(a.text), nth: 0 }, ...(a.long ? { long: true } : {}) } : { do: 'click', target, ...(a.long ? { long: true } : {}) };
      case 'browser_type': {
        const secret = isSecret(el);
        r.focus = { secret, name: el ? nameOf(el) : '', field: true };
        return { do: 'type', target, text: secret ? '' : String(a.text == null ? '' : a.text), submit: a.submit === true, ...(a.commit === false ? { commit: false } : {}), ...(a.clear != null ? { clear: a.clear === true } : {}), ...(secret ? { secret: true } : {}) };
      }
      case 'browser_press_key': {
        if (a.key != null) return { do: 'key', key: String(a.key) };
        const secret = !!(r.focus && r.focus.secret);
        return { do: 'keys', text: secret ? '' : String(a.text || ''), ...(secret ? { secret: true } : {}) };
      }
      case 'browser_click_at': r.focus = null; return { do: 'spot', x: Number(a.x), y: Number(a.y) };
      case 'browser_scroll': return { do: 'scroll', dy: Number(a.dy) };
      case 'browser_wait_for': return { do: 'wait', text: String(a.text || '') };
      case 'browser_upload_file': return { do: 'upload', target, fileId: String(a.fileId || '') };
      case 'browser_read': {
        if (a.offset) return null;   // the next part of the same page: the replay reads it whole
        /* The page itself, for "phone is this number here" at saving (replayRows.js); the last ten reads are enough. */
        const reads = r.steps.filter((s) => s.do === 'read' && s.page); if (reads.length >= 10) delete reads[0].page;
        const page = { url: d0(data, 'url'), title: d0(data, 'title'), h1: d0(data, 'h1'), text: String((data && (data.content || data.text)) || '').slice(0, 20000), links: Array.isArray(data && data.links) ? data.links.slice(0, 400) : [], labels: Array.isArray(data && data.labels) ? data.labels.slice(0, 400) : [] };
        return { do: 'read', ...(a.glance ? { glance: true } : {}), page, sample: String((data && (data.content || data.text)) || '').replace(/\s+/g, ' ').trim().slice(0, 1500) };
      }
      case 'browser_extract_product': return { do: 'product' };
      default: return null;
    }
  }

  /** One successful call. Never throws: a recording must not break browsing. */
  function record({ tool, args = {}, data = {}, ok = true, owner, sessionId, replay }) {
    try {
      if (ok === false) return;
      const d = data || {};
      if (tool === 'browser_open' || tool === 'app_start') {
        const sid = d.sessionId || d.id;
        if (!SID.test(String(sid || ''))) return;
        sweep();
        const r = { sessionId: sid, owner: owner || 'owner', at: new Date(now()).toISOString(), profile: args.profile || d.profile || '', device: args.device || '', steps: [], ...(tool === 'app_start' ? { app: true } : {}), ...(replay ? { replay } : {}) };
        open.set(sid, r); persist(r);
        return;
      }
      const r = load(sessionId);
      if (!r || r.owner !== (owner || 'owner')) return;
      if (replay) r.replay = replay;
      if (tool === 'browser_close') { r.closed = true; delete r.els; persist(r); return; }
      if (tool === 'browser_analyze') { r.els = Array.isArray(d.elements) ? d.elements : []; return; }
      const step = toStep(r, tool, args, d);
      if (!step || r.steps.length >= MAX_STEPS) return;
      step.n = r.steps.length + 1;
      if (d.url) step.after = String(d.url).slice(0, 2000);
      r.steps.push(step);
      persist(r);
    } catch { /* never in the way */ }
  }

  /** The newest recordings of this owner that could become a replay: not saved yet, not a replay's own run. */
  function recent(owner, max = 12) {
    let names = []; try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
    const at = (f) => { try { return fs.statSync(path.join(dir, f)).mtimeMs; } catch { return 0; } };
    const out = [];
    for (const f of names.map((x) => [at(x), x]).sort((x, y) => y[0] - x[0]).slice(0, 150)) {
      let r; try { r = open.get(f[1].slice(0, -5)) || JSON.parse(fs.readFileSync(path.join(dir, f[1]), 'utf8')); } catch { continue; }
      if (r.owner !== owner || r.saved || r.replay || now() - Date.parse(r.at) > KEEP_MS) continue;
      if (!r.steps.length || !['open', 'app'].includes(r.steps[0].do) || r.steps.filter((s) => s.do !== 'read' && s.do !== 'scroll').length < 1) continue;
      out.push(r); if (out.length >= max) break;
    }
    return out;
  }

  return { record, get: load, sweep, recent, persist };
}

module.exports = { createRecorder, SECRET };
