/*
 * REPLAYS (owner 2026-12-30): "when Claude already did such a run it can trigger the replay instead of doing all
 * the steps again, only the input changes", on Facebook as much as on Google.
 *
 * The sites here behave like the ones measured in the owner's own runs: m.facebook.com has div(button) controls
 * and no links, "Join" many times over, a list that is still the old one for a moment after a tab is opened, and
 * a box in the way. Every test drives the real recorder, store and runner through the calls the tools make.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createReplayService } from '../src/replayService.js';
import { blankText, blankUrl, fill, sends, sendingName, siteOf } from '../src/replays.js';
import { findTarget, describe as describeEl } from '../src/replayMatch.js';

const el = (text, more = {}) => ({ tag: 'div', role: 'button', text, left: 20, top: 0, ...more });
const field = (name, more = {}) => ({ tag: 'input', type: 'text', role: '', text: '', placeholder: name, editable: true, left: 20, top: 0, ...more });

/* ── Sites ── */
function facebook(log) {
  const groupsFor = (q) => [`${q} Nederland`, `Alles over ${q}`, `${q} vraag en aanbod`, `Vrienden van ${q}`];
  const s = { url: 'about:blank', view: 'blank', q: '', stale: 0, box: false, text: '', posts: [], joined: [] };
  const lists = {
    blank: () => [],
    search: () => [el('󳃟'), field('Search...')],
    all: () => [el('󳃟'), field('Search...', { value: s.q }), el('All', { role: 'tab' }), el('Posts', { role: 'tab', left: 80 }), el('Groups', { role: 'tab', left: 140 }), el('Join', { left: 300 }), el('Add friend')],
    groups: () => [el('󳃟'), field('Search...'), ...groupsFor(s.q).flatMap((g) => [el(g, { role: 'heading' }), el(s.joined.includes(g) ? 'Joined' : 'Join', { left: 300, group: g })])],
    group: () => [el('󳃟'), el('Write something...'), el('like, double tap and hold for more reactions'), el('Comment as My-app.engineer')],
    composer: () => [el('󳃟'), { tag: 'div', role: 'textbox', editable: true, label: "What's on your mind?", text: '', left: 20 }, el('Post', { left: 300 })],
    login: () => [field('Mobile number or email'), field('Password', { type: 'password' }), el('Log in')],
  };
  const site = {
    s, signedOut: false,
    goto(url) {
      s.url = url; const u = new URL(url);
      if (site.signedOut) { s.view = 'login'; s.url = 'https://m.facebook.com/login/'; return; }
      s.view = u.pathname.startsWith('/groups/') ? 'group' : u.pathname === '/me' ? 'composer' : 'search';
    },
    elements() {
      if (s.box) return [...lists[s.view](), el('Not now')].filter((e) => e.text === 'Not now' || e.text === '󳃟');
      if (s.stale > 0) { s.stale -= 1; return lists[s.prev](); }
      return lists[s.view]();
    },
    click(e) {
      log.push(`click ${e.text}`);
      if (e.text === 'Not now') s.box = false;
      else if (e.text === 'Groups') { s.prev = s.view; s.view = 'groups'; s.stale = 2; }
      else if (e.text === 'Join') s.joined.push(e.group || 'WRONG LIST');
      else if (e.role === 'heading') { s.view = 'group'; s.name = e.text; s.url = 'https://m.facebook.com/groups/1/'; }
      else if (e.text === 'Write something...') s.view = 'composer';
      else if (e.text === 'Post') { s.posts.push(s.text); s.view = 'group'; }
    },
    type(e, text, submit) {
      if (s.view === 'composer') { s.text = text; return; }
      s.q = text; if (submit) { s.view = 'all'; s.url = `https://m.facebook.com/search_results/?q=${encodeURIComponent(text)}`; }
    },
    read: () => (s.view === 'group' ? `${s.name || 'Group'} · Public group. ${s.posts.join(' ')} ${'Lots of posts here. '.repeat(20)}` : s.view === 'groups' ? groupsFor(s.q).join(' · Public group · 21K members · ').repeat(4) : `${s.view} page `.repeat(20)),
  };
  return site;
}
function maps(log) {
  const s = { url: 'about:blank', q: '', open: '' };
  const shops = () => { const [kind, ...city] = s.q.split(' '); return ['Studio A', 'Salon B', 'Studio C', 'Salon D'].map((n) => `${n} ${kind} ${city.join(' ')}`); };
  return {
    s, ignoresInput: false,
    goto(url) { s.url = url; s.open = ''; const m = /search\/([^/?]+)/.exec(url); s.q = m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : ''; if (this.ignoresInput) s.q = 'kapper Hilversum'; },
    elements() { return [{ tag: 'input', type: 'text', id: 'searchboxinput', text: '', placeholder: 'Search Google Maps', editable: true, left: 10 }, ...shops().map((n) => ({ tag: 'a', text: n, href: `/maps/place/${encodeURIComponent(n)}`, left: 10 }))]; },
    click(e) { log.push(`click ${e.text}`); s.open = e.text; s.url = `https://www.google.com/maps/place/${encodeURIComponent(e.text)}`; },
    type(e, t) { s.q = t; },
    read: () => (s.open ? `${s.open}. Phone 012-345678. ${'Opening hours and reviews. '.repeat(15)}` : `Results for ${s.q}: ${shops().join(', ')}. ${'Rated 4.8 by many people. '.repeat(15)}`),
  };
}

/* The session endpoints, as the browser_ tools and the runner both call them. */
function browser(site, log) {
  const sessions = new Map(); let n = 0;
  const api = async ({ method, path: p, body }) => {
    const ok = (data) => ({ ok: true, data }); const no = (error) => ({ ok: false, data: { error } });
    if (p === '/v1/sessions') { n += 1; const id = `s-test-${n}`; sessions.set(id, {}); log.push('open session'); return ok({ sessionId: id, profile: (body && body.profile) || 'default' }); }
    const [, id, what] = /^\/v1\/sessions\/([^/?]+)\/?([^?]*)/.exec(p); const ses = sessions.get(id);
    if (!ses) return no('no such session');
    if (method === 'DELETE') { sessions.delete(id); return ok({ closed: true }); }
    const at = (i) => ses.els[i - 1];
    if (what === 'navigate') { site.goto(body.url); return ok({ url: site.s.url }); }
    if (what === 'analyze') { ses.els = site.elements().map((e, i) => ({ ...e, index: i + 1 })); return ok({ url: site.s.url, title: 'page', elements: ses.els }); }
    if (what === 'click') { if (body.text != null) { const e = site.elements().find((x) => x.text.includes(body.text)); if (!e) return no('no such text'); site.click(e); } else site.click(at(body.index)); if (site.crash) { const c = site.crash; site.crash = null; return no(c); } return ok({ url: site.s.url }); }
    if (what === 'type') { log.push(`type ${body.text}`); site.type(at(body.index), body.text, body.submit); return ok({ url: site.s.url }); }
    if (what === 'content') try { return ok({ url: site.s.url, title: 'page', content: site.read(), ...(site.facts ? site.facts() : {}) }); } catch (e) { return no(e.message); }
    if (what === 'status') return ok({ url: site.s.url, title: 'page', humanCheck: !!site.check });
    if (what === 'keys' && body.key === 'Back' && site.back) { site.back(); return ok({ url: site.s.url }); }
    if (what === 'scroll' || what === 'keys' || what === 'wait') return ok({ url: site.s.url });
    return no(`unknown ${what}`);
  };
  return { api, sessions };
}

let dir; let log;
const OWNER = { owner: 'dana' };
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-replays-')); log = []; });

function setup(site, opts = {}) {
  const b = browser(site, log);
  let t = 1.8e12;
  const svc = createReplayService({ dir, requestApi: b.api, now: () => t, wait: async (ms) => { t += ms; await new Promise((r) => setImmediate(r)); }, ...opts });
  /* Claude, driving by hand through the connector. */
  const hand = (client = OWNER) => {
    let sid;
    const ROUTE = { browser_open: ['POST', '/v1/sessions'], browser_navigate: ['POST', 'navigate'], browser_analyze: ['GET', 'analyze?x=1'], browser_click: ['POST', 'click'], browser_type: ['POST', 'type'], browser_read: ['GET', 'content'], browser_scroll: ['POST', 'scroll'], browser_close: ['DELETE', ''] };
    const c = async (tool, args = {}) => {
      const [method, p] = ROUTE[tool];
      const r = await b.api({ method, path: p.startsWith('/') ? p : `/v1/sessions/${sid}/${p}`, body: args });
      if (!r.ok) throw new Error(r.data.error);
      if (tool === 'browser_open') sid = r.data.sessionId;
      return { data: r.data, note: svc.observe({ client, tool, args: { ...args, ...(tool === 'browser_open' ? {} : { sessionId: sid }) }, data: r.data, sessionId: tool === 'browser_open' ? undefined : sid }) };
    };
    /* look, then act on the thing with this name */
    const on = async (name, nth = 0) => { const { data } = await c('browser_analyze'); const hits = data.elements.filter((e) => [e.text, e.placeholder, e.label].includes(name)); expect(hits[nth], `"${name}" on the page`).toBeTruthy(); return hits[nth].index; };
    return { c, on, use: (id) => { sid = id; }, get sid() { return sid; } };
  };
  const run = async (body) => { const r = svc.runner.start('dana', body, 'Bearer k'); await r.task; return svc.runner.report(r); };
  const save = (sid, body) => svc.store.save('dana', svc.recorder.get(sid), body).replay;
  return { ...b, svc, hand, run, save };
}

async function findGroups(w, topic = 'loodgieters') {
  const h = w.hand();
  await h.c('browser_open', { profile: 'facebook-watch' });
  await h.c('browser_navigate', { url: 'https://m.facebook.com/search/groups/' });
  await h.c('browser_type', { index: await h.on('Search...'), text: topic, submit: true });
  await h.c('browser_click', { index: await h.on('Groups') });
  await h.c('browser_analyze'); await h.c('browser_analyze');
  await h.c('browser_read');
  return h;
}

describe('Facebook: done once, repeated with another topic', () => {
  it('finds the groups for a new topic, through controls that have no links and no ids', async () => {
    const w = setup(facebook(log));
    const h = await findGroups(w);
    const r = w.save(h.sid, { name: 'FB groups', inputs: [{ name: 'topic', example: 'loodgieters' }] });
    log.length = 0;
    const out = await w.run({ replayId: r.id, inputs: { topic: 'kappers' } });
    expect(out.state).toBe('done');
    expect(log).toEqual(['open session', 'type kappers', 'click Groups']);
    expect(out.result[0].text).toContain('Alles over kappers');
    expect(out.result[0].text).not.toContain('loodgieters');
    expect(w.sessions.size).toBe(1);   // its own session is closed again; the one opened by hand is not touched
  });

  it('closes a "Not now" box that is in the way, and says so', async () => {
    const site = facebook(log); const w = setup(site);
    const h = await findGroups(w);
    const r = w.save(h.sid, { name: 'FB groups', inputs: [{ name: 'topic', example: 'loodgieters' }] });
    site.s.box = true;
    const out = await w.run({ replayId: r.id, inputs: { topic: 'kappers' } });
    expect(out.state).toBe('done');
    expect(out.notes.join()).toContain('Not now');
  });

  it('joins in the RIGHT list: a tab that still shows the old list for a moment is not clicked in', async () => {
    const site = facebook(log); const w = setup(site);
    const h = await findGroups(w);
    await h.c('browser_click', { index: await h.on('Join', 1) });
    const r = w.save(h.sid, { name: 'join second', inputs: [{ name: 'topic', example: 'loodgieters' }] });
    site.s.joined = [];
    const out = await w.run({ replayId: r.id, inputs: { topic: 'kappers' }, send: true });
    expect(out.state).toBe('done');
    expect(site.s.joined).toEqual(['Alles over kappers']);
  });

  it('a signed-out profile is named as that, the session waits, and the run goes on after the sign-in', async () => {
    const site = facebook(log); const w = setup(site);
    const h = await findGroups(w);
    const r = w.save(h.sid, { name: 'FB groups', inputs: [{ name: 'topic', example: 'loodgieters' }] });
    site.signedOut = true;
    const out = await w.run({ replayId: r.id, inputs: { topic: 'kappers' } });
    expect(out).toMatchObject({ state: 'failed', reason: 'signed_out' });
    expect(out.error).toContain('facebook-watch');
    site.signedOut = false;
    const more = await w.run({ runId: out.runId });
    expect(more.state).toBe('done');
    expect(more.result[0].text).toContain('kappers');
  });
});

describe('Posting: what is sent is sent once, and only when asked', () => {
  async function postOnce(site) {
    const w = setup(site); const h = w.hand();
    await h.c('browser_open', {});
    await h.c('browser_navigate', { url: 'https://m.facebook.com/groups/1/' });
    await h.c('browser_click', { index: await h.on('Write something...') });
    await h.c('browser_type', { index: await h.on("What's on your mind?"), text: 'Hello group' });
    await h.c('browser_click', { index: await h.on('Post') });
    await h.c('browser_read');
    const r = w.save(h.sid, { name: 'post in group', inputs: [{ name: 'message', example: 'Hello group' }] });
    site.s.posts = [];
    return { w, r };
  }

  it('without send it fills in everything, stops before Post, and posts after send: true', async () => {
    const site = facebook(log); const { w, r } = await postOnce(site);
    const out = await w.run({ replayId: r.id, inputs: { message: 'New app is live' } });
    expect(out.state).toBe('waiting_to_send');
    expect(site.s.posts).toEqual([]);
    expect(site.s.text).toBe('New app is live');
    await expect(w.run({ runId: out.runId })).rejects.toThrow(/send: true/);
    const sent = await w.run({ runId: out.runId, send: true });
    expect(sent.state).toBe('done');
    expect(site.s.posts).toEqual(['New app is live']);
  });

  it('the same message is refused a second time, another one is not', async () => {
    const site = facebook(log); const { w, r } = await postOnce(site);
    await w.run({ replayId: r.id, inputs: { message: 'One' }, send: true });
    await expect(w.run({ replayId: r.id, inputs: { message: ' one ' }, send: true })).rejects.toThrow(/already sent/);
    await w.run({ replayId: r.id, inputs: { message: 'Two' }, send: true });
    expect(site.s.posts).toEqual(['One', 'Two']);
  });

  it('an error right after Post is reported as "may have been sent", and going on does not click Post again', async () => {
    const site = facebook(log); const { w, r } = await postOnce(site);
    const click = site.click; site.click = (e) => { click(e); if (e.text === 'Post') site.crash = 'the page went away'; };
    const out = await w.run({ replayId: r.id, inputs: { message: 'Once' }, send: true });
    expect(out.state).toBe('failed');
    expect(out.next).toMatch(/may have been sent/);
    expect(out.sent).toHaveLength(1);
    const more = await w.run({ runId: out.runId, send: true });
    expect(more.state).toBe('done');
    expect(site.s.posts).toEqual(['Once']);
  });

  it('a sending button that got another name is never guessed', async () => {
    const site = facebook(log); const { w, r } = await postOnce(site);
    const els = site.elements; site.elements = () => els().map((e) => (e.text === 'Post' ? { ...e, text: 'Boost' } : e));
    const out = await w.run({ replayId: r.id, inputs: { message: 'x y z' }, send: true });
    expect(out).toMatchObject({ state: 'failed', reason: 'not_found' });
    expect(log).not.toContain('click Boost');
    expect(out.page.sees.join()).toContain('Boost');
  });

  it('knows sending steps from others, in the languages of the owner', () => {
    const c = (name, more = {}) => ({ do: 'click', target: { name, ...more } });
    const msg = { do: 'type', target: { name: 'Comment as My-app.engineer', tag: 'textarea' }, text: 'hi' };
    for (const n of ['Post', 'Join', 'Send', 'Lid worden', 'Plaatsen', 'Opublikuj', 'Wyślij', 'like, double tap and hold for more reactions', 'Place order']) expect(sends(c(n), []), n).toBe(true);
    for (const n of ['Posts', 'Post a status update', 'Groups', 'Comment as My-app.engineer', 'Next', 'Write something...', 'Joined groups']) expect(sends(c(n), []), n).toBe(false);
    expect(sends(c('Comment'), [msg])).toBe(true);
    expect(sends(c('󱛅'), [msg])).toBe(true);                             // the arrow beside a message box has no name
    expect(sends({ do: 'key', key: 'Enter' }, [msg])).toBe(true);
    expect(sends({ do: 'type', target: { name: 'Search...', tag: 'input' }, text: 'x', submit: true }, [])).toBe(false);
  });
});

describe('Google Maps: the first result has another name every time', () => {
  async function openFirst(w) {
    const h = w.hand();
    await h.c('browser_open', {});
    await h.c('browser_navigate', { url: 'https://www.google.com/maps/search/kapper+Hilversum' });
    await h.c('browser_read');
    await h.c('browser_click', { index: await h.on('Salon B kapper Hilversum') });
    await h.c('browser_read');
    return h;
  }
  const inputs = [{ name: 'lead_type', example: 'kapper' }, { name: 'city', example: 'Hilversum' }];

  it('both inputs change, with letters an address must escape, and the second result is opened by its place', async () => {
    const w = setup(maps(log)); const h = await openFirst(w);
    const r = w.save(h.sid, { name: 'maps lead', inputs, byPosition: [3] });
    const out = await w.run({ replayId: r.id, inputs: { lead_type: 'fryzjer', city: 'Łódź & okolice' } });
    expect(out.state).toBe('done');
    expect(out.result[1].text).toContain('Salon B fryzjer Łódź & okolice');
    expect(out.notes.join()).toContain('item 2 of the list');
  });

  it('a site that ignores the new input is not called a success', async () => {
    const site = maps(log); const w = setup(site); const h = await openFirst(w);
    const r = w.save(h.sid, { name: 'maps lead', inputs, byPosition: [3] });
    site.ignoresInput = true;
    const out = await w.run({ replayId: r.id, inputs: { lead_type: 'fryzjer', city: 'Bartoszyce' } });
    expect(out.state).toBe('done_with_doubts');
    expect(out.doubts[0]).toMatch(/word for word/);
    expect(w.svc.store.card(w.svc.store.get('dana', r.id)).health).toMatch(/worked 0 of 1/);
  });

  it('a page that is just navigating is read again; a click is never repeated for it', async () => {
    const w0 = maps(log); const w = setup(w0); const h = await openFirst(w);
    const r = w.save(h.sid, { name: 'maps lead', inputs });
    const read = w0.read; let broken = 2; let clicks = 0;
    w0.read = () => { if (broken > 0) { broken -= 1; throw new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation'); } return read(); };
    const out = await w.run({ replayId: r.id, inputs: { lead_type: 'fryzjer', city: 'Bartoszyce' } });
    expect(out.state).toBe('done');
    const click = w0.click; w0.click = (e) => { clicks += 1; click(e); w0.crash = 'Execution context was destroyed, most likely because of a navigation'; };
    const again = await w.run({ replayId: r.id, inputs: { lead_type: 'fryzjer', city: 'Olsztyn' } });
    expect(again.state).toBe('failed');
    expect(clicks).toBe(1);
  });

  it('a human check is told to the owner, not retried', async () => {
    const site = maps(log); const w = setup(site); const h = await openFirst(w);
    const r = w.save(h.sid, { name: 'maps lead', inputs });
    site.elements = () => []; site.check = true;
    const out = await w.run({ replayId: r.id, inputs: { lead_type: 'fryzjer', city: 'Bartoszyce' } });
    expect(out).toMatchObject({ state: 'failed', reason: 'human_check' });
  });
});

describe('When a site changed: Claude finishes by hand and the replay is repaired', () => {
  it('the steps of the run and the ones by hand are one recording; the inputs stay inputs', async () => {
    const site = facebook(log); const w = setup(site);
    const h = await findGroups(w);
    const r = w.save(h.sid, { name: 'FB groups', inputs: [{ name: 'topic', example: 'loodgieters' }] });
    const els = site.elements; const click = site.click;
    site.elements = () => els().map((e) => (e.text === 'Groups' ? { ...e, text: 'Communities' } : e));
    site.click = (e) => click(e.text === 'Communities' ? { ...e, text: 'Groups' } : e);
    const out = await w.run({ replayId: r.id, inputs: { topic: 'kappers' } });
    expect(out).toMatchObject({ state: 'failed', reason: 'not_found', failedStep: { n: 3 } });
    expect(out.page.sees.join()).toContain('Communities');
    const more = w.hand(); more.use(out.sessionId);
    await more.c('browser_click', { index: await more.on('Communities') });
    await more.c('browser_analyze'); await more.c('browser_analyze');
    await more.c('browser_read');
    const close = await more.c('browser_close');
    expect(close.note).toContain(r.id);
    const drop = w.svc.recorder.get(out.sessionId).steps.filter((s) => s.do === 'scroll').map((s) => s.n);
    const fixed = w.save(out.sessionId, { replayId: r.id, drop });
    expect(fixed.id).toBe(r.id);
    expect(fixed.steps.map((s) => s.do)).toEqual(['open', 'type', 'click', 'read']);
    const again = await w.run({ replayId: r.id, inputs: { topic: 'schilders' } });
    expect(again.state).toBe('done');
    expect(again.result[0].text).toContain('Alles over schilders');
  });
});

describe('Saving', () => {
  it('refuses an input that was never used, and shows the recorded steps', async () => {
    const w = setup(facebook(log)); const h = await findGroups(w);
    try { w.save(h.sid, { name: 'x', inputs: [{ name: 'topic', example: 'plumbers' }] }); throw new Error('saved'); } catch (e) {
      expect(e.message).toMatch(/never typed, opened or clicked/);
      expect(e.more.recorded.join()).toContain('loodgieters');
    }
  });

  it('never keeps a password, and never saves a sign-in', async () => {
    const site = facebook(log); site.signedOut = true; const w = setup(site); const h = w.hand();
    await h.c('browser_open', {});
    await h.c('browser_navigate', { url: 'https://m.facebook.com/' });
    await h.c('browser_type', { index: await h.on('Password'), text: 'hunter2-secret' });
    expect(JSON.stringify(fs.readdirSync(path.join(dir, 'recordings')).map((f) => fs.readFileSync(path.join(dir, 'recordings', f), 'utf8')))).not.toContain('hunter2');
    expect(() => w.save(h.sid, { name: 'login' })).toThrow(/never signs in/);
  });

  it('a recording outlives a restart; a damaged replay file is not saved over', async () => {
    const w = setup(facebook(log)); const h = await findGroups(w); await h.c('browser_close');
    const w2 = setup(facebook(log));
    w2.save(h.sid, { name: 'after restart', inputs: [{ name: 'topic', example: 'loodgieters' }] });
    fs.writeFileSync(path.join(dir, 'replays.json'), '[{"id":');
    expect(() => w2.save(h.sid, { name: 'other' })).toThrow();
    expect(fs.readFileSync(path.join(dir, 'replays.json'), 'utf8')).toBe('[{"id":');
  });

  it('blanks: whole words only, in typed text and in addresses of every style', () => {
    const i = [{ name: 'city', example: 'Ede' }, { name: 'kind', example: 'kapper' }];
    expect(blankText('Kapper Ede Nederland', i)).toBe('{{kind}} {{city}} Nederland');
    expect(blankUrl('https://x.nl/zoek?q=kapper+Ede&l=nederland', i)).toBe('https://x.nl/zoek?q={{kind|url}}+{{city|url}}&l=nederland');
    expect(blankUrl('https://x.nl/kapper-ede/2', [{ name: 'kind', example: 'Kapper' }, { name: 'city', example: 'Ede!' }])).toBeTruthy();
    const town = [{ name: 'town', example: 'Den Haag' }];
    const slugged = blankUrl('https://x.nl/salons/den-haag', town);
    expect(fill(slugged, { town: 'Łódź Bałuty' })).toBe('https://x.nl/salons/lodz-baluty');
    const post = 'https://www.facebook.com/groups/1/posts/2/?a=b';
    expect(fill(blankUrl(post, [{ name: 'post', example: post }]), { post: 'https://m.facebook.com/x?y=1&z=2' })).toBe('https://m.facebook.com/x?y=1&z=2');
    expect([siteOf('https://m.facebook.com/x'), siteOf('https://www.amazon.co.uk/'), siteOf('https://allegro.pl')]).toEqual(['facebook.com', 'amazon.co.uk', 'allegro.pl']);
  });

  it('a sending button counts only at its own place: with two Joins left, the third is not one of them', () => {
    const many = [el('Join'), el('Join'), el('Join')]; const t = describeEl(many[2], many);
    expect(findTarget(t, many.slice(0, 2), { strict: true })).toBe(null);
    expect(findTarget(t, many.slice(0, 2)).element).toBe(many[1]);
  });
});

describe('A guess never sends', () => {
  it('"Visit" missing from a list that is still loading does not become the "Join" at the same height', () => {
    const list = (n) => [0, 1, 2].flatMap(() => [el('Join'), ...(n ? [el('Visit')] : [])]);
    const t = describeEl(list(true)[1], list(true));
    const avoid = sendingName;
    expect(findTarget(t, list(false), { avoid })).toBe(null);
    expect(findTarget(t, list(false), { avoid, byPosition: true })).toBe(null);
    const results = ['A', 'B', 'C'].map((x) => el(`Shop ${x}`)); const r = describeEl(results[1], results);
    expect(findTarget(r, ['Join', 'Follow', 'Buy'].map((x) => el(x)), { avoid })).toBe(null);
    expect(findTarget(r, ['Bar', 'Foo', 'Baz'].map((x) => el(x)), { avoid }).element.text).toBe('Foo');
  });
});

/* ── Rows, every item, many cities, on a schedule ── */
function directory(log) {
  const shops = (q) => ['A', 'B', 'C', 'D'].map((x, i) => ({ name: `Shop ${x} ${q}`, phone: `012-34567${i}0`, web: `https://www.shop-${x.toLowerCase()}-${q.toLowerCase()}.example/` }));
  const s = { url: 'about:blank', q: '', open: null, extra: [] };
  const all = () => [...shops(s.q), ...s.extra];
  return {
    s, broken: new Set(), pageOf: null,
    goto(url) { const m = /city=([^&]*)/.exec(url); s.url = url; s.open = null; if (m) s.q = decodeURIComponent(m[1].replace(/\+/g, ' ')); s.list = url; },
    elements() { return s.open ? [el('Call'), el('Buy')] : [{ tag: 'a', text: 'Home', href: '/', left: 10 }, ...all().map((x) => ({ tag: 'a', text: x.name, href: `/shop/${encodeURIComponent(x.name)}`, left: 10, x }))]; },
    click(e) { log.push(`click ${e.text}`); if (this.broken.has(e.text)) return; s.open = e.x; s.url = `https://dir.example/shop/${encodeURIComponent(e.text)}`; },
    back() { s.open = null; s.url = s.list; },
    type() {},
    read: () => (s.open ? `Directory\n${s.open.name}\nPhone: ${s.open.phone}\n${'A fine place to visit on any day of the week. '.repeat(3)}` : all().map((x) => `${x.name}\nOpen · 4,${x.name.length % 9} stars · 12 reviews`).join('\n')),
    facts: () => (s.open ? { h1: s.open.name, links: [{ t: 'Website', l: '', h: s.open.web }] } : { h1: '', links: all().map((x) => ({ t: x.name, l: '', h: `https://dir.example/shop/${encodeURIComponent(x.name)}` })) }),
  };
}
async function oneShop(w, city = 'Ede') {
  const h = w.hand();
  await h.c('browser_open', {});
  await h.c('browser_navigate', { url: `https://dir.example/?city=${city}` });
  await h.c('browser_read');
  await h.c('browser_click', { index: await h.on(`Shop A ${city}`) });
  await h.c('browser_read');
  await h.c('browser_close');
  return h;
}
const leads = { name: 'leads', inputs: [{ name: 'city', example: 'Ede' }], fields: [{ name: 'name', example: 'Shop A Ede' }, { name: 'phone', example: '012-3456700' }, { name: 'website', example: 'https://www.shop-a-ede.example/' }], repeat: { from: 3, max: 10 } };

describe('Rows, for every result, for many inputs', () => {
  it('opens every item once, below the one that was opened, and returns a table', async () => {
    const w = setup(directory(log)); const h = await oneShop(w); const r = w.save(h.sid, leads);
    log.length = 0;
    const out = await w.run({ replayId: r.id, inputs: { city: 'Zwolle' } });
    expect(out.state).toBe('done');
    expect(out.rows).toHaveLength(4);
    expect(out.rows[2]).toMatchObject({ name: 'Shop C Zwolle', phone: '012-3456720', website: 'https://www.shop-c-zwolle.example/' });
    expect(out.result).toBeUndefined();   // the table is the answer
    expect(log.filter((l) => l.startsWith('click'))).toEqual(['A', 'B', 'C', 'D'].map((x) => `click Shop ${x} Zwolle`));   // not "Home", nothing twice
    expect((await w.run({ replayId: r.id, inputs: { city: 'Assen' }, max: 2 })).rows).toHaveLength(2);
  });

  it('an item that does not open is named and skipped; the others are still found', async () => {
    const site = directory(log); const w = setup(site); const h = await oneShop(w); const r = w.save(h.sid, leads);
    site.broken.add('Shop B Zwolle');
    const out = await w.run({ replayId: r.id, inputs: { city: 'Zwolle' } });
    expect(out.state).toBe('done');
    expect(out.rows.map((x) => x.name)).toEqual(['Shop A Zwolle', 'Shop C Zwolle', 'Shop D Zwolle']);
    expect(out.skipped.join()).toContain('Shop B Zwolle');
  });

  it('many cities in one call: one session, one table with the city, a bad set of inputs starts nothing', async () => {
    const w = setup(directory(log)); const h = await oneShop(w); const r = w.save(h.sid, leads);
    log.length = 0;
    expect(() => w.svc.runner.start('dana', { replayId: r.id, runs: [{ city: 'Zwolle' }, { town: 'Assen' }] }, 'k')).toThrow(/no input called town/);
    expect(log).toEqual([]);
    const out = await w.run({ replayId: r.id, runs: [{ city: 'Zwolle' }, { city: 'Assen' }, { city: 'Goes' }] });
    expect(out).toMatchObject({ state: 'done', finished: '3 of 3' });
    expect(out.rows).toHaveLength(12);
    expect(out.rows[4]).toMatchObject({ name: 'Shop A Assen', city: 'Assen' });
    expect(log.filter((l) => l === 'open session')).toHaveLength(1);
    expect(w.sessions.size).toBe(0);
  });

  it('a list on one page becomes rows without opening anything', async () => {
    const w = setup(directory(log)); const h = await oneShop(w);
    const r = w.save(h.sid, { name: 'list only', toStep: 2, inputs: [{ name: 'city', example: 'Ede' }], list: true, fields: [{ name: 'name', example: 'Shop A Ede' }, { name: 'reviews', example: '12' }] });
    const out = await w.run({ replayId: r.id, inputs: { city: 'Goes' } });
    expect(out.rows).toHaveLength(4);
    expect(out.rows[1]).toEqual({ name: 'Shop B Goes', reviews: '12', link: 'https://dir.example/shop/Shop%20B%20Goes' });
  });

  it('Facebook groups on the phone: no links, names over two lines, details cut off, two groups with one name', () => {
    const { learnList, readList, rowKey } = require('../src/replayRows');
    const page = {
      url: 'https://www.facebook.com/search_results/?q=x', h1: 'x in groups', links: [{ t: 'Chrome', l: '', h: 'https://www.facebook.com/wui/action/?a=1' }],
      text: 'x in groups\nNear me\nMy groups\nStart Up\nPublic · 46K members · 10+ posts a...\nJoin\nAmbition\nPublic · 54K members · 90+ posts a...\nJoin\nAmbition\nPublic · 16K members · 10+ posts a...\nJoin\nTraders of Weert, Roermond,\nEindhoven and around\nPublic · 1.1K members · 2 posts a d...\nJoin\nJOBS SOUTH\nPublic · 38K members · 3 posts a day\nJoin\nStart Up Eindhoven\nPublic · 16 members\nJoin\nSellers: Allegro,\nAmazon, Etsy , Tik tok, sho...\nPublic · 304 members\nJoin\nLoading…',
      labels: ['Back', 'Start Up, Public · 46K members · 10+ posts a day', 'Join, Start Up', 'Ambition, Public · 54K members · 90+ posts a day', 'Join, Ambition', 'Ambition, Public · 16K members · 10+ posts a day', 'Traders of Weert, Roermond, Eindhoven and around, Public · 1.1K members · 2 posts a day', 'JOBS SOUTH, Public · 38K members · 3 posts a day', 'Start Up Eindhoven, Public · 16 members', 'Sellers: Allegro, Amazon, Etsy , Tik tok, shops and more, Public · 304 members'],
    };
    const want = [
      { group: 'Start Up', details: 'Public · 46K members · 10+ posts a day' }, { group: 'Ambition', details: 'Public · 54K members · 90+ posts a day' }, { group: 'Ambition', details: 'Public · 16K members · 10+ posts a day' },
      { group: 'Traders of Weert, Roermond, Eindhoven and around', details: 'Public · 1.1K members · 2 posts a day' }, { group: 'JOBS SOUTH', details: 'Public · 38K members · 3 posts a day' }, { group: 'Start Up Eindhoven', details: 'Public · 16 members' }, { group: 'Sellers: Allegro, Amazon, Etsy , Tik tok, shops and more', details: 'Public · 304 members' }];
    for (const details of ['Public · 38K members · 3 posts a day', 'Public · 38K members · 3 posts...']) {
      const got = learnList([{ name: 'group', example: 'JOBS SOUTH' }, { name: 'details', example: details }], page);
      expect(got.error).toBeUndefined();
      expect(readList(got.list, page)).toEqual(want);
    }
    expect(new Set(want.map((r) => rowKey(r, 'group', ['group', 'details']))).size).toBe(7);
    expect(rowKey(want[0], 'group')).toBe(rowKey({ ...want[0], details: 'Public · 47K members' }, 'group'));   // for a schedule: one member more is nothing new
    // without labels it still finds every row, only as short as the page shows it
    const { list } = learnList([{ name: 'group', example: 'JOBS SOUTH' }, { name: 'details', example: 'Public · 38K members · 3 posts a day' }], { ...page, labels: [] });
    expect(readList(list, { ...page, labels: [] })).toHaveLength(7);
  });

  it('a directory with rows of different height, an advert between them and a website per row', () => {
    const { learnList, readList } = require('../src/replayRows');
    const rows = [['Bold Barber', '', 'Main 16, 10-035 Town', 'http://bold.example/'], ['Afro Look', '5.0\n(2 reviews)', 'Side 3, 10-521 Town', 'http://afro.example/'], ['Anna B', '1.0\n(1 review)', 'Low 21, 10-601 Town', ''], ['Bold Barber', '', 'Other 9, 10-001 Town', 'http://bold2.example/']];
    const page = {
      url: 'https://dir.example/barber/town', title: 'Barbers', h1: 'Barbers',
      text: `Barbers\nNews\n${rows.map((r, i) => `${r[0]}\n${r[1] ? `${r[1]}\n` : ''}Hairdressers\n${r[2]}\nphone\nwww${i === 0 ? '\nBogus Advert\nCall 882806221' : ''}`).join('\n')}\n5.0\n05.10.2021\nGood`,
      links: [{ t: 'News', l: '', h: 'https://dir.example/a/news.html' }, ...rows.flatMap((r, i) => [{ t: r[0], l: `See details ${r[0]}`, h: `https://dir.example/town,street_${'abcd'[i]}/shop-${'abcd'[i]}.html` }, { t: 'phone', l: '', h: `https://dir.example/town,street_${'abcd'[i]}/shop-${'abcd'[i]}.html#p` }, ...(r[3] ? [{ t: 'www', l: '', h: r[3] }] : []), ...(i === 0 ? [{ t: 'Bogus Advert', l: '', h: 'http://advert.example/' }] : [])])],
    };
    const got = learnList([{ name: 'name', example: 'Afro Look' }, { name: 'address', example: 'Side 3, 10-521 Town' }, { name: 'website', example: 'http://afro.example/' }], page);
    expect(got.error).toBeUndefined();
    expect(readList(got.list, page).map((r) => [r.name, r.address, r.website, r.link.slice(-6)])).toEqual(rows.map((r, i) => [r[0], r[2], r[3], `${'abcd'[i]}.html`]));
    // a review date is not a telephone number
    expect(learnList([{ name: 'name', example: 'Afro Look' }, { name: 'phone', example: '05.10.2021' }], page).error).toBeTruthy();
  });

  it('a table learned on one trade in one town also reads another trade in another town', () => {
    /* Live 2026-12-31: every row has the name, "phone" and "map" with ONE address, and stands under the name of its trade. */
    const { learnList, readList } = require('../src/replayRows');
    const page = (trade, rows) => ({ url: `https://dir.example/${trade}`,
      text: ['Directory', ...rows.flatMap(([n, a]) => [n, '(0 reviews)', trade, a, 'phone', 'map'])].join('\n'),
      links: rows.flatMap(([n, a], i) => { const h = `https://dir.example/region,${encodeURIComponent(a.split(',')[0])}/${i}.html`; return [{ t: n, l: 'See details of the firm', h }, { t: 'phone', l: '', h }, { t: 'map', l: '', h }]; }) });
    const one = page('Hairdressers', [['Art Pink', 'Side 5, 11-200 Oldtown'], ['Jeff', 'Low 9a, 11-200 Oldtown'], ['Edith', 'High 7, 11-200 Oldtown']]);
    const got = learnList([{ name: 'company', example: 'Art Pink' }, { name: 'address', example: 'Side 5, 11-200 Oldtown' }], one);
    expect(got.error).toBeUndefined();
    const other = [['Nova Bakery', 'Main 41a, 11-400 Newtown'], ['Mill', '11-440 Village 3']];
    expect(readList(got.list, page('Bakeries', other)).map((r) => [r.company, r.address])).toEqual(other);
    expect(readList(got.list, one)).toHaveLength(3);
  });

  it('a page that was empty in the recording may be empty again', async () => {
    const site = directory(log); const read = site.read; let blank = true; site.read = () => (blank ? 'No recent searches' : read());
    const w = setup(site); const h = w.hand();
    const job = async (city) => { blank = true; await h.c('browser_open', {}); await h.c('browser_navigate', { url: `https://dir.example/?city=${city}` }); await h.c('browser_read'); };
    await job('Ede'); await h.c('browser_close');
    const r = w.save(h.sid, { name: 'empty', inputs: [{ name: 'city', example: 'Ede' }] });
    expect((await w.run({ replayId: r.id, inputs: { city: 'Goes' } })).doubts || []).toEqual([]);
  });

  it('a column that went empty everywhere is a doubt, not a success', async () => {
    const site = directory(log); const w = setup(site); const h = await oneShop(w); const r = w.save(h.sid, leads);
    const read = site.read; site.read = () => read().replace(/Phone: \S+/g, 'Call us');
    const out = await w.run({ replayId: r.id, inputs: { city: 'Zwolle' } });
    expect(out.state).toBe('done_with_doubts');
    expect(out.doubts.join()).toContain('"phone" is empty in every row');
    expect(w.svc.store.health(w.svc.store.get('dana', r.id))).toMatch(/finished, with a doubt/);
  });

  it('refuses a column whose example is not on the page, and a repeat that would send', async () => {
    const w = setup(directory(log)); const h = await oneShop(w);
    expect(() => w.save(h.sid, { ...leads, fields: [{ name: 'email', example: 'a@b.nl' }] })).toThrow(/was not found/);
    expect(() => w.save(h.sid, { ...leads, sends: [3] })).toThrow(/every item of a list/);
  });
});

describe('The Replays page', () => {
  it('makes a replay of a recent job, renames it, plans it and deletes it, over the routes', async () => {
    const express = require('express');
    const w = setup(directory(log), { now: Date.now }); const h = await oneShop(w);   // the real clock: recordings are cleaned up by file date
    const other = w.hand({ owner: 'somebody' }); await other.c('browser_open'); await other.c('browser_navigate', { url: 'https://dir.example/?q=secret' });
    const app = express(); w.svc.routes(app, (q, _r, next) => { q.client = { owner: 'dana' }; next(); }, express.json());
    const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    const call = async (method, p, body) => (await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json();
    try {
      const { recordings } = await call('GET', '/v1/replays/recordings');
      expect(recordings).toHaveLength(1);   // not the job of somebody else
      expect(recordings[0]).toMatchObject({ sessionId: h.sid, site: 'dir.example' });
      expect(recordings[0].inputs.map((i) => i.example)).toContain('Ede');
      const input = recordings[0].inputs.find((i) => i.example === 'Ede');
      const { saved } = await call('POST', '/v1/replays', { sessionId: h.sid, name: 'Shops', inputs: [{ name: 'city', example: input.example }] });
      expect(saved.name).toBe('Shops');
      expect((await call('GET', '/v1/replays/recordings')).recordings).toEqual([]);
      expect((await call('POST', `/v1/replays/${saved.replayId}`, { name: 'Shops per town' })).name).toBe('Shops per town');
      expect((await call('POST', `/v1/replays/${saved.replayId}`, { name: ' ' })).error).toMatch(/name/);
      expect((await call('POST', '/v1/replays/rp-none', { name: 'x' })).error).toMatch(/no replay/);
      expect((await call('POST', `/v1/replays/${saved.replayId}/schedule`, { every: 'day', at: '07:30', runs: [{ city: 'Goes' }] })).schedule).toContain('every day at 07:30');
      expect((await call('POST', `/v1/replays/${saved.replayId}/schedule`, { every: 'off' })).schedule).toBeUndefined();
      expect(await call('DELETE', `/v1/replays/${saved.replayId}`)).toEqual({ deleted: saved.replayId });
    } finally { await new Promise((ok) => { server.close(ok); server.closeAllConnections(); }); }
  });

  it('suggests what probably changes: searches, towns and messages, never a password', () => {
    const { likelyInputs } = require('../src/replays');
    expect(likelyInputs([
      { do: 'open', url: 'https://jobs.example/find?q=welder&l=Ede&page=2' }, { do: 'type', target: { name: 'Search' }, text: 'Welder' }, { do: 'type', target: { name: 'Email' }, text: 'x', secret: true },
      { do: 'type', target: { name: 'Write a comment' }, text: 'Hello there' }, { do: 'type', target: { name: 'Search' }, text: 'night shift' }, { do: 'open', url: 'not an address' },
    ])).toEqual([{ name: 'search', example: 'welder' }, { name: 'city', example: 'Ede' }, { name: 'message', example: 'Hello there' }, { name: 'search_2', example: 'night shift' }]);
    // the search in the path; a tab called "groups" is not a search
    expect(likelyInputs([{ do: 'open', url: 'https://www.google.com/maps/search/kapper+hilversum/?hl=en' }])).toEqual([{ name: 'search', example: 'kapper hilversum' }]);
    expect(likelyInputs([{ do: 'open', url: 'https://www.facebook.com/search/groups/?q=art%20life' }])).toEqual([{ name: 'search', example: 'art life' }]);
  });
});

describe('On a schedule', () => {
  it('says nothing the first time, tells what is new after that, and says once that it broke', async () => {
    const told = []; const site = directory(log); let t = Date.parse('2027-01-04T05:00:00Z');
    const w = setup(site, { now: () => t, wait: async (ms) => { t += ms; await new Promise((r) => setImmediate(r)); }, notify: (n) => told.push(n.title) });
    const h = await oneShop(w); const r = w.save(h.sid, leads);
    w.svc.setSchedule('dana', r.id, { every: 'day', at: '08:00', runs: [{ city: 'Goes' }] });
    expect(await w.svc.tick('dana', 'k')).toBe(0);                      // six o'clock in Amsterdam
    t = Date.parse('2027-01-04T07:01:00Z'); expect(await w.svc.tick('dana', 'k')).toBe(1);
    expect(await w.svc.tick('dana', 'k')).toBe(0);                      // once a day
    expect(told).toEqual([]);
    site.s.extra = [{ name: 'Shop New', phone: '012-9999999', web: 'https://new.example/' }];
    t += 24 * 3600e3; await w.svc.tick('dana', 'k');
    expect(told).toEqual(['1 new: leads']);
    expect(w.svc.store.get('dana', r.id).schedule.fresh[0]).toMatchObject({ name: 'Shop New' });
    site.elements = () => [];
    t += 24 * 3600e3; await w.svc.tick('dana', 'k'); t += 24 * 3600e3; await w.svc.tick('dana', 'k');
    expect(told).toEqual(['1 new: leads', '"leads" stopped working']);
  });

  it('a replay that sends is never put on a schedule', async () => {
    const w = setup(facebook(log)); const h = await findGroups(w);
    await h.c('browser_click', { index: await h.on('Join') });
    const r = w.save(h.sid, { name: 'join', inputs: [{ name: 'topic', example: 'loodgieters' }] });
    expect(() => w.svc.setSchedule('dana', r.id, { every: 'hour' })).toThrow(/never happens by itself/);
  });
});

describe('An app on the phone', () => {
  function phone() {
    const s = { pkg: '', view: 'chats', chat: '', draft: '', sent: [], locked: false };
    const e = (i, text, more = {}) => ({ i, role: 'button', text, desc: '', hint: '', id: '', editable: false, enabled: true, bounds: [0, i * 100, 500, 90], ...more });
    const screen = () => (s.view === 'chats' ? [e(0, 'Search'), e(1, 'Anna'), e(2, 'Bram'), e(3, 'Cees')]
      : [e(0, '', { desc: 'Back' }), e(1, s.chat), e(2, s.draft, { editable: true, hint: 'Message', role: 'edit' }), e(3, '', { desc: 'Send' })]);
    const api = async ({ path: p, body = {} }) => {
      const ok = (d) => ({ ok: true, data: { ...d, device: 'Fold' } }); const op = p.replace('/v1/apps/', '');
      if (op === 'status') return ok({ locked: s.locked });
      if (s.locked) return { ok: false, data: { error: 'The phone is locked.' } };
      if (op === 'open') { s.pkg = 'com.chat.app'; s.view = 'chats'; return ok({ pkg: s.pkg, label: 'Chat' }); }
      if (op === 'read') return ok({ pkg: s.pkg, label: 'Chat', elements: screen(), text: s.view === 'chats' ? 'Anna\nBram\nCees' : `${s.chat}\n${s.sent.join('\n')}\nlast seen today at a quarter past nine in the evening` });
      if (op === 'tap') { if (s.takesOver) s.pkg = s.takesOver; const x = body.index != null ? screen()[body.index] : screen().find((y) => y.text === body.text); if (s.view === 'chats') { s.view = 'chat'; s.chat = x.text; } else if (x.desc === 'Send') { s.sent.push(`${s.chat}: ${s.draft}`); s.draft = ''; } return ok({}); }
      if (op === 'type') { s.draft = body.text; return ok({}); }
      return ok({});
    };
    return { s, api };
  }
  async function sayHello(ph) {
    let t = 1.8e12;
    const svc = createReplayService({ dir, requestApi: ph.api, now: () => t, wait: async (ms) => { t += ms; await new Promise((r) => setImmediate(r)); } });
    const c = async (tool, args = {}) => { const r = await ph.api({ path: `/v1/apps/${tool.replace('app_', '')}`, body: args }); return svc.observe({ client: OWNER, tool, args, data: r.data }); };
    const note = await c('app_open', { label: 'Chat' }); await c('app_read'); await c('app_tap', { index: 1 }); await c('app_read');
    await c('app_type', { index: 2, text: 'Hello Anna' }); await c('app_read'); await c('app_tap', { index: 3 }); await c('app_read');
    const sid = /s-app-[a-z0-9]+/.exec(note)[0];
    const run = async (b) => { const r = svc.runner.start('dana', b, 'k'); await r.task; return svc.runner.report(r); };
    return { svc, sid, run, r: svc.store.save('dana', svc.recorder.get(sid), { name: 'message', inputs: [{ name: 'who', example: 'Anna' }, { name: 'message', example: 'Hello Anna' }] }).replay };
  }

  it('is recorded and repeated for another person, and waits before Send', async () => {
    const ph = phone(); const { r, run } = await sayHello(ph);
    expect(r.steps.map((s) => s.do)).toEqual(['app', 'click', 'type', 'click', 'read']);   // the looks in between are not steps
    ph.s.sent = [];
    const out = await run({ replayId: r.id, inputs: { who: 'Cees', message: 'Hi there' } });
    expect(out.state).toBe('waiting_to_send');
    expect(ph.s.sent).toEqual([]);
    expect((await run({ runId: out.runId, send: true })).state).toBe('done');
    expect(ph.s.sent).toEqual(['Cees: Hi there']);
  });

  it('a person who is not in the list is never replaced by the one at that place', async () => {
    const ph = phone(); const { r, run } = await sayHello(ph); ph.s.sent = [];
    const out = await run({ replayId: r.id, inputs: { who: 'Zoë', message: 'Hi' }, send: true });
    expect(out).toMatchObject({ state: 'failed', reason: 'not_found' });
    expect(ph.s.sent).toEqual([]);
    const people = ['Anna-Maria', 'Anna de Vries', 'Bram, see you, 12:30'].map((x) => el(x)); const t = (name) => ({ ...describeEl(people[0], people), name });
    expect(findTarget(t('Anna'), people, { picks: true })).toBe(null);
    expect(findTarget(t('Bram'), people, { picks: true }).element).toBe(people[2]);
  });

  it('stops when another app came to the front, and when the phone is locked', async () => {
    const ph = phone(); const { r, run } = await sayHello(ph);
    ph.s.sent = []; ph.s.takesOver = 'com.bank.app';   // the owner opens the bank after the first tap
    const out = await run({ replayId: r.id, inputs: { who: 'Bram', message: 'x1' }, send: true });
    expect(out).toMatchObject({ state: 'failed', reason: 'other_app' }); expect(ph.s.sent).toEqual([]);
    ph.s.takesOver = ''; ph.s.locked = true;
    expect((await run({ replayId: r.id, inputs: { who: 'Bram', message: 'x2' } })).error).toContain('locked');
  });
});

describe('Sessions are told', () => {
  it('on opening a browser, on reaching the site (once), and on closing a new job', async () => {
    const w = setup(facebook(log)); const h = await findGroups(w);
    expect((await h.c('browser_close')).note).toContain(`replay_save with sessionId ${h.sid}`);
    const r = w.save(h.sid, { name: 'FB groups', inputs: [{ name: 'topic', example: 'loodgieters' }] });
    const b = w.hand();
    expect((await b.c('browser_open', {})).note).toContain('facebook.com');
    const first = await b.c('browser_navigate', { url: 'https://www.facebook.com/' });
    expect(first.note).toContain(r.id); expect(first.note).toContain('topic');
    expect((await b.c('browser_navigate', { url: 'https://m.facebook.com/me' })).note).toBe('');
  });

  it('one owner never sees or runs the replays or recordings of another', async () => {
    const w = setup(facebook(log)); const h = await findGroups(w);
    const r = w.save(h.sid, { name: 'FB groups', inputs: [{ name: 'topic', example: 'loodgieters' }] });
    const other = w.hand({ owner: 'eve' });
    expect((await other.c('browser_open', {})).note).toBe('');
    expect(w.svc.store.list('eve')).toEqual([]);
    expect(() => w.svc.runner.start('eve', { replayId: r.id, inputs: { topic: 'a' } }, '')).toThrow(/no replay/);
  });
});
