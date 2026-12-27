'use strict';
/*
 * MODEL ADAPTER INTEGRITY (security research roadmap G, 2026-12-27).
 *
 * A trained adapter arrives as a .tgz from a rented GPU machine (PUT /v1/training/gpu/adapter), sits on the models
 * volume, and is downloaded again by training nodes, which unpack it and load it. Nothing checked any of it: a file
 * swapped on the volume, an archive with a path that climbs out of its folder ("tar slip"), or one carrying pickled
 * Python (which runs code when loaded) would all have been taken as they were.
 *
 * Now: the archive is hashed as it arrives and the hash is kept beside it (<name>.tgz.sha256.json); the hub refuses
 * to serve an archive whose content no longer matches and sends the hash with it (X-Content-SHA256), which the node
 * checks before unpacking. The archive's entries are listed without unpacking: pickle formats and unsafe paths are
 * recorded, and the node unpacks with a filter that refuses unsafe paths.
 */
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');

const PICKLE = /\.(bin|pt|pth|pkl|pickle|ckpt|joblib|npy)$/i;   // formats that may execute code when loaded
const sidecar = (file) => `${file}.sha256.json`;

/** SHA-256 of a file, streamed. */
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (b) => h.update(b)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

/** The entry names of a .tar.gz, read from the tar headers without unpacking anything. */
function tarEntries(file, { max = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const names = []; let buf = Buffer.alloc(0); let skip = 0; let longName = null; let done = false;
    const gz = zlib.createGunzip();
    const finish = () => { if (!done) { done = true; resolve(names); } };
    gz.on('data', (chunk) => {
      if (done) return;
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (skip) { const n = Math.min(skip, buf.length); buf = buf.subarray(n); skip -= n; if (skip) return; }
        if (buf.length < 512) return;
        const h = buf.subarray(0, 512); buf = buf.subarray(512);
        if (h.every((b) => b === 0)) { finish(); gz.destroy(); return; }
        const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
        const size = parseInt(str(124, 136).trim() || '0', 8) || 0;
        const type = String.fromCharCode(h[156] || 48);
        let name = str(0, 100); const prefix = str(345, 500);
        if (prefix && h.subarray(257, 262).toString() === 'ustar') name = prefix + '/' + name;
        const padded = Math.ceil(size / 512) * 512;
        if (type === 'L') {                       // GNU long name: the next entry's name is the data
          if (buf.length < padded) { buf = Buffer.concat([h, buf]); return; }   // wait for the whole name
          longName = buf.subarray(0, size).toString('utf8').replace(/\0.*$/s, ''); buf = buf.subarray(padded); continue;
        }
        if (longName) { name = longName; longName = null; }
        if (type !== 'x' && type !== 'g') names.push({ name, type: type === '5' ? 'dir' : type === '2' ? 'symlink' : type === '1' ? 'hardlink' : 'file', linkname: str(157, 257) });
        if (names.length >= max) { finish(); gz.destroy(); return; }
        skip = padded;
      }
    });
    gz.on('end', finish);
    gz.on('error', (e) => (done ? null : reject(e)));
    fs.createReadStream(file).on('error', reject).pipe(gz);
  });
}

/** Entries that must not be trusted: pickle formats, absolute or climbing paths, links out of the folder. */
function judgeEntries(entries) {
  const unsafePaths = []; const pickle = [];
  for (const e of entries) {
    const n = String(e.name || '');
    const climbs = (p) => p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.split(/[\\/]/).includes('..');
    if (climbs(n) || ((e.type === 'symlink' || e.type === 'hardlink') && climbs(String(e.linkname || '')))) unsafePaths.push(n);
    if (e.type === 'file' && PICKLE.test(n)) pickle.push(n);
  }
  return { unsafePaths, pickle };
}

/** Record an arrived archive: its hash and what is inside. Returns the record. */
async function seal(file) {
  const [sha256, entries] = await Promise.all([hashFile(file), tarEntries(file).catch(() => null)]);
  const judged = entries ? judgeEntries(entries) : { unsafePaths: [], pickle: [], unreadable: true };
  const rec = { sha256, bytes: fs.statSync(file).size, sealedAt: new Date().toISOString(), entries: entries ? entries.length : null, ...judged };
  fs.writeFileSync(sidecar(file), JSON.stringify(rec, null, 1), { mode: 0o600 });
  return rec;
}

/**
 * Before serving: the content must still match its seal. An archive from before sealing existed is sealed now
 * (trust on first use). → { ok, sha256, rec?, why? }
 */
async function check(file) {
  const sha256 = await hashFile(file);
  let rec = null; try { rec = JSON.parse(fs.readFileSync(sidecar(file), 'utf8')); } catch { rec = null; }
  if (!rec) { rec = await seal(file); return { ok: true, sha256, rec, firstSeal: true }; }
  if (rec.sha256 !== sha256) return { ok: false, sha256, rec, why: 'the adapter on the volume no longer matches the hash it arrived with' };
  if (rec.unsafePaths && rec.unsafePaths.length) return { ok: false, sha256, rec, why: `the archive holds unsafe paths (${rec.unsafePaths.slice(0, 3).join(', ')})` };
  return { ok: true, sha256, rec };
}

module.exports = { hashFile, tarEntries, judgeEntries, seal, check, sidecar, PICKLE };
