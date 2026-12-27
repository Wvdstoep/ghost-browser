'use strict';
/*
 * THE VULNERABLE SANDBOX (P2 of the plan; 2026-12-27).
 *
 * Deliberately vulnerable (and deliberately hardened) little web apps used ONLY to generate clean, labelled training
 * episodes for the recon policy model. They are the safe way to teach the model what a real weakness looks like.
 *
 * SAFETY, by construction: every app is started on 127.0.0.1 on an ephemeral port, scanned once by the director, and
 * torn down. They are NEVER bound to a public interface, NEVER given an ingress, and never run outside a collect call.
 * There is no standing vulnerable surface. The director is given the UNGUARDED recon object here on purpose — the
 * only targets are these localhost servers it just started.
 *
 * Each app declares the finding families it is built to exhibit, so a collect run can report whether the scan found
 * what the app was seeded with (a sanity check on the detectors as much as a source of episodes).
 */
const http = require('http');
const crypto = require('crypto');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const json = (res, code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };

/* Each app: { name, families:[...], handler(req,res,url) }. Hardened apps have families: []. */
const APPS = [
  {
    name: 'vuln-web', families: ['headers', 'cookies', 'xss', 'secrets'],
    handler: (req, res, u) => {
      if (u.pathname === '/search') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html><body>Results for ' + (u.searchParams.get('q') || '') + '</body></html>'); }   // reflected, unescaped
      if (u.pathname === '/login' && req.method === 'POST') { res.setHeader('Set-Cookie', 'sid=' + crypto.randomBytes(16).toString('hex') + '; Domain=.sandbox.local; Path=/; SameSite=None; Secure'); return json(res, 401, { error: 'invalid email or password' }); }
      if (u.pathname === '/app.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end('const K="AKIA' + 'IOSFODNN7EXAMPL3' + '";export default K;'); }   // a key-shaped secret in a bundle
      res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><body><a href="/search">search</a></body></html>');
    },
  },
  {
    name: 'vuln-api', families: ['access_control', 'api_versions', 'mass_assignment'],
    handler: (req, res, u) => {
      if (u.pathname === '/internal/admin/users') return json(res, 200, [{ id: 1, email: 'a@example.com', role: 'admin' }]);   // admin without auth
      if (u.pathname === '/api/v1/me') return json(res, 200, { id: 1, email: 'a@example.com', role: 'admin' });                 // old version answers
      if (u.pathname === '/api/v2/me') return json(res, 401, {});
      if (u.pathname === '/api/account/profile' && req.method === 'POST') { let b = ''; req.on('data', (c) => { b += c; }); return req.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch {} json(res, 200, { id: 7, ...j }); }); }  // mass assignment
      res.writeHead(404); res.end();
    },
  },
  {
    name: 'vuln-files', families: ['traversal', 'secrets'],
    handler: (req, res, u) => {
      if (u.pathname === '/.env') { res.writeHead(200); return res.end('DB_PASSWORD=hunter2\nAPI_KEY=abc123'); }
      if (u.pathname === '/download') { const f = u.searchParams.get('file') || ''; const dec = (() => { try { return decodeURIComponent(f.replace(/%252f/gi, '%2f')); } catch { return f; } })().replace(/\.\.\.\//g, '../');
        if (/\.\.\//.test(dec) && /os-release|hostname/.test(dec)) { res.writeHead(200); return res.end(require('fs').existsSync('/etc/os-release') ? require('fs').readFileSync('/etc/os-release', 'utf8') : 'ID=sandbox\nPRETTY_NAME="Sandbox"\nVERSION_ID=1'); }
        res.writeHead(200, { 'content-type': 'application/pdf' }); return res.end('PDF'); }
      res.writeHead(404); res.end();
    },
  },
  {
    name: 'vuln-graphql', families: ['graphql'],
    handler: (req, res, u) => {
      if (u.pathname !== '/graphql') { res.writeHead(404); return res.end(); }
      let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { let q; try { q = JSON.parse(b); } catch { q = {}; }
        if (Array.isArray(q)) return json(res, 200, q.map(() => ({ data: { __typename: 'Query' } })));
        if (/__schema/.test(q.query || '')) return json(res, 200, { data: { __schema: { queryType: { name: 'Query', fields: [] }, mutationType: null } } });
        json(res, 200, { data: { __typename: 'Query' } }); });
    },
  },
  {
    name: 'vuln-cache', families: ['cache'],
    handler: (req, res, u) => { if (!u.pathname.startsWith('/account/data')) { res.writeHead(404); return res.end(); }
      const fake = /\.(css|js|png)$|;\.css$/.test(u.pathname); res.writeHead(200, { 'content-type': 'application/json', 'cache-control': fake ? 'public, max-age=3600' : 'private, no-store' }); res.end('{"email":"a@example.com"}'); },
  },
  {
    name: 'hardened-web', families: [],
    handler: (req, res, u) => {
      res.writeHead(200, { 'content-type': 'text/html',
        'content-security-policy': "default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
        'strict-transport-security': 'max-age=63072000; includeSubDomains', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'permissions-policy': 'camera=(), microphone=()', 'cross-origin-opener-policy': 'same-origin' });
      res.end('<html><body>Results for ' + esc(u.searchParams.get('q') || '') + '</body></html>');
    },
  },
  {
    name: 'hardened-api', families: [],
    handler: (req, res, u) => { if (/^\/(internal|api)\//.test(u.pathname)) return json(res, 401, { error: 'login required' }); res.writeHead(404); res.end(); },
  },
];

function startApp(app) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => { try { app.handler(req, res, new URL(req.url, 'http://127.0.0.1')); } catch (e) { res.writeHead(500); res.end(String(e && e.message)); } });
    s.listen(0, '127.0.0.1', () => resolve({ server: s, base: 'http://127.0.0.1:' + s.address().port }));
  });
}

/**
 * Run the director against each sandbox app on localhost, recording episodes. `recon` must be the UNGUARDED recon
 * object (localhost is not in any recon scope by design). onProgress reports each app. → summary.
 */
async function collect({ recon, director, apps = APPS, onProgress = () => {} } = {}) {
  if (!recon || !director) throw new Error('recon and director are required');
  const results = [];
  for (const app of apps) {
    const { server, base } = await startApp(app);
    onProgress({ app: app.name, status: 'scanning', base });
    let r = null, err = null;
    try { r = await director.run(base, { recon, maxMs: 90 * 1000, recordAs: 'sandbox:' + app.name }); } catch (e) { err = String(e && e.message || e).slice(0, 160); }
    await new Promise((res) => server.close(res));
    const families = new Set(); for (const step of (r && r.ran) || []) {} // families come from findings; recon ingested them into the (localhost) workspace
    results.push({ app: app.name, expected: app.families, ran: r ? r.ranModules : 0, findings: r ? r.findings : 0, chains: r ? r.chains : 0, error: err });
    onProgress({ app: app.name, status: err ? 'failed' : 'done', findings: r ? r.findings : 0 });
  }
  return { apps: results.length, totalFindings: results.reduce((n, x) => n + (x.findings || 0), 0), results };
}

module.exports = { APPS, collect, startApp };
