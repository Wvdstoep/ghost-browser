/*
 * public-copy-guard.test.js (2026-12-27). scripts/publish-github.sh refuses to publish the public copy when a file
 * looks like it holds a credential, a captured page or a personal address. On 2026-12-27 a test fixture with a
 * key-shaped literal stopped the app release AFTER it was built. This runs the same patterns in the test stage, so
 * such a file fails here, before anything is built or released. Files the publish leaves out (PRIVATE) are skipped.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = path.join(__dirname, '..');
const publish = fs.readFileSync(path.join(root, 'scripts', 'publish-github.sh'), 'utf8');
const priv = (publish.match(/PRIVATE=\(([\s\S]*?)\n\)/) || [, ''])[1].split('\n').map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean);
/* Both lists the publish checks, read from publish-github.sh itself: the credential/page/address patterns (SCAN) and
   our own names (NAMES). Nothing is written out here, so this test can never be the file that stops a publish. */
const block = (name) => { const i = publish.indexOf(name + '=$(grep'); return i < 0 ? '' : publish.slice(i, publish.indexOf('2>/dev/null)', i)); };
const patterns = [...block('SCAN').matchAll(/-e '([^']+)'/g), ...block('NAMES').matchAll(/-e '([^']+)'/g)].map((m) => m[1]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'build', 'dist', '.gradle', 'kotlin-js-store'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.(js|cjs|mjs|ts|kt|kts|md|json|html|sh|py|yml|yaml|txt)$/.test(e.name)) out.push(p);
  }
  return out;
}

/* What the publish actually ships: the TRACKED files (it archives HEAD). git when it is there; otherwise the walk,
   minus what this folder's .gitignore names. */
function published() {
  try {
    const out = require('child_process').execFileSync('git', ['ls-files', '-z', '.'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\0').filter(Boolean).map((r) => path.join(root, r)).filter((f) => /\.(js|cjs|mjs|ts|kt|kts|md|json|html|sh|py|yml|yaml|txt)$/.test(f) && fs.existsSync(f));
  } catch {
    let ign = []; try { ign = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')); } catch { ign = []; }
    return walk(root).filter((f) => { const rel = '/' + path.relative(root, f).replace(/\\/g, '/'); return !ign.some((g) => rel === g || rel.startsWith(g.replace(/\/$/, '') + '/') || (!g.startsWith('/') && rel.endsWith('/' + g))); });
  }
}

describe('the public copy can be published', () => {
  it('reads both guard lists from publish-github.sh', () => {
    expect([...block('SCAN').matchAll(/-e '/g)].length).toBeGreaterThan(10);
    expect([...block('NAMES').matchAll(/-e '/g)].length).toBeGreaterThan(3);
  });
  it('no file the publish keeps matches a credential, personal-address or own-name pattern', () => {
    const res = patterns.map((p) => new RegExp(p.replace(/\(\?i\)/g, ''), 'i'));
    const bad = [];
    for (const f of published()) {
      const rel = path.relative(root, f).replace(/\\/g, '/');
      if (priv.some((p) => rel === p || rel.startsWith(p + '/'))) continue;
      const text = fs.readFileSync(f, 'utf8');
      const hit = res.find((r) => r.test(text));
      if (hit) bad.push(`${rel} (${hit.source.slice(0, 30)})`);
    }
    expect(bad).toEqual([]);
  });
});
