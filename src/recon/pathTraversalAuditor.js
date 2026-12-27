'use strict';
/*
 * PATH TRAVERSAL ON DOWNLOAD / FILE ENDPOINTS (security research roadmap, injection; 2026-12-27).
 *
 * An endpoint that builds a file path from a parameter (?file=report.pdf, /download/report.pdf) can be walked out of
 * its folder with ../ to read /etc/passwd, the app's config, source, or a .env. This confirms it without taking any
 * real secret: it asks for a HARMLESS, universally present marker file through several traversal encodings
 *   /etc/hostname, /etc/os-release (Linux)   and   the app's own package.json three levels up
 * and treats a hit as proof only when the normal request returns a file AND the traversal returns the marker's
 * unmistakable shape (NAME= lines of os-release, a single-token hostname, a JSON with "name"/"version"). It never
 * requests credential files. evaluate() is pure (tested).
 */

// benign markers whose content is recognisable and harmless
const MARKERS = [
  { rel: 'etc/os-release', depth: 6, ok: (b) => /\bID=|PRETTY_NAME=|VERSION_ID=/.test(b) },
  { rel: 'etc/hostname', depth: 6, ok: (b) => /^[a-z0-9][a-z0-9.-]{0,60}\s*$/i.test(b) && b.trim().length > 0 },
];
const ENCODINGS = (p) => ['../'.repeat(8) + p, '..%2f'.repeat(8) + p, '....//'.repeat(8) + p, '%2e%2e%2f'.repeat(8) + p, '..%252f'.repeat(8) + p];

/** results: [{ marker, baselineOk, hit }] → [finding] */
function evaluate(results = []) {
  const out = [];
  for (const r of results) {
    if (r.baselineOk && r.hit) out.push({ key: 'path_traversal', title: `The file endpoint reads outside its folder (reached /${r.marker} with ${r.encoding})`, severity: 'HIGH', cwe: 'CWE-22', category: 'EXPLOITABLE_VULNERABILITY', detail: { marker: r.marker, encoding: r.encoding }, source: 'pathTraversalAuditor' });
  }
  return out;
}

/**
 * endpoint: a URL with the file name either as the last path segment or as a `param`. e.g.
 *   https://x/download/report.pdf      (the last segment is replaced)
 *   https://x/files?name=report.pdf    (pass param:"name")
 */
async function auditPathTraversal({ endpoint, param = '' } = {}, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!endpoint) return { error: 'endpoint is required', findings: [] };
  let u; try { u = new URL(endpoint); } catch { return { error: 'not a URL', findings: [] }; }
  const build = (val) => { const c = new URL(u.href); if (param) c.searchParams.set(param, val); else c.pathname = c.pathname.replace(/[^/]*$/, '') + val; return c.href; };
  const get = async (url) => { try { const r = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }); return { status: r.status, body: (await r.text().catch(() => '')).slice(0, 4096) }; } catch { return { status: 0, body: '' }; } };
  const baseline = await get(endpoint);
  const baselineOk = baseline.status >= 200 && baseline.status < 300;
  const results = []; let requests = 1;
  if (baselineOk) {
    for (const mk of MARKERS) {
      for (const enc of ENCODINGS(mk.rel)) {
        if (requests >= 24) break;
        const r = await get(build(enc)); requests++;
        const hit = r.status >= 200 && r.status < 300 && mk.ok(r.body) && r.body !== baseline.body;
        results.push({ marker: mk.rel, encoding: enc.slice(0, 14), baselineOk, hit });
        if (hit) break;
      }
    }
  }
  return { target: endpoint, baselineOk, requests, findings: evaluate(results) };
}

module.exports = { evaluate, auditPathTraversal, MARKERS };
