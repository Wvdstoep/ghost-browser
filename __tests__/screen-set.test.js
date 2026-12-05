// screen-set.test.js — the screen dataset (screenSet.js, owner 2026-12-05): every page read may be kept, with its
// controls boxed and ALL text and pictures blurred, to train a model that finds controls by sight. These run the
// page script in jsdom (with the boxes a browser would draw) and the collector with a fake page, ring and app.
import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const S = require('../src/screenSet');

function rect(el, x, y, w, h) { el.getBoundingClientRect = () => ({ left: x, top: y, right: x + w, bottom: y + h, width: w, height: h, x, y }); }
let win, doc;
function page(html, { w = 1280, h = 720 } = {}) {
  const dom = new JSDOM(`<!doctype html><html lang="nl"><head></head><body>${html}</body></html>`, { url: 'https://www.facebook.com/groups/1', runScripts: 'outside-only', pretendToBeVisual: true });
  win = dom.window; doc = win.document;
  Object.defineProperty(win, 'innerWidth', { value: w, configurable: true });
  Object.defineProperty(win, 'innerHeight', { value: h, configurable: true });
  Object.defineProperty(win.HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent; } });
  doc.elementFromPoint = () => null;   // nothing on top unless a test says so
}
const capture = () => win.eval(S.CAPTURE_JS);

describe('the page script: every control on screen with its box and kind', () => {
  beforeEach(() => {
    page(`
      <div role="dialog" id="dlg"><div aria-label="Sluiten" role="button" id="x"></div></div>
      <input id="q" placeholder="Zoeken op Facebook">
      <textarea id="post" placeholder="Wat wil je delen?"></textarea>
      <div role="button" id="share">Plaatsen</div>
      <div role="button" id="like" aria-label=""><svg></svg></div>
      <a href="/u/jan" id="jan">Jan de Vries</a>
      <input type="checkbox" id="cb"><input type="hidden" id="hid"><select id="sel"><option>1</option></select>
      <div role="tab" id="tab">Groepen</div><div role="menuitem" id="mi">Melden</div><div role="switch" id="sw"></div>
      <button id="off">Weg</button><button id="tiny">.</button>
      <img id="photo" src="a.jpg"><img id="icon" src="i.png"><svg id="chart"></svg>`);
    const r = (id, ...b) => rect(doc.getElementById(id), ...b);
    r('dlg', 300, 100, 600, 400); r('x', 860, 110, 30, 30); r('q', 20, 10, 300, 36); r('post', 320, 200, 500, 80);
    r('share', 700, 420, 120, 36); r('like', 330, 300, 40, 40); r('jan', 330, 160, 120, 20); r('cb', 20, 600, 16, 16);
    r('hid', 0, 0, 10, 10); r('sel', 50, 600, 120, 30); r('tab', 20, 80, 100, 40); r('mi', 20, 130, 100, 40); r('sw', 200, 600, 40, 22);
    r('off', 1300, 10, 80, 30); r('tiny', 400, 650, 4, 4);
    r('photo', 330, 320, 400, 90); r('icon', 1200, 10, 20, 20); r('chart', 900, 500, 200, 150);
  });

  it('finds each control with the right kind and its box in viewport pixels', () => {
    const c = capture();
    expect(c.vw).toBe(1280); expect(c.vh).toBe(720); expect(c.host).toBe('www.facebook.com'); expect(c.lang).toBe('nl');
    const by = Object.fromEntries(c.elements.map((e) => [`${e.k}@${e.b.join(',')}`, e]));
    const kinds = c.elements.map((e) => e.k);
    expect(by['dialog@300,100,600,400']).toBeTruthy();
    expect(by['close_button@860,110,30,30'].t).toBe('Sluiten');
    expect(by['search_field@20,10,300,36'].t).toBe('Zoeken op Facebook');
    expect(by['text_field@320,200,500,80']).toBeTruthy();
    expect(by['button@700,420,120,36'].t).toBe('Plaatsen');
    expect(by['icon_button@330,300,40,40']).toBeTruthy();
    expect(by['checkbox@20,600,16,16']).toBeTruthy();
    expect(by['dropdown@50,600,120,30']).toBeTruthy();
    expect(by['tab@20,80,100,40']).toBeTruthy(); expect(by['menu_item@20,130,100,40']).toBeTruthy(); expect(by['switch@200,600,40,22']).toBeTruthy();
    expect(kinds).toContain('link');
    for (const k of kinds) expect(S.KINDS).toContain(k);
  });
  it('a link keeps no text (it is often a person\'s name); hidden, tiny and off-screen controls are left out', () => {
    const c = capture();
    const link = c.elements.find((e) => e.k === 'link');
    expect(link.t).toBeUndefined();
    expect(JSON.stringify(c)).not.toContain('Jan de Vries');
    expect(c.elements.some((e) => e.b[0] >= 1280)).toBe(false);          // "Weg" lies beyond the screen
    expect(c.elements.some((e) => e.b[2] < 6 || e.b[3] < 6)).toBe(false);
  });
  it('a control covered by something else is not kept (a person cannot hit it)', () => {
    const veil = doc.createElement('div'); doc.body.appendChild(veil);
    doc.elementFromPoint = (x, y) => (x > 690 && x < 830 && y > 410 && y < 460 ? veil : null);
    expect(capture().elements.some((e) => e.t === 'Plaatsen')).toBe(false);
  });
  it('marks the photos and large drawings for the blur, not the small icons', () => {
    const c = capture();
    expect(doc.getElementById('photo').hasAttribute('data-gbs-blur')).toBe(true);
    expect(doc.getElementById('chart').hasAttribute('data-gbs-blur')).toBe(true);
    expect(doc.getElementById('icon').hasAttribute('data-gbs-blur')).toBe(false);
    expect(c.blurred).toBe(2);
    win.eval(S.BLUR_ON_JS); expect(doc.getElementById('__gbs_css').textContent).toContain('text-shadow');
    expect(win.eval(S.BLUR_OFF_JS)).toBe(2);
    expect(doc.getElementById('__gbs_css')).toBeNull(); expect(doc.querySelector('[data-gbs-blur]')).toBeNull();
  });
  it('a page with a visible password field is never kept', () => {
    page('<input type="password" id="pw"><button id="b">Inloggen</button>'); rect(doc.getElementById('pw'), 10, 10, 200, 30); rect(doc.getElementById('b'), 10, 50, 100, 30);
    const c = capture();
    expect(c.skip).toBe('password field'); expect(c.elements).toEqual([]);
    expect(S.refusal(c)).toBe('password field');
  });
});

describe('what is never kept', () => {
  const cap = (url, extra = {}) => ({ url, host: new URL(url).hostname, elements: [{ k: 'button', b: [0, 0, 10, 10] }], ...extra });
  it('sign-in, payment and bank pages, the skip list, pages without controls', () => {
    expect(S.refusal(cap('https://accounts.google.com/v3/signin'))).toMatch(/sign-in/);
    expect(S.refusal(cap('https://shop.nl/checkout/pay'))).toMatch(/sign-in or payment/);
    expect(S.refusal(cap('https://www.paypal.com/myaccount'))).toMatch(/bank or payment/);
    expect(S.refusal(cap('https://mail.example.org/inbox'), 'example.org')).toMatch(/skip list/);
    expect(S.refusal(cap('https://www.facebook.com/groups/1', { elements: [] }))).toMatch(/no controls/);
    expect(S.refusal(cap('https://www.facebook.com/groups/1'))).toBeNull();
  });
});

function jpeg(w, h) {
  // SOI, an APP0 segment, then SOF0 with the size: enough for imageSize()
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0]), sof, Buffer.from([0xff, 0xd9])]);
}

describe('the collector', () => {
  const capOk = { url: 'https://www.facebook.com/groups/1', host: 'www.facebook.com', vw: 1280, vh: 720, dpr: 1, lang: 'nl', elements: [{ k: 'button', b: [700, 420, 120, 36], t: 'Plaatsen' }], blurred: 3 };
  let sent, settings, t, page;
  beforeEach(() => {
    sent = []; t = 1_000_000;
    settings = { screenSetOn: true, screenSetUrl: 'https://gb-screens.example/', screenSetKey: 'k-123', screenSetEverySec: 20 };
    const evals = [];
    page = { evals, shots: [], evaluate: async (code) => { evals.push(code); return code === S.CAPTURE_JS ? JSON.parse(JSON.stringify(capOk)) : 0; },
      screenshot: async (o) => { page.shots.push(o); return jpeg(1280, 720); } };
  });
  const make = (over = {}) => S.createScreenSet({ settings: () => settings, now: () => t, wait: async () => {}, log: { warn() {} },
    fetchImpl: async (url, init) => { sent.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, status: 200, text: async () => '{}' }; }, ...over });

  it('sends the page: blurred screenshot (style only for the picture), boxes, viewport, the key in a header', async () => {
    const c = make();
    const r = await c.maybeCapture({ id: 's-1', page });
    expect(r).toEqual({ sent: true, elements: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://gb-screens.example/api/ingest');
    expect(sent[0].init.headers['x-ingest-key']).toBe('k-123');
    const b = sent[0].body;
    expect(b.viewport).toEqual({ w: 1280, h: 720, dpr: 1 }); expect(b.image.w).toBe(1280); expect(b.image.h).toBe(720); expect(b.device).toBe('cluster');
    expect(b.elements[0].k).toBe('button');
    expect(page.shots[0].style).toBe(S.BLUR_CSS);                 // the live session never shows the blur
    expect(page.evals).toContain(S.BLUR_OFF_JS);                  // and the marks are taken off again
    expect(c.status()).toMatchObject({ on: true, sent: 1, failed: 0 });
  });
  it('not more often than every N seconds per session, and the same layout once', async () => {
    const c = make();
    await c.maybeCapture({ id: 's-1', page });
    t += 5_000; expect(await c.maybeCapture({ id: 's-1', page })).toBeNull();
    t += 30_000; expect(await c.maybeCapture({ id: 's-1', page })).toEqual({ skipped: 'same layout' });
    expect(sent).toHaveLength(1);
    expect(await c.maybeCapture({ id: 's-2', page })).toEqual({ sent: true, elements: 1 });   // another session is its own
  });
  it('off, or without an address or key: nothing is read', async () => {
    settings.screenSetOn = false;
    expect(await make().maybeCapture({ id: 's-1', page })).toBeNull();
    settings.screenSetOn = true; settings.screenSetKey = null;
    expect(await make().maybeCapture({ id: 's-1', page })).toBeNull();
    expect(page.evals).toHaveLength(0);
  });
  it('a refused page sends nothing and takes no screenshot', async () => {
    page.evaluate = async (code) => (code === S.CAPTURE_JS ? { ...capOk, skip: 'password field', elements: [] } : 0);
    const c = make();
    expect(await c.maybeCapture({ id: 's-1', page })).toEqual({ skipped: 'password field' });
    expect(page.shots).toHaveLength(0); expect(sent).toHaveLength(0);
  });
  it('a screenshot that is not the page view (another shape) is not sent', async () => {
    page.screenshot = async () => jpeg(1080, 2340);
    expect(await make().maybeCapture({ id: 's-1', page })).toEqual({ skipped: 'shape' });
    expect(sent).toHaveLength(0);
  });
  it('on the phone: the same script through the ring, blur on, screenshot, blur off', async () => {
    const calls = [];
    const ring = { evalJs: async (s, code) => { calls.push(code === S.CAPTURE_JS ? 'capture' : code === S.BLUR_ON_JS ? 'on' : code === S.BLUR_OFF_JS ? 'off' : '?'); return code === S.CAPTURE_JS ? { ...capOk, vw: 412, vh: 800 } : 1; },
      screenshot: async () => { calls.push('shot'); return { type: 'jpeg', data: jpeg(720, 1398) }; } };
    const r = await make({ ring }).maybeCapture({ id: 's-9', ring: { name: 'SM-F926B' } });
    expect(r).toEqual({ sent: true, elements: 1 });
    expect(calls).toEqual(['capture', 'on', 'shot', 'off']);
    expect(sent[0].body.device).toBe('SM-F926B'); expect(sent[0].body.image.w).toBe(720);
  });
  it('an app that refuses or is away is counted, never thrown', async () => {
    const c = make({ fetchImpl: async () => ({ ok: false, status: 507, text: async () => 'Not enough disk space' }) });
    const r = await c.maybeCapture({ id: 's-1', page });
    expect(r.error).toMatch(/507: Not enough disk space/);
    expect(c.status()).toMatchObject({ failed: 1, sent: 0 });
  });
});

describe('the picture size from its header', () => {
  it('reads JPEG and PNG', () => {
    expect(S.imageSize(jpeg(1280, 720))).toEqual({ w: 1280, h: 720 });
    const png = Buffer.alloc(24); png[0] = 0x89; png[1] = 0x50; png.writeUInt32BE(640, 16); png.writeUInt32BE(480, 20);
    expect(S.imageSize(png)).toEqual({ w: 640, h: 480 });
    expect(S.imageSize(Buffer.from('nope'))).toBeNull();
  });
});

describe('settings: the screens key never comes back out', () => {
  it('redacted() hides it, write() checks the address', () => {
    const fs = require('fs'); const os = require('os'); const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbs-')); process.env.PROFILE_DIR = dir;
    delete require.cache[require.resolve('../src/settings')];
    const st = require('../src/settings');
    st.write({ screenSetOn: true, screenSetUrl: 'https://gb-screens.example/', screenSetKey: 'secret-key-9999', screenSetEverySec: 2 });
    const r = st.redacted();
    expect(r.screenSetKey).toBeUndefined(); expect(r.screenSetKeySet).toBe(true);
    expect(r.screenSetUrl).toBe('https://gb-screens.example'); expect(r.screenSetEverySec).toBe(5);
    expect(() => st.write({ screenSetUrl: 'http://insecure.example' })).toThrow(/https/);
    delete require.cache[require.resolve('../src/settings')]; delete process.env.PROFILE_DIR;
  });
});
