/*
 * REPLAYS IN A REAL BROWSER, over the real /mcp tools and the real page reader (inspector.js). Three pages that
 * have nothing in common: a feed app without links whose buttons repeat and whose list comes late (Facebook's
 * habits), a shop with links and a form, and a portal with a dropdown and a rich text box.
 * Runs where a Chrome is installed (GB_TEST_CHROME or the usual places); skipped where there is none.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { chromium } from 'playwright';
import mcp from '../src/mcp.js';
import ringPage from '../src/ringPage.js';
import inspector from '../src/inspector.js';
import { createReplayService } from '../src/replayService.js';

const own = (() => { try { return chromium.executablePath(); } catch { return ''; } })();   // the CI image brings one
const CHROME = [process.env.GB_TEST_CHROME, own, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => p && fs.existsSync(p));

const FEED = `<!doctype html><title>Feed</title><style>div[role=button],div[role=tab]{padding:8px;margin:4px;width:200px;cursor:pointer;background:#eee}</style>
<div id=app></div><script>
let q='',view='home',posts=[];const A=document.getElementById('app');
const b=(t,f,r='button')=>{const d=document.createElement('div');d.setAttribute('role',r);d.textContent=t;d.onclick=f;return d};
function draw(){A.innerHTML='';
 const i=document.createElement('input');i.placeholder='Search...';i.value=q;i.onkeydown=e=>{if(e.key==='Enter'){q=i.value;view='all';draw()}};A.append(i);
 if(view==='all'){A.append(b('Groups',()=>setTimeout(()=>{view='groups';draw()},1500),'tab'));for(let n=0;n<3;n++)A.append(b('Join',()=>fetch('/joined?g=WRONG')))}
 if(view==='groups')for(const g of ['Alles over '+q,q+' vraagbaak',q+' regio']){const h=document.createElement('h3');h.textContent=g;A.append(h,b('Join',()=>fetch('/joined?g='+encodeURIComponent(g))),b('Visit',()=>{view='group';name=g;draw()}))}
 if(view==='group'){const h=document.createElement('h2');h.textContent=name+' · Public group';A.append(h,b('Write something...',()=>{view='composer';draw()}));for(const p of posts){const x=document.createElement('p');x.textContent=p;A.append(x)}}
 if(view==='composer'){const e=document.createElement('div');e.setAttribute('role','textbox');e.setAttribute('aria-label',"What's on your mind?");e.contentEditable='true';e.style.cssText='min-height:60px;border:1px solid';A.append(e,b('Post',()=>{fetch('/posted?t='+encodeURIComponent(e.innerText));posts.push(e.innerText);view='group';draw()}))}
}draw()</script>`;
const SHOP = (q) => `<!doctype html><title>Shop</title><form action="/shop"><input name=q aria-label="Search products" value="${q}"><button>Zoek</button></form>
<main>${q ? ['A', 'B', 'C', 'D'].map((n, i) => `<p><a href="/item/${encodeURIComponent(q)}-${n}">${q} model ${n}</a> € ${10 + i},95</p>`).join('') : ''}</main>`;

(CHROME ? describe : describe.skip)('replays in a real Chrome', () => {
  let browser; let server; let base; let dir; const hits = []; const sessions = new Map(); let n = 0;
  let rpc = 0;
  const tool = async (name, args = {}) => {
    rpc += 1;
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer test-key-1', 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: rpc, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = await r.json();
    if (result.isError) throw new Error(result.content[0].text);
    return { ...JSON.parse(result.content[0].text), note: (result.content[1] || {}).text };
  };
  const nr = async (sessionId, name) => { const d = await tool('browser_analyze', { sessionId }); const e = d.elements.find((x) => [x.text, x.ariaLabel, x.placeholder].includes(name)); expect(e, `${name} in ${JSON.stringify(d.elements.map((x) => x.text))}`).toBeTruthy(); return e.index; };
  const until = async (body) => { let r = await tool('replay_run', body); while (r.state === 'running') r = await tool('replay_status', { runId: r.runId }); return r; };

  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-replay-chrome-'));
    const app = express(); app.use(express.json());
    app.get('/feed', (_q, r) => r.send(FEED));
    app.get('/shop', (q, r) => r.send(SHOP(String(q.query.q || '').replace(/[<>"&]/g, ''))));
    app.get('/item/:id', (q, r) => r.send(`<!doctype html><title>Item</title><main><h1>${q.params.id.replace(/[<>&]/g, '')}</h1><p>In stock. Delivered tomorrow, free returns within thirty days.</p></main>`));
    app.get(['/joined', '/posted'], (q, r) => { hits.push(`${q.path} ${q.query.g || q.query.t}`); r.end(); });
    /* the session endpoints, on the real page reader */
    const S = (f) => async (q, r) => { try { r.json(await f(sessions.get(q.params.id), q.body || {}, q)); } catch (e) { r.status(409).json({ error: e.message }); } };
    const spot = async (s, i) => inspector.bringIntoView(s.page, await inspector.clickByIndex(s.page, i, s.els));
    app.post('/v1/sessions', async (_q, r) => { n += 1; const id = `s-chrome-${n}`; const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } }); sessions.set(id, { ctx, page: await ctx.newPage() }); r.json({ sessionId: id, profile: 'default' }); });
    app.delete('/v1/sessions/:id', S(async (s, _b, q) => { await s.ctx.close(); sessions.delete(q.params.id); return { closed: true }; }));
    app.post('/v1/sessions/:id/navigate', S(async (s, b) => { await s.page.goto(b.url); return { url: s.page.url() }; }));
    app.get('/v1/sessions/:id/analyze', S(async (s) => { const a = await inspector.analyzePage(s.page); s.els = a.elements; return { url: a.url, title: a.title, elements: a.elements }; }));
    app.post('/v1/sessions/:id/click', S(async (s, b) => { const t = await spot(s, b.index); await s.page.mouse.click(t.x, t.y); await s.page.waitForLoadState('domcontentloaded'); return { url: s.page.url() }; }));
    app.post('/v1/sessions/:id/type', S(async (s, b) => { const t = await spot(s, b.index); await s.page.mouse.click(t.x, t.y, { clickCount: 3 }); await s.page.keyboard.type(b.text); if (b.submit) { await s.page.keyboard.press('Enter'); await s.page.waitForLoadState('domcontentloaded'); } return { url: s.page.url() }; }));
    app.post('/v1/sessions/:id/keys', S(async (s, b) => { if (b.key === 'Back') await s.page.goBack(); else await s.page.keyboard.press(b.key); return { url: s.page.url() }; }));
    app.get('/v1/sessions/:id/content', S(async (s) => ({ ...(await s.page.evaluate(ringPage.LINKS_JS)), url: s.page.url(), title: await s.page.title(), content: await s.page.evaluate(ringPage.PAGE_TEXT_JS) })));
    app.get('/v1/sessions/:id/status', S(async (s) => ({ url: s.page.url(), title: await s.page.title(), humanCheck: false })));
    app.post('/v1/sessions/:id/scroll', S(async (s, b) => { await s.page.mouse.wheel(0, b.dy); return { url: s.page.url() }; }));
    const keys = new Map([['test-key-1', { key: 'test-key-1', owner: 'dana', plan: 'team', maxConcurrent: 3 }]]);
    await new Promise((ok) => { server = app.listen(0, '127.0.0.1', ok); });
    const port = server.address().port; base = `http://127.0.0.1:${port}`;
    const replays = createReplayService({ dir, requestApi: mcp.localApi(port), settleMs: 300 });
    mcp.mount(app, { keys, requestApi: mcp.localApi(port), replays });
    replays.routes(app, (q, _r, next) => { q.client = { owner: 'dana' }; next(); }, express.json());
  }, 60000);
  afterAll(async () => { if (browser) await browser.close(); if (server) await new Promise((ok) => { server.close(ok); server.closeAllConnections(); }); if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  it('reading a page changes nothing on it, and reads both main parts of a map', async () => {
    const ctx = await browser.newContext(); const page = await ctx.newPage();
    await page.setContent('<title>Salon Lux - Maps</title><style>.x{color:rgb(1,2,3)}</style><div role=main><h1>Results</h1><p class=x>Salon Lux 4.8</p></div><div role=main><h1>Salon Lux</h1><p>035 123 4567</p><main>inner</main></div><div role=main style="display:none">hidden part</div><svg width=9 height=9></svg><script>1</script>');
    const before = await page.content();
    const text = await page.evaluate(ringPage.PAGE_TEXT_JS); const facts = await page.evaluate(ringPage.LINKS_JS);
    expect(await page.content()).toBe(before);
    expect(text).toContain('Salon Lux 4.8'); expect(text).toContain('035 123 4567'); expect(text).not.toContain('hidden part'); expect(text.match(/inner/g)).toHaveLength(1);
    expect(facts.h1).toBe('Salon Lux');
    await page.setContent('<article>first card</article><article>second card</article>');
    expect(await page.evaluate(ringPage.PAGE_TEXT_JS)).toContain('second card');   // a feed of cards is the whole page, not its first card
    await ctx.close();
  });

  it('a feed app without links: search, tab, visit a group, write and post; then another topic and another text', async () => {
    const { sessionId } = await tool('browser_open');
    await tool('browser_navigate', { sessionId, url: `${base}/feed` });
    await tool('browser_type', { sessionId, index: await nr(sessionId, 'Search...'), text: 'loodgieters', submit: true });
    await tool('browser_click', { sessionId, index: await nr(sessionId, 'Groups') });
    await new Promise((r) => setTimeout(r, 1800));
    await tool('browser_click', { sessionId, index: await nr(sessionId, 'Visit') });
    await tool('browser_click', { sessionId, index: await nr(sessionId, 'Write something...') });
    await tool('browser_type', { sessionId, index: await nr(sessionId, "What's on your mind?"), text: 'Hello plumbers' });
    await tool('browser_click', { sessionId, index: await nr(sessionId, 'Post') });
    await tool('browser_read', { sessionId });
    expect((await tool('browser_close', { sessionId })).note).toContain('replay_save');
    const saved = await tool('replay_save', { sessionId, name: 'Post in a group about a topic', inputs: [{ name: 'topic', example: 'loodgieters' }, { name: 'message', example: 'Hello plumbers' }] });
    expect(saved.stepList.filter((l) => l.includes('[SENDS]'))).toEqual(['7. click "Post"  [SENDS]']);
    hits.length = 0;
    const id = saved.saved.replayId;
    const held = await until({ replayId: id, inputs: { topic: 'kappers', message: 'Hallo kappers' } });
    expect(held.state, JSON.stringify(held)).toBe('waiting_to_send');
    expect(hits).toEqual([]);
    const done = await until({ runId: held.runId, send: true });
    expect(done.state, JSON.stringify(done)).toBe('done');
    expect(hits).toEqual(['/posted Hallo kappers']);   // and no /joined: the slow list never got a stray click
    expect(done.result[0].text).toContain('Alles over kappers · Public group');
    await expect(tool('replay_run', { replayId: id, inputs: { topic: 'kappers', message: 'Hallo kappers' }, send: true })).rejects.toThrow(/already sent/);
    const next = await tool('browser_open');
    expect(next.note).toContain('replay_list');
    await tool('browser_close', { sessionId: next.sessionId });
    expect((await tool('replay_list', { site: base })).replays[0].health).toBe('worked 1 of 1 times');
  }, 60000);

  it('a shop: the second product of another search, whatever it is called', async () => {
    const { sessionId } = await tool('browser_open');
    await tool('browser_navigate', { sessionId, url: `${base}/shop` });
    await tool('browser_type', { sessionId, index: await nr(sessionId, 'Search products'), text: 'boormachine' });
    await tool('browser_click', { sessionId, index: await nr(sessionId, 'Zoek') });
    await new Promise((r) => setTimeout(r, 800));   // by hand, a person sees the page change first
    await tool('browser_read', { sessionId });
    await tool('browser_click', { sessionId, index: await nr(sessionId, 'boormachine model B') });
    await new Promise((r) => setTimeout(r, 800));
    await tool('browser_read', { sessionId });
    const saved = await tool('replay_save', { sessionId, name: 'Shop second product', inputs: [{ name: 'product', example: 'boormachine' }], byPosition: [5] });
    await tool('browser_close', { sessionId });
    const out = await until({ replayId: saved.saved.replayId, inputs: { product: 'haakse slijper' } });
    expect(out.state, JSON.stringify(out)).toBe('done');
    expect(out.result[0].text).toContain('haakse slijper model D');
    expect(out.result[1].text).toContain('haakse slijper-B');
    /* the same recording, now as "every product, as a table", for two searches in one call */
    const table = await tool('replay_save', { sessionId, name: 'Shop table', inputs: [{ name: 'product', example: 'boormachine' }], fields: [{ name: 'name', example: 'boormachine-B' }], repeat: { from: 5 } });
    const rows = await until({ replayId: table.saved.replayId, runs: [{ product: 'zaag' }, { product: 'verf' }] });
    expect(rows.state, JSON.stringify(rows)).toBe('done');
    expect(rows.rows.map((x) => `${x.product}:${x.name}`)).toEqual(['zaag:zaag-B', 'zaag:zaag-C', 'zaag:zaag-D', 'verf:verf-B', 'verf:verf-C', 'verf:verf-D']);
    expect(rows.rows[0].link).toBe(`${base}/item/zaag-B`);
  }, 90000);
});
