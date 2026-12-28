/*
 * training.js — THE PIPELINE AS SOMETHING YOU CAN LOOK AT.
 *
 * The loop is meant to improve the model every night without anybody driving it, and that is exactly
 * why it needs a face. An unattended process with no surface is indistinguishable from a broken one:
 * the model either gets better or it does not, and nobody finds out which for weeks.
 *
 * So this holds three things and nothing else:
 *
 *   WHAT HAS BEEN COLLECTED   the corpus as it stands, by tier, and how much of it is new since the
 *                             last round — which is the honest answer to "is there anything to train
 *                             on tonight".
 *   WHAT EACH ROUND DID       every round kept forever, with the score before and after and whether
 *                             it was promoted. A round that made the model worse is as important to
 *                             keep as one that helped: it is the evidence the gate is working.
 *   WHAT IS SERVING NOW       which adapter is live, when it was promoted, and what it scored. One
 *                             pointer, so a rollback is moving it back.
 *
 * Deliberately NOT here: the training itself. That happens on a device with a CPU to spare, because
 * this node has none — it is the controller, and the one time it held eleven gigabytes for an idle
 * service nobody noticed for three weeks.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const corpusLib = require('./corpus');

/*
 * The paths are resolved per call, not frozen at import.
 *
 * Freezing them at module load makes the store depend on WHEN this file is first required relative
 * to the environment being set up — a difference that does not show in any test and shows in
 * production as an empty history nobody can explain. Resolving per call costs a string join.
 */
const DIR = () => path.join(process.env.PROFILE_DIR || '/profiles', 'training');
const ROUNDS = () => path.join(DIR(), 'rounds.json');
const CURRENT = () => path.join(DIR(), 'current.json');

const ensure = () => { try { fs.mkdirSync(DIR(), { recursive: true }); } catch { /* already there */ } };
const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };
const writeJson = (p, v) => { ensure(); fs.writeFileSync(p + '.tmp', JSON.stringify(v, null, 2)); fs.renameSync(p + '.tmp', p); };

/* ── rounds ─────────────────────────────────────────────────────────────────────────────────── */

const allRounds = () => readJson(ROUNDS(), []);

/* ── the pending dispatch ─────────────────────────────────────────────────────────────────────
 *
 * THE HUB OWNS THE SCOPE; THE DEVICE NEVER HEARS OF IT. The planner chooses what the next round
 * trains (base, a platform, a role) and writes it here at dispatch. The device fetches its slice
 * and its paper - both are drawn for the pending scope - and then registers the round, which
 * takes the scope with it. No installer changes, no flag on the trainer, and a GPU rental works
 * the same way. A pending older than PENDING_MS is a dispatch nobody picked up.
 */
const PENDING = () => path.join(DIR(), 'pending.json');
const PENDING_MS = 3 * 60 * 60 * 1000;
const platforms = require('./trainScopes');
const normScope = (s) => { const sc = platforms.parse(s || 'base'); return { level: sc.level, name: sc.name, key: sc.key }; };

/*
 * ONE PENDING DISPATCH PER MACHINE. Two laptops handed their shares in the same minute must both
 * be remembered, and each round takes the entry for ITS machine when it registers. A dispatch
 * that nobody picked up in PENDING_MS is dropped. The old single-entry file is read as a list.
 */
const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
function pendingList(now = Date.now()) {
  const raw = readJson(PENDING(), null);
  const list = Array.isArray(raw) ? raw : (raw && raw.at ? [raw] : []);
  return list.filter((p) => p && p.at && now - (Date.parse(p.at) || 0) <= PENDING_MS);
}
function setPending({ scope = null, device = '', base = '', batch = '', share = 1, turns = 0, merge = false, hours = 0, mode = '', student = '' } = {}) {
  /* `student` is the model this share will train. The draw needs it: the learned ledger is kept
     per student, so a model that has never seen this corpus must be offered all of it. */
  const p = { scope: normScope(scope), device: String(device || ''), base: String(base || ''), batch: String(batch || ''), share: Math.max(1, Number(share) || 1), turns: Math.max(0, Number(turns) || 0), merge: !!merge, hours: Math.max(0, Number(hours) || 0), mode: mode === 'work' ? 'work' : (mode === 'time' ? 'time' : ''), student: String(student || ''), at: new Date().toISOString() };
  const list = pendingList().filter((x) => !same(x.device, p.device));
  list.push(p);
  writeJson(PENDING(), list);
  return p;
}
/** The pending dispatch for a machine (by name, case does not matter), else the newest one. */
function peekPending(device = '', now = Date.now()) {
  const list = pendingList(now);
  if (!list.length) return null;
  if (device) { const mine = list.find((p) => same(p.device, device)); if (mine) return mine; }
  return list[list.length - 1];
}
function takePending(device = '', now = Date.now()) {
  const p = peekPending(device, now);
  if (!p) return null;
  writeJson(PENDING(), pendingList(now).filter((x) => x !== p && !(same(x.device, p.device) && x.at === p.at)));
  return p;
}
/** Drop a machine's pending dispatch - it refused, or it registered. */
function clearPending(device) { writeJson(PENDING(), pendingList().filter((x) => !same(x.device, device))); }
/*
 * A DISPATCH THE NODE NEVER TURNED INTO A ROUND. Registration consumes the pending (takePending in
 * startRound), so a pending still in the list means no round ever registered for it. The push that
 * set it can be lost — the machine reconnected under a new socket (a Colab node whose tab reloaded)
 * or died mid-fetch — and then the pending sits for the full PENDING_MS (3 h), and because the tick
 * treats "a pending exists" as "work is already out", it blocks every fresh dispatch while a live
 * machine of the same name stands idle. After a short grace with still no running round for its
 * device, drop it so the next tick dispatches afresh to whoever is online. Merges are left alone -
 * they have their own retry (batchesAwaitingMerge). Returns the devices whose pending was dropped.
 */
const UNCLAIMED_MS = 8 * 60 * 1000;
function dropUnclaimedPendings(now = Date.now(), graceMs = UNCLAIMED_MS) {
  const rounds = allRounds();
  const runningFor = (dev) => rounds.some((r) => r.status === 'running' && same(r.device, dev));
  const list = pendingList(now);
  const keep = [];
  const dropped = [];
  for (const p of list) {
    const age = now - (Date.parse(p.at) || 0);
    if (!p.merge && age > graceMs && !runningFor(p.device)) { dropped.push(p.device); continue; }
    keep.push(p);
  }
  if (dropped.length) writeJson(PENDING(), keep);
  return dropped;
}
/** The scope a round trains, or the pending one when the round is not registered yet. */
function scopeOfRound(id, device = '') {
  if (id) { const r = allRounds().find((x) => x.id === id); if (r) return normScope(r.scope || 'base'); }
  const p = peekPending(device);
  return p ? normScope(p.scope) : null;
}

/**
 * A round starts when a device takes it, not when it is dispatched.
 *
 * The difference matters: a round recorded at dispatch and never picked up looks identical to one
 * that ran and vanished, and telling those apart is the whole job of a status page.
 */
function startRound({ device = '', base = '', turns = 0, note = '', recipe = null, scope = null } = {}) {
  const pend = scope ? null : takePending(device);
  const r = {
    scope: normScope(scope || (pend && pend.scope) || 'base'),
    /* The batch this round belongs to: the first round of a shared scope starts one (its own
       id, filled in below); every later machine on that scope joins it. share = how many. */
    batch: (pend && pend.batch) || '',
    share: (pend && pend.share) || 1,
    /* A merge round: takes the exam on the average of two halves, trains nothing. */
    merge: !!(pend && pend.merge),
    /* How long it was given, and the mode of its batch - so a running batch shows its own numbers. */
    hours: (pend && Number(pend.hours)) || 0,
    mode: (pend && pend.mode) || '',
    id: `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    startedAt: new Date().toISOString(),
    endedAt: null,
    device: String(device || 'unknown'),
    base: String(base || ''),
    turns: Number(turns) || 0,
    status: 'running',
    note: String(note || '').slice(0, 300),
    /* The recipe the device trained with - rank, scope, learning rate, epochs, accumulation,
       device. Two rounds are comparable only if this is; a score without it is a score nobody
       can reproduce. Free-form on purpose: the trainer owns its own vocabulary. */
    recipe: recipe && typeof recipe === 'object' && !Array.isArray(recipe) ? recipe : null,
    baseline: null,     // what the model scored BEFORE this round
    result: null,       // and after
    promoted: false,
    why: '',
  };
  const rows = allRounds();
  if (!r.batch && r.share > 1 && !r.merge) r.batch = r.id;
  /* The shares this merge round averages now point at it. */
  if (r.merge && r.batch) for (const x of rows) if (x.batch === r.batch && !x.merge && x.mergedInto !== 'left out') x.mergedInto = r.id;
  rows.unshift(r);
  writeJson(ROUNDS(), rows.slice(0, 200));
  return r;
}

/* ── the baseline cache ───────────────────────────────────────────────────────────────────── */
const BASELINES = () => path.join(DIR(), 'baselines.json');
/*
 * A BASELINE IS A NUMBER UNDER CONDITIONS, AND THE ANSWER BUDGET IS ONE OF THEM. The exam used to
 * cut every answer off at 48 tokens, which scored `finish` and `note` as garbage however right they
 * were. It gives 320 now, the same as serving - so a number measured under the old budget describes
 * a different measurement and must never be handed back as this one. Old entries keep their old key
 * and are simply never asked for again.
 */
const baselineKey = ({ scope = 'base', base = '', paper = '', turns = 0, answer = 0, student = '' } = {}) => `${normScope(scope).key}|${String(base || 'bare')}|${String(paper || '')}|${Number(turns) || 0}`
  + (Number(answer) ? `|a${Number(answer)}` : '')
  /* The model itself. The incumbent keeps the bare key so nothing already measured moves. */
  + (student && String(student) !== require('./learned').INCUMBENT ? `|s${student}` : '');
/** The known baseline for a start on a paper, or null. */
function baselineFor(q) {
  const all = readJson(BASELINES(), {}) || {};
  return all[baselineKey(q)] || null;
}
/** Remember a measured baseline. A number measured twice is the newer one. Its claim is spent. */
function rememberBaseline(q, baseline) {
  if (!baseline || typeof baseline !== 'object' || !Number.isFinite(Number(baseline.agreement_pct))) return null;
  const all = readJson(BASELINES(), {}) || {};
  const keys = Object.keys(all).filter((k) => k !== '_claims');
  if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete all[k];
  all[baselineKey(q)] = { ...baseline, at: new Date().toISOString() };
  if (all._claims) delete all._claims[baselineKey(q)];
  writeJson(BASELINES(), all);
  return all[baselineKey(q)];
}
/*
 * ONE MEASURER PER START. Two shares of one batch used to spend the same forty minutes measuring
 * the same start on the same paper. The first machine to ask for a number the hub does not have
 * CLAIMS it: it measures. Every other machine is told who is measuring, trains at once, and takes
 * the number at its end. A claim is good for three hours - a claimant that died stops blocking -
 * and is spent the moment the number arrives.
 */
const CLAIM_MS = 3 * 60 * 60 * 1000;
/** A machine's claims, given up: its round ended without the number. Returns how many. */
function releaseClaims(device = '') {
  const all = readJson(BASELINES(), {}) || {};
  const claims = all._claims && typeof all._claims === 'object' ? all._claims : {};
  let n = 0;
  for (const [k, c] of Object.entries(claims)) if (c && same(c.device, device)) { delete claims[k]; n++; }
  if (n) { all._claims = claims; writeJson(BASELINES(), all); }
  return n;
}
function claimBaseline(q, device = '', now = Date.now()) {
  const key = baselineKey(q);
  const all = readJson(BASELINES(), {}) || {};
  const claims = all._claims && typeof all._claims === 'object' ? all._claims : {};
  const c = claims[key];
  if (c && c.device && now - (Date.parse(c.at) || 0) < CLAIM_MS) return { device: c.device, at: c.at, mine: !device || same(c.device, device) };
  if (!device) return { device: '', at: '', mine: true };
  claims[key] = { device: String(device), at: new Date(now).toISOString() };
  all._claims = claims;
  writeJson(BASELINES(), all);
  return { device: String(device), at: claims[key].at, mine: true };
}

/** The hub's own copy of a round's adapter, by name (`hub:<round id>`), for a merge on any machine. */
function setAdapterHub(id, name, part = '') {
  const rows = allRounds();
  const r = rows.find((x) => x.id === id);
  if (!r) return null;
  if (part === 'last') r.adapterLast = String(name || '');
  else r.adapterHub = String(name || '');
  writeJson(ROUNDS(), rows);
  return r;
}

/**
 * Every member of a batch is done and on the hub: the merge is due. A batch with one member (a
 * machine that shared a scope nobody joined) is not merged - it is an ordinary round. Marks the
 * members so the merge happens once.
 */
function batchReadyToMerge(id) {
  const rows = allRounds();
  const r = rows.find((x) => x.id === id);
  /* A merge that is running or done owns its members; one that died, or 'pending', does not. */
  const owned = (v) => !!v && v !== 'pending' && rows.some((x) => x.id === v && x.merge && (x.status === 'running' || x.status === 'done'));
  if (!r || !r.batch || owned(r.mergedInto)) return null;
  const all = rows.filter((x) => x.batch === r.batch && !x.merge);
  if (all.length < 2) return null;
  /* A share still running holds the batch; one that died or was stopped (a full disk, a crash)
     is LEFT OUT, and the merge is of the shares that made it - one alone if that is all. */
  if (all.some((m) => m.status === 'running')) return null;
  const dead = all.filter((m) => m.status === 'failed' || m.status === 'stopped' || m.discarded);
  const members = all.filter((m) => m.status === 'done' && !m.discarded);
  /*
   * ONE MODEL'S SHARES. Averaging adapters adds their matrices, which means something only when
   * both were fitted to the same network; across two models it is a shape error at load, after
   * the hours are spent. Shares are minted with one student per batch, so this should be
   * impossible - and a batch that holds two is abandoned with its reason rather than merged.
   */
  const students = [...new Set(members.map((m) => String((m.recipe && m.recipe.base) || '')).filter(Boolean))];
  if (students.length > 1) {
    for (const m of all) m.mergedInto = 'abandoned';
    writeJson(ROUNDS(), rows);
    return { abandoned: true, why: `this batch holds ${students.length} different models (${students.join(', ')}) — their adapters cannot be averaged` };
  }
  if (members.some((m) => owned(m.mergedInto) || !m.adapterHub)) return null;
  if (rows.filter((x) => x.merge && x.batch === r.batch && (x.status === 'failed' || x.status === 'stopped')).length >= 3) return null;
  /* A merge round already running or pending on this batch: not twice. */
  if (rows.some((x) => x.merge && x.batch === r.batch && x.status === 'running')) return null;
  if (pendingList().some((p) => p.merge && p.batch === r.batch)) return null;
  if (all.some((m) => m.mergedInto === 'abandoned')) return null;
  for (const m of dead) m.mergedInto = 'left out';
  if (!members.length) {
    for (const m of all) m.mergedInto = 'abandoned';
    writeJson(ROUNDS(), rows);
    return null;
  }
  /*
   * A COLLAPSED SHARE IS LEFT OUT OF THE AVERAGE. Each share took its own exam; one that collapsed
   * onto a tool (over MAX_COLLAPSE) would poison the average of the sound ones. It stays on the hub,
   * marked, and the merge is of the rest. A batch whose every share collapsed is abandoned: the
   * scope opens for a fresh batch from the same start, and nothing is promoted from it.
   */
  const collapsed = (m) => !!(m.result && m.result.collapse && typeof m.result.collapse.ratio === 'number' && m.result.collapse.ratio > MAX_COLLAPSE);
  const sound = members.filter((m) => !collapsed(m));
  if (!sound.length) {
    for (const m of members) m.mergedInto = 'abandoned';
    writeJson(ROUNDS(), rows);
    return null;
  }
  for (const m of members) m.mergedInto = collapsed(m) ? 'left out' : 'pending';
  writeJson(ROUNDS(), rows);
  return sound;
}
/** Batches whose shares are all in and whose merge has not happened - one member id each, for the tick to retry. */
function batchesAwaitingMerge() {
  const rows = allRounds();
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    if (!r.batch || r.merge || seen.has(r.batch)) continue;
    seen.add(r.batch);
    const all = rows.filter((x) => x.batch === r.batch && !x.merge);
    if (all.length < 2 || all.some((m) => m.status === 'running')) continue;
    const members = all.filter((m) => m.status === 'done' && !m.discarded);
    if (!members.length || members.some((m) => !m.adapterHub)) continue;
    if (all.some((m) => m.mergedInto === 'abandoned')) continue;
    if (rows.some((x) => x.merge && x.batch === r.batch && (x.status === 'running' || x.status === 'done'))) continue;
    if (rows.filter((x) => x.merge && x.batch === r.batch && (x.status === 'failed' || x.status === 'stopped')).length >= 3) continue;
    if (pendingList().some((p) => p.merge && p.batch === r.batch)) continue;
    out.push(r.id);
  }
  return out;
}
/** A round that shares its scope with others in a batch - not promoted on its own. */
function inBatch(r) { return !!(r && r.batch && !r.merge && allRounds().filter((x) => x.batch === r.batch && !x.merge).length > 1); }

/** Progress from the device while it works — one line, so the UI is never silent for an hour. */
function noteRound(id, line) {
  const rows = allRounds();
  const r = rows.find((x) => x.id === id);
  if (!r) return null;
  r.lines = [...(r.lines || []), { at: new Date().toISOString(), text: String(line || '').slice(0, 300) }].slice(-40);
  /* The machine's speed, read off the line, so the next share is cut to what it can pass three times. */
  const sp = require('./sizing').speedOf(line);
  if (sp) r.secPerTurn = Math.round(sp * 10) / 10;
  writeJson(ROUNDS(), rows);
  return r;
}

/** Where a round's adapter lives, when that is only known after the round - a rented machine
    hands it to the hub as its last act. */
function setAdapter(id, adapter) {
  const rows = allRounds();
  const r = rows.find((x) => x.id === id);
  if (!r) return null;
  r.adapter = String(adapter || '').slice(0, 200);
  writeJson(ROUNDS(), rows);
  return r;
}

/**
 * ONE VALIDATION POINT FROM THE DEVICE.
 *
 * The exam runs twice a round because it costs half an hour on a CPU; the validation loss runs
 * every hour because it costs two minutes. This is the curve that says whether a round is still
 * learning, and the reason a round can stop early and keep its best checkpoint rather than its
 * last. Kept in full (two hundred points is a long round) because the shape is the information.
 */
function checkRound(id, point = {}) {
  const rows = allRounds();
  const r = rows.find((x) => x.id === id);
  if (!r) return null;
  const v = Number(point.valLoss);
  if (!Number.isFinite(v)) return r;
  const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : null);
  const p = {
    at: new Date().toISOString(),
    step: Number(point.step) || 0,
    turns: Number(point.turns) || 0,
    valLoss: v,
    trainLoss: num(point.trainLoss),
    lr: num(point.lr),
  };
  r.validation = [...(r.validation || []), p].slice(-200);
  if (r.bestValLoss == null || v < r.bestValLoss) { r.bestValLoss = v; r.bestAtTurns = p.turns; }
  writeJson(ROUNDS(), rows);
  return r;
}

/**
 * END A ROUND, AND DECIDE NOTHING HERE.
 *
 * Whether the new adapter is better is the device's measurement, taken on the frozen evaluation
 * split; this only records it. Promotion is a separate, explicit act — a round that finished is not
 * a round that won, and conflating them is how a worse model reaches production quietly.
 */
/**
 * STOPPED BY THE OWNER. The hub marks the round first, so the machine's late calls cannot revive
 * it: its notes are answered with `stop`, and its end call, if one comes, keeps the adapter it
 * carries and nothing else. The machine's pending share, if it had not started, is dropped too.
 */
function stopRound(id, why = 'stopped by the owner') {
  const rows = allRounds();
  const r = rows.find((x) => x.id === id);
  if (!r) return null;
  if (r.status !== 'running') return r;
  r.status = 'stopped';
  r.endedAt = new Date().toISOString();
  r.why = String(why || 'stopped by the owner').slice(0, 400);
  writeJson(ROUNDS(), rows);
  dropPending(r.device);
  r.released = releaseTurns(r);
  return r;
}
/** The marks a round's draws carry in the slice ledger: its id, its share, or a lone round on its machine. */
function marksOf(r) {
  const out = [r.id];
  if (r.batch) out.push(`${r.batch}@${r.device}`);
  out.push(`single@${r.device}`);
  return out;
}
/** A round that ended without its turns gives them back to the build (slice.js), and its machine gives up its baseline claims. */
function releaseTurns(r) {
  try { releaseClaims(r.device); } catch (e) { /* a claim is a courtesy */ }
  try { return require('./slice').release({ scope: (r.scope && r.scope.key) || 'base', marks: marksOf(r), student: (r.recipe && r.recipe.base) || '' }); } catch (e) { return 0; }
}

/**
 * DISCARDED BY THE OWNER. The round stays on the page with its numbers, but nothing chains from
 * it and its model leaves the serving map (server.js): a chain test's adapter is not the start of
 * the real run. The promotion map is not touched - a promoted round is replaced by promoting another.
 */
function discardRound(id) {
  const rows = allRounds();
  const r = rows.find((x) => x.id === id);
  if (!r) return null;
  r.discarded = true;
  r.discardedAt = new Date().toISOString();
  writeJson(ROUNDS(), rows);
  r.released = releaseTurns(r);
  return r;
}
/**
 * WHICH MODEL AN ADAPTER BELONGS TO. The round that produced it wrote the model into its recipe,
 * so the answer is on disk and needs no new bookkeeping. '' when nothing here knows, which the
 * caller must read as "cannot say", not as "any model will do".
 */
function studentOf(name = '') {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const id = raw.replace(/^hub:/, '').replace(/-last$/, '');
  const r = allRounds().find((x) => x.id === id
    || String(x.adapterHub || '') === raw || String(x.adapter || '') === raw
    || String(x.adapterLast || '') === raw || String(x.adapterLocal || '') === raw);
  return (r && r.recipe && r.recipe.base) ? String(r.recipe.base) : '';
}

/** A round tried in the shadow under this tag, without promotion. */
function markTrial(id, tag) {
  const rows = allRounds();
  const r = rows.find((x) => x.id === id);
  if (!r) return null;
  r.trial = String(tag || '');
  writeJson(ROUNDS(), rows);
  return r;
}
/** The pending share of one machine, dropped (by name, case does not matter). */
function dropPending(device = '') {
  const list = pendingList().filter((x) => !same(x.device, device));
  writeJson(PENDING(), list);
  return list;
}

function endRound(id, { status = 'done', baseline = null, result = null, why = '', adapter = '', trained = 0, drawSeed = null, paper = '' } = {}) {
  const rows = allRounds();
  const r = rows.find((x) => x.id === id);
  if (!r) return null;
  /* A stopped round stays stopped: the machine's end call, arriving after the owner's stop, may
     add the adapter it saved and nothing else. */
  if (r.status === 'stopped' && status !== 'stopped') {
    if (adapter) { r.adapter = String(adapter).slice(0, 200); writeJson(ROUNDS(), rows); }
    return r;
  }
  r.endedAt = new Date().toISOString();
  r.status = status;
  r.baseline = baseline;
  r.result = result;
  r.why = String(why || '').slice(0, 400);
  /*
   * HOW MANY TURNS THIS ROUND ACTUALLY TRAINED ON — not how many were available to it.
   *
   * `turns` above is the size of the set the device was handed: 23,233. What it reached in six
   * hours was 685. Coverage is decided by summing this field, and summing the other one instead
   * would report the whole corpus as learned after a single night, at which point the loop
   * correctly concludes there is nothing left to do and quietly stops.
   */
  r.trained = Number(trained) || 0;
  if (drawSeed != null) r.drawSeed = Number(drawSeed);
  if (paper) r.paper = String(paper).slice(0, 80);
  /* A round that died gives its turns back: the retry, on any machine, draws them again. */
  if (status === 'failed') r.released = releaseTurns(r);
  if (adapter) r.adapter = String(adapter).slice(0, 200);
  writeJson(ROUNDS(), rows);
  return r;
}

/**
 * Promote an adapter to serving. Explicit, and only ever after a measured win.
 *
 * Every version is kept — an adapter is a few megabytes — so rolling back is moving this pointer,
 * not rebuilding anything.
 */
/*
 * HOW FAR THE LOUDEST ANSWER MAY BE FROM HOW OFTEN IT IS RIGHT.
 *
 * 1.0 is a model that names each tool about as often as that tool is the answer. Above this, it has
 * stopped reading the page and started reaching for whichever answer is cheapest to produce.
 *
 * Two is generous and deliberately so. The evidence: the first round to finish this path came out at
 * 3.6 on `look` - it said look on 36% of a paper where look is correct 10% of the time - while a
 * balanced model measures 1.0. Anything near 2 is already guessing; the threshold exists to catch
 * the collapse, not to police a model that slightly over-reaches for a common tool.
 */
const MAX_COLLAPSE = 2.0;

/**
 * The turns a promoted round learned: the lines it (or, for a merge, its shares) drew in the
 * current build, read off the slice ledger by their marks, and written to the learned ledger by
 * their own identity. The set is not rebuilt while a batch is open, so the build the shares drew
 * from is the build still on disk when the merge is promoted.
 */
function recordLearned(r, rows = allRounds()) {
  const learned = require('./learned');
  const key = (r.scope && r.scope.key) || 'base';
  const members = r.merge ? rows.filter((x) => x.mergedInto === r.id && !x.merge) : [r];
  const marks = [];
  for (const m of members) {
    marks.push(m.id);
    if (m.batch) marks.push(`${m.batch}@${m.device}`);
    marks.push(`single@${m.device}`);
  }
  const ledger = readJson(path.join(DIR(), 'slices.json'), null);
  const file = path.join(process.env.PROFILE_DIR || '/profiles', 'traceset', 'train.jsonl');
  return learned.recordFromLedger({ key, roundId: r.id, marks, file, ledger, student: (r.recipe && r.recipe.base) || '' });
}

/** The serving model's score on the round's paper (bare when nothing serves the scope), if measured. */
function servingBar(r) {
  if (!r || !r.paper || !r.result) return null;
  const key = (r.scope && r.scope.key) || 'base';
  const serving = adapterFor(key);
  const start = serving.adapter || '';
  if (String(r.base || '') === start) return null;   // it measured what serves already
  /*
   * UNDER THE KEY IT WAS WRITTEN WITH. The answer budget and the student are part of a baseline's
   * identity - a score taken with answers cut off at 48 tokens is not the same measurement as one
   * taken at 320, and two models on one paper must not read each other's numbers. Asking without
   * them finds nothing and silently skips the strongest gate we have.
   */
  const answer = Number((r.recipe && r.recipe.answerTokens)) || 0;
  return baselineFor({
    scope: key,
    base: start,
    paper: r.paper,
    turns: Number(r.result.turns) || 0,
    answer,
    student: studentOf(start),
  });
}

/**
 * CONTINUE FROM A SOUND ADAPTER. A scope with no promoted adapter does not start every round from
 * the bare model: its best unpromoted adapter that is SOUND - measured, no collapse, not below its
 * own start - is the next round's start, so short rounds add up instead of repeating. A share of a
 * batch is not a candidate (its merge is); a collapsed or a worse-than-start adapter never is.
 */
function warmStartFor(scope) {
  const key = normScope(scope || 'base').key;
  const rows = allRounds();
  for (const r of rows) {
    if (((r.scope && r.scope.key) || 'base') !== key) continue;
    if (r.status !== 'done' || !r.adapterHub || r.promoted || r.discarded) continue;
    if (r.batch && !r.merge) continue;   // a share: its merge carries the batch
    if (!r.result || !r.baseline) continue;
    const c = r.result.collapse;
    if (c && typeof c.ratio === 'number' && c.ratio > MAX_COLLAPSE) continue;
    if (Number(r.result.agreement_pct) < Number(r.baseline.agreement_pct)) continue;
    return { adapter: r.adapterHub, roundId: r.id, score: Number(r.result.agreement_pct) };
  }
  return null;
}

/** Whether a tag may take a scope's slot in the serving map: yes when the slot is empty or held by a model that was not promoted. */
function slotFree(key, existingTag, models = []) {
  if (!existingTag) return true;
  const rec = (models || []).find((m) => m && m.tag === existingTag);
  if (!rec || !rec.roundId) return true;
  const r = allRounds().find((x) => x.id === rec.roundId);
  return !(r && r.promoted);
}

function promote(roundId, { auto = false } = {}) {
  const rows = allRounds();
  const r = rows.find((x) => x.id === roundId);
  if (!r) return { error: 'no such round' };
  if (r.status !== 'done') return { error: `round ${roundId} is ${r.status}, not done` };
  /*
   * A CHALLENGER IS MEASURED, NOT INSTALLED. A round on a different base model can clear every
   * gate honestly and still must not take over serving on its own: the sidecar would answer from
   * another model at another speed, and every adapter we hold belongs to the one it replaced.
   * By hand, yes - that is where the decision belongs.
   */
  if (auto) {
    const mine = String((r.recipe && r.recipe.base) || '');
    const serving = studentOf(adapterFor(r.scope || 'base').adapter || '');
    if (mine && serving && mine !== serving) {
      /*
       * A HOLD, NOT A REFUSAL. `hold` tells the caller this round did not fail anything: it is
       * waiting for a person, and discarding it would throw away the very comparison it was run
       * to make. See the end-of-round handler in server.js.
       */
      return { hold: true, error: `${mine} is not the student that serves this scope (${serving}) — measured and kept, promote by hand to change the student` };
    }
  }
  if (!r.result || !r.baseline) return { error: 'that round has no measurement, so there is nothing to promote on' };
  if (Number(r.result.agreement_pct) <= Number(r.baseline.agreement_pct)) {
    return { error: `it did not beat the baseline (${r.result.agreement_pct}% against ${r.baseline.agreement_pct}%)` };
  }
  /*
   * THE BAR STAYS WHAT SERVES. A round that continued from a sound but unpromoted adapter measured
   * its start, not the model that serves; beating a weak start is not a reason to serve. When the
   * serving (or bare) model's score on the SAME paper is known - the hub keeps every measured
   * baseline by paper - the round has to beat that too. Unknown is not refused: an older paper
   * has no such number, and the start comparison is all there is.
   */
  const bar = servingBar(r);
  if (bar && Number(r.result.agreement_pct) <= Number(bar.agreement_pct)) {
    return { error: `it beat its start (${r.baseline.agreement_pct}%) but not what serves: ${r.result.agreement_pct}% against ${bar.agreement_pct}% on the same paper` };
  }
  /*
   * AND NOT BACKWARDS ON THE WHOLE CALL. Tool agreement is what every gate has measured, and the
   * serving model picks the right tool a third of the time while getting the tool AND its
   * arguments right a fifth - so half the time it chooses correctly it still acts wrongly. A
   * round that improves its choosing by getting worse at acting is not an improvement to a
   * browser, where the right verb with the wrong URL is a different action, not a near miss.
   *
   * A floor, not a headline: the round has already had to beat what serves on tool agreement.
   * Absent is not refused - rounds measured before this number existed carry none.
   */
  const argsNow = Number(r.result.args_agreement_pct);
  const argsBar = Number(bar && bar.args_agreement_pct);
  if (Number.isFinite(argsNow) && Number.isFinite(argsBar) && argsBar > 0 && argsNow < argsBar) {
    return { error: `it chooses better but acts worse: whole calls right ${argsNow}% against ${argsBar}% on the same paper` };
  }
  /*
   * A COLLAPSED MODEL BEATS ITS BASELINE AND IS STILL WORSE THAN NOTHING.
   *
   * The gate compared one number, and one number cannot see this. The first round to finish this path
   * scored 15.33% against 3.33% and answered `look` to almost everything: scroll -> look, open ->
   * look, read -> look, run_script -> look, finish -> look. It beat its baseline because the cheap
   * answer is also a common one, and its `unusable` share FELL from 21% to 16% because it had learnt
   * to emit valid JSON. Every headline on the page improved.
   *
   * Promoting it would have been the expensive mistake, not the wasted night: rounds chain from
   * whatever is serving, so a collapsed adapter becomes the starting weights for every round after
   * it. A bad round costs one round only if it is not promoted.
   *
   * Absent is not refused. A round measured before this existed carries no collapse figure, and
   * refusing those would lock out every earlier round on a number nobody took.
   */
  const c = r.result.collapse;
  if (c && typeof c.ratio === 'number' && c.ratio > MAX_COLLAPSE) {
    return {
      error: `it collapsed onto ${c.tool}: said on ${c.said_pct}% of the exam, correct on ${c.correct_pct}% `
        + `(${c.ratio}x, and anything over ${MAX_COLLAPSE}x is guessing rather than reading)`,
    };
  }
  /* A PAPER TOO SMALL TO MEAN ANYTHING. A platform with four exam turns can score 100% by luck;
     nothing is promoted on fewer than MIN_PAPER. Absent is not refused (older rounds). */
  const paper = Number(r.result.turns);
  if (Number.isFinite(paper) && paper > 0 && paper < MIN_PAPER) {
    return { error: `its paper held only ${paper} turn(s) — ${MIN_PAPER} are needed before a score means anything` };
  }
  r.promoted = true;
  r.promotedAt = new Date().toISOString();
  writeJson(ROUNDS(), rows);
  /* Now, and only now, the turns it trained on are learned. */
  try { r.learned = recordLearned(r, rows); } catch (e) { r.learned = { added: 0, matched: 0, error: e.message }; }
  writeJson(ROUNDS(), rows);
  /*
   * THE PROMOTION MAP. One entry per scope (platforms.js): base, each platform, each role. The
   * base entry is also written at the top level, the shape everything read before the map
   * existed, so nothing that asks "what serves" has to learn a new answer.
   */
  const scope = normScope(r.scope || 'base');
  const entry = {
    roundId: r.id,
    /* The hub's copy first: `hub:<round>` is a name every machine can fetch, and the next round of
       this scope chains from it on whichever machine is free. The path on the machine that trained
       it is the fallback, for a round whose upload never landed. */
    adapter: r.adapterHub || r.adapter || '',
    adapterLocal: r.adapter || '',
    base: r.base,
    agreement: r.result.agreement_pct,
    beat: r.baseline.agreement_pct,
    paper: Number.isFinite(paper) ? paper : null,
    promotedAt: new Date().toISOString(),
    device: r.device,
    scope,
  };
  const cur = readJson(CURRENT(), null) || {};
  const scopes = { ...(cur.scopes || {}), [scope.key]: entry };
  writeJson(CURRENT(), scope.key === 'base' ? { ...cur, ...entry, scopes } : { ...cur, scopes });
  return { promoted: r.id, scope: scope.key };
}

const MIN_PAPER = 30;

const current = () => readJson(CURRENT(), null);

/**
 * THE ADAPTER A SCOPE CHAINS FROM: its own, else its parent's, else base's, else nothing. A role
 * round starts from the platform adapter when there is one, so it learns the job on top of the
 * platform's habits instead of relearning the platform.
 */
function adapterFor(scope) {
  const cur = current();
  const map = (cur && cur.scopes) || {};
  let s = normScope(scope || 'base');
  for (let guard = 0; s && guard < 4; guard++) {
    const e = map[s.key] || (s.key === 'base' && cur && cur.adapter ? cur : null);
    if (e && e.adapter) return { adapter: e.adapter, from: s.key, roundId: e.roundId || '' };
    s = platforms.parentOf(s);
  }
  return { adapter: '', from: '', roundId: '' };
}

/* ── the owner's switch ──────────────────────────────────────────────────────────────────────── */

const AUTO = () => path.join(DIR(), 'auto.json');

/**
 * Whether rounds may start on their own.
 *
 * Defaults to ON, because a loop that has to be switched on after every restart is not a loop. It
 * is stored rather than held in memory for the same reason: a pod restart must not silently turn
 * the training off and leave the machines idle with nothing saying why.
 */
const autoOn = () => {
  const v = readJson(AUTO(), null);
  return v === null ? true : !!v.on;
};

const setAuto = (on) => { writeJson(AUTO(), { on: !!on, at: new Date().toISOString() }); return !!on; };

/* ── which machines the owner allows to train ────────────────────────────────────────────────── */

const TRAINERS = () => path.join(DIR(), 'trainers.json');

/**
 * ABLE AND ALLOWED ARE DIFFERENT QUESTIONS, AND ONLY ONE OF THEM LIVES HERE.
 *
 * Whether a machine CAN train — a drive with room, a virtual environment, the model cached — is
 * known only to the machine, and it reports that in its capabilities. Whether it MAY train is the
 * owner's decision, and it is stored here.
 *
 * Conflating them gives one of two bad outcomes: a laptop that starts grinding all night because it
 * happened to have disk space, or a laptop that is fully set up and never chosen because nothing
 * ever recorded that it was wanted. Default OFF for exactly the first reason — a machine joining
 * the ring must not quietly enlist itself.
 */
const trainerOn = (deviceId) => {
  const all = readJson(TRAINERS(), {}) || {};
  return !!(all[String(deviceId)] && all[String(deviceId)].on);
};

function setTrainer(deviceId, on) {
  const all = readJson(TRAINERS(), {}) || {};
  all[String(deviceId)] = { on: !!on, at: new Date().toISOString() };
  writeJson(TRAINERS(), all);
  return !!on;
}

const trainerList = () => readJson(TRAINERS(), {}) || {};

/* ── the view ───────────────────────────────────────────────────────────────────────────────── */

/**
 * WHAT EACH DEVICE IS DOING, KEYED BY THE NAME THE DEVICE HUB ALREADY USES.
 *
 * A training round is work, and work belongs on the row of the device doing it — the same place a
 * goal run shows up. Without this the hub would say a laptop is "online, idle" while it is four
 * hours into a round, which is worse than saying nothing: it invites somebody to close the lid.
 *
 * Returned as a map so a screen can look a device up by name instead of scanning the round list and
 * re-deriving the answer, which is how two screens end up disagreeing about the same fact.
 */
const SILENT_MS = 75 * 60 * 1000;   // the same figure the planner uses, so the row and the decision agree

function byDevice(now = Date.now()) {
  const out = {};
  for (const r of allRounds()) {
    /* Rounds are stored newest-first, so the first one seen for a device is simply its latest.
     *
     * The tempting rule — let a `running` round outrank a finished one — is a trap. A round only
     * becomes `done` because the device called endRound, so a round killed by a closed lid, a lost
     * connection or a crash stays `running` for ever. Under that rule one dead round from weeks ago
     * would permanently mask every real round after it on this device's row. Newest wins, and
     * staleness is reported rather than ranked on. */
    if (out[r.device]) continue;
    const lines = r.lines || [];
    const last = lines.length ? lines[lines.length - 1] : null;

    /* A round that claims to be running and has said nothing for half an hour is the honest
     * definition of a round nobody should still be waiting for. Saying "training" next to a device
     * that died overnight is worse than saying nothing: it is the one thing this screen exists to
     * prevent. The thirty minutes is generous on purpose — a slow CPU deep in an epoch is normal. */
    const heard = Date.parse((last && last.at) || r.startedAt) || 0;
    const stale = r.status === 'running' && heard > 0 && (now - heard) > SILENT_MS;

    out[r.device] = {
      roundId: r.id,
      scope: r.scope || null,
      status: r.status,
      stale,
      silentForMin: r.status === 'running' && heard ? Math.floor((now - heard) / 60000) : null,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      turns: r.turns,
      promoted: r.promoted,
      /* The most recent thing the device said about itself, which is the whole point of the row. */
      last,
      baseline: r.baseline ? r.baseline.agreement_pct : null,
      result: r.result ? r.result.agreement_pct : null,
      /* The two numbers beside the headline that say whether it means anything: the tool AND its
         arguments, and how far the loudest answer is from how often it is right. */
      args: r.result && r.result.args_agreement_pct != null ? r.result.args_agreement_pct : null,
      baselineArgs: r.baseline && r.baseline.args_agreement_pct != null ? r.baseline.args_agreement_pct : null,
      collapseTool: r.result && r.result.collapse ? String(r.result.collapse.tool || '') : '',
      unusable: r.result && r.result.unusable_pct != null ? r.result.unusable_pct : null,
      perTool: r.result && r.result.per_tool ? Object.entries(r.result.per_tool).slice(0, 24).map(([tool, v]) => ({ tool, right: v.right, seen: v.seen, pct: v.pct })) : [],
      /* How lopsided its answers were. A round can beat its baseline and still be a model that
         says one tool to everything, and that has to be readable without opening a table. */
      collapse: (r.result && r.result.collapse) || null,
    };
  }
  return out;
}

/**
 * Everything the settings screen shows, in one answer.
 *
 * `newSinceLastRound` is the number that decides whether tonight is worth running at all: a round
 * over the same data produces the same adapter and costs a night of somebody's laptop.
 */
function state({ corpus, manifest, preflight, trainers } = {}) {
  const rounds = allRounds();
  const work = byDevice();
  /*
   * "Since the last round" means since the last round STARTED, not since it finished. A round trains
   * on the data as it stood when it began, so work recorded while it ran has not been learnt from
   * yet and must still count towards the next one.
   */
  const last = rounds.find((r) => r.status === 'done') || rounds[0] || null;

  const c = corpus || {};
  const tiers = c.tiers || { gold: 0, silver: 0, bronze: 0, void: 0 };
  const fresh = last ? corpusLib.usableSince(c.ids, last.startedAt) : 0;

  return {
    corpus: {
      jobsWithVerdict: Object.values(tiers).reduce((a, b) => a + b, 0),
      tiers,
      unjudged: c.unjudged || 0,
      jobs: c.jobs || 0,
      /* The history is read in slices, so early on this number is still climbing. Saying so is the
         difference between a screen that is filling in and a screen that is simply wrong. */
      scanning: !!c.scanning,
      pending: c.pending || 0,
      usableSinceLastRound: fresh,
      /* Below this a round is not worth a night of somebody's machine — the adapter would barely
         move and the measurement could not tell the difference from noise. */
      enoughForARound: fresh >= 200 || !last,
    },
    dataset: manifest ? {
      builtAt: manifest.builtAt,
      turns: manifest.turns,
      tiers: manifest.tiers,
      dropped: manifest.droppedTurns || {},
      /* The counts the planner gates on (turnsWithContent, indexTurns...). Null on a manifest
         built before anyone counted - the screen must not read that as zero. */
      marks: manifest.marks || null,
    } : null,
    preflight: preflight || null,
    serving: current(),
    rounds: rounds.slice(0, 20).map((r) => ({
      id: r.id, startedAt: r.startedAt, endedAt: r.endedAt, device: r.device, status: r.status,
      scope: r.scope || null,
      batch: r.batch || '', share: r.share || 1, merge: !!r.merge, mergedInto: r.mergedInto || '',
      paper: r.paper || '', trial: r.trial || '', discarded: !!r.discarded, hours: r.hours || 0, mode: r.mode || '', adapterLast: r.adapterLast || '',
      turns: r.turns, promoted: r.promoted, why: r.why,
      /* What it trained, and when it last spoke — the two things the planner decides on. */
      trained: r.trained || 0,
      lastAt: (r.lines && r.lines.length) ? r.lines[r.lines.length - 1].at : r.startedAt,
      baseline: r.baseline ? r.baseline.agreement_pct : null,
      result: r.result ? r.result.agreement_pct : null,
      /*
       * ALL of them for the round that is RUNNING, six for the ones that are over.
       *
       * This sent six for every round, and the screen could therefore never show more than six -
       * so the shape of a round, a loss falling or wandering, an adapter checkpointed every half
       * hour, was invisible on the one surface built to show it. Forty lines were being kept and
       * thirty-four thrown away on the way out.
       *
       * Only the live round gets the full set, because that is the only one anybody watches line by
       * line, and twenty finished rounds at forty lines each is a payload nobody reads.
       */
      /* The recipe and the validation curve: what it trained with, and whether it was still
         learning when it stopped. The curve is sent whole - its shape is the point. */
      recipe: r.recipe || null,
      validation: r.validation || [],
      bestValLoss: r.bestValLoss == null ? null : r.bestValLoss,
      bestAtTurns: r.bestAtTurns || 0,
      lines: (r.lines || []).slice(r.status === 'running' ? -60 : -6),
    })),
    /*
     * The trainers carry their own round with them, so the device hub renders a row straight from
     * this without joining two lists itself. Same numbers as the pipeline screen, by construction.
     */
    /*
     * Each machine carries BOTH answers plus, when it cannot train, what it is missing. A row that
     * merely fails to appear teaches nobody anything; "could train, needs 4 GB free on D:" is a
     * thing somebody can act on.
     */
    trainers: (trainers || []).map((t) => ({
      ...t,
      allowed: trainerOn(t.deviceId),
      training: work[t.name] || null,
    })),
    byDevice: work,
    /* The switch, and how much of the set has been learned from so far — the two numbers that say
       whether this loop is running itself or waiting for somebody. */
    auto: autoOn(),
    /* LEARNED: turns trained on by an adapter that passed the gates. ATTEMPTED: turns every
       finished round trained on, kept or not - the number that used to be shown as learned. */
    covered: require('./learned').count('base'),
    attempted: rounds.reduce((n, r) => n + (Number(r.trained) || 0), 0),
  };
}

module.exports = { studentOf, releaseClaims, MAX_COLLAPSE, MIN_PAPER, CLAIM_MS, recordLearned, warmStartFor, servingBar, slotFree, markTrial, discardRound, claimBaseline, stopRound, dropPending, baselineFor, rememberBaseline, baselineKey, setAdapterHub, batchReadyToMerge, batchesAwaitingMerge, inBatch, pendingList, clearPending, dropUnclaimedPendings, startRound, noteRound, checkRound, setAdapter, endRound, promote, current, adapterFor, allRounds, state, byDevice, autoOn, setAuto, trainerOn, setTrainer, trainerList, setPending, peekPending, takePending, scopeOfRound, DIR };
