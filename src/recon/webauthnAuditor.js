'use strict';
/*
 * PASSKEY / WEBAUTHN CONFIGURATION (security research roadmap B, item 23; 2026-12-27).
 *
 * Two public files say how far a site trusts passkeys made elsewhere: /.well-known/webauthn lists the RELATED ORIGINS
 * whose passkeys this site accepts (WebAuthn Level 3 related origin requests), and /.well-known/passkey-endpoints
 * says where a password manager can enrol or manage passkeys. A related-origins list that names http origins, other
 * companies' sites or a very long list widens who can obtain a valid assertion for this relying party.
 * Two GETs of public files; evaluate() is pure (tested).
 */

const siteOf = (h) => String(h || '').toLowerCase().split('.').slice(-2).join('.');
const finding = (key, title, severity, detail = {}) => ({ key, title, severity, category: severity === 'INFO' || severity === 'LOW' ? 'POSTURE_HARDENING' : 'EXPLOITABLE_VULNERABILITY', cwe: key === 'webauthn_related_http' ? 'CWE-319' : 'CWE-346', detail, source: 'webauthnAuditor' });

function evaluateRelatedOrigins(doc, host) {
  const out = [];
  const origins = doc && Array.isArray(doc.origins) ? doc.origins.map(String) : null;
  if (!origins) return out;
  const http = origins.filter((o) => /^http:\/\//i.test(o));
  if (http.length) out.push(finding('webauthn_related_http', 'Passkeys are accepted from related origins served over plain http', 'HIGH', { origins: http }));
  const foreign = origins.filter((o) => { try { return siteOf(new URL(o).hostname) !== siteOf(host); } catch { return true; } });
  if (foreign.length) out.push(finding('webauthn_related_foreign', `Passkeys for this site are accepted from ${foreign.length} other site(s)`, foreign.length > 5 ? 'MEDIUM' : 'LOW', { origins: foreign.slice(0, 20) }));
  if (origins.length > 20) out.push(finding('webauthn_related_many', `The related-origins list names ${origins.length} origins`, 'LOW', { count: origins.length }));
  if (origins.some((o) => /\*/.test(o))) out.push(finding('webauthn_related_wildcard', 'The related-origins list contains a wildcard (browsers ignore it, but the intent is too broad)', 'LOW', {}));
  return out;
}

function evaluatePasskeyEndpoints(doc) {
  const out = [];
  if (!doc || typeof doc !== 'object') return out;
  for (const k of ['enroll', 'manage']) {
    const v = doc[k];
    if (v && !/^https:\/\//i.test(String(v))) out.push(finding('passkey_endpoint_insecure', `The passkey ${k} endpoint is not https`, 'MEDIUM', { [k]: v }));
  }
  out.push(finding('passkey_endpoints_published', 'Passkey enrolment and management endpoints are published (good practice; listed for the record)', 'INFO', { enroll: doc.enroll || null, manage: doc.manage || null }));
  return out;
}

async function auditWebauthn(target, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  let origin;
  try { origin = new URL(/^https?:\/\//i.test(String(target)) ? String(target) : 'https://' + String(target)); }
  catch { return { target, error: 'not a URL or domain', findings: [] }; }
  const get = async (p) => {
    try {
      const r = await fetchImpl(origin.origin + p, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
      if (r.status !== 200) return { status: r.status };
      return { status: 200, doc: await r.json().catch(() => null) };
    } catch (e) { return { error: String(e && e.message || e).slice(0, 80) }; }
  };
  const related = await get('/.well-known/webauthn');
  const endpoints = await get('/.well-known/passkey-endpoints');
  return {
    target: origin.origin,
    documents: { webauthn: related.status || related.error, passkeyEndpoints: endpoints.status || endpoints.error },
    findings: [...evaluateRelatedOrigins(related.doc, origin.hostname), ...evaluatePasskeyEndpoints(endpoints.doc)],
  };
}

module.exports = { evaluateRelatedOrigins, evaluatePasskeyEndpoints, auditWebauthn };
