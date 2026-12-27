/*
 * THE LABELLED CORPUS (security research roadmap H3, 2026-12-27).
 *
 * "Zero false positives" was a claim nobody had measured. This is the measurement: every case is a small local HTTP
 * server (or a fixed input) that is KNOWN vulnerable or KNOWN safe, each module runs against it as it would against a
 * real target, and the outcome is counted:
 *   vulnerable + flagged = true positive     vulnerable + silent = false negative (a miss)
 *   safe + silent        = true negative     safe + flagged      = false positive
 * Each case runs on its own server, so a check that looks at the whole origin cannot leak into another case.
 *
 * The expected table is pinned below. A module that starts missing a known weakness, or flagging a known-safe target,
 * changes the numbers and fails this test, so the numbers in docs/security-research.md stay true. Known errors are
 * listed by name (KNOWN), not hidden: they are what the next fix is for.
 *
 * It is a synthetic corpus: it measures each module on the cases it contains, not on the internet at large.
 */
import { describe, it, expect, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';

const R = (m) => require('../src/recon/' + m);
const servers = [];
afterAll(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

/** One server per case; returns its base URL. */
function serve(handler) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => { try { handler(req, res, new URL(req.url, 'http://x')); } catch (e) { res.statusCode = 500; res.end(String(e)); } });
    s.listen(0, '127.0.0.1', () => { servers.push(s); resolve('http://127.0.0.1:' + s.address().port); });
  });
}
const HARD = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const hard = (res) => { for (const [k, v] of Object.entries(HARD)) res.setHeader(k, v); };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const findingsOf = (r) => (r && (r.findings || [])) || [];

/* Each case: module, label, what it is, and run() → true when the module flagged it. */
const CASES = [
  // ── headersAuditor: CORS with credentials + missing defence headers, against a hardened origin ──
  { module: 'headersAuditor', label: 'vulnerable', name: 'reflects any Origin with credentials, no defence headers',
    run: async () => { const b = await serve((req, res) => { res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*'); res.setHeader('Access-Control-Allow-Credentials', 'true'); res.end('<html>hi</html>'); });
      return findingsOf(await R('headersAuditor').auditHttpHeaders(b + '/')).length > 0; } },
  { module: 'headersAuditor', label: 'safe', name: 'hardened headers, no CORS',
    run: async () => { const b = await serve((req, res) => { hard(res); res.end('<html>hi</html>'); }); return findingsOf(await R('headersAuditor').auditHttpHeaders(b + '/')).length > 0; } },

  // ── polyglotSstiAuditor ──
  { module: 'polyglotSstiAuditor', label: 'vulnerable', name: 'evaluates {{a*b}} and ${a*b} in a query parameter',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/search') { res.statusCode = 404; return res.end('not found'); } const q = u.searchParams.get('q') || ''; res.end('<p>' + q.replace(/(\{\{|\$\{|#\{|<%=)\s*(\d+)\s*\*\s*(\d+)\s*(\}\}|\}|%>)/g, (m, a, x, y) => String(x * y)) + '</p>'); });
      return findingsOf(await R('polyglotSstiAuditor').auditPolyglotSsti(b + '/search')).length > 0; } },
  { module: 'polyglotSstiAuditor', label: 'safe', name: 'reflects the template syntax literally (escaped)',
    run: async () => { const b = await serve((req, res, u) => { res.end('<p>' + esc(u.searchParams.get('q') || '') + '</p>'); });
      return findingsOf(await R('polyglotSstiAuditor').auditPolyglotSsti(b + '/search')).length > 0; } },

  // ── throttlingAuditor ──
  { module: 'throttlingAuditor', label: 'vulnerable', name: 'no rate limit at all',
    run: async () => { const b = await serve((req, res) => res.end('{"ok":true}')); return findingsOf(await R('throttlingAuditor').auditThrottling(b + '/api/login')).length > 0; } },
  { module: 'throttlingAuditor', label: 'safe', name: 'RateLimit headers and 429 after a few requests',
    run: async () => { let n = 0; const b = await serve((req, res) => { n++; res.setHeader('RateLimit-Limit', '5'); res.setHeader('RateLimit-Remaining', String(Math.max(0, 5 - n))); res.setHeader('X-RateLimit-Limit', '5'); res.setHeader('X-RateLimit-Remaining', String(Math.max(0, 5 - n)));
      if (n > 5) { res.statusCode = 429; res.setHeader('Retry-After', '60'); return res.end('{"error":"slow down"}'); } res.end('{"ok":true}'); });
      return findingsOf(await R('throttlingAuditor').auditThrottling(b + '/api/login')).length > 0; } },

  // ── policyQualityAuditor ──
  { module: 'policyQualityAuditor', label: 'vulnerable', name: "CSP with 'unsafe-inline' and https: scripts",
    run: async () => { const b = await serve((req, res) => { res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https:"); res.end('x'); });
      return findingsOf(await R('policyQualityAuditor').auditPolicyQuality(b + '/')).some((f) => f.severity === 'MEDIUM' || f.severity === 'HIGH'); } },
  { module: 'policyQualityAuditor', label: 'safe', name: 'strict CSP and permissions',
    run: async () => { const b = await serve((req, res) => { hard(res); res.end('x'); }); return findingsOf(await R('policyQualityAuditor').auditPolicyQuality(b + '/')).length > 0; } },

  // ── cookieIsolationAuditor ──
  { module: 'cookieIsolationAuditor', label: 'vulnerable', name: 'session cookie on the parent domain, SameSite=None, no HttpOnly',
    run: async () => { const b = await serve((req, res) => { res.setHeader('Set-Cookie', 'sid=abc; Domain=.example.com; Path=/; Secure; SameSite=None'); res.end('x'); });
      return findingsOf(await R('cookieIsolationAuditor').auditCookieIsolation(b + '/login')).some((f) => f.severity !== 'INFO'); } },
  { module: 'cookieIsolationAuditor', label: 'safe', name: '__Host- session cookie, HttpOnly, Lax',
    run: async () => { const b = await serve((req, res) => { res.setHeader('Set-Cookie', '__Host-sid=abc; Path=/; Secure; HttpOnly; SameSite=Lax'); res.end('x'); });
      return findingsOf(await R('cookieIsolationAuditor').auditCookieIsolation(b + '/login')).length > 0; } },

  // ── tokenRandomnessAuditor ──
  { module: 'tokenRandomnessAuditor', label: 'vulnerable', name: 'session ids that count up',
    run: async () => { let n = 1000; const b = await serve((req, res) => { res.setHeader('Set-Cookie', `JSESSIONID=${++n}; Path=/`); res.end('x'); });
      return findingsOf(await R('tokenRandomnessAuditor').auditTokenRandomness(b + '/login')).length > 0; } },
  { module: 'tokenRandomnessAuditor', label: 'safe', name: '192-bit random session ids',
    run: async () => { const b = await serve((req, res) => { res.setHeader('Set-Cookie', `JSESSIONID=${crypto.randomBytes(24).toString('base64url')}; Path=/; HttpOnly`); res.end('x'); });
      return findingsOf(await R('tokenRandomnessAuditor').auditTokenRandomness(b + '/login')).length > 0; } },

  // ── oidcAuditor (base URL is the issuer) ──
  { module: 'oidcAuditor', label: 'vulnerable', name: 'implicit flow, plain PKCE, alg none',
    run: async () => { let base; base = await serve((req, res, u) => { if (u.pathname === '/.well-known/openid-configuration') return res.end(JSON.stringify({ issuer: base, authorization_endpoint: base + '/a', token_endpoint: base + '/t', response_types_supported: ['code', 'token'], code_challenge_methods_supported: ['plain'], id_token_signing_alg_values_supported: ['none', 'RS256'] })); res.statusCode = 404; res.end(); });
      return findingsOf(await R('oidcAuditor').auditOidcDiscovery(base)).some((f) => f.severity === 'HIGH' || f.severity === 'MEDIUM'); } },
  { module: 'oidcAuditor', label: 'safe', name: 'code flow with S256 PKCE and RS256 (endpoints on the issuer)',
    run: async () => { let base; base = await serve((req, res, u) => { if (u.pathname === '/.well-known/openid-configuration') return res.end(JSON.stringify({ issuer: base, authorization_endpoint: base + '/a', token_endpoint: base + '/t', jwks_uri: base + '/j', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], id_token_signing_alg_values_supported: ['RS256'], grant_types_supported: ['authorization_code'] })); res.statusCode = 404; res.end(); });
      // a local test server is plain http: the https-endpoint rule is the one finding expected here, and not counted
      return findingsOf(await R('oidcAuditor').auditOidcDiscovery(base)).some((f) => f.key !== 'oidc_insecure_endpoint'); } },

  // ── webauthnAuditor ──
  { module: 'webauthnAuditor', label: 'vulnerable', name: 'passkeys accepted from an http and a foreign origin',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname === '/.well-known/webauthn') return res.end(JSON.stringify({ origins: ['http://shop.example', 'https://partner.example'] })); res.statusCode = 404; res.end(); });
      return findingsOf(await R('webauthnAuditor').auditWebauthn(b)).some((f) => f.severity !== 'INFO'); } },
  { module: 'webauthnAuditor', label: 'safe', name: 'no related origins published',
    run: async () => { const b = await serve((req, res) => { res.statusCode = 404; res.end(); }); return findingsOf(await R('webauthnAuditor').auditWebauthn(b)).some((f) => f.severity !== 'INFO'); } },

  // ── apiVersionAuditor ──
  { module: 'apiVersionAuditor', label: 'vulnerable', name: 'v2 requires a login, v1 still answers without one',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname === '/api/v1/me') return res.end(JSON.stringify({ id: 1, email: 'a@example.com', role: 'admin' })); res.statusCode = u.pathname === '/api/v2/me' ? 401 : 404; res.end('{}'); });
      return findingsOf(await R('apiVersionAuditor').auditApiVersions([b + '/api/v2/me'])).length > 0; } },
  { module: 'apiVersionAuditor', label: 'safe', name: 'every version requires a login',
    run: async () => { const b = await serve((req, res) => { res.statusCode = 401; res.end('{"error":"login"}'); }); return findingsOf(await R('apiVersionAuditor').auditApiVersions([b + '/api/v2/me'])).length > 0; } },

  // ── jwtAuditor (fixed inputs) ──
  { module: 'jwtAuditor', label: 'vulnerable', name: 'alg none', run: async () => findingsOf(R('jwtAuditor').auditToken(b64({ alg: 'none' }) + '.' + b64({ sub: 1 }) + '.')).length > 0 },
  { module: 'jwtAuditor', label: 'vulnerable', name: 'no expiry', run: async () => findingsOf(R('jwtAuditor').auditToken(b64({ alg: 'HS256' }) + '.' + b64({ sub: 1 }) + '.sig')).length > 0 },
  { module: 'jwtAuditor', label: 'safe', name: 'RS256 with a short expiry', run: async () => findingsOf(R('jwtAuditor').auditToken(b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ sub: 1, iat: 1, exp: Math.floor(Date.now() / 1000) + 600 }) + '.sig')).length > 0 },

  // ── canaryAuditor reflection analysis (fixed inputs) ──
  ...(() => {
    const c = R('canaryAuditor'); const k = c.generateCanary();
    const dangerous = (html) => !!c.analyzeReflectionContext(html, k).dangerous;
    return [
      { module: 'canaryAuditor', label: 'vulnerable', name: 'raw in the HTML body', run: async () => dangerous('<div>' + k.probe + '</div>') },
      { module: 'canaryAuditor', label: 'vulnerable', name: 'raw inside an attribute', run: async () => dangerous('<input value="' + k.probe + '">') },
      { module: 'canaryAuditor', label: 'safe', name: 'entity-encoded in the body', run: async () => dangerous('<div>' + k.encodedSafeBody + '</div>') },
      { module: 'canaryAuditor', label: 'safe', name: 'not reflected', run: async () => dangerous('<div>hello</div>') },
      { module: 'canaryAuditor', label: 'safe', name: 'inside a JS string with its double quotes escaped', run: async () => dangerous('<script>var q="' + k.probe.replace(/"/g, '\\"') + '";</script>') },
    ];
  })(),

  // ── attackChains (fixed inputs) ──
  { module: 'attackChains', label: 'vulnerable', name: 'reflected XSS + script-readable session cookie', run: async () => R('attackChains').correlate([{ key: 'canary_reflection', cwe: 'CWE-79', title: 'Reflected unencoded input' }, { key: 'cookie_no_httponly', title: 'Session cookie readable by scripts', httpOnly: false }]).chains.length > 0 },
  { module: 'attackChains', label: 'safe', name: 'posture findings that do not combine', run: async () => R('attackChains').correlate([{ key: 'spf', title: 'SPF missing' }, { key: 'hsts', title: 'Missing HSTS' }, { key: 'csp', title: 'Missing Content-Security-Policy' }]).chains.length > 0 },
];

/* Errors this corpus knows about. Each is a named case; fixing one changes the table on purpose. */
const KNOWN = {
  'canaryAuditor / inside a JS string with its double quotes escaped': 'false positive: quotes inside a script block are judged unsafe even when the string delimiter is escaped',
};

describe('the labelled corpus', () => {
  it('measures every module on its known-vulnerable and known-safe cases', async () => {
    const rows = [];
    for (const c of CASES) {
      let flagged; try { flagged = await c.run(); } catch (e) { flagged = `error: ${e.message}`; }
      const outcome = typeof flagged === 'string' ? 'error' : c.label === 'vulnerable' ? (flagged ? 'TP' : 'FN') : (flagged ? 'FP' : 'TN');
      rows.push({ id: `${c.module} / ${c.name}`, module: c.module, label: c.label, outcome, ...(typeof flagged === 'string' ? { error: flagged } : {}) });
    }
    const count = (o) => rows.filter((r) => r.outcome === o).length;
    const summary = { cases: rows.length, TP: count('TP'), FN: count('FN'), TN: count('TN'), FP: count('FP'), errors: count('error') };
    const safe = summary.TN + summary.FP, vuln = summary.TP + summary.FN;
    summary.falsePositiveRate = +(summary.FP / safe).toFixed(3);
    summary.missRate = +(summary.FN / vuln).toFixed(3);
    // eslint-disable-next-line no-console
    console.log('\nRECON CORPUS\n' + rows.map((r) => `${r.outcome.padEnd(5)} ${r.label.padEnd(10)} ${r.id}${r.error ? ' (' + r.error + ')' : ''}`).join('\n') + '\n' + JSON.stringify(summary));

    // no case may error out
    expect(rows.filter((r) => r.outcome === 'error')).toEqual([]);
    // the only wrong answers are the KNOWN ones, by name
    expect(rows.filter((r) => r.outcome === 'FP' || r.outcome === 'FN').map((r) => r.id).sort()).toEqual(Object.keys(KNOWN).sort());
    // the measured numbers the security page quotes
    expect(summary).toMatchObject({ cases: 28, TP: 14, FN: 0, TN: 13, FP: 1 });
  }, 120000);
});
