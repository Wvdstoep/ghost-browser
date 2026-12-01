/*
 * A FILE INTO THE PICKER THE PAGE OPENS ITSELF (2026-12-01).
 *
 * Facebook's composer on the phone took a video only from the picker its own "Video" tap opens: the file put into
 * its input from the page arrived ("files":1) and the composer never showed it. App 1.02 holds the picker the
 * tap opens; the session sends the file in pieces and hands it over. An older app keeps the old way.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { createSessionRing } = require('../src/sessionRing');

function phone({ picker = true, opensOnTap = true } = {}) {
  const calls = []; let open = false; let got = 0;
  const answer = (path, body) => {
    if (path === '/v1/file_chooser') return picker ? { open, accept: open ? 'video/*' : '' } : { error: 'unsupported' };
    if (path === '/v1/click') { if (opensOnTap) open = true; return '"ok"'; }
    if (path === '/v1/file_chunk') { got = (body.first ? 0 : got) + Buffer.from(body.b64, 'base64').length; return { bytes: got }; }
    if (path === '/v1/file_pick') { open = false; return { picked: true, bytes: got, name: body.name, mime: body.mime }; }
    if (path === '/v1/file_cancel') { open = false; return { open: false }; }
    if (path === '/v1/info') return { url: 'https://m.facebook.com/composer', title: 'Facebook', ready: 'complete' };
    if (path === '/v1/eval') return body.code && body.code.includes('__gbUp') ? { error: 'old path used' } : null;
    return '"ok"';
  };
  const run = async (deviceId, spec) => { calls.push(spec); return { id: 'c', result: { id: 'c', result: JSON.stringify(answer(spec.path, spec.body)) } }; };
  return { run, calls };
}
const session = () => ({ id: 's1', ring: { deviceId: 'd1', name: 'SM-F926B', mode: 'native', profile: 'facebook-watch' }, lastAnalysis: { elements: [] } });

describe('a kept file into the picker the page opens', () => {
  it('taps the element, sends the file in pieces to the picker it opened, and says so', async () => {
    const p = phone();
    const ring = createSessionRing({ run: p.run, pickDevice: () => null, log: {}, wait: async () => {} });
    const bytes = Buffer.alloc(1300 * 1024, 7);   // 1.7 MB of base64: four pieces of 512 KB
    const r = await ring.upload(session(), { index: 17, name: 'app-logs.mp4', mime: 'video/mp4', bytes });
    expect(r).toMatchObject({ uploaded: { bytes: bytes.length, files: 1 }, via: 'picker', onDevice: 'SM-F926B' });
    const paths = p.calls.map((c) => c.path);
    expect(paths.filter((x) => x === '/v1/file_chunk')).toHaveLength(4);
    expect(paths.indexOf('/v1/file_pick')).toBeGreaterThan(paths.lastIndexOf('/v1/file_chunk'));
    expect(p.calls.find((c) => c.path === '/v1/file_pick').body).toMatchObject({ name: 'app-logs.mp4', mime: 'video/mp4', profile: 'facebook-watch' });
    expect(r.notice).toBeUndefined();   // video/* takes an mp4
  });
  it('an older app (no picker support) never gets the new commands', async () => {
    const p = phone({ picker: false });
    const ring = createSessionRing({ run: p.run, pickDevice: () => null, log: {}, wait: async () => {} });
    await ring.upload(session(), { index: 3, name: 'a.png', mime: 'image/png', bytes: Buffer.from('png') });
    const paths = p.calls.map((c) => c.path);
    expect(paths).not.toContain('/v1/file_chunk');
    expect(paths).not.toContain('/v1/file_pick');
  });
});
