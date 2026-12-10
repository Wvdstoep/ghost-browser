/**
 * A CLOSED PHONE SESSION LETS GO OF ITS PAGE, AND A PAGE CANNOT REFUSE TO BE LEFT (owner 2026-12-10).
 *
 * What happened: a profile's browser on the phone lives on between sessions. A session that held a Colab notebook
 * was closed, the notebook stayed open there, and Colab's "Leave site?" question was answered by nobody, which
 * Android counts as "stay". Every later session on that profile was told to open its page, the load never started,
 * the cluster answered "device did not respond in time" and the page was still Colab. The owner had no button to
 * close it. Three fixes, each checked here: the cluster releases the page when a session closes, the app answers
 * the question with yes, and Claude's browser has a Close page button.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { BrowserPool } from '../src/pool.js';

const require = createRequire(import.meta.url);
const { createSessionRing } = require('../src/sessionRing');
const device = { deviceId: 'd1', name: 'SM-F926B' };

function ringWith(answer) {
  const calls = [];
  const run = async (id, spec) => { calls.push(spec); return { result: { result: JSON.stringify(answer(spec)) } }; };
  const ring = createSessionRing({ run, pickDevice: () => device, log: {}, wait: async () => {} });
  const s = { id: 's1', profile: 'default' }; ring.attach(s, ['me']);
  return { calls, ring, s };
}

describe('the cluster releases the page on the device', () => {
  it('app 1.15: one /v1/release, nothing else', async () => {
    const { calls, ring, s } = ringWith((spec) => (spec.path === '/v1/release' ? { released: true } : null));
    expect(await ring.release(s)).toEqual({ released: true });
    expect(calls.map((c) => c.path)).toEqual(['/v1/release']);
  });
  it('an older app does not know /v1/release: it is sent to an empty page instead', async () => {
    const { calls, ring, s } = ringWith((spec) => (spec.path === '/v1/release' ? { error: 'unknown path' } : { url: 'about:blank' }));
    expect(await ring.release(s)).toEqual({ released: true, by: 'navigate' });
    expect(calls.map((c) => [c.path, c.body && c.body.url])).toEqual([['/v1/release', undefined], ['/v1/navigate', 'about:blank']]);
  });
  it('a device that does not answer never throws into the close', async () => {
    const run = async () => { throw new Error('device did not respond in time'); };
    const ring = createSessionRing({ run, pickDevice: () => device, log: {}, wait: async () => {} });
    const s = { id: 's1' }; ring.attach(s, ['me']);
    expect(await ring.release(s)).toEqual({ released: false });
    expect(await ring.release({ id: 'cloud' })).toEqual({ released: false });   // never on a device
  });
});

describe('the pool asks for the release at the right closes', () => {
  function makePool() {
    const pool = new BrowserPool({ logger: { info() {}, warn() {} } });
    pool.browser = { on() {}, async close() {}, async newContext() { const pages = []; return { on() {}, pages: () => pages, async newPage() { const p = { url: () => 'about:blank', async title() { return ''; }, isClosed: () => false, on() {} }; pages.push(p); return p; }, async close() {} }; } };
    pool.launch = async () => pool.browser;
    const released = []; pool.onDeviceRelease = async (s, why) => { released.push([s.id, why]); };
    return { pool, released };
  }
  const onPhone = (pool, id, profile = '') => { pool.sessions.get(id).ring = { deviceId: 'd1', name: 'SM-F926B', profile }; };

  it('closed by its user: released; closed by the clock (it comes back to its page): not', async () => {
    const { pool, released } = makePool();
    const a = await pool.createSession({ owner: 'alice', maxConcurrent: 5 });
    const b = await pool.createSession({ owner: 'alice', maxConcurrent: 5 });
    onPhone(pool, a.sessionId); onPhone(pool, b.sessionId, 'linkedin');
    await pool.close(a.sessionId, 'closed by client');
    await pool.close(b.sessionId, 'idle');
    expect(released).toEqual([[a.sessionId, 'closed by client']]);
  });
  it('another open session in the same browser of that device keeps the page', async () => {
    const { pool, released } = makePool();
    const a = await pool.createSession({ owner: 'alice', maxConcurrent: 5 });
    const b = await pool.createSession({ owner: 'alice', maxConcurrent: 5 });
    onPhone(pool, a.sessionId); onPhone(pool, b.sessionId);
    await pool.close(a.sessionId, 'closed by client');
    expect(released).toEqual([]);
    await pool.close(b.sessionId, 'closed by client');
    expect(released).toEqual([[b.sessionId, 'closed by client']]);
  });
  it('a session that never left the cluster asks nothing, and a failing release does not fail the close', async () => {
    const { pool, released } = makePool();
    const a = await pool.createSession({ owner: 'alice', maxConcurrent: 5 });
    expect(await pool.close(a.sessionId, 'closed by client')).toBe(true);
    expect(released).toEqual([]);
    const b = await pool.createSession({ owner: 'alice', maxConcurrent: 5 });
    onPhone(pool, b.sessionId);
    pool.onDeviceRelease = () => { throw new Error('hub down'); };
    expect(await pool.close(b.sessionId, 'closed by client')).toBe(true);
  });
  it('the server wires the two together', () => {
    expect(fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8')).toMatch(/pool\.onDeviceRelease = \(s\) => sessionRing\.release\(s\);/);
  });
});

describe('the phone app (1.15)', () => {
  const app = path.join(__dirname, '../mobile/app');
  const sb = fs.readFileSync(path.join(app, 'src/main/java/engineer/myapp/gbmobile/ServiceBrowser.kt'), 'utf8');
  const main = fs.readFileSync(path.join(app, 'src/main/java/engineer/myapp/gbmobile/MainActivity.kt'), 'utf8');

  it('Claude\'s browser answers "Leave site?" with yes: a page cannot refuse a page change', () => {
    expect(sb).toMatch(/override fun onJsBeforeUnload\([^)]*\): Boolean \{\s*result\?\.confirm\(\); return true\s*\}/);
  });
  it('the app\'s own browser does so for a page change a command asked for, and keeps the question for the owner', () => {
    expect(main).toMatch(/override fun onJsBeforeUnload[\s\S]{0,200}commandNavAt < 30000\) \{ result\?\.confirm\(\); return true \}[\s\S]{0,120}super\.onJsBeforeUnload/);
    expect(main).toMatch(/val target = cmdTarget\(\); commandNavAt = System\.currentTimeMillis\(\)/);
  });
  it('/v1/release is a command of both browsers and empties the page', () => {
    expect(sb).toMatch(/"\/v1\/file_cancel", "\/v1\/release"\)/);
    expect(sb).toMatch(/"\/v1\/release" -> release\(\)/);
    expect(sb).toMatch(/private fun release\(\): String \{[\s\S]{0,300}loadUrl\("about:blank"\)/);
    expect(main).toMatch(/"\/v1\/release" -> \{[^\n]*loadUrl\("about:blank"\)/);
  });
  it('Claude\'s browser has a Close page button beside Hide', () => {
    expect(sb).toMatch(/text = "Close page"[\s\S]{0,200}setOnClickListener \{ closePage\(profile\) \}/);
    expect(sb).toMatch(/fun closePage\(profile: String\) \{[\s\S]{0,300}loadUrl\("about:blank"\)[\s\S]{0,80}hide\(\)/);
    expect(sb).toMatch(/rightMargin = btnW \* 2/);   // the address leaves room for both buttons
  });
  it('the version went up, or an installed app would not take it', () => {
    const g = fs.readFileSync(path.join(app, 'build.gradle.kts'), 'utf8');
    expect(Number(/versionCode = (\d+)/.exec(g)[1])).toBeGreaterThanOrEqual(135);
  });
});
