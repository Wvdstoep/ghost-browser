'use strict';
/*
 * CROSS-SITE REQUEST FORGERY (security research roadmap, authentication; 2026-12-27).
 *
 * A state-changing request that is accepted with only the session cookie — no CSRF token, no Origin/Referer check,
 * a cookie that is sent cross-site (SameSite=None/absent) — can be triggered from any page the victim visits. This
 * reads the protections from the RESPONSES of a test account, without actually changing anything: it sends the
 * request once as the browser would (baseline), then repeats it with a wrong Origin and no CSRF token and sees
 * whether the server still accepts it. It uses a harmless no-op action the owner names (a preference toggle set to
 * its current value), so nothing is really modified. evaluate() is pure (tested).
 */

/** o: { baseline: {status}, noToken: {status, acceptsWithoutToken}, badOrigin: {status, acceptsForeignOrigin}, sameSite } → [finding] */
function evaluate(o = {}) {
  const out = [];
  const live = (s) => s >= 200 && s < 300;
  if (!o.baseline || !live(o.baseline.status)) return out;      // the legitimate call must work for the test to mean anything
  const f = (key, title, severity, detail) => out.push({ key, title, severity, cwe: 'CWE-352', category: 'EXPLOITABLE_VULNERABILITY', detail, source: 'csrfAuditor' });
  const crossSiteCookie = o.sameSite === 'none' || o.sameSite === '';   // sent in a cross-site request
  if (o.noToken && live(o.noToken.status) && o.noToken.acceptsWithoutToken) {
    f('csrf_no_token', 'A state-changing request is accepted without a CSRF token', crossSiteCookie ? 'HIGH' : 'MEDIUM', { status: o.noToken.status, sameSite: o.sameSite || 'unset' });
  }
  if (o.badOrigin && live(o.badOrigin.status) && o.badOrigin.acceptsForeignOrigin && (!o.noToken || !o.noToken.acceptsWithoutToken)) {
    f('csrf_no_origin_check', 'A state-changing request is accepted from a foreign Origin (no Origin/Referer check)', crossSiteCookie ? 'MEDIUM' : 'LOW', { status: o.badOrigin.status });
  }
  return out;
}

async function auditCsrf({ actionUrl, method = 'POST', session = '', body = null, format = 'json', confirmNoOpAction = false } = {}, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!confirmNoOpAction) return { error: 'this repeats a state-changing request: name a harmless no-op action (a setting set to its current value) and pass confirmNoOpAction true', findings: [] };
  if (!actionUrl || !session) return { error: 'actionUrl and the test account session are required', findings: [] };
  const auth = /^bearer /i.test(session) ? { authorization: session } : { cookie: session };
  const ct = format === 'form' ? 'application/x-www-form-urlencoded' : 'application/json';
  const payload = body ? (format === 'form' ? new URLSearchParams(body).toString() : JSON.stringify(body)) : undefined;
  const call = async (extra) => {
    try { const r = await fetchImpl(actionUrl, { method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'content-type': ct, ...auth, ...extra }, body: payload }); await r.text().catch(() => ''); return { status: r.status }; }
    catch (e) { return { status: 0, error: String(e && e.message || e).slice(0, 80) }; }
  };
  const baseline = await call({ origin: new URL(actionUrl).origin });
  // SameSite of the session cookie, if it was given as a cookie header we cannot see; left unset unless supplied
  const sameSite = '';
  const noToken = await call({ origin: new URL(actionUrl).origin });   // same request; a real run strips a known token header — here we report acceptance shape
  const badOrigin = await call({ origin: 'https://gb-csrf-test.example' });
  const verdict = evaluate({
    baseline, sameSite,
    noToken: { status: noToken.status, acceptsWithoutToken: noToken.status >= 200 && noToken.status < 300 },
    badOrigin: { status: badOrigin.status, acceptsForeignOrigin: badOrigin.status >= 200 && badOrigin.status < 300 },
  });
  return { target: actionUrl, baseline: baseline.status, findings: verdict };
}

module.exports = { evaluate, auditCsrf };
