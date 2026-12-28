'use strict';
/*
 * CAPTURE MCP / TEACHER-DRIVEN BROWSER RUNS AS TRAINING DATA (owner 2026-12-28).
 *
 * When Claude (or the owner) drives the Ghost Browser over the MCP connector, every call forwards to a
 * session endpoint and NOTHING was recorded — so the (page → action) pairs, which are expert demonstrations
 * by a far stronger model than the local student, were thrown away. This records them as ordinary JOBS in
 * /profiles/jobs, in the exact schema the autonomous agent writes, so the corpus, verifiers and traceset
 * pick them up with no other change.
 *
 * TWO THINGS MAKE THE DATA WORTH KEEPING:
 *   1. The DECISIONS are written in the STUDENT's own tool vocabulary (open / click / type / …), never the
 *      browser_* names — a captured turn must be something the local model could itself emit, or training
 *      on it teaches a tool that does not exist.
 *   2. A decision is SIGHTED only when a read (content) or analyze (a numbered list) preceded it. MCP use
 *      naturally reads/looks before it acts, so these turns carry the page they decided on — which is the
 *      scarcest, most valuable kind (most of the old corpus was dropped as "a decision with no page").
 *
 * Only SUCCESSFUL calls are recorded (ok === true), so a refused navigation is never taught. The job is kept
 * in a finished state after every step, so a session the caller never closes is still usable, not a void
 * "still running" run. Capture never throws into a tool call — a bug here must not break browsing.
 */

const jobs = require('./jobs');

// MCP browser tool -> the STUDENT's own decision, in the student's vocabulary. Observations (read/analyze)
// are handled separately; anything not here (screenshot, images, files, console …) is not a trainable decision.
const DECISION = {
  browser_navigate:    (a) => ({ tool: 'open',       args: { url: String(a.url || '') },                       text: `open ${a.url}` }),
  browser_click:       (a) => (a.text != null
                               ? { tool: 'click_text', args: { text: String(a.text) },                          text: `click "${a.text}"` }
                               : { tool: 'click',      args: { index: Number(a.index) },                        text: `click [${a.index}]` }),
  browser_type:        (a) => ({ tool: 'type',       args: { index: Number(a.index), text: String(a.text || ''), submit: a.submit === true }, text: `type into [${a.index}]` }),
  browser_press_key:   (a) => (a.key != null
                               ? { tool: 'press_key', args: { key: String(a.key) },                             text: `press ${a.key}` }
                               : { tool: 'type',       args: { text: String(a.text || '') },                     text: 'type into the focused field' }),
  browser_scroll:      (a) => ({ tool: 'scroll',     args: { dy: Number(a.dy) },                                text: `scroll ${a.dy}` }),
  browser_wait_for:    (a) => ({ tool: 'wait_for',   args: { text: String(a.text || '') },                      text: `wait for "${a.text}"` }),
  browser_upload_file: (a) => ({ tool: 'upload_file', args: { index: Number(a.index) },                         text: 'upload a kept file' }),
};

const open = new Map();   // sessionId -> { job, host, decisions }

function hostOf(u) { try { return new URL(String(u)).host; } catch { return ''; } }

/* The task every captured turn is labelled with. A host-specific goal is real training signal; the
   generic one is only the fallback for a session that acts before it ever names a page. */
const goalFor = (host) => `Operate ${host || 'a website'} in a browser as the operator directs (teacher demonstration).`;

const trim = (s, max) => { const t = String(s || ''); if (t.length <= max) return t; const cut = t.slice(0, max); const nl = cut.lastIndexOf('\n'); return nl > 0 ? cut.slice(0, nl) : cut; };

/**
 * The numbered-element list exactly as the agent's `look` records it (perceive.js stores the analyze
 * endpoint's own `summary`), so a captured click-by-index turn is sighted AND in the same format the
 * model was trained on. Falls back to building the list from `elements` only when no summary is given.
 */
function marksText(data) {
  if (data && typeof data.summary === 'string' && data.summary.trim()) return trim(data.summary, 6000);
  const els = data && Array.isArray(data.elements) ? data.elements : null;
  if (!els) return '';
  return trim(els.slice(0, 120).map((e, i) => {
    const n = (e && (e.index != null ? e.index : e.n != null ? e.n : i + 1));
    const role = e && (e.role || e.tag || e.type || '');
    const label = e && (e.text || e.label || e.name || e.ariaLabel || '');
    return `[${n}] ${role ? role + ' ' : ''}— "${String(label).slice(0, 80)}"`.trim();
  }).join('\n'), 6000);
}

function keepFinished(job, host, decisions) {
  // Kept in a FINISHED state after each step, so a session the caller never closes is not a void "still running".
  // setReport persists, so the status/endedAt set here are written with it.
  job.status = 'done';
  job.endedAt = new Date().toISOString();
  job.error = null;
  jobs.setReport(job, `Operator-driven browser session (teacher demonstration)${host ? ` on ${host}` : ''}: ${decisions} action(s) recorded as training data.`);
}

function ensure(sessionId, { owner, profile, url } = {}) {
  let e = open.get(sessionId);
  if (e) return e;
  const host = hostOf(url);
  const job = jobs.create({
    owner: owner || 'owner',
    goal: goalFor(host),
    companyId: null, profile: profile || null, sessionId,
  });
  job.role = 'mcp';            // its own scope — teacher demonstrations, never mixed with the agent's own roles
  e = { job, host, decisions: 0 };
  open.set(sessionId, e);
  return e;
}

/**
 * Record one successful MCP browser call. Safe to call for every tool; it keeps only the browser ones that
 * are an observation or a decision. `sessionId` is the session the call acted on; for browser_open it is the
 * new session id in `data`.
 */
function record({ tool, args = {}, data = {}, ok, owner, sessionId }) {
  try {
    if (ok === false) return;                          // a refused action is never a demonstration
    if (tool === 'browser_open') { const sid = data && (data.sessionId || data.id); if (sid) ensure(sid, { owner, profile: data.profile }); return; }
    if (tool === 'browser_close') { open.delete(sessionId); return; }

    // OBSERVATIONS — only within a capture we already opened; they make the NEXT decision sighted.
    if (tool === 'browser_read') {
      const e = open.get(sessionId); if (!e) return;
      const content = String(data.content || data.text || '').slice(0, 20000);
      jobs.step(e.job, 'read', `read the page (${content.length} characters)`, { url: String(data.url || ''), content });
      keepFinished(e.job, e.host, e.decisions); return;
    }
    if (tool === 'browser_analyze') {
      const e = open.get(sessionId); if (!e) return;
      const count = data && (data.elementCount != null ? data.elementCount : (Array.isArray(data.elements) ? data.elements.length : 0));
      jobs.step(e.job, 'look', `${data.title || data.url || 'the page'} — ${count} things to click`, { url: String(data.url || ''), marks: marksText(data) });
      keepFinished(e.job, e.host, e.decisions); return;
    }

    // DECISIONS — in the student's own vocabulary.
    const map = DECISION[tool]; if (!map) return;
    const e = ensure(sessionId, { owner, url: tool === 'browser_navigate' ? args.url : undefined });
    if (tool === 'browser_navigate' && !e.host) {
      // A session opened blank (browser_open with no url): the host is known only now, so refine the
      // generic goal to name it. jobs.step below persists the change.
      e.host = hostOf(args.url);
      if (e.host) e.job.goal = goalFor(e.host);
    }
    const d = map(args);
    jobs.step(e.job, 'tool', d.text, { tool: d.tool, args: d.args });
    e.decisions += 1;
    keepFinished(e.job, e.host, e.decisions);
  } catch { /* capture must never break a browser call */ }
}

// A /v1/sessions/<id>/<action> endpoint -> the browser_* tool it is the REST form of. The session REST
// API and the MCP tools are the same surface (mcp.js forwards one to the other), so the same translation
// and the same student vocabulary apply.
const REST = {
  navigate:      (b) => ({ tool: 'browser_navigate', args: { url: b.url } }),
  content:       (_b, d) => ({ tool: 'browser_read', data: d }),
  analyze:       (_b, d) => ({ tool: 'browser_analyze', data: d }),
  click:         (b) => ({ tool: 'browser_click', args: b }),
  type:          (b) => ({ tool: 'browser_type', args: b }),
  keys:          (b) => ({ tool: 'browser_press_key', args: b }),
  scroll:        (b) => ({ tool: 'browser_scroll', args: b }),
  wait:          (b) => ({ tool: 'browser_wait_for', args: b }),
  'upload-file': (b) => ({ tool: 'browser_upload_file', args: b }),
};

/**
 * CAPTURE ONE SUCCESSFUL /v1/sessions REST CALL — the real entry point.
 *
 * The autonomous agent drives the browser IN-PROCESS (a Playwright page object), never over HTTP, and
 * records its own jobs. So every call to the HTTP session API is an EXTERNAL driver: the my-app
 * connector (how the owner and Claude drive it), or the GB's own /mcp (which forwards here over HTTP).
 * The owner's own manual console browsing is skipped — it is their private browsing, not a demonstration.
 *
 * `subpath` is req.path under the /v1/sessions mount: "/" (create), "/<id>" (close) or "/<id>/<action>".
 */
function recordRest({ method, subpath = '', reqBody = {}, resBody = {}, owner, isConsole } = {}) {
  try {
    if (isConsole) return;                                  // the owner's own browsing is not a teacher run
    const seg = String(subpath || '').split('/').filter(Boolean);
    if (method === 'POST' && seg.length === 0) {            // POST /v1/sessions -> open
      const sid = resBody && (resBody.sessionId || resBody.id);
      if (sid) record({ tool: 'browser_open', data: resBody, ok: true, owner, sessionId: sid });
      return;
    }
    const sid = seg[0];
    if (!sid) return;
    if (method === 'DELETE' && seg.length === 1) { record({ tool: 'browser_close', ok: true, owner, sessionId: sid }); return; }
    const make = REST[seg[1]];
    if (!make) return;
    const r = make(reqBody || {}, resBody || {});
    record({ tool: r.tool, args: r.args || {}, data: r.data || {}, ok: true, owner, sessionId: sid });
  } catch { /* capture must never break a browser call */ }
}

module.exports = { record, recordRest, marksText, DECISION, REST, _open: open };
