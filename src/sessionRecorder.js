'use strict';
/**
 * sessionRecorder.js — a browser session films ITS OWN WORK (owner 2026-12-10).
 *
 * The Recorder (src/recorder/) records a page nobody touches: its own browser, display and sound, for a
 * video that plays by itself. It cannot show an agent WORKING, and it must stay that way — a working
 * session on the recorder's display would break the rule that keeps recordings and work apart. So this is
 * the other half, and it touches neither the recorder nor the pool: the working page is asked for a
 * screencast (the JPEG stream Chrome already offers; the live view and the video kit use the same one),
 * the frames go to disk with the moment each one arrived, and stop() lays them out in real time as an mp4.
 *
 *   start(sessionId, { session, page, owner, cursor, maxMinutes })   → { id, state: 'recording' }
 *   mark(sessionId, name)                                             → { name, t } seconds into the film
 *   stop(sessionId)                                                   → the finished recording (view)
 *
 * WHY FRAMES ON DISK WITH THEIR TIMES. A page sends a frame only when it repaints: a ten-second wait is
 * ONE frame. Encoding "frames / seconds" as a frame rate (tools/record.js, for short clips) plays that
 * wait in a blink and the narration drifts. Here every frame keeps how long it stood, so the film runs
 * at the speed the work ran. Nothing is held in memory: an hour costs disk on the recordings volume
 * (never the profiles volume, which is small and nearly full).
 *
 * THE POINTER. A screencast shows no mouse. With cursor on, a small ring follows the pointer and pulses
 * at a click, drawn by a script this module adds over CDP and takes away at stop. It has no text and
 * takes no input, so reads, numbering and clicks see the page as it was.
 *
 * No sound: a session has none to give (the pool's browsers share one silent display). A page that must
 * be HEARD is the Recorder's job.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const MAX_MINUTES = 30;            // one take; a longer story is several takes
const MAX_FRAMES = 40000;
const MIN_GAP_MS = 66;             // at most ~15 frames a second on a busy page
const MAX_LIVE = 2;                // films running at once on this browser
const KEEP_DAYS = 14;
const FPS = 25;

/** The ring that stands in for the mouse. One function's source, run in the page on every document. */
const CURSOR_JS = `(() => {
  if (window.__gbPointer) return;
  const mk = () => {
    if (!document.documentElement || document.getElementById('__gb_pointer')) return;
    const d = document.createElement('div');
    d.id = '__gb_pointer'; d.setAttribute('aria-hidden', 'true');
    const s = d.style;
    s.position = 'fixed'; s.left = '0px'; s.top = '0px'; s.width = '22px'; s.height = '22px';
    s.marginLeft = '-11px'; s.marginTop = '-11px'; s.borderRadius = '50%';
    s.border = '2px solid rgba(255,255,255,.95)'; s.background = 'rgba(63,185,80,.55)';
    s.boxShadow = '0 0 0 1px rgba(0,0,0,.45), 0 2px 8px rgba(0,0,0,.35)';
    s.pointerEvents = 'none'; s.zIndex = '2147483647'; s.transform = 'translate(-100px,-100px)';
    s.transition = 'transform 90ms linear';
    document.documentElement.appendChild(d);
    window.__gbPointer = d;
  };
  const at = (e) => { if (!window.__gbPointer) mk(); const d = window.__gbPointer; if (d) d.style.transform = 'translate(' + e.clientX + 'px,' + e.clientY + 'px)'; };
  const down = (e) => { at(e); const d = window.__gbPointer; if (d && d.animate) d.animate([{ boxShadow: '0 0 0 0 rgba(63,185,80,.75)' }, { boxShadow: '0 0 0 18px rgba(63,185,80,0)' }], { duration: 420, easing: 'ease-out' }); };
  window.__gbPointerOff = () => { try { window.removeEventListener('mousemove', at, true); window.removeEventListener('mousedown', down, true); const d = document.getElementById('__gb_pointer'); if (d) d.remove(); } catch (e) {} window.__gbPointer = null; };
  window.addEventListener('mousemove', at, true); window.addEventListener('mousedown', down, true);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mk, { once: true }); else mk();
})()`;

const safeId = (id) => String(id || '').replace(/[^a-z0-9_-]/gi, '');
const even = (n) => Math.max(2, Math.floor(Number(n) / 2) * 2);

/**
 * The concat list ffmpeg reads: every frame with how long it stood. `frames` = [{ file, t }] with t in
 * seconds from the start; `end` = the film's length. The last frame is named twice: the concat reader
 * ignores the duration of its final entry.
 */
function concatList(frames, end) {
  const out = [];
  for (let i = 0; i < frames.length; i++) {
    const next = i + 1 < frames.length ? frames[i + 1].t : Math.max(end, frames[i].t + 0.04);
    out.push(`file '${frames[i].file}'`, `duration ${Math.max(0.04, next - frames[i].t).toFixed(3)}`);
  }
  if (frames.length) out.push(`file '${frames[frames.length - 1].file}'`);
  return out.join('\n') + '\n';
}

function ffmpegArgs(listFile, out, { width, height }) {
  const w = even(width); const h = even(height);
  return ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile,
    '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${FPS},format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-movflags', '+faststart', '-y', out];
}

function makeSessionRecorder({ root, log = console, clock = () => Date.now(), spawnImpl = spawn, maxLive = MAX_LIVE } = {}) {
  const base = path.join(root, 'work');
  const live = new Map();          // sessionId → the film being made
  const dirOf = (id) => path.join(base, safeId(id));
  const metaOf = (id) => { try { return JSON.parse(fs.readFileSync(path.join(dirOf(id), 'meta.json'), 'utf8')); } catch { return null; } };
  const saveMeta = (m) => { const f = path.join(dirOf(m.id), 'meta.json'); fs.writeFileSync(f + '.tmp', JSON.stringify(m)); fs.renameSync(f + '.tmp', f); };
  const view = (m) => m && ({ id: m.id, sessionId: m.sessionId, state: m.state, startedAt: m.startedAt, seconds: m.seconds || 0, frames: m.frames || 0,
    bytes: m.bytes || 0, width: m.width, height: m.height, marks: m.marks || [], url: m.url || '', ...(m.error ? { error: m.error } : {}) });

  /** Films older than KEEP_DAYS go; so does one a restart cut before it was laid out (its frames are no film). */
  function prune() {
    let n = 0;
    try {
      for (const d of fs.readdirSync(base)) {
        const m = metaOf(d); const dir = path.join(base, d);
        const old = m && clock() - (m.endedAt || m.startedAt || 0) > KEEP_DAYS * 86400000;
        const cut = m && m.state === 'recording' && ![...live.values()].some((r) => r.id === m.id);
        if (!m || old || cut) { fs.rmSync(dir, { recursive: true, force: true }); n++; }
      }
    } catch { /* nothing kept yet */ }
    return n;
  }

  async function start(sessionId, { session, page, owner = '', cursor = true, maxMinutes = MAX_MINUTES } = {}) {
    if (!session || !page) throw Object.assign(new Error('this session has no page on this browser to film'), { status: 409 });
    if (live.has(sessionId)) throw Object.assign(new Error('this session is already being filmed: stop it first (browser_record_stop)'), { status: 409 });
    if (live.size >= maxLive) throw Object.assign(new Error(`${live.size} sessions are being filmed already; stop one first`), { status: 409 });
    const id = 'wrk-' + clock().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const dir = dirOf(id); fs.mkdirSync(dir, { recursive: true });
    const vp = (page.viewportSize && page.viewportSize()) || null;
    const width = even((vp && vp.width) || 1280); const height = even((vp && vp.height) || 800);
    const cdp = await session.context.newCDPSession(page);
    await cdp.send('Page.enable');
    const rec = { id, sessionId, owner, dir, cdp, page, t0: clock(), frames: [], marks: [], lastAt: 0, pending: null, timer: null, script: null, over: false, limit: null };
    const write = (buf, at) => {
      if (rec.over || rec.frames.length >= MAX_FRAMES) return;
      const file = `f-${String(rec.frames.length + 1).padStart(6, '0')}.jpg`;
      try { fs.writeFileSync(path.join(dir, file), buf); } catch (e) { log.warn?.(`[film] ${id}: ${e.message}`); return; }
      rec.frames.push({ file, t: (at - rec.t0) / 1000 }); rec.lastAt = at;
    };
    cdp.on('Page.screencastFrame', async ({ data, sessionId: ack }) => {
      try { await cdp.send('Page.screencastFrameAck', { sessionId: ack }); } catch { /* stream ended */ }
      if (rec.over) return;
      const at = clock(); const buf = Buffer.from(data, 'base64');
      if (at - rec.lastAt >= MIN_GAP_MS) { if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; rec.pending = null; } return write(buf, at); }
      // too soon after the last one: keep it aside, and write it if nothing newer comes (the END of a
      // movement must be in the film, or the page would stand in its half-moved state until the next repaint)
      rec.pending = { buf, at };
      if (!rec.timer) rec.timer = setTimeout(() => { rec.timer = null; const p = rec.pending; rec.pending = null; if (p) write(p.buf, Math.max(p.at, rec.lastAt + 1)); }, MIN_GAP_MS + 20);
    });
    if (cursor) {
      try { const r = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: CURSOR_JS }); rec.script = r && r.identifier; await cdp.send('Runtime.evaluate', { expression: CURSOR_JS }); }
      catch (e) { log.warn?.(`[film] ${id}: no pointer (${e.message})`); }
    }
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: 1920, maxHeight: 1200, everyNthFrame: 1 });
    const mins = Math.min(MAX_MINUTES, Math.max(1, Number(maxMinutes) || MAX_MINUTES));
    rec.limit = setTimeout(() => { stop(sessionId, `the ${mins}-minute limit of one take`).catch(() => {}); }, mins * 60000);
    if (rec.limit.unref) rec.limit.unref();
    let url = ''; try { url = String(page.url()).slice(0, 300); } catch { url = ''; }
    rec.meta = { id, sessionId, owner, state: 'recording', startedAt: rec.t0, width, height, url, marks: [] };
    saveMeta(rec.meta);
    live.set(sessionId, rec);
    log.info?.(`[film] ${id}: filming session ${sessionId} (${width}x${height}, ≤${mins} min${cursor ? ', pointer shown' : ''})`);
    return view(rec.meta);
  }

  function mark(sessionId, name) {
    const rec = live.get(sessionId);
    if (!rec) throw Object.assign(new Error('this session is not being filmed'), { status: 409 });
    const m = { name: String(name || '').replace(/[^\w .-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || `mark-${rec.marks.length + 1}`, t: +((clock() - rec.t0) / 1000).toFixed(2) };
    if (rec.marks.length < 200) rec.marks.push(m);
    return m;
  }

  function encode(rec, seconds) {
    return new Promise((resolve) => {
      const list = path.join(rec.dir, 'list.txt'); const out = path.join(rec.dir, 'video.mp4');
      fs.writeFileSync(list, concatList(rec.frames, seconds));
      let ff; let err = '';
      try { ff = spawnImpl('ffmpeg', ffmpegArgs(list, out, rec.meta), { cwd: rec.dir, stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { return resolve({ error: e.message }); }
      if (ff.stderr) ff.stderr.on('data', (d) => { err = (err + d).slice(-600); });
      ff.on('error', (e) => resolve({ error: e.message }));
      ff.on('close', (code) => {
        let bytes = 0; try { bytes = fs.statSync(out).size; } catch { bytes = 0; }
        resolve(code === 0 && bytes > 0 ? { bytes } : { error: (err.trim().split('\n').pop() || `ffmpeg exit ${code}`).slice(0, 300) });
      });
    });
  }

  async function stop(sessionId, why = '') {
    const rec = live.get(sessionId);
    if (!rec) throw Object.assign(new Error('this session is not being filmed'), { status: 409 });
    if (rec.stopping) return rec.stopping;
    rec.stopping = (async () => {
      clearTimeout(rec.limit);
      const end = clock();
      if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
      if (rec.pending) { const p = rec.pending; rec.pending = null; const file = `f-${String(rec.frames.length + 1).padStart(6, '0')}.jpg`; try { fs.writeFileSync(path.join(rec.dir, file), p.buf); rec.frames.push({ file, t: (Math.max(p.at, rec.lastAt + 1) - rec.t0) / 1000 }); } catch { /* the film ends a frame earlier */ } }
      rec.over = true;
      try { await rec.cdp.send('Page.stopScreencast'); } catch { /* the page is gone */ }
      if (rec.script) { try { await rec.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: rec.script }); } catch { /* gone */ } }
      try { await rec.cdp.send('Runtime.evaluate', { expression: 'window.__gbPointerOff && window.__gbPointerOff()' }); } catch { /* gone */ }
      try { await rec.cdp.detach(); } catch { /* fine */ }
      const seconds = +((end - rec.t0) / 1000).toFixed(2);
      // where the work ENDED: a take usually starts on an empty page (first live take, 2026-12-10: it said about:blank)
      let url = rec.meta.url; try { const now = String(rec.page.url()).slice(0, 300); if (now && now !== 'about:blank') url = now; } catch { /* the page is gone */ }
      const m = { ...rec.meta, url, startUrl: rec.meta.url, endedAt: end, seconds, frames: rec.frames.length, marks: rec.marks, ...(why ? { reason: why } : {}) };
      if (!rec.frames.length) { Object.assign(m, { state: 'failed', error: 'the page sent no picture (it never showed anything while filming)' }); }
      else {
        const r = await encode(rec, seconds);
        if (r.error) Object.assign(m, { state: 'failed', error: `could not lay out the film: ${r.error}` });
        else Object.assign(m, { state: 'done', bytes: r.bytes });
      }
      // the frames were only the way to the film
      try { for (const f of fs.readdirSync(rec.dir)) if (/^f-\d+\.jpg$|^list\.txt$/.test(f)) fs.rmSync(path.join(rec.dir, f), { force: true }); } catch { /* left for prune */ }
      saveMeta(m); live.delete(sessionId);
      log.info?.(`[film] ${rec.id}: ${m.state}, ${seconds} s, ${m.frames} frames${m.bytes ? `, ${Math.round(m.bytes / 1024)} KB` : ''}${why ? ` (${why})` : ''}`);
      return view(m);
    })();
    return rec.stopping;
  }

  const filming = (sessionId) => { const r = live.get(sessionId); return r ? view({ ...r.meta, seconds: +((clock() - r.t0) / 1000).toFixed(1), frames: r.frames.length, marks: r.marks }) : null; };
  const get = (id) => { const sid = [...live.values()].find((r) => r.id === id); return sid ? filming(sid.sessionId) : view(metaOf(id)); };
  const ownerOf = (id) => { const m = metaOf(id); return m ? m.owner : null; };
  const fileOf = (id) => { const m = metaOf(id); const f = path.join(dirOf(id), 'video.mp4'); return m && m.state === 'done' && fs.existsSync(f) ? f : null; };
  function list(owner) {
    let ids = []; try { ids = fs.readdirSync(base); } catch { ids = []; }
    return ids.map((d) => metaOf(d)).filter((m) => m && (!owner || m.owner === owner)).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).map((m) => get(m.id) || view(m));
  }
  function remove(id) {
    if ([...live.values()].some((r) => r.id === id)) return { error: 'still filming: stop it first' };
    if (!metaOf(id)) return { error: 'no such film' };
    fs.rmSync(dirOf(id), { recursive: true, force: true });
    return { ok: true };
  }
  /** A session that closes takes its film with it, finished as far as it got. */
  const sessionClosed = (sessionId) => (live.has(sessionId) ? stop(sessionId, 'the session closed').catch(() => null) : Promise.resolve(null));

  return { start, mark, stop, filming, get, list, remove, fileOf, ownerOf, prune, sessionClosed, running: () => [...live.keys()] };
}

module.exports = { makeSessionRecorder, concatList, ffmpegArgs, CURSOR_JS, MAX_MINUTES, MIN_GAP_MS, KEEP_DAYS };
