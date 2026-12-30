'use strict';
/*
 * REPLAYS, WIRED (owner 2026-12-30): the recorder that listens to connector calls, the saved replays, the
 * runner, the /v1/replays routes, and what a Claude session is told about them without asking.
 */
const path = require('path');
const { createStore, likelyInputs, lines, siteOf, bad } = require('./replays');
const { createRecorder } = require('./replayRecorder');
const { createRunner } = require('./replayRun');
const apps = require('./replayApps');
const crypto = require('crypto');

const ACTIONS = new Set(['open', 'click', 'type', 'keys', 'key', 'spot', 'upload', 'scroll']);
const { rowKey } = require('./replayRows');
const ZONE = 'Europe/Amsterdam';   // the server runs on UTC; "every day at 08:00" is the owner's eight o'clock

/** Is it time? Once a day at or after its time (a restart at 08:00 must not cost a day), or every n hours. */
function due(s, nowMs) {
  const last = s.last ? Date.parse(s.last.at) : 0;
  if (s.every === 'hour') return nowMs - last >= Math.max(1, s.n || 1) * 3600e3 - 60e3;
  const part = (ms) => new Intl.DateTimeFormat('sv-SE', { timeZone: s.zone || ZONE, dateStyle: 'short', timeStyle: 'short' }).format(new Date(ms));
  const [day, time] = part(nowMs).split(' ');
  return time >= s.at && (!last || part(last).split(' ')[0] < day) && !(!last && s.since && part(Date.parse(s.since)) > `${day} ${s.at}`);
}

const WAIT_MS = 40000;   // well inside what a connector waits for one call

function createReplayService({ dir, requestApi, ownKey = () => '', bookOf = (c) => (c && c.owner) || 'owner', now, wait, findMs, settleMs, waitMs = WAIT_MS, notify = () => {} }) {
  const clock = now ? { now } : {};
  const store = createStore({ file: path.join(dir, 'replays.json'), ...clock });
  const recorder = createRecorder({ dir: path.join(dir, 'recordings'), ...clock });
  /* The phone has no sessions: work on it within ten minutes of the last call is one recording. */
  const phoneWork = new Map(); const clockMs = () => (now ? now() : Date.now());
  const phoneKey = (owner, device) => `${owner}|${String(device || '').toLowerCase()}`;
  const runner = createRunner({ onAppRun: (run) => phoneWork.set(phoneKey(run.owner, run.device || run.replay.device), { sid: run.sessionId, at: clockMs() }), store, recorder, requestApi, ...clock, ...(wait ? { wait } : {}), ...(findMs ? { findMs } : {}), ...(settleMs != null ? { settleMs } : {}) });
  const told = new Map();   // sessionId -> sites already mentioned

  const oneLine = (r) => `- ${r.name} (replayId ${r.id}; inputs: ${r.inputs.map((i) => `${i.name}, e.g. "${i.example.slice(0, 40)}"`).join('; ') || 'none'}; ${store.health(r)})`;

  /** One successful browser_ call by a connector. Returns a note for the answer, or ''. */
  function observe({ client, tool, args = {}, data = {}, sessionId }) {
    const owner = bookOf(client);
    if (tool.startsWith('app_')) {
      const steps = apps.asSteps(tool, args, data); if (!steps.length) return '';
      const device = (data && data.device) || args.device || ''; const key = phoneKey(owner, device);
      let cur = phoneWork.get(key); let note = '';
      if (!cur || clockMs() - cur.at > 600e3) {
        if (tool !== 'app_open') return '';   // a job starts by opening an app
        cur = { sid: `s-app-${crypto.randomBytes(6).toString('hex')}` }; phoneWork.set(key, cur);
        recorder.record({ tool: 'app_start', args: { device }, data: { sessionId: cur.sid }, owner });
        const here = store.list(owner, { site: (data && data.pkg) || '' }).filter((r) => r.kind === 'app');
        note = here.length ? `Saved replays for this app, each does its whole job in one replay_run call:\n${here.slice(0, 6).map(oneLine).join('\n')}`
          : `This work on the phone is recorded. If it may come back with other inputs, replay_save with sessionId ${cur.sid} keeps it.`;
      }
      cur.at = clockMs();
      for (const [t, a, d] of steps) recorder.record({ tool: t, args: a, data: d, owner, sessionId: cur.sid });
      return note;
    }
    const sid = sessionId || (data && (data.sessionId || data.id));
    recorder.record({ tool, args, data, owner, sessionId: sid });
    if (tool === 'browser_open') {
      if (told.size > 500) told.clear();
      told.set(sid, new Set());
      const all = store.list(owner);
      if (!all.length) return '';
      const sites = [...new Set(all.map((r) => r.site))].slice(0, 15).join(', ');
      return `${all.length} saved ${all.length === 1 ? 'replay repeats a job' : 'replays repeat jobs'} on: ${sites}. If this job is one of them, replay_run does it in one call (see replay_list).`;
    }
    if (tool === 'browser_navigate') {
      const site = siteOf(args.url);
      const seen = told.get(sid) || new Set(); told.set(sid, seen);
      if (!site || seen.has(site)) return '';
      seen.add(site);
      const here = store.list(owner, { site });
      return here.length ? `Saved replays for ${site}, each does its whole job in one replay_run call:\n${here.slice(0, 6).map(oneLine).join('\n')}${here.length > 6 ? `\n…and ${here.length - 6} more in replay_list.` : ''}` : '';
    }
    if (tool === 'browser_close') {
      told.delete(sid);
      const rec = recorder.get(sid);
      if (!rec || rec.owner !== owner || rec.saved) return '';
      if (rec.steps.filter((s) => ACTIONS.has(s.do)).length < 3) return '';
      return rec.replay
        ? `This session went on from a replay run. If you finished it by hand, replay_save with sessionId ${sid} and replayId ${rec.replay.id} repairs the replay.`
        : `This job was recorded. If it may come back with other inputs, replay_save with sessionId ${sid} keeps it, so next time it is one call.`;
    }
    return '';
  }

  /*
   * ON A SCHEDULE (owner 2026-12-30): the job runs by itself and the owner hears of it only when there is something
   * new, or when it stopped working (once, not every hour). The first run only learns what is there already.
   */
  function setSchedule(owner, id, b) {
    const r = store.get(owner, id);
    if (!r) throw bad('There is no replay with that id.', {}, 404);
    if (b.every === 'off') { store.update(owner, id, (x) => { delete x.schedule; }); return store.get(owner, id); }
    if (r.steps.some((s) => s.sends)) throw bad('This replay sends something. That never happens by itself on a schedule.');
    if (!['day', 'hour'].includes(b.every)) throw bad('every is "day" (with at), "hour" (with n) or "off".');
    const at = String(b.at || '08:00');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw bad('at is a time such as "08:00".');
    const sets = Array.isArray(b.runs) && b.runs.length ? b.runs : [Object.fromEntries(r.inputs.map((i) => [i.name, i.example]))];
    if (sets.length > 25) throw bad('At most 25 sets of inputs.');
    sets.forEach((v) => runner.prepare(r, v));
    const t = new Date(now ? now() : Date.now()).toISOString();
    return store.update(owner, id, (x) => { x.schedule = { every: b.every, at, n: Math.max(1, Math.min(168, Number(b.n) || 1)), zone: ZONE, runs: sets, notify: b.notify !== false, since: t, seen: [], fresh: [] }; });
  }

  let ticking = false;
  async function tick(owner, authorization) {
    if (ticking || !authorization) return 0;
    ticking = true; let done = 0;
    try {
      const ms = () => (now ? now() : Date.now());
      for (const r of store.list(owner).filter((x) => x.schedule && due(x.schedule, ms()))) {
        const s = r.schedule; const batch = runner.start(owner, { replayId: r.id, runs: s.runs }, authorization);
        await batch.task;
        const out = runner.report(batch); const col = (r.columns || [])[0];
        const broke = out.stopped || out.runs.filter((x) => x.state !== 'done').map((x) => x.error || (x.doubts || [])[0])[0] || '';
        const rows = out.rows || []; const known = new Set(s.seen);
        const fresh = rows.filter((x) => !known.has(rowKey(x, col)));
        const firstTime = !s.last;
        const at = new Date(ms()).toISOString();
        const what = broke ? `stopped: ${broke.slice(0, 160)}` : !col ? 'done' : firstTime ? `${rows.length} found to begin with` : fresh.length ? `${fresh.length} new` : 'nothing new';
        const wasBroken = !!(s.last && s.last.broke);
        store.update(owner, r.id, (x) => {
          if (!x.schedule) return;
          x.schedule.last = { at, what, broke: !!broke };
          x.schedule.seen = [...new Set([...rows.map((y) => rowKey(y, col)), ...s.seen])].slice(0, 3000);
          if (fresh.length) x.schedule.fresh = [...(firstTime ? [] : fresh.map((y) => ({ ...y, foundAt: at }))), ...(x.schedule.fresh || [])].slice(0, 200);
        });
        if (s.notify && broke && !wasBroken) notify({ tag: `replay-${r.id}`, title: `"${r.name}" stopped working`, text: broke.slice(0, 200) });
        else if (s.notify && fresh.length && !firstTime) notify({ tag: `replay-${r.id}`, title: `${fresh.length} new: ${r.name}`, text: fresh.slice(0, 4).map((x) => x[col]).join(', ').slice(0, 300) });
        done += 1;
      }
    } finally { ticking = false; }
    return done;
  }

  function routes(app, authed, json) {
    const answer = (fn) => async (req, res) => {
      try { res.json(await fn(req, bookOf(req.client))); } catch (e) { res.status(e.status || 500).json({ error: e.message, ...(e.more || {}) }); }
    };
    app.get('/v1/replays', authed, answer((req, owner) => {
      const found = store.list(owner, { site: req.query.site, q: req.query.query });
      return { replays: found.slice(0, 60).map(store.card), ...(found.length > 60 ? { more: found.length - 60 } : {}),
        ...(!found.length ? { hint: 'Nothing saved that fits. Do the job once with the browser_ tools, then replay_save keeps it.' } : {}) };
    }));
    app.get('/v1/replays/runs/:runId', authed, answer((req, owner) => {
      const run = runner.find(owner, req.params.runId);
      if (!run) throw bad('That run is not known any more (runs are forgotten after a restart or six hours). For a replay that sends, look at the site before running it again.', {}, 404);
      return runner.settle(run, waitMs);
    }));
    /* "New replay" on the Replays page: the jobs Claude did lately, in words, with what probably changes. */
    app.get('/v1/replays/recordings', authed, answer((_req, owner) => ({ recordings: recorder.recent(owner).map((r) => ({
      sessionId: r.sessionId, at: r.at, site: r.app ? r.steps[0].label || r.steps[0].pkg : siteOf(r.steps[0].url), stepList: lines(r.steps).slice(0, 40), inputs: likelyInputs(r.steps) })) })));
    app.get('/v1/replays/:id', authed, answer((req, owner) => {
      const r = store.get(owner, req.params.id);
      if (!r) throw bad('There is no replay with that id.', {}, 404);
      return { ...store.card(r), profile: r.profile || 'default', ...(r.device ? { device: r.device } : {}), stepList: lines(r.steps),
        ...(r.schedule ? { scheduled: { runs: r.schedule.runs, newest: r.schedule.fresh.slice(0, 50) } } : {}) };
    }));
    app.post('/v1/replays', authed, json, answer((req, owner) => {
      const b = req.body || {};
      const rec = recorder.get(b.sessionId);
      if (!rec || rec.owner !== owner) throw bad('There is no recording of that session. Only sessions driven with the browser_ tools are recorded, and recordings are kept for 14 days.', {}, 404);
      const { replay, warnings } = store.save(owner, rec, b);
      if (b.preview) return { preview: true, recorded: lines(rec.steps), wouldSave: lines(replay.steps), inputs: replay.inputs, ...(replay.columns.length ? { returnsRows: replay.columns } : {}), ...(warnings.length ? { warnings } : {}) };
      rec.saved = true; recorder.persist(rec);
      return { saved: store.card(replay), stepList: lines(replay.steps), ...(warnings.length ? { warnings } : {}),
        next: replay.inputs.length ? `Prove it: replay_run ${replay.id} with OTHER inputs than the example.` : `Prove it: replay_run ${replay.id}.` };
    }));
    app.post('/v1/replays/run', authed, json, answer((req, owner) => runner.settle(runner.start(owner, req.body || {}, req.get('authorization') || (owner === 'owner' ? ownKey() : '')), waitMs)));   // the console signs in with a cookie
    app.post('/v1/replays/:id', authed, json, answer((req, owner) => store.card(store.rename(owner, req.params.id, req.body || {}))));
    app.post('/v1/replays/:id/schedule', authed, json, answer((req, owner) => store.card(setSchedule(owner, req.params.id, req.body || {}))));
    app.delete('/v1/replays/:id', authed, answer((req, owner) => {
      if (!store.remove(owner, req.params.id)) throw bad('There is no replay with that id.', {}, 404);
      return { deleted: req.params.id };
    }));
  }

  return { observe, routes, tick, ownKey, setSchedule, due, store, recorder, runner };
}

module.exports = { createReplayService, due };
