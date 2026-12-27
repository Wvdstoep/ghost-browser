'use strict';
/*
 * UPLOAD PIPELINE (security research roadmap E, item 59; 2026-12-27).
 *
 * An upload form is a way to put a file on someone's server and, often, to have that server hand it to other people.
 * The dangerous outcomes are a file served back INLINE as HTML or SVG from the site's own origin (stored script), a
 * file name whose "../" is kept (path traversal), and a declared type that the server trusts over the content. This
 * uploads a few tiny, harmless test files to an in-scope upload endpoint (a test account's, if it needs a login):
 *   - an SVG and an HTML file carrying an inert marker comment (no script runs, nothing is fetched)
 *   - a file named "gb-test.jpg.html" (double extension)
 *   - an HTML body declared as image/png (type confusion)
 *   - a file named "../gb-traversal-test.txt"
 * and, when the response names where the file went, fetches it once to see HOW it is served. Every test file is
 * listed in the result so the owner can remove them. evaluate() is pure (tested).
 */
const crypto = require('crypto');

function testFiles(marker) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><!-- ${marker} --></svg>`;
  const html = `<!doctype html><title>${marker}</title><!-- ${marker} --><p>${marker}</p>`;
  return [
    { kind: 'svg', name: `gb-test-${marker}.svg`, type: 'image/svg+xml', body: svg },
    { kind: 'html', name: `gb-test-${marker}.html`, type: 'text/html', body: html },
    { kind: 'double-extension', name: `gb-test-${marker}.jpg.html`, type: 'image/jpeg', body: html },
    { kind: 'type-confusion', name: `gb-test-${marker}.png`, type: 'image/png', body: html },
    { kind: 'traversal', name: `../gb-traversal-test-${marker}.txt`, type: 'text/plain', body: marker },
  ];
}

/**
 * results: [{ kind, name, accepted, location, servedType, servedDisposition, servedBody, sameOrigin, echoedName, csp }]
 * → [finding]
 */
function evaluate(results = [], marker = '') {
  const out = [];
  const f = (key, title, severity, detail, cwe) => out.push({ key, title, severity, cwe, category: 'EXPLOITABLE_VULNERABILITY', detail, source: 'uploadAuditor' });
  for (const r of results) {
    if (!r || !r.accepted) continue;
    const inline = !/attachment/i.test(String(r.servedDisposition || ''));
    const htmlish = /text\/html|image\/svg\+xml|application\/xhtml/i.test(String(r.servedType || ''));
    const sandboxed = /sandbox/i.test(String(r.csp || ''));
    const served = r.servedBody && marker && String(r.servedBody).includes(marker);
    if (served && inline && htmlish && r.sameOrigin && !sandboxed) {
      f('upload_stored_html', `An uploaded ${r.kind} file is served back inline as ${String(r.servedType).split(';')[0]} from the site's own origin (stored script)`, 'HIGH', { file: r.name, location: r.location }, 'CWE-434');
    } else if (served && inline && htmlish && !r.sameOrigin) {
      f('upload_html_other_origin', `An uploaded ${r.kind} file is served inline as ${String(r.servedType).split(';')[0]}, from a separate origin`, 'LOW', { file: r.name, location: r.location }, 'CWE-434');
    }
    if (r.kind === 'type-confusion' && served && /image\//i.test(String(r.servedType || '')) === false && htmlish) {
      f('upload_type_confusion', 'A file declared as an image was stored and served as HTML (the declared type is not checked against the content)', 'MEDIUM', { file: r.name }, 'CWE-434');
    }
    if (r.kind === 'traversal' && (String(r.echoedName || '').includes('../') || String(r.location || '').includes('../') || /%2e%2e%2f/i.test(String(r.location || '')))) {
      f('upload_path_traversal', 'The upload keeps "../" in the stored file name or path', 'HIGH', { file: r.name, location: r.location }, 'CWE-22');
    }
  }
  return out;
}

function locationOf(r, text, base) {
  const h = r.headers && typeof r.headers.get === 'function' ? r.headers.get('location') : '';
  let j = null; try { j = JSON.parse(text); } catch { j = null; }
  const cand = h || (j && (j.url || j.location || j.path || j.fileUrl || j.src || (j.file && (j.file.url || j.file.path)) || (Array.isArray(j.files) && j.files[0] && (j.files[0].url || j.files[0].path)))) || '';
  try { return cand ? new URL(String(cand), base).href : ''; } catch { return ''; }
}

/**
 * endpoint: the upload URL; field: the multipart field name (default "file"); headers: e.g. a test account's cookie.
 */
async function auditUploads({ endpoint, field = 'file', headers = {} } = {}, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  if (!endpoint) return { error: 'endpoint is required', findings: [] };
  let base; try { base = new URL(endpoint); } catch { return { error: 'not a URL', findings: [] }; }
  const marker = 'gbup' + crypto.randomBytes(4).toString('hex');
  const results = [];
  for (const t of testFiles(marker)) {
    const r0 = { kind: t.kind, name: t.name, accepted: false };
    try {
      const form = new FormData();
      form.append(field, new Blob([t.body], { type: t.type }), t.name);
      const r = await fetchImpl(base.href, { method: 'POST', body: form, headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      const text = await r.text().catch(() => '');
      r0.status = r.status; r0.accepted = r.status >= 200 && r.status < 400;
      r0.location = locationOf(r, text, base.href);
      const m = text.match(/[\w./-]*gb-(?:test|traversal-test)-[\w.-]+/); r0.echoedName = m ? m[0] : '';
      if (r0.accepted && r0.location) {
        const g = await fetchImpl(r0.location, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
        r0.servedType = g.headers.get('content-type') || ''; r0.servedDisposition = g.headers.get('content-disposition') || ''; r0.csp = g.headers.get('content-security-policy') || '';
        r0.servedBody = (await g.text().catch(() => '')).slice(0, 4096);
        r0.sameOrigin = new URL(r0.location).origin === base.origin;
      }
    } catch (e) { r0.error = String(e && e.message || e).slice(0, 80); }
    results.push(r0);
  }
  return {
    target: base.href, marker,
    uploaded: results.filter((r) => r.accepted).map((r) => ({ name: r.name, location: r.location || '(not reported)' })),
    note: 'Remove the uploaded test files listed above; they are inert markers.',
    findings: evaluate(results, marker),
  };
}

module.exports = { testFiles, evaluate, auditUploads };
