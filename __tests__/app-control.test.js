/*
 * APP CONTROL — the server half of "Ghost Browser controls the owner's other Android apps" (2026-12-02).
 *
 * The phone does the tapping; the server picks the owner's phone that has app control on (feature
 * "app_control"), forwards one command to /v1/app/<op> with the right timeout, turns a phone refusal into
 * words the owner can act on, brakes a runaway loop, and logs what was done without screen or typed text.
 * Also: the MCP tools app_* reach POST /v1/apps/<op> with exactly their arguments, and app_screenshot is a picture.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import ac from '../src/appControl.js';
import mcp from '../src/mcp.js';
import { parseKeys } from '../src/keys.js';
import hub from '../src/device-hub.js';

const phone = (over = {}) => ({ deviceId: 'dev-1', name: 'Pixel', owner: 'carla', online: true, caps: { platform: 'android', features: ['app_control'] }, ...over });

function fakeHub(devices, answer = () => ({ ok: true })) {
  const sent = []; const notes = [];
  return {
    sent, notes,
    deviceList: () => devices,
    note: (id, line) => notes.push({ id, line }),
    runCommand: async (deviceId, spec, timeoutMs) => {
      sent.push({ deviceId, spec, timeoutMs });
      const a = await answer(spec, deviceId);
      // the hub's real envelope: { id, result: <the device's POST body { deviceId, id, result }> }
      return { id: 'c1', result: { deviceId, id: 'c1', result: a } };
    },
  };
}
const reqOf = (owner = 'carla') => ({ client: { owner } });
const logger = () => { const lines = []; return { lines, info: (m) => lines.push(m) }; };

describe('which phone runs it', () => {
  it('the owner\'s online phone with app_control; an Android phone first', async () => {
    const h = fakeHub([
      phone({ deviceId: 'desk', name: 'Desktop', caps: { platform: 'desktop', features: ['app_control'] } }),
      phone({ deviceId: 'old', name: 'Old phone', caps: { platform: 'android', features: [] } }),
      phone({ deviceId: 'other', name: 'Not mine', owner: 'someone', caps: { platform: 'android', features: ['app_control'] } }),
      phone({ deviceId: 'dev-1' }),
    ]);
    const ctl = ac.createAppControl({ deviceHub: h, owners: (r) => [r.client.owner], log: logger() });
    const out = await ctl.run(reqOf(), 'status', {});
    expect(out.status).toBe(200);
    expect(h.sent[0]).toMatchObject({ deviceId: 'dev-1', spec: { method: 'POST', path: '/v1/app/status', body: {} } });
    expect(out.body.device).toBe('Pixel');
  });

  it('no phone with app control: says how to switch it on', async () => {
    const h = fakeHub([phone({ caps: { platform: 'android', features: ['native_tap'] } })]);
    const ctl = ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log: logger() });
    const out = await ctl.run(reqOf(), 'read', {});
    expect(out.status).toBe(404);
    expect(out.body.error).toBe(ac.NONE);
    expect(out.body.error).toMatch(/Settings → Control apps/);
    expect(h.sent).toHaveLength(0);
  });

  it('an offline phone or another owner\'s phone is never used', async () => {
    const h = fakeHub([phone({ online: false }), phone({ deviceId: 'x', owner: 'bob' }), phone({ deviceId: 'y', owner: 'eve' })]);
    const ctl = ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log: logger() });
    expect((await ctl.run(reqOf(), 'status', {})).status).toBe(404);
  });

  it('a key of the install (organ / platform) reaches the phone when every online device is one person\'s', async () => {
    const h = fakeHub([phone()]);
    const ctl = ac.createAppControl({ deviceHub: h, owners: () => ['gb_platformkey'], log: logger() });
    expect((await ctl.run(reqOf('gb_platformkey'), 'status', {})).status).toBe(200);
  });

  it('by name: that phone, a clear word when it is not there or has app control off', async () => {
    const h = fakeHub([phone(), phone({ deviceId: 'dev-2', name: 'Tablet', caps: { platform: 'android', features: [] } })]);
    const ctl = ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log: logger() });
    expect((await ctl.run(reqOf(), 'status', { device: 'pixel' })).status).toBe(200);
    const off = await ctl.run(reqOf(), 'status', { device: 'Tablet' });
    expect(off.status).toBe(409);
    expect(off.body.error).toMatch(/Tablet is online but app control is off/);
    const none = await ctl.run(reqOf(), 'status', { device: 'Fridge' });
    expect(none.status).toBe(404);
    expect(none.body.error).toMatch(/No online device called "Fridge" \(online: Pixel, Tablet\)/);
    expect((await ctl.run(reqOf(), 'status', { device: 'device' })).status).toBe(200);
  });
});

describe('the command and its timeout', () => {
  it('forwards exactly the op\'s arguments, never the device name', async () => {
    const h = fakeHub([phone()]);
    const ctl = ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log: logger() });
    await ctl.run(reqOf(), 'tap', { device: 'Pixel', index: 4, long: true });
    expect(h.sent[0].spec).toEqual({ method: 'POST', path: '/v1/app/tap', body: { index: 4, long: true } });
  });

  it('timeouts per op: screenshot 30 s, tap/type 25 s, wait its own + 5 s, others 20 s', async () => {
    const h = fakeHub([phone()]);
    const ctl = ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log: logger(), rate: { action: 100, read: 100 } });
    const t = async (op, body) => { await ctl.run(reqOf(), op, body); return h.sent.at(-1).timeoutMs; };
    expect(await t('screenshot', {})).toBe(30000);
    expect(await t('tap', { index: 1 })).toBe(25000);
    expect(await t('type', { index: 1, text: 'hallo' })).toBe(25000);
    expect(await t('wait', { text: 'Sent', timeoutMs: 40000 })).toBe(45000);
    expect(await t('wait', { text: 'Sent' })).toBe(20000);
    for (const [op, body] of [['status', {}], ['list', {}], ['read', {}], ['scroll', { direction: 'down' }], ['swipe', { x1: 1, y1: 2, x2: 3, y2: 4 }], ['key', { key: 'back' }]]) {
      expect(await t(op, body)).toBe(20000);
    }
    // split screen goes through the launcher's Overview like a person: a few seconds more (app 1.05)
    expect(await t('open', { pkg: 'com.whatsapp' })).toBe(45000);
    expect(await t('window', {})).toBe(30000);
  });

  it('opens next to the owner\'s app: mode and the floating window\'s place reach the phone, bad values do not (app 1.05)', async () => {
    const h = fakeHub([phone()]);
    const ctl = ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log: logger(), rate: { action: 100, read: 100 } });
    await ctl.run(reqOf(), 'open', { pkg: 'com.camerasideas.trimmer', mode: 'float', preset: 'bottom-right', w: 600, h: 900 });
    expect(h.sent.at(-1).spec).toMatchObject({ path: '/v1/app/open', body: { pkg: 'com.camerasideas.trimmer', mode: 'float', preset: 'bottom-right', w: 600, h: 900 } });
    await ctl.run(reqOf(), 'window', { preset: 'top-left' });
    expect(h.sent.at(-1).spec).toMatchObject({ path: '/v1/app/window', body: { preset: 'top-left' } });
    const n = h.sent.length;
    expect((await ctl.run(reqOf(), 'open', { pkg: 'com.whatsapp', mode: 'pip' })).status).toBe(400);
    expect((await ctl.run(reqOf(), 'window', { preset: 'middle' })).status).toBe(400);
    expect((await ctl.run(reqOf(), 'window', { w: 10 })).status).toBe(400);
    expect(h.sent).toHaveLength(n);
  });

  it('refuses unknown ops, unknown arguments and bad values before anything reaches the phone', async () => {
    const h = fakeHub([phone()]);
    const ctl = ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log: logger() });
    expect((await ctl.run(reqOf(), 'format', {})).status).toBe(404);
    const extra = await ctl.run(reqOf(), 'tap', { index: 1, confirmed: true });
    expect(extra.status).toBe(400);
    expect(extra.body.error).toMatch(/does not take confirmed/);
    expect((await ctl.run(reqOf(), 'tap', { index: 1, text: 'Send' })).body.error).toMatch(/one of them/);
    expect((await ctl.run(reqOf(), 'tap', { x: 5 })).status).toBe(400);
    expect((await ctl.run(reqOf(), 'open', {})).body.error).toMatch(/pkg or label/);
    expect((await ctl.run(reqOf(), 'key', { key: 'power' })).status).toBe(400);
    expect((await ctl.run(reqOf(), 'scroll', { direction: 'sideways' })).status).toBe(400);
    expect((await ctl.run(reqOf(), 'wait', { text: 'x', timeoutMs: 120000 })).status).toBe(400);
    expect(h.sent).toHaveLength(0);
  });

  it('a phone that does not answer in time, or is gone, gets a sentence', async () => {
    const late = { deviceList: () => [phone()], runCommand: async () => { throw new Error('device did not respond in time'); } };
    const ctl = ac.createAppControl({ deviceHub: late, owners: () => ['carla'], log: logger() });
    const out = await ctl.run(reqOf(), 'read', {});
    expect(out.status).toBe(504);
    expect(out.body.error).toMatch(/Pixel did not answer within 20 s/);
    const gone = { deviceList: () => [phone()], runCommand: async () => { throw new Error('device not registered / offline'); } };
    const out2 = await ac.createAppControl({ deviceHub: gone, owners: () => ['carla'], log: logger() }).run(reqOf(), 'read', {});
    expect(out2.status).toBe(503);
  });
});

describe('the phone\'s answers', () => {
  it('unwraps the hub envelope, also a JSON string', async () => {
    expect(ac.unwrapAnswer({ id: 'c1', result: { deviceId: 'd', id: 'c1', result: JSON.stringify({ opened: true, pkg: 'com.whatsapp' }) } })).toEqual({ opened: true, pkg: 'com.whatsapp' });
    const h = fakeHub([phone()], () => ({ pkg: 'com.whatsapp', label: 'WhatsApp', elements: [{ i: 0, text: 'Chats' }], text: 'Chats' }));
    const out = await ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log: logger() }).run(reqOf(), 'read', {});
    expect(out.body).toMatchObject({ pkg: 'com.whatsapp', elements: [{ i: 0, text: 'Chats' }], device: 'Pixel' });
  });

  it('maps refusals to words the owner can act on, keeping the flags', async () => {
    const cases = [
      [{ error: 'not allowed', notAllowed: true, pkg: 'com.whatsapp', label: 'WhatsApp' }, 403, /WhatsApp is not on the allow list: the owner adds it in Ghost Browser → Control apps/],
      [{ error: 'off', disabled: true }, 409, /App control is switched off on Pixel/],
      [{ error: 'stopped', stopped: true }, 409, /pressed Stop on Pixel/],
      [{ error: 'locked', locked: true }, 409, /Pixel is locked: the owner unlocks it/],
      [{ error: 'FLAG_SECURE', secure: true }, 422, /does not allow screenshots .* use app_read/],
      [{ error: 'old android', unsupported: true }, 422, /cannot take a screenshot/],
      [{ error: 'declined', declined: true }, 403, /declined/],   // tolerated from an older app
      [{ error: 'blocked', blocked: true, label: 'Bank' }, 403, /Bank cannot be controlled/],   // tolerated from an older app
      [{ error: 'No element 99' }, 422, /^No element 99$/],
    ];
    for (const [answer, status, words] of cases) {
      const h = fakeHub([phone()], () => answer);
      const out = await ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log: logger() }).run(reqOf(), 'screenshot', {});
      expect(out.status).toBe(status);
      expect(out.body.error).toMatch(words);
      for (const k of Object.keys(answer).filter((x) => x !== 'error')) expect(out.body[k]).toEqual(answer[k]);
    }
  });
});

describe('a brake for a runaway loop, and the activity log', () => {
  it('more than 10 actions a second on one phone is refused; reads count apart; a second later it goes on', async () => {
    let t = 1000;
    const h = fakeHub([phone()]);
    const ctl = ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log: logger(), now: () => t });
    for (let n = 0; n < 10; n += 1) expect((await ctl.run(reqOf(), 'key', { key: 'back' })).status).toBe(200);
    const fast = await ctl.run(reqOf(), 'tap', { index: 1 });
    expect(fast.status).toBe(429);
    expect(fast.body.error).toMatch(/Too fast/);
    expect((await ctl.run(reqOf(), 'read', {})).status).toBe(200);
    t += 1001;
    expect((await ctl.run(reqOf(), 'tap', { index: 1 })).status).toBe(200);
    expect(ac.RATE.action).toBeGreaterThanOrEqual(10);
  });

  it('logs every action with its target, never the screen text or the typed text', async () => {
    const log = logger();
    const h = fakeHub([phone()], (spec) => (spec.path === '/v1/app/open' ? { opened: true, pkg: 'com.whatsapp', label: 'WhatsApp' } : { ok: true }));
    const ctl = ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log });
    await ctl.run(reqOf(), 'open', { label: 'WhatsApp' });
    await ctl.run(reqOf(), 'tap', { text: 'Mama' });
    await ctl.run(reqOf(), 'type', { index: 3, text: 'secret words', submit: true });
    await ctl.run(reqOf(), 'read', {});
    expect(log.lines).toEqual([
      '[apps] Pixel: open an app by its name → ok (com.whatsapp)',
      '[apps] Pixel: tap by text → ok',
      '[apps] Pixel: type into #3 and submit → ok',
    ]);
    expect(h.notes.map((n) => n.line)).toEqual(log.lines);
    expect(JSON.stringify(log.lines)).not.toMatch(/secret|Mama/);
  });

  it('a refusal is logged as one', async () => {
    const log = logger();
    const h = fakeHub([phone()], () => ({ error: 'x', notAllowed: true, pkg: 'com.bank' }));
    await ac.createAppControl({ deviceHub: h, owners: () => ['carla'], log }).run(reqOf(), 'open', { pkg: 'com.bank' });
    expect(log.lines).toEqual(['[apps] Pixel: open com.bank → refused (notAllowed)']);
  });
});

describe('POST /v1/apps/:op through the real device hub', () => {
  let http, base;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    const authed = (req, res, next) => { req.client = { owner: 'carla' }; next(); };
    const deviceHub = hub.mountDeviceHub(app, authed);
    ac.mountAppControl(app, authed, { deviceHub, owners: (r) => [r.client.owner], log: logger() });
    http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${http.address().port}`;
  });
  afterAll(() => new Promise((resolve) => http.close(resolve)));
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('none connected, then a phone that registers app_control answers a command and its answer comes back', async () => {
    const none = await post('/v1/apps/status', {});
    expect(none.status).toBe(404);
    expect((await none.json()).error).toMatch(/No phone with app control/);

    await post('/v1/device/register', { deviceId: 'ph-1', name: 'Pixel', caps: { platform: 'android', features: ['app_control'] } });
    const pending = post('/v1/apps/open', { pkg: 'com.whatsapp' });
    const cmd = await (await fetch(`${base}/v1/device/poll?deviceId=ph-1`)).json();
    expect(cmd).toMatchObject({ method: 'POST', path: '/v1/app/open', body: { pkg: 'com.whatsapp' } });
    await post('/v1/device/result', { deviceId: 'ph-1', id: cmd.id, result: { opened: true, pkg: 'com.whatsapp', label: 'WhatsApp' } });
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ opened: true, pkg: 'com.whatsapp', label: 'WhatsApp', device: 'Pixel' });
    const lines = (await (await fetch(`${base}/v1/device/ph-1/log`)).json()).lines.map((l) => l.line);
    expect(lines).toContain('[apps] Pixel: open com.whatsapp → ok (com.whatsapp)');
  });
});

describe('the app_* MCP tools', () => {
  let http, url, calls;
  beforeAll(async () => {
    calls = [];
    const app = express();
    app.use(express.json());
    mcp.mount(app, { keys: parseKeys('key-one:solo'), requestApi: async (req) => {
      calls.push(req);
      if (req.path === '/v1/apps/screenshot') return { ok: true, data: { jpeg_base64: 'aW1hZ2U=', width: 1080, height: 2400, device: 'Pixel' } };
      if (req.path === '/v1/apps/open') return { ok: false, data: { error: 'WhatsApp is not on the allow list: the owner adds it in Ghost Browser → Control apps.', notAllowed: true } };
      return { ok: true, data: { ok: true } };
    } });
    http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    url = new URL(`http://127.0.0.1:${http.address().port}/mcp`);
  });
  afterAll(() => new Promise((resolve) => http.close(resolve)));

  it('are listed with honest annotations and descriptions written for a model', () => {
    // app_notifications / app_notification_reply belong to Wake Claude (wake.js, wake.test.js)
    const byName = Object.fromEntries(mcp.tools.filter((t) => t.name.startsWith('app_') && !t.name.startsWith('app_notification')).map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(['app_key', 'app_list', 'app_open', 'app_read', 'app_screenshot', 'app_scroll', 'app_status', 'app_swipe', 'app_tap', 'app_type', 'app_wait_for', 'app_window'].sort());
    for (const n of ['app_status', 'app_list', 'app_read', 'app_screenshot', 'app_wait_for']) expect(byName[n].annotations.readOnlyHint).toBe(true);
    for (const n of ['app_tap', 'app_type', 'app_swipe', 'app_key']) expect(byName[n].annotations.destructiveHint).toBe(true);
    expect(byName.app_tap.description).toMatch(/allow-listed/);
    expect(byName.app_tap.description).toMatch(/Stop/);
    expect(byName.app_tap.description).toMatch(/read, then tap by number/);
    expect(byName.app_screenshot.description).toMatch(/secure/);
    expect(byName.app_type.inputSchema.required).toEqual(['index', 'text']);
    expect(mcp.watchTools.some((t) => t.name.startsWith('app_'))).toBe(false);
  });

  it('each tool posts to its route with exactly its arguments; the screenshot is a picture; a refusal is a tool error', async () => {
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: 'Bearer key-one' } } }));
    const expectCall = async (name, args, path, body) => {
      const out = await client.callTool({ name, arguments: args });
      expect(calls.at(-1)).toMatchObject({ method: 'POST', path, body, authorization: 'Bearer key-one' });
      expect(calls.at(-1).body).toEqual(body);
      return out;
    };
    await expectCall('app_status', {}, '/v1/apps/status', {});
    await expectCall('app_list', { query: 'whats', device: 'Pixel' }, '/v1/apps/list', { query: 'whats', device: 'Pixel' });
    const refused = await expectCall('app_open', { label: 'WhatsApp' }, '/v1/apps/open', { label: 'WhatsApp' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/not on the allow list/);
    await expectCall('app_read', { max: 50 }, '/v1/apps/read', { max: 50 });
    await expectCall('app_tap', { index: 0 }, '/v1/apps/tap', { index: 0 });
    await expectCall('app_tap', { x: 10, y: 20, long: true }, '/v1/apps/tap', { x: 10, y: 20, long: true });
    await expectCall('app_tap', { text: 'Send' }, '/v1/apps/tap', { text: 'Send' });
    await expectCall('app_type', { index: 2, text: 'hoi', submit: true, clear: true }, '/v1/apps/type', { index: 2, text: 'hoi', submit: true, clear: true });
    await expectCall('app_scroll', { direction: 'down', index: 5 }, '/v1/apps/scroll', { direction: 'down', index: 5 });
    await expectCall('app_swipe', { x1: 1, y1: 2, x2: 3, y2: 4, ms: 300 }, '/v1/apps/swipe', { x1: 1, y1: 2, x2: 3, y2: 4, ms: 300 });
    await expectCall('app_key', { key: 'home' }, '/v1/apps/key', { key: 'home' });
    await expectCall('app_wait_for', { text: 'Delivered', timeoutMs: 10000 }, '/v1/apps/wait', { text: 'Delivered', timeoutMs: 10000 });
    await expectCall('app_open', { label: 'YouCut', mode: 'float', preset: 'bottom-right' }, '/v1/apps/open', { label: 'YouCut', mode: 'float', preset: 'bottom-right' });
    await expectCall('app_window', { preset: 'top-left' }, '/v1/apps/window', { preset: 'top-left' });
    const shot = await expectCall('app_screenshot', {}, '/v1/apps/screenshot', {});
    expect(shot.content[0]).toEqual({ type: 'image', mimeType: 'image/jpeg', data: 'aW1hZ2U=' });
    expect(JSON.parse(shot.content[1].text)).toEqual({ width: 1080, height: 2400, device: 'Pixel' });

    const before = calls.length;
    for (const [name, args] of [['app_tap', {}], ['app_tap', { index: 1, text: 'x' }], ['app_tap', { x: 3 }], ['app_open', {}], ['app_key', { key: 'power' }], ['app_type', { index: 1 }], ['app_scroll', { direction: 'up', extra: 1 }]]) {
      expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
    }
    expect(calls.length).toBe(before);
    await client.close();
  });
});
