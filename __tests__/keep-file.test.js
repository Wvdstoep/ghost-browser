import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { keepFile } = require('../src/keepFile');

const mp4 = (n = 64) => { const b = Buffer.alloc(n); b.write('ftypisom', 4); return b; };
const png = (n = 64) => { const b = Buffer.alloc(n); b[0] = 0x89; b[1] = 0x50; return b; };

describe('keepFile: what browser_save_image may keep', () => {
  it('keeps a picture as before', () => {
    expect(keepFile(png(), 'image/png')).toEqual({ kind: 'image', mime: 'image/png' });
    expect(keepFile(png(), 'application/octet-stream')).toEqual({ kind: 'image', mime: 'image/png' });
  });
  it('keeps a video (a 2.6 MB mp4 was refused as "not a picture", so no video could be posted)', () => {
    expect(keepFile(mp4(), 'video/mp4')).toEqual({ kind: 'video', mime: 'video/mp4' });
    expect(keepFile(mp4(), 'application/octet-stream')).toEqual({ kind: 'video', mime: 'video/mp4' });
    expect(keepFile(mp4(), '')).toEqual({ kind: 'video', mime: 'video/mp4' });
  });
  it('keeps a 40 MB video but refuses one over 64 MB, and a picture over 10 MB', () => {
    expect(keepFile(mp4(40 * 1024 * 1024), 'video/mp4').kind).toBe('video');
    expect(keepFile(mp4(65 * 1024 * 1024), 'video/mp4')).toMatchObject({ status: 413 });
    expect(keepFile(png(11 * 1024 * 1024), 'image/png')).toMatchObject({ status: 413, error: 'that picture is over 10 MB' });
  });
  it('still refuses anything else', () => {
    expect(keepFile(Buffer.from('<html></html>'), 'text/html')).toMatchObject({ status: 415 });
    expect(keepFile(Buffer.alloc(0), 'video/mp4')).toMatchObject({ status: 502 });
  });
  it('the save-image route uses it', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    expect(src).toContain("require('./keepFile')");
    expect(src).toMatch(/fileAssets\.put\(\{ kind: kept0\.kind/);
  });
});
