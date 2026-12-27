'use strict';
/*
 * THE RECON TRAINING DATASET (P1 of docs/SECURITY-RECON-MODEL-PLAN.md; 2026-12-27).
 *
 * Turns the episodes the director records (recon-episodes.jsonl) into training rows for the recon POLICY model: for
 * each step of a scan, the STATE before it and the module that ran, labelled with the severity-weighted yield that
 * module produced in that state. The state is rebuilt by folding a run's episodes in order; the target facts come
 * from the target workspace. Everything here is vuln-type names and counts — never a credential, a token or page
 * content. extractFeatures/buildDataset/stats are pure over the files, so they are tested without a network.
 */
const fs = require('fs');
const path = require('path');

// The modules the policy chooses between, fixed order (the director's sources + the SSE follow-up).
const MODULES = [
  'perimeter', 'subdomains', 'tls', 'service_banners', 'subdomain_takeover',
  'headers', 'policy_quality', 'cookie_isolation', 'token_randomness', 'oidc', 'oauth_pkce', 'webauthn',
  'semantic_surface', 'sensitive_paths', 'openapi',
  'canary_reflection', 'http_smuggling', 'sqli_timing', 'polyglot_ssti', 'auth_matrix', 'api_versions', 'graphql', 'web_cache', 'mass_assignment', 'path_traversal', 'cloud_metadata', 'cswsh', 'business_logic',
  'dom_sinks', 'postmessage', 'browser_behavior', 'known_libs', 'storage', 'vibe_security', 'sse',
];
const MODULE_INDEX = Object.fromEntries(MODULES.map((m, i) => [m, i]));

// A finding key → the family it belongs to (for state features). Unknown keys fall in 'other'.
const FAMILIES = ['xss', 'access_control', 'injection', 'ssrf', 'headers', 'cookies', 'tokens', 'secrets', 'csrf', 'enumeration', 'upload', 'traversal', 'cache', 'graphql', 'takeover', 'libs', 'oauth', 'ai', 'other'];
function familyOf(key) {
  const k = String(key || '').toLowerCase();
  if (/xss|canary|reflect|dom_sink|second_order/.test(k)) return 'xss';
  if (/bola|idor|auth_matrix|dual|unauth|mass_assign|privilege/.test(k)) return 'access_control';
  if (/sqli|ssti|command|xxe|nosql|deserial/.test(k)) return 'injection';
  if (/ssrf|cloud_metadata|oast/.test(k)) return 'ssrf';
  if (/header|csp|hsts|clickjack|policy|coop|coep|corp|permissions/.test(k)) return 'headers';
  if (/cookie|samesite|httponly|__host/.test(k)) return 'cookies';
  if (/jwt|token|session|refresh/.test(k)) return 'tokens';
  if (/secret|exposed|sensitive_file|env|vibe/.test(k)) return 'secrets';
  if (/csrf/.test(k)) return 'csrf';
  if (/enumeration/.test(k)) return 'enumeration';
  if (/upload/.test(k)) return 'upload';
  if (/traversal/.test(k)) return 'traversal';
  if (/cache/.test(k)) return 'cache';
  if (/graphql|batch/.test(k)) return 'graphql';
  if (/takeover|dangling/.test(k)) return 'takeover';
  if (/known_vuln|library/.test(k)) return 'libs';
  if (/oauth|oidc|pkce|webauthn|passkey/.test(k)) return 'oauth';
  if (/prompt|agent|rag/.test(k)) return 'ai';
  return 'other';
}
const FAMILY_INDEX = Object.fromEntries(FAMILIES.map((f, i) => [f, i]));
const SEV_WEIGHT = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1, INFO: 0.25 };

/* The target facts the model sees, read from the workspace (latest scan). */
function factsFromWorkspace(ws) {
  if (!ws) return { hasTls: 0, tlsGrade: 0, waf: 0, isSpa: 0, nSub: 0, nEndpoints: 0, hasGraphql: 0, hasOpenApi: 0 };
  const per = ws.perimeter || {};
  const grade = String((ws.scores && ws.scores.postureGrade) || '').toUpperCase();
  const gradeNum = grade.startsWith('A') ? 1 : grade.startsWith('B') ? 0.75 : grade.startsWith('C') ? 0.5 : grade.startsWith('D') ? 0.25 : grade ? 0.1 : 0;
  const endpoints = (ws.apiEndpoints || []);
  return {
    hasTls: per.tlsGrade || per.tlsProtocol ? 1 : 0,
    tlsGrade: gradeNum,
    waf: per.waf && (per.waf.detected || per.waf === true) ? 1 : 0,
    isSpa: (ws.spaRoutes || []).length ? 1 : 0,
    nSub: Math.min((ws.subdomains || []).length, 50) / 50,
    nEndpoints: Math.min(endpoints.length, 100) / 100,
    hasGraphql: endpoints.some((e) => /graphql|gql/i.test(typeof e === 'string' ? e : (e && (e.url || e.endpoint)) || '')) ? 1 : 0,
    hasOpenApi: endpoints.some((e) => /swagger|openapi|api-docs/i.test(typeof e === 'string' ? e : (e && (e.url || e.endpoint)) || '')) ? 1 : 0,
  };
}

/** state = { facts, ran:Set, found:Set, keys:[] } → a fixed-width number[] (documented by FEATURE_NAMES). */
function extractFeatures(state = {}) {
  const facts = state.facts || {};
  const ran = state.ran || new Set();
  const found = state.found || new Set();
  const x = [];
  // 1. target facts
  x.push(facts.hasTls || 0, facts.tlsGrade || 0, facts.waf || 0, facts.isSpa || 0, facts.nSub || 0, facts.nEndpoints || 0, facts.hasGraphql || 0, facts.hasOpenApi || 0);
  // 2. ran + found, one pair per module
  for (const m of MODULES) { x.push(ran.has(m) ? 1 : 0, found.has(m) ? 1 : 0); }
  // 3. finding family counts (log-scaled), from accumulated keys
  const famCount = new Array(FAMILIES.length).fill(0);
  for (const k of state.keys || []) famCount[FAMILY_INDEX[familyOf(k)]]++;
  for (const c of famCount) x.push(Math.min(Math.log1p(c) / 3, 1));
  // 4. max severity seen
  x.push((state.maxSev || 0) / 4);
  // 5. progress
  x.push(ran.size / MODULES.length);
  return x;
}
const FEATURE_LEN = 8 + MODULES.length * 2 + FAMILIES.length + 2;

function readEpisodes(file) {
  const f = file || path.join(process.env.PROFILE_DIR || '/profiles', 'recon-episodes.jsonl');
  let text = ''; try { text = fs.readFileSync(f, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { out.push(JSON.parse(line)); } catch { /* skip */ } }
  return out;
}

/** reward of an episode step: severity-weighted findings it produced. */
function reward(ep) {
  let r = 0; for (const [sev, n] of Object.entries(ep.severities || {})) r += (SEV_WEIGHT[sev] || 0) * n;
  return r;
}

/**
 * Build rows [{ x:features, module, y:reward }] by folding each run's episodes in order.
 * factsFor(target) returns the facts object (defaults to the live workspace).
 */
function buildDataset({ file = null, factsFor = null } = {}) {
  const eps = readEpisodes(file);
  const byRun = new Map();
  for (const e of eps) { const id = e.runId || (e.target + '|' + (e.at || '').slice(0, 13)); if (!byRun.has(id)) byRun.set(id, []); byRun.get(id).push(e); }
  const getFacts = factsFor || ((t) => { try { return factsFromWorkspace(require('./targetWorkspace').getTargetWorkspace(t)); } catch { return {}; } });
  const rows = [];
  for (const [, run] of byRun) {
    const facts = getFacts(run[0] && run[0].target);
    const state = { facts, ran: new Set(), found: new Set(), keys: [], maxSev: 0 };
    for (const e of run) {
      const mod = e.source || e.module;
      if (!(mod in MODULE_INDEX)) { markRan(state, e); continue; }
      rows.push({ x: extractFeatures(state), module: mod, y: reward(e) });
      markRan(state, e);
    }
  }
  return rows;
}
function markRan(state, e) {
  const mod = e.source || e.module;
  state.ran.add(mod);
  if ((e.findings || 0) > 0) state.found.add(mod);
  for (const k of e.keys || []) state.keys.push(k);
  for (const sev of Object.keys(e.severities || {})) state.maxSev = Math.max(state.maxSev, SEV_WEIGHT[sev] || 0);
}

/** Coverage and readiness. targetScans = how many full scans we aim for before training is worthwhile. */
function stats({ file = null, wantRuns = 100 } = {}) {
  const eps = readEpisodes(file);
  const runs = new Set(eps.map((e) => e.runId).filter(Boolean));
  const targets = new Set(eps.map((e) => e.target).filter(Boolean));
  const positivesByModule = {};
  for (const e of eps) { const m = e.source || e.module; if ((e.findings || 0) > 0) positivesByModule[m] = (positivesByModule[m] || 0) + 1; }
  const modulesWithPositives = MODULES.filter((m) => (positivesByModule[m] || 0) >= 3).length;
  const chainPositiveRuns = new Set();   // runs that produced at least one HIGH/CRITICAL (a chain is likely)
  for (const e of eps) { if ((e.severities && (e.severities.CRITICAL || e.severities.HIGH))) chainPositiveRuns.add(e.runId); }
  return {
    episodes: eps.length, runs: runs.size, distinctTargets: targets.size,
    moduleCoverage: `${modulesWithPositives}/${MODULES.length}`, modulesWithPositives, modulesTotal: MODULES.length,
    chainPositiveRuns: chainPositiveRuns.size,
    readiness: Math.min(1, runs.size / wantRuns), wantRuns,
    ready: runs.size >= wantRuns && modulesWithPositives >= Math.floor(MODULES.length * 0.5),
    featureLength: FEATURE_LEN,
  };
}

module.exports = { MODULES, MODULE_INDEX, FAMILIES, familyOf, factsFromWorkspace, extractFeatures, FEATURE_LEN, buildDataset, stats, reward, readEpisodes };
