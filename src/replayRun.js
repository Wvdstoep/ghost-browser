'use strict';
/*
 * DOING A SAVED JOB AGAIN, WITHOUT A MODEL (replays, owner 2026-12-30).
 *
 * Every step goes through the same session endpoints the browser_* tools use, so a replay runs wherever those
 * run: the server, the owner's phone, the desktop. Three rules:
 *   1. A step that sends (post, comment, join, buy) is clicked at most once, only with send: true, and never
 *      again for the same inputs unless asked.
 *   2. It stops where it is and keeps the session open rather than guess. The answer says which step, why, and
 *      what is on the page, so Claude can go on by hand and save the repaired job.
 *   3. "It ran" is not "it worked": the pages are compared with the recorded ones, and doubts are reported.
 */
const crypto = require('crypto');
const { findTarget, rowsLike, nameOf, norm, bare, isField } = require('./replayMatch');
const { fill, blanksIn, say, inputKey, siteOf, sendingName, bad } = require('./replays');
const { readRow, readList, rowKey } = require('./replayRows');
const { signInPage } = require('./sessionRing');
const apps = require('./replayApps');

const READ_MAX = 15000;
const RESULT_MAX = 45000;
const ROWS_MAX = 500;
/* The small boxes sites put in the way. Only ever closed, by these exact names; never "Accept" or "Allow". */
const IN_THE_WAY = new Set(['not now', 'maybe later', 'no thanks', 'dismiss', 'close', 'skip', 'niet nu', 'misschien later', 'nee, bedankt', 'nee bedankt', 'sluiten', 'overslaan', 'nie teraz', 'zamknij', 'pomiń', 'może później', 'nicht jetzt', 'schließen', 'plus tard', 'fermer', 'ahora no', 'cerrar']);

const MOVING = /execution context was destroyed|because of a navigation|cannot find context|frame (was|got) detached/i;

class Stop extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

function createRunner({ store, recorder, requestApi, now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms)), findMs = 15000, settleMs = 1200, onAppRun = () => {} }) {
  const runs = new Map();

  /* The tool names double as the recorder's vocabulary: a run that Claude finishes by hand is one whole recording. */
  const ROUTE = {
    browser_open: (a) => ['POST', '/v1/sessions', { ...(a.profile ? { profile: a.profile } : {}), ...(a.device ? { device: a.device } : {}) }],
    browser_navigate: (a, b) => ['POST', `${b}/navigate`, { url: a.url }],
    browser_analyze: (a, b) => ['GET', `${b}/analyze?screenshot=false`],
    browser_click: (a, b) => ['POST', `${b}/click`, a.text != null ? { text: a.text } : { index: a.index }],
    browser_type: (a, b) => ['POST', `${b}/type`, { index: a.index, text: a.text, submit: !!a.submit, commit: a.commit !== false }],
    browser_press_key: (a, b) => ['POST', `${b}/keys`, a.key != null ? { key: a.key.replace(/(^|\+)Space$/, '$1 ') } : { text: a.text }],
    browser_click_at: (a, b) => ['POST', `${b}/mouse`, { x: a.x, y: a.y }],
    browser_scroll: (a, b) => ['POST', `${b}/scroll`, { dy: a.dy }],
    browser_wait_for: (a, b) => ['POST', `${b}/wait`, { text: a.text, timeoutMs: 30000 }],
    browser_upload_file: (a, b) => ['POST', `${b}/upload-file`, { index: a.index, fileId: a.fileId }],
    browser_read: (a, b) => ['GET', `${b}/content?links=1&maxChars=${READ_MAX}`],
    browser_extract_product: (a, b) => ['GET', `${b}/product`],
    browser_status: (a, b) => ['GET', `${b}/status`],
    browser_close: (a, b) => ['DELETE', b],
  };

  async function call(run, tool, args = {}) {
    const [method, path, body] = (run.app ? apps.ROUTE : ROUTE)[tool](args, `/v1/sessions/${encodeURIComponent(run.sessionId || '')}`, run);
    let r = await requestApi({ method, path, body, authorization: run.auth });
    /* Caught in the middle of a page change: looking again is harmless, clicking again is not. */
    for (let i = 0; !r.ok && method === 'GET' && i < 5 && MOVING.test(String((r.data || {}).error)); i += 1) { await wait(800); r = await requestApi({ method, path, body, authorization: run.auth }); }
    /* Refused before anything was done: the same step is sent again a moment later. */
    for (let i = 0; run.app && !r.ok && i < 5 && /^Too fast/.test(String((r.data || {}).error)); i += 1) { await wait(1500); r = await requestApi({ method, path, body, authorization: run.auth }); }
    if (!r.ok) {
      const d = r.data || {};
      throw Object.assign(new Error([d.error || 'the browser refused the step', d.hint].filter(Boolean).join(' ')), { refused: true });
    }
    if (run.app && (tool === 'browser_analyze' || tool === 'browser_read')) {
      if (run.pkg && r.data && r.data.pkg && r.data.pkg !== run.pkg) throw new Stop('other_app', `Another app is in front on the phone now (${r.data.label || r.data.pkg}). Nothing was touched there.`);
      r = { ...r, data: apps.page(r.data) };
    }
    recorder.record({ tool, args, data: r.data, owner: run.owner, sessionId: run.sessionId, replay: { id: run.replayId, values: run.values } });
    return r.data || {};
  }

  const look = async (run) => { const d = await call(run, 'browser_analyze'); run.page = { url: d.url, title: d.title }; run.els = Array.isArray(d.elements) ? d.elements : []; return run.els; };

  /** Why the page is not the one the replay knows: signed out, or a human check. Throws when it is one of those. */
  async function explain(run) {
    if (run.app) {
      const r = await requestApi({ method: 'POST', path: '/v1/apps/status', body: run.device || run.replay.device ? { device: run.device || run.replay.device } : {}, authorization: run.auth });
      const d = (r && r.data) || {};
      if (!r.ok) throw new Stop('phone_unreachable', d.error || 'The phone does not answer.');
      if (d.locked) throw new Stop('phone_locked', 'The phone is locked. The owner unlocks it; then call replay_run with this runId to go on.');
      return;
    }
    let st = null; try { st = await call(run, 'browser_status'); } catch { /* the page may be loading */ }
    if (st && st.humanCheck) throw new Stop('human_check', 'The site asks to prove a person is there. The owner solves it (they get a notification); then call replay_run with this runId to go on.');
    const login = signInPage((st && st.url) ? st : run.page || {});
    const password = (run.els || []).some((e) => e.type === 'password');
    if (login || password) throw new Stop('signed_out', `The site shows its sign-in page${run.replay.profile ? ` in the "${run.replay.profile}" profile` : ''}. The owner signs in there once; then call replay_run with this runId to go on.`);
  }

  async function locate(run, step, target) {
    const values = blanksIn(step.target.name).map((n) => run.values[n]).filter(Boolean);
    const strict = !!step.sends;
    /* A name with an input in it says which one is meant; the one that happens to stand there is not it. */
    const picks = /^\{\{[a-z][a-z0-9_]*\}\}$/.test(step.target.name) && !step.target.field && !step.byPosition;
    const until = now() + findMs; const half = now() + findMs / 2;
    /* A click that was marked as sending nothing (notSends) may have a sending name of its own. */
    const avoid = (n) => sendingName(n) && norm(n) !== norm(target.name);
    let closed = false; let looks = 0; let last = '';
    for (;;) {
      const els = await look(run);
      looks += 1;
      /* Only a plain click by name may act on a page that still moves. A sending click and every looser match
         wait until two looks agree: right after a tab is opened, the list of the previous one is still there. */
      const here = `${run.page.url}|${els.map((e) => bare(nameOf(e))).join('|')}`;
      const still = here === last; last = here;
      const hit = findTarget(target, els, { values, strict, byPosition: !!step.byPosition, allowPosition: still && now() >= half && !values.length, avoid, picks });
      const sure = hit && (hit.how === 'name' || hit.how === 'id');
      if (hit && (still || (sure && (!strict || now() >= until)))) return hit;
      if (!closed && looks >= 2) {
        const x = els.find((e) => IN_THE_WAY.has(norm(nameOf(e))) && !isField(e));
        if (x) { closed = true; await call(run, 'browser_click', { index: x.index }); run.notes.push(`Closed a box that was in the way ("${nameOf(x)}").`); await wait(settleMs); continue; }
      }
      if (now() >= until) break;
      await wait(1000);
    }
    await explain(run);
    /* Further down the page: the reader lists what is on the screen, and a longer feed pushes things out of it. */
    for (let i = 0; i < 5 && !step.byPosition; i += 1) {
      await call(run, 'browser_scroll', { dy: 700 });
      await wait(settleMs);
      const hit = findTarget(target, await look(run), { values, strict, allowPosition: false, avoid, picks });
      if (hit) return hit;
    }
    return null;
  }

  function checkLanding(run, step, d) {
    const url = d.url || '';
    if (url) run.page = { url, title: d.title || '' };
    if (step.site && url && siteOf(url) && siteOf(url) !== step.site && !blanksIn(step.url).length) run.notes.push(`Step ${step.n} ended on ${siteOf(url)}; in the recording it was ${step.site}.`);
  }

  async function doStep(run, step) {
    const v = run.values;
    switch (step.do) {
      case 'open': {
        const d = await call(run, 'browser_navigate', { url: fill(step.url, v) });
        checkLanding(run, step, d);
        if (signInPage({ url: d.url, title: d.title })) await explain(run);
        break;
      }
      case 'app': {
        const d = await call(run, 'app_open', { pkg: step.pkg, label: step.label, mode: step.mode });
        run.pkg = d.pkg || step.pkg; run.page = { url: `app:${run.pkg}`, title: d.label || step.label };
        break;
      }
      case 'swipe': await call(run, 'app_swipe', { x1: step.x1, y1: step.y1, x2: step.x2, y2: step.y2, ms: step.ms }); break;
      case 'click': case 'type': case 'upload': {
        const target = { ...step.target, name: fill(step.target.name, v) };
        const hit = await locate(run, step, target);
        if (!hit) {
          if (step.do === 'click' && target.kind === 'text') {   // text the reader does not number is still text a person sees
            if (step.sends) await commit(run, step);
            checkLanding(run, step, await call(run, 'browser_click', { text: target.name, long: step.long }));
            break;
          }
          throw new Stop('not_found', `${say({ ...step, target })}: that is not on the page${step.sends ? ' by its own name (a step that sends is never guessed)' : ''}.`);
        }
        const el = hit.element;
        if (hit.how === 'position') run.notes.push(`Step ${step.n} took item ${(target.rowNth || 0) + 1} of the list: "${nameOf(el).slice(0, 80)}".`);
        else if (hit.how !== 'name') run.notes.push(`Step ${step.n} found "${nameOf(el).slice(0, 80)}" by ${hit.how}.`);
        if (step.sends) await commit(run, step);
        if (step.do === 'click') checkLanding(run, step, await call(run, 'browser_click', { index: el.index, long: step.long }));
        else if (step.do === 'type') checkLanding(run, step, await call(run, 'browser_type', { index: el.index, text: fill(step.text, v), submit: step.submit, commit: step.commit, clear: step.clear }));
        else await call(run, 'browser_upload_file', { index: el.index, fileId: fill(step.fileId, v) });
        break;
      }
      case 'key': if (step.sends) await commit(run, step); checkLanding(run, step, await call(run, 'browser_press_key', { key: step.key })); break;
      case 'keys': await call(run, 'browser_press_key', { text: fill(step.text, v) }); break;
      case 'spot': if (step.sends) await commit(run, step); await call(run, 'browser_click_at', { x: step.x, y: step.y }); break;
      case 'scroll': await (step.direction ? call(run, 'app_scroll', { direction: step.direction }) : call(run, 'browser_scroll', { dy: step.dy })); break;
      case 'wait': {
        try { await call(run, 'browser_wait_for', { text: fill(step.text, v) }); }
        catch (e) { await explain(run); throw new Stop('not_found', `The text "${fill(step.text, v).slice(0, 80)}" did not appear.`); }
        break;
      }
      case 'read': await readPage(run, step); break;
      case 'product': run.result.push({ step: step.n, product: await call(run, 'browser_extract_product') }); break;
      default: throw new Stop('unknown_step', `This version does not know the step "${step.do}".`);
    }
    await wait(['open', 'app', 'click', 'key', 'spot'].includes(step.do) || step.submit ? settleMs : 250);
  }

  /** Written down BEFORE the click: after a crash "maybe sent" must read as sent. */
  async function commit(run, step) {
    store.update(run.owner, run.replayId, (r) => {
      r.sent = [...(r.sent || []).filter((x) => x.run !== run.runId), { key: run.key, at: new Date(now()).toISOString(), run: run.runId, step: step.n }].slice(-300);
    });
    run.sent.push({ step: step.n, what: say({ ...step, target: { ...step.target, name: fill(step.target && step.target.name, run.values) } }) });
  }

  async function readPage(run, step) {
    let d = await call(run, 'browser_read');
    let text = String(d.content || '');
    const wasEmpty = step.sample != null && step.sample.length < 40;   // a search page before the search: empty then, empty now
    for (let i = 0; i < 4 && !wasEmpty && text.trim().length < 40; i += 1) { await wait(1500); d = await call(run, 'browser_read'); text = String(d.content || ''); }
    if (d.url) run.page = { url: d.url, title: d.title || '' };
    if (!wasEmpty && text.trim().length < 40) { await explain(run); run.doubts.push(`Step ${step.n}: the page was (almost) empty.`); }
    const flat = text.replace(/\s+/g, ' ').trim();
    if (run.changed && step.sample && step.sample.length > 200 && flat.slice(0, 1500) === step.sample) run.doubts.push(`Step ${step.n}: the page is word for word the one from the recording, although the inputs are different. The new input may not have been used.`);
    run.seenText += ` ${norm(d.url)} ${norm(flat)}`;
    const page = { url: d.url, title: d.title, h1: d.h1, links: d.links, labels: d.labels, text };
    if (step.fields) { const row = readRow(step.fields, page); for (const [k, x] of Object.entries(row)) if (x || !run.row[k]) run.row[k] = x; run.row.link = run.row.link || d.url || ''; run.rowRead = true; }
    if (step.list) addRows(run, readList(step.list, page));
    run.lastFlat = flat.slice(0, 3000);
    const used = run.result.reduce((n, r) => n + (r.text ? r.text.length : 0), 0);
    const room = Math.max(0, RESULT_MAX - used);
    run.result.push({ step: step.n, url: d.url, title: d.title, text: text.slice(0, room), ...(d.truncated || text.length > room ? { truncated: true } : {}) });
  }

  function addRows(run, rows) {
    for (const row of rows) {
      const key = rowKey(row, run.columns[0], run.columns);
      if (run.rows.length >= ROWS_MAX || run.rowKeys.has(key)) continue;
      run.rowKeys.add(key); run.rows.push(row);
    }
  }
  /** The page's own row is complete: once per item of a list, else once per run. */
  function closeRow(run) {
    if (run.rowRead && run.columns.some((c) => run.row[c])) addRows(run, [run.row]);
    run.row = {}; run.rowRead = false;
  }

  /*
   * EVERY ITEM OF THE LIST (owner 2026-12-30). The recorded click opened one item; the items below it in the same
   * column are opened too, one after the other, with the steps that followed. An item that will not open is
   * named and skipped; three in a row means the page changed, and the run stops there.
   */
  const face = (run) => `${run.page.url}|${(run.els || []).map((e) => bare(nameOf(e))).join('|')}`;
  async function doRepeat(run, rep) {
    const steps = run.replay.steps; const open = steps[rep.from - 1];
    const L = run.loop || (run.loop = { seen: [], done: 0, url: '', bad: 0 });
    const target = { ...open.target, name: fill(open.target.name, run.values) };
    const max = Math.min(50, run.max || rep.max);
    const keyed = (els) => {
      const row = rowsLike(target, els).filter((e) => nameOf(e) && !sendingName(nameOf(e)) && !IN_THE_WAY.has(norm(nameOf(e))));
      const count = {}; for (const e of row) count[norm(nameOf(e))] = (count[norm(nameOf(e))] || 0) + 1;
      return row.map((e, i) => {
        const own = norm(nameOf(e));
        if (count[own] === 1) return { e, key: own, name: nameOf(e) };
        /* "Visit" twenty times over: the item is what stands above the button. */
        const above = els.filter((x) => x !== e && nameOf(x) && (x.top || 0) <= (e.top || 0) && norm(nameOf(x)) !== own && els.filter((y) => norm(nameOf(y)) === norm(nameOf(x))).length === 1).pop();
        return { e, key: `${above ? norm(nameOf(above)) : `#${i}`}>${own}`, name: above ? nameOf(above) : `${nameOf(e)} ${i + 1}` };
      });
    };
    const steady = async (ms) => {
      const until = now() + ms; let last = '';
      for (;;) {
        const els = await look(run); const here = `${run.page.url}|${els.map((e) => bare(nameOf(e))).join('|')}`;
        const list = keyed(els);
        if ((list.length && here === last) || now() >= until) return list;
        last = here; await wait(800);
      }
    };
    let first = !L.seen.length; let scrolls = 0;
    while (L.done < max) {
      let items = await steady(findMs);
      if (!items.length && L.url && !first && !run.app) { await call(run, 'browser_navigate', { url: L.url }); await wait(settleMs); items = await steady(findMs); }
      if (first) {
        if (!items.length) { await explain(run); throw new Stop('not_found', `The list of step ${open.n} is not on the page.`); }
        /* What stands above the item that was clicked in the recording is menu or advertisement. */
        const was = rowsLike(target, run.els)[target.rowNth || 0]; const start = Math.max(0, items.findIndex((i) => i.e === was)); L.seen.push(...items.slice(0, start).map((i) => i.key)); L.url = run.page.url; first = false;
      }
      const next = items.find((i) => !L.seen.includes(i.key));
      if (!next) {
        if (scrolls >= 3) break;
        scrolls += 1; await call(run, 'browser_scroll', { dy: 700 }); await wait(settleMs); continue;
      }
      scrolls = 0; L.seen.push(next.key);
      run.row = {}; run.rowRead = false; const before = run.lastFlat; const kept = run.result.length; let opened = true;
      try {
        const was = face(run); opened = false;
        await call(run, 'browser_click', { index: next.e.index });
        for (let i = 0; i < 4 && !opened; i += 1) { await wait(settleMs); await look(run); opened = face(run) !== was; }
        if (!opened) throw new Stop('not_found', 'clicking it opened nothing');
        for (let k = rep.from; k < rep.to; k += 1) { run.now = steps[k].n; await doStep(run, steps[k]); }
        if (run.lastFlat && run.lastFlat === before) { run.result.length = kept; throw new Stop('not_found', 'it showed the same page as the item before'); }
        for (const r of run.result.slice(kept)) r.item = next.name.slice(0, 120);
        closeRow(run); L.bad = 0; L.done += 1;
      } catch (e) {
        if (!(e instanceof Stop) && !e.refused) throw e;
        if (e.kind === 'signed_out' || e.kind === 'human_check') throw e;
        L.bad += 1; run.skipped.push(`${next.name.slice(0, 80)}: ${String(e.message).slice(0, 160)}`);
        if (L.bad >= 3) throw new Stop('not_found', `Three items in a row did not work; the last: ${e.message}`);
      }
      if (L.done >= max) break;
      /* Back from a page that never opened would leave the list itself. */
      if (opened) { await call(run, 'browser_press_key', { key: 'Back' }).catch(() => {}); await wait(settleMs); }
    }
    if (!L.done) throw new Stop('not_found', 'Not one item of the list could be opened.');
  }

  function finish(run, state, extra = {}) {
    run.state = state; run.endedAt = now();
    Object.assign(run, extra);
    if (state === 'done' || state === 'failed') {
      store.update(run.owner, run.replayId, (r) => {
        const at = new Date(now()).toISOString();
        const good = state === 'done' && !run.doubts.length;
        if (!run.counted) r.stats.runs += 1; else if (run.counted === 'failed') r.stats.failed -= 1;
        run.counted = good ? 'ok' : 'failed';
        if (good) { r.stats.ok += 1; r.stats.lastOk = at; if (!r.stats.tested.includes(run.key)) r.stats.tested = [...r.stats.tested, run.key].slice(-50); }
        else { r.stats.failed += 1; r.stats.lastFailed = { at, step: extra.failedStep ? extra.failedStep.n : run.at, ...(state === 'done' ? { doubt: true } : {}), why: String((run.error || run.doubts[0]) || '').slice(0, 200) }; }
      });
    }
  }

  async function go(run) {
    run.state = 'running';
    try {
      if (!run.sessionId && run.app) {
        run.sessionId = `s-app-${crypto.randomBytes(6).toString('hex')}`;
        recorder.record({ tool: 'app_start', args: { device: run.device || run.replay.device }, data: { sessionId: run.sessionId }, owner: run.owner, replay: { id: run.replayId, values: run.values } });
        onAppRun(run);
      }
      if (!run.sessionId) {
        const d = await call(run, 'browser_open', { profile: run.replay.profile, device: run.device || run.replay.device });
        run.sessionId = d.sessionId || d.id; run.opened = true;
      }
      for (; run.at < run.replay.steps.length; run.at += 1) {
        const step = run.replay.steps[run.at];
        run.now = step.n;
        const rep = run.replay.repeat;
        if (rep && rep.from === step.n) { await doRepeat(run, rep); run.at = rep.to - 1; continue; }
        if (step.sends && !run.send) return finish(run, 'waiting_to_send', { failedStep: null, waitingFor: { n: step.n, step: say(filled(step, run)) } });
        await doStep(run, step);
      }
      if (!run.result.length) await readPage(run, { n: run.replay.steps.length });
      if (run.columns.length) {
        closeRow(run);
        if (!run.rows.length) run.doubts.push('No rows were found on the pages that were read.');
        for (const c of run.columns) {
          const none = run.rows.filter((r) => !r[c]).length;
          if (run.rows.length && none === run.rows.length) run.doubts.push(`"${c}" is empty in every row; the site may show it in another place now.`);
          else if (none) run.notes.push(`"${c}" is empty in ${none} of ${run.rows.length} rows.`);
        }
      }
      /* The new input should show up somewhere: in an address or in what was read. */
      if (run.changed) {
        for (const i of run.replay.inputs) {
          const val = norm(run.values[i.name]);
          if (val && val !== norm(i.example) && val.length > 2 && val.length < 60 && !run.seenText.includes(val) && !run.seenText.includes(encodeURIComponent(val).toLowerCase())) run.notes.push(`"${run.values[i.name]}" (${i.name}) is not in the pages that were read. Check the result fits.`);
        }
      }
      finish(run, 'done', { failedStep: null, error: '' });
      if (run.app) run.closed = true;
      else if (run.opened && !run.keepOpen) { await call(run, 'browser_close').catch(() => {}); run.closed = true; }
    } catch (e) {
      const step = run.replay.steps[run.at];
      const sentNow = run.sent.some((s) => step && s.step === step.n);
      if (run.sessionId) { try { await look(run); } catch { /* the session may be gone */ } }
      finish(run, 'failed', {
        failedStep: step ? { n: step.n, step: say(filled(step, run)) } : null, kind: e.kind || (e.refused ? 'refused' : 'error'),
        error: String(e.message || e).slice(0, 600), maybeSent: sentNow,
      });
    } finally { run.auth = null; }
    return undefined;
  }
  const filled = (s, run) => ({ ...s, url: fill(s.url, run.values), text: fill(s.text, run.values), fileId: fill(s.fileId, run.values), ...(s.target ? { target: { ...s.target, name: fill(s.target.name, run.values) } } : {}) });

  /** What Claude is told. */
  function report(run) {
    const out = {
      runId: run.runId, replayId: run.replayId, name: run.replay.name, state: run.state, inputs: run.values,
      steps: `${Math.min(run.at, run.replay.steps.length)} of ${run.replay.steps.length} done`, seconds: Math.round(((run.endedAt || now()) - run.startedAt) / 1000),
    };
    if (run.sent.length) out.sent = run.sent;
    if (run.notes.length) out.notes = run.notes;
    if (run.skipped.length) out.skipped = run.skipped;
    if (run.columns.length) out.rows = run.rows;
    if (run.state === 'running') { out.step = run.now; out.next = 'Still working. Call replay_status with this runId.'; return out; }
    if (!run.closed) out.sessionId = run.sessionId;
    if (run.state === 'done') {
      if (!run.columns.length || run.withText) out.result = run.result;   // the rows are the answer; the text of thirty pages is not
      if (run.doubts.length) { out.state = 'done_with_doubts'; out.doubts = run.doubts; }
      return out;
    }
    if (run.result.length && !run.columns.length) out.result = run.result;
    out.page = { ...run.page, sees: (run.els || []).slice(0, 40).map((e) => `[${e.index}] ${isField(e) ? 'field ' : ''}"${nameOf(e).slice(0, 60)}"`) };
    if (run.state === 'waiting_to_send') {
      out.waitingFor = run.waitingFor;
      out.next = `Everything before step ${run.waitingFor.n} is done and nothing was sent. Look at the page in this session if needed; to send it, call replay_run with this runId and send: true.`;
      return out;
    }
    out.failedStep = run.failedStep; out.reason = run.kind; out.error = run.error;
    if (run.maybeSent) out.next = `Step ${run.failedStep.n} may have been sent. Look at the page before doing anything again; do not send it a second time.`;
    else if (!run.sessionId) out.next = 'No browser session could be opened. Solve that, then run it again.';
    else if (run.app) out.next = 'The phone is left at this step. Either put it right and call replay_run with this runId to go on, or finish by hand with the app_ tools and then call replay_save with this sessionId and replayId, so the replay is repaired.';
    else out.next = 'The session is still open at this step. Either put the page right and call replay_run with this runId to go on from here, or finish the job by hand with the browser_ tools and then call replay_save with this sessionId and replayId, so the replay is repaired for next time.';
    return out;
  }

  /** This run's value for every input, or a plain sentence about what is missing. */
  function prepare(replay, inputs) {
    const given = inputs || {};
    const unknown = Object.keys(given).filter((k) => !replay.inputs.some((i) => i.name === k));
    if (unknown.length) throw bad(`This replay has no input called ${unknown.join(', ')}. Its inputs: ${replay.inputs.map((i) => i.name).join(', ') || 'none'}.`);
    const values = {};
    for (const i of replay.inputs) {
      const x = given[i.name];
      if (x == null || String(x).trim() === '') { if (i.optional) { values[i.name] = i.example; continue; } throw bad(`Give ${i.name}${i.description ? ` (${i.description})` : ''}, e.g. "${i.example}".`); }
      if (typeof x === 'object' || String(x).length > 5000) throw bad(`${i.name} must be one text of at most 5000 characters.`);
      values[i.name] = String(x).trim();
    }
    return values;
  }

  /*
   * MANY INPUTS IN ONE CALL ("these ten cities"). One after the other in one browser session, as one person would.
   * A sign-in page or a human check stops the whole row: ten more tries would only make that worse.
   */
  function startBatch(owner, b, auth) {
    const replay = store.get(owner, String(b.replayId || ''));
    if (!replay) throw bad('There is no replay with that id. replay_list shows them.', {}, 404);
    if (replay.steps.some((s) => s.sends)) throw bad('This replay sends something, so it runs for one set of inputs at a time.');
    if (!b.runs.length || b.runs.length > 25) throw bad('runs takes 1 to 25 sets of inputs.');
    b.runs.forEach((inputs) => prepare(replay, inputs));   // all of them are right before the first one starts
    const batch = { runId: `rb-${crypto.randomBytes(6).toString('hex')}`, batch: true, owner, replayId: replay.id, replay, total: b.runs.length, parts: [], state: 'running', startedAt: now(), stopped: '' };
    runs.set(batch.runId, batch);
    batch.task = (async () => {
      let sessionId = b.sessionId || null; const mine = !sessionId;
      for (const inputs of b.runs) {
        const run = start(owner, { replayId: replay.id, inputs, sessionId, device: b.device, max: b.max, keepOpen: true, withText: b.withText }, auth);
        batch.parts.push(run); await run.task;
        sessionId = run.sessionId || sessionId;
        if (run.state === 'failed' && (['signed_out', 'human_check'].includes(run.kind) || !run.sessionId)) { batch.stopped = run.error; break; }
        if (run.state === 'failed' && batch.parts.slice(-3).filter((r) => r.state === 'failed').length === 3) { batch.stopped = 'Three in a row did not work.'; break; }
      }
      if (sessionId && mine && replay.kind !== 'app' && !batch.stopped && !b.keepOpen) await requestApi({ method: 'DELETE', path: `/v1/sessions/${encodeURIComponent(sessionId)}`, authorization: auth }).catch(() => {});
      batch.endedAt = now(); batch.state = batch.stopped ? 'stopped' : 'done';
    })();
    return batch;
  }
  function reportBatch(batch) {
    const names = batch.replay.inputs.map((i) => i.name); const seen = new Set(); const rows = [];
    const cols = batch.replay.columns || [];
    for (const r of batch.parts) for (const row of r.rows) {
      const key = rowKey(row, cols[0], cols); if (seen.has(key)) continue; seen.add(key);   // a shop between two towns is one lead
      rows.push({ ...row, ...Object.fromEntries(names.filter((n) => !(n in row)).map((n) => [n, r.values[n]])) });
    }
    const ended = batch.parts.filter((r) => r.state !== 'running');
    return {
      runId: batch.runId, replayId: batch.replayId, name: batch.replay.name, state: batch.state, finished: `${ended.length} of ${batch.total}`,
      seconds: Math.round(((batch.endedAt || now()) - batch.startedAt) / 1000),
      runs: batch.parts.map((r) => { const x = report(r); return { inputs: x.inputs, state: x.state, ...(cols.length ? { rows: r.rows.length } : {}), ...(x.error ? { error: x.error, runId: x.runId, sessionId: x.sessionId } : {}), ...(x.doubts ? { doubts: x.doubts } : {}), ...(x.notes ? { notes: x.notes } : {}), ...(x.skipped ? { skipped: x.skipped } : {}), ...(!cols.length && x.result ? { result: x.result.map((p) => ({ ...p, text: String(p.text || '').slice(0, 4000) })) } : {}) }; }),
      ...(cols.length ? { rows } : {}), ...(batch.stopped ? { stopped: batch.stopped } : {}),
      ...(batch.state === 'running' ? { next: 'Still working. Call replay_status with this runId.' } : {}),
    };
  }

  function start(owner, b, auth) {
    if (Array.isArray(b.runs)) return startBatch(owner, b, auth);
    if (b.runId) {
      const run = runs.get(b.runId);
      if (!run || run.owner !== owner || run.batch) throw bad('That run is not known any more. Start the replay again.', {}, 404);
      if (run.state === 'running') return run;
      if (run.state === 'done') throw bad('That run is finished.', {}, 409);
      if (b.send) run.send = true;
      if (run.maybeSent) { run.at += 1; run.maybeSent = false; }   // it was clicked once; it is not clicked again
      else if (run.state === 'waiting_to_send' && !run.send) throw bad('This run waits before a step that sends something. Pass send: true to do it.', {}, 409);
      run.auth = auth; run.error = ''; run.task = go(run);
      return run;
    }
    const replay = store.get(owner, String(b.replayId || ''));
    if (!replay) throw bad('There is no replay with that id. replay_list shows them.', {}, 404);
    const values = prepare(replay, b.inputs);
    const key = inputKey(values);
    const before = (replay.sent || []).filter((s) => s.key === key).pop();
    if (before && !b.again) throw bad(`This replay already sent something with exactly these inputs on ${before.at}. Pass again: true only if it really must be sent a second time.`, { alreadySent: before.at }, 409);
    if (replay.kind === 'app' && [...runs.values()].some((r) => r.owner === owner && r.app && r.state === 'running')) throw bad('Another replay is using the phone right now. Wait for it.', {}, 409);
    if ([...runs.values()].some((r) => r.owner === owner && r.replayId === replay.id && r.key === key && r.state === 'running')) throw bad('This replay is already running with these inputs.', {}, 409);
    const run = {
      app: replay.kind === 'app',
      runId: `rr-${crypto.randomBytes(6).toString('hex')}`, owner, replayId: replay.id, replay, values, key,
      changed: replay.inputs.some((i) => norm(values[i.name]) !== norm(i.example)),
      send: b.send === true, keepOpen: b.keepOpen === true, device: b.device || '', sessionId: b.sessionId || null,
      at: 0, now: 0, sent: [], notes: [], doubts: [], result: [], rows: [], rowKeys: new Set(), row: {}, columns: replay.columns || [], skipped: [], max: Number(b.max) || 0, withText: b.withText === true, seenText: '', startedAt: now(), state: 'running', auth,
    };
    for (const [k, r] of runs) if (r.state !== 'running' && now() - r.startedAt > 6 * 3600 * 1000) runs.delete(k);
    runs.set(run.runId, run);
    run.task = go(run);
    return run;
  }

  /** Answer when the run stops, or after `ms` with "still running": a connector call cannot wait for ever. */
  async function settle(run, ms) {
    await Promise.race([run.task, wait(ms)]);
    return run.batch ? reportBatch(run) : report(run);
  }
  const find = (owner, id) => { const r = runs.get(id); return r && r.owner === owner ? r : null; };
  return { start, prepare, settle, find, report: (r) => (r.batch ? reportBatch(r) : report(r)) };
}

module.exports = { createRunner, IN_THE_WAY };
