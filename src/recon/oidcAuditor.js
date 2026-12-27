'use strict';
/*
 * OAUTH / OPENID CONNECT CONFIGURATION AUDIT (security research roadmap B, item 28; 2026-12-27).
 *
 * oauthPkceAuditor probes one authorisation flow. Most of what makes an identity provider weak is already stated
 * in public, in its discovery document (/.well-known/openid-configuration, RFC 8414's
 * /.well-known/oauth-authorization-server): which flows it allows, whether PKCE can be skipped or downgraded to
 * "plain", whether ID tokens may be unsigned, whether its endpoints are plain http or on another host. Reading it
 * is a single GET of a public file: non-destructive by construction.
 *
 * evaluateConfig() is pure (tested); auditOidcDiscovery() fetches the documents. It is called through the recon
 * scope guard, so the host must be in scope and resolve to the public internet.
 */

const finding = (key, title, severity, detail, cwe = '') => ({ key, title, severity, category: severity === 'INFO' || severity === 'LOW' ? 'POSTURE_HARDENING' : 'EXPLOITABLE_VULNERABILITY', cwe, detail, source: 'oidcAuditor' });

function hostOf(u) { try { return new URL(String(u)).hostname.toLowerCase(); } catch { return ''; } }
function siteOf(h) { return String(h || '').split('.').slice(-2).join('.'); }

/**
 * Judge one discovery document fetched from `origin` (e.g. https://id.example.com).
 * → [finding]
 */
function evaluateConfig(cfg, origin) {
  const out = [];
  if (!cfg || typeof cfg !== 'object') return out;
  const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x)) : []);
  const originHost = hostOf(origin);

  // issuer must be exactly this server (OIDC Discovery 4.3): a mismatch enables token mix-up between issuers
  if (cfg.issuer && String(cfg.issuer).replace(/\/$/, '') !== String(origin).replace(/\/$/, '')) {
    out.push(finding('oidc_issuer_mismatch', 'OIDC issuer does not match the server it was fetched from', 'MEDIUM', { issuer: cfg.issuer, fetchedFrom: origin }, 'CWE-346'));
  }
  // every endpoint over https, on this server's site
  for (const k of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri', 'end_session_endpoint', 'registration_endpoint', 'revocation_endpoint', 'introspection_endpoint']) {
    const v = cfg[k]; if (!v) continue;
    if (!/^https:\/\//i.test(String(v))) out.push(finding('oidc_insecure_endpoint', `OAuth ${k} is not served over HTTPS`, 'HIGH', { [k]: v }, 'CWE-319'));
    else if (originHost && siteOf(hostOf(v)) !== siteOf(originHost)) out.push(finding('oidc_foreign_endpoint', `OAuth ${k} points to another site`, 'LOW', { [k]: v, server: originHost }));
  }
  const responseTypes = arr(cfg.response_types_supported);
  if (responseTypes.some((t) => /\btoken\b/.test(t) && !/^code$/.test(t))) {
    out.push(finding('oidc_implicit_flow', 'OAuth implicit flow is enabled (tokens returned in the redirect)', 'MEDIUM', { response_types_supported: responseTypes }, 'CWE-522'));
  }
  const pkce = arr(cfg.code_challenge_methods_supported);
  if (responseTypes.includes('code') || arr(cfg.grant_types_supported).includes('authorization_code')) {
    if (!pkce.length) out.push(finding('oidc_no_pkce', 'OAuth server does not advertise PKCE', 'MEDIUM', { code_challenge_methods_supported: null }, 'CWE-345'));
    else if (pkce.includes('plain')) out.push(finding('oidc_plain_pkce', 'OAuth server accepts the "plain" PKCE method (downgradable)', 'LOW', { code_challenge_methods_supported: pkce }));
  }
  const idAlgs = arr(cfg.id_token_signing_alg_values_supported);
  if (idAlgs.map((a) => a.toLowerCase()).includes('none')) out.push(finding('jwt_none', 'ID tokens may be unsigned (alg "none" advertised)', 'HIGH', { id_token_signing_alg_values_supported: idAlgs }, 'CWE-347'));
  if (idAlgs.length && idAlgs.every((a) => /^HS/i.test(a))) out.push(finding('oidc_symmetric_only', 'ID tokens are signed with a shared secret only (HS*)', 'LOW', { id_token_signing_alg_values_supported: idAlgs }));
  const authMethods = arr(cfg.token_endpoint_auth_methods_supported);
  if (authMethods.includes('none') && !pkce.length) out.push(finding('oidc_public_clients_no_pkce', 'Public clients (no client secret) without PKCE', 'MEDIUM', { token_endpoint_auth_methods_supported: authMethods }));
  if (arr(cfg.grant_types_supported).includes('password')) out.push(finding('oauth_password_grant', 'OAuth password grant is enabled (credentials pass through clients)', 'MEDIUM', { grant_types_supported: arr(cfg.grant_types_supported) }, 'CWE-522'));
  // Open dynamic client registration (RFC 7591) is by design for MCP / "sign in with" connectors — claude.ai registers
  // itself before any human is present — so it is NOT a gap that it lacks authorisation. The real risk is UNBOUNDED
  // registration (bulk client spam), which a rate limit, not an auth gate, addresses. Reported INFO, worded accordingly.
  if (cfg.registration_endpoint) out.push(finding('oauth_open_registration', 'Open dynamic client registration (RFC 7591) is enabled — expected for MCP / OAuth connector sign-in; make sure it is rate-limited so clients cannot be registered in bulk', 'INFO', { registration_endpoint: cfg.registration_endpoint }));
  if (cfg.request_uri_parameter_supported === true && cfg.require_request_uri_registration !== true) {
    out.push(finding('oidc_request_uri_unregistered', 'request_uri accepted without pre-registration (server-side fetch of client-supplied URLs)', 'LOW', { request_uri_parameter_supported: true }, 'CWE-918'));
  }
  return out;
}

const PATHS = ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server'];

/** Fetch and judge the discovery documents of a target. Redirects are not followed. */
async function auditOidcDiscovery(target, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  let origin;
  try { const u = new URL(/^https?:\/\//i.test(String(target)) ? String(target) : 'https://' + String(target)); origin = u.origin; }
  catch { return { target, error: 'not a URL or domain', findings: [] }; }
  const documents = [];
  const findings = [];
  for (const p of PATHS) {
    try {
      const r = await fetchImpl(origin + p, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
      if (r.status !== 200) { documents.push({ path: p, status: r.status }); continue; }
      const cfg = await r.json().catch(() => null);
      if (!cfg) { documents.push({ path: p, status: 200, error: 'not JSON' }); continue; }
      documents.push({ path: p, status: 200, issuer: cfg.issuer || null });
      for (const f of evaluateConfig(cfg, origin)) if (!findings.some((x) => x.key === f.key && JSON.stringify(x.detail) === JSON.stringify(f.detail))) findings.push(f);
    } catch (e) { documents.push({ path: p, error: String(e && e.message || e).slice(0, 120) }); }
  }
  return { target: origin, documents, found: documents.some((d) => d.status === 200 && !d.error), findings };
}

module.exports = { evaluateConfig, auditOidcDiscovery, PATHS };
