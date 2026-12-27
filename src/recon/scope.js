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
const TARGET_KEYS = new Set(['target', 'url', 'targeturl', 'domain', 'host', 'baseurl', 'origin', 'loginurl', 'logouturl', 'tokenurl', 'deleteurl', 'exporturl', 'passwordchangeurl', 'protectedurl', 'actionurl', 'signupurl', 'reseturl', 'endpoint']);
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

/*
 * IN SCOPE BY NAME IS NOT ENOUGH (security audit 2026-12-27). The scope is a list of NAMES, and the recon engines
 * connect to whatever a name resolves to, from inside the cluster. A declared domain whose record (or a subdomain's)
 * points at an internal address would have the engines probe the account's other apps or the platform's own
 * services. So a target must also resolve to the public internet only (guard.js, every address it answers with).
 * This applies to the owner at the console too: scope is theirs to decide, the cluster's inside is not.
 * The cluster's egress policy stays the backstop for a name that changes its answer between check and connect.
 */
let resolver = null;                                   // tests inject one (guard.js takes { resolver })
function _setResolver(r) { resolver = r; }
async function assertResolvesPublic(targets) {
  const { assertPublicUrl } = require('../guard');
  for (const t of [].concat(targets)) {
    const host = hostOf(t);
    if (!host) continue;
    await assertPublicUrl('https://' + host, resolver ? { resolver } : undefined);
  }
}
/** assertInScope (by name) and assertResolvesPublic (by address): what every recon entry point awaits. */
async function assertReachable(targets, opts = {}) {
  assertInScope(targets, opts);
  await assertResolvesPublic(targets);
}

// Sync recon functions that still open connections (they return promises): resolved like the async ones.
const NETWORK_SYNC = /^(probe|fetch|grab|inspect)/;
/*
 * WHICH CALLS ARE PURE, decided from the recon module itself, not from the object handed to guardRecon: server.js
 * wraps engines in plain arrows (auditTarget: (t) => recon.auditTarget(t)), which are not AsyncFunctions and would
 * have skipped the lookup. A name counts as pure only when the recon module's own function of that name is
 * synchronous and not a network helper. Anything else, a new or an unknown name included, is resolved first.
 */
let pure = null;
function pureNames() {
  if (pure) return pure;
  pure = new Set();
  try {
    for (const [k, v] of Object.entries(require('./index'))) {
      if (typeof v === 'function' && !(v.constructor && v.constructor.name === 'AsyncFunction') && !NETWORK_SYNC.test(k)) pure.add(k);
    }
  } catch { /* nothing is pure then: every call with a target is resolved */ }
  return pure;
}

function guardRecon(recon) {
  return new Proxy(recon, {
    get(obj, name) {
      const fn = obj[name];
      if (typeof fn !== 'function' || UNGUARDED.has(name)) return fn;
      const connects = !pureNames().has(String(name));
      return function guarded(...args) {
        const targets = targetsIn(args);
        assertInScope(targets);
        if (!connects || !targets.length) return fn.apply(obj, args);
        return assertResolvesPublic(targets).then(() => fn.apply(obj, args));
      };
    },
  });
}

/*
 * A PAGE IS A TARGET TOO (security audit 2026-12-27). guardRecon inspects ARGUMENTS for addresses, and two operator
 * functions take none: executeSecurityScript(profile, script) runs any script, and auditActivePage(profile) audits,
 * whatever page that profile has open. A profile name is not an address, so both passed the guard untouched. They
 * are held to the scope of the page they run on, checked at the moment they run (server.js wires this in).
 */
function assertPageInScope(page) {
  const url = page && typeof page.url === 'function' ? String(page.url() || '') : '';
  if (!/^https?:\/\//i.test(url)) {
    const e = new Error(`no in-scope page is open in that profile (it is on "${url.slice(0, 80) || 'nothing'}"): open a page of one of the account's apps or a declared domain first`);
    e.status = 403; e.outOfScope = true; throw e;
  }
  assertInScope(url);
}

module.exports = { hostOf, check, assertInScope, assertPageInScope, assertResolvesPublic, assertReachable, _setResolver, add, remove, list, guardRecon, targetsIn };
