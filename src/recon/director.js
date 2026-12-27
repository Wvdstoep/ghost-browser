'use strict';
/*
 * THE RECON DIRECTOR — the whole recon from one URL or IP, with no agent and no model (2026-12-27).
 *
 * The recon modules call no LLM (they are plain functions over HTTP and the page). The only thing the agent was
 * doing for a scan was DECIDING which module to run next and feeding one stage's output into the next. That decision
 * is a fixed dependency order, so it does not need a model: this runs the full applicable set in stages, carries what
 * each stage learns into the ones after it (subdomains and endpoints discovered early become the targets of the
 * per-endpoint audits), and correlates everything into chains at the end.
 *
 * Two honest limits:
 *   - PAGE modules (DOM sinks, client libraries, in-browser behaviour, the SPA crawl) need a real browser PAGE — not
 *     an agent, a Playwright page. The caller passes one; without it those stages are skipped and said so.
 *   - AUTHENTICATED / state-changing modules (session lifecycle, refresh tokens, CSRF, data retention, uploads,
 *     cross-tenant, password reset) need a TEST account and the owner's go-ahead. They are listed as "needs a test
 *     account", never run automatically.
 *
 * Every step is also recorded as an EPISODE (what was known, which module ran, what it produced) on the profiles
 * volume — the training data a future recon POLICY model would learn from (docs/SECURITY-RECON-MODEL-PLAN.md).
 * plan() is pure (tested); run() executes a plan against the guarded recon object.
 */
const fs = require('fs');
const path = require('path');

// needs: 'fetch' (HTTP only) · 'page' (a Playwright page) · 'target' (the perimeter bundle) · 'authed' (a test account)
// arg: how the step's argument is built from the target and what earlier stages found.
const STAGES = [
  { stage: 'perimeter', steps: [
    { module: 'auditTarget', needs: 'target', arg: 'origin', source: 'perimeter' },
  ] },
  { stage: 'network', steps: [
    { module: 'auditPassiveSubdomains', needs: 'fetch', arg: 'host', source: 'subdomains' },
    { module: 'auditTlsHealth', needs: 'fetch', arg: 'origin', source: 'tls' },
    { module: 'auditServiceBanners', needs: 'fetch', arg: 'host', source: 'service_banners' },
    { module: 'auditSubdomainTakeover', needs: 'fetch', arg: 'subdomains', source: 'subdomain_takeover' },
  ] },
  { stage: 'transport-and-identity', steps: [
    { module: 'auditHttpHeaders', needs: 'fetch', arg: 'origin', source: 'headers' },
    { module: 'auditPolicyQuality', needs: 'fetch', arg: 'origin', source: 'policy_quality' },
    { module: 'auditCookieIsolation', needs: 'fetch', arg: 'origin', source: 'cookie_isolation' },
    { module: 'auditTokenRandomness', needs: 'fetch', arg: 'origin', source: 'token_randomness' },
    { module: 'auditOidcDiscovery', needs: 'fetch', arg: 'origin', source: 'oidc' },
    { module: 'auditOAuthPkceAndState', needs: 'fetch', arg: 'origin', source: 'oauth_pkce' },
    { module: 'auditWebauthn', needs: 'fetch', arg: 'origin', source: 'webauthn' },
  ] },
  { stage: 'surface', steps: [
    { module: 'auditSemanticSurface', needs: 'page', arg: 'origin', source: 'semantic_surface', yields: 'endpoints' },
    { module: 'auditSensitivePaths', needs: 'fetch', arg: 'origin', source: 'sensitive_paths' },
    { module: 'auditOpenApiContractFuzzing', needs: 'fetch', arg: 'origin', source: 'openapi' },
  ] },
  { stage: 'application', steps: [
    { module: 'auditCanaryReflections', needs: 'page', arg: 'origin', source: 'canary_reflection' },
    { module: 'auditHttpRequestSmuggling', needs: 'fetch', arg: 'origin', source: 'http_smuggling' },
    { module: 'auditSqliTimingDifferential', needs: 'fetch', arg: 'endpointsOrOrigin', source: 'sqli_timing' },
    { module: 'auditPolyglotSsti', needs: 'fetch', arg: 'endpointsOrOrigin', source: 'polyglot_ssti' },
    { module: 'auditAuthMatrix', needs: 'fetch', arg: 'origin', source: 'auth_matrix' },
    { module: 'auditApiVersions', needs: 'fetch', arg: 'endpoints', source: 'api_versions' },
    { module: 'auditGraphqlResilience', needs: 'fetch', arg: 'origin', source: 'graphql' },
    { module: 'auditWebCacheDeception', needs: 'fetch', arg: 'origin', source: 'web_cache' },
    { module: 'auditMassAssignment', needs: 'fetch', arg: 'origin', source: 'mass_assignment' },
    { module: 'auditPathTraversal', needs: 'fetch', arg: 'endpoint', source: 'path_traversal' },
    { module: 'auditCloudMetadataBoundaries', needs: 'fetch', arg: 'origin', source: 'cloud_metadata' },
    { module: 'auditCrossSiteWebSocketHijacking', needs: 'fetch', arg: 'origin', source: 'cswsh' },
    { module: 'auditBusinessLogic', needs: 'fetch', arg: 'origin', source: 'business_logic' },
  ] },
  { stage: 'client-side', steps: [
    { module: 'auditDomSinks', needs: 'page', arg: 'origin', source: 'dom_sinks' },
    { module: 'auditPostMessages', needs: 'page', arg: 'origin', source: 'postmessage' },
    { module: 'auditBrowserBehavior', needs: 'page', arg: 'origin', source: 'browser_behavior', yields: 'eventSources' },
    { module: 'auditKnownVulnLibs', needs: 'page', arg: 'origin', source: 'known_libs' },
    { module: 'auditStorageHygiene', needs: 'page', arg: 'origin', source: 'storage' },
  ] },
  { stage: 'supply-and-secrets', steps: [
    { module: 'auditVibeSecurity', needs: 'fetch', arg: 'origin', source: 'vibe_security' },
  ] },
];

// Only with a test account the owner allows, so never in the automatic sweep: listed for the operator to offer.
const AUTHED = [
  { module: 'auditSessionLifecycle', note: 'session fixation & logout' },
  { module: 'auditRefreshTokens', note: 'refresh-token rotation' },
  { module: 'auditCsrf', note: 'CSRF on a no-op action' },
  { module: 'auditDataRetention', note: 'data kept after deletion' },
  { module: 'auditUploads', note: 'upload pipeline' },
  { module: 'auditDualTenantIsolation', note: 'cross-tenant isolation (two accounts)' },
  { module: 'auditPasswordReset', note: 'password-reset flow' },
  { module: 'auditEnumeration', note: 'account enumeration' },
];

/**
 * The ordered schedule for a target. havePage=false drops the page stages. → { origin, host, steps:[{stage,module,needs,source,arg}], skipped:[{module,why}], authed:[...] }
 */
function plan(target, { havePage = false, shuffle = false, rng = Math.random } = {}) {
  let origin = '', host = '';
  try { const u = new URL(/^[a-z]+:\/\//i.test(String(target)) ? String(target) : 'https://' + String(target)); origin = u.origin; host = u.hostname; } catch { return { error: 'not a URL or IP host' }; }
  const steps = [], skipped = [];
  for (const s of STAGES) {
    const inStage = [];
    for (const step of s.steps) {
      if (step.needs === 'page' && !havePage) { skipped.push({ module: step.module, why: 'needs a browser page' }); continue; }
      inStage.push({ stage: s.stage, ...step });
    }
    // The stages keep their dependency order (a later stage uses what an earlier one found); only the modules WITHIN a
    // stage are independent, so shuffling them is safe and gives the policy model varied ran-states to learn from.
    if (shuffle) for (let i = inStage.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [inStage[i], inStage[j]] = [inStage[j], inStage[i]]; }
    for (const step of inStage) steps.push(step);
  }
  return { origin, host, steps, skipped, authed: AUTHED.map((a) => ({ ...a, needs: 'a test account' })) };
}

const episodesFile = () => path.join(process.env.PROFILE_DIR || '/profiles', 'recon-episodes.jsonl');
function recordEpisode(ep) {
  try { fs.mkdirSync(path.dirname(episodesFile()), { recursive: true }); fs.appendFileSync(episodesFile(), JSON.stringify(ep) + '\n', { mode: 0o600 }); } catch { /* training data is best-effort */ }
}

/**
 * Run a plan. `recon` is the guarded recon object; `pageFor()` returns a Playwright page (or null); `onStep` reports
 * progress. Builds each step's argument from the target and what earlier steps found, ingests every result into the
 * target workspace, records an episode, then correlates and reports. No LLM anywhere.
 */
// a discovered endpoint that looks like it serves a file (for the path-traversal probe); else null.
function fileLikeEndpoint(endpoints = []) {
  return (endpoints || []).map((e) => (typeof e === 'string' ? e : e && (e.url || e.endpoint || e.path))).filter(Boolean)
    .find((u) => /\b(download|file|attachment|export|docs?)\b|\.(pdf|csv|zip|xlsx?|docx?|json|xml|png|jpe?g)(\?|$)/i.test(u)) || null;
}

/*
 * ADAPTIVE DEPTH, PHASE 1 (2026-12-27). The sweep DISCOVERS endpoints but only a few checks are handed them; the rest
 * probe a fixed list of default paths. So an endpoint the crawl actually found is never tested by the SSRF, traversal,
 * mass-assignment or cache checks. After the sweep, each discovered endpoint becomes a LEAD and the matching check is
 * re-run TARGETED at it — one level deep, bounded, deduped, in scope (the follow-ups go through the same guarded recon).
 * It is deterministic (no model): the lead model is Phase 3. classifyEndpoint/buildLeads are pure (tested).
 */
const pathOf = (u, origin) => { try { const x = new URL(u, origin); return x.pathname + x.search; } catch { return typeof u === 'string' && u.startsWith('/') ? u : null; } };
const absOf = (u, origin) => { try { return new URL(u, origin).href; } catch { return null; } };

/** one endpoint string -> the lead kinds it suggests (a check that would dig into it). */
function classifyEndpoint(raw) {
  const s = String(raw || '').toLowerCase();
  const path = s.split('?')[0]; const q = s.includes('?') ? s.split('?')[1] : '';
  const hasKey = (keys) => keys.find((k) => new RegExp('(^|[?&])' + k + '=').test(q));
  const out = [];
  if (/\b(fetch|proxy|preview|webhook|redirect|render|screenshot|thumbnail|image|avatar)\b/.test(path) || hasKey(['url', 'uri', 'target', 'dest', 'feed', 'next', 'return', 'redirect', 'callback', 'link', 'src']))
    out.push({ kind: 'url_param', param: hasKey(['url', 'uri', 'target', 'dest', 'feed']) || 'url' });
  if (/\b(download|attachment|file|files|report|invoice|export|doc|docs|template|media|asset)\b/.test(path) || hasKey(['file', 'name', 'path', 'doc', 'template', 'filename', 'f']))
    out.push({ kind: 'file_param', param: hasKey(['file', 'name', 'path', 'doc', 'template', 'filename', 'f']) || '' });
  if (/\/api\//.test(path) && /\b(user|users|profile|account|settings|member|members|team|org|billing)\b/.test(path))
    out.push({ kind: 'writable' });
  if (/\/workspace\b/.test(path) || (/\/api\//.test(path) && /\b(me|profile|account|dashboard|billing|order|orders|invoice)\b/.test(path)))
    out.push({ kind: 'cacheable' });
  return out;
}

/** discovered endpoints + findings that name an endpoint -> deduped leads [{ kind, path, abs, param }]. */
function buildLeads(endpoints = [], findings = [], origin = '') {
  const seen = new Set(), leads = [];
  const consider = (raw) => {
    const path = pathOf(raw, origin), abs = absOf(raw, origin); if (!path || !abs) return;
    for (const c of classifyEndpoint(raw)) { const id = c.kind + '|' + path; if (seen.has(id)) continue; seen.add(id); leads.push({ ...c, path, abs }); }
  };
  for (const e of endpoints) consider(typeof e === 'string' ? e : e && (e.url || e.endpoint || e.path));
  for (const f of findings) { const w = f && (f.endpoint || f.url || f.path); if (w) consider(w); }
  return leads;
}

// lead kind -> the targeted follow-up (an EXISTING check, aimed at the one endpoint). source = how it is recorded.
const FOLLOWUPS = {
  url_param:  { source: 'cloud_metadata', run: (recon, origin, lead) => recon.auditCloudMetadataBoundaries(origin, { endpoints: [lead.path] }) },
  file_param: { source: 'path_traversal', run: (recon, origin, lead) => recon.auditPathTraversal({ endpoint: lead.abs, param: lead.param || '' }) },
  writable:   { source: 'mass_assignment', run: (recon, origin, lead) => recon.auditMassAssignment(origin, { endpoints: [lead.path] }) },
  cacheable:  { source: 'web_cache', run: (recon, origin, lead) => recon.auditWebCacheDeception(origin, { endpoints: [lead.path] }) },
};

/*
 * AUTHENTICATED STAGE (2026-12-27). Once a run is VERIFIED signed in (authState.js), the state-changing modules the
 * sweep only listed can actually run — but each needs inputs a crawl cannot invent (a login/reset endpoint, the test
 * account's email/password, a named no-op action, a second account). So we run only what the signed-in session plus
 * what the owner supplied can satisfy, and surface the rest precisely as "still needs X" — never a blind guess, never
 * a destructive action without the owner's input. Auth endpoints are taken ONLY from what the crawl actually found
 * (never origin+/login guesses), so we only ever POST to endpoints the site really exposed.
 */
function deriveAuthUrls(origin, endpoints = []) {
  const abs = (u) => { try { return new URL(u, origin).href; } catch { return null; } };
  const paths = (endpoints || []).map((e) => (typeof e === 'string' ? e : e && (e.url || e.endpoint || e.path))).filter(Boolean);
  const find = (re) => { const hit = paths.find((p) => re.test(String(p))); return hit ? abs(hit) : null; };
  return {
    loginUrl:  find(/\/(login|signin|sign-in|auth\/(login|signin|local)|sessions?)(\b|\/|\?|$)/i),
    signupUrl: find(/\/(signup|sign-up|register|registration)(\b|\/|\?|$)/i),
    resetUrl:  find(/\/(forgot[-_]?password|reset[-_]?password|password[-_/](reset|forgot)|recover(y)?)(\b|\/|\?|$)/i),
    uploadUrl: find(/\/(upload|uploads|attachments?|media\/upload|avatar\/?upload)(\b|\/|\?|$)/i),
  };
}

async function run(target, { recon, pageFor = null, onStep = () => {}, fetchImpl = null, maxMs = 15 * 60 * 1000, recordAs = null, shuffle = false, rng = Math.random, adaptive = true, maxFollowUps = 16, tag = null, auth = null } = {}) {
  const epTag = tag && typeof tag === 'object' ? tag : null;   // merged into every episode, e.g. { authed:true, profile } for a signed-in run
  const p = plan(target, { havePage: !!pageFor, shuffle, rng });
  if (p.error) return p;
  const started = Date.now();
  const runId = 'rr-' + started.toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  const key = recordAs || p.origin;   // a stable label for sandbox apps; the fetch still uses p.origin
  const ctx = { endpoints: [], subdomains: [], eventSources: [] };
  const ran = [], failed = [], allFindings = [];
  const argFor = (step) => {
    switch (step.arg) {
      case 'origin': return p.origin;
      case 'host': return p.host;
      case 'endpoint': { const f = fileLikeEndpoint(ctx.endpoints); return { endpoint: f ? new URL(f, p.origin).href : p.origin }; }   // auditPathTraversal wants { endpoint } (absolute)
      case 'subdomains': return { domain: p.host, subdomains: ctx.subdomains };   // auditSubdomainTakeover wants (host, { subdomains })
      case 'endpoints': return { target: p.origin, endpoints: ctx.endpoints };
      case 'endpointsOrOrigin': return ctx.endpoints.length ? { target: p.origin, endpoints: ctx.endpoints } : p.origin;
      default: return p.origin;
    }
  };
  for (const step of p.steps) {
    if (Date.now() - started > maxMs) { failed.push({ module: step.module, why: 'time budget reached' }); break; }
    const before = { endpoints: ctx.endpoints.length, subdomains: ctx.subdomains.length };
    onStep({ stage: step.stage, module: step.module, status: 'running' });
    let res = null, err = null;
    try {
      const fn = recon[step.module];
      if (typeof fn !== 'function') throw new Error('not wired');
      res = step.needs === 'page' ? await fn(await pageFor(), p.origin) : await fn(argFor(step));
      if (res && res.error && !(res.findings || []).length) throw new Error(res.error);   // it could not look: that is not "nothing found"
    } catch (e) { err = String(e && e.message || e).slice(0, 160); }
    const findings = (res && (res.findings || [])) || [];
    if (res && !err) {
      try { if (recon.ingestAuditData) recon.ingestAuditData(key, res.findings ? res : { findings }, { source: step.source }); } catch { /* keep going */ }
      // carry discoveries forward
      if (Array.isArray(res.endpoints)) ctx.endpoints = [...new Set([...ctx.endpoints, ...res.endpoints.map((e) => (typeof e === 'string' ? e : e && (e.url || e.endpoint))).filter(Boolean)])].slice(0, 200);
      if (Array.isArray(res.liveSubdomains || res.subdomains)) ctx.subdomains = [...new Set([...ctx.subdomains, ...(res.liveSubdomains || res.subdomains).map((s) => (typeof s === 'string' ? s : s && s.subdomain)).filter(Boolean)])].slice(0, 200);
      if (Array.isArray(res.observed && res.observed.eventSources)) ctx.eventSources = res.observed.eventSources;
      ran.push({ module: step.module, source: step.source, findings: findings.length });
      for (const f of findings) allFindings.push(f);
    } else failed.push({ module: step.module, why: err || 'no result' });
    // keys (vuln-type names, never values) let the dataset rebuild the state features at each step (reconDataset.js)
    recordEpisode({ ...(epTag || {}), at: new Date().toISOString(), target: key, stage: step.stage, module: step.module, source: step.source, runId, before, findings: findings.length, severities: tally(findings), keys: findings.map((f) => String(f.key || f.title || '').slice(0, 60)).filter(Boolean).slice(0, 40), ok: !err });
    onStep({ stage: step.stage, module: step.module, status: err ? 'failed' : 'done', findings: findings.length });
  }
  // SSE needs the streams the behaviour audit found
  if (ctx.eventSources.length && typeof recon.auditSseStreams === 'function') {
    try { const r = await recon.auditSseStreams(ctx.eventSources); if (recon.ingestAuditData && r.findings) recon.ingestAuditData(key, r, { source: 'sse' }); ran.push({ module: 'auditSseStreams', source: 'sse', findings: (r.findings || []).length }); } catch { /* fine */ }
  }
  // ── adaptive depth: chase the endpoints the sweep discovered with the checks that otherwise used defaults ──
  let adaptiveInfo = null;
  if (adaptive) {
    const leads = buildLeads(ctx.endpoints, allFindings, p.origin);
    const done = new Set(); let followed = 0, adaptiveFindings = 0;
    for (const lead of leads) {
      if (followed >= maxFollowUps || Date.now() - started > maxMs) break;
      const fu = FOLLOWUPS[lead.kind]; if (!fu) continue;
      const dk = fu.source + '|' + lead.path; if (done.has(dk)) continue; done.add(dk);
      onStep({ stage: 'adaptive', module: fu.source, status: 'running', lead: lead.kind });
      let res = null, err = null;
      try { res = await fu.run(recon, p.origin, lead); if (res && res.error && !(res.findings || []).length) throw new Error(res.error); }
      catch (e) { err = String(e && e.message || e).slice(0, 160); }
      const f = (res && res.findings) || [];
      if (res && !err) { try { if (recon.ingestAuditData) recon.ingestAuditData(key, { findings: f }, { source: fu.source }); } catch { /* keep going */ }
        adaptiveFindings += f.length; for (const x of f) allFindings.push(x); }
      else failed.push({ module: fu.source, why: err || 'no result', lead: lead.kind });
      recordEpisode({ ...(epTag || {}), at: new Date().toISOString(), target: key, stage: 'adaptive', module: fu.source, source: fu.source, runId, lead: lead.kind, findings: f.length, severities: tally(f), keys: f.map((x) => String(x.key || x.title || '').slice(0, 60)).filter(Boolean).slice(0, 40), ok: !err });
      onStep({ stage: 'adaptive', module: fu.source, status: err ? 'failed' : 'done', findings: f.length, lead: lead.kind });
      followed++;
    }
    adaptiveInfo = { endpointsSeen: ctx.endpoints.length, leads: leads.length, followed, newFindings: adaptiveFindings };
  }

  // ── authenticated stage: the state-changing modules, now that the session is VERIFIED signed in ──
  let authedInfo = null;
  if (epTag && epTag.authed && auth && typeof auth === 'object') {
    const email = (auth.creds && auth.creds.email) || '';
    const password = (auth.creds && auth.creds.password) || '';
    const session = auth.session || '';                       // cookie header string for the origin, e.g. "ac_session=…; lng=en"
    const urls = deriveAuthUrls(p.origin, ctx.endpoints);
    const authRan = [], authNeeds = []; let authFindings = 0;
    const call = async (module, source, note, fn) => {
      if (Date.now() - started > maxMs) { authNeeds.push({ module, note, why: 'time budget reached' }); return; }
      onStep({ stage: 'authed', module, status: 'running' });
      let res = null, err = null;
      try { res = await fn(); if (res && res.error && !(res.findings || []).length) throw new Error(res.error); }
      catch (e) { err = String(e && e.message || e).slice(0, 160); }
      const f = (res && res.findings) || [];
      if (res && !err) {
        try { if (recon.ingestAuditData) recon.ingestAuditData(key, { findings: f }, { source }); } catch { /* keep going */ }
        authFindings += f.length; for (const x of f) allFindings.push(x); authRan.push({ module, source, note, findings: f.length });
      } else authNeeds.push({ module, note, why: err || 'no result' });
      recordEpisode({ ...(epTag || {}), at: new Date().toISOString(), target: key, stage: 'authed', module, source, runId, findings: f.length, severities: tally(f), keys: f.map((x) => String(x.key || x.title || '').slice(0, 60)).filter(Boolean).slice(0, 40), ok: !err });
      onStep({ stage: 'authed', module, status: err ? 'failed' : 'done', findings: f.length });
    };
    const skip = (module, note, why) => authNeeds.push({ module, note, why });

    // Account enumeration — read-only (no password tried, no account made); needs the test email + a discovered form.
    if (email && (urls.loginUrl || urls.signupUrl || urls.resetUrl)) await call('auditEnumeration', 'enumeration', 'account enumeration', () => recon.auditEnumeration({ loginUrl: urls.loginUrl, signupUrl: urls.signupUrl, resetUrl: urls.resetUrl, existingEmail: email }));
    else skip('auditEnumeration', 'account enumeration', email ? 'no login / signup / reset endpoint was discovered in the crawl' : 'needs the test account email');

    // Password-reset flow — triggers the "we sent an email" path for the test address; needs the reset endpoint + email.
    if (email && urls.resetUrl) await call('auditPasswordReset', 'password_reset', 'password-reset flow', () => recon.auditPasswordReset({ resetUrl: urls.resetUrl, email }));
    else skip('auditPasswordReset', 'password-reset flow', !email ? 'needs the test account email' : 'no password-reset endpoint was discovered in the crawl');

    // Session fixation & logout — logs in to measure the session; needs the test email + password and a login form.
    if (email && password && urls.loginUrl) await call('auditSessionLifecycle', 'session_lifecycle', 'session fixation & logout', () => recon.auditSessionLifecycle({ loginUrl: urls.loginUrl, logoutUrl: urls.logoutUrl || undefined, protectedUrl: p.origin, username: email, password }));
    else skip('auditSessionLifecycle', 'session fixation & logout', (email && password) ? 'no login endpoint was discovered in the crawl' : 'needs the test account email and password');

    // Upload pipeline — posts tiny harmless files; uses the signed-in session; needs a discovered upload endpoint.
    if (urls.uploadUrl) await call('auditUploads', 'upload_pipeline', 'upload pipeline', () => recon.auditUploads({ endpoint: urls.uploadUrl, headers: session ? { cookie: session } : {} }));
    else skip('auditUploads', 'upload pipeline', 'no upload endpoint was discovered in the crawl');

    // These need inputs one synced session cannot supply — surfaced precisely, never guessed, never auto-run.
    skip('auditRefreshTokens', 'refresh-token rotation', 'needs an OAuth refresh token — a cookie session does not expose one');
    skip('auditCsrf', 'CSRF on a no-op action', 'needs a harmless no-op action URL you name (a setting re-set to its current value)');
    skip('auditDualTenantIsolation', 'cross-tenant isolation', 'needs a SECOND test account signed into a second profile');
    skip('auditDataRetention', 'data kept after deletion', 'changes state (deletes, then checks) — run it by hand with a throwaway record');

    authedInfo = { ran: authRan, needs: authNeeds, findings: authFindings, urls };
  }

  try { if (typeof recon.recordRun === 'function') recon.recordRun(key, { at: new Date(started).toISOString(), modules: ran.length, failed: failed.length, durationMs: Date.now() - started }); } catch { /* the answer still stands */ }
  const chains = (typeof recon.correlateTarget === 'function' ? recon.correlateTarget(key) : { chains: [] });
  const report = (typeof recon.buildReport === 'function' ? recon.buildReport(key) : null);
  return {
    target: key, ranModules: ran.length, findings: ran.reduce((n, r) => n + r.findings, 0) + (adaptiveInfo ? adaptiveInfo.newFindings : 0) + (authedInfo ? authedInfo.findings : 0), chains: (chains.chains || []).length,
    ran, failed, skipped: p.skipped, authedAvailable: p.authed, adaptive: adaptiveInfo, authedRun: authedInfo, authed: !!(epTag && epTag.authed), authedRequested: !!(epTag && epTag.authRequested), profile: (epTag && epTag.profile) || null, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, report,
  };
}
function tally(findings) { const t = {}; for (const f of findings) { const s = String(f.severity || 'INFO').toUpperCase(); t[s] = (t[s] || 0) + 1; } return t; }

module.exports = { plan, run, STAGES, AUTHED, episodesFile, fileLikeEndpoint, classifyEndpoint, buildLeads, FOLLOWUPS, deriveAuthUrls };
