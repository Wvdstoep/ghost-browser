'use strict';
/*
 * REPLAYS: A JOB CLAUDE DID ONCE, WITH BLANKS FOR WHAT CHANGES (owner 2026-12-30).
 *
 * "When Claude already did such a run it can trigger the replay instead of doing all the steps again, only the
 * input changes, like the city or another kind of leads." Claude names the values of the recorded run that are
 * inputs; every place they were used (typed text, addresses, names of suggestions) becomes a blank.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm } = require('./replayMatch');
const { learn, learnList, kindOf } = require('./replayRows');

const bad = (message, more = {}, status = 400) => Object.assign(new Error(message), { status, more });

/* ── Blanks ─────────────────────────────────────────────────────────────────────────────────────────── */
const TOKEN = /\{\{([a-z][a-z0-9_]*)(?:\|(url|slug))?\}\}/g;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const slug = (s) => String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l').replace(/Ł/g, 'L').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
/* Whole words only: the town Ede must not turn "Nederland" into a blank. */
const whole = (v) => new RegExp(`(?<![\\p{L}\\p{N}])${esc(v)}(?![\\p{L}\\p{N}])`, 'giu');

function blankText(text, inputs) {
  let out = String(text || '');
  for (const i of inputs) out = out.split(/(\{\{[^}]+\}\})/).map((p, k) => (k % 2 ? p : p.replace(whole(i.example), `{{${i.name}}}`))).join('');
  return out;
}
function blankUrl(url, inputs) {
  /* An input that is a whole address (a post, a shop's page) is the address, not a part of it. */
  const all = inputs.find((i) => i.example === url);
  if (all) return `{{${all.name}}}`;
  const m = /^(https?:\/\/[^/?#]*)([^?#]*)(\??[^#]*)(#?.*)$/i.exec(String(url || ''));
  if (!m) return url;
  const piece = (raw, query) => {
    /* Google Maps writes a space as "+" in the path too (/maps/search/kapper+Hilversum); what was a plus stays one. */
    const plus = raw.includes('+');
    let dec; try { dec = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { return raw; }
    const t = blankText(dec, inputs);
    if (t !== dec) return t.split(/(\{\{[a-z][a-z0-9_]*\}\})/).map((p, k) => (k % 2 ? p.replace('}}', '|url}}') : (plus ? encodeURIComponent(p).replace(/%20/g, '+') : encodeURIComponent(p)))).join('');
    if (!query) for (const i of inputs) { const s = slug(i.example); if (s && whole(s).test(raw) && raw === raw.toLowerCase()) return raw.replace(whole(s), `{{${i.name}|slug}}`); }
    return raw;
  };
  return m[1] + m[2].split('/').map((p) => piece(p, false)).join('/') + m[3].split(/([?&=])/).map((p) => (/^[?&=]$/.test(p) ? p : piece(p, true))).join('') + m[4];
}
function fill(template, values) {
  return String(template == null ? '' : template).replace(TOKEN, (_, name, how) => {
    const v = String(values[name] == null ? '' : values[name]);
    return how === 'url' ? encodeURIComponent(v) : how === 'slug' ? slug(v) : v;
  });
}
const blanksIn = (t) => [...String(t || '').matchAll(TOKEN)].map((m) => m[1]);

/* ── Does a step send something? ────────────────────────────────────────────────────────────────────── */
/* What cannot be taken back is never repeated by accident. Too careful costs one extra call; too loose posts twice. */
const SENDS = /^(post|publish|send|share|like|love|follow|join|connect|buy|pay|order|delete|remove|submit|confirm|book|apply|subscribe|invite|repost|tweet|place order|add friend|accept|decline|leave|plaatsen|plaats|publiceren|verzenden|versturen|verstuur|delen|deel|vind ik leuk|volgen|lid worden|deelnemen|kopen|betalen|bestellen|verwijderen|bevestigen|boeken|solliciteren|opublikuj|wyślij|udostępnij|lubię to|obserwuj|dołącz|kup|zapłać|zamów|usuń|potwierdź|posten|senden|teilen|gefällt mir|folgen|beitreten|kaufen|bezahlen|löschen|bestätigen|publier|envoyer|partager|supprimer|publicar|enviar|compartir|eliminar)(?![\p{L}\p{N}])/iu;
const ANSWERS = /^(comment|reply|reageren|reageer|beantwoorden|antwoorden|skomentuj|komentarz|odpowiedz|kommentieren|antworten|répondre|responder|ok|save|opslaan|zapisz|speichern|done|klaar|gereed|gotowe)(?![\p{L}\p{N}])/iu;
const MESSAGE = /comment|reply|message|on your mind|write something|reageer|reactie|bericht|schrijf|aan het denken|komentarz|odpowied|wiadomo|napisz|o czym myślisz|kommentar|nachricht|caption|tweet|what is happening|what.s happening/i;

/** Would clicking something with this name send, join, buy or delete? */
const sendingName = (name) => { const n = String(name || '').trim(); return SENDS.test(n) && (n.split(/\s+/).length <= 3 || /^(like|vind ik leuk|lubię to|gefällt mir)/i.test(n)); };

function sends(step, before) {
  const lastType = [...before].reverse().find((s) => s.do === 'type' || s.do === 'keys');
  const t = lastType && lastType.target;
  const message = !!t && (MESSAGE.test(t.name || '') || t.tag === 'textarea' || (t.role === 'textbox' && t.tag !== 'input'));
  if (step.do === 'type') return !!step.submit && !!step.target && (MESSAGE.test(step.target.name || '') || step.target.tag === 'textarea');
  if (step.do === 'key') return message && /(^|\+)Enter$/.test(step.key) && before[before.length - 1] === lastType;
  if (step.do === 'spot') return message && before.indexOf(lastType) >= before.length - 2;
  if (step.do !== 'click' || !step.target) return false;
  const name = String(step.target.name || '').trim();
  if (sendingName(name)) return true;
  if (message && before.indexOf(lastType) >= before.length - 3) return ANSWERS.test(name) || !/[\p{L}]{2}/u.test(name);   // an icon beside the message box is the send arrow
  return false;
}

/* ── Saying a step in words ─────────────────────────────────────────────────────────────────────────── */
function say(s) {
  const t = s.target || {};
  const which = t.kind !== 'text' && t.of > 1 ? ` (number ${t.nth + 1} of ${t.of} with that name)` : '';
  const name = t.name ? `"${String(t.name).slice(0, 80)}"` : `a control without a name`;
  switch (s.do) {
    case 'open': return `open ${s.url}`;
    case 'app': return `open the app ${s.label || s.pkg}`;
    case 'swipe': return `swipe from ${s.x1},${s.y1} to ${s.x2},${s.y2}`;
    case 'click': return s.byPosition ? `click item ${(t.rowNth || 0) + 1} of the list (it was ${name})` : `click ${name}${which}`;
    case 'type': return s.secret ? `type a password or code into ${name}` : `type "${String(s.text).slice(0, 160)}" into ${name}${s.submit ? ' and submit' : ''}`;
    case 'keys': return s.secret ? 'type a password or code' : `type "${String(s.text).slice(0, 160)}" into the focused field`;
    case 'key': return `press ${s.key}`;
    case 'spot': return `click at ${s.x},${s.y}`;
    case 'scroll': return `scroll ${s.direction || s.dy}`;
    case 'wait': return `wait for "${s.text}"`;
    case 'read': return 'read the page (returned)';
    case 'product': return 'read the product on the page (returned)';
    case 'upload': return `put file ${s.fileId} into ${name}`;
    default: return s.do;
  }
}
const sayWhen = (s) => `${s.every === 'day' ? `every day at ${s.at}` : `every ${s.n > 1 ? `${s.n} hours` : 'hour'}`}${s.last ? `, last ${s.last.at}: ${s.last.what}` : ', not run yet'}`;
const lines = (steps) => steps.map((s) => `${s.n}. ${say(s)}${s.sends ? '  [SENDS]' : ''}`);

/* ── Sites ──────────────────────────────────────────────────────────────────────────────────────────── */
/** facebook.com for m.facebook.com and www.facebook.com; example.co.uk keeps its three parts. */
function siteOf(url) {
  let h; try { h = new URL(String(url)).hostname.toLowerCase(); } catch { return ''; }
  const p = h.split('.');
  return p.slice(p.length > 2 && p[p.length - 2].length <= 3 && p[p.length - 1].length === 2 ? -3 : -2).join('.');
}

/* ── The store ──────────────────────────────────────────────────────────────────────────────────────── */
function createStore({ file, now = Date.now }) {
  const read = () => {
    try { const a = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(a) ? a : []; } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;   // a damaged file is not an empty one: saving over it would lose every replay
    }
  };
  const write = (all) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(all), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  };
  const mine = (owner) => read().filter((r) => r.owner === owner);
  const get = (owner, id) => mine(owner).find((r) => r.id === id) || null;
  const update = (owner, id, fn) => { const all = read(); const r = all.find((x) => x.owner === owner && x.id === id); if (!r) return null; fn(r); write(all); return r; };

  function build(rec, b, old) {
    const nums = (v) => new Set((Array.isArray(v) ? v : []).map(Number));
    const drop = nums(b.drop); const pos = nums(b.byPosition); const yes = nums(b.sends); const no = nums(b.notSends);
    const from = Number(b.fromStep) || 1; const to = Number(b.toStep) || Infinity;
    const kept = rec.steps.filter((s) => s.n >= from && s.n <= to && !drop.has(s.n));
    if (!kept.length) throw bad('There is nothing in this recording to repeat: no page was opened, clicked or read in that session.');
    if (kept[0].do !== 'open' && kept[0].do !== 'app') throw bad('A replay must start by opening an address or an app. Choose fromStep so the first step is an "open".', { recorded: lines(rec.steps) });
    const secret = kept.find((s) => s.secret);
    if (secret) throw bad(`Step ${secret.n} types a password or code. A replay never signs in: sign the browser profile in once, then record the job starting from the signed-in page (or drop the sign-in steps).`, { recorded: lines(rec.steps) });
    const blind = kept.find((s) => s.target && s.target.unknown);
    if (blind) throw bad(`Step ${blind.n} used a number that is not in the last browser_analyze of the recording, so what it clicked is not known. Drop it, or do that step again after a browser_analyze.`, { recorded: lines(rec.steps) });

    let inputs = b.inputs;
    if (inputs === undefined && old) inputs = old.inputs.map((i) => ({ ...i, example: (rec.replay && rec.replay.values && rec.replay.values[i.name]) || i.example }));
    inputs = (inputs || []).map((i) => ({ name: String((i && i.name) || '').trim(), example: String((i && i.example) || '').trim(), description: String((i && i.description) || '').slice(0, 300), ...(i && i.optional ? { optional: true } : {}) }));
    const seen = new Set();
    for (const i of inputs) {
      if (!/^[a-z][a-z0-9_]{0,30}$/.test(i.name)) throw bad(`Input name "${i.name}" must be a short lower-case word such as city or lead_type.`);
      if (seen.has(i.name)) throw bad(`Input "${i.name}" is given twice.`);
      seen.add(i.name);
      if (!i.example) throw bad(`Input "${i.name}" needs example: the exact value used in this recording.`);
    }
    const longest = [...inputs].sort((x, y) => y.example.length - x.example.length);
    const steps = [];
    for (const s of kept) {
      const c = JSON.parse(JSON.stringify(s));
      c.from = s.n; c.n = steps.length + 1; delete c.after; delete c.page;
      if (s.after) c.site = siteOf(s.after);
      if (c.do === 'open') c.url = blankUrl(c.url, longest);
      if (c.text != null) c.text = blankText(c.text, longest);
      if (c.fileId) { const f = inputs.find((i) => i.example === c.fileId); if (f) c.fileId = `{{${f.name}}}`; }
      if (c.target) c.target.name = blankText(c.target.name, longest);
      if (pos.has(s.n)) c.byPosition = true;
      if (!no.has(s.n) && (yes.has(s.n) || sends(s, kept.slice(0, kept.indexOf(s))))) c.sends = true;
      if (c.byPosition && c.sends) throw bad(`Step ${s.n} sends something and cannot be picked by position: that could post in the wrong place.`);
      steps.push(c);
    }
    const used = new Set(steps.flatMap((s) => [s.url, s.text, s.fileId, s.do === 'click' && s.target && !s.byPosition ? s.target.name : ''].flatMap(blanksIn)));
    const lost = inputs.filter((i) => !used.has(i.name));
    if (lost.length) throw bad(`The value of ${lost.map((i) => `${i.name} ("${i.example}")`).join(', ')} was never typed, opened or clicked in this recording, so changing it would change nothing. Give example exactly as it was used.`, { recorded: lines(rec.steps) });
    const table = tableOf(kept, steps, b, old);
    const repeat = repeatOf(steps, b);
    /* On a phone every look is a read too. Kept are the ones that give a column, and the last one: the result. */
    const tidy = steps.filter((s, i) => !s.glance || s.fields || s.list || i === steps.length - 1 || (repeat && i === repeat.to - 1 && !table.length));
    if (tidy.length < steps.length) {
      if (repeat) { const a = steps[repeat.from - 1]; const z = [...tidy].reverse().find((s) => s.n <= repeat.to); repeat.from = tidy.indexOf(a) + 1; repeat.to = tidy.indexOf(z) + 1; }
      tidy.forEach((s, i) => { s.n = i + 1; }); steps.splice(0, steps.length, ...tidy);
    }
    return { steps, inputs, columns: table, repeat };
  }

  /** The columns: each example is looked up in the pages that were read, and its place is learned there. */
  function tableOf(kept, steps, b, old) {
    let fields = b.fields;
    if (fields === undefined) {
      /* A repaired job keeps its columns when the pages still give them; their places are not learned anew. */
      if (!old || !(old.columns || []).length) return [];
      const reads = steps.filter((s) => s.do === 'read'); const before = old.steps.filter((s) => s.do === 'read');
      before.forEach((s, i) => { const to = reads[i - before.length + reads.length]; if (to) { if (s.fields) to.fields = s.fields; if (s.list) to.list = s.list; } });
      return old.columns;
    }
    fields = fields.map((f) => ({ name: String((f && f.name) || '').trim(), example: String((f && f.example) || '').trim() }));
    if (!fields.length) return [];
    if (fields.length > 20) throw bad('At most 20 fields.');
    for (const f of fields) if (!/^[a-z][a-z0-9_]{0,30}$/.test(f.name) || !f.example || f.name === 'link') throw bad(`A field needs a short lower-case name (not "link") and example: the exact value on the page that was read. Wrong: ${f.name || '(no name)'}.`);
    const reads = kept.filter((s) => s.do === 'read' && s.page);
    if (!reads.length) throw bad('Fields need a page that was read: call browser_read on the page that shows them, then save.');
    if (b.list) {
      let why = '';
      for (const s of reads) { const got = learnList(fields, s.page); if (got.list) { steps.find((x) => x.from === s.n).list = got.list; return fields.map((f) => f.name); } why = got.error; }
      throw bad(`The rows of the list could not be learned. ${why}`);
    }
    /* A name also stands in the list it was opened from. The item's own page counts: inside the repeated steps, or
       else the page that shows most of the fields. */
    const inside = b.repeat ? reads.filter((s) => s.n > Number(b.repeat.from) && s.n <= (Number(b.repeat.to) || Infinity)) : reads;
    if (!inside.length) throw bad('The repeated steps read no page: call browser_read on the page of one item, inside the steps that are repeated.');
    const found = (s) => fields.filter((f) => learn(f.example, s.page).length).length;
    const pages = inside.map((s) => [found(s), s]).sort((x, y) => y[0] - x[0]).map((x) => x[1]);
    for (const f of fields) {
      let hit = null;
      for (const s of pages) { const at = learn(f.example, s.page); if (at.length) { hit = { s, at }; break; } }
      if (!hit) throw bad(`"${f.example}" (${f.name}) was not found in a way that can be repeated on any page that was read. Copy the value exactly as the page shows it, or leave this field out.`);
      const to = steps.find((x) => x.from === hit.s.n);
      to.fields = [...(to.fields || []), { name: f.name, at: hit.at, ...(kindOf(f.example) ? { kind: kindOf(f.example) } : {}) }];
    }
    return fields.map((f) => f.name);
  }

  /** "Do steps 5 to 7 for every result." Never with a step that sends: that would be posting to a whole list. */
  function repeatOf(steps, b) {
    if (!b.repeat) return null;
    const from = steps.find((s) => s.from === Number(b.repeat.from));
    const to = b.repeat.to ? steps.find((s) => s.from === Number(b.repeat.to)) : steps[steps.length - 1];
    if (!from || !to || to.n <= from.n) throw bad('repeat needs from = the recorded step that opens one item of the list, and to = the last step done for that item (a later one).');
    if (from.do !== 'click' || !from.target || from.target.kind === 'text' || from.target.field) throw bad(`Step ${from.from} is not a click on a numbered item of a list, so there is no list to go through. Click the item by its number.`);
    const loud = steps.find((s) => s.n >= from.n && s.n <= to.n && s.sends);
    if (loud) throw bad(`Step ${loud.from} sends something. Doing that for every item of a list is not possible with a replay.`);
    return { from: from.n, to: to.n, max: Math.max(1, Math.min(50, Number(b.repeat.max) || 10)) };
  }

  function warningsFor(steps, inputs) {
    const w = [];
    if (!inputs.length) w.push('No inputs: this replay does exactly the same thing every time.');
    for (const s of steps) {
      if (s.do === 'spot') w.push(`Step ${s.n} clicks a spot on the screen, which moves when the page looks different. A click by name is safer.`);
      if (s.do === 'click' && s.target && !s.target.name) w.push(`Step ${s.n} clicks a control without a name; it is found by its place.`);
      if (s.sends && s.target && s.target.kind !== 'text' && s.target.of > 1) w.push(`Step ${s.n} sends with button ${s.target.nth + 1} of ${s.target.of} with the same name.`);
    }
    if (!steps.some((s) => s.do === 'read' || s.do === 'product')) w.push('Nothing is read in the recording, so the replay returns the text of the last page.');
    return w;
  }

  function save(owner, rec, b) {
    const old = b.replayId ? get(owner, b.replayId) : null;
    if (b.replayId && !old) throw bad('There is no replay with that id.', {}, 404);
    const { steps, inputs, columns, repeat } = build(rec, b, old);
    const name = String(b.name || (old && old.name) || '').trim().slice(0, 80);
    if (!name && !b.preview) throw bad('Give the replay a name.');
    const site = rec.app ? steps[0].pkg : siteOf(rec.steps.find((s) => s.n === steps[0].from).url);
    const r = {
      ...(old || {}), id: old ? old.id : `rp-${crypto.randomBytes(5).toString('hex')}`, owner, name,
      description: String(b.description || (old && old.description) || '').slice(0, 1000), site,
      sites: [...new Set([site, ...steps.map((s) => s.site)].filter(Boolean))],
      profile: rec.profile || '', device: rec.device || '', inputs, steps, columns, repeat, ...(rec.app ? { kind: 'app' } : {}),
      createdAt: old ? old.createdAt : new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString(),
      stats: { runs: 0, ok: 0, failed: 0, tested: [] }, sent: old ? old.sent || [] : [],
    };
    const out = { replay: r, warnings: warningsFor(steps, inputs) };
    if (b.preview) return out;
    const all = read();
    if (all.some((x) => x.owner === owner && x.id !== r.id && norm(x.name) === norm(name))) throw bad(`There is already a replay called "${name}". Pass its replayId to replace it, or choose another name.`, {}, 409);
    if (!old && all.filter((x) => x.owner === owner).length >= 200) throw bad('There are 200 replays already; delete some first.', {}, 409);
    write(old ? all.map((x) => (x.owner === owner && x.id === r.id ? r : x)) : [...all, r]);
    return out;
  }

  /** A new name or description from the Replays page; the steps stay as they are. */
  function rename(owner, id, b) {
    const name = b.name === undefined ? undefined : String(b.name).trim().slice(0, 80);
    if (name === '') throw bad('Give the replay a name.');
    if (name && mine(owner).some((x) => x.id !== id && norm(x.name) === norm(name))) throw bad(`There is already a replay called "${name}".`, {}, 409);
    const r = update(owner, id, (x) => { if (name) x.name = name; if (b.description !== undefined) x.description = String(b.description).slice(0, 1000); });
    if (!r) throw bad('There is no replay with that id.', {}, 404);
    return r;
  }

  const remove = (owner, id) => { const all = read(); const rest = all.filter((r) => !(r.owner === owner && r.id === id)); if (rest.length === all.length) return false; write(rest); return true; };

  function health(r) {
    const s = r.stats;
    if (!s.runs) return 'not run yet since it was saved';
    const other = s.tested.length > 1 ? `, with ${s.tested.length} different inputs` : '';
    return `worked ${s.ok} of ${s.runs} times${other}${s.lastFailed && (!s.lastOk || s.lastFailed.at > s.lastOk) ? (s.lastFailed.doubt ? `; the last run finished, with a doubt: ${s.lastFailed.why}` : `; the last run stopped at step ${s.lastFailed.step}: ${s.lastFailed.why}`) : ''}`;
  }
  const card = (r) => ({
    replayId: r.id, name: r.name, description: r.description, ...(r.kind === 'app' ? { app: r.steps[0].label || r.site, onPhone: r.device || true } : {}), site: r.site, ...(r.sites.length > 1 ? { sites: r.sites } : {}),
    inputs: r.inputs.map((i) => ({ name: i.name, example: i.example, ...(i.description ? { description: i.description } : {}), ...(i.optional ? { optional: true } : {}) })),
    steps: r.steps.length, ...((r.columns || []).length ? { returnsRows: r.columns } : {}), ...(r.repeat ? { forEachItem: `up to ${r.repeat.max}` } : {}), ...(r.schedule ? { schedule: sayWhen(r.schedule) } : {}), sends: r.steps.some((s) => s.sends), health: health(r), updatedAt: r.updatedAt,
  });
  function list(owner, { site, q } = {}) {
    const want = site ? (siteOf(/^https?:/.test(site) ? site : `https://${site}`)) : '';
    const words = norm(q).split(' ').filter(Boolean);
    return mine(owner).filter((r) => (!want || r.sites.includes(want) || r.sites.includes(site)) && words.every((w) => norm(`${r.name} ${r.description} ${r.site} ${r.inputs.map((i) => i.name).join(' ')}`).includes(w)))
      .sort((a, b) => (b.stats.lastOk || b.updatedAt).localeCompare(a.stats.lastOk || a.updatedAt));
  }
  return { list, get, save, rename, remove, update, card, health };
}

/** What will probably differ next time: what was typed, and the search words in an opened address. For the owner to tick, not to decide. */
function likelyInputs(steps) {
  const out = []; const taken = new Set();
  const add = (name, value) => {
    const v = String(value || '').replace(/\s+/g, ' ').trim();
    if (v.length < 2 || v.length > 2000 || /^\d{1,2}$/.test(v) || out.some((i) => norm(i.example) === norm(v))) return;
    let n = name; for (let k = 2; taken.has(n); k += 1) n = `${name}_${k}`;
    taken.add(n); out.push({ name: n, example: v });
  };
  for (const s of steps) {
    if (s.secret) continue;
    if (s.do === 'type' || s.do === 'keys') {
      const label = String((s.target && s.target.name) || '');
      add(MESSAGE.test(label) || String(s.text).length > 60 ? 'message' : /city|town|place|location|plaats|stad|miasto|lokalizacja|\bort\b/i.test(label) ? 'city' : 'search', s.text);
    }
    /* Google Maps and many others keep the search in the path: /maps/search/kapper+hilversum/ */
    if (s.do === 'open') try {
      const p = new URL(s.url).pathname; const m = p.match(/\/search\/([^/@]+)/i);
      if (m && (/[+%]/.test(m[1]) || /\/maps\/search\//i.test(p))) add('search', decodeURIComponent(m[1].replace(/\+/g, ' ')));
    } catch { /* not an address */ }
    if (s.do === 'open') try { for (const [k, v] of new URL(s.url).searchParams) if (/^(q|query|search|k|keyword|keywords|text|term|s|l|location|city|where|what)$/i.test(k)) add(/^(l|location|city|where)$/i.test(k) ? 'city' : 'search', v); } catch { /* not an address */ }
  }
  return out.slice(0, 8);
}

const inputKey = (values) => crypto.createHash('sha256').update(JSON.stringify(Object.keys(values).sort().map((k) => [k, norm(values[k])]))).digest('hex').slice(0, 24);

module.exports = { createStore, likelyInputs, blankText, blankUrl, fill, blanksIn, slug, sends, sendingName, say, lines, siteOf, inputKey, bad };
