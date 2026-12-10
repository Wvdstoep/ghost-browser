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
    expect(by['search_field@20,10,300,36']).toBeTruthy();
    expect(by['search_field@20,10,300,36'].t).toBeUndefined();   // a capital after the first word: could be a name, so no label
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
  const make = (over = {}) => S.createScreenSet({ settings: () => settings, now: () => t, wait: async () => {}, log: { warn() {}, info() {} },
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
  it('a page that never answers frees its slot (a time limit), and the next page is kept', async () => {
    page.evaluate = () => new Promise(() => {});        // stuck for good
    const c = make({ stepMs: { read: 30, shot: 30 } });
    const r = await c.maybeCapture({ id: 's-1', page });
    expect(r.error).toMatch(/reading the page took over/);
    expect(c.status().busy).toBe(0);
  });
  it('a page that is not kept does not use up the 20 s slot', async () => {
    const real = page.evaluate;
    page.evaluate = async (code) => (code === S.CAPTURE_JS ? { ...capOk, elements: [] } : 0);   // a 403 page: no controls
    const c = make();
    expect(await c.maybeCapture({ id: 's-1', page })).toEqual({ skipped: 'no controls on screen' });
    page.evaluate = real; t += 2_000;
    expect(await c.maybeCapture({ id: 's-1', page })).toEqual({ sent: true, elements: 1 });
  });
  it('an app that refuses or is away is counted, never thrown', async () => {
    const c = make({ fetchImpl: async () => ({ ok: false, status: 507, text: async () => 'Not enough disk space' }) });
    const r = await c.maybeCapture({ id: 's-1', page });
    expect(r.error).toMatch(/www.facebook.com: .*507: Not enough disk space/);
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

describe('a label with a name in it is left out (social sites)', () => {
  it('keeps "Plaatsen" and "Send message", drops "Remove Jan from group"', () => {
    page('<div role="button" id="a">Plaatsen</div><div role="button" id="b">Send message</div><div role="button" id="c">Remove Jan from group</div>');
    rect(doc.getElementById('a'), 10, 10, 100, 30); rect(doc.getElementById('b'), 10, 50, 100, 30); rect(doc.getElementById('c'), 10, 90, 160, 30);
    const c = win.eval(S.CAPTURE_JS);
    expect(c.elements.map((e) => e.t)).toEqual(['Plaatsen', 'Send message', undefined]);
  });
});

describe('every page a session loads (LeadFlow runs, agent runs, the owner\'s own browsing)', () => {
  it('waits until the page is still, then keeps it once; a page in a frame does not count', async () => {
    const handlers = {};
    const pg = { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); }, isClosed: () => false };
    const calls = [];
    const set = S.createScreenSet({ settings: () => ({ screenSetOn: true, screenSetUrl: 'https://x', screenSetKey: 'k' }), log: { warn() {}, info() {} } });
    set.maybeCapture = undefined;
    const c = S.createScreenSet({ settings: () => ({ screenSetOn: true, screenSetUrl: 'https://x', screenSetKey: 'k' }), log: { warn() {}, info() {} } });
    // spy: replace the page's evaluate so maybeCapture's capture is visible
    pg.evaluate = async (code) => { calls.push(code === S.CAPTURE_JS ? 'capture' : 'other'); return code === S.CAPTURE_JS ? { url: 'https://www.facebook.com/', host: 'www.facebook.com', vw: 1280, vh: 720, elements: [], skip: null } : 0; };
    expect(c.watch({ id: 's-w', page: pg }, { settleMs: 20 })).toBe(true);
    expect(c.watch({ id: 's-w', page: pg }, { settleMs: 20 })).toBe(false);          // once per page
    handlers.load[0](); handlers.framenavigated[0]({ parentFrame: () => null }); handlers.framenavigated[0]({ parentFrame: () => ({}) });
    await new Promise((r) => setTimeout(r, 80));
    expect(calls.filter((x) => x === 'capture')).toHaveLength(1);
    // a page a walk is driving is left to the walk (measured 2026-12-05: every walk screen arrived twice)
    pg.__gbsWalking = true; handlers.load[0]();
    await new Promise((r) => setTimeout(r, 80));
    expect(calls.filter((x) => x === 'capture')).toHaveLength(1);
  });
});

describe('collection walks (screenWalks.js): read-only, per platform, desktop and mobile', () => {
  const W = require('../src/screenWalks');
  function fakePage({ missing = [] } = {}) {
    const log = []; let vp = { width: 1280, height: 720 };
    const loc = (sel) => ({ first: () => ({
      click: async () => { if (missing.some((m) => sel.includes(m))) throw new Error('not found'); log.push(`click ${sel.slice(0, 40)}`); },
      fill: async (t) => log.push(`fill ${t}`), press: async (k) => log.push(`press ${k}`), hover: async () => log.push('hover'),
    }) });
    return { log, goto: async (u) => log.push(`go ${u}`), waitForTimeout: async () => {}, locator: loc, keyboard: { press: async (k) => log.push(`key ${k}`) },
      mouse: { wheel: async (x, y) => log.push(`wheel ${y}`) }, viewportSize: () => vp, setViewportSize: async (v) => { vp = v; log.push(`viewport ${v.width}`); } };
  }
  it('every walk only goes, waits, keeps, searches, clicks named targets, presses Escape or scrolls', () => {
    const ok = new Set(['go', 'wait', 'shot', 'search', 'click', 'key', 'scroll', 'in', 'optional']);
    for (const [p, steps] of Object.entries(W.walks(3))) {
      for (const st of steps) {
        for (const k of Object.keys(st)) expect(ok.has(k), `${p}: ${k}`).toBe(true);
        if (st.key) expect(st.key).toBe('Escape');
        if (st.click) expect(st.click.selector).toBeTruthy();
        if (st.go) expect(st.go).toMatch(/^https:\/\//);
      }
      expect(steps.some((s) => s.shot), p).toBe(true);
      // nothing that acts on an account
      expect(JSON.stringify(steps)).not.toMatch(/like|post|comment|send|join|follow|share|publish|submit/i);
    }
  });
  it('the Maps walk: search, keep each step; mobile at 412 px and back; a missing result is skipped', async () => {
    const pg = fakePage({ missing: ['/maps/place/'] });
    const kept = [];
    const r = await W.runWalk(pg, 'google.com/maps', 'mobile', { capture: async (page, label) => { kept.push(label); return { sent: true }; }, pause: async () => {}, log: { info() {} }, seed: 0 });
    expect(pg.log[0]).toBe('viewport 412');
    expect(pg.log.at(-1)).toBe('viewport 1280');
    expect(pg.log).toContain('fill kapper Utrecht'); expect(pg.log).toContain('press Enter');
    expect(kept[0]).toBe('maps home'); expect(r.kept).toBe(kept.length); expect(r.errors).toEqual([]);
  });
  it('a cookie wall drawn late is still passed: consent is tried again until it clicks', async () => {
    let n = 0; const waits = [];
    const pg = { waitForTimeout: async (ms) => waits.push(ms) };
    expect(await W.passConsent(pg, async () => (++n === 2 ? 'alles accepteren' : null))).toBe('alles accepteren');
    expect(n).toBe(2); expect(waits).toEqual([1200, 1200, 2500]);
    expect(await W.passConsent(pg, async () => null)).toBe(null);
  });
  it('a profile that is not signed in stops the walk at the first login page', async () => {
    const pg = fakePage(); let shots = 0;
    const r = await W.runWalk(pg, 'facebook.com', 'desktop', { capture: async () => { shots++; return { skipped: 'password field' }; }, pause: async () => {}, log: { info() {} } });
    expect(shots).toBe(1); expect(r.notSignedIn).toBe(true); expect(pg.__gbsWalking).toBe(false);
  });
  it('the page is marked as walked only while the walk runs', async () => {
    const pg = fakePage(); let during = null;
    await W.runWalk(pg, 'google.com', 'desktop', { capture: async (page) => { during = page.__gbsWalking; return { sent: true }; }, pause: async () => {}, log: { info() {} } });
    expect(during).toBe(true); expect(pg.__gbsWalking).toBe(false);
  });
  it('a phone page is not resized and gets no cookie clicker (the navigate of the phone accepts walls itself)', async () => {
    const pg = fakePage(); pg.onDevice = true; let consents = 0;
    await W.runWalk(pg, 'google.com', 'mobile', { capture: async () => ({ sent: true }), pause: async () => {}, log: { info() {} }, consent: async () => { consents++; return null; } });
    expect(pg.log.some((l) => l.startsWith('viewport'))).toBe(false); expect(consents).toBe(0);
  });
  it('only the big platforms: no AutoScout24 (the WONKWINK collector goes through it), no Useme', () => {
    expect(W.PLATFORMS).not.toContain('autoscout24.nl'); expect(W.PLATFORMS).not.toContain('useme.com');
    for (const p of ['youtube.com', 'x.com', 'tiktok.com']) expect(W.PLATFORMS).toContain(p);
    expect(W.NEEDS_LOGIN.has('x.com') && W.NEEDS_LOGIN.has('tiktok.com') && !W.NEEDS_LOGIN.has('youtube.com')).toBe(true);
  });
  it('where each walk runs: login platforms on the phone only, public ones on the server for desktop', async () => {
    const runs = [];
    const set = { status: () => ({ on: true }), maybeCapture: async (s) => { runs.push(s.id); return { sent: true }; } };
    let serverOpens = 0;
    const w = W.createWalker({
      screenSet: set, log: { info() {}, warn() {} }, pause: async () => {},
      openSession: async () => { serverOpens++; return { id: 'srv', page: fakePage(), close: async () => {} }; },
      openDeviceSession: async (site) => { const pg = fakePage(); pg.onDevice = true; return { id: 'walk-1', page: pg, capture: { id: 'walk-1', ring: {} }, device: 'SM-F926B', site }; },
    });
    await w.start({ platforms: ['facebook.com', 'google.com'] });
    for (let i = 0; i < 50 && w.status().running; i++) await new Promise((r) => setTimeout(r, 20));
    const done = w.status().last.done;
    const fbDesk = done.find((d) => d.platform === 'facebook.com' && d.form === 'desktop');
    expect(fbDesk.skippedWalk).toMatch(/login is on the phone/);
    expect(done.find((d) => d.platform === 'facebook.com' && d.form === 'mobile').where).toBe('SM-F926B');
    expect(done.find((d) => d.platform === 'google.com' && d.form === 'desktop').where).toBe('server');
    expect(done.find((d) => d.platform === 'google.com' && d.form === 'mobile').where).toBe('SM-F926B');
    expect(serverOpens).toBe(1);
    expect(runs).toContain('walk-1'); expect(runs).toContain('srv:walk');
  });
  it('phone offline: a login platform waits, a public one walks on the server at phone size', async () => {
    const set = { status: () => ({ on: true }), maybeCapture: async () => ({ sent: true }) };
    const srv = fakePage();
    const w = W.createWalker({ screenSet: set, log: { info() {}, warn() {} }, pause: async () => {},
      openSession: async () => ({ id: 'srv', page: srv, close: async () => {} }),
      openDeviceSession: async () => ({ skip: 'no phone with a home connection is online' }) });
    await w.start({ platforms: ['instagram.com', 'google.com'], forms: ['mobile'] });
    for (let i = 0; i < 50 && w.status().running; i++) await new Promise((r) => setTimeout(r, 20));
    const done = w.status().last.done;
    expect(done[0].skippedWalk).toMatch(/no phone/);
    expect(done[1].where).toBe('server'); expect(srv.log).toContain('viewport 412');
  });
  it('the walker: one at a time, only known platforms, never while collection is off', async () => {
    let opened = 0;
    const set = { status: () => ({ on: true }), maybeCapture: async () => ({ sent: true }) };
    const w = W.createWalker({ screenSet: set, log: { info() {}, warn() {} }, openSession: async () => { opened++; return { id: 's-1', page: fakePage(), close: async () => {} }; } });
    await expect(w.start({ platforms: ['myspace.com'] })).rejects.toThrow(/no walk for myspace.com/);
    expect(await w.start({ platforms: ['google.com'], forms: ['desktop'] })).toEqual({ started: true, platforms: ['google.com'], forms: ['desktop'] });
    await expect(w.start({})).rejects.toThrow(/already running/);
    const off = W.createWalker({ screenSet: { status: () => ({ on: false }) }, openSession: async () => ({}) });
    await expect(off.start({})).rejects.toThrow(/collection is off/);
  });
});

describe('the nightly walk (owner 2026-12-06: "add a daily walk at night")', () => {
  const W = require('../src/screenWalks');
  const at = (iso) => new Date(iso);
  const on = { screenSetOn: true, screenSetWalkNightly: true, screenSetWalkHour: 3, screenSetWalkLast: '' };
  it('is due from 03:00 Warsaw time for three hours, once a night', () => {
    expect(W.nightlyDue(on, at('2026-12-06T01:59:00Z'))).toBe(null);                // 02:59 in Warsaw (UTC+1)
    expect(W.nightlyDue(on, at('2026-12-06T02:05:00Z'))).toBe('2026-12-06');        // 03:05
    expect(W.nightlyDue(on, at('2026-12-06T04:50:00Z'))).toBe('2026-12-06');        // 05:50
    expect(W.nightlyDue(on, at('2026-12-06T05:05:00Z'))).toBe(null);                // 06:05
    expect(W.nightlyDue({ ...on, screenSetWalkLast: '2026-12-06' }, at('2026-12-06T02:05:00Z'))).toBe(null);
    expect(W.nightlyDue({ ...on, screenSetWalkNightly: false }, at('2026-12-06T02:05:00Z'))).toBe(null);
    expect(W.nightlyDue({ ...on, screenSetOn: false }, at('2026-12-06T02:05:00Z'))).toBe(null);
    expect(W.nightlyDue({ ...on, screenSetWalkHour: 23 }, at('2026-12-06T23:30:00Z'))).toBe('2026-12-07'); // 00:30 next day, inside 23:00+3h
  });
  it('writes the night down before starting, so it never walks twice; waits while a walk runs', async () => {
    let cfg = { ...on }; const started = [];
    let running = false;
    const walker = { status: () => ({ running }), start: async (o) => { started.push(o); return { started: true }; } };
    const n = W.createNightly({ settings: () => cfg, save: (p) => { cfg = { ...cfg, ...p }; }, walker, log: { info() {}, warn() {} }, now: () => Date.parse('2026-12-06T02:05:00Z') });
    running = true; expect(await n.tick()).toBe(null); expect(started).toHaveLength(0);
    running = false; expect(await n.tick()).toEqual({ started: true });
    expect(cfg.screenSetWalkLast).toBe('2026-12-06');
    expect(await n.tick()).toBe(null); expect(started).toHaveLength(1);
  });
});
