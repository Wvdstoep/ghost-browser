'use strict';
/*
 * PASSWORD-RESET FLOW (security research roadmap, authentication; 2026-12-27).
 *
 * The weaknesses that turn "reset my password" into account takeover:
 *   - HOST-HEADER POISONING: the reset link is built from the Host/X-Forwarded-Host header, so an attacker sets it to
 *     their own domain and the victim's reset token arrives at the attacker.
 *   - TOKEN IN THE RESPONSE or in a redirect (so it never needed the email at all).
 *   - A GUESSABLE TOKEN (short, sequential, low entropy).
 * This triggers the reset for a TEST account the owner gives, with an attacker-shaped Host header, and reads the
 * response and (if the owner supplies the delivered link) the token. It sends the form's own "email sent" request
 * only; it never follows the reset or changes the password. evaluate() is pure (tested).
 */
const { estimateBits } = require('./tokenRandomnessAuditor');

/** o: { reflectsHost, hostInBody, tokenInResponse, deliveredToken } → [finding] */
function evaluate(o = {}) {
  const out = [];
  const f = (key, title, severity, detail, cwe) => out.push({ key, title, severity, cwe, category: 'EXPLOITABLE_VULNERABILITY', detail, source: 'passwordResetAuditor' });
  if (o.reflectsHost) f('reset_host_header_poisoning', "The reset link is built from the request's Host header: an attacker can point the victim's reset email at their own domain", 'HIGH', { evilHost: o.evilHost }, 'CWE-640');
  if (o.tokenInResponse) f('reset_token_in_response', 'The password-reset response contains the reset token (the email is not needed)', 'HIGH', {}, 'CWE-640');
  const tok = String(o.deliveredToken || '');
  if (tok) {
    if (/^\d+$/.test(tok) && tok.length <= 6) f('reset_token_guessable', `The reset token is a ${tok.length}-digit number`, 'HIGH', { length: tok.length }, 'CWE-640');
    else { const bits = estimateBits([tok]); if (bits < 64) f('reset_token_low_entropy', `The reset token carries about ${bits} bits of randomness`, bits < 40 ? 'HIGH' : 'MEDIUM', { bits }, 'CWE-330'); }
  }
  return out;
}

async function auditPasswordReset({ resetUrl, email, field = 'email', format = 'json', deliveredLink = '' } = {}, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!resetUrl || !email) return { error: 'resetUrl and the email of a TEST account are required', findings: [] };
  const evilHost = 'gb-reset-test.example';
  const body = format === 'form' ? new URLSearchParams({ [field]: email }).toString() : JSON.stringify({ [field]: email });
  let res = { status: 0, body: '', location: '' };
  try {
    const r = await fetchImpl(resetUrl, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': format === 'form' ? 'application/x-www-form-urlencoded' : 'application/json', host: evilHost, 'x-forwarded-host': evilHost }, body });
    res = { status: r.status, body: (await r.text().catch(() => '')).slice(0, 4000), location: r.headers.get('location') || '' };
  } catch (e) { return { target: resetUrl, error: String(e && e.message || e).slice(0, 80), findings: [] }; }
  const deliveredToken = (() => { try { const u = new URL(deliveredLink); return u.searchParams.get('token') || u.searchParams.get('t') || u.searchParams.get('code') || (u.pathname.match(/[A-Za-z0-9_-]{8,}$/) || [''])[0]; } catch { return ''; } })();
  const reflectsHost = (res.body + ' ' + res.location).includes(evilHost) || String(deliveredLink).includes(evilHost);
  const tokenInResponse = /["'](reset[_-]?token|token|code)["']\s*[:=]\s*["'][A-Za-z0-9_-]{8,}/i.test(res.body) || /[?&](token|t|code)=[A-Za-z0-9_-]{8,}/.test(res.body + ' ' + res.location);
  const verdict = evaluate({ reflectsHost, evilHost, tokenInResponse, deliveredToken });
  return { target: resetUrl, status: res.status, reflectsHost, tokenInResponse, hadDeliveredLink: !!deliveredLink, findings: verdict };
}

module.exports = { evaluate, auditPasswordReset };
