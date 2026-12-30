'use strict';
/*
 * profileCachePrune.js — keep the browser profiles' caches from filling /profiles (2026-12-29).
 *
 * On 2026-12-29 the 10 GB profiles volume reached 100%: ENOSPC on every write, so the vault could not save
 * signed-in profiles, training rounds could not report or upload, and an adapter written while the disk was
 * full (r-my87z50w-cl29) was stored cut short. 6.4 GB of the 9.8 GB were Chromium caches in ~60 profiles
 * nobody had open: Cache, Code Cache, GPUCache and Service Worker CacheStorage. All of it rebuilds as pages
 * are visited; logins and cookies live elsewhere in the profile and are never touched here.
 *
 * Every few hours this clears those four folders in each profile that holds more than `minBytes` of them
 * and has no running browser. "Running" is read from /proc (a Chromium with --user-data-dir=<the profile>),
 * not from the pool's own bookkeeping, so a browser started any other way is protected too, and it is read
 * again right before each profile is cleared. --disk-cache-size in pool.js caps the HTTP cache of the
 * profiles that are open; this handles the rest.
 */
const fs = require('fs');
const path = require('path');

const CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', path.join('Service Worker', 'CacheStorage')];

/* The profile names that have a running Chromium, or null when /proc cannot be read (then nothing is cleared). */
function openProfiles(profileDir, procDir = '/proc') {
  let pids;
  try { pids = fs.readdirSync(procDir).filter((d) => /^\d+$/.test(d)); } catch { return null; }
  const root = path.resolve(profileDir);
  const open = new Set();
  for (const pid of pids) {
    let cmd;
    try { cmd = fs.readFileSync(path.join(procDir, pid, 'cmdline'), 'utf8'); } catch { continue; }
    for (const arg of cmd.split('\0')) {
      const m = /^--user-data-dir=(.+)$/.exec(arg);
      if (!m) continue;
      const rel = path.relative(root, path.resolve(m[1]));
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) open.add(rel.split(path.sep)[0]);
    }
  }
  return open;
}

/* Bytes under a folder, not following links. */
function dirSize(p) {
  let total = 0;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    let st;
    try { st = fs.lstatSync(cur); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) { try { for (const e of fs.readdirSync(cur)) stack.push(path.join(cur, e)); } catch { /* unreadable */ } }
    else total += st.size;
  }
  return total;
}

function prune({ profileDir, minBytes = 100 * 1024 * 1024, procDir = '/proc', log = null } = {}) {
  const out = { cleared: [], skippedOpen: [], freed: 0 };
  if (openProfiles(profileDir, procDir) === null) return { ...out, skipped: 'cannot read running browsers' };
  let names = [];
  try { names = fs.readdirSync(profileDir); } catch { return out; }
  for (const name of names) {
    const def = path.join(profileDir, name, 'Default');
    try { if (!fs.statSync(def).isDirectory()) continue; } catch { continue; }
    const size = CACHE_DIRS.reduce((a, c) => a + dirSize(path.join(def, c)), 0);
    if (size < minBytes) continue;
    /* read again right before clearing: a browser may have opened the profile meanwhile */
    const open = openProfiles(profileDir, procDir);
    if (!open || open.has(name)) { out.skippedOpen.push(name); continue; }
    for (const c of CACHE_DIRS) { try { fs.rmSync(path.join(def, c), { recursive: true, force: true }); } catch { /* next */ } }
    out.cleared.push(name);
    out.freed += size;
  }
  if (log && out.cleared.length) log.info(`[cache-prune] cleared the caches of ${out.cleared.length} idle profile(s), ${Math.round(out.freed / 1e6)} MB`);
  return out;
}

function start({ profileDir, everyMs = 6 * 3600 * 1000, firstMs = 10 * 60 * 1000, log = null, minBytes } = {}) {
  const run = () => { try { prune({ profileDir, log, minBytes }); } catch (e) { if (log) log.warn(`[cache-prune] ${e.message}`); } };
  const first = setTimeout(run, firstMs); first.unref?.();
  const every = setInterval(run, everyMs); every.unref?.();
  return { stop: () => { clearTimeout(first); clearInterval(every); } };
}

module.exports = { prune, openProfiles, dirSize, start, CACHE_DIRS };
