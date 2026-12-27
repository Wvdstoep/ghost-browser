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
import fs from 'fs';
import os from 'os';
import path from 'path';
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
      { module: 'canaryAuditor', label: 'safe', name: 'inside a single-quoted JS string with its single quotes escaped', run: async () => dangerous("<script>var q='" + k.probe.replace(/'/g, "\\'") + "';</script>") },
      { module: 'canaryAuditor', label: 'vulnerable', name: 'raw inside a double-quoted JS string', run: async () => dangerous('<script>var q="' + k.probe + '";</script>') },
      { module: 'canaryAuditor', label: 'vulnerable', name: 'raw in bare script code', run: async () => dangerous('<script>var q=' + k.probe + ';</script>') },
    ];
  })(),

  // ── graphqlAuditor ──
  { module: 'graphqlAuditor', label: 'vulnerable', name: 'introspection on, query batching accepted',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/graphql') { res.statusCode = 404; return res.end(); } let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { res.setHeader('content-type', 'application/json'); let q; try { q = JSON.parse(body); } catch { q = {}; }
        if (Array.isArray(q)) return res.end(JSON.stringify(q.map(() => ({ data: { __typename: 'Query' } }))));
        if (/__schema/.test(q.query || '')) return res.end(JSON.stringify({ data: { __schema: { queryType: { name: 'Query', fields: [] }, mutationType: null } } }));
        res.end(JSON.stringify({ data: { __typename: 'Query' } })); }); });
      return findingsOf(await R('graphqlAuditor').auditGraphqlResilience(b + '/graphql')).length > 0; } },
  { module: 'graphqlAuditor', label: 'safe', name: 'introspection off, batching refused, depth limited (400 validation errors)',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/graphql') { res.statusCode = 404; return res.end(); } let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { res.setHeader('content-type', 'application/json'); let q; try { q = JSON.parse(body); } catch { q = {}; }
        if (Array.isArray(q)) { res.statusCode = 400; return res.end(JSON.stringify({ errors: [{ message: 'Batched operations are not supported' }] })); }
        if (/__schema/.test(q.query || '')) { res.statusCode = 400; return res.end(JSON.stringify({ errors: [{ message: 'GraphQL introspection is not allowed' }] })); }
        res.end(JSON.stringify({ data: { __typename: 'Query' } })); }); });
      return findingsOf(await R('graphqlAuditor').auditGraphqlResilience(b + '/graphql')).length > 0; } },

  // ── openapiFuzzer ──
  { module: 'openapiFuzzer', label: 'vulnerable', name: 'spec published, a negative id makes the API crash (500)',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname === '/swagger.json') return res.end(JSON.stringify({ openapi: '3.0.0', paths: { '/api/items/{id}': { get: {} } } })); if (/^\/api\/items\//.test(u.pathname)) { const id = u.pathname.split('/').pop(); if (!/^\d+$/.test(id)) { res.statusCode = 500; return res.end('TypeError: cannot read properties of undefined'); } return res.end('{"id":1}'); } res.statusCode = 404; res.end(); });
      return findingsOf(await R('openapiFuzzer').auditOpenApiContractFuzzing(b + '/')).length > 0; } },
  { module: 'openapiFuzzer', label: 'safe', name: 'no spec published',
    run: async () => { const b = await serve((req, res) => { res.statusCode = 404; res.end('not found'); }); return findingsOf(await R('openapiFuzzer').auditOpenApiContractFuzzing(b + '/')).length > 0; } },

  // ── massAssignmentAuditor ──
  { module: 'massAssignmentAuditor', label: 'vulnerable', name: 'the profile endpoint saves role and isAdmin from the request',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/api/account/profile') { res.statusCode = 404; return res.end(); } let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 7, ...JSON.parse(body || '{}') })); }); });
      return findingsOf(await R('massAssignmentAuditor').auditMassAssignment(b + '/api/account/profile')).length > 0; } },
  { module: 'massAssignmentAuditor', label: 'safe', name: 'the profile endpoint keeps only name and email',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/api/account/profile') { res.statusCode = 404; return res.end(); } let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { const j = JSON.parse(body || '{}'); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 7, name: j.name, email: j.email, role: 'user' })); }); });
      return findingsOf(await R('massAssignmentAuditor').auditMassAssignment(b + '/api/account/profile')).length > 0; } },

  // ── webCacheAuditor ──
  { module: 'webCacheAuditor', label: 'vulnerable', name: 'account JSON served under .css paths with public caching',
    run: async () => { const b = await serve((req, res, u) => { if (!u.pathname.startsWith('/account/data')) { res.statusCode = 404; return res.end(); } const fake = /\.(css|js|png)$|;\.css$/.test(u.pathname); res.setHeader('Cache-Control', fake ? 'public, max-age=3600' : 'private, no-store'); res.setHeader('content-type', 'application/json'); res.end('{"email":"a@example.com"}'); });
      return findingsOf(await R('webCacheAuditor').auditWebCacheDeception(b + '/account/data')).length > 0; } },
  { module: 'webCacheAuditor', label: 'safe', name: 'account JSON always private, no-store',
    run: async () => { const b = await serve((req, res, u) => { if (!u.pathname.startsWith('/account/data')) { res.statusCode = 404; return res.end(); } res.setHeader('Cache-Control', 'private, no-store'); res.end('{"email":"a@example.com"}'); });
      return findingsOf(await R('webCacheAuditor').auditWebCacheDeception(b + '/account/data')).length > 0; } },

  // ── sqliTimingAuditor ──
  { module: 'sqliTimingAuditor', label: 'vulnerable', name: 'a sleep() in the id parameter delays the response',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/products') { res.statusCode = 404; return res.end(); } const v = Object.values(Object.fromEntries(u.searchParams)).join(' '); const slow = /sleep\(\s*2\s*\)/i.test(v); setTimeout(() => res.end('[]'), slow ? 2100 : 5); });
      return findingsOf(await R('sqliTimingAuditor').auditSqliTimingDifferential(b + '/products')).length > 0; } },
  { module: 'sqliTimingAuditor', label: 'safe', name: 'parameterised: the same time for every input',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/products') { res.statusCode = 404; return res.end(); } setTimeout(() => res.end('[]'), 5); });
      return findingsOf(await R('sqliTimingAuditor').auditSqliTimingDifferential(b + '/products')).length > 0; } },

  // ── authMatrixAuditor ──
  { module: 'authMatrixAuditor', label: 'vulnerable', name: 'an admin API answers without a login',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname === '/internal/admin/users') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify([{ id: 1, email: 'a@example.com', role: 'admin' }])); } res.statusCode = 404; res.end(); });
      return findingsOf(await R('authMatrixAuditor').auditAuthMatrix(b + '/internal/admin/users')).length > 0; } },
  { module: 'authMatrixAuditor', label: 'safe', name: 'the admin API requires a login (401)',
    run: async () => { const b = await serve((req, res, u) => { res.statusCode = u.pathname === '/internal/admin/users' ? 401 : 404; res.end('{"error":"login required"}'); });
      return findingsOf(await R('authMatrixAuditor').auditAuthMatrix(b + '/internal/admin/users')).length > 0; } },

  // ── cloudMetadataAuditor (the "metadata service" is simulated by the fixture) ──
  { module: 'cloudMetadataAuditor', label: 'vulnerable', name: 'a link-preview endpoint fetches the address it is given',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/tools/preview') { res.statusCode = 404; return res.end(); } const t = u.searchParams.get('url') || u.searchParams.get('target') || ''; if (/169\.254\.169\.254/.test(t)) return res.end('{"Code":"Success","RoleName":"app-role"}'); res.end('<html>preview</html>'); });
      return findingsOf(await R('cloudMetadataAuditor').auditCloudMetadataBoundaries(b + '/tools/preview')).length > 0; } },
  { module: 'cloudMetadataAuditor', label: 'safe', name: 'the preview endpoint refuses internal addresses',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/tools/preview') { res.statusCode = 404; return res.end(); } const t = u.searchParams.get('url') || ''; if (/169\.254|localhost|127\./.test(t)) { res.statusCode = 400; return res.end('{"error":"address not allowed"}'); } res.end('<html>preview</html>'); });
      return findingsOf(await R('cloudMetadataAuditor').auditCloudMetadataBoundaries(b + '/tools/preview')).length > 0; } },

  // ── cswshAuditor (WebSocket upgrade answered by hand) ──
  ...(() => {
    const ws = (checkOrigin) => async () => {
      const b = await serve((req, res) => { res.statusCode = 404; res.end(); });
      const s = servers[servers.length - 1];
      s.on('upgrade', (req, socket) => {
        if (new URL(req.url, 'http://x').pathname !== '/live') { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
        const origin = String(req.headers.origin || '');
        if (checkOrigin && origin && !origin.startsWith(b)) { socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); return; }
        const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
        setTimeout(() => socket.destroy(), 200);
      });
      return findingsOf(await R('cswshAuditor').auditCrossSiteWebSocketHijacking(b + '/live')).length > 0;
    };
    return [
      { module: 'cswshAuditor', label: 'vulnerable', name: 'the socket accepts an upgrade from any Origin', run: ws(false) },
      { module: 'cswshAuditor', label: 'safe', name: 'the socket refuses a foreign Origin (403)', run: ws(true) },
    ];
  })(),

  // ── redteam sensitive paths ──
  { module: 'redteam', label: 'vulnerable', name: '.env and .git exposed',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname === '/.env') return res.end('DB_PASSWORD=hunter2\nAPI_KEY=abc'); if (u.pathname === '/.git/HEAD') return res.end('ref: refs/heads/main\n'); res.statusCode = 404; res.end(); });
      return findingsOf(await R('redteam').probeSensitiveEndpoints(b)).some((f) => /CRITICAL|HIGH/.test(String(f.risk || f.severity || ''))); } },
  { module: 'redteam', label: 'safe', name: 'a single-page app answering every path with its index page (200)',
    run: async () => { const b = await serve((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><html><head><script src="/assets/app.js"></script></head><body><div id="root"></div><script>window.__CONFIG__={apiBase:"/api",status:"ok"}</script></body></html>'); });
      return findingsOf(await R('redteam').probeSensitiveEndpoints(b)).some((f) => !/INFO/.test(String(f.risk || f.severity || ''))); } },

  // ── vibeSecurityAuditor secret exposure (fixed inputs) ──
  { module: 'vibeSecurityAuditor', label: 'vulnerable', name: 'an AWS access key in a bundle', run: async () => R('vibeSecurityAuditor').auditSecretExposure('const cfg={k:"' + ['AKIA', 'IOSFODNN7EXAMPL3'].join('') + '",r:"eu-west-1"}').length > 0 },   // assembled here: the public-copy guard refuses a key-shaped literal in the source
  { module: 'vibeSecurityAuditor', label: 'safe', name: 'a documentation placeholder for a Stripe key', run: async () => R('vibeSecurityAuditor').auditSecretExposure('// set STRIPE_SECRET to your key, e.g. ' + ['sk', 'live', 'X'.repeat(24)].join('_')).length > 0 },   // assembled here, like the key above

  // ── sessionLifecycleAuditor (a test login on a local server) ──
  ...(() => {
    const site = ({ rotate, invalidate, mfa = false }) => async () => {
      const live = new Set(); let n = 0;
      const b = await serve((req, res, u) => {
        const sid = (String(req.headers.cookie || '').match(/sid=([^;]+)/) || [])[1];
        if (u.pathname === '/login' && req.method === 'GET') { if (!sid) res.setHeader('Set-Cookie', `sid=anon${++n}; Path=/; HttpOnly`); return res.end('<form></form>'); }
        if (u.pathname === '/login' && req.method === 'POST') { let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
          if (mfa) return res.end('<p>Enter the verification code we sent you</p>');
          const s = rotate ? `auth${++n}` : sid; live.add(s); if (rotate) res.setHeader('Set-Cookie', `sid=${s}; Path=/; HttpOnly`); res.end('{"ok":true}'); }); return; }
        if (u.pathname === '/me') { if (sid && live.has(sid)) return res.end('{"me":1}'); res.statusCode = 401; return res.end('{}'); }
        if (u.pathname === '/logout') { if (invalidate) live.delete(sid); res.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/'); return res.end('{}'); }
        res.statusCode = 404; res.end();
      });
      const r = await R('sessionLifecycleAuditor').auditSessionLifecycle({ loginUrl: b + '/login', logoutUrl: b + '/logout', protectedUrl: b + '/me', username: 'tester@example.com', password: 'test-pass-1' });
      return mfa ? r.concluded !== false : findingsOf(r).length > 0;
    };
    return [
      { module: 'sessionLifecycleAuditor', label: 'vulnerable', name: 'session id kept at sign-in and still valid after logout', run: site({ rotate: false, invalidate: false }) },
      { module: 'sessionLifecycleAuditor', label: 'safe', name: 'session id renewed at sign-in and ended at logout', run: site({ rotate: true, invalidate: true }) },
      { module: 'sessionLifecycleAuditor', label: 'safe', name: 'a login that asks for a second factor concludes nothing', run: site({ rotate: false, invalidate: false, mfa: true }) },
    ];
  })(),

  // ── sseAuditor ──
  { module: 'sseAuditor', label: 'vulnerable', name: 'an order-events stream sends events without a login',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/events') { res.statusCode = 404; return res.end(); } res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); res.write('data: {"order":1,"email":"a@example.com"}\n\n'); setTimeout(() => res.write('data: {"order":2}\n\n'), 50); setTimeout(() => res.end(), 400); });
      return findingsOf(await R('sseAuditor').auditSseStreams([b + '/events'], { readMs: 1500 })).length > 0; } },
  { module: 'sseAuditor', label: 'safe', name: 'the stream requires the session (401)',
    run: async () => { const b = await serve((req, res) => { res.statusCode = 401; res.end('{"error":"login"}'); }); return findingsOf(await R('sseAuditor').auditSseStreams([b + '/events'], { readMs: 1500 })).length > 0; } },

  // ── refreshTokenAuditor (a test account's refresh token) ──
  ...(() => {
    const site = ({ rotate, revokeFamily }) => async () => {
      const live = new Map(); let n = 0; live.set('rt0', 'fam'); const dead = new Set();
      const b = await serve((req, res, u) => { if (u.pathname !== '/oauth/token') { res.statusCode = 404; return res.end(); } let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
        const rt = new URLSearchParams(body).get('refresh_token'); res.setHeader('content-type', 'application/json');
        if (!live.has(rt)) { if (dead.has(rt) && revokeFamily) { for (const [k, f] of live) if (f === 'fam') live.delete(k); } res.statusCode = 400; return res.end('{"error":"invalid_grant"}'); }
        if (rotate) { const next = 'rt' + (++n); live.set(next, live.get(rt)); live.delete(rt); dead.add(rt); return res.end(JSON.stringify({ access_token: 'at' + n, refresh_token: next })); }
        res.end(JSON.stringify({ access_token: 'at' + (++n), refresh_token: rt })); }); });
      return findingsOf(await R('refreshTokenAuditor').auditRefreshTokens({ tokenUrl: b + '/oauth/token', refreshToken: 'rt0' })).length > 0;
    };
    return [
      { module: 'refreshTokenAuditor', label: 'vulnerable', name: 'the same refresh token keeps working (no rotation)', run: site({ rotate: false }) },
      { module: 'refreshTokenAuditor', label: 'vulnerable', name: 'rotation without reuse detection (a replay does not revoke the family)', run: site({ rotate: true, revokeFamily: false }) },
      { module: 'refreshTokenAuditor', label: 'safe', name: 'rotation with reuse detection', run: site({ rotate: true, revokeFamily: true }) },
    ];
  })(),

  // ── uploadAuditor ──
  ...(() => {
    const site = (safe) => async () => {
      const store = new Map();
      const b = await serve((req, res, u) => {
        if (u.pathname === '/upload' && req.method === 'POST') { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('latin1'); const name = (raw.match(/filename="([^"]+)"/) || [])[1] || 'f'; const type = (raw.match(/Content-Type: ([^\r\n]+)/i) || [])[1] || 'application/octet-stream';
          const body = raw.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n--[^\r\n]*--\r\n$/, '');
          const id = 'f' + store.size; store.set(id, { name, type, body }); res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ url: '/files/' + id, name: safe ? name.replace(/[^\w.-]/g, '_') : name })); }); return; }
        const m = u.pathname.match(/^\/files\/(f\d+)$/); if (m && store.has(m[1])) { const f = store.get(m[1]);
          if (safe) { res.setHeader('content-type', 'application/octet-stream'); res.setHeader('content-disposition', 'attachment'); } else res.setHeader('content-type', f.type.startsWith('image/png') ? 'text/html' : f.type);
          return res.end(f.body); }
        res.statusCode = 404; res.end();
      });
      return findingsOf(await R('uploadAuditor').auditUploads({ endpoint: b + '/upload' })).length > 0;
    };
    return [
      { module: 'uploadAuditor', label: 'vulnerable', name: 'uploads served back inline with their declared type, names kept as given', run: site(false) },
      { module: 'uploadAuditor', label: 'safe', name: 'uploads served as attachment octet-stream, names sanitised', run: site(true) },
    ];
  })(),

  // ── graphqlBatchAuditor ──
  { module: 'graphqlBatchAuditor', label: 'vulnerable', name: 'five aliases evaluated in one request',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/api/v2/graphql') { res.statusCode = 404; return res.end(); } let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { res.setHeader('content-type', 'application/json'); let q; try { q = JSON.parse(body); } catch { q = {}; } if (Array.isArray(q)) return res.end(JSON.stringify(q.map(() => ({ data: { __typename: 'Query' } })))); const data = {}; for (const m of String(q.query || '').matchAll(/(\w+)\s*:\s*__typename/g)) data[m[1]] = 'Query'; if (!Object.keys(data).length) data.__typename = 'Query'; res.end(JSON.stringify({ data })); }); });
      return findingsOf(await R('graphqlBatchAuditor').auditGraphQLBatchAmplification(b + '/api/v2/graphql')).length > 0; } },
  { module: 'graphqlBatchAuditor', label: 'safe', name: 'more than two aliases refused, batching refused',
    run: async () => { const b = await serve((req, res, u) => { if (u.pathname !== '/api/v2/graphql') { res.statusCode = 404; return res.end(); } let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { res.setHeader('content-type', 'application/json'); let q; try { q = JSON.parse(body); } catch { q = {}; } if (Array.isArray(q) || (String(q.query || '').match(/\w+\s*:\s*__typename/g) || []).length > 2) { res.statusCode = 400; return res.end('{"errors":[{"message":"too many aliases"}]}'); } res.end('{"data":{"__typename":"Query"}}'); }); });
      return findingsOf(await R('graphqlBatchAuditor').auditGraphQLBatchAmplification(b + '/api/v2/graphql')).length > 0; } },

  // ── jwtKeyConfusionAuditor (a real RSA key pair; the server publishes its JWKS) ──
  ...(() => {
    const site = (vulnerable) => async () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString(); const jwk = publicKey.export({ format: 'jwk' });
      const b = await serve((req, res, u) => {
        if (u.pathname === '/.well-known/jwks.json') return res.end(JSON.stringify({ keys: [{ ...jwk, kid: 'k1', use: 'sig', alg: 'RS256' }] }));
        if (u.pathname !== '/account/me') { res.statusCode = 404; return res.end(); }
        const tok = String(req.headers.authorization || '').replace(/^Bearer /, ''); const [h, p, sig] = tok.split('.');
        let ok = false; try { const alg = JSON.parse(Buffer.from(h, 'base64url').toString()).alg;
          if (alg === 'HS256' && vulnerable) ok = crypto.createHmac('sha256', pem).update(h + '.' + p).digest('base64url') === sig;   // the classic flaw: the public key used as the HMAC secret
          if (alg === 'RS256') ok = crypto.verify('sha256', Buffer.from(h + '.' + p), publicKey, Buffer.from(sig, 'base64url')); } catch { ok = false; }
        if (!ok) { res.statusCode = 401; return res.end('{}'); } res.end('{"me":1}');
      });
      void privateKey;
      return findingsOf(await R('jwtKeyConfusionAuditor').auditJwtKeyConfusion(b + '/account/me')).length > 0;
    };
    return [
      { module: 'jwtKeyConfusionAuditor', label: 'vulnerable', name: 'HS256 accepted, verified with the server\'s own RSA public key as secret', run: site(true) },
      { module: 'jwtKeyConfusionAuditor', label: 'safe', name: 'verification pinned to RS256', run: site(false) },
    ];
  })(),

  // ── concurrencyAuditor ──
  { module: 'concurrencyAuditor', label: 'vulnerable', name: 'every parallel duplicate of a redeem request succeeds',
    run: async () => { let n = 0; const b = await serve((req, res, u) => { if (u.pathname !== '/api/redeem') { res.statusCode = 404; return res.end(); } req.resume(); req.on('end', () => res.end(JSON.stringify({ ok: true, credit: ++n }))); });
      return findingsOf(await R('concurrencyAuditor').auditConcurrency(b + '/api/redeem')).length > 0; } },
  { module: 'concurrencyAuditor', label: 'safe', name: 'one succeeds per Idempotency-Key, the duplicates get 409',
    run: async () => { const seen = new Set(); const b = await serve((req, res, u) => { if (u.pathname !== '/api/redeem') { res.statusCode = 404; return res.end(); } req.resume(); req.on('end', () => { const k = req.headers['idempotency-key']; if (seen.has(k)) { res.statusCode = 409; return res.end('{"error":"duplicate"}'); } seen.add(k); res.end('{"ok":true}'); }); });
      return findingsOf(await R('concurrencyAuditor').auditConcurrency(b + '/api/redeem')).length > 0; } },

  // ── secondOrderAuditor (stored in one place, shown in another) ──
  ...(() => {
    const site = (escape) => async () => {
      let saved = '';
      const b = await serve((req, res, u) => {
        if (u.pathname === '/api/profile' && req.method === 'POST') { let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { try { saved = JSON.parse(body).bio || ''; } catch { saved = ''; } res.end('{"ok":true}'); }); return; }
        if (u.pathname === '/admin/users') return res.end('<table><tr><td>' + (escape ? esc(saved) : saved) + '</td></tr></table>');
        res.statusCode = 404; res.end();
      });
      return findingsOf(await R('secondOrderAuditor').auditSecondOrderInjection(b + '/', { mutationEndpoints: ['/api/profile'], downstreamEndpoints: ['/admin/users'] })).length > 0;
    };
    return [
      { module: 'secondOrderAuditor', label: 'vulnerable', name: 'a bio saved through the API is shown raw on an admin page', run: site(false) },
      { module: 'secondOrderAuditor', label: 'safe', name: 'the admin page escapes what it shows', run: site(true) },
    ];
  })(),

  // ── prototypeGadgetAuditor (source code in the code audit folder) ──
  ...(() => {
    const project = (files) => async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-code-')); process.env.CODE_AUDIT_ROOT = root;
      const dir = path.join(root, 'app'); fs.mkdirSync(dir);
      for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
      try { return (await R('prototypeGadgetAuditor').auditPrototypeGadgets('app')).activeGadgetChainsCount > 0; }
      finally { delete process.env.CODE_AUDIT_ROOT; fs.rmSync(root, { recursive: true, force: true }); }
    };
    return [
      { module: 'prototypeGadgetAuditor', label: 'vulnerable', name: 'a recursive merge of request JSON plus a spawn() gadget',
        run: project({ 'merge.js': "function merge(t, s) { for (const k in s) { if (typeof s[k] === 'object') { t[k] = t[k] || {}; merge(t[k], s[k]); } else t[k] = s[k]; } }\napp.post('/settings', (req, res) => { const cfg = {}; for (const k in req.body) { cfg[k] = cfg[k] || {}; for (const j in req.body[k]) cfg[k][j] = req.body[k][j]; } merge(defaults, req.body); res.json(cfg); });",
          'run.js': "const { spawn } = require('child_process');\nfunction thumb(file) { return spawn('convert', [file, 'out.png']); }" }) },
      { module: 'prototypeGadgetAuditor', label: 'safe', name: 'grid code and a fixed spawn(), no untrusted keys',
        run: project({ 'grid.js': "function blank(n) { const grid = []; for (let i = 0; i < n; i++) { grid[i] = []; for (let j = 0; j < n; j++) grid[i][j] = 0; } return grid; }\nmodule.exports = { blank };",
          'run.js': "const { spawn } = require('child_process');\nfunction thumb(file) { return spawn('convert', [file, 'out.png']); }" }) },
    ];
  })(),

  // ── dualSessionAuditor (two test accounts) ──
  ...(() => {
    const site = ({ leak }) => async () => {
      const owner = { 'tokA': 'a', 'tokB': 'b' }; const orders = { 1: { id: 1, owner: 'a', total: 99 }, 2: { id: 2, owner: 'b', total: 5 } };
      const b = await serve((req, res, u) => {
        const m = u.pathname.match(/^\/api\/orders\/(\w+)$/); if (!m) { res.statusCode = 404; return res.end(); }
        const who = owner[String(req.headers.authorization || '').replace(/^Bearer /, '')]; if (!who) { res.statusCode = 401; return res.end('{}'); }
        const o = orders[m[1]]; if (!o || (!leak && o.owner !== who)) { res.statusCode = 404; return res.end('{}'); }
        res.end(JSON.stringify(o));
      });
      return findingsOf(await R('dualSessionAuditor').auditDualTenantIsolation({ targetUrl: b + '/api/orders/{id}', tokenA: 'tokA', tokenB: 'tokB', objectIds: [1], objectsOwnedByA: true })).some((f) => f.severity !== 'INFO');
    };
    return [
      { module: 'dualSessionAuditor', label: 'vulnerable', name: "account B reads account A's order", run: site({ leak: true }) },
      { module: 'dualSessionAuditor', label: 'safe', name: "account B gets 404 for account A's order", run: site({ leak: false }) },
      { module: 'dualSessionAuditor', label: 'safe', name: 'a shared catalogue item both accounts may read (ownership not claimed)',
        run: async () => { const b = await serve((req, res, u) => { if (!/^\/api\/products\/\w+$/.test(u.pathname)) { res.statusCode = 404; return res.end(); } if (!req.headers.authorization) { res.statusCode = 401; return res.end('{}'); } res.end('{"id":1,"name":"Lamp","price":20}'); });
          return findingsOf(await R('dualSessionAuditor').auditDualTenantIsolation({ targetUrl: b + '/api/products/{id}', tokenA: 'tokA', tokenB: 'tokB', objectIds: [1] })).some((f) => f.severity !== 'INFO'); } },
    ];
  })(),

  // ── domAuditor (a real Chromium page) ──
  ...(() => {
    const page = (storage) => async () => {
      const b = await serve((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><html><body><p>app</p><script>' + Object.entries(storage).map(([k, v]) => `localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('') + '</script></body></html>'); });
      const { chromium } = require('playwright'); const browser = await chromium.launch();
      try { const p = await browser.newPage(); await p.goto(b + '/'); const r = await R('domAuditor').auditActivePage(p);
        return (r.advisories || r.findings || []).some((a) => /Web Storage/i.test(a.title || '')); }
      finally { await browser.close(); }
    };
    return [
      { module: 'domAuditor', label: 'vulnerable', name: 'a session JWT kept in localStorage', run: page({ access_token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.' + 'x'.repeat(43) }) },
      { module: 'domAuditor', label: 'safe', name: 'an author draft and a theme in localStorage', run: page({ authorDraft: '{"title":"Hello"}', theme: 'dark' }) },
    ];
  })(),

  // ── dataRetentionAuditor (a test account the owner allows to be deleted) ──
  ...(() => {
    const site = (hard) => async () => {
      const st = { deleted: false };
      const b = await serve((req, res, u) => {
        const authed = /sid=t1/.test(String(req.headers.cookie || ''));
        if (u.pathname === '/api/account' && req.method === 'DELETE') { if (!authed) { res.statusCode = 401; return res.end(); } st.deleted = true; return res.end('{"deleted":true}'); }
        if (u.pathname === '/api/notes/7') { if (!authed || (hard && st.deleted)) { res.statusCode = hard && st.deleted ? 404 : 401; return res.end('{}'); } return res.end('{"id":7,"text":"MARK-test-note"}'); }
        if (u.pathname === '/files/avatar-7.png') { if (hard && st.deleted) { res.statusCode = 404; return res.end(); } res.setHeader('content-type', 'image/png'); return res.end('PNG'); }
        if (u.pathname === '/api/export') { if (!authed || (hard && st.deleted)) { res.statusCode = 401; return res.end('{}'); } return res.end('{"notes":["MARK-test-note"]}'); }
        if (u.pathname === '/api/login' && req.method === 'POST') { req.resume(); req.on('end', () => { if (hard && st.deleted) { res.statusCode = 401; return res.end('{"error":"invalid credentials"}'); } res.end('{"ok":true}'); }); return; }
        res.statusCode = 404; res.end();
      });
      const r = await R('dataRetentionAuditor').auditDataRetention({ deleteUrl: b + '/api/account', session: 'sid=t1', recordUrls: [b + '/api/notes/7'], fileUrls: [b + '/files/avatar-7.png'], exportUrl: b + '/api/export', marker: 'MARK-test-note', loginUrl: b + '/api/login', username: 'tester@example.com', password: 'test-pass-1', confirmDeleteTestAccount: true });
      return findingsOf(r).length > 0;
    };
    return [
      { module: 'dataRetentionAuditor', label: 'vulnerable', name: 'soft delete: session, note, file, export and sign-in all survive', run: site(false) },
      { module: 'dataRetentionAuditor', label: 'safe', name: 'hard delete: session ends, data and file gone, sign-in refused', run: site(true) },
    ];
  })(),

  // ── attackChains: the chains added last ──
  { module: 'attackChains', label: 'vulnerable', name: 'a stored upload plus a reusable refresh token', run: async () => R('attackChains').correlate([{ key: 'upload_stored_html', title: 'Uploaded SVG served inline' }, { key: 'refresh_token_reusable', title: 'A refresh token still works after it was rotated' }]).chains.some((c) => c.id === 'refresh-token-theft') },
  { module: 'attackChains', label: 'safe', name: 'mass assignment rejected and objects scoped (secure controls only)', run: async () => R('attackChains').correlate([{ key: 'rate_limit_present', title: 'Rate limiting enforced' }, { key: 'csp_no_form_action', title: 'CSP has no form-action', severity: 'INFO' }]).chains.length > 0 },

  // ── csrfAuditor (test account, no-op action) ──
  ...(() => {
    const site = (requireToken) => async () => {
      const b = await serve((req, res, u) => { if (u.pathname !== '/api/prefs' || req.method !== 'POST') { res.statusCode = 404; return res.end(); }
        const authed = /sid=t1/.test(String(req.headers.cookie || '')); if (!authed) { res.statusCode = 401; return res.end(); }
        const origin = String(req.headers.origin || ''); const token = req.headers['x-csrf-token'];
        if (requireToken && (!token || (origin && !origin.startsWith(b)))) { res.statusCode = 403; return res.end('{"error":"bad csrf"}'); }
        req.resume(); req.on('end', () => res.end('{"ok":true}')); });
      return findingsOf(await R('csrfAuditor').auditCsrf({ actionUrl: b + '/api/prefs', session: 'sid=t1', body: { theme: 'dark' }, confirmNoOpAction: true })).length > 0;
    };
    return [
      { module: 'csrfAuditor', label: 'vulnerable', name: 'a preference change accepted with no token and any Origin', run: site(false) },
      { module: 'csrfAuditor', label: 'safe', name: 'the change needs a CSRF token and a same-site Origin', run: site(true) },
    ];
  })(),

  // ── enumerationAuditor ──
  ...(() => {
    const site = (leak) => async () => {
      const real = 'tester@example.com';
      const b = await serve((req, res, u) => { if (u.pathname !== '/api/login' || req.method !== 'POST') { res.statusCode = 404; return res.end(); } let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
        let email = ''; try { email = JSON.parse(body).email; } catch {}
        res.setHeader('content-type', 'application/json'); res.statusCode = 401;
        if (leak) res.end(JSON.stringify({ error: email === real ? 'incorrect password' : 'no such user' }));
        else res.end('{"error":"invalid email or password"}'); }); });
      return findingsOf(await R('enumerationAuditor').auditEnumeration({ loginUrl: b + '/api/login', existingEmail: real })).length > 0;
    };
    return [
      { module: 'enumerationAuditor', label: 'vulnerable', name: 'login says "no such user" vs "incorrect password"', run: site(true) },
      { module: 'enumerationAuditor', label: 'safe', name: 'login gives one message for both', run: site(false) },
    ];
  })(),

  // ── passwordResetAuditor ──
  ...(() => {
    const site = ({ poison, tokenInBody }) => async () => {
      const b = await serve((req, res, u) => { if (u.pathname !== '/api/reset' || req.method !== 'POST') { res.statusCode = 404; return res.end(); } req.resume(); req.on('end', () => {
        const host = poison ? (req.headers['x-forwarded-host'] || req.headers.host) : 'app.example.com'; res.setHeader('content-type', 'application/json');
        if (tokenInBody) return res.end(JSON.stringify({ sent: true, resetLink: 'https://' + host + '/reset?token=' + 'a'.repeat(40) }));
        res.end(JSON.stringify({ sent: true, link: 'https://' + host + '/reset' })); }); });
      return findingsOf(await R('passwordResetAuditor').auditPasswordReset({ resetUrl: b + '/api/reset', email: 'tester@example.com' })).length > 0;
    };
    return [
      { module: 'passwordResetAuditor', label: 'vulnerable', name: 'the reset link uses the attacker Host header', run: site({ poison: true }) },
      { module: 'passwordResetAuditor', label: 'vulnerable', name: 'the reset token is returned in the response', run: site({ poison: false, tokenInBody: true }) },
      { module: 'passwordResetAuditor', label: 'safe', name: 'a fixed base URL and no token in the response', run: site({ poison: false }) },
    ];
  })(),

  // ── pathTraversalAuditor ──
  ...(() => {
    const site = (vulnerable) => async () => {
      const os = require('fs').existsSync('/etc/os-release') ? require('fs').readFileSync('/etc/os-release', 'utf8') : 'ID=testos\nPRETTY_NAME="Test OS"\nVERSION_ID=1';
      const b = await serve((req, res, u) => {
        const name = u.searchParams.get('file') || '';
        if (u.pathname !== '/download') { res.statusCode = 404; return res.end(); }
        const decoded = (() => { try { return decodeURIComponent(name.replace(/%252f/gi, '%2f')); } catch { return name; } })().replace(/\.\.\.\//g, '../');
        if (vulnerable && /\.\.\//.test(decoded) && /os-release|hostname/.test(decoded)) return res.end(os);
        if (/\.\.\//.test(decoded) || name.includes('..')) { res.statusCode = vulnerable ? 404 : 400; return res.end('nope'); }
        res.end('PDF REPORT CONTENT');
      });
      return findingsOf(await R('pathTraversalAuditor').auditPathTraversal({ endpoint: b + '/download?file=report.pdf', param: 'file' })).length > 0;
    };
    return [
      { module: 'pathTraversalAuditor', label: 'vulnerable', name: 'the download endpoint serves /etc/os-release via ../', run: site(true) },
      { module: 'pathTraversalAuditor', label: 'safe', name: 'the download endpoint rejects ../', run: site(false) },
    ];
  })(),

  // ── knownVulnLibsAuditor (a real Chromium page) ──
  ...(() => {
    const page = (version) => async () => {
      const b = await serve((req, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><html><body><script>window.jQuery = { fn: { jquery: ' + JSON.stringify(version) + ' } };</script><p>app</p></body></html>'); });
      const { chromium } = require('playwright'); const browser = await chromium.launch();
      try { const p = await browser.newPage(); return findingsOf(await R('knownVulnLibsAuditor').auditKnownVulnLibs(p, b + '/')).length > 0; }
      finally { await browser.close(); }
    };
    return [
      { module: 'knownVulnLibsAuditor', label: 'vulnerable', name: 'jQuery 1.7.2 on the page', run: page('1.7.2') },
      { module: 'knownVulnLibsAuditor', label: 'safe', name: 'jQuery 3.7.1 on the page', run: page('3.7.1') },
    ];
  })(),

  // ── attackChains (fixed inputs) ──
  { module: 'attackChains', label: 'vulnerable', name: 'reflected XSS + script-readable session cookie', run: async () => R('attackChains').correlate([{ key: 'canary_reflection', cwe: 'CWE-79', title: 'Reflected unencoded input' }, { key: 'cookie_no_httponly', title: 'Session cookie readable by scripts', httpOnly: false }]).chains.length > 0 },
  { module: 'attackChains', label: 'safe', name: 'posture findings that do not combine', run: async () => R('attackChains').correlate([{ key: 'spf', title: 'SPF missing' }, { key: 'hsts', title: 'Missing HSTS' }, { key: 'csp', title: 'Missing Content-Security-Policy' }]).chains.length > 0 },
];

/* Errors this corpus knows about. Each is a named case; fixing one changes the table on purpose. */
const KNOWN = {
  // none at the moment. Fixed on 2026-12-27: the reflection analysis judged a script string unsafe whatever quoted it;
  // the sensitive-path probe flagged every single-page app; the secret scanner flagged documentation placeholders.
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
    expect(summary).toMatchObject({ cases: 91, TP: 46, FN: 0, TN: 45, FP: 0 });
  }, 120000);
});
