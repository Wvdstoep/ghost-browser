import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { makePublicAddress, isPublicHost } = require('../src/publicAddress');

const req = (host, fwd, proto) => ({ protocol: 'http', get: (h) => ({ host, 'x-forwarded-host': fwd, 'x-forwarded-proto': proto })[h.toLowerCase()] });

describe('the address the outside reaches the browser at', () => {
  it('knows a public host from this machine, the cluster inside and a bare address', () => {
    expect(isPublicHost('gb.alice.my-app.engineer')).toBe(true);
    for (const h of ['127.0.0.1:3000', 'localhost:3000', 'ghost-browser.pod-x.svc.cluster.local:3000', 'ghost-browser.pod-x.svc', '10.42.0.7', 'ghost-browser', '', 'box.local'])
      expect(isPublicHost(h)).toBe(false);
  });

  it('a connector call on 127.0.0.1 gets the host remembered from the front door', () => {
    const saved = [];
    const pa = makePublicAddress({ env: () => '', read: () => ({}), write: (v) => saved.push(v) });
    expect(pa.unknown(req('127.0.0.1:3000'))).toBe(true);
    pa.note(req('127.0.0.1:3000'));                                    // an inside call teaches nothing
    expect(saved).toEqual([]);
    pa.note(req('10.42.0.9:3000', 'gb.acme.my-app.engineer', 'http'));
    pa.note(req('10.42.0.9:3000', 'gb.acme.my-app.engineer', 'http')); // the same host is written once
    expect(saved).toEqual([{ publicUrl: 'https://gb.acme.my-app.engineer' }]);
    expect(pa.of(req('127.0.0.1:3000'))).toBe('https://gb.acme.my-app.engineer');
    expect(pa.of(req('ghost-browser.pod-acme.svc.cluster.local:3000'))).toBe('https://gb.acme.my-app.engineer');
    expect(pa.unknown(req('127.0.0.1:3000'))).toBe(false);
  });

  it('after a restart the saved address answers, then the one saved with the GPU key', () => {
    expect(makePublicAddress({ env: () => '', read: () => ({ publicUrl: 'https://gb.a.example.com', gpuHub: 'https://old.example.com' }) }).of(req('127.0.0.1:3000'))).toBe('https://gb.a.example.com');
    expect(makePublicAddress({ env: () => '', read: () => ({ gpuHub: 'https://old.example.com/' }) }).of(req('127.0.0.1:3000'))).toBe('https://old.example.com');
  });

  it('GHOST_PUBLIC_URL wins, and a public request host beats what was remembered', () => {
    const pa = makePublicAddress({ env: () => 'https://fixed.example.com/', read: () => ({ publicUrl: 'https://x.example.com' }) });
    expect(pa.of(req('gb.b.example.com'))).toBe('https://fixed.example.com');
    const pb = makePublicAddress({ env: () => '', read: () => ({ publicUrl: 'https://x.example.com' }) });
    expect(pb.of(req('10.0.0.1', 'gb.b.example.com'))).toBe('https://gb.b.example.com');
  });

  it('with nothing known it answers the request host, and says it is not public', () => {
    const pa = makePublicAddress({ env: () => '', read: () => { throw new Error('no file'); } });
    expect(pa.of(req('127.0.0.1:3000'))).toBe('http://127.0.0.1:3000');
    expect(pa.unknown(req('127.0.0.1:3000'))).toBe(true);
  });

  it('settings keep only an https origin as publicUrl', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../src/settings.js'), 'utf8');
    expect(src).toMatch(/input\.publicUrl === 'string' && \/\^https:/);
  });
});
