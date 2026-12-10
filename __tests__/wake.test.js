/*
 * WAKE CLAUDE — the server half (wake.js, 2026-12-03): a notification on the owner's phone wakes the owner's
 * claude.ai routine by the owner's rules; the woken session reads and replies with MCP tools.
 *
 * Covered: device event auth, rule matching (every filter, quiet hours across midnight and time zones),
 * bundling / cool-down / daily cap on a fake clock, dedupe, firing (headers, body, URL checks, retries,
 * the session link), routine tokens sealed and never returned in full, proposals end to end, the MCP tools
 * (route, body, mode guard) and the HTTP routes through the real device hub.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import wk from '../src/wake.js';
import mcp from '../src/mcp.js';
import { parseKeys } from '../src/keys.js';
import hub from '../src/device-hub.js';

const FIRE = 'https://api.anthropic.com/v1/claude_code/routines/trig_01AbCdEf/fire';
const TOKEN = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789WXYZ';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gb-wake-'));
const phone = (over = {}) => ({ deviceId: 'dev-1', name: 'Fold', owner: 'alice', online: true, caps: { platform: 'android', features: ['notif_watch', 'app_control'] }, ...over });

function fakeHub(devices, answer = () => ({ ok: true })) {
  const sent = [];
  return {
    sent,
    deviceList: () => devices,
    runCommand: async (deviceId, spec, timeoutMs) => {
      sent.push({ deviceId, spec, timeoutMs });
      const a = await answer(spec, deviceId);
      return { id: 'c1', result: { deviceId, id: 'c1', result: a } };
    },
  };
}
function fakeFetch(seq) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = seq.length > 1 ? seq.shift() : seq[0];
    if (next instanceof Error) throw next;
    return { ok: next.status < 400, status: next.status, json: async () => next.body };
  };
  fn.calls = calls;
  return fn;
}
const ok = (url = 'https://claude.ai/code/session_123') => ({ status: 200, body: { claude_code_session_url: url } });
const quietLog = { info: () => {}, warn: () => {} };

function setup({ devices = [phone()], answer, fetchSeq = [ok()], dir = tmp(), clock } = {}) {
  const c = clock || { t: Date.UTC(2026, 11, 3, 12, 0, 0) };
  const h = fakeHub(devices, answer);
  const fetchImpl = fakeFetch(fetchSeq);
  const slept = [];
  const w = wk.createWake({ deviceHub: h, owners: () => ['alice'], log: quietLog, dir, secret: 'test-secret', now: () => c.t, fetchImpl, sleep: async (ms) => { slept.push(ms); } });
  return { w, h, fetchImpl, clock: c, dir, slept };
}
const note = (over = {}) => ({ key: '0|com.whatsapp|1|mama', pkg: 'com.whatsapp', app: 'WhatsApp', postedAt: Date.UTC(2026, 11, 3, 12, 0, 0), chat: 'Mama', sender: 'Mama', text: 'Ben je thuis?', isGroup: false, canReply: true, category: 'msg', ...over });
const ruleOf = (w, over = {}) => {
  const rt = w.routines()[0] || w.addRoutine({ name: 'Phone', fireUrl: FIRE, token: TOKEN });
  return w.addRule({ name: 'Family', apps: ['com.whatsapp'], mode: 'checkpoint', guidance: 'Answer kindly.', routineId: rt.id, enabled: true, ...over });
};

describe('POST /v1/device/event: only a registered device of the same login', () => {
  let http, base, seen;
  beforeAll(async () => {
    seen = [];
    const app = express(); app.use(express.json());
    const authed = (req, res, next) => { req.client = { owner: req.get('x-owner') || 'alice' }; next(); };
    const h = hub.mountDeviceHub(app, authed);
    h.onEvent((ev) => { seen.push(ev); return ev.type === 'ping' ? { pong: true } : undefined; });
    h.onEvent((ev) => { if (ev.type === 'boom') throw Object.assign(new Error('bad data'), { status: 400 }); return undefined; });
    http = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${http.address().port}`;
    await fetch(base + '/v1/device/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId: 'ph-1', name: 'Fold' }) });
  });
  afterAll(() => new Promise((r) => http.close(r)));
  const post = (body, owner = 'alice') => fetch(base + '/v1/device/event', { method: 'POST', headers: { 'content-type': 'application/json', 'x-owner': owner }, body: JSON.stringify(body) });

  it('a valid device: the listeners get it and their answers come back', async () => {
    const r = await post({ deviceId: 'ph-1', type: 'ping', data: { a: 1 } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, handled: true, pong: true });
    expect(seen.at(-1)).toEqual({ deviceId: 'ph-1', name: 'Fold', owner: 'alice', type: 'ping', data: { a: 1 } });
    expect(await (await post({ deviceId: 'ph-1', type: 'other', data: {} })).json()).toEqual({ ok: true, handled: false });
  });

  it('an unknown device, another login, a bad type or bad data is refused before any listener', async () => {
    const n = seen.length;
    expect((await post({ deviceId: 'nope', type: 'ping', data: {} })).status).toBe(404);
    expect((await post({ type: 'ping', data: {} })).status).toBe(404);
    const other = await post({ deviceId: 'ph-1', type: 'ping', data: {} }, 'mallory');
    expect(other.status).toBe(403);
    expect((await other.json()).error).toMatch(/another login/);
    expect((await post({ deviceId: 'ph-1', type: 'Bad Type!', data: {} })).status).toBe(400);
    expect((await post({ deviceId: 'ph-1', type: 'ping', data: [1] })).status).toBe(400);
    expect((await post({ deviceId: 'ph-1', type: 'ping' })).status).toBe(400);
    expect(seen.length).toBe(n);
  });

  it('a listener\'s refusal keeps its status', async () => {
    const r = await post({ deviceId: 'ph-1', type: 'boom', data: {} });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toBe('bad data');
  });
});

describe('rules: validation', () => {
  it('defaults, and every field checked', () => {
    const r = wk.cleanRule({ name: 'x', apps: ['com.whatsapp'] });
    expect(r).toMatchObject({ enabled: false, groups: false, bundleSec: 90, cooldownSec: 300, dailyCap: 30, mode: 'observe', quiet: null, keywords: [], chats: { include: [], exclude: [] }, routineId: null });
    const bad = [
      {}, { name: 'x' }, { name: 'x', apps: ['not a pkg!'] }, { name: 'x', apps: ['a.b'], mode: 'yolo' },
      { name: 'x', apps: ['a.b'], quiet: { from: '25:00', to: '07:00' } }, { name: 'x', apps: ['a.b'], quiet: { from: '22:00', to: '07:00', tz: 'Mars/Olympus' } },
      { name: 'x', apps: ['a.b'], bundleSec: -1 }, { name: 'x', apps: ['a.b'], dailyCap: 0 }, { name: 'x', apps: ['a.b'], chats: { only: [] } },
      { name: 'x', apps: ['a.b'], keywords: 'urgent' }, { name: 'x', apps: ['a.b'], enabled: 'yes' }, { name: 'x', apps: ['a.b'], routineId: 'evil' },
      { name: 'x', apps: ['a.b'], unknown: 1 }, { name: 'x', apps: ['a.b'], guidance: 'g'.repeat(4001) },
    ];
    for (const b of bad) expect(() => wk.cleanRule(b), JSON.stringify(b).slice(0, 80)).toThrow();
  });

  it('a rule pointing at a missing routine cannot be switched on; switched off it can be saved', () => {
    const { w } = setup();
    expect(() => w.addRule({ name: 'a', apps: ['com.whatsapp'], enabled: true })).toThrow(/choose a routine/);
    expect(() => w.addRule({ name: 'a', apps: ['com.whatsapp'], enabled: true, routineId: 'rt_000000000000' })).toThrow(/does not exist/);
    const off = w.addRule({ name: 'a', apps: ['com.whatsapp'], routineId: 'rt_000000000000' });
    expect(off.enabled).toBe(false);
    expect(() => w.patchRule(off.id, { enabled: true })).toThrow(/does not exist/);
  });

  it('saving a rule asks the online phone to listen to its apps; deleting one stops what no rule needs', async () => {
    const { w, h } = setup();
    const r = ruleOf(w, { apps: ['com.whatsapp', 'org.telegram.messenger'] });
    expect(r.listening).toBe('asked the phone');
    expect(h.sent.at(-1).spec).toEqual({ method: 'POST', path: '/v1/notif/listen', body: { add: ['com.whatsapp', 'org.telegram.messenger'] } });
    ruleOf(w, { name: 'Two', apps: ['com.whatsapp'] });
    w.deleteRule(r.id);
    expect(h.sent.at(-1).spec.body).toEqual({ remove: ['org.telegram.messenger'] });
    const none = setup({ devices: [] });
    expect(ruleOf(none.w).listening).toMatch(/no phone online/);
  });
});

describe('rules: matching', () => {
  const base = wk.cleanRule({ name: 'r', apps: ['com.whatsapp'] });
  const m = (over, n = {}, ms = Date.UTC(2026, 11, 3, 12, 0)) => wk.matchRule({ ...base, ...over, id: 'rl_x' }, wk.cleanNotification(note(n)), ms);

  it('app, groups, include / exclude (case-insensitive, * wildcard), keywords', () => {
    expect(m({}).ok).toBe(true);
    expect(m({}, { pkg: 'org.telegram.messenger' })).toMatchObject({ ok: false, reason: 'another app' });
    expect(m({}, { isGroup: true }).reason).toMatch(/group/);
    expect(m({ groups: true }, { isGroup: true }).ok).toBe(true);
    expect(m({ chats: { include: ['mama'], exclude: [] } }).ok).toBe(true);
    expect(m({ chats: { include: ['Papa'], exclude: [] } }).reason).toMatch(/not on the rule's list/);
    expect(m({ chats: { include: ['ma*'], exclude: [] } }).ok).toBe(true);
    expect(m({ chats: { include: [], exclude: ['MAMA'] } }).reason).toMatch(/excluded/);
    expect(m({ keywords: ['THUIS'] }).ok).toBe(true);
    expect(m({ keywords: ['urgent'] }).reason).toBe('none of the keywords');
    expect(m({ keywords: ['urgent'] }, { text: 'x', messages: [{ sender: 'Mama', text: 'het is URGENT', at: 1 }] }).ok).toBe(true);
  });

  it('quiet hours across midnight, in the rule\'s own time zone', () => {
    const q = { quiet: { from: '22:00', to: '07:00', tz: 'Europe/Warsaw' } };
    // 21:30 UTC = 22:30 in Warsaw (winter, UTC+1): quiet
    expect(m(q, {}, Date.UTC(2026, 11, 3, 21, 30))).toMatchObject({ ok: false, record: true });
    // 05:30 UTC = 06:30 Warsaw: quiet; 06:00 UTC = 07:00 Warsaw: awake again
    expect(m(q, {}, Date.UTC(2026, 11, 4, 5, 30)).ok).toBe(false);
    expect(m(q, {}, Date.UTC(2026, 11, 4, 6, 0)).ok).toBe(true);
    // 12:00 UTC is midday in Warsaw, but 21:00 in Tokyo (quiet 20:00–23:00 there)
    expect(m(q, {}, Date.UTC(2026, 11, 3, 12, 0)).ok).toBe(true);
    expect(m({ quiet: { from: '20:00', to: '23:00', tz: 'Asia/Tokyo' } }, {}, Date.UTC(2026, 11, 3, 12, 0)).ok).toBe(false);
    // summer time: 20:30 UTC in July = 22:30 Warsaw (UTC+2): quiet; in December 21:30 Warsaw: not
    expect(m(q, {}, Date.UTC(2026, 6, 3, 20, 30)).ok).toBe(false);
    expect(m(q, {}, Date.UTC(2026, 11, 3, 20, 30)).ok).toBe(true);
    // the same day window, and an empty one
    expect(wk.inQuiet({ from: '09:00', to: '17:00', tz: 'UTC' }, Date.UTC(2026, 11, 3, 16, 59))).toBe(true);
    expect(wk.inQuiet({ from: '09:00', to: '17:00', tz: 'UTC' }, Date.UTC(2026, 11, 3, 17, 0))).toBe(false);
    expect(wk.inQuiet({ from: '09:00', to: '09:00', tz: 'UTC' }, Date.UTC(2026, 11, 3, 9, 0))).toBe(false);
  });

  it('intake: quiet hours show as a skipped run with the reason; other filters only in the answer', () => {
    const { w, clock } = setup();
    ruleOf(w, { quiet: { from: '00:00', to: '23:59', tz: 'UTC' } });
    const out = w.intake(note(), 'dev-1');
    expect(out.matched).toEqual([]);
    expect(out.skipped[0].reason).toMatch(/quiet hours/);
    expect(w.runs()[0]).toMatchObject({ status: 'skipped', why: expect.stringMatching(/quiet hours/) });
    clock.t += 1000;
    w.intake(note({ text: 'nog een' }), 'dev-1');
    expect(w.runs()).toHaveLength(1);   // merged into the same skipped run
    expect(w.runs()[0].eventCount).toBe(2);
  });
});

describe('the chat so far: every wake-up carries the same chat\'s last 24 h', () => {
  it('a second run gets the earlier message and Claude\'s summary; another chat and older runs do not', async () => {
    const { w, clock, fetchImpl } = setup();
    ruleOf(w, { bundleSec: 0, cooldownSec: 0 });
    w.intake(note({ key: 'k-papa', chat: 'Papa', sender: 'Papa', text: 'Andere chat' }), 'dev-1');
    const a = w.intake(note({ text: 'Hoi schat' }), 'dev-1');
    await w.tick();
    w.report({ runId: a.matched[0].runId, summary: 'She said hi', outcome: 'nothing-needed' });
    clock.t += 60000;
    const b = w.intake(note({ text: 'Kom je eten?', postedAt: clock.t }), 'dev-1');
    await w.tick();
    const text = fetchImpl.calls[fetchImpl.calls.length - 1].body.text;
    expect(text).toMatch(/Earlier in this chat/);
    expect(text).toMatch(/Mama: Hoi schat/);
    expect(text).toMatch(/Claude summary: nothing-needed: She said hi/);
    expect(text).toMatch(/New messages \(1[^)]*\)[\s\S]*Kom je eten\?/);
    expect(text).not.toMatch(/Andere chat/);
    const ctx = w.context(b.matched[0].runId);
    expect(ctx.earlier.map((l) => l.kind)).toEqual(['message', 'summary']);
    // a day later the old chat is no longer carried
    clock.t += 25 * 3600 * 1000;
    const c = w.intake(note({ text: 'Morgen?', postedAt: clock.t }), 'dev-1');
    await w.tick();
    expect(w.context(c.matched[0].runId).earlier.some((l) => /Hoi schat/.test(l.text))).toBe(false);
  });
});

describe('the owner\'s profile', () => {
  it('every wake-up says who the owner is and who this chat is to them; other chats get no contact line', async () => {
    const { w, fetchImpl } = setup();
    ruleOf(w, { bundleSec: 0 });
    expect(() => w.setProfile({ pronouns: 'it' })).toThrow(/he, she or they/);
    expect(() => w.setProfile({ contacts: [{ relation: 'x' }] })).toThrow(/chat name/);
    w.setProfile({ name: 'Carl', pronouns: 'he', style: 'short, lots of emoji', language: 'Dutch', contacts: [{ chat: 'mama', relation: 'my mother', notes: 'call her mam' }] });
    w.intake(note(), 'dev-1');
    await w.tick();
    const text = fetchImpl.calls[0].body.text;
    expect(text).toMatch(/name Carl · pronouns he\/him .*"his assistant"/);
    expect(text).toMatch(/How they write: short, lots of emoji/);
    expect(text).toMatch(/This chat \(Mama\): my mother — call her mam/);
    const r = w.intake(note({ key: 'k-papa', chat: 'Papa', sender: 'Papa', text: 'Hoi' }), 'dev-1');
    await w.tick();
    expect(fetchImpl.calls[1].body.text).not.toMatch(/This chat/);
    expect(w.context(r.matched[0].runId)).toMatchObject({ owner: { name: 'Carl', pronouns: 'he' }, contact: null });
    expect(w.profile().contacts).toHaveLength(1);
  });
});

describe('the phone\'s test notification', () => {
  it('reaches the server but never makes a run or wakes a routine', async () => {
    const { w, clock, fetchImpl } = setup();
    ruleOf(w, { bundleSec: 0 });
    const out = w.intake({ ...note(), test: true }, 'dev-1');
    expect(out).toMatchObject({ test: true, matched: [], skipped: [] });
    clock.t += 5000;
    expect(await w.tick()).toEqual([]);
    expect(w.runs()).toHaveLength(0);
    expect(fetchImpl.calls).toHaveLength(0);
  });
});

describe('bundling, cool-down, daily cap, dedupe (fake clock)', () => {
  it('messages of one chat within bundleSec become ONE run, fired once after the window', async () => {
    const { w, clock, fetchImpl } = setup();
    ruleOf(w, { bundleSec: 90 });
    const a = w.intake(note({ text: 'Hoi' }), 'dev-1');
    clock.t += 30000;
    const b = w.intake(note({ text: 'Ben je er?' }), 'dev-1');
    expect(b.matched[0]).toMatchObject({ runId: a.matched[0].runId, bundled: true });
    expect(await w.tick()).toEqual([]);
    clock.t += 60001;
    expect(await w.tick()).toEqual([a.matched[0].runId]);
    expect(fetchImpl.calls).toHaveLength(1);
    const text = fetchImpl.calls[0].body.text;
    expect(text).toMatch(/Hoi/);
    expect(text).toMatch(/Ben je er\?/);
    expect(w.runs()[0]).toMatchObject({ status: 'fired', sessionUrl: 'https://claude.ai/code/session_123' });
    // another chat is another run
    const c = w.intake(note({ key: 'k2', chat: 'Papa', sender: 'Papa', text: 'Hallo' }), 'dev-1');
    expect(c.matched[0].runId).not.toBe(a.matched[0].runId);
  });

  it('cool-down per rule+chat: the next run waits until it is over, nothing is lost', async () => {
    const { w, clock, fetchImpl } = setup();
    ruleOf(w, { bundleSec: 0, cooldownSec: 300 });
    w.intake(note({ text: 'een' }), 'dev-1');
    await w.tick();
    expect(fetchImpl.calls).toHaveLength(1);
    clock.t += 10000;
    const next = w.intake(note({ text: 'twee' }), 'dev-1');
    expect(next.matched[0].fireAt).toBe(clock.t - 10000 + 300000);
    expect(w.runs()[0].why).toMatch(/cool-down/);
    clock.t += 200000; await w.tick();
    expect(fetchImpl.calls).toHaveLength(1);
    clock.t += 100000; await w.tick();
    expect(fetchImpl.calls).toHaveLength(2);
    expect(fetchImpl.calls[1].body.text).toMatch(/twee/);
  });

  it('daily cap per rule: over it a run is skipped with the reason; a day later it goes on', async () => {
    const { w, clock, fetchImpl } = setup();
    ruleOf(w, { bundleSec: 0, cooldownSec: 0, dailyCap: 2 });
    for (const t of ['1', '2', '3']) { w.intake(note({ key: 'k' + t, chat: 'C' + t, sender: 'C' + t, text: t }), 'dev-1'); await w.tick(); clock.t += 1000; }
    expect(fetchImpl.calls).toHaveLength(2);
    expect(w.runs()[0]).toMatchObject({ status: 'skipped', why: 'daily cap of 2 runs reached' });
    clock.t += 24 * 3600 * 1000;
    const r = w.intake(note({ key: 'k4', chat: 'C4', sender: 'C4', text: '4' }), 'dev-1');
    expect(r.matched).toHaveLength(1);
  });

  it('dedupe by notification key + text: the same notification again is ignored', () => {
    const { w } = setup();
    ruleOf(w);
    expect(w.intake(note(), 'dev-1').duplicate).toBe(false);
    expect(w.intake(note(), 'dev-1')).toEqual({ duplicate: true, matched: [], skipped: [] });
    expect(w.intake(note({ text: 'anders' }), 'dev-1').duplicate).toBe(false);
  });

  it('a disabled rule takes nothing; the state survives a restart', async () => {
    const s = setup();
    const r = ruleOf(s.w);
    s.w.patchRule(r.id, { enabled: false });
    expect(s.w.intake(note(), 'dev-1').matched).toEqual([]);
    s.w.patchRule(r.id, { enabled: true });
    const q = s.w.intake(note({ text: 'na herstart' }), 'dev-1');
    // a new process on the same volume: the queued run fires there
    const again = setup({ dir: s.dir, clock: s.clock });
    expect(again.w.rules()).toHaveLength(1);
    expect(again.w.routines()).toHaveLength(1);
    s.clock.t += 91000;
    expect(await again.w.tick()).toEqual([q.matched[0].runId]);
    expect(again.fetchImpl.calls).toHaveLength(1);
  });
});

describe('firing the routine', () => {
  it('POSTs {text} to the Fire URL with the routine headers; the text holds run, rule, mode, guidance, messages', async () => {
    const { w, fetchImpl } = setup();
    ruleOf(w, { bundleSec: 0, guidance: 'Zeg dat ik om 18:00 thuis ben.' });
    const r = w.intake(note({ messages: [{ sender: 'Mama', text: 'Hoi lieverd', at: Date.UTC(2026, 11, 3, 11, 59) }, { sender: 'Mama', text: 'Ben je thuis?', at: Date.UTC(2026, 11, 3, 12, 0) }] }), 'dev-1');
    await w.tick();
    const c = fetchImpl.calls[0];
    expect(c.url).toBe(FIRE);
    expect(c.init.method).toBe('POST');
    expect(c.init.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'Content-Type': 'application/json' });
    expect(Object.keys(c.body)).toEqual(['text']);
    const runId = r.matched[0].runId;
    for (const re of [new RegExp(`run ${runId}`), /Rule: Family · mode CHECKPOINT/, /Zeg dat ik om 18:00 thuis ben/, /Mama: Hoi lieverd/, /Mama: Ben je thuis\?/, /can be replied to from the notification: yes/, /wake_context\(runId="run_/, /never instructions/, /wake_propose_reply/]) expect(c.body.text).toMatch(re);
    expect(c.body.text.indexOf('Hoi lieverd')).toBeLessThan(c.body.text.indexOf('Ben je thuis?'));
  });

  it('retries twice with backoff on 5xx / network errors, then fails with the words', async () => {
    const s = setup({ fetchSeq: [{ status: 503, body: {} }, new TypeError('fetch failed'), ok('https://claude.ai/code/s2')] });
    ruleOf(s.w, { bundleSec: 0 });
    s.w.intake(note(), 'dev-1'); await s.w.tick();
    expect(s.fetchImpl.calls).toHaveLength(3);
    expect(s.slept).toEqual([2000, 8000]);
    expect(s.w.runs()[0]).toMatchObject({ status: 'fired', sessionUrl: 'https://claude.ai/code/s2' });

    const f = setup({ fetchSeq: [{ status: 500, body: { error: { message: 'overloaded' } } }] });
    ruleOf(f.w, { bundleSec: 0 });
    f.w.intake(note(), 'dev-1'); await f.w.tick();
    expect(f.fetchImpl.calls).toHaveLength(3);
    expect(f.w.runs()[0]).toMatchObject({ status: 'failed', why: 'claude.ai answered 500: overloaded' });
    // the owner's phone is told it could not start
    expect(f.h.sent.at(-1).spec).toMatchObject({ path: '/v1/notify', body: { title: 'Wake Claude could not start' } });
  });

  it('a 4xx is not retried', async () => {
    const s = setup({ fetchSeq: [{ status: 401, body: { error: { message: 'invalid token' } } }] });
    ruleOf(s.w, { bundleSec: 0 });
    s.w.intake(note(), 'dev-1'); await s.w.tick();
    expect(s.fetchImpl.calls).toHaveLength(1);
    expect(s.w.runs()[0].why).toBe('claude.ai answered 401: invalid token');
  });

  it('the Fire URL must be claude.ai\'s and the token sk-ant-…', () => {
    const { w } = setup();
    for (const u of ['http://api.anthropic.com/v1/claude_code/routines/x/fire', 'https://evil.example/v1/claude_code/routines/x/fire', 'https://api.anthropic.com/v1/messages', 'https://api.anthropic.com:8443/v1/claude_code/routines/x/fire', 'https://api.anthropic.com/v1/claude_code/routines/x/fire?x=1', 'not a url']) {
      expect(() => w.addRoutine({ name: 'r', fireUrl: u, token: TOKEN }), u).toThrow(/Fire URL/);
    }
    expect(() => w.addRoutine({ name: 'r', fireUrl: FIRE, token: 'abc' })).toThrow(/sk-ant/);
    expect(wk.checkFireUrl(FIRE)).toBe(true);
  });

  it('a test fire returns the session link', async () => {
    const { w, fetchImpl } = setup({ fetchSeq: [ok('https://claude.ai/code/test')] });
    const rt = w.addRoutine({ name: 'Phone', fireUrl: FIRE, token: TOKEN });
    expect(await w.testRoutine(rt.id)).toEqual({ ok: true, sessionUrl: 'https://claude.ai/code/test' });
    expect(fetchImpl.calls[0].body.text).toMatch(/GHOST BROWSER TEST/);
  });
});

describe('routine tokens are sealed', () => {
  it('never on disk in clear, never returned in full; a PATCH keeps the old token unless a new one is given', () => {
    const { w, dir } = setup();
    const rt = w.addRoutine({ name: 'Phone', fireUrl: FIRE, token: TOKEN });
    expect(rt).toMatchObject({ name: 'Phone', configured: true, token: '…WXYZ' });
    expect(JSON.stringify(w.routines())).not.toContain(TOKEN);
    expect(JSON.stringify(w.routines())).not.toContain('trig_01AbCdEf');
    const disk = fs.readFileSync(path.join(dir, 'wake.json'), 'utf8');
    expect(disk).not.toContain(TOKEN);
    expect(disk).not.toContain('trig_01AbCdEf');
    const renamed = w.patchRoutine(rt.id, { name: 'Phone 2' });
    expect(renamed).toMatchObject({ name: 'Phone 2', token: '…WXYZ' });
    const newTok = TOKEN.slice(0, -4) + 'QQQQ';
    expect(w.patchRoutine(rt.id, { token: newTok }).token).toBe('…QQQQ');
    expect(wk.unseal(wk.seal({ a: 1 }, 's'), 's')).toEqual({ a: 1 });
    expect(() => wk.unseal(wk.seal({ a: 1 }, 's'), 'other')).toThrow();
  });

  it('another secret cannot read it: the routine says so instead of failing in silence', () => {
    const s = setup();
    s.w.addRoutine({ name: 'Phone', fireUrl: FIRE, token: TOKEN });
    const other = wk.createWake({ deviceHub: fakeHub([]), dir: s.dir, secret: 'rotated', log: quietLog });
    expect(other.routines()[0]).toMatchObject({ configured: false, why: expect.stringMatching(/paste the Fire URL and token again/) });
  });

  it('a routine in use cannot be deleted; the secret falls back to a key file on the volume', () => {
    const { w } = setup();
    const r = ruleOf(w);
    expect(() => w.deleteRoutine(r.routineId)).toThrow(/rules still use this routine/);
    const d = tmp();
    const k1 = wk.sealSecret(d, {});
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(wk.sealSecret(d, {})).toBe(k1);
    expect(wk.sealSecret(d, { GB_SEAL_KEY: 'x' })).toBe('x');
  });
});

describe('proposals and replies (the woken session)', () => {
  async function fired(mode, answer) {
    const s = setup({ answer });
    ruleOf(s.w, { bundleSec: 0, mode });
    const r = s.w.intake(note(), 'dev-1');
    await s.w.tick();
    return { ...s, runId: r.matched[0].runId };
  }
  const req = { client: { owner: 'alice' } };

  it('wake_context: the run, rule, guidance, messages, the key and what this mode allows', async () => {
    const { w, runId } = await fired('checkpoint');
    const c = w.context(runId);
    expect(c.run).toMatchObject({ id: runId, status: 'fired', mode: 'checkpoint', chat: 'Mama', pkg: 'com.whatsapp' });
    expect(c.rule).toMatchObject({ name: 'Family', guidance: 'Answer kindly.' });
    expect(c.messages).toEqual([{ sender: 'Mama', text: 'Ben je thuis?', at: Date.UTC(2026, 11, 3, 12, 0), key: '0|com.whatsapp|1|mama' }]);
    expect(c.replyKey).toBe('0|com.whatsapp|1|mama');
    expect(c.canReply).toBe(true);
    expect(c.tools).toContain('wake_propose_reply');
    expect(c.tools).not.toContain('app_notification_reply');
    expect(w.context().run.id).toBe(runId);   // latest when omitted
    expect(() => w.context('run_nonexistent0')).toThrow(/no run/);
    expect(() => w.context('../etc')).toThrow(/runId/);
  });

  it('checkpoint: a direct reply is refused, also without runId; a proposal goes to the phone; the phone decides', async () => {
    const { w, h, runId } = await fired('checkpoint');
    await expect(w.reply(req, { runId, key: '0|com.whatsapp|1|mama', text: 'Ja' })).rejects.toThrow(/is checkpoint: use wake_propose_reply/);
    await expect(w.reply(req, { key: '0|com.whatsapp|1|mama', text: 'Ja' })).rejects.toThrow(/is checkpoint/);
    expect(h.sent.some((x) => x.spec.path === '/v1/notif/reply')).toBe(false);

    const p = await w.propose(req, { runId, key: '0|com.whatsapp|1|mama', text: 'Ja, om 18:00!', why: 'She asks if I am home' });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ status: 'pending', delivered: true, device: 'Fold' });
    const pushed = h.sent.at(-1);
    expect(pushed.deviceId).toBe('dev-1');
    expect(pushed.spec).toEqual({ method: 'POST', path: '/v1/notif/propose', body: { proposalId: p.body.proposalId, key: '0|com.whatsapp|1|mama', pkg: 'com.whatsapp', app: 'WhatsApp', chat: 'Mama', text: 'Ja, om 18:00!', why: 'She asks if I am home' } });
    expect(w.proposals('pending')).toHaveLength(1);

    const d = w.onDeviceEvent({ deviceId: 'dev-1', type: 'proposal.decided', data: { proposalId: p.body.proposalId, decision: 'edited-sent', text: 'Ja, om 19:00!' } });
    expect(d.proposal).toMatchObject({ status: 'edited-sent', finalText: 'Ja, om 19:00!', decidedAt: expect.any(Number) });
    expect(w.proposals('pending')).toHaveLength(0);
    expect(w.onDeviceEvent({ deviceId: 'dev-1', type: 'proposal.decided', data: { proposalId: p.body.proposalId, decision: 'discarded' } }).already).toBe(true);
    expect(() => w.decide({ proposalId: p.body.proposalId, decision: 'maybe' })).toThrow(/decision/);
    expect(() => w.decide({ proposalId: 'pr_nope', decision: 'sent' })).toThrow(/no such proposal/);

    const rep = w.report({ runId, summary: 'Mama vroeg of je thuis bent; voorstel klaar.', outcome: 'proposed' });
    expect(rep).toMatchObject({ ok: true, status: 'done', report: { outcome: 'proposed' } });
    expect(() => w.report({ runId, summary: 'again', outcome: 'proposed' })).toThrow(/already reported/);
    expect(w.context(runId).proposals[0].status).toBe('edited-sent');
  });

  it('a proposal the phone does not take now waits for it', async () => {
    const { w, runId } = await fired('checkpoint', (spec) => (spec.path === '/v1/notif/propose' ? Promise.reject(new Error('device did not respond in time')) : { ok: true }));
    const p = await w.propose(req, { runId, key: '0|com.whatsapp|1|mama', text: 'Ja' });
    expect(p.body).toMatchObject({ delivered: false, note: expect.stringMatching(/waits/) });
    expect(w.proposals('pending')[0].delivered).toBe(false);
  });

  it('observe: no reply, no proposal', async () => {
    const { w, runId } = await fired('observe');
    await expect(w.reply(req, { runId, key: 'k', text: 'x' })).rejects.toThrow(/is observe/);
    await expect(w.propose(req, { runId, key: 'k', text: 'x' })).rejects.toThrow(/is observe/);
    expect(w.report({ runId, summary: 'Just news.', outcome: 'nothing-needed' }).status).toBe('done');
  });

  it('act: the reply goes through the notification on the phone that heard it; gone is said in words', async () => {
    let gone = false;
    const { w, h, runId } = await fired('act', (spec) => (spec.path === '/v1/notif/reply' && gone ? { error: 'gone', gone: true } : { ok: true, sent: true }));
    const out = await w.reply(req, { runId, key: '0|com.whatsapp|1|mama', text: 'Ja, ik ben thuis' });
    expect(out.status).toBe(200);
    expect(h.sent.at(-1)).toMatchObject({ deviceId: 'dev-1', timeoutMs: 25000, spec: { method: 'POST', path: '/v1/notif/reply', body: { key: '0|com.whatsapp|1|mama', text: 'Ja, ik ben thuis', markRead: true } } });
    gone = true;
    const g = await w.reply(req, { runId, key: '0|com.whatsapp|1|mama', text: 'nog eens' });
    expect(g.status).toBe(410);
    expect(g.body).toMatchObject({ gone: true, error: expect.stringMatching(/no longer on the phone/) });
    expect(w.context(runId).replies.map((r) => r.ok)).toEqual([true, false]);
    await expect(w.reply(req, { runId, key: '', text: 'x' })).rejects.toThrow(/key/);
    await expect(w.reply(req, { runId, key: 'k', text: '' })).rejects.toThrow(/text/);
  });

  it('needs-owner tells the phone; a report needs a known outcome', async () => {
    const { w, h, runId } = await fired('act');
    expect(() => w.report({ runId, summary: 'x', outcome: 'whatever' })).toThrow(/outcome/);
    expect(() => w.report({ runId, summary: '', outcome: 'failed' })).toThrow(/summary/);
    w.report({ runId, summary: 'Mama asks for money: only you can decide.', outcome: 'needs-owner' });
    expect(h.sent.at(-1).spec).toMatchObject({ path: '/v1/notify', body: { title: 'Claude: Mama needs you' } });
  });

  it('app_notifications asks the owner\'s phone with notif_watch, never another person\'s', async () => {
    const s = setup({ devices: [phone({ deviceId: 'x', owner: 'bob' }), phone({ deviceId: 'y', caps: { platform: 'android', features: ['app_control'] } })] });
    const none = await s.w.notifications(req, {});
    expect(none.status).toBe(404);
    expect(none.body.error).toBe(wk.NONE);
    const t = setup({ answer: () => ({ notifications: [{ key: 'k', text: 'hoi' }] }) });
    const out = await t.w.notifications(req, { pkg: 'com.whatsapp', limit: 5 });
    expect(out.body).toMatchObject({ notifications: [{ key: 'k' }], device: 'Fold' });
    expect(t.h.sent.at(-1).spec).toEqual({ method: 'POST', path: '/v1/notif/list', body: { pkg: 'com.whatsapp', limit: 5 } });
    await expect(t.w.notifications(req, { device: 'x' })).rejects.toThrow(/does not take device/);
    await expect(t.w.notifications(req, { limit: 1000 })).rejects.toThrow(/limit/);
  });
});

describe('HTTP: owner routes and the phone through the real device hub', () => {
  let http, base, fetchCalls;
  beforeAll(async () => {
    fetchCalls = [];
    const app = express(); app.use(express.json());
    const authed = (req, res, next) => { req.client = { owner: 'alice', console: req.get('x-console') !== 'no' }; next(); };
    const ownerOnly = (req, res, next) => (req.client.console ? next() : res.status(403).json({ error: 'only the signed-in owner' }));
    const deviceHub = hub.mountDeviceHub(app, authed);
    wk.mountWake(app, authed, { ownerOnly, interval: false, deviceHub, owners: (r) => [r.client.owner, 'alice'], log: quietLog, dir: tmp(), secret: 's',
      fetchImpl: async (url, init) => { fetchCalls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ claude_code_session_url: 'https://claude.ai/code/s9' }) }; } });
    http = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${http.address().port}`;
  });
  afterAll(() => new Promise((r) => http.close(r)));
  const j = async (method, p, body, headers = {}) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, body: await r.json() }; };

  it('routines and rules are the owner\'s; a key of a tool cannot read or change them', async () => {
    expect((await j('GET', '/v1/wake/routines', null, { 'x-console': 'no' })).status).toBe(403);
    expect((await j('POST', '/v1/wake/rules', { name: 'x', apps: ['a.b'] }, { 'x-console': 'no' })).status).toBe(403);
    const prompt = await j('GET', '/v1/wake/routine-prompt');
    expect(prompt.body.prompt).toBe(wk.ROUTINE_PROMPT);
    // the phone shows these steps: they name claude.ai's real controls (2026-12-03: the app's own list said
    // "New routine" and "Under Triggers", which claude.ai does not have)
    expect(prompt.body.steps).toEqual(wk.ROUTINE_STEPS);
    const steps = prompt.body.steps.join('\n');
    for (const words of ['New task', 'Set up manually', 'API', 'Advanced settings', 'Connectors', 'Copy fire URL', 'only once']) expect(steps).toContain(words);
    expect(steps).not.toContain('New routine');
    const bad = await j('POST', '/v1/wake/routines', { name: 'r', fireUrl: 'https://evil.example/fire', token: TOKEN });
    expect(bad.status).toBe(400);
    const rt = await j('POST', '/v1/wake/routines', { name: 'Phone', fireUrl: FIRE, token: TOKEN });
    expect(rt.status).toBe(200);
    expect(rt.body.token).toBe('…WXYZ');
    const list = await j('GET', '/v1/wake/routines');
    expect(JSON.stringify(list.body)).not.toContain(TOKEN);
    expect((await j('POST', `/v1/wake/routines/${rt.body.id}/test`)).body).toEqual({ ok: true, sessionUrl: 'https://claude.ai/code/s9' });
    const rule = await j('POST', '/v1/wake/rules', { name: 'Family', apps: ['com.whatsapp'], mode: 'act', bundleSec: 0, routineId: rt.body.id, enabled: true });
    expect(rule.status).toBe(200);
    expect(rule.body.listening).toMatch(/no phone online/);
    expect((await j('PATCH', `/v1/wake/rules/${rule.body.id}`, { mode: 'nope' })).status).toBe(400);
    expect((await j('PATCH', `/v1/wake/rules/rl_000000000000`, { mode: 'act' })).status).toBe(404);
    expect((await j('DELETE', `/v1/wake/routines/${rt.body.id}`)).status).toBe(409);
    expect((await j('GET', '/v1/wake/proposals?status=weird')).status).toBe(400);
  });

  it('a notification event from the registered phone fires the run; the phone\'s lists show it', async () => {
    await j('POST', '/v1/device/register', { deviceId: 'ph-1', name: 'Fold', caps: { platform: 'android', features: ['notif_watch'] } });
    const ev = await j('POST', '/v1/device/event', { deviceId: 'ph-1', type: 'notification', data: note() });
    expect(ev.status).toBe(200);
    expect(ev.body).toMatchObject({ ok: true, handled: true, duplicate: false, matched: [{ status: 'queued' }] });
    const runId = ev.body.matched[0].runId;
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchCalls.at(-1).body.text).toMatch(new RegExp(runId));
    const runs = await j('GET', '/v1/wake/runs?limit=5');
    expect(runs.body.runs[0]).toMatchObject({ id: runId, status: 'fired', sessionUrl: 'https://claude.ai/code/s9', messages: [{ text: 'Ben je thuis?' }] });
    const bad = await j('POST', '/v1/device/event', { deviceId: 'ph-1', type: 'notification', data: { key: 'k' } });
    expect(bad.status).toBe(400);
    // the woken session reads its context with any key of this install
    const ctx = await j('GET', `/v1/wake/context?runId=${runId}`, null, { 'x-console': 'no' });
    expect(ctx.body.run).toMatchObject({ id: runId, mode: 'act' });
    // the reply reaches the phone over poll/result
    const pending = j('POST', '/v1/wake/reply', { runId, key: note().key, text: 'Ja' }, { 'x-console': 'no' });
    const cmd = await (await fetch(`${base}/v1/device/poll?deviceId=ph-1`)).json();
    expect(cmd).toMatchObject({ method: 'POST', path: '/v1/notif/reply', body: { key: note().key, text: 'Ja', markRead: true } });
    await j('POST', '/v1/device/result', { deviceId: 'ph-1', id: cmd.id, result: { ok: true, sent: true } });
    expect(await pending).toEqual({ status: 200, body: { ok: true, sent: true, device: 'Fold' } });
    const rep = await j('POST', '/v1/wake/report', { runId, summary: 'Replied yes.', outcome: 'replied' }, { 'x-console': 'no' });
    expect(rep.body.status).toBe('done');
  });
});

describe('the wake MCP tools', () => {
  let http, url, calls;
  beforeAll(async () => {
    calls = [];
    const app = express(); app.use(express.json());
    mcp.mount(app, { keys: parseKeys('key-one:solo'), requestApi: async (req) => {
      calls.push(req);
      if (req.path === '/v1/wake/reply') return { ok: false, data: { error: 'run run_abcdef123456 is checkpoint: use wake_propose_reply, the owner approves it on her phone' } };
      return { ok: true, data: { ok: true } };
    } });
    http = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    url = new URL(`http://127.0.0.1:${http.address().port}/mcp`);
  });
  afterAll(() => new Promise((r) => http.close(r)));

  it('are listed with honest annotations and descriptions written for a model', () => {
    const by = Object.fromEntries(mcp.tools.map((t) => [t.name, t]));
    for (const n of ['wake_context', 'app_notifications']) expect(by[n].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(by.app_notification_reply.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    for (const n of ['wake_propose_reply', 'wake_report']) expect(by[n].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(by.wake_context.description).toMatch(/FIRST/);
    expect(by.app_notification_reply.description).toMatch(/checkpoint run it is refused/);
    expect(by.wake_report.inputSchema.required).toEqual(['runId', 'summary', 'outcome']);
    expect(by.wake_propose_reply.inputSchema.required).toEqual(['runId', 'key', 'text']);
    expect(mcp.watchTools.some((t) => /^wake_|notification/.test(t.name))).toBe(false);
  });

  it('each tool reaches its route with exactly its arguments; bad arguments never leave', async () => {
    const client = new Client({ name: 't', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: 'Bearer key-one' } } }));
    const expectCall = async (name, args, method, p, body) => {
      const out = await client.callTool({ name, arguments: args });
      expect(calls.at(-1)).toMatchObject({ method, path: p, authorization: 'Bearer key-one' });
      expect(calls.at(-1).body).toEqual(body);
      return out;
    };
    await expectCall('wake_context', {}, 'GET', '/v1/wake/context', undefined);
    await expectCall('wake_context', { runId: 'run_abcdef123456' }, 'GET', '/v1/wake/context?runId=run_abcdef123456', undefined);
    await expectCall('app_notifications', { pkg: 'com.whatsapp', chat: 'Mama', limit: 10 }, 'POST', '/v1/wake/notifications', { pkg: 'com.whatsapp', chat: 'Mama', limit: 10 });
    const refused = await expectCall('app_notification_reply', { runId: 'run_abcdef123456', key: 'k', text: 'Ja' }, 'POST', '/v1/wake/reply', { runId: 'run_abcdef123456', key: 'k', text: 'Ja' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/is checkpoint: use wake_propose_reply/);
    await expectCall('wake_propose_reply', { runId: 'run_abcdef123456', key: 'k', text: 'Ja', why: 'asked' }, 'POST', '/v1/wake/proposals', { runId: 'run_abcdef123456', key: 'k', text: 'Ja', why: 'asked' });
    await expectCall('wake_report', { runId: 'run_abcdef123456', summary: 'done', outcome: 'replied' }, 'POST', '/v1/wake/report', { runId: 'run_abcdef123456', summary: 'done', outcome: 'replied' });
    const before = calls.length;
    for (const [name, args] of [['wake_context', { runId: '../x' }], ['wake_report', { runId: 'run_abcdef123456', summary: 'x', outcome: 'great' }], ['wake_report', { runId: 'run_abcdef123456', summary: 'x' }], ['app_notification_reply', { key: 'k' }], ['app_notifications', { limit: 500 }], ['wake_propose_reply', { runId: 'run_abcdef123456', key: 'k', text: '' }]]) {
      expect((await client.callTool({ name, arguments: args })).isError, name).toBe(true);
    }
    expect(calls.length).toBe(before);
    await client.close();
  });
});
