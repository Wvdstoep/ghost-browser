/**
 * A session films its own work (sessionRecorder.js). A fake page sends frames, a fake ffmpeg writes the
 * film: what is proven is the timing (every frame keeps how long it stood), the guards, and that the
 * working page is given back as it was (screencast stopped, pointer script removed).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
const { makeSessionRecorder, concatList, ffmpegArgs, CURSOR_JS } = await import('../src/sessionRecorder.js');

const JPG = Buffer.from('ffd8ffd9', 'hex').toString('base64');

function rig({ ffmpegOk = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'film-'));
  let now = 1_000_000;
  const sent = []; let onFrame = null;
  const cdp = {
    send: async (m, p) => { sent.push([m, p]); return m === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'scr1' } : {}; },
    on: (ev, cb) => { if (ev === 'Page.screencastFrame') onFrame = cb; }, detach: async () => { sent.push(['detach']); },
  };
  const session = { context: { newCDPSession: async () => cdp } };
  const page = { viewportSize: () => ({ width: 1281, height: 800 }), url: () => 'https://app.example/work' };
  const spawned = [];
  const spawnImpl = (cmd, args, opts) => {
    const ch = new EventEmitter(); ch.stderr = new EventEmitter();
    spawned.push({ cmd, args, list: fs.readFileSync(args[args.indexOf('-i') + 1], 'utf8') });
    setImmediate(() => { if (ffmpegOk) fs.writeFileSync(args[args.length - 1], Buffer.alloc(2048)); else ch.stderr.emit('data', 'boom\n'); ch.emit('close', ffmpegOk ? 0 : 1); });
    return ch;
  };
  const films = makeSessionRecorder({ root, log: { info() {}, warn() {} }, clock: () => now, spawnImpl });
  const frame = async (afterMs) => { now += afterMs; await onFrame({ data: JPG, sessionId: 7 }); };
  return { films, root, session, page, sent, spawned, frame, tick: (ms) => { now += ms; } };
}

describe('the film keeps real time', () => {
  it('concatList gives every frame the time it stood, and names the last one twice', () => {
    const l = concatList([{ file: 'f-000001.jpg', t: 0 }, { file: 'f-000002.jpg', t: 10 }], 12.5).trim().split('\n');
    expect(l).toEqual(["file 'f-000001.jpg'", 'duration 10.000', "file 'f-000002.jpg'", 'duration 2.500', "file 'f-000002.jpg'"]);
  });
  it('ffmpeg is asked for an even-sized mp4 at a fixed rate', () => {
    const a = ffmpegArgs('list.txt', 'video.mp4', { width: 1281, height: 801 });
    expect(a.join(' ')).toMatch(/scale=1280:800:.*fps=25,format=yuv420p/);
    expect(a.slice(-1)[0]).toBe('video.mp4');
  });
});

describe('filming a session', () => {
  let r;
  beforeEach(() => { r = rig(); });

  it('films, marks and stops: a ten-second wait is ten seconds of film', async () => {
    const v = await r.films.start('s1', { session: r.session, page: r.page, owner: 'alice' });
    expect(v.state).toBe('recording'); expect(v.width).toBe(1280);
    await r.frame(100); await r.frame(10_000);
    const m = r.films.mark('s1', 'opened <integrations>');
    expect(m).toEqual({ name: 'opened integrations', t: 10.1 });
    r.tick(2000);
    const done = await r.films.stop('s1');
    expect(done.state).toBe('done'); expect(done.frames).toBe(2); expect(done.seconds).toBeCloseTo(12.1, 1);
    expect(done.marks).toEqual([m]);
    expect(r.spawned[0].list).toMatch(/f-000001\.jpg'\nduration 10\.000\nfile 'f-000002\.jpg'\nduration 2\.000/);
    expect(r.films.fileOf(done.id)).toMatch(/video\.mp4$/);
    // the frames were only the way to the film
    expect(fs.readdirSync(path.dirname(r.films.fileOf(done.id))).sort()).toEqual(['meta.json', 'video.mp4']);
    expect(r.films.list('alice')).toHaveLength(1); expect(r.films.list('someone-else')).toHaveLength(0);
  });

  it('gives the page back as it was: screencast off, pointer script removed', async () => {
    await r.films.start('s1', { session: r.session, page: r.page, owner: 'alice' });
    await r.frame(100); await r.films.stop('s1');
    const calls = r.sent.map((c) => c[0]);
    expect(calls).toContain('Page.startScreencast');
    expect(calls.slice(calls.indexOf('Page.startScreencast'))).toEqual(expect.arrayContaining(['Page.stopScreencast', 'Page.removeScriptToEvaluateOnNewDocument', 'detach']));
    expect(r.sent.find((c) => c[0] === 'Page.removeScriptToEvaluateOnNewDocument')[1]).toEqual({ identifier: 'scr1' });
  });

  it('cursor: false adds no script to the page', async () => {
    await r.films.start('s1', { session: r.session, page: r.page, cursor: false });
    expect(r.sent.map((c) => c[0])).not.toContain('Page.addScriptToEvaluateOnNewDocument');
  });

  it('frames that come faster than 15 a second are thinned, but the last one of a burst is kept', async () => {
    await r.films.start('s1', { session: r.session, page: r.page });
    await r.frame(100); await r.frame(10); await r.frame(10);   // two too soon: held aside
    r.tick(500);
    const done = await r.films.stop('s1');
    expect(done.frames).toBe(2);                                 // the first, and the end of the burst
  });

  it('refuses a second film of the same session, a third film at once, and a session with no page', async () => {
    await r.films.start('s1', { session: r.session, page: r.page });
    await expect(r.films.start('s1', { session: r.session, page: r.page })).rejects.toThrow(/already being filmed/);
    await r.films.start('s2', { session: r.session, page: r.page });
    await expect(r.films.start('s3', { session: r.session, page: r.page })).rejects.toThrow(/stop one first/);
    await expect(r.films.start('s4', { session: null, page: null })).rejects.toThrow(/no page/);
    expect(() => r.films.mark('nope', 'x')).toThrow(/not being filmed/);
    await expect(r.films.stop('nope')).rejects.toThrow(/not being filmed/);
  });

  it('a page that showed nothing, or an ffmpeg that fails, ends as failed with the reason', async () => {
    await r.films.start('s1', { session: r.session, page: r.page });
    const a = await r.films.stop('s1');
    expect(a.state).toBe('failed'); expect(a.error).toMatch(/no picture/);
    const bad = rig({ ffmpegOk: false });
    await bad.films.start('s1', { session: bad.session, page: bad.page });
    await bad.frame(100);
    const b = await bad.films.stop('s1');
    expect(b.state).toBe('failed'); expect(b.error).toMatch(/boom/);
    expect(bad.films.fileOf(b.id)).toBeNull();
  });

  it('a session that closes finishes its film; a film cut by a restart and old films are cleared', async () => {
    await r.films.start('s1', { session: r.session, page: r.page, owner: 'alice' });
    await r.frame(100);
    const v = await r.films.sessionClosed('s1');
    expect(v.state).toBe('done');
    expect(await r.films.sessionClosed('s1')).toBeNull();
    // a film left "recording" on disk with nobody filming it (a restart), and one 15 days old
    const again = makeSessionRecorder({ root: r.root, log: { info() {}, warn() {} }, clock: () => 1_000_000 + 15 * 86400000 });
    fs.mkdirSync(path.join(r.root, 'work', 'wrk-cut'), { recursive: true });
    fs.writeFileSync(path.join(r.root, 'work', 'wrk-cut', 'meta.json'), JSON.stringify({ id: 'wrk-cut', state: 'recording', startedAt: 1_000_000 + 15 * 86400000 }));
    expect(again.prune()).toBe(2);
    expect(again.list()).toHaveLength(0);
  });

  it('remove refuses a film still being made', async () => {
    const v = await r.films.start('s1', { session: r.session, page: r.page });
    expect(r.films.remove(v.id).error).toMatch(/still filming/);
    await r.frame(50); await r.films.stop('s1');
    expect(r.films.remove(v.id)).toEqual({ ok: true });
  });
});

describe('the pointer ring', () => {
  it('takes no input, has no text, and cleans up after itself', () => {
    expect(CURSOR_JS).toMatch(/pointerEvents = 'none'/);
    expect(CURSOR_JS).toMatch(/aria-hidden/);
    expect(CURSOR_JS).toMatch(/__gbPointerOff/);
    expect(CURSOR_JS).not.toMatch(/innerHTML|textContent/);
  });
});

describe('the connector offers both kinds of recording', () => {
  it('has the film tools and the recorder tools, each with a route', async () => {
    const mcp = await import('../src/mcp.js');
    const names = mcp.tools.map((t) => t.name || t[0]);
    for (const n of ['browser_record_start', 'browser_record_mark', 'browser_record_stop', 'record_start', 'record_status', 'record_stop', 'record_list']) expect(names).toContain(n);
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'mcp.js'), 'utf8');
    for (const n of ['browser_record_start', 'browser_record_mark', 'browser_record_stop', 'record_start', 'record_status', 'record_stop', 'record_list']) expect(src).toMatch(new RegExp(`\\n\\s+${n}: \\[`));
  });
  it('the server films only a session on this browser, and finishes a film when its session closes', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    expect(src).toMatch(/film\/start'[\s\S]{0,200}if \(s\.ring\) return res\.status\(409\)/);
    expect(src).toMatch(/await films\.sessionClosed\(req\.params\.id\);[^\n]*\r?\n\s+await pool\.close\(req\.params\.id, by\)/);
  });
});

describe('the stop reply says where the work ended (first live take, 2026-12-10: it said about:blank)', () => {
  it('a take started on an empty page reports the page it ended on, and keeps where it started', async () => {
    const r = rig();
    let at = 'about:blank';
    r.page.url = () => at;
    await r.films.start('s-url', { session: r.session, page: r.page, owner: 'o' });
    await r.frame(100);
    at = 'https://my-app.engineer/';
    await r.frame(900);
    const done = await r.films.stop('s-url');
    expect(done.url).toBe('https://my-app.engineer/');
    const meta = JSON.parse(fs.readFileSync(path.join(r.root, 'work', done.id, 'meta.json'), 'utf8'));
    expect(meta).toMatchObject({ url: 'https://my-app.engineer/', startUrl: 'about:blank' });
  });
});
