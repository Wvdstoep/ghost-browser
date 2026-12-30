// profile-cache-prune.test.js — the browser profiles' caches cannot fill /profiles again (2026-12-29).
//
// /profiles reached 100%: 6.4 of 9.8 GB were Chromium caches in idle profiles, and ENOSPC broke profile
// saving, training uploads and an adapter. The pruner clears those caches in profiles with no running
// browser and never touches a profile in use, nor anything outside the four cache folders (logins stay).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const prune = require('../src/profileCachePrune');

let root, profiles, proc;
const put = (p, bytes) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(bytes, 1)); };
const running = (pid, dir) => { fs.mkdirSync(path.join(proc, String(pid)), { recursive: true }); fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), ['chrome', `--user-data-dir=${dir}`, '--no-sandbox'].join('\0')); };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-prune-'));
  profiles = path.join(root, 'profiles'); proc = path.join(root, 'proc');
  fs.mkdirSync(proc, { recursive: true });
  for (const name of ['idle-big', 'open-big', 'idle-small']) {
    const d = path.join(profiles, name, 'Default');
    const big = name.endsWith('big') ? 2 * 1024 * 1024 : 10 * 1024;
    put(path.join(d, 'Cache', 'Cache_Data', 'data_0'), big);
    put(path.join(d, 'Code Cache', 'js', 'index'), big);
    put(path.join(d, 'GPUCache', 'data_1'), 1024);
    put(path.join(d, 'Service Worker', 'CacheStorage', 'x', 'y'), 1024);
    put(path.join(d, 'Cookies'), 2048);                      // the login: never touched
    put(path.join(d, 'Network', 'Cookies'), 2048);
    put(path.join(d, 'Service Worker', 'Database', 'z'), 512); // outside CacheStorage: kept
  }
  running(4242, path.join(profiles, 'open-big'));
  running(1, '/usr/bin/somethingelse');
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('profile cache pruning', () => {
  it('reads which profiles have a running browser from /proc', () => {
    expect([...prune.openProfiles(profiles, proc)]).toEqual(['open-big']);
    expect(prune.openProfiles(profiles, path.join(root, 'no-proc'))).toBeNull();
  });

  it('clears the caches of an idle profile over the threshold, and only the caches', () => {
    const out = prune.prune({ profileDir: profiles, procDir: proc, minBytes: 1024 * 1024 });
    expect(out.cleared).toEqual(['idle-big']);
    const d = path.join(profiles, 'idle-big', 'Default');
    for (const c of prune.CACHE_DIRS) expect(fs.existsSync(path.join(d, c)), c).toBe(false);
    expect(fs.existsSync(path.join(d, 'Cookies'))).toBe(true);
    expect(fs.existsSync(path.join(d, 'Network', 'Cookies'))).toBe(true);
    expect(fs.existsSync(path.join(d, 'Service Worker', 'Database', 'z'))).toBe(true);
    expect(out.freed).toBeGreaterThan(4 * 1024 * 1024);
  });

  it('never touches a profile with a running browser, and leaves small caches alone', () => {
    const out = prune.prune({ profileDir: profiles, procDir: proc, minBytes: 1024 * 1024 });
    expect(out.skippedOpen).toEqual(['open-big']);
    expect(fs.existsSync(path.join(profiles, 'open-big', 'Default', 'Cache', 'Cache_Data', 'data_0'))).toBe(true);
    expect(fs.existsSync(path.join(profiles, 'idle-small', 'Default', 'Cache', 'Cache_Data', 'data_0'))).toBe(true);
  });

  it('clears nothing when it cannot tell which browsers are running', () => {
    const out = prune.prune({ profileDir: profiles, procDir: path.join(root, 'no-proc'), minBytes: 1 });
    expect(out.cleared).toEqual([]);
    expect(out.skipped).toMatch(/cannot read running browsers/);
    expect(fs.existsSync(path.join(profiles, 'idle-big', 'Default', 'Cache'))).toBe(true);
  });

  it('is started from the server, and the browser launch caps its HTTP cache', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    expect(server).toMatch(/require\('\.\/profileCachePrune'\)\.start\(\{ profileDir: process\.env\.PROFILE_DIR \|\| '\/profiles', log \}\)/);
    expect(require('../src/pool').CHROME_ARGS).toContain(`--disk-cache-size=${50 * 1024 * 1024}`);
  });
});
