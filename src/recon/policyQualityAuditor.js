'use strict';
/*
 * BROWSER SECURITY POLICY QUALITY (security research roadmap E, item 60; 2026-12-27).
 *
 * headersAuditor asks whether the policy headers are THERE. A Content-Security-Policy that allows 'unsafe-inline'
 * scripts, any https: host or data: scripts is present and protects almost nothing; a Permissions-Policy that grants
 * the camera to every embedded frame is present too. This module reads what the policies SAY: CSP directives,
 * Cross-Origin-Embedder/Resource-Policy, and Permissions-Policy grants. Pure evaluation of response headers, plus one
 * GET to collect them.
 */

const finding = (key, title, severity, detail = {}, cwe = '') => ({ key, title, severity, category: severity === 'INFO' || severity === 'LOW' ? 'POSTURE_HARDENING' : 'EXPLOITABLE_VULNERABILITY', cwe, detail, source: 'policyQualityAuditor' });

/** "default-src 'self'; script-src 'self' https:" → { 'default-src': ["'self'"], 'script-src': ["'self'", 'https:'] } */
function parseCsp(value) {
  const out = {};
  for (const part of String(value || '').split(';')) {
    const toks = part.trim().split(/\s+/).filter(Boolean);
    if (!toks.length) continue;
    const name = toks[0].toLowerCase();
    if (!(name in out)) out[name] = toks.slice(1);      // the first occurrence wins, as in browsers
  }
  return out;
}

function evaluateCsp(value, { reportOnly = false } = {}) {
  const out = [];
  const csp = parseCsp(value);
  if (!Object.keys(csp).length) return out;
  const src = (d) => csp[d] || csp['default-src'] || null;
  const script = src('script-src');
  const has = (list, tok) => (list || []).some((t) => t.toLowerCase() === tok);
  const strictDynamic = has(script, "'strict-dynamic'");
  const nonceOrHash = (script || []).some((t) => /^'(nonce-|sha(256|384|512)-)/i.test(t));
  if (reportOnly) out.push(finding('csp_report_only', 'Content-Security-Policy is report-only: it is not enforced', 'LOW', {}));
  if (!script) out.push(finding('csp_no_script_src', 'CSP sets neither script-src nor default-src: scripts are unrestricted', 'MEDIUM', {}, 'CWE-693'));
  else {
    if (has(script, "'unsafe-inline'") && !nonceOrHash && !strictDynamic) out.push(finding('csp_unsafe_inline', "CSP allows 'unsafe-inline' scripts: it does not stop injected script", 'MEDIUM', { 'script-src': script }, 'CWE-79'));
    if (has(script, "'unsafe-eval'")) out.push(finding('csp_unsafe_eval', "CSP allows 'unsafe-eval'", 'LOW', { 'script-src': script }));
    const broad = (script || []).filter((t) => ['*', 'https:', 'http:', 'data:', 'blob:'].includes(t.toLowerCase()) || /^\*\./.test(t) === false && /^(https?:\/\/)?\*$/.test(t));
    if (broad.length && !strictDynamic) out.push(finding('csp_broad_script_source', `CSP lets scripts load from ${broad.join(', ')}`, 'MEDIUM', { 'script-src': script }, 'CWE-79'));
  }
  if (!csp['object-src'] && !(csp['default-src'] && has(csp['default-src'], "'none'"))) out.push(finding('csp_no_object_src', "CSP has no object-src 'none' (plugins can run script)", 'LOW', {}));
  if (!csp['base-uri']) out.push(finding('csp_no_base_uri', 'CSP has no base-uri (an injected <base> tag can redirect relative scripts)', 'LOW', {}));
  if (!csp['frame-ancestors']) out.push(finding('csp_no_frame_ancestors', 'CSP has no frame-ancestors (framing is controlled only by X-Frame-Options, if at all)', 'INFO', {}));
  if (csp['form-action'] === undefined) out.push(finding('csp_no_form_action', 'CSP has no form-action (an injected form can post anywhere)', 'INFO', {}));
  return out;
}

const POWERFUL = ['camera', 'microphone', 'geolocation', 'payment', 'usb', 'serial', 'hid', 'bluetooth', 'display-capture', 'clipboard-read', 'publickey-credentials-get'];
function evaluatePermissionsPolicy(value) {
  const out = [];
  if (!value) return out;
  for (const part of String(value).split(',')) {
    const m = part.trim().match(/^([a-z-]+)=(.*)$/i);
    if (!m) continue;
    const feature = m[1].toLowerCase(); const allow = m[2].trim();
    if (POWERFUL.includes(feature) && (allow === '*' || /\*/.test(allow))) out.push(finding('permissions_policy_wildcard', `Permissions-Policy grants ${feature} to every origin, embedded frames included`, 'MEDIUM', { feature, allow }));
  }
  return out;
}

/** All the policy headers of one response (a plain object of lower-case header names). */
function evaluatePolicies(headers = {}) {
  const h = {}; for (const [k, v] of Object.entries(headers || {})) h[String(k).toLowerCase()] = v;
  const out = [];
  if (h['content-security-policy']) out.push(...evaluateCsp(h['content-security-policy']));
  else if (h['content-security-policy-report-only']) out.push(...evaluateCsp(h['content-security-policy-report-only'], { reportOnly: true }));
  out.push(...evaluatePermissionsPolicy(h['permissions-policy']));
  const corp = String(h['cross-origin-resource-policy'] || '').toLowerCase();
  if (corp === 'cross-origin') out.push(finding('corp_cross_origin', 'Cross-Origin-Resource-Policy: cross-origin lets any site embed these responses', 'INFO', {}));
  const coep = String(h['cross-origin-embedder-policy'] || '').toLowerCase();
  const coop = String(h['cross-origin-opener-policy'] || '').toLowerCase();
  if (coop === 'unsafe-none') out.push(finding('coop_unsafe_none', 'Cross-Origin-Opener-Policy is unsafe-none (other windows keep a handle on this one)', 'LOW', {}));
  if (coep && coep !== 'require-corp' && coep !== 'credentialless' && coep !== 'unsafe-none') out.push(finding('coep_invalid', `Cross-Origin-Embedder-Policy has an unknown value "${coep}"`, 'INFO', {}));
  return out;
}

async function auditPolicyQuality(target, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(String(target)) ? String(target) : 'https://' + String(target)); }
  catch { return { target, error: 'not a URL or domain', findings: [] }; }
  try {
    const r = await fetchImpl(url.href, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const headers = {}; r.headers.forEach((v, k) => { headers[k] = v; });
    return { target: url.href, status: r.status, findings: evaluatePolicies(headers) };
  } catch (e) { return { target: url.href, error: String(e && e.message || e).slice(0, 120), findings: [] }; }
}

module.exports = { parseCsp, evaluateCsp, evaluatePermissionsPolicy, evaluatePolicies, auditPolicyQuality };
