'use strict';
/*
 * APP CONTROL — Ghost Browser drives the owner's OTHER Android apps, as the owner would (2026-12-02).
 *
 * The phone does the work: its accessibility service reads the screen of the app in front, taps, types,
 * scrolls and presses keys. It advertises the feature "app_control" only while that service runs, and it
 * keeps the owner's allow list (only apps on it can be touched) and a Stop button. This side only picks the
 * owner's phone, forwards one command over the device hub, turns the phone's refusals into words the owner
 * can act on, brakes a runaway loop (a generous rate limit per phone) and writes every action to the activity log —
 * WHAT was done, never what the screen said or what was typed.
 *
 * Device paths (the phone answers, JSON):  POST /v1/app/<op>, op in OPS below.
 * Server routes:                           POST /v1/apps/<op>  { device?: "<name>" | "device", ...args }
 *
 * Pure apart from the injected deviceHub / owners / log, so it is tested with a fake hub.
 */

const NONE = 'No phone with app control is connected: open Ghost Browser on your phone → Settings → Control apps, and switch it on.';

/* Which arguments each op forwards to the phone. Anything else is refused, so nothing unexpected reaches it. */
const KEYS = ['back', 'home', 'recents', 'notifications', 'quick_settings', 'enter'];
const DIRECTIONS = ['up', 'down', 'left', 'right'];
const int = (v, min, max) => Number.isInteger(v) && v >= min && (max === undefined || v <= max);
const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
/** The first [ok, words] pair that fails, as its words; true when all hold. */
const rules = (...pairs) => { for (const [ok, words] of pairs) if (!ok) return words; return true; };

const MODES = ['auto', 'split', 'float', 'full'];
const PRESETS = ['top-right', 'bottom-right', 'top-left', 'bottom-left', 'top', 'bottom'];
/* Where a floating window goes: a preset corner, or screen pixels (x, y, w, h). */
const placeRules = (a) => [
  [a.preset === undefined || PRESETS.includes(a.preset), `preset must be one of ${PRESETS.join(', ')}`],
  [['x', 'y'].every((k) => a[k] === undefined || int(a[k], 0, 20000)), 'x and y must be pixel positions'],
  [['w', 'h'].every((k) => a[k] === undefined || int(a[k], 50, 20000)), 'w and h must be pixel sizes'],
];

const OPS = {
  status: { args: [], timeoutMs: 20000, read: true },
  list: { args: ['query'], timeoutMs: 20000, read: true,
    check: (a) => rules([a.query === undefined || (typeof a.query === 'string' && a.query.length <= 100), 'query must be text of at most 100 characters']) },
  /* mode (app 1.05, 2026-12-03): next to the owner's own app instead of over it — split screen or a floating
     window locked to her touches; auto = her default (float, else split, else full). Split via the launcher's
     Overview takes a few seconds, hence the longer wait. */
  open: { args: ['pkg', 'label', 'mode', 'preset', 'x', 'y', 'w', 'h'], timeoutMs: 45000,
    check: (a) => rules(
      [(a.pkg !== undefined) !== (a.label !== undefined), 'Give pkg or label, not both'],
      [a.pkg === undefined || (str(a.pkg, 200) && /^[A-Za-z0-9_.]+$/.test(a.pkg)), 'pkg must be a package name like com.whatsapp'],
      [a.label === undefined || str(a.label, 100), 'label must be the app\'s name'],
      [a.mode === undefined || MODES.includes(a.mode), `mode must be one of ${MODES.join(', ')}`],
      ...placeRules(a)) },
  window: { args: ['preset', 'x', 'y', 'w', 'h'], timeoutMs: 30000, check: (a) => rules(...placeRules(a)) },
  read: { args: ['max'], timeoutMs: 20000, read: true,
    check: (a) => rules([a.max === undefined || int(a.max, 1, 1000), 'max must be a whole number from 1 to 1000']) },
  tap: { args: ['index', 'x', 'y', 'text', 'long'], timeoutMs: 25000,
    check: (a) => rules(
      [[a.index !== undefined, a.x !== undefined || a.y !== undefined, a.text !== undefined].filter(Boolean).length === 1, 'Give index (a number from app_read), or x and y, or text — one of them'],
      [a.index === undefined || int(a.index, 0, 5000), 'index must be an element number from app_read'],
      [(a.x === undefined && a.y === undefined) || (int(a.x, 0, 20000) && int(a.y, 0, 20000)), 'x and y must both be pixel positions'],
      [a.text === undefined || str(a.text, 200), 'text must be the visible text of the thing to tap'],
      [a.long === undefined || typeof a.long === 'boolean', 'long must be true or false']) },
  type: { args: ['index', 'text', 'submit', 'clear'], timeoutMs: 25000,
    check: (a) => rules(
      [int(a.index, 0, 5000), 'index must be a field number from app_read'],
      [typeof a.text === 'string' && a.text.length <= 5000, 'text must be at most 5000 characters'],
      [a.submit === undefined || typeof a.submit === 'boolean', 'submit must be true or false'],
      [a.clear === undefined || typeof a.clear === 'boolean', 'clear must be true or false']) },
  scroll: { args: ['direction', 'index'], timeoutMs: 20000,
    check: (a) => rules(
      [DIRECTIONS.includes(a.direction), `direction must be one of ${DIRECTIONS.join(', ')}`],
      [a.index === undefined || int(a.index, 0, 5000), 'index must be an element number from app_read']) },
  swipe: { args: ['x1', 'y1', 'x2', 'y2', 'ms'], timeoutMs: 20000,
    check: (a) => rules(
      [['x1', 'y1', 'x2', 'y2'].every((k) => int(a[k], 0, 20000)), 'x1, y1, x2 and y2 must be pixel positions'],
      [a.ms === undefined || int(a.ms, 50, 5000), 'ms must be from 50 to 5000']) },
  key: { args: ['key'], timeoutMs: 20000,
    check: (a) => rules([KEYS.includes(a.key), `key must be one of ${KEYS.join(', ')}`]) },
  screenshot: { args: [], timeoutMs: 30000, read: true },
  wait: { args: ['text', 'timeoutMs'], read: true,
    timeoutMs: (a) => (a.timeoutMs || 15000) + 5000,
    check: (a) => rules(
      [str(a.text, 200), 'text must be the text to wait for'],
      [a.timeoutMs === undefined || int(a.timeoutMs, 500, 60000), 'timeoutMs must be from 500 to 60000']) },
};

/* A brake for a runaway loop, not a rule about what may be done (owner 2026-12-02: no restrictions): calls a second per phone. */
const RATE = { action: 10, read: 10 };

/** The phone's answer out of the hub's envelopes ({id, result:{deviceId,id,result}}, a JSON string ...). */
function unwrapAnswer(r) {
  let v = r;
  for (let i = 0; i < 5; i += 1) {
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { return { text: v }; } continue; }
    if (v && typeof v === 'object' && !Array.isArray(v) && 'result' in v && typeof v.error !== 'string' && Object.keys(v).length <= 4) { v = v.result; continue; }
    break;
  }
  return v && typeof v === 'object' ? v : { value: v };
}

/** A refusal from the phone in words the owner (or Claude, for the owner) can act on. */
function refusalWords(answer, phone) {
  const app = answer.label || answer.pkg || 'That app';
  if (answer.notAllowed) return { status: 403, error: `${app} is not on the allow list: the owner adds it in Ghost Browser → Control apps.` };
  if (answer.disabled) return { status: 409, error: `App control is switched off on ${phone}: the owner switches it on in Ghost Browser → Settings → Control apps.` };
  if (answer.stopped) return { status: 409, error: `The owner pressed Stop on ${phone}. App control stays stopped until the owner starts it again in Ghost Browser → Control apps.` };
  if (answer.locked) return { status: 409, error: `${phone} is locked: the owner unlocks it, then try again.` };
  if (answer.secure) return { status: 422, error: 'This app does not allow screenshots of its window (a secure screen, e.g. banking or protected video): use app_read for what it shows.' };
  if (answer.unsupported) return { status: 422, error: `${phone} cannot take a screenshot of other apps (Android 11 or newer is needed): use app_read for what it shows.` };
  /* No longer part of the contract (owner 2026-12-02: no never-list, no on-phone confirmation); tolerated if an older app says it. */
  if (answer.declined) return { status: 403, error: 'The owner declined this on the phone.' };
  if (answer.blocked) return { status: 403, error: `${app} cannot be controlled.` };
  return { status: 422, error: String(answer.error) };
}

function createAppControl({ deviceHub, owners = () => [], log = console, now = () => Date.now(), rate = RATE }) {
  const recent = new Map();   // deviceId -> [timestamps of calls in the last second], per class

  /* The owner's online phones (the caller's own, or the install's when every online device belongs to one person, like pickDeviceFor). */
  function phonesOf(req) {
    const who = owners(req).filter(Boolean);
    const all = (deviceHub.deviceList() || []).filter((d) => d.online);
    let mine = all.filter((d) => who.includes(d.owner));
    if (!mine.length && new Set(all.map((d) => d.owner)).size === 1) mine = all;
    return mine;
  }
  const hasAppControl = (d) => !!(d.caps && Array.isArray(d.caps.features) && d.caps.features.includes('app_control'));

  /** Which phone runs it: by name, or the first with app control (an Android phone before anything else). */
  function pickPhone(req, name) {
    const mine = phonesOf(req);
    const wanted = String(name || '').trim();
    if (wanted && wanted.toLowerCase() !== 'device') {
      const d = mine.find((x) => String(x.name).toLowerCase() === wanted.toLowerCase());
      if (!d) return { status: 404, error: `No online device called "${wanted}" (online: ${mine.map((x) => x.name).join(', ') || 'none'}).` };
      if (!hasAppControl(d)) return { status: 409, error: `${d.name} is online but app control is off there: on the phone open Ghost Browser → Settings → Control apps, and switch it on.` };
      return { device: d };
    }
    const able = mine.filter(hasAppControl);
    const d = able.find((x) => x.caps.platform === 'android') || able[0];
    if (!d) return { status: 404, error: NONE };
    return { device: d };
  }

  function tooFast(deviceId, kind) {
    const key = `${deviceId}|${kind}`;
    const t = now();
    const list = (recent.get(key) || []).filter((x) => t - x < 1000);
    if (list.length >= rate[kind]) { recent.set(key, list); return true; }
    list.push(t); recent.set(key, list);
    return false;
  }

  /* What the activity log says: the op and its target, never screen text or typed text. */
  function describe(op, a) {
    switch (op) {
      case 'open': return `open ${a.pkg || 'an app by its name'}`;
      case 'tap': return `${a.long ? 'long tap' : 'tap'} ${a.index !== undefined ? `#${a.index}` : a.text !== undefined ? 'by text' : 'at a spot'}`;
      case 'type': return `type into #${a.index}${a.submit ? ' and submit' : ''}`;
      case 'scroll': return `scroll ${a.direction}${a.index !== undefined ? ` in #${a.index}` : ''}`;
      case 'swipe': return 'swipe';
      case 'key': return `key ${a.key}`;
      default: return op;
    }
  }

  /** One call: returns { status, body }. Never throws. */
  async function run(req, op, input) {
    const spec = OPS[op];
    if (!spec) return { status: 404, body: { error: `Unknown app operation "${op}" (one of ${Object.keys(OPS).join(', ')}).` } };
    const b = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const { device: deviceName, ...args } = b;
    const extra = Object.keys(args).filter((k) => !spec.args.includes(k));
    if (extra.length) return { status: 400, body: { error: `${op} does not take ${extra.join(', ')}.` } };
    if (deviceName !== undefined && typeof deviceName !== 'string') return { status: 400, body: { error: 'device must be a device name' } };
    if (spec.check) { const ok = spec.check(args); if (ok !== true) return { status: 400, body: { error: ok } }; }

    const pick = pickPhone(req, deviceName);
    if (!pick.device) return { status: pick.status, body: { error: pick.error } };
    const d = pick.device;
    if (tooFast(d.deviceId, spec.read ? 'read' : 'action')) {
      return { status: 429, body: { error: `Too fast: more than ${spec.read ? rate.read : rate.action} ${spec.read ? 'reads' : 'actions'} a second on one phone looks like a loop. Wait a moment, then go on.`, device: d.name } };
    }
    const what = describe(op, args);
    const timeoutMs = typeof spec.timeoutMs === 'function' ? spec.timeoutMs(args) : spec.timeoutMs;
    let answer;
    try {
      const got = await deviceHub.runCommand(d.deviceId, { method: 'POST', path: `/v1/app/${op}`, body: args }, timeoutMs);
      answer = unwrapAnswer(got);
    } catch (e) {
      const late = /in time/.test(String(e.message));
      note(d, `${what} → ${late ? 'no answer' : 'unreachable'}`);
      return { status: late ? 504 : 503, body: { device: d.name, error: late
        ? `${d.name} did not answer within ${Math.round(timeoutMs / 1000)} s. The phone may be asleep or out of reach; the owner opens Ghost Browser on it, then try again.`
        : `${d.name} could not be reached (${e.message}).` } };
    }
    if (typeof answer.error === 'string') {
      const r = refusalWords(answer, d.name);
      const flags = Object.fromEntries(['notAllowed', 'disabled', 'stopped', 'locked', 'secure', 'unsupported', 'declined', 'blocked', 'pkg', 'label'].filter((k) => answer[k] !== undefined).map((k) => [k, answer[k]]));
      note(d, `${what} → refused (${Object.keys(flags).filter((k) => flags[k] === true).join(', ') || 'error'})`);
      return { status: r.status, body: { error: r.error, ...(r.error !== answer.error ? { phone: answer.error } : {}), ...flags, device: d.name } };
    }
    if (!spec.read || op === 'wait') note(d, `${what} → ${op === 'wait' ? (answer.found ? 'found' : 'not found') : 'ok'}${op === 'open' && answer.pkg ? ` (${answer.pkg})` : ''}`);
    return { status: 200, body: { ...answer, device: d.name } };
  }

  function note(d, line) {
    const text = `[apps] ${d.name}: ${line}`;
    try { (log.info || log.log).call(log, text); } catch (_) { /* logging never fails a call */ }
    try { if (deviceHub.note) deviceHub.note(d.deviceId, text); } catch (_) { /* nor does the device's own log */ }
  }

  return { run, pickPhone, OPS };
}

/** POST /v1/apps/:op behind `authed`; the device answer comes back as JSON with the status above. */
function mountAppControl(app, authed, opts) {
  const ctl = createAppControl(opts);
  app.post('/v1/apps/:op', authed, async (req, res) => {
    const out = await ctl.run(req, String(req.params.op), req.body);
    res.status(out.status).json(out.body);
  });
  return ctl;
}

module.exports = { createAppControl, mountAppControl, unwrapAnswer, refusalWords, OPS, RATE, NONE };
