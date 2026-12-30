/*
 * deviceLogStore.js — EVERY LINE A DEVICE LOGS, KEPT ON DISK, READABLE AFTER THE FACT.
 *
 * Owner 2026-12-30: the phone app crashed hard on a prompt and nothing could be read back. The device hub
 * kept a device's log only in memory (400 lines, gone with every hub restart) and only for a device that
 * was registered at that moment; a crash report written at the next app start, before the device had
 * re-registered, went nowhere. So each line is also appended here, one file per device name, and can be
 * read with GET /v1/device/logs. Files rotate at MAX_BYTES (one previous file kept), so a chatty phone
 * cannot fill the profiles volume — that volume filling up is exactly what corrupted an adapter once.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 2 * 1024 * 1024;
const LINE_MAX = 2000;

function dirOf(root) { return path.join(root || process.env.PROFILE_DIR || '/profiles', 'device-logs'); }

/** A device name as a safe file name: letters, digits, dash, underscore, dot; never empty, never a path. */
function safeName(name) {
  const s = String(name || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 60);
  return s || 'unknown';
}

/** Append lines for a device; returns how many were written. Never throws (a log must not break the hub). */
function append(name, lines, { root, now = Date.now() } = {}) {
  try {
    const dir = dirOf(root);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, safeName(name) + '.log');
    try {
      if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + '.1');
    } catch (e) { /* no file yet */ }
    const stamp = new Date(now).toISOString();
    const list = (Array.isArray(lines) ? lines : [lines]).filter((l) => l != null && String(l).length);
    if (!list.length) return 0;
    fs.appendFileSync(file, list.map((l) => `${stamp} ${String(l).replace(/\r?\n/g, '\n    ').slice(0, LINE_MAX)}`).join('\n') + '\n');
    return list.length;
  } catch (e) { return 0; }
}

/** The last `n` lines for a device (the rotated file first when the current one is short). */
function tail(name, n = 500, { root } = {}) {
  const file = path.join(dirOf(root), safeName(name) + '.log');
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return ''; } };
  const text = read(file + '.1') + read(file);
  const lines = text.split('\n').filter(Boolean);
  return lines.slice(-Math.max(1, Math.min(5000, Number(n) || 500)));
}

/** Every device that has a log, newest first. */
function list({ root } = {}) {
  const dir = dirOf(root);
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.log')); } catch (e) { return []; }
  return names.map((f) => {
    const st = fs.statSync(path.join(dir, f));
    return { device: f.slice(0, -4), bytes: st.size, modified: st.mtime.toISOString() };
  }).sort((a, b) => (a.modified < b.modified ? 1 : -1));
}

module.exports = { append, tail, list, safeName, MAX_BYTES };
