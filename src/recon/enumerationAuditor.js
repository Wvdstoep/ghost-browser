'use strict';
/*
 * ACCOUNT ENUMERATION (security research roadmap, authentication; 2026-12-27).
 *
 * A login, signup or password-reset form that answers differently for a real account than for one that does not
 * exist lets an outsider build a list of valid accounts (the first half of credential stuffing). This asks each form
 * once with an address that exists (a TEST account the owner gives) and once with a random address that does not, and
 * compares the answers: the status, a visible "no such user / already registered" message, and a markedly different
 * response time. It sends NO passwords and makes no real account; the reset probe only triggers the form's "we sent
 * an email" path for the test address. evaluate() is pure (tested).
 */

const MSG = /(no such (user|account)|user not found|unknown (email|user)|not registered|already (registered|taken|in use)|email exists|account exists|incorrect password|wrong password)/i;

/** pair: { form, existing: {status, body, ms}, missing: {status, body, ms} } → a finding or null */
function evaluate(pair) {
  if (!pair || !pair.existing || !pair.missing) return null;
  const e = pair.existing, m = pair.missing;
  const statusDiffers = e.status !== m.status;
  const msgDiffers = MSG.test(String(e.body || '')) !== MSG.test(String(m.body || '')) || (MSG.test(String(e.body || '')) && MSG.test(String(m.body || '')) && firstMsg(e.body) !== firstMsg(m.body));
  const timeDiffers = Number.isFinite(e.ms) && Number.isFinite(m.ms) && Math.abs(e.ms - m.ms) > 400 && Math.max(e.ms, m.ms) > 2 * Math.min(e.ms, m.ms);
  if (!statusDiffers && !msgDiffers && !timeDiffers) return null;
  const how = [statusDiffers && `status ${m.status} vs ${e.status}`, msgDiffers && 'a different message', timeDiffers && `a timing gap (${Math.round(Math.abs(e.ms - m.ms))} ms)`].filter(Boolean).join(', ');
  return { key: 'account_enumeration', title: `The ${pair.form} form reveals whether an account exists (${how})`, severity: timeDiffers && !statusDiffers && !msgDiffers ? 'LOW' : 'MEDIUM', cwe: 'CWE-204', category: 'EXPLOITABLE_VULNERABILITY', detail: { form: pair.form, how }, source: 'enumerationAuditor' };
}
const firstMsg = (b) => (String(b || '').match(MSG) || [''])[0].toLowerCase();

async function auditEnumeration({ loginUrl, signupUrl, resetUrl, existingEmail, field = 'email', format = 'json' } = {}, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!existingEmail || (!loginUrl && !signupUrl && !resetUrl)) return { error: 'existingEmail (a TEST account) and at least one of loginUrl / signupUrl / resetUrl are required', findings: [] };
  const missingEmail = `gb-nobody-${Math.random().toString(36).slice(2, 10)}@gb-enum-test.example`;
  const send = async (url, email, extra) => {
    const body = format === 'form' ? new URLSearchParams({ [field]: email, ...extra }).toString() : JSON.stringify({ [field]: email, ...extra });
    const t0 = Date.now();
    try { const r = await fetchImpl(url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'content-type': format === 'form' ? 'application/x-www-form-urlencoded' : 'application/json' }, body }); const text = await r.text().catch(() => ''); return { status: r.status, body: text.slice(0, 2000), ms: Date.now() - t0 }; }
    catch (e) { return { status: 0, body: '', ms: Date.now() - t0, error: String(e && e.message || e).slice(0, 80) }; }
  };
  const findings = []; const checked = [];
  // login is probed WITHOUT a real password: a wrong password for a real vs missing account often differs
  for (const [form, url, extra] of [['login', loginUrl, { password: 'gb-not-the-password' }], ['signup', signupUrl, {}], ['password-reset', resetUrl, {}]]) {
    if (!url) continue;
    const existing = await send(url, existingEmail, extra);
    const missing = await send(url, missingEmail, extra);
    checked.push(form);
    const f = evaluate({ form, existing, missing });
    if (f) findings.push(f);
  }
  return { checked, findings };
}

module.exports = { evaluate, auditEnumeration };
