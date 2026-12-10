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
  /* Owner 2026-12-03: "make it possible to upload all files" — a Colab notebook was refused as "not a picture". */
  it('keeps ANY other file up to 64 MB: a notebook, a PDF, a zip, a CSV', () => {
    expect(keepFile(Buffer.from('{"cells":[]}'), 'application/x-ipynb+json')).toEqual({ kind: 'file', mime: 'application/x-ipynb+json' });
    expect(keepFile(Buffer.from('%PDF-1.7'), 'application/pdf')).toEqual({ kind: 'file', mime: 'application/pdf' });
    expect(keepFile(Buffer.from('PK\x03\x04'), 'application/octet-stream')).toEqual({ kind: 'file', mime: 'application/octet-stream' });
    expect(keepFile(Buffer.from('a,b\n1,2'), '')).toEqual({ kind: 'file', mime: 'application/octet-stream' });
    expect(keepFile(Buffer.alloc(65 * 1024 * 1024), 'application/zip')).toMatchObject({ status: 413, error: 'that file is over 64 MB' });
  });
  it('refuses a web page when a file was expected (a sign-in or error page), unless a .html file was asked for', () => {
    expect(keepFile(Buffer.from('<html></html>'), 'text/html')).toMatchObject({ status: 415 });
    expect(keepFile(Buffer.from('<!DOCTYPE html><html>'), 'application/octet-stream')).toMatchObject({ status: 415 });
    expect(keepFile(Buffer.from('<html></html>'), 'text/html', { name: 'page.html' })).toEqual({ kind: 'file', mime: 'text/html' });
    expect(keepFile(Buffer.alloc(0), 'video/mp4')).toMatchObject({ status: 502 });
  });
  it('a kept file keeps its own name: asked, else the download name, else the address', () => {
    const { fileNameFor } = require('../src/keepFile');
    expect(fileNameFor({ asked: 'train.ipynb', src: 'https://x/y/other.bin' })).toBe('train.ipynb');
    expect(fileNameFor({ disposition: 'attachment; filename="wonkwink export.tar"' })).toBe('wonkwink export.tar');
    expect(fileNameFor({ disposition: "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf" })).toBe('résumé.pdf');
    expect(fileNameFor({ src: 'https://wonkwink-data.example/colab/wonkwink-train.ipynb?x=1' })).toBe('wonkwink-train.ipynb');
    expect(fileNameFor({ src: 'https://example.com/download' })).toBe(null);
    expect(fileNameFor({ asked: '../../etc/passwd' })).toBe('passwd');
  });
  it('the save-image route uses it', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    expect(src).toContain("require('./keepFile')");
    expect(src).toMatch(/fileAssets\.put\(\{ kind: kept0\.kind/);
  });
});
