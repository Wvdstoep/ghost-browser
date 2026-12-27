'use strict';
/*
 * API VERSION DOWNGRADE (security research roadmap E, item 58; 2026-12-27).
 *
 * An API that moved to /v2 often leaves /v1 running, and the old version keeps the old rules: no authentication, a
 * wider response, no rate limit. For each discovered endpoint with a version in its path, this asks the neighbouring
 * versions the same GET WITHOUT credentials and compares: where the current version refuses (401/403) and an older one
 * answers 200 with data, the old version is a way around the new rules.
 *
 * GET only, no credentials, at most `maxRequests` requests. compare() is pure (tested).
 */

const VERSION = /\/(v|version)(\d{1,2})(?=\/|$)/i;

/** /api/v3/users/1 → [/api/v2/users/1, /api/v1/users/1, /api/v4/users/1, /api/users/1] */
function siblings(url) {
  let u; try { u = new URL(url); } catch { return []; }
  const m = u.pathname.match(VERSION);
  if (!m) return [];
  const n = Number(m[2]); const out = [];
  for (let k = n - 1; k >= Math.max(0, n - 3); k--) { const c = new URL(u.href); c.pathname = u.pathname.replace(VERSION, `/${m[1]}${k}`); out.push({ version: `${m[1]}${k}`, url: c.href }); }
  const up = new URL(u.href); up.pathname = u.pathname.replace(VERSION, `/${m[1]}${n + 1}`); out.push({ version: `${m[1]}${n + 1}`, url: up.href });
  const none = new URL(u.href); none.pathname = u.pathname.replace(VERSION, '') || '/'; out.push({ version: 'unversioned', url: none.href });
  return out;
}

/** current = { status, bytes, json }, other = same shape → a finding or null */
function compare(endpoint, current, sibling, other) {
  if (!current || !other) return null;
  const refused = current.status === 401 || current.status === 403;
  const answers = other.status === 200 && other.json && other.bytes > 2;
  if (refused && answers) {
    return { key: 'api_version_downgrade', title: `${sibling.version} of ${new URL(endpoint).pathname} answers without authentication while the current version refuses`, severity: 'HIGH', cwe: 'CWE-284', category: 'EXPLOITABLE_VULNERABILITY', endpoint, sibling: sibling.url, detail: { current: current.status, sibling: other.status, bytes: other.bytes }, source: 'apiVersionAuditor' };
  }
  if (current.status === 200 && answers && other.bytes > current.bytes * 1.5 && other.bytes - current.bytes > 200) {
    return { key: 'api_version_wider', title: `${sibling.version} of ${new URL(endpoint).pathname} returns noticeably more data than the current version`, severity: 'LOW', cwe: 'CWE-213', category: 'POSTURE_HARDENING', endpoint, sibling: sibling.url, detail: { currentBytes: current.bytes, siblingBytes: other.bytes }, source: 'apiVersionAuditor' };
  }
  return null;
}

async function probe(url, fetchImpl, timeoutMs) {
  try {
    const r = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    const text = await r.text().catch(() => '');
    let json = false; try { JSON.parse(text); json = true; } catch { json = false; }
    return { status: r.status, bytes: text.length, json };
  } catch (e) { return { status: 0, bytes: 0, json: false, error: String(e && e.message || e).slice(0, 80) }; }
}

/** endpoints: versioned API URLs (e.g. a target workspace's apiEndpoints). → { checked, requests, findings } */
async function auditApiVersions(endpoints = [], { fetchImpl = fetch, timeoutMs = 8000, maxRequests = 40 } = {}) {
  const findings = []; let requests = 0; const checked = [];
  for (const ep of [...new Set((Array.isArray(endpoints) ? endpoints : [endpoints]).map(String))].filter((e) => VERSION.test(e))) {
    if (requests >= maxRequests) break;
    const current = await probe(ep, fetchImpl, timeoutMs); requests++;
    checked.push(ep);
    for (const sib of siblings(ep)) {
      if (requests >= maxRequests) break;
      const other = await probe(sib.url, fetchImpl, timeoutMs); requests++;
      const f = compare(ep, current, sib, other);
      if (f) findings.push(f);
    }
  }
  return { checked, requests, findings };
}

module.exports = { siblings, compare, auditApiVersions };
