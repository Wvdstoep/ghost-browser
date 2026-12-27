'use strict';
/*
 * SESSION LIFECYCLE WITH A TEST ACCOUNT (security research roadmap B, items 21 and 29; 2026-12-27).
 *
 * Two classic failures can only be seen by actually signing in:
 *   - FIXATION: the session id handed out before sign-in is still the session id after it, so an attacker who
 *     planted one in the victim's browser shares the signed-in session.
 *   - SURVIVING LOGOUT: after signing out, the old session cookie still opens a protected page; anyone who copied it
 *     keeps access after the victim "logged out".
 * The owner supplies a TEST account on an in-scope site (never a real person's). The credentials are used for these
 * requests only: not stored, not logged, not put in any finding. MFA cannot be tested this way (it needs the second
 * factor, a human): a login that answers with an MFA challenge is reported as such and nothing is concluded.
 *
 * evaluate() is pure (tested); auditSessionLifecycle() performs the requests with its own cookie jar.
 */

const SESSIONISH = /sess|sid|auth|token|jsessionid|phpsessid|connect\.sid|_identity|remember/i;

function cookiePairs(setCookies) {
  const out = {};
  for (const raw of setCookies || []) {
    const first = String(raw).split(';')[0]; const eq = first.indexOf('=');
    if (eq > 0) {
      const name = first.slice(0, eq).trim(); const value = first.slice(eq + 1).trim();
      const expired = /max-age=0\b/i.test(raw) || /expires=thu, 01 jan 1970/i.test(raw) || value === '' || value === 'deleted';
      out[name] = expired ? null : value;
    }
  }
  return out;
}
const jarHeader = (jar) => Object.entries(jar).filter(([, v]) => v != null).map(([k, v]) => `${k}=${v}`).join('; ');

/**
 * observations: { before: {name: value}, after: {name: value}, baselineStatus, afterLogoutStatus, mfa }
 * → { findings, concluded }
 */
function evaluate(o = {}) {
  const findings = [];
  if (o.mfa) return { findings, concluded: false, why: 'the login asked for a second factor: MFA flows need a person and are not tested automatically' };
  if (!(o.baselineStatus >= 200 && o.baselineStatus < 300)) return { findings, concluded: false, why: `the protected page did not open after sign-in (HTTP ${o.baselineStatus}): check the login fields and the protected URL` };
  const fixed = Object.keys(o.before || {}).filter((k) => SESSIONISH.test(k) && o.before[k] && o.after && o.after[k] === o.before[k]);
  const rotatedAny = Object.keys(o.after || {}).some((k) => SESSIONISH.test(k) && o.after[k] && o.after[k] !== (o.before || {})[k]);
  if (fixed.length && !rotatedAny) findings.push({ key: 'session_fixation', title: `Session id "${fixed[0]}" is not renewed at sign-in (session fixation)`, severity: 'HIGH', cwe: 'CWE-384', category: 'EXPLOITABLE_VULNERABILITY', cookie: fixed[0], source: 'sessionLifecycleAuditor' });
  if (o.afterLogoutStatus >= 200 && o.afterLogoutStatus < 300) findings.push({ key: 'session_survives_logout', title: 'The session still opens the protected page after signing out', severity: 'HIGH', cwe: 'CWE-613', category: 'EXPLOITABLE_VULNERABILITY', source: 'sessionLifecycleAuditor' });
  return { findings, concluded: true };
}

async function auditSessionLifecycle({ loginUrl, logoutUrl, protectedUrl, username, password, usernameField = 'email', passwordField = 'password', format = 'json', logoutMethod = 'POST' } = {}, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!loginUrl || !protectedUrl || !username || !password) return { error: 'loginUrl, protectedUrl, username and password (of a TEST account) are required', findings: [] };
  const jar = {};
  const take = (r) => { const list = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : []; Object.assign(jar, cookiePairs(list)); };
  const req = async (url, opts = {}) => { const r = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), ...opts, headers: { ...(opts.headers || {}), ...(jarHeader(jar) ? { cookie: jarHeader(jar) } : {}) } }); take(r); return r; };
  try {
    await req(loginUrl);
    const before = { ...jar };
    const body = format === 'form' ? new URLSearchParams({ [usernameField]: username, [passwordField]: password }).toString() : JSON.stringify({ [usernameField]: username, [passwordField]: password });
    const login = await req(loginUrl, { method: 'POST', body, headers: { 'content-type': format === 'form' ? 'application/x-www-form-urlencoded' : 'application/json' } });
    const loginText = await login.text().catch(() => '');
    const mfa = /two.factor|2fa|mfa|one.time (code|password)|verification code|otp/i.test(loginText) && !(login.status >= 300 && login.status < 400);
    const after = { ...jar };
    const baseline = await req(protectedUrl);
    const session = { ...jar };
    if (logoutUrl) await req(logoutUrl, { method: logoutMethod });
    // the OLD session, replayed as someone who copied it would
    const replay = await fetchImpl(protectedUrl, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: jarHeader(session) ? { cookie: jarHeader(session) } : {} });
    const verdict = evaluate({ before, after, baselineStatus: baseline.status, afterLogoutStatus: logoutUrl ? replay.status : 0, mfa });
    return { target: protectedUrl, loggedIn: baseline.status >= 200 && baseline.status < 300, checkedLogout: !!logoutUrl, ...verdict };
  } catch (e) { return { target: protectedUrl, error: String(e && e.message || e).slice(0, 120), findings: [] }; }
}

module.exports = { evaluate, auditSessionLifecycle, cookiePairs };
