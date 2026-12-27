'use strict';
/*
 * SESSION TOKEN RANDOMNESS (security research roadmap F, item 62; 2026-12-27).
 *
 * A session identifier that is short, sequential, time-based or repeated can be guessed. This asks a page several
 * times WITHOUT cookies, so the server hands out a fresh anonymous session each time, and judges the identifiers it
 * issued: length, estimated entropy, repeats, a shared prefix, and numbers that only count up. It looks only at tokens
 * the server gives to anyone who asks; it never signs in.
 *
 * evaluateSamples() is pure (tested).
 */
const { parse } = require('./cookieIsolationAuditor');

const SESSIONISH = /sess|sid|auth|token|jsessionid|phpsessid|asp\.net_sessionid|connect\.sid|_identity/i;

/** Bits of entropy per token estimated from the character set the samples actually use. */
function estimateBits(samples) {
  const chars = new Set(samples.join(''));
  const alphabet = Math.max(chars.size, 2);
  const len = Math.min(...samples.map((s) => s.length));
  return Math.floor(len * Math.log2(alphabet));
}

function commonPrefix(samples) {
  if (!samples.length) return '';
  let p = samples[0];
  for (const s of samples) { while (!s.startsWith(p)) p = p.slice(0, -1); }
  return p;
}

/**
 * samples: { cookieName: [value, value, ...] } from separate anonymous requests.
 * → [finding]
 */
function evaluateSamples(samples = {}) {
  const out = [];
  for (const [name, values] of Object.entries(samples)) {
    const v = (values || []).map((x) => String(x || '')).filter(Boolean);
    if (v.length < 3) continue;
    const f = (key, title, severity, detail, cwe = 'CWE-330') => out.push({ key, title, severity, cwe, cookie: name, category: 'EXPLOITABLE_VULNERABILITY', detail, source: 'tokenRandomnessAuditor' });
    const distinct = new Set(v);
    if (distinct.size < v.length) { f('session_token_repeated', `Session cookie "${name}" was issued with the same value to separate requests`, 'HIGH', { samples: v.length, distinct: distinct.size }, 'CWE-384'); continue; }
    const bits = estimateBits(v);
    if (bits < 64) f('session_token_low_entropy', `Session cookie "${name}" carries about ${bits} bits of randomness (128 or more is the norm)`, bits < 40 ? 'HIGH' : 'MEDIUM', { bits, length: Math.min(...v.map((s) => s.length)) });
    const nums = v.map((s) => (/^\d+$/.test(s) ? Number(s) : NaN));
    if (nums.every(Number.isFinite)) {
      const diffs = nums.slice(1).map((n, i) => n - nums[i]);
      if (diffs.every((d) => d > 0 && d < 1e6)) f('session_token_sequential', `Session cookie "${name}" counts up between requests`, 'HIGH', { values: v.slice(0, 5) });
    }
    const prefix = commonPrefix(v);
    const shortest = Math.min(...v.map((s) => s.length));
    if (prefix.length >= 8 && shortest - prefix.length < 16) f('session_token_shared_prefix', `Session cookie "${name}" values share a ${prefix.length}-character prefix and differ only in the last ${shortest - prefix.length}`, 'MEDIUM', { prefixLength: prefix.length });
  }
  return out;
}

/** GET a page `n` times without cookies and judge the session identifiers it issues. */
async function auditTokenRandomness(target, { n = 6, fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(String(target)) ? String(target) : 'https://' + String(target)); }
  catch { return { target, error: 'not a URL or domain', findings: [] }; }
  const samples = {};
  for (let i = 0; i < Math.min(Math.max(n, 3), 12); i++) {
    try {
      const r = await fetchImpl(url.href, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      const list = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
      for (const raw of list) {
        const c = parse(raw); const value = String(raw).split(';')[0].slice(c.name.length + 1);
        if (c.name && SESSIONISH.test(c.name) && value) (samples[c.name] = samples[c.name] || []).push(value);
      }
    } catch { /* one failed request is not a finding */ }
  }
  return { target: url.href, cookies: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, v.length])), findings: evaluateSamples(samples) };
}

module.exports = { estimateBits, evaluateSamples, auditTokenRandomness };
