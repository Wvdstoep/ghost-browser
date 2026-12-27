'use strict';
/*
 * REFRESH-TOKEN ROTATION AND REUSE DETECTION (security research roadmap B, item 22; 2026-12-27).
 *
 * A refresh token that can be used again and again is a long-lived key: whoever copies it once keeps minting access
 * tokens. The modern rule (OAuth 2.0 Security BCP) is ROTATION (each use returns a new refresh token and retires the
 * old one) with REUSE DETECTION (presenting a retired token revokes the whole family, the new one included, because
 * it means two parties hold it). This checks both with a refresh token of a TEST account the owner supplies:
 *   1. use R1 → expect an access token and a new R2
 *   2. use R1 again → must be refused (otherwise: no rotation)
 *   3. use R2 → after a replay of R1, a server with reuse detection refuses it too
 * Tokens are used for these requests only and never stored or reported (only whether each call succeeded).
 * evaluate() is pure (tested).
 */

/** steps: { first: {ok, rotated}, replay: {ok}, afterReplay: {ok} } → { findings, concluded, why? } */
function evaluate(steps = {}) {
  const findings = [];
  if (!steps.first || !steps.first.ok) return { findings, concluded: false, why: 'the first refresh did not succeed: check the token URL, the format and that the refresh token is fresh' };
  const f = (key, title, severity, cwe) => findings.push({ key, title, severity, cwe, category: 'EXPLOITABLE_VULNERABILITY', source: 'refreshTokenAuditor' });
  if (!steps.first.rotated) f('refresh_no_rotation', 'A refresh returns no new refresh token: the same token keeps working (no rotation)', steps.replay && steps.replay.ok ? 'HIGH' : 'MEDIUM', 'CWE-613');
  if (steps.first.rotated && steps.replay && steps.replay.ok) f('refresh_token_reusable', 'A refresh token still works after it was rotated (the old one is not retired)', 'HIGH', 'CWE-613');
  if (steps.first.rotated && steps.replay && !steps.replay.ok && steps.afterReplay && steps.afterReplay.ok) f('refresh_no_reuse_detection', 'Replaying a retired refresh token does not revoke its family (no reuse detection)', 'MEDIUM', 'CWE-613');
  return { findings, concluded: true };
}

const pick = (j, names) => { for (const n of names) { if (j && typeof j[n] === 'string' && j[n]) return j[n]; } return ''; };
const REFRESH = ['refresh_token', 'refreshToken'];
const ACCESS = ['access_token', 'accessToken', 'token', 'id_token'];

async function auditRefreshTokens({ tokenUrl, refreshToken, format = 'oauth', clientId = '', field = 'refresh_token' } = {}, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!tokenUrl || !refreshToken) return { error: 'tokenUrl and the refresh token of a TEST account are required', findings: [] };
  const use = async (rt) => {
    const body = format === 'json'
      ? JSON.stringify({ [field]: rt, ...(clientId ? { client_id: clientId } : {}) })
      : new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt, ...(clientId ? { client_id: clientId } : {}) }).toString();
    try {
      const r = await fetchImpl(tokenUrl, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), body,
        headers: { 'content-type': format === 'json' ? 'application/json' : 'application/x-www-form-urlencoded', accept: 'application/json' } });
      let j = null; try { j = JSON.parse(await r.text()); } catch { j = null; }
      const ok = r.status >= 200 && r.status < 300 && !!pick(j, ACCESS);
      return { ok, status: r.status, next: ok ? pick(j, REFRESH) : '' };
    } catch (e) { return { ok: false, status: 0, error: String(e && e.message || e).slice(0, 80) }; }
  };
  const first = await use(refreshToken);
  const rotated = !!first.next && first.next !== refreshToken;
  const replay = first.ok ? await use(refreshToken) : null;
  const afterReplay = first.ok && rotated ? await use(first.next) : null;
  const verdict = evaluate({ first: { ok: first.ok, rotated }, replay: replay && { ok: replay.ok }, afterReplay: afterReplay && { ok: afterReplay.ok } });
  // statuses only: the tokens themselves are never returned
  return { target: tokenUrl, calls: { first: first.status, replay: replay && replay.status, afterReplay: afterReplay && afterReplay.status }, rotated, ...verdict };
}

module.exports = { evaluate, auditRefreshTokens };
