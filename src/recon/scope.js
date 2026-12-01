'use strict';
/*
 * THE RECON SCOPE GUARD (2026-11-28).
 *
 * /v1/recon/scan, /v1/recon/session-probe, a workflow's recon step and the agent's recon_scan /
 * session_invalidation_probe used to scan ANY target for ANY key: the token a Claude connector holds,
 * a script's minted token, the platform's organ key. Probe (the security organ) refuses anything
 * outside a declared program scope; this browser now does the same.
 *
 * A target is in scope when its host is
 *   - one of the account's own deployed apps (cluster-apps.json, written by the platform), or
 *   - a domain the owner declared (recon-scope.json): "example.com" covers example.com and every
 *     subdomain of it.
 * Only the owner, signed in to the console, can declare or remove a domain (server.js). A key can
 * read the scope but never widen it — otherwise the guard would be one call away from gone.
 * The owner at the console scans without the guard: they are the person who decides the scope.
 */
const fs = require('fs');
const path = require('path');

const base = () => process.env.PROFILE_DIR || '/profiles';
const scopeFile = () => path.join(base(), 'recon-scope.json');

/** "https://Shop.Example.com:8443/x" / "shop.example.com" → "shop.example.com"; '' when it is no host. */
function hostOf(target) {
  let s = String(target || '').trim().toLowerCase();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    const h = u.hostname.replace(/\.$/, '');
    return /^[a-z0-9.-]+$/.test(h) && h.includes('.') ? h : '';
  } catch { return ''; }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** The owner's declared domains. */
function declared() {
  const v = readJson(scopeFile(), {});
  return Array.isArray(v.domains) ? v.domains.filter((d) => d && d.domain) : [];
}

function saveDeclared(domains) {
  fs.mkdirSync(base(), { recursive: true });
  fs.writeFileSync(scopeFile(), JSON.stringify({ domains }, null, 2));
}

/** Hosts of the account's own deployed apps. */
function ownAppHosts() {
  const apps = readJson(path.join(base(), 'cluster-apps.json'), []);
  const out = new Set();
  for (const a of Array.isArray(apps) ? apps : []) {
    for (const v of [a && a.url, a && a.host, a && a.domain, ...(Array.isArray(a && a.domains) ? a.domains : [])]) {
      const h = hostOf(v); if (h) out.add(h);
    }
  }
  return out;
}

const covers = (domain, host) => host === domain || host.endsWith('.' + domain);

/** Is this target in scope? → { ok, host, why? , via? } */
function check(target) {
  const host = hostOf(target);
  if (!host) return { ok: false, host: '', why: 'not a domain or HTTP(S) address' };
  if (ownAppHosts().has(host)) return { ok: true, host, via: 'own-app' };
  const d = declared().find((x) => covers(x.domain, host));
  if (d) return { ok: true, host, via: 'declared', domain: d.domain };
  return { ok: false, host, why: `${host} is not in this browser's recon scope: only the account's own apps and domains the owner declared on this browser's /recon-scope.html page may be scanned` };
}

/** Throw a 403-shaped error unless every target is in scope. The console owner passes. */
function assertInScope(targets, { console: isConsole = false } = {}) {
  if (isConsole) return;
  for (const t of [].concat(targets)) {
    const r = check(t);
    if (!r.ok) { const e = new Error(r.why); e.status = 403; e.outOfScope = true; throw e; }
  }
}

function add(domain, { note = '', by = 'owner' } = {}) {
  const host = hostOf(domain);
  if (!host) { const e = new Error('give a domain, e.g. example.com'); e.status = 400; throw e; }
  const list = declared().filter((x) => x.domain !== host);
  list.push({ domain: host, note: String(note || '').slice(0, 300), addedAt: new Date().toISOString(), by });
  saveDeclared(list);
  return list;
}

function remove(domain) {
  const host = hostOf(domain);
  const list = declared().filter((x) => x.domain !== host);
  saveDeclared(list);
  return list;
}

function list() { return { declared: declared(), ownApps: [...ownAppHosts()] }; }

/*
 * THE OPERATOR'S RECON OBJECT, GUARDED. The console assistant reaches ~60 recon functions through
 * ctx.recon, and any key can start it (/v1/operator/jobs, /v1/assistant/chats). Rather than a check
 * in each tool — one missed is one open door — every function call is inspected here: an http(s)
 * address anywhere in its arguments (one level into objects and lists), a target-named field
 * (target, url, targetUrl, domain, host, ...), or a bare domain as the first argument must be in
 * scope. Bookkeeping functions (the app map, the scorecard) touch no target and pass untouched.
 */
const TARGET_KEYS = new Set(['target', 'url', 'targeturl', 'domain', 'host', 'baseurl', 'origin', 'loginurl', 'passwordchangeurl', 'protectedurl', 'endpoint']);
const UNGUARDED = new Set(['ingestAuditData', 'getTargetWorkspace', 'listTargetWorkspaces', 'saveTargetWorkspace', 'deleteTargetWorkspace',
  'getDeployedClusterApps', 'generateComplianceScorecard', 'normalizeDomain']);
const BARE_DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/\S*)?$/i;
const isUrl = (v) => typeof v === 'string' && /^https?:\/\//i.test(v.trim());

function targetsIn(args) {
  const out = [];
  const visit = (v, key, depth) => {
    if (typeof v === 'string') {
      if (isUrl(v) || (key && TARGET_KEYS.has(key.toLowerCase()) && BARE_DOMAIN.test(v.trim()))) out.push(v.trim());
      return;
    }
    if (depth > 1 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const x of v.slice(0, 200)) visit(x, key, depth + 1); return; }
    for (const [k, x] of Object.entries(v)) visit(x, k, depth + 1);
  };
  args.forEach((a, i) => {
    if (i === 0 && typeof a === 'string' && !isUrl(a) && BARE_DOMAIN.test(a.trim())) out.push(a.trim());
    else visit(a, null, 0);
  });
  return out;
}

function guardRecon(recon) {
  return new Proxy(recon, {
    get(obj, name) {
      const fn = obj[name];
      if (typeof fn !== 'function' || UNGUARDED.has(name)) return fn;
      return function guarded(...args) {
        assertInScope(targetsIn(args));
        return fn.apply(obj, args);
      };
    },
  });
}

module.exports = { hostOf, check, assertInScope, add, remove, list, guardRecon, targetsIn };
