/**
 * server.js — Ghost Browser, the API.
 *
 * Phase 0 of the plan: the browsing that already runs inside the agent platform, lifted out behind
 * an HTTP API, with the session limits that let it serve more than one person. Deliberately NOT in
 * here yet: the AI navigation loop, the recipe compiler and billing. Those are later phases, and
 * every one of them is easier against a service that already survives concurrency.
 *
 * What is here is the whole primitive the rest is built on: open a session, go somewhere, look at
 * the page as numbered boxes, act on a number, read the text.
 */

const express = require('express');
const path = require('path');
const { BrowserPool, LIMITS } = require('./pool');
const { assertPublicUrl } = require('./guard');
const { parseKeys, auth, PLANS } = require('./keys');
const { analyzePage, clickByIndex } = require('./inspector');
const accounts = require('./accounts');
const profiles = require('./profiles');
const settingsStore = require('./settings');
const watchProfile = require('./watchProfile');
const company = require('./company');
const jobs = require('./jobs');
const agent = require('./agent');
const me = require('./me');
const llm = require('./llm');
const { makeSink, makeConversation } = require('./sink');
const sso = require('./sso');
const roles = require('./roles');
const userRoles = require('./userRoles');
/*
 * siteKey and the profile's role choice live in src/profileRole.js, not here.
 *
 * There are three doors into a run — this workflow route, the assistant's walk, and the hand-over
 * to a device — and a rule that sits in one of them is not in the other two. That is exactly how
 * the CapCut request came in through the chat and missed the device requirement. One module, read
 * by every door and by the UI, and testable without a browser.
 */
const { siteKey, roleChoice } = require('./profileRole');
const roleDevices = require('./roleDevices');

/*
 * THE WORK GETS CHECKED WHEN IT FINISHES, not only when somebody builds a training set.
 *
 * Wired here because this is the only place that has all three stores in scope: the captured files,
 * the recorder, and the workflow runs. jobs.js stores jobs and knows about none of them, which is
 * why the checker is handed in rather than imported there. It sits above those requires on
 * purpose: the closure only runs when a job finishes, long after this module is evaluated, and
 * putting it here keeps it next to the jobs store it belongs to.
 *
 * Two things come out of it. The verdict lands on the job, so every finished job carries a tier
 * rather than waiting for a sweep over 2,223 records with ageing evidence. And when a verifier
 * contradicts the report, the job says so — an agent that claims an export it never produced is
 * worse than one that admits it failed, because nobody finds out until they go looking for the file.
 */
jobs.setVerifier((job) => {
  const { outcomeOf } = require('./verify');
  return outcomeOf(job, {
    files: () => fileAssets.list(),
    recordings: () => ((typeof recorder !== 'undefined' && recorder) ? [...recorder.list()] : []),
    runs: (id) => workflows.readRun(id),
  });
});
const roleEngine = require('./roleEngine');

/** This install's profile-to-role answer, with the stores wired in. See profileRole.js. */
const roleChoiceFor = (name) => roleChoice(name, { profiles, roles });
const workflows = require('./workflows');
// Roles a person authored live in a JSON store on the profiles volume; register it so roles.list()
// and roles.get() return them alongside the built-ins (which always win a name collision).
roles.useExternal(userRoles);
const sites = require('./sites');
const deviceThread = require('./deviceThread');   // reads a post + its comments ON the device
const userSites = require('./userSites');
const platforms = require('./platforms');
const connectors = require('./connectors');
const playbook = require('./playbook');
const crypto = require('crypto');
const tailscale = require('./tailscale');
const diagnostics = require('./diagnostics');
const fileAssets = require('./fileAssets');
const recon = require('./recon');

const PORT = process.env.PORT || 3000;
const NAV_TIMEOUT = parseInt(process.env.NAV_TIMEOUT_MS, 10) || 30000;

const log = {
  info: (m) => console.log(`[ghost] ${m}`),
  warn: (m) => console.warn(`[ghost] ${m}`),
  // 14 call sites and no method: the first error path to run took the whole server down.
  error: (m) => console.error(`[ghost] ERROR ${m}`),
};
const ops = require('./ops'); ops.tapLog(log);

const app = express();
app.use(express.json({ limit: '1mb' }));
/*
 * The console must never be cached. A stale index.html is indistinguishable from a broken deploy —
 * an old page was still logging its old messages against a new server, which cost an afternoon of
 * looking for a bug that had already been fixed.
 */
app.use(express.static(path.join(__dirname, '..', 'public'), {
  etag: true, lastModified: true,
  // extensionless pretty URLs: /hub -> hub.html (the Device Hub page, shared by cluster/desktop/mobile)
  extensions: ['html'],
  // no-cache on the console's own code too, or a deploy ships new JS/CSS that browsers keep serving
  // from cache (the "I don't see the new UI" trap). no-cache = revalidate every load (304 if unchanged).
  setHeaders: (res, file) => { if (/\.(html|js|css)$/i.test(file)) res.set('Cache-Control', 'no-cache'); },
}));

const pool = new BrowserPool({ logger: log });
const keys = parseKeys();
/* Owner-minted API tokens (Settings → API tokens) answer beside the environment keys. See apiTokens.js. */
const apiTokens = require('./apiTokens');
apiTokens.extend(keys);

/** Turn a thrown error into the answer it deserves, with the status it carried. */
const fail = (res, e) => {
  const status = e.status || 500;
  if (e.retryAfter) res.set('Retry-After', String(e.retryAfter));
  res.status(status).json({ error: e.message });
};

// ── Open endpoints: liveness and honest capacity ────────────────────────────────────────
app.get('/healthz', (_req, res) => res.json({ ok: true }));

/*
 * Capacity is public on purpose. A client that can see the worker is full can queue politely
 * instead of hammering it, and an operator can see the ceiling being approached before it is hit.
 */
app.get('/v1/capacity', (_req, res) => res.json({ ...pool.capacity(), limits: LIMITS }));

/*
 * WHAT THE BROWSER HAS LEARNED. Route cards are execution knowledge — shapes only, never token
 * values — so this is safe to render. A person watches which platforms have a fast path and, if a
 * platform changes and a card goes stale in a way the self-heal has not yet caught, forgets one by
 * hand. Authed like the rest of the operator surface.
 */
app.get('/v1/route-cards', authed, (_req, res) => {
  res.json({ cards: agent.cardStore.list().map(require('./recording-status').recordingView) });
});
app.delete('/v1/route-cards/:origin/:intent', authed, (req, res) => {
  agent.cardStore.forget(decodeURIComponent(req.params.origin), decodeURIComponent(req.params.intent));
  res.json({ ok: true });
});

/*
 * What is configured, without ever handing back a secret. The AI paths are not built yet; this
 * reports whether their credentials are present so the UI can say so plainly rather than implying
 * a capability that would fail on first use.
 */
app.get('/v1/config', (_req, res) => res.json({
  plans: Object.entries(PLANS).map(([id, p]) => ({ id, ...p })),
  keysConfigured: keys.size,
  ollama: {
    configured: !!(process.env.OLLAMA_URL && process.env.OLLAMA_API_KEY),
    baseUrl: process.env.OLLAMA_URL ? process.env.OLLAMA_URL.replace(/\/+$/, '') : null,
    navigationModel: process.env.OLLAMA_VISION_MODEL || null,
    extractionModel: process.env.OLLAMA_TEXT_MODEL || null,
  },
}));

/*
 * TWO KINDS OF CALLER, TWO KINDS OF CREDENTIAL.
 *
 * A program gets a Bearer key. A person gets an account and a cookie. Conflating them is what made
 * the console ask for the API key on every visit — a key pasted into a browser field ends up in a
 * password manager, a screenshot and eventually a support chat, and it is the wrong credential for
 * a human anyway.
 *
 * The owner's sessions are attributed to the same identity whichever door they came through, so
 * opening a session in the console and then driving it from a script is one session, not two.
 */
const bearer = auth(keys);
const deviceTokens = require('./deviceTokens'); try { deviceTokens.load(keys, log); } catch (e) { log.warn(`[device-token] load: ${e.message}`); }

/*
 * A MACHINE REACHES ONLY WHAT IT USES (security audit 2026-12-27, F8). A rented GPU worker (Modal, RunPod) holds a
 * device token of scope "node" (deviceTokens.js). It registers as a device, takes and answers calls, logs, and
 * reads/writes training rounds; nothing else. Here, before every route that follows, so no route can forget it:
 * not the sessions (the signed-in browser), not /mcp, not the tokens, not the account reset, not the machines'
 * own management (/v1/training/nodes, which holds the Modal secret).
 */
const NODE_PATHS = /^\/v1\/(device\/(register|poll|result|log)$|training\/(?!nodes(\/|$)))/;
const presentedKey = (req) => String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim() || String(req.get('x-api-key') || '').trim() || String((req.query && req.query.key) || '').trim();
app.use((req, res, next) => {
  const k = presentedKey(req);
  if (!k || !k.startsWith(deviceTokens.PREFIX)) return next();
  const c = keys.get(k);
  if (c && c.scope === 'node' && !NODE_PATHS.test(req.path)) return res.status(403).json({ error: 'a machine token reaches only the device and training routes' });
  return next();
});
/** The person who owns this browser, at their console or on their own device: not a connector, not a machine. */
const isOwner = (c) => !!(c && c.console && !c.scope);
/* What the model must never see (llm.js maskMessages, roadmap I 2026-12-27): the deployment's keys and the secret settings. */
llm.setSecretSource(() => {
  const st = (() => { try { return settingsStore.read() || {}; } catch { return {}; } })();
  return [...[...keys.values()].map((k) => k && k.key), ...settingsStore.allKeys(), st.gpuKey, st.modalTokenSecret, st.modalTokenId, st.screenSetKey, process.env.LEADFLOW_JWT_SECRET, process.env.RECORDER_PLATFORM_TOKEN];
});
/** The owner, or the deployment's own API key (the platform's services): not a minted token, connector, machine or watch key. */
const trustedCaller = (c) => isOwner(c) || !!(c && c.owner && !c.device && !c.tokenId && !c.watchKey && !c.scope && !c.console);
/* Every sensitive action, hash-chained (auditLog.js, audit 2026-12-27 F5). Never throws, never blocks the action. */
const auditLog = require('./auditLog');
const audit = (req, action, opts = {}) => auditLog.record(action, { actor: auditLog.actorOf(req && req.client), ...opts });

/* The address the outside reaches this browser at, remembered from every request through the front door:
   links handed to a connector (a film's mp4Url) are built from it (publicAddress.js). */
const publicAddress = require('./publicAddress').makePublicAddress({ read: () => settingsStore.read(), write: (v) => settingsStore.write(v), log });
app.use((req, _res, next) => { publicAddress.note(req); next(); });

// MCP uses program credentials only; never forward a browser console cookie into a tool call.
const mcpOauth = require('./mcpOauth');
/* REPLAYS (replayService.js, owner 2026-12-30): jobs done once by Claude, repeated without a model. The my-app connector
   comes in with the deployment's key and the GB connector as the owner's login: one person, one set of replays. */
const replayService = require('./replayService').createReplayService({
  dir: require('path').join(process.env.PROFILE_DIR || '/profiles', 'replays'), notify: (n) => notifyPhones(consoleOwner(), n), ownKey: () => { const k = [...keys.values()].find(trustedCaller); return k ? `Bearer ${k.key}` : ''; }, requestApi: require('./mcp').localApi(PORT),
  bookOf: (c) => (trustedCaller(c) || (c && c.owner && c.owner === consoleOwner() && !c.scope) ? 'owner' : `key:${(c && c.owner) || 'unknown'}`),
});
require('./mcp').mount(app, { keys, requestApi: require('./mcp').localApi(PORT), challenge: mcpOauth.challengeFor, replays: replayService });
replayService.routes(app, authed, express.json({ limit: '1mb' }));
/* A claude.ai connector signs in instead of holding the API key: the owner consents in the console's
   own session, and the access token is a device login for them — same map, same revoke. */
mcpOauth.mount(app, {
  accounts, log,
  mintToken: (owner, client) => {
    const rec = deviceTokens.mint(keys, { owner, ...mcpOauth.connectorDevice(client) });
    auditLog.record('device.enroll', { actor: { owner, via: 'console' }, target: rec.deviceId, detail: { name: rec.name, scope: rec.scope } });
    return rec.token;
  },
});

/*
 * SSO-ONLY mode. A platform-managed install (Ghost Browser connected from the Tools tab) belongs to
 * exactly ONE platform user and must ONLY be entered through their platform login. Local password
 * accounts are disabled entirely — otherwise ANYONE who reached the tool's URL before the owner's
 * first sign-in could claim ownership via the "create the owner account" form. Gated on LEADFLOW being
 * configured so an accidental SSO_ONLY without a secret can never lock everyone out (there'd be no way
 * in at all); in that case it falls back to normal local accounts.
 */
const SSO_ONLY = /^(1|true|yes|on)$/i.test(String(process.env.SSO_ONLY || '')) && !!process.env.LEADFLOW_JWT_SECRET;
const ssoOnlyBlock = (_req, res) =>
  res.status(403).json({ error: 'This browser is single sign-on only — open it from your platform to sign in. There is no separate password account.' });

// ── Who am I, and is there even an account yet ──────────────────────────────────────────
app.get('/api/auth/state', (req, res) => {
  const who = accounts.verifyToken(accounts.readCookie(req));
  /*
   * `superadmin` is here so the console never has to ASK BY BEING REFUSED. It used to decide whether
   * to show the Admin tab by calling /v1/admin/overview and catching the failure, which meant every
   * ordinary page load logged a red 403 in the browser's console — noise that reads exactly like a
   * broken page, and twice sent the owner looking for a bug that was not there. A question about who
   * you are belongs on the route that answers who you are.
   */
  res.json({ needsSignup: accounts.needsSignup(), signedIn: !!who, username: who ? who.username : null,
            superadmin: !!(who && SUPERADMIN.has(String(who.username || '').toLowerCase())),
            minPassword: accounts.MIN_PASSWORD, sso: !!process.env.LEADFLOW_JWT_SECRET, ssoOnly: SSO_ONLY,
            /* Whether email + password can open this instance at all - the gate and the app show the form on it. */
            hasPassword: accounts.hasPassword() });
});

app.post('/api/auth/signup', (req, res) => {
  if (SSO_ONLY) return ssoOnlyBlock(req, res);
  try {
    const rec = accounts.signup(req.body?.username, req.body?.password);
    const { token, exp } = accounts.issue(rec);
    accounts.setCookie(res, token, exp);
    res.status(201).json({ username: rec.username });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.post('/api/auth/login', (req, res) => {
  /*
   * THE WAY IN THAT DOES NOT DEPEND ON THE PLATFORM. An SSO-only instance still opens to its
   * owner's email and password once the owner has set one (Settings, or the console's Account
   * card); before that, the message says what to do rather than showing a form that cannot work.
   */
  if (SSO_ONLY && !accounts.hasPassword()) {
    return res.status(403).json({ error: 'No password is set on this Ghost Browser yet. Open it from your platform once (the Tools tab), then set a password in Settings — after that you can sign in here with your email and that password.' });
  }
  try {
    const rec = accounts.login(req.body?.username, req.body?.password);
    const { token, exp } = accounts.issue(rec);
    accounts.setCookie(res, token, exp);
    auditLog.record('auth.login', { actor: { owner: rec.username, via: 'password' }, detail: { ip: req.ip } });
    res.json({ username: rec.username });
  } catch (e) {
    auditLog.record('auth.login', { outcome: 'refused', actor: { owner: String(req.body?.username || '').slice(0, 80), via: 'password' }, detail: { ip: req.ip, why: e.message } });
    res.status(e.status || 500).json({ error: e.message });
  }
});

/*
 * ONE LOGIN, because this is one app now.
 *
 * The console grew up standalone with its own owner and its own password. That was right on its own
 * host and wrong the moment it became a page of LeadFlow — being asked to sign in again, inside an
 * app you are already signed into, is the clearest possible sign that two things were bolted
 * together rather than merged.
 *
 * LeadFlow already signs a token for every signed-in user. Given the same secret this can verify
 * one offline, so no request has to go back to the API and no second account exists anywhere.
 *
 * ON A CONSOLE WITH NO OWNER YET this also creates one, named after the LeadFlow user. That is the
 * whole first-run experience for someone who only ever sees LeadFlow: there is no separate signup
 * because there is no separate product.
 */
app.post('/api/auth/sso', (req, res) => {
  try {
    const claims = sso.verifyLeadflowToken(req.body?.token, process.env.LEADFLOW_JWT_SECRET);
    const who = sso.ownerName(claims);
    let rec = accounts.load();
    if (!rec) {
      // A password nobody will ever type. Signing in happens through LeadFlow; this exists only
      // because the record needs one, and a guessable placeholder would be worse than a random one.
      rec = accounts.signup(who, crypto.randomBytes(24).toString('hex'));
      try { accounts.markSso(); } catch (e) { /* the flag is a courtesy */ }
      log.info(`[sso] created the owner account for ${rec.username}`);
    } else {
      /*
       * ISOLATION — this Ghost Browser belongs to exactly ONE owner. A DIFFERENT LeadFlow user signing
       * in must NOT be logged in as them: that would hand over their live sessions, roles and workflows.
       * Each user gets their OWN instance; refuse the mismatch rather than share one. This is the line
       * that makes a per-user pod actually private, not just nominally.
       *
       * Allowed: the same identity (ownerName matches), OR a platform superadmin — whose token can carry
       * an email that differs from the stored username, so matching on that alone would lock the real
       * owner out. A superadmin is always let in; anyone else who is not the owner is refused.
       */
      const email = String(claims.email || '').toLowerCase();
      const sameOwner = String(who).toLowerCase() === String(rec.username).toLowerCase();
      const isSuper = !!email && SUPERADMIN.has(email);
      if (!sameOwner && !isSuper) {
        log.warn(`[sso] refused ${who} — this browser belongs to ${rec.username}`);
        return res.status(403).json({ error: 'This Ghost Browser belongs to another account. You get your own — sign in from your own workspace.' });
      }
    }
    const { token, exp } = accounts.issue(rec);
    accounts.setCookie(res, token, exp);
    auditLog.record('auth.sso', { actor: { owner: rec.username, via: 'sso' }, detail: { ip: req.ip } });
    res.json({ username: rec.username, via: 'leadflow' });
  } catch (e) {
    res.status(e.status || 401).json({ error: e.message });
  }
});

app.post('/api/auth/logout', (_req, res) => { accounts.clearCookie(res); res.json({ ok: true }); });

/* The owner sets (or changes) the password that opens this instance without the platform. */
app.post('/api/auth/password', authed, (req, res) => {
  try {
    const rec = accounts.setPassword(req.body && req.body.password);
    log.info(`[auth] the owner set a sign-in password (${rec.username})`);
    res.json({ ok: true, username: rec.username, hasPassword: true });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/*
 * SUPERADMIN OVERVIEW — the platform (my-app) superadmin's cross-tenant view, one pod at a time.
 * Each GB instance is one owner's isolated pod, so the platform dashboard fans out to every pod's
 * /v1/admin/overview and stitches the results into Users / Flows / Roles. Gated by the SSO IDENTITY
 * (the caller's LeadFlow token, email in SUPERADMIN_USERS) — the view travels with the platform login,
 * not this console's owner or an API key. Read-only: it reports, it never drives.
 */
const SUPERADMIN = new Set(String(process.env.SUPERADMIN_USERS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
function superadminGate(req, res, next) {
  // The signed-in console authenticates by COOKIE, and the owner's username IS the SSO email — so a
  // superadmin logged in here is recognised without re-presenting the platform token.
  try {
    const who = accounts.verifyToken(accounts.readCookie(req));
    if (who && SUPERADMIN.has(String(who.username || '').toLowerCase())) { req.superadmin = String(who.username).toLowerCase(); return next(); }
  } catch { /* fall through to the token path */ }
  // A LeadFlow SSO token (the aggregator's server-to-server fan-out, or an external caller).
  try {
    const raw = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim() || (req.body && req.body.token) || req.query.token;
    const claims = sso.verifyLeadflowToken(raw, process.env.LEADFLOW_JWT_SECRET);
    const email = String(claims.email || '').toLowerCase();
    if (email && SUPERADMIN.has(email)) { req.superadmin = email; return next(); }
  } catch { /* not a valid superadmin token */ }
  return res.status(403).json({ error: 'not a superadmin' });
}

app.get('/v1/admin/overview', superadminGate, (_req, res) => {
  const acct = accounts.load();
  const owner = acct ? acct.username : null;
  let sessions = [];
  try { sessions = owner ? pool.listFor(owner) : []; } catch { sessions = []; }
  const wfs = (workflows.all() || []).map((w) => ({ id: w.id, name: w.name, active: !!w.active, autoApprove: !!w.autoApprove, nodes: (w.nodes || []).length, createdAt: w.createdAt, updatedAt: w.updatedAt }));
  const created = (userRoles.all() || []).map((r) => ({ id: r.id, label: r.label, group: r.group || r.site || null, tools: (r.tools || []).length, createdAt: r.createdAt, updatedAt: r.updatedAt }));
  res.json({
    tenant: process.env.TAILSCALE_HOSTNAME || null,
    owner: acct ? { username: acct.username, createdAt: acct.createdAt } : null,
    counts: { sessions: sessions.length, workflows: wfs.length, createdRoles: created.length },
    sessions: sessions.map((s) => ({ profile: s.profile || null, url: s.url, lastUsed: s.lastUsed, createdAt: s.createdAt, expiresAt: s.expiresAt })),
    workflows: wfs,
    roles: created,
    at: new Date().toISOString(),
  });
});

/*
 * THE AGGREGATOR — one call the superadmin dashboard hits, which fans out to every tenant pod's
 * /v1/admin/overview and returns them together. Server-side on purpose: a pod cannot reach another
 * tenant's pod directly (network policy), but it CAN fetch that tenant's PUBLIC ingress, and a
 * server-side fetch also sidesteps cross-origin from the browser. The tenant list is GB_TENANT_URLS
 * (comma-separated base URLs); with none set it reports just this instance, so a single-tenant deploy
 * needs no config. The caller's superadmin SSO token is forwarded to each pod, which re-checks it.
 */
app.get('/v1/admin/tenants-overview', superadminGate, async (req, res) => {
  // Forward whatever the caller presented; if they came in on the console cookie (no token to
  // forward), mint a short-lived superadmin SSO token so the OTHER pods still recognise the caller.
  const mintToken = () => {
    const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const h = b({ alg: 'HS256', typ: 'JWT' }), p = b({ email: req.superadmin, exp: Math.floor(Date.now() / 1000) + 300 });
    return `${h}.${p}.${crypto.createHmac('sha256', process.env.LEADFLOW_JWT_SECRET).update(`${h}.${p}`).digest('base64url')}`;
  };
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim() || (req.query && req.query.token) || mintToken();
  const configured = String(process.env.GB_TENANT_URLS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  const targets = configured.length ? configured : [`http://127.0.0.1:${process.env.PORT || 3000}`];
  const tenants = await Promise.all(targets.map(async (base) => {
    try {
      const r = await fetch(base + '/v1/admin/overview', { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { base, error: `HTTP ${r.status}` };
      return { base, ...(await r.json()) };
    } catch (e) { return { base, error: String(e.message).slice(0, 140) }; }
  }));
  res.json({ tenants, count: tenants.length, at: new Date().toISOString() });
});

/*
 * FORGETTING THE PASSWORD SHOULD NOT REQUIRE AN ADMINISTRATOR.
 *
 * Twice now the account has had to be cleared by hand, over SSH, because there is no recovery: one
 * owner, no email, nothing to send a link to. That is a fine design for a single-owner console and
 * a bad one without a way back in.
 *
 * The API key is the way back in. It already grants everything this console can do — anyone holding
 * it can drive the browser through the API regardless of who owns the console — so letting it clear
 * the account grants no new power, it just stops a forgotten password from needing me.
 */
app.post('/api/auth/reset', (req, res) => {
  const presented = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim() || req.get('x-api-key') || '';
  /* The deployment's own API key only (audit 2026-12-27): a device, connector, machine or minted token resolved
     here too, so a rented GPU worker could clear the owner's account. */
  const resetBy = presented && keys.get(presented);
  if (!resetBy || resetBy.device || resetBy.tokenId) {
    auditLog.record('auth.reset', { outcome: 'refused', actor: resetBy ? auditLog.actorOf(resetBy) : { via: 'none' }, detail: { ip: req.ip } });
    return res.status(401).json({ error: 'this needs the API key — it is in the app\'s environment as API_KEYS' });
  }
  const had = accounts.reset();
  auditLog.record('auth.reset', { actor: auditLog.actorOf(resetBy), detail: { ip: req.ip, had } });
  accounts.clearCookie(res);
  res.json({ reset: had, needsSignup: true });
});

/*
 * THE KEY, SHOWN TO THE OWNER RATHER THAN LOST.
 *
 * The API key was generated at deploy time and handed over in a chat message, which is the one
 * place it can scroll away — the same mistake as a WordPress password mentioned once by an agent.
 * It has never actually been lost (it lives in the deployment's environment), but a credential
 * nobody can find is a credential nobody has. Signed in, you can read it here.
 */
app.get('/api/auth/key', (req, res) => {
  if (!accounts.verifyToken(accounts.readCookie(req))) return res.status(401).json({ error: 'sign in first' });
  res.json({ keys: [...keys.values()].map((k) => ({ key: k.key, plan: k.plan, maxConcurrent: k.maxConcurrent })) });
});

/** A cookie OR a key. Whichever it is, the caller ends up with the same identity attached. */
function authed(req, res, next) {
  const who = accounts.verifyToken(accounts.readCookie(req));
  if (who) {
    const anyKey = [...keys.values()][0];
    /*
     * `console: true` — this is the PERSON who owns the browser, signed in to its own console, not a
     * connected tool holding a key. It matters for what they are allowed to SEE: a caller's identity
     * comes from its key, so LeadFlow's walks are owned by "gb_42c3f" and the owner's console by
     * their username, and listFor(owner) hid the owner's own browser from them — a Maps walk was
     * mid-search while the console said "Nothing running right now".
     */
    req.client = { owner: who.username, console: true, plan: anyKey ? anyKey.plan : 'solo', maxConcurrent: anyKey ? anyKey.maxConcurrent : 1 };
    return next();
  }
  return bearer(req, res, next);
}

/*
 * THE ONLY DOOR A WATCH KEY FITS (see watchKeys.js). A gbw_ key is let through here for one scope on
 * one watcher of mode "sources"; anything else falls to `authed`, which does not know watch keys and
 * refuses them — so a watch key opens these few routes and nothing more.
 */
const watchKeys = require('./watchKeys');
function watchOrAuthed(scope) {
  return (req, res, next) => {
    const presented = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim() || String(req.get('x-api-key') || '').trim();
    if (!watchKeys.isWatchKey(presented)) return authed(req, res, next);
    const rec = watchKeys.verify(presented);
    if (!rec) return res.status(401).json({ error: 'this watch key is not valid (revoked or mistyped)' });
    const wid = req.params.id || rec.watcherId;
    if (!watchKeys.allows(rec, scope, wid)) return res.status(403).json({ error: `this key may only ${rec.scopes.join(', ')} on watcher ${rec.watcherId}` });
    if (scope !== 'egress' && String((require('./watcherFeed').getConfig(wid) || {}).mode) !== 'sources') return res.status(403).json({ error: 'a watch key only reaches a sources watcher' });
    req.client = { owner: 'watch:' + rec.watcherId, watchKey: rec, plan: 'trial', maxConcurrent: 0 };
    return next();
  };
}

/* Settings → API tokens. The signed-in owner only: a key — environment, minted or watch — is refused,
   so a token handed to a script can never mint itself a successor or revoke the owner's others. */
function ownerOnly(req, res, next) {
  if (!isOwner(req.client)) return res.status(403).json({ error: 'only the signed-in owner can manage API tokens, from the console' });
  return next();
}
app.get('/v1/tokens', authed, ownerOnly, (req, res) => res.json({ tokens: apiTokens.list() }));
app.post('/v1/tokens', authed, ownerOnly, (req, res) => {
  try { const t = apiTokens.mint((req.body || {}).name, { expiresInDays: (req.body || {}).expiresInDays }); audit(req, 'token.mint', { target: t.tokenId, detail: { name: t.name, expiresAt: t.expiresAt || 0 } }); res.json(t); }
  catch (e) { res.status(500).json({ error: 'could not store the token: ' + e.message }); }
});
app.delete('/v1/tokens/:id', authed, ownerOnly, (req, res) => {
  const ok = apiTokens.revoke(String(req.params.id));
  if (!ok) return res.status(404).json({ error: 'no such token' });
  audit(req, 'token.revoke', { target: String(req.params.id) });
  res.json({ revoked: true });
});

/*
 * THE AUDIT LOG, READ (audit 2026-12-27). The owner only: what was done, by whom (console, device, connector,
 * machine, token, key), and whether the chain still verifies. `last` is the newest hash; keeping it somewhere else
 * is what makes a rewrite of the whole chain detectable.
 */
app.get('/v1/audit', authed, (req, res) => {
  if (!isOwner(req.client)) return res.status(403).json({ error: 'only the signed-in owner can read the audit log' });
  res.json({ verify: auditLog.verify(), entries: auditLog.list({ limit: req.query.limit, action: String(req.query.action || '') }) });
});

app.use('/v1/sessions', authed);
// An idle-closed session reopens on its next call, same id, same profile and page (sessionRevive.js).
// A device session comes back only on its own device, and only while that device is online (deviceHub is set up below; read at call time).
app.use('/v1/sessions/:id', require('./sessionRevive').makeReviver({ pool, log,
  deviceOnline: (ring) => deviceHub.deviceList().some((d) => d.deviceId === ring.deviceId && d.online) }));

// ── Sessions ────────────────────────────────────────────────────────────────────────────
/*
 * WHAT YOU ARE HOLDING. Added the first time the limit was hit for real: the answer was a bare
 * "at its session limit" with no way to see the session causing it or to get rid of it, which is
 * a dead end rather than a limit. A cap is only reasonable if the thing it caps is visible.
 */
/*
 * WHAT IS HOLDING THIS BROWSER, IN WORDS.
 *
 * The console lists every session, and until now each was a session id, a url and an owner — and
 * the owner is the same eight characters for every organ, because the platform mints ONE key that
 * the master, Herald and LeadFlow all share. So "who is using my browser" was unanswerable from the
 * screen, and "can I close it" was worse: the owner watched a Google login sit on a sign-in page for
 * twenty minutes, unable to sign in, because the session belonged to a key rather than to them.
 *
 * A session's real identity is the JOB in it. A role reads as what it is — reach.search is Search
 * Console, learn.shot is a picture for an answer page — and the job's own status says whether it is
 * working or finished and merely holding the door shut.
 */
function heldBy(sessionId) {
  try {
    const j = (jobs.jobs ? [...jobs.jobs.values()] : []).filter((x) => x && x.sessionId === sessionId);
    if (!j.length) return null;
    /* The live one if there is one, otherwise the most recent — a finished job still holding a
       session is exactly the thing worth seeing, so it is never hidden. */
    const live = j.find((x) => x.status === 'running') || j.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
    return { jobId: live.id, role: live.role || 'general', status: live.status, goal: String(live.goal || '').slice(0, 120) };
  } catch { return null; }
}

app.get('/v1/sessions', (req, res) => {
  /* The console sees every session on the install — it is one browser with one owner, and a session
     a connected tool opened is still theirs. A key sees only what it opened. */
  const list = (req.client.console ? pool.listAll() : pool.listFor(req.client.owner))
    .map((s) => ({ ...s, job: heldBy(s.sessionId), yours: s.owner === req.client.owner }));
  res.json({
    sessions: list,
    maxConcurrent: req.client.maxConcurrent, plan: req.client.plan,
  });
});

/** Close everything this caller holds — the way out of a session they lost track of. */
app.delete('/v1/sessions', async (req, res) => {
  const closed = await pool.closeAllFor(req.client.owner);
  res.json({ closed });
});

app.post('/v1/sessions', async (req, res) => {
  try {
    /*
     * `reuse` turns the common case into one call: a client that just wants A session, rather than
     * specifically a NEW one, gets the one it already has instead of an error it has to understand.
     */
    if (req.body && req.body.reuse) {
      /*
       * A profile names WHICH session. `reuse` with a profile used to hand back the caller's first
       * session whatever profile it was on, so a job meant for the reddit login landed in a
       * signed-out browser already mid-conversation and was refused — the caller then waited for a
       * session that was never going to be the one it asked for. Only a session ON that profile is
       * "the one it already has"; otherwise fall through and open one there.
       */
      const mine = pool.listFor(req.client.owner);
      const want = req.body.profile ? profiles.safeName(req.body.profile) : null;   // sessions carry the safe name
      const existing = want ? mine.find((s) => s.profile === want) : mine[0];
      if (existing) return res.json({ ...existing, plan: req.client.plan, reused: true });
    }
    /*
     * A PRESET SETS ITSELF UP. Its settings are written BEFORE the browser starts, because that is
     * the only moment they can take effect — the timezone, the proxy and the operating system it
     * presents as are all fixed when the context is created, and a profile configured afterwards
     * looks configured and behaves as though it were not.
     */
    const preset = req.body && req.body.preset ? sites.get(req.body.preset) : null;
    let profileName = req.body && req.body.profile ? String(req.body.profile) : null;
    if (preset) {
      /*
       * WHICH BROWSER A SIGN-IN OPENS, in the order that cannot lose a login:
       *
       *  1. A PIN. Some sites only sign in THROUGH another site, so the login is in that site's
       *     profile whatever the policy says. Indie Hackers goes through Google, and tried in both it
       *     works in the google profile and not in the shared one.
       *  2. THE PROFILE THAT ALREADY HOLDS THIS LOGIN. If the owner has signed in to this site
       *     somewhere, that is where the session belongs — Reddit and Hacker News each live in their
       *     own profile here. Sending them to the shared browser would open one signed out of the
       *     very site being opened, and quietly ask for the login to be made a second time.
       *  3. THE ONE BROWSER, where the install is set up as a single jar signed into everything
       *     (`singleBrowser`). This is the right home for a site nobody has signed into yet: it puts
       *     the new login beside the others instead of minting another empty profile.
       *  4. Its own profile, for a multi-profile install.
       *
       * Only case 4 creates and labels a profile. Writing a site label onto a browser that already
       * holds other logins would hide them from every role that matches on that label — a silent
       * break of working logins, to set up one more.
       */
      const single = settingsStore.read();
      const oneBrowser = single.singleBrowser ? (single.browserProfile || 'facebook') : null;
      const pinned = sites.pinnedProfile(req.body.preset);
      const served = pinned ? null : sites.servedProfile(req.body.preset, pool.listProfilesDetailed());
      profileName = pinned || served || oneBrowser || sites.profileNameFor(req.body.preset);
      if (!pinned && !served && !oneBrowser && !sites.borrowsProfile(req.body.preset)) {
        profiles.write(profileName, { site: preset.site, ...preset.defaults });
        log.info(`[preset] ${profileName} set up for ${preset.site}`);
      } else {
        log.info(`[preset] ${req.body.preset} opens in the existing "${profileName}" browser (its sign-in lives there)`);
      }
    }

    const place = placeSession(req, profileName); if (place.refusal) return res.status(409).json(place.refusal);

    const s = await pool.createSession({
      owner: req.client.owner, maxConcurrent: req.client.maxConcurrent,
      reserved: !!req.client.console,   // the owner is never refused for the session limit — see pool.createSession
      profile: profileName,
      takeover: !!(req.body && req.body.takeover),
    });
    const live = pool.get(s.sessionId);
    if (live && place.where === 'cluster') live.stayOnCluster = true;
    // keepMinutes: the caller knows it needs this session long and untouched (a Colab run held open in a tab)
    if (live && req.body && Number(req.body.keepMinutes) > 0) Object.assign(s, pool.keep(s.sessionId, Number(req.body.keepMinutes) * 60000));
    if (live && place.device) { sessionRing.attach(live, ringOwners(req), { device: place.device }); s.onDevice = place.device.name; }
    // Opened where a person setting up a login actually wants to be, rather than on a home page
    // that will redirect them somewhere else first.
    if (preset) s.startUrl = preset.start;
    /* The Platforms tab's "last used" comes from here: a session opening on a profile IS the moment
       a platform was worked. Best-effort — a registry that will not write must never fail a login. */
    try {
      const p = String(profileName || '').toLowerCase();
      if (p) for (const r of platforms.list()) {
        if (r.loginProfile === p || (r.profiles || []).includes(p)) platforms.note(r.key, { used: true });
      }
    } catch { /* the session is what matters */ }
    res.status(201).json({ ...s, plan: req.client.plan, reused: false });
  } catch (e) {
    // Hand back the way out with the refusal, so the caller never has to guess.
    if (e.status === 409 || e.status === 503) {
      const mine = pool.listFor(req.client.owner);
      if (e.retryAfter) res.set('Retry-After', String(e.retryAfter));
      return res.status(e.status).json({
        error: e.message,
        // Hand back what the client needs to offer a way out, rather than only what went wrong.
        ...(e.canTakeover ? { canTakeover: true, blockedBy: e.blockedBy, profile: e.profile } : {}),
        yourSessions: mine,
        /* A refusal can know its own way out better than this handler can. The tailnet refusal
           arrives here as a 409 and would otherwise be told to "retry shortly", which is not the
           problem and would send somebody round the loop until they gave up. */
        hint: e.hint
          ? e.hint
          : e.canTakeover
          ? 'That session is yours — POST again with {"takeover":true} to close it and open here.'
          : mine.length
          ? 'You already have a session — POST with {"reuse":true} to take it, or DELETE /v1/sessions to drop it.'
          : 'Someone else is using this worker. Retry shortly.',
      });
    }
    fail(res, e);
  }
});

/*
 * SMOKE — open a page as a stranger would, watch it for a few seconds, say what the browser saw,
 * and give the browser straight back.
 *
 * THE RUN THAT MADE THIS NECESSARY is the same one behind diagnostics.js, one layer earlier. A build
 * declared itself finished on "HTTP 200 on / and /api/health" — which a completely broken
 * single-page app returns all day, because the server is fine and the app is not. The app that
 * passed that check bounced from its landing page to /login and back, forever. Nobody could read a
 * word of it or click anything. It was handed to QA anyway, and the failure was finally found by a
 * person opening the URL — after a full QA run and a 1.37M-token fix attempt had been spent.
 *
 * This is NOT an agent: no model, no tools, no step budget, no conversation, no cost. It opens an
 * EPHEMERAL, ANONYMOUS session — deliberately, because that is precisely the visitor who was broken
 * and the one nobody was checking for — waits long enough for a client-rendered app to settle and
 * for a redirect loop to reveal itself, reads the diagnostics buffers, and CLOSES. Seconds, not
 * minutes.
 *
 * It answers ONE question: can a stranger who has never been here begin at all? Not "does the
 * product work" — that stays QA's job, and this exists so QA's expensive runs get spent on real
 * bugs instead of rediscovering that the front door is nailed shut.
 */
app.post('/v1/smoke', async (req, res) => {
  const url = String((req.body && req.body.url) || '').trim();
  const settle = Math.min(20000, Math.max(1500, Number(req.body && req.body.settleMs) || 6000));
  let sessionId = null;
  try {
    // The same guard every navigation goes through. A URL arriving in a request body is exactly the
    // shape an SSRF takes, and "it is only a health check" is how that gets waved through.
    await assertPublicUrl(url);

    /*
     * Its OWN owner lane, on purpose. The caller may well be holding a session already — QA mid-run,
     * a login half-finished — and a check that seizes or is refused by that session is worse than no
     * check. Suffixing the owner gives smoke a private per-caller slot: never in contention with the
     * caller's real work, and still only one smoke at a time.
     */
    const s = await pool.createSession({ owner: `${req.client.owner}:smoke`, maxConcurrent: 1 });
    sessionId = s.sessionId;
    const session = pool.get(sessionId);
    const page = session.page;

    let loadError = null;
    try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }); }
    catch (e) { loadError = String(e.message || e).slice(0, 300); }

    // Then sit still and WATCH. A redirect loop does not exist in a snapshot — it only exists over
    // time — and a client-rendered app needs a moment before "nothing to click" means anything.
    await new Promise((r) => setTimeout(r, settle));

    // null, not 0: these stay UNMEASURED unless the page actually answers, because a page that
    // refuses the question must not be reported as an empty one.
    let title = '', textLength = null, clickable = null, finalUrl = url;
    try {
      finalUrl = page.url();
      title = await page.title();
      const probe = await page.evaluate(() => ({
        len: ((document.body && document.body.innerText) || '').trim().length,
        clickable: document.querySelectorAll('a[href],button,input,select,textarea,[role="button"]').length,
      }));
      textLength = probe.len; clickable = probe.clickable;
    } catch { /* a page that will not answer a question is itself the finding */ }

    const d = diagnostics.dump(session);

    // The bar, and the reasoning behind it, live with the perception they read (diagnostics.js).
    const problems = diagnostics.smokeVerdict({ loadError, dump: d, textLength, clickable, settleMs: settle });
    // Say WHOSE fault it is, because the caller acts on that: a certificate or a route is not
    // something an application rebuild can repair, and a gate that cannot tell would spend build
    // after build on one.
    const platformFault = diagnostics.platformFaultOf(loadError);

    res.json({
      ok: problems.length === 0,
      url, finalUrl, title, textLength, clickable,
      problems, platformFault,
      // The narrative and the raw buffers both: the first is what a person reads, the second is what
      // a fixer needs in order to work on evidence instead of on a description of evidence.
      summary: d.summary,
      diagnostics: d,
    });
  } catch (e) {
    fail(res, e);
  } finally {
    /*
     * ALWAYS hand the browser back. This is the whole bargain — a check cheap enough to run on every
     * build only stays cheap if it cannot leak a session, including when it throws.
     */
    if (sessionId) { try { await pool.close(sessionId, 'smoke check finished'); } catch { /* already gone */ } }
  }
});

/*
 * DOM PROBE — a diagnostic for "the reader sees 0 things to click on a page that clearly has controls".
 * Opens the given LOGGED-IN profile (so it sees the real app, not a login wall), navigates, and dumps,
 * per frame, the signal breakdown the inspector keys on plus a sample of labelled elements it did NOT
 * match — which is exactly what tells whether a control is a custom element, in a cross-origin frame,
 * or carries no detectable signal. Read-only; hands the session back untouched (does not close it).
 */
const DOM_DUMP = () => {
  const cs = (e) => { try { return getComputedStyle(e); } catch { return {}; } };
  const q = (sel) => { try { return document.querySelectorAll(sel).length; } catch { return -1; } };
  const label = (e) => ((e.getAttribute && e.getAttribute('aria-label')) || e.textContent || '').trim().replace(/\s+/g, ' ');
  const NATIVE = 'button,a[href],input,textarea,select,[role],[onclick]';
  const els = [...document.querySelectorAll('*')];
  const texted = els.filter((e) => { const t = label(e); if (!t || t.length > 50) return false; const r = e.getBoundingClientRect(); return r.width >= 8 && r.height >= 8; });
  const unmatched = texted.filter((e) => { try { return !e.matches(NATIVE); } catch { return false; } }).slice(0, 30).map((e) => ({
    tag: e.tagName.toLowerCase(), role: e.getAttribute('role') || null, ti: e.getAttribute('tabindex') || null,
    js: e.getAttribute('jsaction') ? 1 : 0, cur: (cs(e).cursor || '').slice(0, 10),
    cls: (typeof e.className === 'string' ? e.className : '').slice(0, 40), text: label(e).slice(0, 28),
  }));
  return {
    total: els.length, bodyText: ((document.body && document.body.innerText) || '').trim().length,
    native: q(NATIVE), button: q('button'), roleBtn: q('[role="button"]'), jsaction: q('[jsaction]'), tabindex0: q('[tabindex="0"]'), pointerSample: els.filter((e) => cs(e).cursor === 'pointer').length,
    customTags: [...new Set(els.filter((e) => e.tagName.includes('-')).map((e) => e.tagName.toLowerCase()))].slice(0, 25),
    unmatched,
  };
};
app.post('/v1/debug/inspect', authed, async (req, res) => {
  try {
    const profile = profiles.safeName(String((req.body && req.body.profile) || ''));
    const url = String((req.body && req.body.url) || '').trim();
    if (!profile) return res.status(400).json({ error: 'profile required' });
    if (url) await assertPublicUrl(url);
    const owner = req.client.owner, cap = Number(process.env.MAX_CONTEXTS) || 8;
    let s = pool.listFor(owner).find((x) => x.profile === profile);
    s = s ? pool.get(s.sessionId) : pool.get((await pool.createSession({ owner, maxConcurrent: cap, profile, takeover: true })).sessionId);
    const page = s.page;
    if (url) { try { await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }); } catch (e) { /* report what loaded anyway */ } }
    await new Promise((r) => setTimeout(r, Number(req.body && req.body.settleMs) || 5000));
    const frames = [];
    for (const f of page.frames()) {
      const info = { url: String(f.url()).slice(0, 120) };
      try { info.dump = await f.evaluate(DOM_DUMP); } catch (e) { info.blocked = String(e.message || e).slice(0, 90); }
      frames.push(info);
    }
    res.json({ profile, finalUrl: page.url(), title: await page.title().catch(() => ''), frameCount: frames.length, frames });
  } catch (e) { fail(res, e); }
});

/*
 * FILES — every generated asset across ALL sessions, so nothing is lost and the owner can actually
 * SEE it. The factory conveyor (voiceover, music, per-scene clips, images, screen recordings) all
 * lands in the cross-session store; this is the window onto it. /v1/files is the metadata list;
 * /v1/files/:id/raw streams the bytes so an <img>/<video>/<audio> can show it. The raw route also
 * accepts ?key= so a media element (which cannot send a Bearer header) still authenticates when the
 * console is key-based rather than cookie-based.
 */
function mediaAuth(req, res, next) {
  const qk = req.query.key ? String(req.query.key) : '';
  if (qk && keys.get(qk)) { const k = keys.get(qk); req.client = { owner: '_media', plan: k.plan, maxConcurrent: k.maxConcurrent }; return next(); }
  return authed(req, res, next);
}
/*
 * PUTTING A FILE ON THE SHELF FROM OUTSIDE.
 *
 * The shelf could only be filled from INSIDE a walk — something the agent downloaded or drew. So a
 * brand's real logo, which lives in Crest and never passes through a browser, had no way onto a
 * page: the set-up walk drew a mark or generated one, and a brand whose face is invented per surface
 * is not a brand.
 *
 * This is the same conveyor the walks already use, with a loading door. An organ posts the bytes and
 * gets the id back; the walk that runs next uploads it by that id, exactly as it would one it made
 * itself. Nothing else about the shelf changes.
 */
app.post('/v1/files', authed, express.json({ limit: '12mb' }), (req, res) => {
  const b = req.body || {};
  const raw = String(b.dataUrl || b.bytes || '');
  const m = raw.match(/^data:([a-z0-9.+/-]+);base64,(.+)$/i);
  const mime = String(m ? m[1] : (b.mime || '')).toLowerCase();
  if (!/^image\/|^video\/|^audio\/|^application\/pdf$/.test(mime)) {
    return res.status(400).json({ error: 'send a data URL, or base64 bytes with an image/video/audio/pdf mime' });
  }
  let bytes; try { bytes = Buffer.from(m ? m[2] : raw, 'base64'); } catch { bytes = null; }
  if (!bytes || !bytes.length) return res.status(400).json({ error: 'that did not decode to any bytes' });
  if (bytes.length > 10 * 1024 * 1024) return res.status(413).json({ error: 'that file is over 10 MB' });
  /* `kind` is what upload_image asks for when it is given no id — a picture put here as the profile
     is the one a walk uploads when it is told to use the prepared profile picture. */
  const id = fileAssets.put({ kind: String(b.kind || 'image'), mime, name: b.name || null, source: b.source || 'organ', bytes });
  if (!id) return res.status(500).json({ error: 'the file could not be stored' });
  log.info?.(`[files] ${req.client.owner} put ${Math.round(bytes.length / 1024)} KB (${mime}) on the shelf as ${id}${b.kind ? ` for ${b.kind}` : ''}`);
  res.status(201).json({ id, kind: b.kind || 'image', mime, bytes: bytes.length });
});
app.get('/v1/files', authed, (_req, res) => {
  const files = fileAssets.list().sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  res.json({ files, total: files.length, bytes: files.reduce((n, f) => n + (f.size || 0), 0) });
});
app.get('/v1/files/:id/raw', mediaAuth, (req, res) => {
  const f = fileAssets.get(req.params.id);
  if (!f || !f.bytes) return res.status(404).json({ error: 'no such file' });
  res.set('Content-Type', f.mime || 'application/octet-stream');
  res.set('Cache-Control', 'private, max-age=600');
  res.set('Accept-Ranges', 'bytes');   // lets a <video> seek
  if (req.query.download) res.set('Content-Disposition', `attachment; filename="${String(f.name || f.id).replace(/[^\w.\-]/g, '_')}"`);
  res.send(f.bytes);
});
/* FILE ENGINE: the file as a data: url — the app has no byte channel of its own, so this is how a
   captured file (a video, a PDF, an image) reaches the device's Downloads. Capped at 40 MB. */
app.get('/v1/files/:id/b64', authed, (req, res) => {
  const f = fileAssets.get(req.params.id);
  if (!f || !f.bytes) return res.status(404).json({ error: 'no such file' });
  if (f.bytes.length > 40 * 1024 * 1024) return res.status(413).json({ error: `too large for the app (${Math.round(f.bytes.length / 1048576)} MB) — open it on the desktop`, name: f.name, size: f.bytes.length });
  res.json({ id: f.id, name: f.name, mime: f.mime, kind: f.kind, size: f.bytes.length, data: `data:${f.mime || 'application/octet-stream'};base64,${f.bytes.toString('base64')}` });
});
app.delete('/v1/files/:id', authed, (req, res) => {
  res.json({ removed: fileAssets.remove ? fileAssets.remove(req.params.id) : false });
});


app.get('/v1/sessions/:id', (req, res) => {
  try {
    const s = pool.get(req.params.id);
    res.json({
      sessionId: s.id, url: s.page.url(), createdAt: s.createdAt, lastUsed: s.lastUsed,
      expiresAt: pool.expiresOf(s), ...(s.keepUntil ? { keepUntil: s.keepUntil } : {}),
    });
  } catch (e) { fail(res, e); }
});

/*
 * KEEP A SESSION OPEN (owner 2026-12-07): { minutes } from now, past the 20-minute idle close and the 2-hour
 * lifetime, up to MAX_KEEP_MS (24 h); 0 ends the keep. For work that needs a tab long and untouched, such as a
 * Colab training run. Only the session's owner (or the browser's owner) may keep it.
 */
app.post('/v1/sessions/:id/keep', (req, res) => {
  try {
    const s = pool.get(req.params.id);
    if (s.owner !== req.client.owner && !req.client.console) return res.status(403).json({ error: 'not your session' });
    const minutes = Number(req.body && req.body.minutes);
    if (!Number.isFinite(minutes) || minutes < 0) return res.status(400).json({ error: 'minutes must be a number, 0 or more' });
    res.json(pool.keep(req.params.id, minutes * 60000));
  } catch (e) { fail(res, e); }
});

/*
 * THE PERSON WHOSE BROWSER THIS IS CAN CLOSE ANYTHING IN IT.
 *
 * A key may only close what it opened — that part was always right, and it stays. But the CONSOLE is
 * the signed-in owner of this install, and refusing them was a rule with no one behind it: the
 * owner sat watching a Google login parked on a sign-in page, needing to sign in, unable to take the
 * session because it had been opened by an organ's key. "Not your session" — in their own browser,
 * on their own machine, by a tool they installed.
 *
 * A job left holding a session it has finished with cannot be argued with. The owner can.
 */
app.delete('/v1/sessions/:id', async (req, res) => {
  try {
    const s = pool.get(req.params.id);
    if (s.owner !== req.client.owner && !req.client.console) return res.status(403).json({ error: 'not your session' });
    const by = req.client.console && s.owner !== req.client.owner ? `closed by ${req.client.owner} (the owner of this browser)` : 'closed by client';
    await films.sessionClosed(req.params.id);   // a film of this session is finished as far as it got
    await pool.close(req.params.id, by);
    res.json({ closed: true, by });
  } catch (e) { fail(res, e); }
});

/** A device step that refused (disabled, covered, nothing tapped, not loaded) is an error, not a 200 with words. */
const ringOut = (res, r) => res.status(r && r.error ? 409 : 200).json(r);

/*
 * THE PAGE'S CONSOLE AND FAILED REQUESTS (browser_console), for the account's own apps only — see
 * sessionRing.consoleAllowed for why. On the cluster it is what diagnostics.js already collects.
 */
/*
 * STATUS AND WAITING (2026-11-20, a day on Facebook through the phone). The session waited blind for the
 * owner to solve a check, and after "Plaatsen" had no address of what it posted. /status says where the
 * session is and whether a human check is still up; /wait waits for a text and returns where it is and
 * the link nearest to it (the new post's own address).
 */
app.get('/v1/sessions/:id/status', async (req, res) => {
  try {
    const s = mine(req);
    if (s.ring) return res.json(await sessionRing.status(s));
    const url = s.page.url(); const title = await s.page.title().catch(() => '');
    const sample = await s.page.evaluate(() => (document.body ? document.body.innerText.slice(0, 3000) : '')).catch(() => '');
    res.json({ url, title, ready: 'complete', humanCheck: /captcha|challenge|\/punish/i.test(url) || !!require('./sessionRing').looksWalled({ title, sample }) });
  } catch (e) { fail(res, e); }
});
app.post('/v1/sessions/:id/wait', async (req, res) => {
  try {
    const s = mine(req);
    const text = String((req.body || {}).text || '').trim();
    if (!text) return res.status(400).json({ error: 'give the text to wait for' });
    const ms = Math.max(1000, Math.min(60000, Number((req.body || {}).timeoutMs) || 20000));
    if (s.ring) return ringOut(res, await sessionRing.waitFor(s, text, ms));
    const code = require('./ringPage').waitTextJs(text);
    const until = Date.now() + ms; let r = null;
    do {
      r = await s.page.evaluate(code).catch(() => null);
      if (r && r.found) return res.json({ found: true, url: r.url, ...(r.link ? { link: r.link } : {}), ...(r.near ? { near: r.near } : {}) });
      await new Promise((ok) => setTimeout(ok, 1000));
    } while (Date.now() < until);
    res.status(409).json({ found: false, url: s.page.url(), error: `"${text.slice(0, 80)}" did not appear on the page within ${Math.round(ms / 1000)} s` });
  } catch (e) { fail(res, e); }
});

app.get('/v1/sessions/:id/console', async (req, res) => {
  try {
    const s = mine(req);
    const since = Number(req.query.since) || 0;
    if (s.ring) return ringOut(res, await sessionRing.console(s, { since }));
    const url = s.page ? s.page.url() : '';
    const { consoleAllowed, consoleRefusal } = require('./sessionRing');
    if (!consoleAllowed(url)) return res.status(409).json({ error: consoleRefusal(url) });
    const d = diagnostics.dump(s);
    res.json({ url, console: d.console, errors: d.errors, failedRequests: d.network, navigations: d.navigations, loop: d.loop, summary: d.summary });
  } catch (e) { fail(res, e); }
});

/** A session belongs to the key that opened it — checked on every call, not just on close. */
function mine(req) {
  const s = pool.get(req.params.id);
  if (s.owner !== req.client.owner) throw Object.assign(new Error('not your session'), { status: 403 });
  return s;
}

app.get('/v1/sessions/:id/product', async (req, res) => {
  try {
    const s = mine(req);
    if (s.ring) return res.json(await sessionRing.product(s));
    res.json(await require('./productExtract').extractProduct(s.page));
  } catch (e) { fail(res, e); }
});

/*
 * THE PICTURES ON A PAGE, ONE OF THEM KEPT, AND A KEPT FILE PUT INTO AN UPLOAD BUTTON.
 *
 * An agent that found the right picture — a supplier's product photo, an image it just made in Google
 * Flow — had no way to take it anywhere: a screenshot is the page, not the picture, and a signed-in or
 * blob: image has no address anyone else can load (LunaGrow, 2026-10-31: the Flow image could not
 * reach the shop). A picture is read THROUGH THE SESSION — its cookies for an http(s) address, the
 * page itself for blob: and data: — and kept on the file shelf, where browser_upload_file and a
 * shop's import_image pick it up by id.
 */
const { keepFile, fileNameFor } = require('./keepFile');   // any file up to 64 MB (a picture up to 10 MB); see keepFile.js
/* The pictures worth naming, biggest first, numbered — the same order every call, so a number from
   browser_images still names the same picture when it is saved. Icons and tracking pixels are left out. */
function pageImages(page) {
  return page.evaluate(() => {
    const seen = new Set(); const out = [];
    document.querySelectorAll('img').forEach((img, dom) => {
      const src = img.currentSrc || img.src; const w = img.naturalWidth; const h = img.naturalHeight;
      if (!src || seen.has(src) || w < 64 || h < 64) return;
      seen.add(src);
      const r = img.getBoundingClientRect();
      out.push({ src, alt: String(img.alt || '').slice(0, 160), width: w, height: h, visible: r.width > 0 && r.height > 0, dom });
    });
    out.sort((a, b) => (b.width * b.height) - (a.width * a.height) || a.dom - b.dom);
    return out.map(({ dom, ...i }, n) => ({ image: n + 1, ...i }));
  });
}
app.get('/v1/sessions/:id/images', async (req, res) => {
  try {
    const s = mine(req);
    if (s.ring) return res.json(await sessionRing.images(s));
    const images = (await pageImages(s.page)).slice(0, 60)
      .map((i) => ({ ...i, src: /^data:/i.test(i.src) ? 'data: (inline picture — save it by its number)' : i.src.slice(0, 600) }));
    res.json({ url: s.page.url(), images, hint: 'browser_save_image with image=<number> keeps one and returns its fileId' });
  } catch (e) { fail(res, e); }
});
app.post('/v1/sessions/:id/save-image', async (req, res) => {
  try {
    const s = mine(req);
    const { image, src: asked } = req.body || {};
    let src = asked ? String(asked) : null;
    let referer = s.ring ? '' : s.page.url();
    if (!src) {
      // On a device the page lists its pictures itself; one that lives only in the page comes back whole.
      const found = s.ring ? await sessionRing.imageSource(s, image) : (await pageImages(s.page)).find((i) => i.image === Number(image));
      if (!found) return res.status(404).json({ error: 'no such picture on this page — call browser_images for the numbers' });
      src = found.src;
      if (found.referer) referer = found.referer;
    }
    let bytes = null; let mime = ''; let disposition = '';
    if (s.ring && /^https?:\/\//i.test(src)) {
      /* A device's picture is fetched from here, as the page's own request would ask for it. A site that
         answers only the device's connection says so in the error. */
      await assertPublicUrl(src);
      const r = await fetch(src, { headers: { ...(referer ? { referer } : {}), 'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36', accept: 'image/avif,image/webp,image/*,*/*;q=0.8' }, signal: AbortSignal.timeout(60000), redirect: 'follow' });
      if (!r.ok) return res.status(502).json({ error: `the file answered ${r.status} to the server (the site may give it only to the device)` });
      bytes = Buffer.from(await r.arrayBuffer()); mime = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      disposition = String(r.headers.get('content-disposition') || '');
    } else if (s.ring && /^data:/i.test(src)) {
      const m = /^data:([^;,]*)(;base64)?,(.*)$/is.exec(src);
      if (!m) return res.status(400).json({ error: 'that inline picture could not be read' });
      bytes = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8'); mime = String(m[1] || '').toLowerCase();
    } else if (s.ring) {
      return res.status(409).json({ error: 'that picture exists only inside the page on the device (a blob: address); take browser_screenshot instead' });
    } else if (/^https?:\/\//i.test(src)) {
      await assertPublicUrl(src);
      const r = await s.page.context().request.get(src, { timeout: 60000, headers: { referer: s.page.url() } });
      if (!r.ok()) return res.status(502).json({ error: `the file answered ${r.status()}` });
      bytes = await r.body(); mime = String(r.headers()['content-type'] || '').split(';')[0].trim().toLowerCase();
      disposition = String(r.headers()['content-disposition'] || '');
    } else if (/^(blob|data):/i.test(src)) {
      const got = await s.page.evaluate(async (u) => {
        const blob = await (await fetch(u)).blob();
        const data = await new Promise((resolve) => { const fr = new FileReader(); fr.onloadend = () => resolve(String(fr.result).split(',')[1] || ''); fr.readAsDataURL(blob); });
        return { data, type: blob.type };
      }, src);
      bytes = Buffer.from(got.data || '', 'base64'); mime = String(got.type || '').toLowerCase();
    } else return res.status(400).json({ error: 'src must be an http(s), blob: or data: address' });
    if (!bytes || !bytes.length) return res.status(502).json({ error: 'the file came back empty' });
    /* the file keeps its own name (wonkwink-train.ipynb, report.pdf): an upload button passes it on to the site */
    const name = fileNameFor({ asked: req.body?.name, disposition, src: /^https?:/i.test(src) ? src : '' });
    const kept0 = keepFile(bytes, mime, { name });
    if (kept0.error) return res.status(kept0.status).json({ error: kept0.error });
    mime = kept0.mime;
    const fileId = fileAssets.put({ kind: kept0.kind, mime, name, source: 'browser', bytes });
    if (!fileId) return res.status(500).json({ error: 'the file could not be stored' });
    const kept = fileAssets.get(fileId);
    res.json({ fileId, kind: kept0.kind, name: kept?.name || name, mime, bytes: bytes.length, width: kept?.width || null, height: kept?.height || null, from: /^https?:/i.test(src) ? src.slice(0, 600) : src.slice(0, 5) });
  } catch (e) { fail(res, e); }
});
app.post('/v1/sessions/:id/upload-file', async (req, res) => {
  try {
    const s = mine(req);
    const { index, fileId } = req.body || {};
    const f = fileAssets.get(String(fileId || ''));
    if (!f || !f.bytes) return res.status(404).json({ error: 'no such file — keep one first with browser_save_file (any file) or browser_save_image' });
    if (s.ring) return ringOut(res, await sessionRing.upload(s, { index, name: f.name || `${f.id}.${f.ext}`, mime: f.mime, bytes: f.bytes }));
    await freshIfMoved(s);
    const target = await bringIntoView(s.page, await clickByIndex(s.page, Number(index), s.lastAnalysis.elements));
    /* The element is a file input or a button that opens one; either way the picker is caught, never shown. */
    const chooser = s.page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
    await s.page.mouse.click(target.x, target.y);
    const picked = (await chooser) || require('./fileChooser').takeFileChooser(s.page);
    require('./fileChooser').takeFileChooser(s.page);
    if (!picked) return res.status(409).json({ error: 'that element did not open a file picker — pick the upload button or file field' });
    await picked.setFiles({ name: f.name || `${f.id}.${f.ext}`, mimeType: f.mime, buffer: f.bytes });
    await s.page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    res.json({ uploaded: { fileId: f.id, name: f.name, bytes: f.size }, into: { index: Number(index), text: target.text }, url: s.page.url() });
  } catch (e) { fail(res, e); }
});

// ── Navigation ──────────────────────────────────────────────────────────────────────────
app.post('/v1/sessions/:id/navigate', async (req, res) => {
  try {
    const s = mine(req);
    const target = String(req.body?.url || '');
    await assertPublicUrl(target);

    /* THE SITE'S LOGIN LIVES ON A DEVICE (2026-11-21): straight there, in the device's profile that holds it, before
       the cluster loads anything. The owner's Facebook is in the phone's "default"; loading it on the cluster first
       showed the same account a datacenter address. Offline: said so, never the cluster instead. */
    if (!s.ring && !s.stayOnCluster && !atScreen(req)) {
      for (const owner of ringOwners(req).filter(Boolean)) {
        const sh = siteOnDevice(owner, target, { busyCheck: false });
        if (sh.device && sessionRing.attach(s, ringOwners(req), { device: sh.device, profile: sh.profile })) {
          return ringOut(res, { ...(await sessionRing.navigate(s, target)), handedOver: true, reason: `the ${sh.site} login lives on ${sh.name} (its "${sh.profile}" profile)` });
        }
        if (sh.waiting) {
          return res.status(409).json({ error: `The ${sh.site} login lives on ${sh.name}, which is offline.`,
            hint: `Open the Ghost Browser app on ${sh.name} (it may stay locked), then navigate again. The cloud is not used for this site: it would show the account a datacenter address.` });
        }
      }
    }
    // Already on a device, or a host that walled the server's address recently: go (straight) there.
    const known = s.stayOnCluster ? '' : sessionRing.knownWall(target);
    const wasOnDevice = !!s.ring;
    if (wasOnDevice || (known && sessionRing.attach(s, ringOwners(req)))) {
      return ringOut(res, { ...(await sessionRing.navigate(s, target)), ...(!wasOnDevice ? { handedOver: true, reason: known } : {}) });
    }

    const r = await s.page.goto(target, { waitUntil: req.body?.waitUntil || 'domcontentloaded', timeout: NAV_TIMEOUT });

    /*
     * RE-CHECK AFTER THE FACT. A public URL that redirects to a private one defeats a check done
     * only before the request, and that is the standard way this class of guard is bypassed. If we
     * have landed somewhere we should not be, the page is emptied before anything can read it.
     */
    const landed = s.page.url();
    if (landed !== target) {
      try { await assertPublicUrl(landed); }
      catch (e) {
        await s.page.goto('about:blank').catch(() => {});
        return res.status(403).json({ error: `redirected to a private address and was stopped (${e.message})` });
      }
    }
    const status = r ? r.status() : null;
    const title = await s.page.title().catch(() => '');
    /*
     * A REFUSAL IS NOT THE PAGE. 403 / 429 / a "verify you are human" page means the site turned the
     * server's datacenter address away — hand the session to a device on a home connection and load
     * it there, rather than reporting the wall as if it were the content.
     */
    const sample = await s.page.evaluate(() => (document.body && document.body.innerText || '').slice(0, 4000)).catch(() => '');
    const wall = sessionRing.looksWalled({ status, title, sample });
    if (wall && !s.stayOnCluster) {
      sessionRing.remember(target, wall);
      if (sessionRing.attach(s, ringOwners(req))) {
        return res.json({ ...(await sessionRing.navigate(s, target)), handedOver: true, reason: wall });
      }
      return res.json({ url: landed, status, title, walled: wall,
        hint: 'No device with a home connection is online for this browser. Open the Ghost Browser app on the phone (or the desktop app) and try again.' });
    }
    /*
     * A SIGN-IN PAGE, AND THE LOGIN IS ON A DEVICE: go there. Only to a device that holds this session's
     * profile — that is where the owner signed in. The cluster copy stays as it is (never signed in for them).
     */
    const signIn = !s.stayOnCluster && !wall && sessionRing.signInPage({ url: landed, title });
    if (signIn) {
      const r = pickDeviceFor(req, { profile: s.profile || 'default' });
      if (r.device && sessionRing.attach(s, ringOwners(req), { device: r.device })) {
        const reason = `${signIn}: this browser's "${s.profile || 'default'}" profile is not signed in there, ${r.device.name} holds the same profile`;
        return res.json({ ...(await sessionRing.navigate(s, target)), handedOver: true, reason });
      }
      return res.json({ url: landed, status, title, signInRequired: signIn,
        hint: `This profile is not signed in here. ${r.reason} The owner signs in once (never you); then try again, or open the session with device "device" or a device name.` });
    }
    res.json({ url: landed, status, title, ...(wall ? { walled: wall, stayedOnCluster: true } : {}) });
  } catch (e) { fail(res, e); }
});

// ── Set-of-Mark: the reason any of this works ───────────────────────────────────────────
app.get('/v1/sessions/:id/analyze', async (req, res) => {
  try {
    const s = mine(req);
    // the screen dataset (screenSet.js): a read page may be kept for the screen model, after the answer went out
    if (s.ring) { res.json(await sessionRing.analyze(s)); screenSet.maybeCapture(s).catch(() => {}); return; }
    res.on('finish', () => { screenSet.maybeCapture(s).catch(() => {}); });
    const analysis = await analyzePage(s.page);
    // Kept so a click by index has something to resolve against, with the url and scroll position
    // it was taken at — a click against a stale analysis is a click in the wrong place.
    s.lastAnalysis = {
      elements: analysis.elements,
      url: analysis.url,
      scrollY: await s.page.evaluate(() => window.scrollY).catch(() => 0),
    };
    const withShot = req.query.screenshot !== 'false';
    // One thing listed once (repeats.js): same text, boxes inside one another. Numbers stay as they were.
    const { collapseRepeats, dropSummaryLines } = require('./repeats');
    const { kept, merged } = collapseRepeats(analysis.elements);
    res.json({
      url: analysis.url, title: analysis.title, elementCount: kept.length,
      elements: kept, summary: dropSummaryLines(analysis.summary, merged),
      ...(merged.length ? { repeatsMerged: merged.length } : {}),
      screenshot: withShot ? analysis.screenshot : null,
    });
  } catch (e) { fail(res, e); }
});

app.post('/v1/sessions/:id/click', async (req, res) => {
  try {
    const s = mine(req);
    const { index, text } = req.body || {};
    if (s.ring) return ringOut(res, await sessionRing.click(s, { index, text }));

    if (text) {
      const el = s.page.getByText(String(text), { exact: false }).first();
      await el.click({ timeout: 10000 });
      return res.json({ clicked: { text }, url: s.page.url() });
    }

    if (!s.lastAnalysis) {
      return res.status(409).json({ error: 'analyze the page before clicking — the numbers come from that' });
    }
    /*
     * If the page moved since the analysis, the numbers refer to a layout that no longer exists.
     * Re-analysing silently is the right answer: the caller asked to click a thing, not to click
     * coordinates, and failing here would just make them do this themselves.
     */
    const scrollY = await s.page.evaluate(() => window.scrollY).catch(() => 0);
    if (s.page.url() !== s.lastAnalysis.url || Math.abs(scrollY - s.lastAnalysis.scrollY) > 40) {
      const fresh = await analyzePage(s.page);
      s.lastAnalysis = { elements: fresh.elements, url: fresh.url, scrollY };
    }
    const target = await bringIntoView(s.page, await clickByIndex(s.page, Number(index), s.lastAnalysis.elements));
    await s.page.mouse.click(target.x, target.y);
    await s.page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    res.json({ clicked: { index: Number(index), text: target.text }, url: s.page.url() });
  } catch (e) { fail(res, e); }
});

// Scroll a target to mid-viewport if it is off-screen, so a coordinate action actually lands on it
// (the same fix the agent uses for long forms). Mutates and returns the target with a usable y.
// in the target's own scrolling pane, its real position read back by id (inspector.js)
const { bringIntoView } = require('./inspector');
// Re-analyse when the page moved since the last look, so an index still names the thing the caller meant.
async function freshIfMoved(s) {
  const scrollY = await s.page.evaluate(() => window.scrollY).catch(() => 0);
  if (!s.lastAnalysis || s.page.url() !== s.lastAnalysis.url || Math.abs(scrollY - s.lastAnalysis.scrollY) > 40) {
    const fresh = await analyzePage(s.page);
    s.lastAnalysis = { elements: fresh.elements, url: fresh.url, scrollY };
  }
}

app.post('/v1/sessions/:id/type', async (req, res) => {
  try {
    const s = mine(req);
    const { index, text = '', submit = false, paste = false, clear = true, commit = true } = req.body || {};
    if (s.ring) return res.json(await sessionRing.type(s, { index, text, submit, commit }));
    if (!s.lastAnalysis) return res.status(409).json({ error: 'analyze the page first' });
    await freshIfMoved(s);
    const target = await bringIntoView(s.page, await clickByIndex(s.page, Number(index), s.lastAnalysis.elements));
    // Focus the field; triple-click selects its own content so a re-type REPLACES rather than appends.
    await s.page.mouse.click(target.x, target.y, clear ? { clickCount: 3 } : {});
    if (paste) {
      // insertText fires the input events a RICH editor (markdown/contenteditable/React) needs, which
      // keyboard.type into a hidden backing textarea does not — this is why a bio/markdown box now fills.
      await s.page.keyboard.press('Control+A').catch(() => {});
      await s.page.keyboard.insertText(String(text));
    } else {
      await s.page.keyboard.type(String(text), { delay: 45 + Math.floor(Math.random() * 55) });
    }
    // The form hears the field was left, so a check on blur runs (ringPage.COMMIT_JS; the cursor stays).
    const committed = commit !== false || submit
      ? await s.page.evaluate(require('./ringPage').COMMIT_JS).catch(() => null) : null;
    if (submit) {
      await s.page.keyboard.press('Enter');
      await s.page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    }
    res.json({ typed: String(text).length, into: target.text, mode: paste ? 'paste' : 'type', url: s.page.url(), ...(typeof committed === 'string' ? { committed } : {}) });
  } catch (e) { fail(res, e); }
});

/*
 * DRIVING IT BY HAND.
 *
 * Set-of-Mark is how the AGENT acts, and it is the right interface for a model. It is the wrong one
 * for a person facing a cookie wall, a captcha or a login: those need "click exactly there", and
 * half the time the thing to click is not in the element list at all — a canvas, an image tile, a
 * custom widget that answers to no role.
 *
 * So the console gets raw input as well: viewport coordinates, keystrokes and scroll, relayed
 * straight to the page. Poor-man's remote desktop, and enough to get through the thing that is
 * blocking the agent — which is the only reason a human is here.
 */
app.post('/v1/sessions/:id/mouse', async (req, res) => {
  try {
    const s = mine(req);
    const x = Number(req.body?.x); const y = Number(req.body?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return res.status(400).json({ error: 'x and y required' });
    // On the owner's device: the app's own tap at that spot of the last screenshot (only a plain click).
    if (s.ring) {
      if ((req.body?.action || 'click') !== 'click') return res.status(400).json({ error: 'on a device only a click can be sent to a spot' });
      return ringOut(res, await sessionRing.clickAt(s, x, y));
    }
    const action = String(req.body?.action || 'click');
    if (action === 'move') await s.page.mouse.move(x, y);
    else if (action === 'dblclick') await s.page.mouse.dblclick(x, y);
    else {
      // Move first, then click. A click with no preceding movement is one of the cheaper automation
      // tells, and it costs nothing to not give it away.
      await s.page.mouse.move(x, y, { steps: 6 });
      await s.page.mouse.click(x, y);
      // Active tab, so the keystrokes that usually follow a click on a field actually arrive.
      await s.page.bringToFront().catch(() => {});
    }
    await s.page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    res.json({ url: s.page.url() });
  } catch (e) { fail(res, e); }
});

/*
 * TYPING, WHICH IS HARDER THAN IT LOOKS IN A HEADLESS BROWSER.
 *
 * Clicking a field focused it — the outline appeared — and then every keystroke went nowhere. In
 * headless Chromium a page that is not the active tab does not receive key events, and a persistent
 * context opens with pages that are not necessarily active, so `keyboard.type` succeeded and typed
 * into nothing at all. Silently: no error, no text.
 *
 * Three things fix it, in order of how often they are the answer:
 *
 *   1. bringToFront() — make the page the active tab before sending keys. Usually enough.
 *   2. Refocus the element the click landed on. A screenshot round-trip takes a second or two, and
 *      pages steal focus back in that time.
 *   3. If the value still has not changed, set it through the DOM with the NATIVE setter and fire
 *      the events a framework listens for. React tracks its own copy of an input's value and
 *      ignores a plain assignment, which is why the naive version of this fallback works
 *      everywhere except the React sites people actually want to automate — Facebook included.
 *
 * And it VERIFIES. The whole reason this was confusing is that typing failed without saying so, so
 * the response now reports what it typed into and whether the field actually changed.
 */
app.post('/v1/sessions/:id/keys', async (req, res) => {
  try {
    const s = mine(req);
    if (s.ring) {
      if (req.body?.key) return ringOut(res, await sessionRing.key(s, req.body.key));
      if (!req.body?.text) return res.status(400).json({ error: 'give key or text' });
      return ringOut(res, await sessionRing.keyText(s, req.body.text));
    }
    await s.page.bringToFront().catch(() => {});

    if (req.body?.key && /^(back|browserback|goback)$/i.test(String(req.body.key))) {   // the phone's Back, here a page back
      await s.page.goBack({ timeout: 10000 }).catch(() => null);
      return res.json({ url: s.page.url(), pressed: req.body.key });
    }
    if (req.body?.key) {
      await s.page.keyboard.press(String(req.body.key));
      await s.page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      return res.json({ url: s.page.url(), pressed: req.body.key });
    }

    const text = String(req.body?.text || '');
    const describe = () => s.page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      return {
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || null,
        name: el.getAttribute('name') || el.getAttribute('aria-label') || el.getAttribute('placeholder') || null,
        value: 'value' in el ? String(el.value || '') : (el.textContent || ''),
      };
    }).catch(() => null);

    const before = await describe();
    if (!before) {
      return res.status(409).json({ error: 'nothing is focused — click the field on the page first' });
    }

    await s.page.keyboard.type(text, { delay: 45 + Math.floor(Math.random() * 55) });
    let after = await describe();

    // Did anything actually land?
    if (after && after.value === before.value && text) {
      /*
       * The React-safe fallback. Assigning `el.value` directly updates the DOM but not React's
       * internal record of it, so React re-renders the old value straight back and the field looks
       * untouched. Going through the prototype's native setter is what makes React notice.
       */
      const ok = await s.page.evaluate((t) => {
        const el = document.activeElement;
        if (!el) return false;
        const proto = el instanceof HTMLTextAreaElement
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (!setter) { el.textContent = t; return true; }
        setter.call(el, (el.value || '') + t);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, text).catch(() => false);
      if (ok) after = await describe();
    }

    await s.page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    res.json({
      url: s.page.url(),
      into: before.name || `${before.tag}${before.type ? '[' + before.type + ']' : ''}`,
      // Never echo what was typed — this field is very often a password.
      changed: !!(after && after.value !== before.value),
      length: after ? after.value.length : 0,
    });
  } catch (e) { fail(res, e); }
});

app.post('/v1/sessions/:id/scroll', async (req, res) => {
  try {
    const s = mine(req);
    if (s.ring) return res.json(await sessionRing.scroll(s, req.body?.dy));
    await s.page.mouse.wheel(0, Number(req.body?.dy) || 400);
    res.json({ url: s.page.url() });
  } catch (e) { fail(res, e); }
});

/** The profiles that exist on disk — the logins built up so far. */
/*
 * The profiles that exist on disk — the logins built up so far.
 *
 * `authed` was missing, and this names every logged-in identity on the install: bare account names
 * and customer ids to anybody who asked. The console reaches it same-origin with its SSO cookie and
 * `authed` accepts a cookie as readily as a key, so nothing that used it loses access.
 */
app.get('/v1/profiles', authed, (_req, res) => res.json({ profiles: pool.listProfiles() }));

/* ── Managing a login, not just using one ───────────────────────────────────────────────────────
 * Creating, renaming, duplicating and signing out were things only a session could do by accident:
 * a profile appeared the first time one was opened, and the only way to be rid of a bad login was
 * to delete the profile, taking its timezone, its exit and its role with it. Each of these refuses
 * while a session holds the profile — see pool._refuseIfOpen for why that is not a nicety.
 */
app.post('/v1/profiles', authed, (req, res) => {
  try {
    const b = req.body || {};
    const name = pool.createProfile(b.name, profiles.normalize(b));
    res.status(201).json({ created: name, ...profiles.redacted(name) });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

app.post('/v1/profiles/:name/rename', authed, (req, res) => {
  try { res.json({ renamed: pool.renameProfile(req.params.name, (req.body || {}).to) }); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

app.post('/v1/profiles/:name/duplicate', authed, (req, res) => {
  try {
    const name = pool.duplicateProfile(req.params.name, (req.body || {}).to);
    res.status(201).json({ created: name, note: 'settings only — sign into it once by hand' });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

app.post('/v1/profiles/:name/clear-login', authed, (req, res) => {
  try { res.json(pool.clearProfileLogin(req.params.name)); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

/**
 * WHICH AUTOMATIONS ACT THROUGH THIS LOGIN.
 *
 * Read off the flow definitions (nodes[].profile), so the list is the truth rather than a note that
 * can go stale — and so deleting a profile is an informed act instead of a surprise next Tuesday.
 */
app.get('/v1/profiles/:name/automations', authed, (req, res) => {
  try {
    const want = profiles.safeName(req.params.name);
    const out = [];
    for (const wf of (workflows.all() || [])) {
      const steps = ((wf.nodes) || []).filter((n) => n && n.profile === want).length;
      if (steps) out.push({ id: wf.id, name: wf.name || wf.id, steps, active: !!wf.active });
    }
    res.json({ profile: want, automations: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/*
 * WHAT THE BROWSER LEARNED IT CANNOT REACH, and the way to tell it it was wrong.
 *
 * The ring routes a walled site to a phone and refuses to run it on the cluster at all. That is the
 * correct rule and it is also a rule that, applied to a site flagged in error, makes work wait for a
 * device it never needed. So the learned flags are readable, each carries the evidence that produced
 * it, and any one of them can be forgotten.
 */
/*
 * IS THE SURFACE READABLE FROM HERE? Opens the serving profile and asks the SAME detector the
 * console's own sign-in check uses, so there is one answer to this question rather than two.
 *
 * Records rather than returns only, because the router reads the record: this is how a surface that
 * needs a login and does not have one becomes a routing fact instead of a surprise mid-job.
 */
app.post('/v1/site-walls/check', authed, async (req, res) => {
  const key = String((req.body && req.body.surface) || '').toLowerCase().trim();
  const site = sites.get(key);
  if (!site) return res.status(404).json({ error: `no surface called "${key}"` });
  if (!site.needsLogin) return res.status(422).json({ error: `${site.label} works without a login, so there is nothing to check` });
  const prof = profiles.safeName(site.profile || key);
  const url = String(site.start || ('https://' + site.site));
  const owner = req.client.owner;
  let s2 = null;
  try {
    const existing = pool.listFor(owner).find((x) => x.profile === prof);
    if (existing) s2 = pool.get(existing.sessionId);
    if (!s2) { const o = await pool.createSession({ owner, profile: prof, takeover: true }); s2 = pool.get(o.sessionId); }
    await s2.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });

    /*
     * IS THERE A SESSION AT ALL? Asked first, because every other question is meaningless without
     * one and the answer is already in hand.
     *
     * Measured 2026-09-21: the `google` profile held 63 google.com cookies and not one auth cookie,
     * so it was signed out — yet the job drove on into Google's re-auth gauntlet and spent 39
     * minutes walking /signin/challenge/pwd and then /challenge/pk, holding the very profile the
     * owner needed in order to sign in. Search Console reported no access to the property and the
     * dashboard raised a MANUAL ACTION flag invented from its own inability to read the page, which
     * is the phantom penalty this codebase has produced once before.
     *
     * A password or passkey prompt is a WALL and never a step: signing in is the owner's act, by
     * hand, once in the console. So we stop and say so instead of trying.
     */
    let googleNote = '';
    try {
      const chooser = require('./accountChooser');
      const here = String(s2.page.url() || '');
      if (/google\.com/.test(here) || /google\.com/.test(String(url))) {
        let jar = [];
        try { jar = await s2.page.context().cookies(); } catch (e) { jar = []; }
        const st = chooser.googleState(here, jar, String((settingsStore.read() || {}).googleAccountEmail || ''));
        if (st.state === 'signed-out' || st.state === 'challenge') {
          googleNote = st.why;
          log.warn(`[ring] ${site.label}: ${st.state} — ${st.why}`);
          const walls = require('./siteWalls');
          walls.record(site.site, { reason: 'signed-out', evidence: here.slice(0, 200), url: here });
          /* Answers in the route's own shape: this is an Express handler, and a bare `return`
             of an object would leave the caller hanging on a request that never completes. */
          return res.json({ ok: true, surface: key, signedIn: false, reason: st.state, profile: prof,
            proven: true, landed: here, note: st.why });
        }
      }
    } catch (e) { log.warn(`[ring] ${site.label}: google state check failed (${e.message})`); }

    let wall = false;
    try { wall = await s2.page.evaluate(agent.loginWall); } catch (e) { wall = false; }
    /*
     * A LANDING PAGE IS NOT AN ANSWER, so enter the surface before judging.
     *
     * Search Console opens on its own marketing page with a Get-started button, signed in OR out —
     * no login form, not the accounts host, not a /login path. loginWall therefore reported a
     * healthy session for a profile that was signed out, and the landing address cannot stand in
     * for the answer either, because it is the same address in both states.
     *
     * Pressing the entry button resolves it: signed in it opens the console, signed out it
     * redirects to accounts.google.com, which loginWall already recognises. So the surface says how
     * to get in and the detector we already had says what it found.
     */
    let entered = '';
    let sawEntry = false;      // was there an entry control at all?
    let chose = null;          // what happened at an account chooser, if one appeared
    const tried = [];
    if (!wall && Array.isArray(site.enterBy) && site.enterBy.length) {
      for (const label of site.enterBy) {
        /*
         * COUNT BEFORE CLICKING, because "not on the page" and "there but unclickable" are different
         * facts and a click timeout reports both identically. The first is the HEALTHY case — the
         * entry button is gone because we are already inside — and reading it as a failure is what
         * made a signed-in profile report proven:false with three timeouts against a button that no
         * longer exists.
         */
        let n = 0;
        try { n = await s2.page.getByText(String(label), { exact: false }).count(); } catch (e) { n = 0; }
        if (!n) { tried.push(`${label}: not on the page`); continue; }
        sawEntry = true;
        try {
          await s2.page.getByText(String(label), { exact: false }).first().click({ timeout: 8000 });
          entered = label;
          break;
        } catch (e) {
          /*
           * SAY WHY IT DID NOT WORK. The first version swallowed these, so a check that failed to
           * enter reported enteredBy:"" and fell back to judging the landing page — with nothing
           * anywhere to explain it.
           */
          tried.push(`${label}: on the page but ${String((e && e.message) || e).split('\n')[0].slice(0, 100)}`);
        }
      }
      if (!entered) log.warn(`[ring] ${site.label}: could not enter — ${tried.join(' | ') || 'no labels configured'}`);
      if (entered) {
        try { await s2.page.waitForLoadState('domcontentloaded', { timeout: 20000 }); } catch (e) { /* ignore */ }
        try { await s2.page.waitForTimeout(2500); } catch (e) { /* ignore */ }
        /*
         * ANSWER "WHICH ACCOUNT?" BEFORE BELIEVING THE WALL.
         *
         * A profile with two Google accounts lands here on an account chooser, not on the console and
         * not on a sign-in form. The chooser is served from accounts.google.com, so loginWall calls it
         * a wall, the audit records "no access" on the property, and that reads as a Google penalty
         * instead of a question nobody answered. Measured: 31 minutes parked on
         * /v3/signin/accountchooser with zero steps while the owner was signed in the whole time.
         *
         * So resolve it first and judge second. The account is owner-set config and is never guessed:
         * the wrong Google account reads a stranger's console and files the numbers as ours, which is
         * worse than no answer because it looks like data.
         */
        try {
          const chooser = require('./accountChooser');
          if (chooser.isChooser(s2.page.url())) {
            const want = String((settingsStore.read() || {}).googleAccountEmail || '');
            const r = await chooser.choose(s2.page, want, { log });
            chose = r;
            if (!r.picked) log.warn(`[ring] ${site.label}: account chooser unanswered — ${r.why}`);
          }
        } catch (e) { log.warn(`[ring] ${site.label}: account chooser check failed (${e.message})`); }
        try { wall = await s2.page.evaluate(agent.loginWall); } catch (e) { wall = false; }
      }
    }
    let landed = '';
    try { landed = String(s2.page.url() || ''); } catch (e) { landed = ''; }
    const walls = require('./siteWalls');
    if (wall) {
      const rec = walls.record(site.site, {
        reason: 'signed-out',
        why: `${site.label} needs a signed-in session and the "${prof}" profile is signed out`,
        evidence: entered
          ? `pressed "${entered}" at ${url} and landed on ${landed}`
          : `a login wall at ${landed || url}`,
        url,
      });
      let dev = null;
      try { dev = deviceHub.capableDevice(owner, { realIp: true, profile: prof }); } catch (e) { dev = null; }
      log.warn(`[ring] ${site.label}: the "${prof}" profile is signed out — ${dev ? dev.name + ' holds this login' : 'no connected device holds this login'}`);
      return res.json({ ok: true, surface: key, signedIn: false, reason: 'signed-out', profile: prof,
        device: dev ? dev.name : null, landed, enteredBy: entered || '', entryTried: tried, record: rec });
    }
    walls.clean(site.site, { url });
    /*
     * signedIn:true WITH NOTHING ENTERED IS NOT A CLEAN BILL OF HEALTH. It means the detector saw no
     * wall on a page we may never have got past, which for a surface that has an entry button is
     * exactly the case that fooled this check once already. Reported as unproven rather than signed
     * in, so it cannot be read as a verdict it has not earned.
     */
    /*
     * PROVEN MEANS WE GOT PAST THE DOOR, and there are two honest ways to have done that: we pressed
     * the entry control, or there was no entry control to press because we were already inside. Only
     * an entry control that WAS there and would not open leaves the verdict unproven.
     */
    const proven = !!entered || !sawEntry;
    return res.json({ ok: true, surface: key, signedIn: true, proven, profile: prof, reason: '',
      landed, enteredBy: entered || '', entryTried: tried });
  } catch (e) {
    return res.status(502).json({ error: `could not check ${site.label}: ${e.message}` });
  }
});

app.get('/v1/site-walls', authed, (_req, res) => {
  try {
    const walls = require('./siteWalls');
    res.json({ walls: walls.all(), cleanToClear: walls.CLEAN_TO_CLEAR });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/v1/site-walls/:host', authed, (req, res) => {
  try {
    const walls = require('./siteWalls');
    const gone = walls.forget(req.params.host);
    res.json({ ok: true, forgotten: gone, host: String(req.params.host || '') });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/*
 * THE SITES THIS BROWSER KNOWS, and whether a login already exists for each.
 *
 * A profile used to be named by hand and labelled by hand, and the agent finds the right account BY
 * that label — so an unlabelled one is invisible to it: the login exists, the agent says it has
 * none, and neither half looks broken. Getting it wrong was silent. These cannot be typed wrongly
 * because there is nothing to type.
 */
const deviceHub = require('./device-hub').mountDeviceHub(app, authed); // reverse (poll) channel for GB Mobile devices
/*
 * A SESSION THAT HITS A WALL MOVES TO A DEVICE (sessionRing.js). The device is the key's own, or —
 * when the key belongs to an organ or a platform tool — the install's, as long as every online device
 * with a home connection belongs to one person (the same rule organ keys follow for jobs).
 */
const sessionRing = require('./sessionRing').createSessionRing({
  run: (id, spec, timeoutMs) => deviceHub.runCommand(id, spec, timeoutMs),
  // The desktop node first: real Chromium renders heavy shop pages a locked phone's WebView will not.
  pickDevice: (owners) => {
    for (const need of [{ realIp: true, platform: 'desktop' }, { realIp: true }]) {
      for (const o of owners) {
        if (!o) continue;
        try { const d = deviceHub.capableDevice(o, need); if (d) return d; } catch (_) { /* next */ }
      }
    }
    const online = deviceHub.deviceList().filter((d) => d.online && d.caps && d.caps.realIp);
    if (new Set(online.map((d) => d.owner)).size !== 1) return null;
    return online.find((d) => d.caps.platform === 'desktop') || online[0];
  },
  log,
});
/* A closed device session lets go of its page on the device (pool.close, sessionRing.release). */
pool.onDeviceRelease = (s) => sessionRing.release(s);
const ringOwners = (req) => [req && req.client && req.client.owner, consoleOwner()];
/*
 * THE SCREEN DATASET (screenSet.js, owner 2026-12-05: a model that finds a page's controls by sight, because
 * platforms scramble their element names against bots). Every page read may be kept — blurred, controls boxed —
 * and sent to the owner's screens app. Off until screens_setup gives the app's address and key.
 */
const screenSet = require('./screenSet').createScreenSet({ settings: () => settingsStore.read(), ring: sessionRing, log });
// every session's page is watched: a LeadFlow search, an agent run and the owner's own browsing load pages without analyze
pool.onSession = (s) => screenSet.watch(s);
/* COLLECTION WALKS (screenWalks.js): read-only walks through the target platforms, desktop and mobile, in the owner's
   own profile; every step's screen is kept like any other. One at a time; screens_status shows it. */
const screenWalker = require('./screenWalks').createWalker({
  screenSet, log,
  consent: (page) => require('./inspector').dismissConsent(page),
  openSession: async () => {
    const owner = consoleOwner();
    const profile = settingsStore.read().browserProfile || 'default';
    const r = await pool.createSession({ owner, profile, maxConcurrent: 64 });
    const s = pool.get(r.sessionId);
    return { id: r.sessionId, page: s.page, close: () => pool.close(r.sessionId, 'screen walk done') };
  },
  /* The phone that holds the site's login (as the post watcher finds it: watchHome), in the app's invisible window. */
  openDeviceSession: async (site) => {
    const owner = consoleOwner();
    const profile = settingsStore.read().browserProfile || 'default';
    const home = watchHome(owner, profile, site);
    if (home.waiting || home.busy) return { skip: home.reason || 'the phone is busy' };
    if (!home.device) return { skip: 'no phone with a home connection is online' };
    const rs = { id: `walk-${Date.now().toString(36)}`, profile };
    if (!sessionRing.attach(rs, [owner], { device: home.device, profile: home.profile || null })) return { skip: `${home.name || 'the phone'} did not take the session` };
    return { id: rs.id, page: require('./ringPlaywright').ringPage(sessionRing, rs), capture: rs, device: home.name || (home.device && home.device.name) || 'phone', close: async () => {} };
  },
});
app.get('/v1/screens/status', authed, (_req, res) => res.json({ ...screenSet.status(), walk: screenWalker.status(), walks: screenWalker.PLATFORMS }));
app.post('/v1/screens/walk', authed, (req, res) => {
  screenWalker.start(req.body || {}).then((r) => res.json(r)).catch((e) => res.status(e.status || 500).json({ error: e.message }));
});
/* The nightly walk: checked every 10 minutes; settings screenSetWalkNightly / screenSetWalkHour (screens_setup). */
const screenNightly = require('./screenWalks').createNightly({
  settings: () => settingsStore.read(), save: (patch) => settingsStore.write({ ...settingsStore.read(), ...patch }), walker: screenWalker, log,
});
{ const t = setInterval(() => { screenNightly.tick().catch(() => {}); }, 10 * 60 * 1000); if (t.unref) t.unref(); }
app.put('/v1/screens/settings', authed, (req, res) => {
  try {
    const b = req.body || {};
    const patch = {};
    if (typeof b.on === 'boolean') patch.screenSetOn = b.on;
    if (typeof b.url === 'string') patch.screenSetUrl = b.url;
    if (typeof b.key === 'string') patch.screenSetKey = b.key;
    if (b.everySec !== undefined) patch.screenSetEverySec = b.everySec;
    if (typeof b.skipHosts === 'string') patch.screenSetSkipHosts = b.skipHosts;
    if (typeof b.walkNightly === 'boolean') patch.screenSetWalkNightly = b.walkNightly;
    if (b.walkHour !== undefined) patch.screenSetWalkHour = b.walkHour;
    settingsStore.write({ ...settingsStore.read(), ...patch });
    res.json(screenSet.status());
  } catch (e) { res.status(400).json({ error: e.message }); }
});
/* APP CONTROL (appControl.js, 2026-12-02): the owner's phone drives its other Android apps; POST /v1/apps/:op. */
require('./appControl').mountAppControl(app, authed, { deviceHub, owners: (req) => ringOwners(req), log });
/* WAKE CLAUDE (wake.js, 2026-12-03): a notification on the owner's phone wakes the owner's claude.ai routine, by the owner's
   rules; this install's own rules, routines (sealed) and runs live on its volume. /v1/wake/*, events via /v1/device/event. */
try {
  const wakeDir = require('path').join(process.env.PROFILE_DIR || '/profiles', 'wake');
  require('./wake').mountWake(app, authed, { ownerOnly, deviceHub, owners: (req) => ringOwners(req), log, dir: wakeDir, secret: require('./wake').sealSecret(wakeDir) });
} catch (e) { log.warn(`[wake] not started: ${e.message}`); }
/*
 * WHICH DEVICE MAY RUN THIS SESSION: the caller's own online devices with a home connection (or, for an
 * organ or platform-tool key, the install's when they all belong to one person — pickDevice's rule), that
 * hold the profile under some name (deviceProfile.js). `name` picks one of them; else the desktop first.
 * Always returns the reason, so a refusal tells Claude what the owner can do about it.
 */
/*
 * WHERE A NEW SESSION RUNS, CHOSEN BY THE CALLER (browser_open { device }, 2026-11-04). "auto" (the default):
 * the cluster, moving to a device by itself at a wall, a marketplace or a sign-in page whose login a device
 * holds. "cluster": never move. "device": straight to the owner's phone or desktop that holds the profile.
 * Or a device's name from browser_profiles. Decided before the session opens, so a refusal costs nothing.
 */
/* The owner at the console's screen (a live view of the cloud browser), not Claude signed in as the owner over MCP. */
function atScreen(req) { return !!(req.client && req.client.console) && req.get('x-gb-via') !== 'mcp'; }
function placeSession(req, profileName) {
  const where = String((req.body && req.body.device) || 'auto').trim();
  /* "auto" and a login that lives on a device (loginOnDevice, 2026-11-21): straight there, never the cluster first.
     Trying the cluster first meant the same login hit the site from the datacenter and, seconds later, from the
     phone. A device that holds it but is offline is said so; "cluster" still opens it on the cluster on purpose. */
  /* The console (the owner at the screen, a live view of the cloud browser) keeps opening where it always did.
     Claude over MCP signs in AS the owner (console:true) but is not at that screen: it routes like "auto" — the
     owner's goal is no difference between Claude and the owner on the phone. Before 2026-11-21 an MCP open without
     a device fell through below and "auto" was looked up as a device's NAME: "No online device called auto". */
  if (where === 'auto') {
    if (atScreen(req)) return { where };
    for (const owner of ringOwners(req).filter(Boolean)) {
      const home = loginOnDevice(owner, profileName, { starting: false, busyCheck: false });
      if (home.device) return { where, device: home.device, home: true };
      if (home.waiting && home.name) {
        return { where, refusal: { error: `The "${profileName}" login lives on ${home.name}, which is offline.`,
          hint: `Open the Ghost Browser app on ${home.name} (it may stay locked), then try again. Opening it in the cloud instead (device "cluster") uses a copy of the login from the server's address, which sites like Facebook check.` } };
      }
    }
    return { where };
  }
  if (where === 'cluster') return { where };
  const r = pickDeviceFor(req, { name: where === 'device' ? '' : where, profile: profileName || 'default' });
  if (r.device) return { where, device: r.device };
  return { where, refusal: { error: r.reason, devices: r.devices,
    hint: 'Open the Ghost Browser app on that device (or add the profile there), or open the session with device "auto" or "cluster".' } };
}
function pickDeviceFor(req, { name = '', profile = 'default' } = {}) {
  const { deviceProfileFor } = require('./deviceProfile');
  const owners = ringOwners(req).filter(Boolean);
  const all = deviceHub.deviceList().filter((d) => d.online && d.caps && d.caps.realIp);
  let mine = all.filter((d) => owners.includes(d.owner));
  if (!mine.length && new Set(all.map((d) => d.owner)).size === 1) mine = all;
  const devices = mine.map((d) => ({ name: d.name, platform: d.caps.platform || '', holdsProfile: !!deviceProfileFor(d.caps, profile) }));
  let pool_ = mine;
  if (name) {
    pool_ = mine.filter((d) => String(d.name).toLowerCase() === name.toLowerCase());
    if (!pool_.length) return { device: null, devices, reason: `No online device called "${name}" (online: ${devices.map((d) => d.name).join(', ') || 'none'}).` };
  }
  const holding = pool_.filter((d) => deviceProfileFor(d.caps, profile));
  if (!holding.length) return { device: null, devices, reason: pool_.length
    ? `${pool_.map((d) => d.name).join(', ')} ${pool_.length > 1 ? 'do' : 'does'} not hold the profile "${profile}".`
    : 'No device of the owner is online with a home connection.' };
  const d = holding.find((x) => x.caps.platform === 'desktop') || holding[0];
  return { device: { deviceId: d.deviceId, name: d.name, caps: d.caps }, devices, reason: `${d.name} holds "${profile}".` };
}

/*
 * WHICH PROFILE, AND WHAT IT HOLDS. A caller (Claude through MCP) picks the profile a site needs, so it has
 * to be able to see them: this install's profiles with what each is for, and the profiles on the owner's
 * online devices (a phone keeps its own logins under the same names; apps before 0.92 used "p_<name>"). "default" is the
 * owner's main profile, signed in with their Google account.
 */
app.get('/v1/browser-profiles', authed, (req, res) => {
  try {
    const here = pool.listProfilesDetailed().map((p) => ({
      name: p.name, role: p.role || '', purpose: p.purpose || p.hint || p.label || '', signedInTo: p.sites || p.signedIn || [],
    }));
    const devices = deviceHub.deviceList().filter((d) => d.online).map((d) => ({
      name: d.name, platform: (d.caps && d.caps.platform) || '', homeConnection: !!(d.caps && d.caps.realIp),
      profiles: ((d.caps && d.caps.profiles) || []).map((n) => String(n).replace(/^p_/, '')),
    }));
    res.json({ default: 'default', note: '"default" is the owner\'s main profile, signed in with their Google account. Pass a profile name to browser_open; marketplaces, walled sites and sign-in pages whose login is on a device move to that device by themselves. A profile a device lists under devices[].profiles can also be opened there directly: browser_open { profile, device: "device" or the device name }.', profiles: here, devices });
  } catch (e) { fail(res, e); }
});
/* DURABLE DEVICE LOGIN: the app signs in ONCE through the SSO handoff (this call rides that cookie), gets a
   durable Bearer token, and from then on reaches the cluster natively with it — no WebView, no per-profile
   sign-in. Only the signed-in owner (the console) may enroll a device; a device token is the owner on their
   phone (console:true), and it is revocable. */
app.post('/v1/device/auth', authed, (req, res) => {
  const owner = req.client && req.client.owner; if (!owner) return res.status(401).json({ error: 'sign in first' });
  const b = req.body || {};
  const rec = deviceTokens.mint(keys, { owner, deviceId: b.deviceId, name: b.name });
  log.info(`[device-token] enrolled "${rec.name}" for ${owner}`);
  audit(req, 'device.enroll', { target: rec.deviceId, detail: { name: rec.name, scope: rec.scope || 'device' } });
  res.json({ ok: true, token: rec.token, deviceId: rec.deviceId, name: rec.name, owner });
});
const mobileAuth = require('./mobileAuth').makeMobileAuth({ mintDevice: (input) => deviceTokens.mint(keys, input) });
app.post('/api/auth/device-code', authed, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(mobileAuth.issue(req.client && req.client.owner, req.body?.challenge)); }
  catch (e) { fail(res, e); }
});
app.post('/api/auth/device-token', (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { const rec = mobileAuth.redeem(req.body); res.json({ ok: true, token: rec.token, owner: rec.owner }); }
  catch (e) { fail(res, e); }
});
app.get('/v1/device/tokens', authed, (req, res) => res.json({ devices: deviceTokens.list(req.client && req.client.owner) }));
app.delete('/v1/device/tokens/:deviceId', authed, (req, res) => {
  const revoked = deviceTokens.revoke(keys, req.client && req.client.owner, req.params.deviceId);
  if (revoked) audit(req, 'device.revoke', { target: String(req.params.deviceId) });
  res.json({ revoked });
});


// --- On-device run journals (S1). A flow executed LOCALLY on a phone/desktop node POSTs its journal
// here over the authed SSO API (no control channel needed), so on-device runs are visible in the shared
// history alongside cluster runs. One JSON file per run on the same /profiles volume. ---
const _devRunsDir = require('path').join(process.env.PROFILE_DIR || '/profiles', 'device-runs');
app.post('/v1/device-runs', authed, (req, res) => {
  try {
    const fs = require('fs'), path = require('path');
    fs.mkdirSync(_devRunsDir, { recursive: true });
    const b = req.body || {};
    const id = String(b.id || (b.flowId || 'run') + '-' + Date.now()).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    const rec = {
      id, deviceId: String(b.deviceId || ''), deviceName: String(b.deviceName || ''), target: String(b.target || ''),
      flowId: String(b.flowId || ''), flowName: String(b.flowName || ''), goal: String(b.goal || '').slice(0, 4000),
      steps: Array.isArray(b.steps) ? b.steps.slice(0, 500) : [], outcome: String(b.outcome || '').slice(0, 400),
      status: String(b.status || 'done'), startedAt: Number(b.startedAt) || Date.now(), endedAt: Number(b.endedAt) || Date.now(),
      owner: (req.client && req.client.owner) || '', savedAt: Date.now(),
    };
    fs.writeFileSync(path.join(_devRunsDir, id + '.json'), JSON.stringify(rec, null, 2), { mode: 0o600 });
    res.json({ ok: true, id });
  } catch (e) { res.status(500).json({ error: String((e && e.message) || e) }); }
});
app.get('/v1/device-runs', authed, (req, res) => {
  try {
    const fs = require('fs'), path = require('path');
    let names = []; try { names = fs.readdirSync(_devRunsDir).filter((f) => f.endsWith('.json')); } catch (e) {}
    const runs = names.map((f) => { try { return JSON.parse(fs.readFileSync(path.join(_devRunsDir, f), 'utf8')); } catch (e) { return null; } })
      .filter(Boolean).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0)).slice(0, 100);
    res.json({ runs });
  } catch (e) { res.status(500).json({ error: String((e && e.message) || e) }); }
});
app.get('/v1/profiles/presets', authed, (_req, res) =>
  // Detailed, so a login labelled for a site counts even when it is called something else.
  res.json({ presets: sites.list(pool.listProfilesDetailed()) }));

/*
 * AUTHOR A SITE AS DATA. sites/index.js ships the sites we know; this lets the owner add one with a
 * login URL and (if any exist) the roles to attach. It MERGES into the preset list above, so the new
 * site opens and configures itself through the exact same path as a shipped preset — nothing
 * downstream changes. This is profiles-as-data, the twin of roles-as-data.
 */
app.post('/v1/profiles/custom', authed, (req, res) => {
  try { res.status(201).json({ site: userSites.create(req.body || {}) }); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

/* Change the roles attached to an authored site — the part most likely to change after it exists. */
app.put('/v1/profiles/custom/:key/roles', authed, (req, res) => {
  const updated = userSites.setRoles(req.params.key, (req.body && req.body.roles) || []);
  if (!updated) return res.status(404).json({ error: 'no such site' });
  res.json({ site: updated });
});

/* Forget an authored site. Its saved login (if any) is left alone — remove that from its card. */
app.delete('/v1/profiles/custom/:key', authed, (req, res) => {
  res.json({ removed: userSites.remove(req.params.key) });
});

/*
 * THE PLATFORM REGISTRY — what a platform IS and how it may be worked, held here because this is
 * where the logins live. Herald and LeadFlow read it instead of each carrying their own copy of the
 * same constants (see src/platforms.js for why that mattered). Every record carries its live login
 * state, so one call answers both "what are the rules here" and "am I even signed in".
 */
app.get('/v1/platforms', authed, (_req, res) => {
  try { res.json({ platforms: platforms.withLogins(pool.listProfilesDetailed()) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

/* Change one platform's rules without a deploy. Unsafe and unknown fields are dropped, not obeyed. */
app.put('/v1/platforms/:key', authed, (req, res) => {
  try { res.json({ platform: platforms.override(req.params.key, req.body || {}) }); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

/* Back to what shipped. */
app.delete('/v1/platforms/:key/override', authed, (req, res) => {
  res.json({ reset: platforms.reset(req.params.key) });
});

/*
 * WHAT HAPPENED HERE. A walk that ran, or a platform that pushed back — Herald already recognises a
 * rate-limit and backs off for hours; recording it here is what lets the Platforms tab say "Reddit
 * asked us to slow down at 14:20" instead of leaving an owner to wonder why nothing is being read.
 */
app.post('/v1/platforms/:key/note', authed, (req, res) => {
  const b = req.body || {};
  const h = platforms.note(req.params.key, { used: !!b.used, refusedWhy: b.refusedWhy || b.why || '' });
  if (!h) return res.status(400).json({ error: 'which platform?' });
  res.json({ noted: h });
});

/*
 * CONNECTORS — external APIs the owner connects as DATA, so a customer's system (their vector DB, CRM,
 * knowledge base) needs no per-customer tool code. A generic tool (knowledge_query/store) resolves a
 * named connector at call time. list() never returns the key; the in-process tool reads it via get().
 */

// ── Red Team Reconnaissance & Security Audit Surface ─────────────────────────────────
/*
 * THE SCOPE (recon/scope.js): a key — a connector's token, a script's, an organ's, the phone app's
 * device login — scans only the account's own apps and domains the owner declared. The owner signed
 * in to the console declares them and scans without the guard. Reading the scope is open to any key;
 * widening it is not, or the guard would be one call away from gone.
 */
const reconScope = require('./recon/scope');
app.get('/v1/recon/scope', authed, (_req, res) => res.json(reconScope.list()));
app.post('/v1/recon/scope', authed, (req, res) => {
  if (!isOwner(req.client)) return res.status(403).json({ error: 'only the signed-in owner can change the recon scope, from the console' });
  try { const declared = reconScope.add((req.body || {}).domain, { note: (req.body || {}).note, by: req.client.owner }); audit(req, 'recon.scope.add', { target: (req.body || {}).domain }); res.json({ declared }); } catch (e) { fail(res, e); }
});
app.delete('/v1/recon/scope', authed, (req, res) => {
  if (!isOwner(req.client)) return res.status(403).json({ error: 'only the signed-in owner can change the recon scope, from the console' });
  const gone = (req.body && req.body.domain) || req.query.domain;
  audit(req, 'recon.scope.remove', { target: gone });
  res.json({ declared: reconScope.remove(gone) });
});

/*
 * CLIENT ENGAGEMENTS (audit-as-a-service, 2026-12-27). Opening one adds its domains to the recon scope, so only the
 * signed-in owner may open or close one — the same gate as the scope itself. Listing and the report are read-only and
 * stay on the authed routes / operator. No test-account credentials are stored (engagement.js).
 */
const engagement = require('./recon/engagement');


/*
 * RECON TRAINING (P1, docs/SECURITY-RECON-MODEL-PLAN.md; 2026-12-27). The dataset is built from the episodes the
 * director records; the vulnerable sandbox generates labelled episodes on localhost only; the policy model trains in
 * this process (tiny, CPU). Collecting and training are owner-only (they generate data and spend CPU); the stats and
 * a full scan of an in-scope target are on the normal authed routes. The sandbox uses the UNGUARDED recon on purpose:
 * its only targets are the localhost servers it just started.
 */
const reconDir = require('./recon/director');
const { sessionLooksAuthed } = require('./recon/authState');
let collectRunning = false, collectLast = null;
app.get('/v1/recon/dataset', authed, (req, res) => res.json({ dataset: recon.datasetStats(), model: recon.reconModelStatus(), collect: { running: collectRunning, last: collectLast } }));
app.post('/v1/recon/collect', authed, (req, res) => {
  if (!isOwner(req.client)) return res.status(403).json({ error: 'only the signed-in owner can run the training sandbox' });
  if (collectRunning) return res.status(409).json({ error: 'a collect run is already going' });
  collectRunning = true;
  audit(req, 'recon.collect.start', {});
  require('./recon/reconSandbox').collect({ recon, director: reconDir, onProgress: (p) => log.info(`[recon-train] sandbox ${p.app}: ${p.status}${p.findings != null ? ' (' + p.findings + ')' : ''}`) })
    .then((r) => { collectLast = { at: new Date().toISOString(), ...r }; log.info(`[recon-train] sandbox done: ${r.apps} apps, ${r.totalFindings} findings`); })
    .catch((e) => { collectLast = { at: new Date().toISOString(), error: String(e && e.message || e).slice(0, 200) }; log.warn(`[recon-train] sandbox failed: ${e.message}`); })
    .finally(() => { collectRunning = false; });
  res.json({ started: true, apps: require('./recon/reconSandbox').APPS.length });
});
app.post('/v1/recon/train', authed, (req, res) => {
  if (!isOwner(req.client)) return res.status(403).json({ error: 'only the signed-in owner can train the recon model' });
  try { const status = recon.trainReconModel(req.body || {}); audit(req, 'recon.train', { detail: { rows: status.rows, modulesTrained: status.modulesTrained } }); res.json({ trained: true, status }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/v1/recon/full', authed, async (req, res) => {
  const body = req.body || {};
  const target = body.target; if (!target) return res.status(400).json({ error: 'target is required' });
  try { reconScope.assertInScope(target, { console: isOwner(req.client) }); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  // Optional: run the crawl SIGNED IN. The owner opens the target in a synced profile on the phone and logs in with a
  // test account; that login is copied here (POST /v1/profiles/:name/cookies) and applied when a session opens on the
  // profile, so the recon session reaches authenticated pages. Read-only still: the sweep never submits a form or
  // changes state — state-changing audits stay listed as needing the owner's go-ahead, never auto-run.
  const profile = body.profile ? require('./profiles').safeName(body.profile) : null;
  // Optional: once verified signed in, also run the state-changing AUTHED modules (session/logout, enumeration,
  // password-reset, uploads, …). Each needs inputs a crawl cannot invent; the owner may supply the test account's
  // email/password. Credentials and the session cookie stay in-process — never logged, never put in a finding.
  const wantAuthedModules = !!body.authedModules;
  const authEmail = String(body.authEmail || '').slice(0, 200).trim();
  const authPassword = String(body.authPassword || '').slice(0, 200);
  try {
    const guardedRecon = require('./recon/scope').guardRecon(require('./recon'));
    let sess = null, authedActive = false, authCtx = null;
    // When a profile is given, open its session eagerly and VERIFY it actually carries a login for the target before
    // claiming the run is signed in — otherwise the report would claim "signed in" for a crawl that ran as a visitor
    // (a profile with only a cosmetic cookie, or a sign-in the owner never completed). A login is a real session cookie:
    // httpOnly, or a name that is plainly a session/auth token — never a language/consent/analytics cookie.
    if (profile) {
      sess = await pool.createSession({ owner: 'recon:full', maxConcurrent: 1, profile, takeover: true });
      try {
        const u = new URL(/^[a-z]+:\/\//i.test(String(target)) ? String(target) : 'https://' + String(target));
        const ctx = pool.get(sess.sessionId).context;
        const cookies = (await ctx.cookies(u.origin)) || [];
        authedActive = sessionLooksAuthed(cookies, u.host);
        if (authedActive && wantAuthedModules) {
          const session = cookies.map((c) => `${c.name}=${c.value}`).join('; ');   // the signed-in cookie header, for the authed modules
          authCtx = { session, creds: (authEmail ? { email: authEmail, password: authPassword } : null) };
        }
      } catch { /* if we cannot read cookies, treat as not verified */ }
    }
    const pageFor = async () => { if (!sess) sess = await pool.createSession({ owner: 'recon:full', maxConcurrent: 1 }); return pool.get(sess.sessionId).page; };
    try {
      const r = await reconDir.run(target, { recon: guardedRecon, pageFor, onStep: () => {}, tag: profile ? { authed: authedActive, authRequested: true, profile } : null, auth: authCtx });
      audit(req, 'recon.full', { target, detail: { ran: r.ranModules, findings: r.findings, chains: r.chains, authed: authedActive, authRequested: !!profile, authedModules: wantAuthedModules && !!authCtx, profile } });
      res.json({ ...r, chat: require('./recon/report').toChat(r, { prompt: String(body.prompt || '').slice(0, 4000) }) });
    }
    finally { if (sess) await pool.close(sess.sessionId, 'recon done').catch(() => {}); }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/v1/engagements', authed, (req, res) => res.json({ engagements: engagement.list() }));
app.post('/v1/engagements', authed, (req, res) => {
  if (!isOwner(req.client)) return res.status(403).json({ error: 'only the signed-in owner can open an engagement, from the console' });
  try { const e = engagement.open(req.body || {}, req.client.owner); audit(req, 'engagement.open', { target: e.id, detail: { client: e.client, domains: e.domains, allowedTests: e.allowedTests } }); res.json(e); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.delete('/v1/engagements/:id', authed, (req, res) => {
  if (!isOwner(req.client)) return res.status(403).json({ error: 'only the signed-in owner can close an engagement, from the console' });
  try { const e = engagement.close(req.params.id); audit(req, 'engagement.close', { target: e.id, detail: { client: e.client } }); res.json(e); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.get('/v1/engagements/:id/report', authed, (req, res) => {
  const eng = engagement.get(req.params.id); if (!eng) return res.status(404).json({ error: 'no such engagement' });
  const report = require('./recon/report').buildReport(req.query.target || (eng.domains[0] ? 'https://' + eng.domains[0] : ''), { engagement: eng });
  res.json({ report, markdown: require('./recon/report').toMarkdown(report) });
});

app.post('/v1/recon/scan', authed, async (req, res) => {
  try {
    const target = req.body?.target || req.query?.target;
    if (!target) return res.status(400).json({ error: 'Target domain or URL is required.' });
    try { await reconScope.assertReachable(target, { console: isOwner(req.client) }); }
    catch (e) { audit(req, 'recon.refused', { outcome: 'refused', target, detail: { why: e.message } }); throw e; }
    const result = await recon.auditTarget(target);
    /* the evidence, tamper-evident: the result's hash is in the chain (auditLog.evidenceHash) */
    audit(req, 'recon.scan', { target, detail: { evidence: auditLog.evidenceHash(result) } });
    // Automatically ingest findings into the persistent Living App Map
    if (recon.ingestAuditData) {
      recon.ingestAuditData(target, result, { source: 'perimeter' });
    }
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

app.get('/v1/recon/app-map', authed, (req, res) => {
  try {
    const target = req.query?.target;
    if (!target) return res.status(400).json({ error: 'Target URL or domain is required.' });
    const map = recon.getTargetWorkspace(target);
    res.json({ appMap: map, sheet: require('./recon/appMapSheet').toSheet(map) });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/v1/recon/app-map', authed, (req, res) => {
  try {
    const { target, watchEnabled, scheduleInterval, title, auditData } = req.body || {};
    if (!target) return res.status(400).json({ error: 'Target URL or domain is required.' });
    let map = recon.getTargetWorkspace(target);
    if (!map) return res.status(404).json({ error: 'Target not found.' });

    if (watchEnabled !== undefined) map.watchEnabled = !!watchEnabled;
    if (scheduleInterval) map.scheduleInterval = scheduleInterval;
    if (title) map.title = title;

    if (auditData) {
      map = recon.ingestAuditData(target, auditData, { source: String((req.body || {}).source || 'manual').slice(0, 40) });
    } else {
      map = recon.saveTargetWorkspace(map);
    }

    res.json({ appMap: map });
  } catch (err) {
    fail(res, err);
  }
});

app.get('/v1/recon/app-maps', authed, (_req, res) => {
  try {
    const apps = recon.listTargetWorkspaces ? recon.listTargetWorkspaces() : [];
    const clusterApps = recon.getDeployedClusterApps ? recon.getDeployedClusterApps() : [];
    res.json({ apps, clusterApps });
  } catch (err) {
    fail(res, err);
  }
});

app.delete('/v1/recon/app-map', authed, (req, res) => {
  try {
    const target = req.query?.target || req.body?.target;
    if (!target) return res.status(400).json({ error: 'Target URL or domain is required.' });
    const ok = recon.deleteTargetWorkspace ? recon.deleteTargetWorkspace(target) : false;
    res.json({ ok, target });
  } catch (err) {
    fail(res, err);
  }
});

app.get('/v1/recon/cluster-apps', authed, (_req, res) => {
  try {
    const clusterApps = recon.getDeployedClusterApps ? recon.getDeployedClusterApps() : [];
    res.json({ clusterApps });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/v1/recon/session-probe', authed, async (req, res) => {
  try {
    const { loginUrl, loginPayload, passwordChangeUrl, passwordChangePayload, protectedUrl } = req.body || {};
    if (!loginUrl || !passwordChangeUrl || !protectedUrl) {
      return res.status(400).json({ error: 'loginUrl, passwordChangeUrl, and protectedUrl are required.' });
    }
    await reconScope.assertReachable([loginUrl, passwordChangeUrl, protectedUrl], { console: isOwner(req.client) });
    const result = await recon.testHttpSessionInvalidation({
      loginUrl,
      loginPayload,
      passwordChangeUrl,
      passwordChangePayload,
      protectedUrl
    });
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

/*
 * COMPLIANCE-APK (compliance.js): the owner's passive compliance scanner, as five tools of this browser
 * (mcp.js lists them only when connected). Connecting takes the app's token, so only the owner signed in
 * to the console may connect or disconnect; the tools themselves work for any key, like the browser tools.
 */
const compliance = require('./compliance').makeCompliance({ connectors, pool, assertPublicUrl, log });
const consoleOnly = (req, res) => isOwner(req.client) ? false : (res.status(403).json({ error: 'only the signed-in owner can connect Compliance-APK, from the console' }), true);
app.get('/v1/compliance/status', authed, (_req, res) => res.json(compliance.status()));
app.post('/v1/compliance/connect', authed, async (req, res) => { if (consoleOnly(req, res)) return; try { res.json(await compliance.connect(req.body || {})); } catch (e) { fail(res, e); } });
app.delete('/v1/compliance/connect', authed, (req, res) => { if (consoleOnly(req, res)) return; res.json(compliance.disconnect()); });
app.post('/v1/compliance/scan', authed, async (req, res) => { try { res.json(await compliance.scanSite(req.body || {})); } catch (e) { fail(res, e); } });
app.post('/v1/compliance/browser-scan', authed, async (req, res) => { try { res.json(await compliance.browserScan(req.body || {}, req.client)); } catch (e) { fail(res, e); } });
app.get('/v1/compliance/companies', authed, async (req, res) => { try { res.json(await compliance.listCompanies(req.query || {})); } catch (e) { fail(res, e); } });
app.get('/v1/compliance/companies/:idOrDomain', authed, async (req, res) => { try { res.json(await compliance.getCompany(req.params.idOrDomain)); } catch (e) { fail(res, e); } });
app.patch('/v1/compliance/companies/:id', authed, async (req, res) => { try { res.json(await compliance.updateCompany({ ...(req.body || {}), id: req.params.id })); } catch (e) { fail(res, e); } });

app.get('/v1/connectors', authed, (_req, res) => res.json({ connectors: connectors.list() }));
app.post('/v1/connectors', authed, (req, res) => {
  try { res.json(connectors.create(req.body || {})); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.delete('/v1/connectors/:key', authed, (req, res) => res.json({ removed: connectors.remove(req.params.key) }));

/* Remove a login and everything in it. Refused while it is open. */
app.delete('/v1/profiles/:name', authed, async (req, res) => {
  try { res.json({ removed: await pool.removeProfile(req.params.name) }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/*
 * HOW A PROFILE PRESENTS ITSELF: where it exits, what time it thinks it is, what language it
 * speaks. Kept per profile because they have to AGREE with each other — the Facebook login was
 * fighting a browser on Amsterdam time arriving from a Finnish datacentre, which is a mismatch no
 * amount of fingerprint patching hides.
 */
/**
 * EVERYTHING THE PROFILES SCREEN SHOWS, IN ONE ANSWER.
 *
 * Without this a client walks N+1 doors for one screen: the profile list, then each profile's
 * settings, then the roles, then the workflows to count what runs where, then the ring to see which
 * device holds which login. Five sources, four of them per-profile, and every client re-deriving
 * the same joins — which is precisely how the phone ended up keeping the role in its OWN
 * preferences and nothing else ever knew about it.
 *
 * `hasLogin` is not "signed in": see profiles.hasLogin. This says a cookie store exists, which is
 * a fact, rather than that the site still accepts it, which nothing here has checked.
 */
app.get('/v1/profiles/overview', authed, (req, res) => {
  try {
    const live = new Set(pool.listAll().map((s) => s.profile).filter(Boolean));
    /* Which device holds which login, read off what the devices themselves advertise. */
    const holders = new Map();
    try {
      for (const d of (deviceHub.deviceList() || [])) {
        if (!d.online) continue;
        for (const p of ((d.caps && d.caps.profiles) || [])) if (!holders.has(p)) holders.set(p, d.name);
      }
    } catch (e) { /* the ring is optional for this screen */ }
    /* Automations counted off the flow definitions (nodes[].profile), so the number is the truth
       rather than a note that can go stale. */
    const counts = new Map();
    try {
      for (const wf of (workflows.all() || [])) {
        const seen = new Set();
        for (const n of ((wf.nodes) || [])) {
          const p = n && n.profile;
          if (!p || seen.has(p)) continue;
          seen.add(p);
          counts.set(p, (counts.get(p) || 0) + 1);
        }
      }
    } catch (e) { /* no flows yet */ }

    const out = pool.listProfilesDetailed().map((p) => {
      const choice = roleChoiceFor(p.name);
      const exit = p.proxy === 'tailscale' ? 'through your tailnet'
        : p.proxy === 'direct' ? 'from this server'
        : (p.proxy && p.proxy.server) ? 'through a proxy you set' : '';
      return {
        name: p.name, site: p.site || '', note: p.note || '', exit,
        hasLogin: profiles.hasLogin(p.name),
        live: live.has(p.name),
        role: choice.role, roleSource: choice.source, missingRole: choice.missing || '',
        suggestedRole: choice.suggested || '',
        device: holders.get(p.name) || holders.get(`p_${p.name}`) || '',
        automations: counts.get(p.name) || 0,
      };
    });
    res.json({ profiles: out, roles: (roles.list() || []).map((r) => r.name) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/v1/profiles/:name/settings', authed, (req, res) => {
  const choice = roleChoiceFor(req.params.name);
  res.json({ ...profiles.redacted(req.params.name), roleChoice: choice, suggestedRole: choice.suggested || null });
});

app.put('/v1/profiles/:name/settings', authed, async (req, res) => {
  try {
    /*
     * A ROLE THAT DOES NOT EXIST IS WORSE THAN NO ROLE.
     *
     * No role means the site match applies and the walk still gets its specialist. A typo'd or
     * renamed id means the profile looks configured, reports a role, and behaves as a generalist —
     * exactly the failure this field exists to end. So it is refused here, with the valid ids, at
     * the only moment a person is looking at the screen they typed it on. '' is allowed: that is
     * how the choice is cleared.
     */
    const want = (req.body || {}).defaultRole;
    if (typeof want === 'string' && want.trim() && !roles.get(want.trim())) {
      return res.status(400).json({ error: `no role called "${want.trim()}"`,
        roles: (roles.list() || []).map((r) => r.name) });
    }
    const saved = profiles.write(req.params.name, req.body || {});
    /*
     * Most of these settings — timezone, locale, the proxy — are fixed when the browser context is
     * created and genuinely cannot change under a running session.
     *
     * The passkey refusal is the exception, and it is the one that matters most in the moment: it
     * is turned on BECAUSE a page is stuck right now. Telling someone to reopen the session is both
     * useless (they come back to the same stuck page) and costly (they are mid-login). So apply it
     * to their open sessions on this profile and reload, and report which ones.
     */
    let applied = [];
    if (saved.blockPasskeys) {
      applied = await pool.applyPasskeyRefusal(req.client.owner, profiles.safeName(req.params.name));
    }
    // Never echo the password back.
    res.json({ ...profiles.redacted(req.params.name), appliedTo: applied.length,
      note: saved.blockPasskeys
        ? (applied.length
            ? `Applied now — reloaded ${applied.length} open session${applied.length > 1 ? 's' : ''}. You stay logged in; only the page reloads.`
            : 'Saved. It applies the next time this profile is opened.')
        : 'Saved. Allowing passkeys again needs a fresh session — an injected refusal cannot be taken back out of a running one.' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

/*
 * ── THE AGENT ───────────────────────────────────────────────────────────────────────────
 *
 * A job is "go and do this in the browser I am already logged into". Everything below is either
 * setting that up, watching it, or answering it when it asks permission.
 *
 * All of it is gated on the console account rather than an API key. A key is a credential that
 * travels in scripts; starting something that will comment under someone's name, and approving what
 * it says, are acts of the person themselves.
 */

/* The specialists a conversation can be given, so a UI never has to know their names. */
/* ── THE TRAINING PIPELINE, AS SOMETHING YOU CAN LOOK AT ──────────────────────────────────────
 *
 * An unattended nightly loop with no surface is indistinguishable from a broken one: the model
 * either improves or it does not, and nobody finds out which for weeks. So three questions and
 * nothing else — what has been collected, what each round did, and what is serving now.
 *
 * The training itself never happens here. This node is the controller and has no CPU to spare; a
 * round runs on whichever connected device says it can train.
 */
const training = require('./training');
const students = require('./students');
const corpusLib = require('./corpus');

app.get('/v1/training/state', authed, async (_req, res) => {
  try {
    const fsx = require('fs');
    const pathx = require('path');
    const base = process.env.PROFILE_DIR || '/profiles';

    /*
     * The corpus is TALLIED, not re-read. There are 2,240 job files and 284 MB of them, and this is
     * a screen somebody leaves open; parsing the lot on every poll would make looking at the
     * pipeline the most expensive thing the node does.
     */
    const corpus = corpusLib.tally({
      dir: jobs.DIR,
      cacheFile: pathx.join(base, 'training', 'corpus-cache.json'),
      /*
       * The same judgement the set builder uses, for every job that ran before verdicts were stored
       * on the job itself — which is nearly all of them. Without it this screen reports an empty
       * corpus over a real one, while the training set built from the same directory counts 1,147
       * gold. It costs one evaluation per job, once, because the answer is then cached.
       */
      judge: (j) => require('./verify').outcomeOf(j, {
        files: () => fileAssets.list(),
        recordings: () => { try { return [...recorder.list()]; } catch (e) { return []; } },
        runs: (id) => workflows.readRun(id),
      }),
    });

    let manifest = null;
    try { manifest = JSON.parse(fsx.readFileSync(pathx.join(base, 'traceset', 'manifest.json'), 'utf8')); }
    catch (e) { manifest = null; }

    /* Which connected devices could take a round, read off what they advertise — the same way every
       other kind of work is routed, so it is whichever laptop is on rather than a named one. */
    /*
     * THE SAME ROWS THE PLANNER USES. This built its own three-field row and the screen read
     * `able` off it as undefined, so a laptop that had just been set up to train showed
     * "cannot train on this machine" with no reason - the reason was in the row the planner had.
     */
    const now = planNow();
    res.json({
      ...training.state({ corpus, manifest, trainers: now.trainers }),
      plan: now.plan, readiness: now.readiness, coverage: now.coverage,
      scopes: now.scopes,
      platformMap: platformMap.state(),
      practice: practiceState(),
      /* Shares handed out and not registered yet - a machine fetching its slice. */
      pending: training.pendingList(),
      machinesShare: now.share,
      /* What the next batch will be for these settings and machines: hours and turns each, at three epochs. */
      sizing: now.sizing,
      /* GPU nodes: the joins minted, whether each is online, and the Modal state - one source for the Studio. */
      nodes: (() => { try { const cfg = settingsStore.read(); const list = (deviceHub.deviceList() || []); const js = nodes.joins().map((j) => { const d = list.find((x) => x.deviceId === j.deviceId); return { ...j, url: nodes.joinUrl(j), line: nodes.pasteLine(j), online: !!(d && d.online), lastSeen: d ? d.lastSeen : 0, gpu: d && d.caps ? d.caps.gpu : '' }; }); return { joins: js, modal: { ...nodes.modalState(), ready: nodes.modalReady(), configured: !!(cfg.modalTokenId && cfg.modalTokenSecret), tokenHint: cfg.modalTokenId ? `…${String(cfg.modalTokenId).slice(-4)}` : '', gpu: cfg.modalGpu || 'T4', auto: !!cfg.modalAuto, online: js.some((j) => j.kind === 'modal' && j.online) } }; } catch (e) { return null; } })(),
      resight: resight.state(),
      judge: judge.state(),
      student: await servingState(),
      /* The field of candidate students and what each scored on this paper - see students.js. */
      students: (() => { try { return students.list(training.allRounds()); } catch (e) { return null; } })(),
      gpu: gpuView(),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/** A device taking a round, and reporting in while it works so an hour is never a silent hour. */
app.post('/v1/training/rounds', authed, (req, res) => {
  try { res.status(201).json(training.startRound(req.body || {})); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/v1/training/rounds/:id/note', authed, (req, res) => {
  const r = training.noteRound(req.params.id, (req.body || {}).line);
  if (!r) return res.status(404).json({ error: 'no such round' });
  /* `stop`: the round is no longer running here - the machine leaves it. A stopped round's
     machine may never have received the stop command (an older app, a laptop that was offline for
     a minute); its next note tells it. */
  res.json({ ok: true, stop: r.status !== 'running' });
});
/* A validation point while it trains - the curve, not a line of prose. */
app.post('/v1/training/rounds/:id/check', authed, (req, res) => {
  const r = training.checkRound(req.params.id, req.body || {});
  if (!r) return res.status(404).json({ error: 'no such round' });
  res.json({ ok: true, stop: r.status !== 'running', checks: (r.validation || []).length, bestValLoss: r.bestValLoss == null ? null : r.bestValLoss });
});
/**
 * STOP. The owner's word ends a round on any machine: the hub marks it stopped, drops the
 * machine's pending share, and tells the machine to kill its trainer. A machine that cannot be
 * told (offline, an app without the command) leaves by itself on its next progress note, which
 * the hub answers with `stop`. Nothing is promoted from a stopped round; its saved checkpoint is
 * kept on the machine and travels with the next round on that scope.
 */
async function stopRound(id, why) {
  const r = training.stopRound(id, why);
  if (!r) return null;
  let told = false, error = '';
  try {
    const { usable } = planNow();
    const dev = (usable || []).find((t) => String(t.name || '').toLowerCase() === String(r.device || '').toLowerCase());
    if (dev && dev.deviceId) { await deviceHub.runCommand(dev.deviceId, { path: '/v1/train_stop', body: { round: id } }, 15000); told = true; }
    else error = 'machine not connected — it stops on its next progress note';
  } catch (e) { error = e.message; }
  log.info(`training: round ${id} on ${r.device} stopped by the owner${told ? ' (machine told)' : ` (${error})`}`);
  return { round: r, told, error };
}
/* Discard: nothing chains from the round and its model leaves the serving map. The real run starts clean. */
app.post('/v1/training/rounds/:id/discard', authed, (req, res) => {
  const r = training.discardRound(req.params.id);
  if (!r) return res.status(404).json({ error: 'no such round' });
  const unmapped = [];
  try {
    const before = settingsStore.read();
    const models = { ...(before.studentModels || {}) };
    const tags = new Set([r.trial].filter(Boolean));
    try {
      const listed = JSON.parse(require('fs').readFileSync(require('path').join(process.env.PROFILE_DIR || '/profiles', 'training', 'models.json'), 'utf8'));
      for (const m of listed) if (m && m.roundId === r.id) tags.add(m.tag);
    } catch (e) { /* no list yet */ }
    for (const [k, tag] of Object.entries(models)) if (tags.has(tag)) { delete models[k]; unmapped.push(k); }
    const patch = { ...before, studentModels: models };
    if (tags.has(before.studentModel)) patch.studentModel = '';
    settingsStore.write(patch);
  } catch (e) { /* the map is a courtesy */ }
  log.info(`training: round ${r.id} discarded by the owner${unmapped.length ? ` — left the serving map for ${unmapped.join(', ')}` : ''}`);
  res.json({ ok: true, round: r, unmapped });
});
app.post('/v1/training/rounds/:id/stop', authed, async (req, res) => {
  try {
    const out = await stopRound(req.params.id, (req.body || {}).why || 'stopped by the owner');
    if (!out) return res.status(404).json({ error: 'no such round' });
    res.json({ ok: true, ...out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
/* Every running round and every pending share, stopped. */
app.post('/v1/training/stop', authed, async (req, res) => {
  try {
    const ids = training.allRounds().filter((r) => r.status === 'running').map((r) => r.id);
    const out = [];
    for (const id of ids) { const o = await stopRound(id, (req.body || {}).why || 'stopped by the owner'); if (o) out.push(o); }
    training.clearPending();
    res.json({ ok: true, stopped: out.map((o) => ({ id: o.round.id, device: o.round.device, told: o.told, error: o.error })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/v1/training/rounds/:id/end', authed, async (req, res) => {
  const r = training.endRound(req.params.id, req.body || {});
  if (!r) return res.status(404).json({ error: 'no such round' });
  /*
   * PROMOTION RUNS BY ITSELF, AND ONLY THROUGH THE GATES. A round that finished with a measurement
   * is put to the same three checks a person's tap runs - beat its baseline, no collapse, a paper
   * of thirty turns - and goes into the map the moment it passes, with the export asked of the
   * machine that trained it. A round that fails a gate is kept and says why; nothing else changes.
   */
  let promotion = null;
  let trial = null;
  const half = training.inBatch(r);
  if (r.status === 'done' && r.result && r.baseline && !half) {
    try { promotion = await promoteAndExport(r.id, 'by itself'); } catch (e) { promotion = { error: e.message }; }
    /*
     * REFUSED IS DISCARDED. The owner's rule: a round that fails the gates is discarded right
     * there - nothing chains from it, nothing serves it, not even in the shadow. The shadow is a
     * stage for a model that passed. (A shadow trial for score-only refusals exists behind the
     * trialInShadow setting, off by default.)
     */
    if (promotion && promotion.error && promotion.hold) {
      /*
       * HELD, NOT REFUSED. Promotion declined for a reason that is not a failure - a challenger on
       * another base model, waiting for a person to decide whether to change the student. The
       * round keeps its adapter and its numbers; discarding it would throw away the comparison it
       * was run to make.
       */
      log.info(`training: ${r.id} held for a decision — ${promotion.error}`);
    } else if (promotion && promotion.error) {
      if (settingsStore.read().trialInShadow === true) { try { trial = await trialInShadow(r, promotion.error); } catch (e) { trial = { trial: false, why: e.message }; } }
      else { training.discardRound(r.id); log.info(`training: ${r.id} discarded at the gates — ${promotion.error}`); }
    }
  }
  res.json({ ...r, promotion, trial, half });
  /* Half of a pair: the merge is due once both halves are done and their adapters are on the hub
     (the upload arrives right after this call, so the check runs on the upload too). */
  if (half) setTimeout(() => { mergeIfReady(r.id).catch((e) => log.warn(`training: merge check — ${e.message}`)); }, 5000);
});

/**
 * TWO HALVES INTO ONE. When both rounds of a pair are done and on the hub, a free machine is
 * handed a merge round: `merge:hub:<a>,hub:<b>` as its base. train_round.py averages the two
 * adapters, trains nothing, takes the exam once against the halves' baseline, hands the merged
 * adapter back, and that round is the one put to the gates.
 */
async function mergeIfReady(roundId) {
  const members = training.batchReadyToMerge(roundId);
  if (!members) return null;
  const { usable } = planNow();
  const first = members[0];
  const dev = usable.find((t) => t.online && String(t.name || '').toLowerCase() === String(first.device || '').toLowerCase())
    || usable.find((t) => t.online);
  if (dev == null) { log.warn(`training: merge of ${members.map((m) => m.id).join(' + ')} waits — no machine is online`); return null; }
  const busy = training.allRounds().some((r) => r.status === 'running' && String(r.device || '').toLowerCase() === String(dev.name || '').toLowerCase());
  if (busy) { log.warn(`training: merge of ${members.map((m) => m.id).join(' + ')} waits — ${dev.name} is still on a round`); return null; }
  const leftOut = training.allRounds().filter((x) => x.batch === first.batch && !x.merge && x.mergedInto === 'left out');
  if (leftOut.length) log.warn(`training: ${leftOut.map((m) => `${m.id} (${m.device})`).join(', ')} left out of the merge — collapsed on the exam`);
  const base = `merge:${members.map((m) => m.adapterHub).join(',')}`;
  training.setPending({ scope: first.scope || 'base', device: dev.name, base, merge: true, batch: first.batch || '', hours: 1, mode: first.mode || '' });
  try {
    await deviceHub.runCommand(dev.deviceId, { path: '/v1/train_round', body: { base, hours: 1 } }, 30000);
    log.info(`training: merging ${members.map((m) => m.id).join(' + ')} on ${dev.name}`);
    return { device: dev.name, base };
  } catch (e) {
    log.warn(`training: ${dev.name} would not take the merge — ${e.message}`);
    return null;
  }
}

/*
 * THE BASELINE, ASKED BEFORE IT IS MEASURED. A round names its start (the adapter it chains
 * from, or nothing) and its paper (the set it was built from and how many turns); the hub answers
 * with the number if it has it. A round that measured one tells the hub so the next does not.
 */
app.get('/v1/training/baseline', authed, (req, res) => {
  /* `answer` is the exam's answer budget - part of what the number means. See training.baselineKey. */
  const q = { scope: req.query.scope || 'base', base: req.query.base || '', paper: req.query.paper || '', turns: req.query.turns || 0, answer: req.query.answer || 0, student: req.query.student || '' };
  const b = training.baselineFor(q);
  if (b) return res.json({ known: true, key: training.baselineKey(q), baseline: b, measure: false, by: '' });
  /* Not known: the first machine asking claims the measurement; the others are told who has it. */
  const claim = training.claimBaseline(q, String(req.query.device || ''));
  res.json({ known: false, key: training.baselineKey(q), baseline: null, measure: !!claim.mine, by: claim.device });
});
app.post('/v1/training/baseline', authed, (req, res) => {
  const b = req.body || {};
  const q = { scope: b.scope || 'base', base: b.base || '', paper: b.paper || '', turns: b.turns || 0, answer: b.answer || 0, student: b.student || '' };
  const kept = training.rememberBaseline(q, b.baseline);
  res.json({ ok: !!kept, key: training.baselineKey(q) });
});

/* A round's adapter, handed to the hub by the machine that trained it (a few tens of MB). */
app.put('/v1/training/rounds/:id/adapter', authed, (req, res) => {
  const fsx = require('fs'); const pathx = require('path');
  const id = String(req.params.id || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!id || !training.allRounds().some((r) => r.id === id)) return res.status(404).json({ error: 'no such round' });
  const dir = pathx.join(MODELS_DIR(), 'adapters');
  try { fsx.mkdirSync(dir, { recursive: true }); } catch (e) { return res.status(500).json({ error: e.message }); }
  /* ?part=last: the checkpoint as the round goes, so a session cut short is continued from it. */
  const part = String(req.query.part || '') === 'last' ? 'last' : '';
  const name = part ? `${id}-last` : id;
  const file = pathx.join(dir, `${name}.tgz`);
  /*
   * IN PIECES, WHEN THE MACHINE IS FAR AWAY. A single sixty-five-megabyte body from a rented
   * session dies part way through more often than it lands. `?chunk=i&of=n` writes piece i and,
   * on the last one, joins them - the same shape the model upload has always used.
   */
  const of = Math.max(0, Number(req.query.of) || 0);
  const chunk = Math.max(0, Number(req.query.chunk) || 0);
  if (of > 1) {
    if (chunk >= of) return res.status(400).json({ error: `piece ${chunk} of ${of} is not a piece` });
    const pdir = `${file}.parts`;
    try { fsx.mkdirSync(pdir, { recursive: true }); } catch (e) { return res.status(500).json({ error: e.message }); }
    const pfile = pathx.join(pdir, `part-${String(chunk).padStart(4, '0')}`);
    const pout = fsx.createWriteStream(`${pfile}.tmp`);
    const expected = Number(req.headers['content-length']) || 0;
    let pbytes = 0;
    let aborted = false;
    req.on('data', (b) => { pbytes += b.length; });
    /*
     * A rented session that drops mid-body must NOT leave a short piece behind that later joins into a
     * truncated adapter - that is exactly how r-my87z50w-cl29 lost ~19 MB and became unloadable. Tear
     * the temp down and refuse the piece so the uploader sends it again; a piece is only kept when the
     * body arrived whole (byte count matches the declared Content-Length).
     */
    req.on('aborted', () => { aborted = true; try { fsx.rmSync(`${pfile}.tmp`, { force: true }); } catch (e) { /* gone */ } });
    req.pipe(pout);
    pout.on('finish', () => {
      if (aborted || (expected && pbytes !== expected)) {
        try { fsx.rmSync(`${pfile}.tmp`, { force: true }); } catch (e) { /* gone */ }
        if (!res.headersSent) res.status(400).json({ error: `piece ${chunk} of ${of} arrived short (${pbytes} of ${expected || '?'} bytes) - send it again` });
        return;
      }
      try { fsx.renameSync(`${pfile}.tmp`, pfile); } catch (e) { return res.status(500).json({ error: e.message }); }
      const have = (() => { try { return fsx.readdirSync(pdir).filter((f) => /^part-\d+$/.test(f)).length; } catch (e) { return 0; } })();
      if (have < of) return res.json({ ok: true, name, piece: chunk, of, have, bytes: pbytes });
      /* Every piece is here: join them in order, then the file is the adapter. */
      try {
        const out = fsx.createWriteStream(`${file}.part`);
        let total = 0;
        for (let i = 0; i < of; i++) {
          const buf = fsx.readFileSync(pathx.join(pdir, `part-${String(i).padStart(4, '0')}`));
          total += buf.length;
          out.write(buf);
        }
        out.end(() => {
          fsx.renameSync(`${file}.part`, file);
          try { fsx.rmSync(pdir, { recursive: true, force: true }); } catch (e) { /* spent */ }
          training.setAdapterHub(id, `hub:${name}`, part);
          log.info(`training: ${part ? 'checkpoint' : 'adapter'} of ${id} is on the hub in ${of} piece(s) (${Math.round(total / 1e6)} MB)`);
          res.json({ ok: true, name, bytes: total, pieces: of, joined: true });
        });
      } catch (e) { res.status(500).json({ error: e.message }); }
    });
    pout.on('error', (e) => { if (!res.headersSent) res.status(500).json({ error: e.message }); });
    return;
  }
  const out = fsx.createWriteStream(`${file}.part`);
  const expected = Number(req.headers['content-length']) || 0;
  let bytes = 0;
  let aborted = false;
  req.on('data', (b) => { bytes += b.length; });
  req.on('aborted', () => { aborted = true; try { fsx.rmSync(`${file}.part`, { force: true }); } catch (e) { /* gone */ } });
  req.pipe(out);
  out.on('finish', () => {
    /* Same guard as the chunked path: a body that arrived short never becomes the adapter. */
    if (aborted || (expected && bytes !== expected)) {
      try { fsx.rmSync(`${file}.part`, { force: true }); } catch (e) { /* gone */ }
      if (!res.headersSent) res.status(400).json({ error: `adapter arrived short (${bytes} of ${expected || '?'} bytes) - send it again` });
      return;
    }
    fsx.renameSync(`${file}.part`, file);
    training.setAdapterHub(id, `hub:${name}`, part);
    log.info(`training: ${part ? 'checkpoint' : 'adapter'} of ${id} is on the hub (${Math.round(bytes / 1e6)} MB)`);
    res.json({ ok: true, name, bytes });
    setTimeout(() => { mergeIfReady(id).catch((e) => log.warn(`training: merge check — ${e.message}`)); }, 1000);
  });
  out.on('error', (e) => { if (!res.headersSent) res.status(500).json({ error: e.message }); });
});

/**
 * PROMOTION IS NEVER AUTOMATIC ON A ROUND FINISHING.
 *
 * A round that ended is not a round that won. training.promote refuses anything that did not beat
 * its own baseline on the frozen evaluation split, so a worse adapter cannot reach production on
 * the strength of being the most recent thing to finish.
 */
/**
 * PROMOTE, THEN EXPORT. A promotion is only a pointer until something serves it: the adapter
 * lives on the machine that trained it, so that machine is asked to merge, convert and upload it
 * (export_model.py); when the file arrives and the sidecar has it, the tag goes into the model
 * map under the round's scope - in the shadow first, never straight into driving. The ask is
 * best-effort and says what happened; a machine that has gone to sleep is asked again by a tap.
 */
/** Ask the machine that trained a round to export its adapter as one model the sidecar can serve. */
async function askExport(round, tag) {
  let exportAsk = { asked: false, why: '' };
  const dev = (deviceHub.deviceList() || []).find((d) => d.online && String(d.name || '').toLowerCase() === String(round.device || '').toLowerCase());
  if (!round.adapter) exportAsk.why = 'the round recorded no adapter path';
  else if (String(round.adapter).startsWith('hub:')) exportAsk.why = 'the machine exported it itself';
  else if (!dev) exportAsk.why = `${round.device || 'the machine that trained it'} is not online to export it`;
  else {
    const out = await deviceHub.runCommand(dev.deviceId, { path: '/v1/train_export', body: { adapter: round.adapter, tag, base: round.base || '', roundId: round.id } }, 30000);
    exportAsk = { asked: !!(out && out.started), why: out && out.error ? out.error : '', tag, device: dev.name };
  }
  return exportAsk;
}
const tagFor = (round) => `gb-${trainScopes.slug(round.scope || 'base')}-${String(round.id || '').replace(/^r-/, '').slice(0, 12)}`;

async function promoteAndExport(roundId, how = 'by hand') {
  /* `by itself` is the automatic path, and that one refuses to change the student. See promote(). */
  const r = training.promote(roundId, { auto: how === 'by itself' });
  if (r.error) { log.info(`training: ${roundId} not promoted ${how} — ${r.error}`); return r; }
  let exportAsk = { asked: false, why: '' };
  try {
    const round = training.allRounds().find((x) => x.id === roundId) || {};
    const tag = tagFor(round);
    exportAsk = await askExport(round, tag);
    log.info(`training: promoted ${round.id} ${how} (${r.scope}); export ${exportAsk.asked ? `asked of ${exportAsk.device} as ${tag}` : `not asked - ${exportAsk.why}`}`);
  } catch (e) { exportAsk = { asked: false, why: e.message }; }
  return { ...r, how, export: exportAsk };
}

/*
 * A SHADOW TRIAL. A round that failed the gates on SCORE alone - measured, no collapse - is not
 * served, and so the tail of the chain (export, the sidecar, the shadow ledger against the
 * teacher) never ran for it. Now it is exported and put in the shadow all the same: there it
 * answers beside the teacher on real jobs and can only be measured, never drive. Autopilot moves
 * it on only when the ledger says so (200 steps at 55% agreement, then judged jobs). It never
 * takes the map slot of a promoted model, and nothing chains from it unless it is sound.
 */
async function trialInShadow(round, why) {
  const r = training.allRounds().find((x) => x.id === round.id) || round;
  if (!r || r.status !== 'done' || !r.result || !r.adapter) return { trial: false, why: 'nothing measured to try' };
  /* Collapsed: discarded, never served - not even in the shadow (the owner's rule). */
  const c = r.result.collapse;
  if (c && typeof c.ratio === 'number' && c.ratio > training.MAX_COLLAPSE) return { trial: false, why: 'collapsed — discarded, not served' };
  if (!/did not beat|not what serves|paper held only/.test(String(why || ''))) return { trial: false, why };
  const tag = tagFor(r);
  const exportAsk = await askExport(r, tag);
  training.markTrial(r.id, tag);
  log.info(`training: ${r.id} goes to the shadow as a trial (${why}); export ${exportAsk.asked ? `asked of ${exportAsk.device} as ${tag}` : `not asked - ${exportAsk.why}`}`);
  return { trial: true, tag, export: exportAsk };
}

app.post('/v1/training/rounds/:id/promote', authed, async (req, res) => {
  const r = await promoteAndExport(req.params.id, 'by hand');
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

/* ── THE LOOP STARTS ITSELF ────────────────────────────────────────────────────────────────────
 *
 * Every round until now was started by a person typing. As a way to build the pipeline that was
 * fine; as a system it is nothing, because the entire point was a loop that improves the model
 * without anybody driving it.
 *
 * The decision lives in trainingPlan.js as a pure function and is tested there. These are only the
 * doors: the owner's switch, building a set, fetching a set, and acting on the decision.
 */
const trainingPlan = require('./trainingPlan');
const trainScopes = require('./trainScopes');
const practice = require('./practice');
const autopilot = require('./autopilot');
const platformMap = require('./platformMap');

/** The switch. Absolute: no rule in the planner overrides it. */
app.get('/v1/training/auto', authed, (_req, res) => res.json({ on: training.autoOn() }));
app.post('/v1/training/auto', authed, (req, res) => {
  const on = training.setAuto(!!(req.body || {}).on);
  log.info(`training: automatic rounds ${on ? 'ON' : 'OFF'}`);
  res.json({ on });
});

/**
 * BUILD TONIGHT'S SET — spawned, never in this process.
 *
 * It reads every job on the volume, which today is 2,225 files and 284 MB. Doing that inline would
 * stall every request the browser is serving for the length of the build, on the one node that is
 * also the controller. It refuses to write when the pre-flight gate halts, which is the point: a
 * stale set that is known-good beats a fresh one nobody checked.
 */
let buildRunning = false;
function buildSet(onDone) {
  if (buildRunning) return false;
  buildRunning = true;
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, [require('path').join(__dirname, '..', 'scripts', 'build-traceset.js')],
    { cwd: require('path').join(__dirname, '..'), env: process.env });
  let tail = '';
  const keep = (b) => { tail = (tail + b.toString()).slice(-4000); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.on('close', (code) => {
    buildRunning = false;
    log.info(`training: set build exited ${code}`);
    if (code !== 0) log.warn(`training: build refused — ${tail.split('\n').filter((l) => l.startsWith('HALT')).join('; ') || tail.slice(-300)}`);
    /* The platform map is a reading of the set; a new set means a new map (platformMap.js). */
    if (code === 0) { try { platformMap.rebuild(require('path').join(process.env.PROFILE_DIR || '/profiles', 'traceset', 'train.jsonl')); } catch (e) { /* the map is a courtesy */ } }
    if (onDone) { try { onDone(code === 0, tail); } catch (e) { /* the caller is best-effort */ } }
  });
  return true;
}

app.post('/v1/training/build', authed, (_req, res) => {
  const started = buildSet(null);
  res.json(started ? { building: true } : { building: false, why: 'a build is already running' });
});

/*
 * RE-SIGHT THE OLD RUNS - resight.js says why and which. Here: a switch, a state, and while the
 * switch is on, one short batch a minute in a login-less profile of its own, closed again after
 * each batch so a deploy is never held for more than a few minutes. No model is asked anything.
 */
app.get('/v1/training/resight', authed, (_req, res) => res.json(resight.state()));
app.post('/v1/training/resight', authed, (req, res) => {
  const st = resight.setOn(!!(req.body || {}).on);
  log.info(`training: re-sighting old runs ${st.on ? 'ON' : 'OFF'}`);
  res.json(resight.state());
});

let resighting = false;
/* The scan in progress, and the queue it produced: [{id, tier, createdAt, n}] gold first. In
   memory only - a restart simply counts again, which is cheap and always right. */
const resightMem = { queue: null, found: [], scanNext: 0 };
async function resightBatch() {
  if (resighting) return;
  const st = resight.load();
  if (!st.on) return;
  resighting = true;
  let s = null;
  try {
    /* COUNT FIRST, IN SLICES. The runs are files; reading them all at once would stall every
       request the browser is serving, so a tick reads a few hundred and comes back. */
    if (!resightMem.queue) {
      const r = resight.scan(jobs.DIR, st, { from: resightMem.scanNext, limit: 300 });
      resightMem.found.push(...r.found);
      resightMem.scanNext = r.next;
      if (!r.done) { st.lastWhy = `counting the blind reads — ${r.next} of ${r.total} runs read`; resight.save(st); return; }
      resightMem.queue = resight.order(resightMem.found);
      resightMem.found = [];
      resightMem.scanNext = 0;
      st.left = resightMem.queue.reduce((n, e) => n + e.n, 0);
      if (!resightMem.queue.length) {
        st.on = false; st.lastAt = new Date().toISOString();
        st.lastWhy = 'every old run that could be re-sighted has been';
        resight.save(st); resightMem.queue = null;
        log.info('[resight] nothing left to re-sight - switched off');
        return;
      }
      st.lastWhy = `${st.left} blind read(s) to re-take across ${resightMem.queue.length} run(s)`;
      resight.save(st);
      log.info(`[resight] ${st.lastWhy}`);
    }
    if (!pool.capacity().accepting) return;
    const PROFILE = String(process.env.RESIGHT_PROFILE || 'resight');
    if (!pool.listProfiles().includes(PROFILE)) {
      try { pool.createProfile(PROFILE, { note: 're-sighting old runs; holds no login' }); } catch (e) { /* exists */ }
    }
    const o = await pool.createSession({ owner: 'resight', profile: PROFILE, takeover: true });
    s = pool.get(o.sessionId);
    let acc = 0, rej = 0, pages = 0, gone = false;
    while (resightMem.queue.length && pages < 25 && !gone) {
      const entry = resightMem.queue[0];
      const job = resight.loadJob(jobs.DIR, entry.id);
      if (!job) { resightMem.queue.shift(); continue; }
      const cands = resight.candidates(job).slice(0, 25 - pages);
      for (const c of cands) {
        const stepRow = job.steps[c.index];
        let text = '', landed = c.url;
        s.lastUsed = Date.now();   // the reaper closes an idle session after five minutes; this one is busy
        try {
          await s.page.goto(c.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
          await new Promise((r) => setTimeout(r, 1500));
          landed = s.page.url();
          text = await s.page.evaluate(() => (document.body && document.body.innerText) || '').catch(() => '');
        } catch (e) {
          /* The browser itself went away (a deploy, the reaper, a crash): nothing after this can
             be judged, so the batch ends here and the step stays untried for the next one. */
          if (/closed|detached|crashed/i.test(String(e.message))) { gone = true; break; }
          text = '';
        }
        const v = resight.accept({ expected: c.expected, got: text.length, asked: c.url, landed });
        const at = new Date().toISOString();
        if (v.ok) { jobs.annotate(job, stepRow, { content: resight.contentFor(landed, text), resighted: { at, got: text.length, expected: c.expected } }); acc++; }
        else { jobs.annotate(job, stepRow, { resighted: { at, rejected: v.why, expected: c.expected } }); rej++; }
        pages++;
        if (pages % 5 === 0) log.info(`[resight] ${pages} page(s) this batch, ${acc} recovered so far`);
      }
      if (gone) { log.warn('[resight] the browser went away mid-batch - stopping here, the rest stays for the next batch'); break; }
      /* Done only once every candidate of the run was tried; a run cut by the batch edge comes back. */
      const rest = resight.candidates(job).length;
      if (rest === 0) { st.doneJobs[job.id] = new Date().toISOString(); resightMem.queue.shift(); } else { entry.n = rest; }
    }
    st.accepted += acc; st.rejected += rej; st.acceptedSinceBuild += acc; st.batches += 1;
    st.left = resightMem.queue.reduce((n, e) => n + e.n, 0);
    st.lastAt = new Date().toISOString();
    st.lastWhy = `${acc} page(s) recovered, ${rej} left blind in the last batch`;
    resight.save(st);
    log.info(`[resight] batch ${st.batches}: ${acc} recovered, ${rej} rejected, ${st.left} to go`);
    if (!resightMem.queue.length) resightMem.queue = null;   // count again next tick; nothing found switches it off
    /* Enough recovered to be worth a set: rebuild, so the sighted count the planner gates on moves. */
    if (st.acceptedSinceBuild >= resight.REBUILD_AT && !buildRunning) {
      if (buildSet(null)) { st.acceptedSinceBuild = 0; resight.save(st); }
    }
  } finally {
    if (s) { try { await pool.close(s.id, 're-sight batch done'); } catch (e) { /* already gone */ } }
    resighting = false;
  }
}
setInterval(() => { resightBatch().catch((e) => log.warn(`[resight] ${e.message}`)); }, 60000).unref?.();

/**
 * THE SET ITSELF, so a round can run on a machine that has never seen it.
 *
 * "Whichever laptop is connected" only means anything if the laptop can get the data. The device
 * compares its local manifest with this one and downloads only when they differ — the set is 140 MB
 * and it changes once a day, so fetching it every round would be most of the cost of a round.
 */
app.get('/v1/training/set/:name', authed, (req, res) => {
  const ok = ['train.jsonl', 'eval.jsonl', 'reject.jsonl', 'manifest.json'];
  if (!ok.includes(req.params.name)) return res.status(404).json({ error: 'no such file' });
  const p = require('path').join(process.env.PROFILE_DIR || '/profiles', 'traceset', req.params.name);
  if (!require('fs').existsSync(p)) return res.status(404).json({ error: 'the set has not been built yet' });
  res.sendFile(p);
});

/** What the planner currently thinks, and why. Read-only — useful on the screen and in a log. */
/**
 * THE SIX CHECKS OVER THE SET AS IT STANDS. Read off the jsonl files, cached until they change,
 * so the screen, the planner and the collector all see one answer. `catalogue` is every tool the
 * live agent can offer, so a tool with no examples at all still shows up as a gap.
 */
/** How long a laptop round may run: the setting, else the env var, else twelve hours. */
function trainHoursNow() {
  const s = Number(settingsStore.read().trainHours);
  if ([3, 6, 12, 24].includes(s)) return s;
  return Number(process.env.TRAIN_HOURS || 0) || 12;
}
const trainModeNow = () => (settingsStore.read().trainShare === 'work' ? 'work' : 'time');
/* The learning rate for a round that continues from an adapter, against the trainer's 2e-4 from nothing. */
const CONTINUE_LR = 4e-5;
/* The batch for the owner's settings and the machines online: turns each and in all, at three epochs. */
function sizingNow(share = 1) {
  const sizing = require('./sizing');
  return sizing.forSettings({ hours: trainHoursNow(), mode: trainModeNow(), share, secPerTurn: sizing.typicalSpeed(training.allRounds()) });
}

/*
 * THE SCOPES A ROUND CAN TRAIN, MEASURED (platforms.js): base, every platform the set has seen,
 * every role - each with its sighted turns in the train set and the paper, how many of them
 * rounds of that scope have trained on, what serves for it and what its parent serves. The
 * planner picks from these; the Studio's model map is these.
 */
function scopesNow({ serving = null } = {}) {
  const pathx = require('path');
  const base = pathx.join(process.env.PROFILE_DIR || '/profiles', 'traceset');
  const fsx = require('fs');
  const train = coverage.cached(pathx.join(base, 'train.jsonl'));
  const exam = coverage.cached(pathx.join(base, 'eval.jsonl'));
  const all = training.allRounds();
  const models = settingsStore.read().studentModels || {};
  const ledgers = shadow.all();
  const rows = [{ level: 'base', name: '', key: 'base', sighted: train.sighted || 0, all: train.total || 0, exam: exam.sighted || 0 }];
  for (const [name, v] of Object.entries(train.perPlatform || {})) {
    if (name === trainScopes.BASE) continue;
    rows.push({ level: 'platform', name, key: `platform:${name}`, sighted: v.sighted, all: v.all, exam: ((exam.perPlatform || {})[name] || {}).sighted || 0 });
  }
  for (const [name, v] of Object.entries(train.perRole || {})) {
    if (name === 'general') continue;
    rows.push({ level: 'role', name, key: `role:${name}`, platform: v.platform || trainScopes.platformOf(name), sighted: v.sighted, all: v.all, exam: ((exam.perRole || {})[name] || {}).sighted || 0 });
  }
  /* What the draw could still give each scope, from one pass over the set (slice.availability). */
  let avail = {};
  let builtAt = '';
  try { builtAt = JSON.parse(fsx.readFileSync(pathx.join(base, 'manifest.json'), 'utf8')).builtAt || ''; } catch (e) { builtAt = ''; }
  try {
    avail = require('./slice').availability({ file: pathx.join(base, 'train.jsonl'), builtAt, scopes: rows.map((r) => r.key) });
  } catch (e) { avail = {}; }
  for (const r of rows) {
    /* Learned - trained on by an adapter that passed the gates - not merely trained on. */
    r.seen = require('./learned').count(r.key);
    r.attempted = trainingPlan.coveredFor(all, r.key);
    const a = avail[r.key];
    if (a) { r.pool = a.pool; r.free = a.free; r.taken = a.taken; }
    /* The newest measured round of this scope, and whether its refusal still bars a retry. */
    const newest = all.filter((x) => !students.isTrial(x)).find((x) => ((x.scope && x.scope.key) || 'base') === r.key && x.status === 'done' && x.result && !x.merge || (x.merge && ((x.scope && x.scope.key) || 'base') === r.key && x.status === 'done' && x.result));
    const own = training.adapterFor(r);
    r.adapter = own.from === r.key ? own.adapter : '';
    /* No promoted adapter of its own: the best sound unpromoted one is the next start. */
    const warm = r.adapter ? null : training.warmStartFor(r.key);
    r.warmStart = warm ? warm.adapter : '';
    r.warmStartRound = warm ? warm.roundId : '';
    const parent = trainScopes.parentOf(r);
    r.parentAdapter = parent ? training.adapterFor(parent).adapter : '';
    r.model = models[r.key] || '';
    r.stage = r.model ? autopilot.stageOf(ledgers[r.model]) : null;
    /*
     * REFUSED ON WHAT, EXACTLY. Not retried on the same data with the same method - but a set
     * rebuilt since, or a learning rate this hub would no longer send, is neither. See
     * trainingPlan.refusalStands.
     */
    r.refused = trainingPlan.refusalStands({
      round: newest,
      builtAt,
      nextLr: (r.adapter || r.warmStart || r.parentAdapter) ? CONTINUE_LR : trainingPlan.FRESH_LR,
      nextAnswer: trainingPlan.ANSWER_TOKENS,
    });
  }
  return rows;
}

function readinessNow({ corpus = {}, serving = null, share = 1 } = {}) {
  const pathx = require('path');
  const base = pathx.join(process.env.PROFILE_DIR || '/profiles', 'traceset');
  const train = coverage.cached(pathx.join(base, 'train.jsonl'));
  const exam = coverage.cached(pathx.join(base, 'eval.jsonl'));
  const catalogue = (agent.TOOLS || []).map((x) => (x.function || x).name).filter(Boolean);
  const sliceTurns = sizingNow(share).batchTurns;
  /* What the model has not learned yet (learned.js): while there is any, thin tools do not stop a round. */
  const workLeft = (() => { try { return Math.max(0, (train.sighted || 0) - require('./learned').count('base')); } catch (e) { return 0; } })();
  const r = readiness.scoreOf({ coverage: train, exam: { overlap: coverage.overlap(train, exam) }, catalogue, sliceTurns, corpus, serving, workLeft });
  return { readiness: r, coverage: coverage.summary(train), sliceTurns };
}

/* The device log's last set-up line, and whether the set-up is still going (no closing line yet). */
function lastSetupLine(deviceId) {
  try {
    const lines = ((deviceHub.deviceLog(deviceId, 0) || {}).lines || []).map((l) => (typeof l === 'string' ? l : (l && l.line) || '')).filter((l) => /^train: /.test(l));
    return lines.length ? lines[lines.length - 1].replace(/^train: /, '') : '';
  } catch (e) { return ''; }
}
function setupInProgress(deviceId) {
  try {
    const lines = ((deviceHub.deviceLog(deviceId, 0) || {}).lines || []).map((l) => (typeof l === 'string' ? l : (l && l.line) || '')).filter((l) => /^train: /.test(l));
    if (!lines.length) return false;
    const last = lines[lines.length - 1];
    return !/ready to train|still not ready|setup failed|cannot set up|setup is already running/.test(last);
  } catch (e) { return false; }
}

function planNow() {
  const pathx = require('path');
  const base = process.env.PROFILE_DIR || '/profiles';
  let manifest = null;
  try { manifest = JSON.parse(require('fs').readFileSync(pathx.join(base, 'traceset', 'manifest.json'), 'utf8')); } catch (e) { manifest = null; }
  const corpus = corpusLib.tally({
    dir: jobs.DIR,
    cacheFile: pathx.join(base, 'training', 'corpus-cache.json'),
    judge: (j) => require('./verify').outcomeOf(j, {
      files: () => fileAssets.list(),
      recordings: () => { try { return [...recorder.list()]; } catch (e) { return []; } },
      runs: (id) => workflows.readRun(id),
    }),
  });
  /*
   * ABLE AND ALLOWED. A machine appears here if it CAN train — it says so in its capabilities, and
   * it only says so when a drive has room and the environment is built. The planner then picks only
   * from the ones the owner has ALLOWED, because a laptop joining the ring must never enlist itself
   * into grinding all night.
   */
  let trainers = [];
  try {
    trainers = (deviceHub.deviceList() || [])
      .filter((d) => d.caps && (d.caps.trainer || (d.caps.features || []).includes('train_round') || (d.caps.features || []).includes('train_setup')))
      .map((d) => ({
        name: d.name || d.deviceId, deviceId: d.deviceId, online: !!d.online,
        able: !!(d.caps && d.caps.trainer),
        gpu: String((d.caps && d.caps.gpu) || ''),
        node: String((d.caps && d.caps.node) || ''),
        freeGb: (d.caps && d.caps.trainerFreeGb) || 0,
        home: (d.caps && d.caps.trainerHome) || '',
        missing: (d.caps && d.caps.trainerMissing) || [],
        canSetUp: !!(d.caps && d.caps.trainerCanSetUp),
        /* A set-up in progress, read off the caps when the app sends them and off the device log
           otherwise - "torch is not installed" for ten minutes read as nothing happening. */
        settingUp: !!(d.caps && d.caps.trainerSettingUp) || setupInProgress(d.deviceId),
        setupLine: String((d.caps && d.caps.trainerSetupLine) || lastSetupLine(d.deviceId) || ''),
      }));
  } catch (e) { trainers = []; }
  /*
   * ONE FLOW AT A TIME. With the GPU flow chosen, the rented card is the only machine the
   * planner may pick, whether or not a laptop is awake; with the laptop flow, the laptops are.
   * The card appears as a machine so the screen shows it beside the others, with its reason.
   */
  const cfgNow = settingsStore.read();
  const gpuFlow = cfgNow.trainOn === 'gpu';
  if (gpuFlow) {
    const g = gpu.state();
    trainers = trainers.map((x) => ({ ...x, parked: 'the GPU flow is chosen' })).concat([{
      name: 'GPU (rented)', deviceId: 'gpu-runpod', online: true, virtual: true,
      able: !!cfgNow.gpuKey && !!cfgNow.gpuHub, freeGb: 40, home: `${cfgNow.gpuProvider || 'runpod'} · ${cfgNow.gpuType || gpu.DEFAULT_TYPE}`,
      missing: [...(!cfgNow.gpuKey ? ['no RunPod API key saved yet'] : []), ...(!cfgNow.gpuHub ? ['the cluster address is not known yet - save the key from the app once'] : [])],
      canSetUp: false, renting: g.pod || null,
    }]);
  }
  const st = training.state({ corpus, manifest, trainers });
  const usable = trainers.filter((x) => x.able && (gpuFlow ? !!x.virtual : (!x.virtual && training.trainerOn(x.deviceId))));
  /* How many machines may share one scope: every online usable machine in split mode, one in scopes mode. */
  const share = Math.max(1, usable.filter((x) => x.online).length);
  const ready = readinessNow({ corpus: st.corpus, serving: st.serving, share });
  const scopes = scopesNow({ serving: st.serving });
  return {
    scopes, share,
    plan: trainingPlan.decide({
      share,
      pending: training.pendingList(),
      learned: require('./learned').count('base'),
      corpus: st.corpus, dataset: manifest && manifest.turns, rounds: st.rounds,
      trainers: usable, auto: training.autoOn(), serving: st.serving,
      readiness: ready.readiness,
      scopes,
      /*
       * How many turns in the set can see the page they decide on, against how many a round
       * draws. The draw is the laptop's own rule - max(200, hours * 110 / epochs) in
       * train_round.py, from a measured hundred-odd turns an hour on a CPU seen three times - and
       * it is repeated here rather than shared because the two run on different machines; a
       * round of twelve hours draws 440, and a set with fewer sighted turns than that would fill
       * the draw with blind ones. Null when the manifest predates the count, which decide()
       * treats as unknown rather than as zero.
       */
      sighted: (manifest && manifest.marks && typeof manifest.marks.turnsWithContent === 'number') ? manifest.marks.turnsWithContent : null,
      sliceTurns: sizingNow(share).batchTurns,
    }),
    trainers, usable, readiness: ready.readiness, coverage: ready.coverage, sizing: sizingNow(share),
  };
}

/*
 * SERVING THE STUDENT. The mode (off / shadow / canary / primary), the model tag, the canary
 * share, whether the sidecar answers, and the live ledger - agreement per tool on real jobs.
 */
async function servingState() {
  const cfg = settingsStore.read();
  let reachable = null, models = [];
  try {
    /* listModels answers a stock list with fetched:false when the host is silent - that is
       not reachable, and the stock names are not models the sidecar has. */
    const r = await llm.listModels({ host: cfg.studentHost, key: '', timeoutMs: 4000 });
    reachable = !!(r && r.fetched);
    models = reachable ? (r.models || []).map((m) => (typeof m === 'string' ? m : (m.name || m.model || ''))).filter(Boolean) : [];
  } catch (e) { reachable = false; }
  return {
    mode: cfg.studentMode || 'off', model: cfg.studentModel || '', host: cfg.studentHost || '', share: Number(cfg.studentShare) || 10,
    /* Ollama lists a tag as name:latest; a person names it without. The same model either way. */
    reachable, models: models.slice(0, 20),
    hasModel: (() => { const bare = (m) => String(m || '').replace(/:latest$/, ''); return !!cfg.studentModel && models.some((m) => bare(m) === bare(cfg.studentModel)); })(),
    /* The model map and what each entry has earned (autopilot.js), and the switch itself. */
    map: cfg.studentModels || {},
    autopilot: cfg.autopilot !== false,
    stages: autopilot.stages({ models: cfg.studentModels || {}, ledgers: shadow.all() }),
    rules: autopilot.RULES,
    shadow: shadow.state(cfg.studentModel),
  };
}
/*
 * A TRAINED MODEL ARRIVES. The laptop merges the adapter into the base, converts it to one GGUF
 * file and PUTs it here; this streams it onto the models volume (never into memory - a 1.5B
 * model is 1.6 GB), then hands it to the sidecar the way Ollama wants it: as a blob under its
 * sha256, then a create naming that blob. From then on the tag is a model the serving switch
 * can name, and promotion is the thing that asks the laptop for it.
 */
/*
 * WHERE ADAPTERS AND MODELS LIVE. Once this was its own `/models` volume, mounted beside the
 * Ollama sidecar. That sidecar and its volume are gone (the node has no headroom to serve), so
 * `/models` is no longer mounted — writing there either fails (a read-only layer) or is lost on
 * the next restart. A PUT of a trained adapter then dies mid-body with "connection reset", and a
 * later fetch of it 404s: the round trains for hours and its adapter cannot be delivered. So the
 * default now lives on the ONE volume that is always mounted and persistent — the profiles volume,
 * where every round, slice and job already lives. An explicit MODELS_DIR still wins when set.
 */
const MODELS_DIR = () => process.env.MODELS_DIR || require('path').join(process.env.PROFILE_DIR || '/profiles', 'models');
const safeTag = (s) => String(s || '').replace(/[^a-zA-Z0-9._:-]/g, '').replace(/^[.:]+|[.:]+$/g, '').slice(0, 80);
app.put('/v1/training/models/:tag/file', authed, (req, res) => {
  const tag = safeTag(req.params.tag);
  if (!tag) return res.status(400).json({ error: 'a tag is needed' });
  const fsx = require('fs'); const pathx = require('path'); const crypto = require('crypto');
  const dir = pathx.join(MODELS_DIR(), 'uploads');
  try { fsx.mkdirSync(dir, { recursive: true }); } catch (e) { return res.status(500).json({ error: `cannot write to ${dir}: ${e.message}` }); }
  const file = pathx.join(dir, `${tag.replace(/:/g, '-')}.gguf`);
  const tmp = `${file}.part`;
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const out = fsx.createWriteStream(tmp);
  req.on('data', (b) => { hash.update(b); bytes += b.length; });
  req.pipe(out);
  out.on('finish', () => {
    const digest = hash.digest('hex');
    const claimed = String(req.headers['x-sha256'] || '');
    if (claimed && claimed !== digest) { try { fsx.unlinkSync(tmp); } catch (e) { /* gone */ } return res.status(400).json({ error: `the file arrived damaged (sha256 ${digest.slice(0, 12)} ≠ ${claimed.slice(0, 12)})` }); }
    fsx.renameSync(tmp, file);
    log.info(`training: model file for ${tag} arrived (${Math.round(bytes / 1e6)} MB, ${digest.slice(0, 12)})`);
    res.json({ tag, file, bytes, digest });
  });
  out.on('error', (e) => res.status(500).json({ error: e.message }));
});

/*
 * IN PARTS. The edge in front of this host closes any single request past about a hundred
 * megabytes, and a model is five to sixteen times that. So the laptop sends numbered parts of
 * sixty-four megabytes and then asks for them to be joined; the join checks the sha256 of the
 * whole, so a part lost or doubled on the way is refused rather than served.
 */
app.put('/v1/training/models/:tag/part/:n', authed, (req, res) => {
  const tag = safeTag(req.params.tag);
  const n = Number(req.params.n);
  if (!tag || !Number.isInteger(n) || n < 0 || n > 999) return res.status(400).json({ error: 'a tag and a part number are needed' });
  const fsx = require('fs'); const pathx = require('path');
  const dir = pathx.join(MODELS_DIR(), 'uploads', `${tag.replace(/:/g, '-')}.parts`);
  try { fsx.mkdirSync(dir, { recursive: true }); } catch (e) { return res.status(500).json({ error: `cannot write to ${dir}: ${e.message}` }); }
  const file = pathx.join(dir, `part-${String(n).padStart(4, '0')}`);
  let bytes = 0;
  const out = fsx.createWriteStream(`${file}.tmp`);
  req.on('data', (b) => { bytes += b.length; });
  req.pipe(out);
  out.on('finish', () => { fsx.renameSync(`${file}.tmp`, file); res.json({ tag, part: n, bytes }); });
  out.on('error', (e) => res.status(500).json({ error: e.message }));
});
app.post('/v1/training/models/:tag/assemble', authed, async (req, res) => {
  const tag = safeTag(req.params.tag);
  const b = req.body || {};
  const parts = Number(b.parts);
  const digest = String(b.digest || '').toLowerCase();
  if (!tag || !Number.isInteger(parts) || parts < 1 || !/^[0-9a-f]{64}$/.test(digest)) return res.status(400).json({ error: 'a tag, the number of parts and the sha256 are needed' });
  const fsx = require('fs'); const pathx = require('path'); const crypto = require('crypto');
  const dir = pathx.join(MODELS_DIR(), 'uploads', `${tag.replace(/:/g, '-')}.parts`);
  const file = pathx.join(MODELS_DIR(), 'uploads', `${tag.replace(/:/g, '-')}.gguf`);
  try {
    const hash = crypto.createHash('sha256');
    const out = fsx.createWriteStream(`${file}.part`);
    let bytes = 0;
    for (let i = 0; i < parts; i++) {
      const p = pathx.join(dir, `part-${String(i).padStart(4, '0')}`);
      if (!fsx.existsSync(p)) { out.destroy(); return res.status(400).json({ error: `part ${i} of ${parts} never arrived` }); }
      await new Promise((ok, no) => { const s = fsx.createReadStream(p); s.on('data', (c) => { hash.update(c); bytes += c.length; }); s.on('error', no); s.on('end', ok); s.pipe(out, { end: false }); });
    }
    await new Promise((ok) => out.end(ok));
    const got = hash.digest('hex');
    if (got !== digest) { try { fsx.unlinkSync(`${file}.part`); } catch (e) { /* gone */ } return res.status(400).json({ error: `the joined file does not match (sha256 ${got.slice(0, 12)} ≠ ${digest.slice(0, 12)})` }); }
    fsx.renameSync(`${file}.part`, file);
    try { fsx.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* parts are spent */ }
    log.info(`training: model file for ${tag} assembled from ${parts} part(s) (${Math.round(bytes / 1e6)} MB, ${digest.slice(0, 12)})`);
    res.json({ tag, file, bytes, digest });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* Hand the file to the sidecar as a blob, then create the tag from it. Ollama's own protocol. */
async function createServedModel({ tag, digest, base = '', roundId = '' }) {
  const fsx = require('fs'); const pathx = require('path');
  const cfg = settingsStore.read();
  const host = String(cfg.studentHost || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const file = pathx.join(MODELS_DIR(), 'uploads', `${tag.replace(/:/g, '-')}.gguf`);
  if (!fsx.existsSync(file)) throw Object.assign(new Error(`no file for ${tag} has arrived yet`), { status: 404 });
  const stat = fsx.statSync(file);
  const head = await fetch(`${host}/api/blobs/sha256:${digest}`, { method: 'HEAD' });
  if (head.status !== 200) {
    const put = await fetch(`${host}/api/blobs/sha256:${digest}`, { method: 'POST', body: fsx.createReadStream(file), duplex: 'half', headers: { 'Content-Length': String(stat.size) } });
    if (!put.ok) throw new Error(`the model server refused the blob: ${put.status} ${(await put.text()).slice(0, 200)}`);
  }
  /*
   * THE TEMPLATE TRAVELS WITH THE MODEL. A GGUF handed over on its own is served with a passthrough
   * template (`{{ .Prompt }}`): the markers the model was trained on never reach it, and it answers
   * prose. The exam renders the template itself, so it reads a fine number while the served model
   * is useless. This is the same template the student was trained with, and the stop tokens that
   * end its turn.
   */
  const shape = templateFor(modelOfTag(tag));
  const made = await fetch(`${host}/api/create`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: tag, files: { [`${tag.replace(/:/g, '-')}.gguf`]: `sha256:${digest}` },
      template: shape.template, parameters: { stop: shape.stop, temperature: 0 }, stream: false }) });
  const text = await made.text();
  if (!made.ok) throw new Error(`create failed: ${made.status} ${text.slice(0, 300)}`);
  /*
   * AND THE SERVER IS ASKED WHETHER IT HAS IT. A create that answers 200 and leaves no tag is the
   * worst failure this path can have: the round is promoted, the map points at a model, and every
   * request falls back to the teacher without a word. One question settles it.
   */
  const bare = (m) => String(m || '').replace(/:latest$/, '');
  let served = [];
  try {
    const tags = await (await fetch(`${host}/api/tags`)).json();
    served = (tags.models || []).map((m) => m.name);
  } catch (e) { throw new Error(`the model server would not say what it has after creating ${tag}: ${e.message}`); }
  if (!served.some((m) => bare(m) === bare(tag))) {
    throw new Error(`the model server took ${tag} and does not have it: ${text.slice(0, 200)}`);
  }
  /* And that it holds the template: a passthrough one means every answer will be prose. */
  try {
    const shown = await (await fetch(`${host}/api/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: tag }) })).json();
    /* THAT FAMILY's marker, not ChatML's: a Gemma export carries <start_of_turn>. */
    if (!String(shown.template || '').includes(shape.marker)) {
      throw new Error(`${tag} is on the model server without its ${shape.family} chat template — it would answer prose, not tool calls`);
    }
  } catch (e) { if (/without its chat template/.test(e.message)) throw e; }
  /* The file was only ever the way in. The server holds the blob now; the copy is 500 MB of a
     twelve-gigabyte store, and twenty exports would fill it. */
  try { fsx.unlinkSync(file); } catch (e) { /* already gone */ }
  const record = { tag, digest, base, roundId, bytes: stat.size, at: new Date().toISOString() };
  try {
    const p = pathx.join(process.env.PROFILE_DIR || '/profiles', 'training', 'models.json');
    let all = []; try { all = JSON.parse(fsx.readFileSync(p, 'utf8')); } catch (e) { all = []; }
    all = [record, ...all.filter((m) => m.tag !== tag)].slice(0, 50);
    fsx.writeFileSync(p, JSON.stringify(all, null, 1));
  } catch (e) { /* the list is a courtesy */ }
  log.info(`training: ${tag} is now a model on the sidecar (${Math.round(stat.size / 1e6)} MB)`);
  /*
   * Serve it - in the shadow, where it can only be measured. It goes into the model map under the
   * scope its round trained (base, a platform, a role); autopilot moves it on when the ledger says
   * so, or a person does when autopilot is off. The base tag is also the single-model setting,
   * the shape everything read before the map existed.
   */
  try {
    const before = settingsStore.read();
    const round = training.allRounds().find((x) => x.id === roundId) || null;
    const key = trainScopes.parse((round && round.scope) || 'base').key;
    const mode = before.studentMode === 'off' ? 'shadow' : before.studentMode;
    /* A trial (not promoted) never takes the slot of a promoted model: it waits for the next slot. */
    const existing = (before.studentModels || {})[key] || '';
    const promotedNow = !!(round && round.promoted);
    const listed = (() => { try { return JSON.parse(fsx.readFileSync(pathx.join(process.env.PROFILE_DIR || '/profiles', 'training', 'models.json'), 'utf8')); } catch (e) { return []; } })();
    if (!promotedNow && !training.slotFree(key, existing, listed)) {
      log.info(`training: ${tag} stays off the map — ${existing} serves ${key} and was promoted; the trial is on the sidecar for a hand switch`);
    } else {
      const models = { ...(before.studentModels || {}), [key]: tag };
      settingsStore.write({ ...before, studentModels: models, studentMode: mode, ...(key === 'base' ? { studentModel: tag } : {}) });
      shadow.reset(tag);
      log.info(`training: serving ${tag} for ${key} (${mode}${before.autopilot === false ? '' : ', autopilot'}${promotedNow ? '' : ', a trial'})`);
    }
  } catch (e) { log.warn(`training: could not switch serving to ${tag}: ${e.message}`); }
  return { ...record, server: text.slice(0, 200) };
}
app.post('/v1/training/models/:tag/create', authed, async (req, res) => {
  try {
    const b = req.body || {};
    const tag = safeTag(req.params.tag);
    const digest = String(b.digest || '').toLowerCase();
    if (!tag || !/^[0-9a-f]{64}$/.test(digest)) return res.status(400).json({ error: 'a tag and a sha256 digest are needed' });
    res.json(await createServedModel({ tag, digest, base: b.base, roundId: b.roundId }));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ── THE GPU FLOW: the switch, the key, the rental, and what the machine says ─────────────── */
function gpuView() {
  const cfg = settingsStore.read();
  const s = gpu.state();
  return { trainOn: cfg.trainOn || 'laptop', trainHours: trainHoursNow(), trainShare: cfg.trainShare === 'work' ? 'work' : 'time', machines: (() => { try { return planNow().share; } catch (e) { return 1; } })(), provider: cfg.gpuProvider || 'runpod', keySet: !!cfg.gpuKey, keyHint: cfg.gpuKey ? `…${String(cfg.gpuKey).slice(-4)}` : '',
    gpuType: cfg.gpuType || gpu.DEFAULT_TYPE, cloud: cfg.gpuCloud || 'COMMUNITY', maxHours: Number(cfg.gpuMaxHours) || 2, hub: cfg.gpuHub || '', types: gpu.GPU_TYPES,
    pod: s.pod ? { ...s.pod, token: undefined, notes: (s.pod.notes || []).slice(-12) } : null, last: s.last ? { ...s.last, token: undefined } : null, history: s.history };
}
app.get('/v1/training/gpu', authed, (_req, res) => res.json(gpuView()));
app.post('/v1/training/gpu', authed, (req, res) => {
  try {
    const b = req.body || {};
    const before = settingsStore.read();
    const patch = {};
    if (typeof b.trainOn === 'string') patch.trainOn = b.trainOn;
    if (b.trainHours != null) patch.trainHours = Number(b.trainHours);
    if (typeof b.trainShare === 'string') patch.trainShare = b.trainShare;
    if (typeof b.key === 'string' && b.key.trim()) {
      patch.gpuKey = b.key;
      patch.gpuOwner = String((req.client && req.client.owner) || before.gpuOwner || '');
      const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
      patch.gpuHub = `${proto}://${req.get('x-forwarded-host') || req.get('host')}`;
    }
    if (typeof b.gpuType === 'string') patch.gpuType = b.gpuType;
    if (typeof b.cloud === 'string') patch.gpuCloud = b.cloud;
    if (b.maxHours != null) patch.gpuMaxHours = b.maxHours;
    settingsStore.write({ ...before, ...patch });
    const after = settingsStore.read();
    log.info(`training: rounds run on ${after.trainOn}${after.trainOn === 'gpu' ? ` (${after.gpuType}, up to ${after.gpuMaxHours} h)` : ''}`);
    res.json(gpuView());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/v1/training/gpu/destroy', authed, async (_req, res) => {
  try { res.json(await destroyRental('asked by the owner')); } catch (e) { res.status(500).json({ error: e.message }); }
});
/* From the machine itself, with its device token. */
app.post('/v1/training/gpu/note', authed, (req, res) => {
  const st = gpu.load();
  if (!st.pod) return res.json({ ok: false });
  const line = String((req.body || {}).line || '').slice(0, 300);
  st.pod.notes = [...(st.pod.notes || []), { at: new Date().toISOString(), text: line }].slice(-40);
  st.pod.lastNoteAt = new Date().toISOString();
  gpu.save(st);
  log.info(`[gpu] ${line}`);
  res.json({ ok: true });
});
app.post('/v1/training/gpu/release', authed, async (_req, res) => {
  const st = gpu.load();
  if (!st.pod) return res.json({ ok: false });
  st.pod.released = true; gpu.save(st);
  res.json({ ok: true });
  /* A moment for the response to leave before the machine underneath it goes. */
  setTimeout(() => { destroyRental('the machine asked to be destroyed').catch(() => {}); }, 5000);
});
/* The adapter, handed back so the next round can chain from it and a promotion can export it. */
app.put('/v1/training/gpu/adapter', authed, (req, res) => {
  const fsx = require('fs'); const pathx = require('path');
  const st = gpu.load();
  const name = (st.pod && st.pod.tag) || `gb-gpu-${Date.now().toString(36)}`;
  const dir = pathx.join(MODELS_DIR(), 'adapters');
  try { fsx.mkdirSync(dir, { recursive: true }); } catch (e) { return res.status(500).json({ error: e.message }); }
  const file = pathx.join(dir, `${name}.tgz`);
  const out = fsx.createWriteStream(`${file}.part`);
  let bytes = 0;
  req.on('data', (b) => { bytes += b.length; });
  req.pipe(out);
  out.on('finish', async () => {
    fsx.renameSync(`${file}.part`, file);
    /* sealed on arrival: its hash and what is inside (adapterIntegrity.js, roadmap G 2026-12-27) */
    try {
      const seal = await require('./adapterIntegrity').seal(file);
      audit(req, 'training.adapter', { target: name, detail: { evidence: seal.sha256, bytes: seal.bytes, pickle: seal.pickle, unsafePaths: seal.unsafePaths } });
      if (seal.unsafePaths.length || seal.pickle.length) log.warn(`training: adapter ${name} holds ${seal.unsafePaths.length} unsafe path(s) and ${seal.pickle.length} pickle file(s): ${[...seal.unsafePaths, ...seal.pickle].slice(0, 5).join(', ')}`);
    } catch (e) { log.warn(`training: adapter ${name} could not be sealed: ${e.message}`); }
    const round = gpuRound(st.pod);
    if (round) { try { training.setAdapter(round.id, `hub:${name}`); } catch (e) { /* the file is still there */ } }
    log.info(`training: adapter ${name} arrived from the rented machine (${Math.round(bytes / 1e6)} MB)${round ? ` for ${round.id}` : ''}`);
    res.json({ ok: true, name, bytes, round: round && round.id });
  });
  out.on('error', (e) => res.status(500).json({ error: e.message }));
});
app.get('/v1/training/adapters/:name', authed, (req, res) => {
  const fsx = require('fs'); const pathx = require('path');
  const name = String(req.params.name || '').replace(/[^a-zA-Z0-9._-]/g, '');
  const file = pathx.join(MODELS_DIR(), 'adapters', `${name}.tgz`);
  if (!name || !fsx.existsSync(file)) return res.status(404).json({ error: 'no such adapter on the hub' });
  /* served only while it matches its seal; the hash goes with it for the node to check (roadmap G 2026-12-27) */
  require('./adapterIntegrity').check(file).then((c) => {
    if (!c.ok) { log.warn(`training: refused to serve adapter ${name}: ${c.why}`); audit(req, 'training.adapter.refused', { outcome: 'refused', target: name, detail: { why: c.why, evidence: c.sha256 } }); return res.status(409).json({ error: c.why }); }
    res.set('X-Content-SHA256', c.sha256);
    res.type('application/gzip');
    fsx.createReadStream(file).pipe(res);
  }).catch((e) => res.status(500).json({ error: e.message }));
});

/*
 * ── THE SCOREBOARD ──────────────────────────────────────────────────────────────────────────────
 *
 * Every measured round, whatever model it trained, with the numbers that let two of them be
 * compared: where it started, where it finished, how lopsided it became, how many distinct tools
 * it still used, and the per-tool table. The model is a COLUMN, not a filter - the whole point is
 * to set a Qwen3 round beside a Qwen2.5 one and read the difference off one screen.
 */
app.get('/v1/training/results', authed, (req, res) => {
  try {
    const limit = Math.min(60, Math.max(1, Number(req.query.limit) || 24));
    const all = training.allRounds();
    const measured = all.filter((r) => r.result && typeof r.result.agreement_pct === 'number').slice(0, limit);
    const verdictOf = (r) => (r.promoted ? 'promoted' : (r.discarded ? 'refused' : (students.isTrial(r) ? 'measured' : r.status)));
    const rows = measured.map((r) => {
      const b = r.baseline || {}; const s = r.result || {};
      const col = s.collapse || {};
      const per = s.per_tool || {}; const was = b.per_tool || {};
      return {
        id: r.id,
        at: r.endedAt || r.startedAt || '',
        /* WHOSE ROUND THIS IS: the model, and the adapter it wore if any. */
        model: String((r.recipe && r.recipe.base) || ''),
        wore: String((r.recipe && r.recipe.adapter) || r.base || ''),
        scope: (r.scope && r.scope.key) || 'base',
        trial: students.isTrial(r),
        device: r.device || '',
        turns: r.trained || r.turns || 0,
        epochs: (r.recipe && r.recipe.epochs) || null,
        lr: (r.recipe && r.recipe.lr) || null,
        answerTokens: (r.recipe && r.recipe.answerTokens) || null,
        paper: r.paper || '',
        start: typeof b.agreement_pct === 'number' ? b.agreement_pct : null,
        after: s.agreement_pct,
        change: typeof b.agreement_pct === 'number' ? Number((s.agreement_pct - b.agreement_pct).toFixed(2)) : null,
        args: typeof s.args_agreement_pct === 'number' ? s.args_agreement_pct : null,
        unusable: typeof s.unusable_pct === 'number' ? s.unusable_pct : null,
        collapse: col.ratio != null ? Number(col.ratio) : null,
        collapseTool: String(col.tool || ''),
        distinct: col.distinct != null ? Number(col.distinct) : null,
        verdict: verdictOf(r),
        why: String(r.why || ''),
        perTool: Object.entries(per).map(([tool, v]) => ({
          tool,
          seen: v.seen,
          after: v.pct,
          before: was[tool] ? was[tool].pct : null,
          change: (was[tool] && typeof was[tool].pct === 'number' && typeof v.pct === 'number') ? Number((v.pct - was[tool].pct).toFixed(1)) : null,
        })).sort((a, b2) => b2.seen - a.seen),
      };
    });
    /* One ordering of the tools for every column, so the table reads down as well as across. */
    const seen = new Map();
    for (const r of rows) for (const p2 of r.perTool) seen.set(p2.tool, Math.max(seen.get(p2.tool) || 0, p2.seen || 0));
    const tools = [...seen.entries()].sort((a, b2) => b2[1] - a[1]).map(([tool, n]) => ({ tool, seen: n }));
    const servingRound = all.find((r) => r.promoted && (r.adapterHub || r.adapter));
    /*
     * THE NEWEST MEASUREMENT OF IT, not the one it was born with. The serving adapter scored
     * 34.55% under an exam that cut every answer off at 48 tokens and 36.72% under the one that
     * does not; quoting the first understates the bar a challenger must clear, which is the one
     * number here that must never flatter. A trial of the same adapter counts - it is a
     * measurement - and its own round's number is the fallback.
     */
    const servingBarNow = (() => {
      if (!servingRound) return null;
      const name = String(servingRound.adapterHub || servingRound.adapter || '');
      const newer = all.find((r) => r.result && typeof r.result.agreement_pct === 'number'
        && String((r.recipe && r.recipe.adapter) || '') === name
        && (Date.parse(r.endedAt || r.startedAt || '') || 0) > (Date.parse(servingRound.endedAt || servingRound.startedAt || '') || 0));
      return newer ? { from: newer.id, agreement: newer.result.agreement_pct } : null;
    })();
    res.json({
      rounds: rows,
      tools,
      /* The bar every round is judged against, named so the screen can mark it. */
      serving: servingRound ? {
        id: servingRound.id,
        model: String((servingRound.recipe && servingRound.recipe.base) || ''),
        agreement: servingBarNow ? servingBarNow.agreement : (servingRound.result || {}).agreement_pct,
        measuredBy: servingBarNow ? servingBarNow.from : servingRound.id,
        born: (servingRound.result || {}).agreement_pct,
      } : null,
      models: [...new Set(rows.map((r) => r.model).filter(Boolean))],
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/*
 * WHICH FAMILY A SERVED TAG BELONGS TO. The tag is minted from the round, and the round wrote the
 * model into its recipe, so the answer is on disk. Unknown means Qwen, which is what every export
 * so far has been.
 */
function modelOfTag(tag = '') {
  try {
    const want = String(tag || '').replace(/:latest$/, '');
    const r = training.allRounds().find((x) => {
      try { return tagFor(x) === want; } catch (e) { return false; }
    });
    return String((r && r.recipe && r.recipe.base) || '');
  } catch (e) { return ''; }
}

/*
 * THE TURN MARKERS OF ONE FAMILY, and the tokens that end a turn. Gemma has no system turn: its
 * system text goes at the top of the first user turn, exactly as evaluate.py folds it for the exam,
 * so the served prompt and the measured prompt stay the same shape.
 */
function templateFor(model = '') {
  const m = String(model || '').toLowerCase();
  if (m.includes('gemma')) {
    return {
      family: 'gemma',
      marker: '<start_of_turn>',
      template: [
        '<start_of_turn>user',
        '{{- if .System }}',
        '{{ .System }}',
        '{{ end }}',
        '{{ .Prompt }}<end_of_turn>',
        '<start_of_turn>model',
        '{{ .Response }}',
      ].join('\n'),
      stop: ['<end_of_turn>', '<start_of_turn>'],
    };
  }
  /*
   * QWEN3 REASONS UNLESS THE TEMPLATE TELLS IT NOT TO, and reasoning eats the whole answer.
   *
   * All `enable_thinking=False` does in Qwen3's own chat template - the flag evaluate.py passes
   * on every prompt it renders - is pre-fill an EMPTY reasoning block after the assistant marker,
   * so the model writes its answer straight away. Plain ChatML leaves that block out. The first
   * Qwen3 adapter exported this way answered the opening move of a real job with 1,406 characters
   * of reasoning, ran out of the 320-token budget mid-thought and parsed to nothing, while its
   * exam said 35.31%. With the block it answers the same question in 86 characters of correct
   * JSON, and in a sixth of the time.
   */
  if (m.includes('qwen3')) {
    return {
      family: 'qwen3',
      marker: '<|im_start|>',
      template: [
        '{{- if .System }}<|im_start|>system',
        '{{ .System }}<|im_end|>',
        '{{ end }}<|im_start|>user',
        '{{ .Prompt }}<|im_end|>',
        '<|im_start|>assistant',
        '<think>',
        '',
        '</think>',
        '',
        '{{ .Response }}',
      ].join('\n'),
      stop: ['<|im_end|>', '<|im_start|>'],
    };
  }
  return {
    family: 'chatml',
    marker: '<|im_start|>',
    template: [
      '{{- if .System }}<|im_start|>system',
      '{{ .System }}<|im_end|>',
      '{{ end }}<|im_start|>user',
      '{{ .Prompt }}<|im_end|>',
      '<|im_start|>assistant',
      '{{ .Response }}',
    ].join('\n'),
    stop: ['<|im_end|>', '<|im_start|>'],
  };
}

/*
 * ── SIDE BY SIDE: ONE RECORDED JOB, ONE MODEL, STEP BY STEP ─────────────────────────────────────
 *
 * The exam gives a number. This gives the answers. Every turn of a recorded job is handed to the
 * chosen model with exactly the page the teacher saw, and the two choices are set beside each
 * other. Teacher-forced: the model never navigates itself off the trail, so a single wrong step
 * costs it nothing afterwards. That is deliberately the kindest reading available, and it still
 * showed us a model that answers `read` when told to open a URL.
 *
 * Background, because a forty-step job on a processor-only sidecar takes minutes. `start` mints a
 * run, the walk fills it in, and the screen polls.
 */
const COMPARE = new Map();   // id -> { id, model, jobId, goal, steps: [...], done, error, at }
const COMPARE_KEEP = 8;

/** The recorded turns of one job, oldest first, from the set the exams are drawn from. */
function turnsOfJob(jobId, { file = '' } = {}) {
  const pathx = require('path');
  const base = process.env.PROFILE_DIR || '/profiles';
  const out = [];
  for (const name of file ? [file] : ['eval.jsonl', 'train.jsonl']) {
    const p2 = pathx.isAbsolute(name) ? name : pathx.join(base, 'traceset', name);
    let raw = '';
    try { raw = require('fs').readFileSync(p2, 'utf8'); } catch (e) { continue; }
    for (const line of raw.split('\n')) {
      if (!line || (jobId && !line.includes(jobId))) continue;
      let o; try { o = JSON.parse(line); } catch (e) { continue; }
      if (!o.meta || o.meta.jobId !== jobId) continue;
      out.push(o);
    }
    if (out.length) break;
  }
  return out.sort((a, b) => (a.meta.at || 0) - (b.meta.at || 0));
}

/** The jobs available to compare on, longest first — a long trail shows more than a short one. */
function comparableJobs({ limit = 40, q = '' } = {}) {
  const pathx = require('path');
  const base = process.env.PROFILE_DIR || '/profiles';
  const seen = new Map();
  let raw = '';
  try { raw = require('fs').readFileSync(pathx.join(base, 'traceset', 'eval.jsonl'), 'utf8'); } catch (e) { return []; }
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch (e) { continue; }
    const m = o.meta || {};
    if (!m.jobId) continue;
    let rec = seen.get(m.jobId);
    if (!rec) {
      const user = (o.messages || []).find((x) => x.role === 'user');
      const goal = String((user && user.content) || '').replace(/\s+/g, ' ').replace(/^GOAL:\s*/, '').slice(0, 160);
      rec = { jobId: m.jobId, role: m.role || '', platform: m.platform || '', goal, turns: 0 };
      seen.set(m.jobId, rec);
    }
    rec.turns++;
  }
  const want = String(q || '').toLowerCase();
  return [...seen.values()]
    .filter((r) => !want || r.goal.toLowerCase().includes(want) || r.role.toLowerCase().includes(want) || r.jobId.includes(want))
    .sort((a, b) => b.turns - a.turns)
    .slice(0, limit);
}

/** Walk one job against one model, filling the run in as it goes. */
async function walkComparison(run) {
  const host = String(settingsStore.read().studentHost || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const short = (v) => JSON.stringify(v || {}).replace(/\s+/g, ' ');
  try {
    for (let i = 0; i < run.turns.length; i++) {
      if (run.stopped) break;
      const turn = run.turns[i];
      const msgs = (turn.messages || []).filter((m) => m.role !== 'assistant');
      let gold = {}; try { gold = JSON.parse(turn.messages[turn.messages.length - 1].content || '{}'); } catch (e) { gold = {}; }
      let said = '';
      const t0 = Date.now();
      try {
        const r = await fetch(`${host}/api/chat`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: run.model, messages: llm.maskMessages(msgs), stream: false,
            options: { temperature: 0, num_predict: 400, num_ctx: 8192 } }),
        });
        const j = await r.json();
        said = String((j.message && j.message.content) || j.error || '').trim();
      } catch (e) { said = `(no answer: ${e.message})`; }
      let mine = null; try { mine = JSON.parse(said); } catch (e) { mine = null; }
      run.steps.push({
        n: i + 1,
        teacherTool: String(gold.tool || ''),
        teacherArgs: short(gold.args).slice(0, 400),
        modelTool: mine ? String(mine.tool || '') : '',
        modelArgs: mine ? short(mine.args).slice(0, 400) : '',
        raw: mine ? '' : said.replace(/\s+/g, ' ').slice(0, 400),
        same: !!(mine && mine.tool === gold.tool),
        seconds: Math.round((Date.now() - t0) / 100) / 10,
      });
      run.at = new Date().toISOString();
    }
  } catch (e) { run.error = e.message; }
  run.done = true;
  run.at = new Date().toISOString();
}

app.get('/v1/training/compare/jobs', authed, async (req, res) => {
  try {
    /*
     * WHICH MODELS CAN ANSWER: whatever the model server actually holds. A tag in the promotion
     * map that never reached the server would offer a comparison that cannot run, and the whole
     * point of this screen is to show what a model really says.
     */
    let models = [];
    try {
      const host = String(settingsStore.read().studentHost || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      const tags = await (await fetch(`${host}/api/tags`)).json();
      models = (tags.models || []).map((m) => String(m.name || m.model || '')).filter(Boolean).sort();
    } catch (e) { models = []; }
    res.json({
      jobs: comparableJobs({ q: String(req.query.q || ''), limit: Math.min(60, Number(req.query.limit) || 40) }),
      models,
      /* The model the shadow would ask, which is the only one a live comparison can use. */
      serving: Object.values(settingsStore.read().studentModels || {}).filter(Boolean),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/v1/training/compare', authed, async (req, res) => {
  const b = req.body || {};
  const model = String(b.model || '');
  const jobId = String(b.jobId || '');
  if (!model) return res.status(400).json({ error: 'which model should answer?' });
  if (!jobId) return res.status(400).json({ error: 'which recorded job should it walk?' });
  const turns = turnsOfJob(jobId).slice(0, Math.min(60, Math.max(1, Number(b.steps) || 40)));
  if (!turns.length) return res.status(404).json({ error: `no recorded turns for ${jobId}` });
  const user = (turns[0].messages || []).find((x) => x.role === 'user');
  const run = {
    id: `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
    model, jobId, role: turns[0].meta.role || '', platform: turns[0].meta.platform || '',
    goal: String((user && user.content) || '').replace(/\s+/g, ' ').replace(/^GOAL:\s*/, '').slice(0, 400),
    total: turns.length, steps: [], done: false, stopped: false, error: '',
    at: new Date().toISOString(), turns,
  };
  COMPARE.set(run.id, run);
  /* Keep the last few and no more: each holds a job's worth of prompts. */
  for (const k of [...COMPARE.keys()].slice(0, Math.max(0, COMPARE.size - COMPARE_KEEP))) COMPARE.delete(k);
  walkComparison(run).catch((e) => { run.error = e.message; run.done = true; });
  const { turns: _t, ...view } = run;
  res.status(201).json(view);
});

/*
 * ── SIDE BY SIDE ON A PROMPT YOU TYPE ───────────────────────────────────────────────────────────
 *
 * The teacher works the prompt for real; the chosen model is asked the same question at each step.
 * That is the shadow, which already exists and already keeps both answers per step - so this
 * starts an ordinary job and reads the shadow's record of it rather than asking the model a second
 * time down a second code path.
 *
 * Two preconditions, both stated rather than worked around: the model must be the one the shadow
 * asks (the serving model for its scope), and the teacher must have credit, because the teacher is
 * what drives the job.
 */
app.post('/v1/training/compare/live', authed, async (req, res) => {
  const b = req.body || {};
  const prompt = String(b.prompt || '').trim();
  const model = String(b.model || '');
  if (!prompt) return res.status(400).json({ error: 'what should they both be asked to do?' });
  if (!model) return res.status(400).json({ error: 'which model should answer beside the teacher?' });

  /* THE SHADOW ASKS WHOEVER SERVES. Comparing a model the shadow will not ask would compare
     nothing, so say which one it is instead of running a job that proves it. */
  const bare = (m) => String(m || '').replace(/:latest$/, '');
  const configured = Object.values(settingsStore.read().studentModels || {}).map(bare);
  if (!configured.includes(bare(model))) {
    return res.status(409).json({
      error: `the shadow asks the serving model, and ${model} is not one of them (${configured.join(', ') || 'none is set'})`,
      hint: 'set it as the served model for its scope first, then run this',
      configured,
    });
  }

  let jobId = '';
  try {
    const started = await fetch(`${publicUrlOf(req)}/v1/agent/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authorization: req.headers.authorization || '' },
      body: JSON.stringify({ goal: prompt, role: String(b.role || 'general'), unattended: true,
        ...(b.maxSteps ? { maxSteps: Number(b.maxSteps) } : {}) }),
    });
    const j = await started.json().catch(() => ({}));
    if (!started.ok) return res.status(started.status).json({ error: `the job would not start: ${j.error || started.status}` });
    jobId = String(j.jobId || j.id || '');
    if (!jobId) return res.status(502).json({ error: 'the job started but did not say which one it is' });
  } catch (e) { return res.status(502).json({ error: `the job would not start: ${e.message}` }); }

  const run = {
    id: `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
    mode: 'live', model, jobId, role: String(b.role || 'general'), platform: '',
    goal: prompt.slice(0, 400), total: 0, steps: [], done: false, stopped: false, error: '',
    at: new Date().toISOString(), turns: [],
  };
  COMPARE.set(run.id, run);
  for (const k of [...COMPARE.keys()].slice(0, Math.max(0, COMPARE.size - COMPARE_KEEP))) COMPARE.delete(k);
  res.status(201).json({ ...run, turns: undefined });
});

/*
 * A live run's steps are the shadow's own record for that job: one row per step with what the
 * teacher did and what the model said. Read at poll time rather than copied, so a job still
 * running shows what it has so far.
 */
function liveSteps(run) {
  let recent = [];
  try { recent = (shadow.load(run.model).recent) || []; } catch (e) { recent = []; }
  const mine = recent.filter((r) => r.jobId === run.jobId).sort((a, b) => (a.step || 0) - (b.step || 0));
  return mine.map((r, i) => {
    const split = (s) => {
      const text = String(s || '');
      const sp = text.indexOf(' ');
      return sp < 0 ? { tool: text, args: '' } : { tool: text.slice(0, sp), args: text.slice(sp + 1) };
    };
    const teach = split(r.teacher);
    const stud = String(r.student || '') === '(nothing usable)' ? { tool: '', args: '' } : split(r.student);
    return {
      n: r.step || i + 1,
      teacherTool: teach.tool, teacherArgs: teach.args,
      modelTool: stud.tool, modelArgs: stud.args,
      raw: stud.tool ? '' : '(nothing usable)',
      same: !!r.agree, seconds: 0,
    };
  });
}

app.get('/v1/training/compare/:id', authed, (req, res) => {
  const run = COMPARE.get(String(req.params.id));
  if (!run) return res.status(404).json({ error: 'no such comparison' });
  const { turns: _t, ...view } = run;
  /* A live run's steps live in the shadow's record and grow while the job runs. */
  const steps = run.mode === 'live' ? liveSteps(run) : run.steps;
  const same = steps.filter((s) => s.same).length;
  let done = run.done;
  if (run.mode === 'live') {
    try { const job = jobs.get(run.jobId); done = !!(job && job.status && job.status !== 'running'); } catch (e) { done = run.done; }
  }
  res.json({ ...view, steps, total: run.mode === 'live' ? steps.length : run.total, done, same, different: steps.length - same });
});

app.post('/v1/training/compare/:id/stop', authed, (req, res) => {
  const run = COMPARE.get(String(req.params.id));
  if (!run) return res.status(404).json({ error: 'no such comparison' });
  run.stopped = true;
  res.json({ ok: true });
});

/*
 * ── SERVE AN ADAPTER WITHOUT PROMOTING IT ──────────────────────────────────────────────────────
 *
 * A round that did not win still produced a model, and a score is not a demonstration. This puts
 * any round's adapter on the model server so it can be given a real job, and changes nothing
 * else: no promotion, no serving map, no scope. Any online machine will do - the adapter travels
 * by name from the hub - and the base it merges into is the MODEL from the round's recipe, not
 * `round.base`, which for a continuation is the adapter it started from.
 */
app.post('/v1/training/rounds/:id/export', authed, async (req, res) => {
  try {
    const r = training.allRounds().find((x) => x.id === req.params.id);
    if (!r) return res.status(404).json({ error: 'no such round' });
    const adapter = String(r.adapterHub || (String(r.adapter || '').startsWith('hub:') ? r.adapter : '') || '');
    if (!adapter) return res.status(409).json({ error: 'this round left no adapter on the hub — only the machine that trained it ever had one' });
    const model = String((r.recipe && r.recipe.base) || '');
    if (!model) return res.status(409).json({ error: 'this round did not record which model it trained, so there is nothing to merge into' });
    const asked = String((req.body || {}).device || '');
    const able = (deviceHub.deviceList() || []).filter((d) => d.online && d.caps && (d.caps.trainer || (d.caps.features || []).includes('train_export')));
    const dev = asked ? able.find((d) => String(d.name).toLowerCase() === asked.toLowerCase() || d.deviceId === asked) : (able.find((d) => d.caps.gpu) || able[0]);
    if (!dev) return res.status(409).json({ error: asked ? `${asked} is not online` : 'no machine is online that can export' });
    const tag = String((req.body || {}).tag || '') || tagFor(r);
    const out = await deviceHub.runCommand(dev.deviceId, {
      path: '/v1/train_export',
      body: { adapter, tag, base: model, roundId: r.id },
    }, 30000);
    const said = out && typeof out === 'object' ? out : {};
    log.info(`training: export of ${r.id} (${model}) as ${tag} on ${dev.name} — ${said.started ? 'started' : `refused: ${said.error || 'no reason given'}`}`);
    res.json({ asked: !!said.started, tag, device: dev.name, model, adapter, error: said.error || '' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* The model map: every scope with its data, its coverage, what serves for it and what it earned. */
app.get('/v1/training/scopes', authed, (_req, res) => {
  try { const now = planNow(); res.json({ scopes: now.scopes, platformMap: platformMap.state(), sliceTurns: now.sizing.batchTurns, sizing: now.sizing }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/v1/training/platform-map', authed, (req, res) => {
  try {
    const m = platformMap.load();
    const name = String(req.query.platform || '');
    res.json(name ? { platform: name, text: platformMap.textOf(m, name), data: (m.platforms || {})[name] || null } : { ...platformMap.state(), texts: Object.fromEntries(Object.keys(m.platforms || {}).map((p) => [p, platformMap.textOf(m, p)])) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/v1/training/serving', authed, async (_req, res) => {
  try { res.json(await servingState()); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/v1/training/serving', authed, async (req, res) => {
  try {
    const b = req.body || {};
    const before = settingsStore.read();
    const patch = {};
    if (typeof b.mode === 'string') patch.studentMode = b.mode;
    if (typeof b.model === 'string') patch.studentModel = b.model;
    if (b.share != null) patch.studentShare = b.share;
    if (typeof b.host === 'string') patch.studentHost = b.host;
    if (typeof b.autopilot === 'boolean') patch.autopilot = b.autopilot;
    /* One entry of the map by hand: {models: {"platform:facebook": "gb-facebook-x"}}; '' removes. */
    if (b.models && typeof b.models === 'object') {
      const next = { ...(before.studentModels || {}) };
      for (const [k, v] of Object.entries(b.models)) { if (typeof v === 'string' && v.trim()) next[k] = v.trim(); else delete next[k]; }
      patch.studentModels = next;
    }
    settingsStore.write({ ...before, ...patch });
    const after = settingsStore.read();
    if (patch.studentModel && patch.studentModel !== before.studentModel) shadow.reset(after.studentModel);
    log.info(`training: serving ${after.studentMode} with ${after.studentModel || '(no model)'} at ${after.studentShare}%`);
    res.json(await servingState());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/*
 * THE TEACHER JUDGES THE OLD RUNS - judge.js says what and why. A switch, a state, and while it
 * is on, three runs a minute through the same key ring the walks use; a spent ring means a
 * quiet minute, never a failed run. Every judgement is written on the step under `judged`.
 */
app.get('/v1/training/judge', authed, (_req, res) => res.json(judge.state()));
app.post('/v1/training/judge', authed, (req, res) => {
  const st = judge.setOn(!!(req.body || {}).on);
  log.info(`training: teacher judging old runs ${st.on ? 'ON' : 'OFF'}`);
  res.json(judge.state());
});
let judging = false;
const judgeMem = { queue: null, found: [], scanNext: 0 };
async function judgeTick() {
  if (judging) return;
  const st = judge.load();
  if (!st.on) return;
  const cfg = settingsStore.readAuto();
  if (!cfg.llmModel) return;
  const ks = agent.keyState(cfg);
  if (ks.total > 0 && ks.usable === 0) { st.lastWhy = 'the model allowance is spent — waiting'; judge.save(st); return; }
  judging = true;
  try {
    if (!judgeMem.queue) {
      const r = judge.scan(jobs.DIR, st, { from: judgeMem.scanNext, limit: 300 });
      judgeMem.found.push(...r.found); judgeMem.scanNext = r.next;
      if (!r.done) { st.lastWhy = `counting the runs to judge — ${r.next} of ${r.total} read`; judge.save(st); return; }
      judgeMem.queue = judge.order(judgeMem.found); judgeMem.found = []; judgeMem.scanNext = 0;
      st.left = judgeMem.queue.length;
      if (!judgeMem.queue.length) { st.on = false; st.lastWhy = 'every sighted run has been judged'; judge.save(st); judgeMem.queue = null; return; }
      st.lastWhy = `${st.left} run(s) to judge`; judge.save(st);
    }
    const ring = agent.ringFor(cfg);
    let n = 0;
    while (judgeMem.queue.length && n < judge.PER_TICK) {
      const entry = judgeMem.queue.shift();
      const job = resight.loadJob(jobs.DIR, entry.id);
      if (!job || !judge.wants(job, st.doneJobs)) continue;
      n++;
      let text = '';
      try {
        const key = ring.current();
        const r = await llm.chat({ host: cfg.llmHost, model: cfg.llmModel, key, messages: judge.promptFor(job), tools: [], timeoutMs: 90000, options: { temperature: 0 } });
        text = String((r && r.content) || '');
        st.calls++;
      } catch (e) {
        st.failed++;
        const { isSpent } = require('./keyring');
        if (isSpent(e)) { ring.spend(ring.current(), e.message); st.lastWhy = 'a key ran out — the ring moved on'; }
        else if (e.status === 401 || e.status === 403) { ring.reject(ring.current(), e.message); st.lastWhy = 'a key was rejected'; }
        else st.lastWhy = `the teacher did not answer: ${String(e.message).slice(0, 100)}`;
        judgeMem.queue.unshift(entry);
        break;
      }
      const out = judge.apply(job, judge.parse(text), { model: cfg.llmModel, annotate: (j, s, extra) => jobs.annotate(j, s, extra) });
      st.doneJobs[job.id] = new Date().toISOString();
      st.runs++; st.steps += out.landed; st.wrong += out.wrong;
      st.reasons += (job.steps || []).filter((s) => s && s.judged && s.judged.reason).length;
      st.lastAt = new Date().toISOString();
      st.lastWhy = `${out.landed} of ${out.asked} steps judged on ${job.id} (${out.wrong} wrong)`;
    }
    st.left = judgeMem.queue.length;
    judge.save(st);
    if (!judgeMem.queue.length) judgeMem.queue = null;
  } catch (e) { log.warn(`[judge] ${e.message}`); }
  finally { judging = false; }
}
setInterval(() => { judgeTick().catch(() => {}); }, 60000).unref?.();
/* The browser profiles' caches are cleared in profiles with no running browser, every 6 hours (2026-12-29:
   uncapped caches filled /profiles to 100% and broke saving, training uploads and adapters). */
require('./profileCachePrune').start({ profileDir: process.env.PROFILE_DIR || '/profiles', log });

/*
 * THE RUNS, FOR THE DATA BROWSER. A page of the recent runs with their grade and how much of
 * each is sighted and judged; one run with its steps, the page each read (its head), and every
 * verdict on each step; and a person's label on a step, which outranks the rest in the set.
 */
app.get('/v1/training/runs', authed, (req, res) => {
  const fsx = require('fs'); const pathx = require('path');
  const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 60));
  let files = [];
  try { files = fsx.readdirSync(jobs.DIR).filter((f) => f.endsWith('.json')).map((f) => ({ f, m: fsx.statSync(pathx.join(jobs.DIR, f)).mtimeMs })).sort((a, b) => b.m - a.m).slice(0, limit * 2); } catch (e) { files = []; }
  const out = [];
  for (const { f } of files) {
    if (out.length >= limit) break;
    let j; try { j = JSON.parse(fsx.readFileSync(pathx.join(jobs.DIR, f), 'utf8')); } catch (e) { continue; }
    const steps = j.steps || [];
    const calls = steps.filter((s) => s && s.kind === 'tool' && s.tool);
    const tools = {}; for (const s of calls) tools[s.tool] = (tools[s.tool] || 0) + 1;
    out.push({
      id: j.id, goal: String(j.goal || '').slice(0, 200), role: j.role || 'general', profile: j.profile || '', status: j.status || '', createdAt: j.createdAt || '',
      tier: (j.verdict && j.verdict.tier) || '', grade: (() => { try { return require('./quality').gradeOf(j, (j.verdict && j.verdict.tier) || 'void'); } catch (e) { return ''; } })(),
      calls: calls.length, sighted: steps.filter((s) => s && s.content).length, judged: calls.filter((s) => s.judged).length, human: calls.filter((s) => s.human).length,
      wrong: calls.filter((s) => (s.human && s.human.verdict === 'wrong') || (s.judged && s.judged.verdict === 'wrong')).length,
      tools: Object.entries(tools).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${k} ${n}`),
    });
  }
  res.json({ runs: out });
});
app.get('/v1/training/runs/:id', authed, (req, res) => {
  const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const j = resight.loadJob(jobs.DIR, id);
  if (!j) return res.status(404).json({ error: 'no such run' });
  const steps = (j.steps || []).map((s, n) => (s || {})).map((s, n) => ({
    n, kind: s.kind, text: String(s.text || '').slice(0, 300), tool: s.tool || '', args: s.tool ? JSON.stringify(s.args || {}).slice(0, 300) : '',
    content: s.content ? String(s.content).slice(0, 600) : '', marks: s.marks ? String(s.marks).split('\n').length : 0, at: s.at || '',
    judged: s.judged ? { verdict: s.judged.verdict, why: s.judged.why || '', reason: s.judged.reason || '' } : null,
    human: s.human ? { verdict: s.human.verdict, at: s.human.at || '' } : null,
    resighted: !!(s.resighted && s.content),
  }));
  res.json({ id: j.id, goal: j.goal || '', role: j.role || 'general', profile: j.profile || '', status: j.status || '', createdAt: j.createdAt || '', report: String(j.report || '').slice(0, 800),
    tier: (j.verdict && j.verdict.tier) || '', why: (j.verdict && Array.isArray(j.verdict.why) ? j.verdict.why : []).slice(0, 3), steps });
});
app.post('/v1/training/runs/:id/steps/:n/label', authed, (req, res) => {
  const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const n = Number(req.params.n);
  const verdict = String((req.body || {}).verdict || '');
  if (!['good', 'wrong', 'clear'].includes(verdict)) return res.status(400).json({ error: 'verdict must be good, wrong or clear' });
  const j = resight.loadJob(jobs.DIR, id);
  if (!j || !Number.isInteger(n) || !j.steps || !j.steps[n]) return res.status(404).json({ error: 'no such step' });
  const step = j.steps[n];
  if (verdict === 'clear') { delete step.human; jobs.annotate(j, step, {}); }
  else jobs.annotate(j, step, { human: { verdict, at: new Date().toISOString(), by: String((req.client && req.client.owner) || '') } });
  log.info(`training: a person marked step ${n} of ${id} ${verdict}`);
  res.json({ ok: true, n, human: step.human || null });
});

/* The six checks on their own, with the per-tool coverage under them. */
app.get('/v1/training/readiness', authed, (_req, res) => {
  try { const n = planNow(); res.json({ readiness: n.readiness, coverage: n.coverage, plan: n.plan }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/v1/training/plan', authed, (_req, res) => {
  try { res.json(planNow().plan); } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * ACT ON THE DECISION.
 *
 * `force` is the owner pressing "run a round now": it skips the reasons to WAIT (not enough new
 * data, the set already covered) but never the reasons it CANNOT run — no machine, no set, a round
 * already going. Those are not preferences.
 */
/*
 * RENT A CARD FOR THIS ROUND - see gpu.js. The machine gets a device token of the owner who
 * saved the key, the same scripts the laptops fetch, and one script to run; it reports as a
 * device named gpu-runpod, hands its adapter back, exports a model, and asks to be destroyed.
 * The hub destroys it anyway when the round ends, when it goes silent, or past the hours allowed.
 */
async function rentRound({ plan } = {}) {
  const cfg = settingsStore.read();
  const st = gpu.load();
  if (st.pod) return { run: false, why: `a rented machine is already on a round (${st.pod.id}, since ${String(st.pod.since).slice(11, 16)})` };
  if (!cfg.gpuKey) return { run: false, why: 'no GPU provider key is saved' };
  if (!cfg.gpuOwner || !cfg.gpuHub) return { run: false, why: 'save the GPU key from the app once, so the machine knows whose it is and where the cluster is' };
  const rec = deviceTokens.mint(keys, { owner: cfg.gpuOwner, deviceId: 'gpu-runpod', name: 'GPU (rented)' });
  auditLog.record('device.enroll', { actor: { owner: cfg.gpuOwner, via: 'gpu-start' }, target: rec.deviceId, detail: { name: rec.name, scope: rec.scope } });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(2, 12);
  const tag = `gb-gpu-${stamp}`;
  /* Chain from what is serving only when the adapter lives on the hub; a laptop path is not
     reachable from a rented machine, and a round from the base is still a round. */
  const chain = (plan && plan.base && /^hub:/.test(String(plan.base))) ? String(plan.base) : '';
  const script = gpu.bootstrap({ hub: cfg.gpuHub, token: rec.token, deviceName: 'gpu-runpod', hours: Number(cfg.gpuMaxHours) || 2, adapter: chain, tag });
  const request = gpu.requestFor({ name: `gb-round ${tag}`, gpuType: cfg.gpuType, cloud: cfg.gpuCloud, script });
  let pod;
  try { pod = await gpu.rent({ key: cfg.gpuKey, request }); }
  catch (e) { log.warn(`training: could not rent a card - ${e.message}`); return { run: false, why: `could not rent a card: ${e.message}` }; }
  st.pod = { id: pod.id, provider: 'runpod', gpuType: cfg.gpuType, cloud: cfg.gpuCloud, since: new Date().toISOString(), costPerHr: pod.costPerHr || null, tag, chain, notes: [], lastNoteAt: '' };
  gpu.save(st);
  log.info(`training: rented ${cfg.gpuType} (${pod.id}) for a round as ${tag} — ${plan && plan.why}`);
  return { run: true, why: (plan && plan.why) || '', device: 'GPU (rented)', pod: pod.id, tag };
}

/** End the rental, with the reason on the record. Idempotent. */
async function destroyRental(why = '') {
  const cfg = settingsStore.read();
  const st = gpu.load();
  if (!st.pod) return { ended: false, why: 'nothing is rented' };
  const pod = st.pod;
  let ok = true, err = '';
  try { await gpu.destroy({ key: cfg.gpuKey, id: pod.id }); } catch (e) { ok = e.status === 404; err = e.message; }
  const ended = new Date().toISOString();
  const hours = (Date.parse(ended) - Date.parse(pod.since)) / 3600000;
  st.last = { ...pod, notes: undefined, endedAt: ended, why: String(why).slice(0, 200), hours: Math.round(hours * 100) / 100, cost: pod.costPerHr ? Math.round(hours * pod.costPerHr * 100) / 100 : null, destroyed: ok, error: err.slice(0, 160) };
  st.history = [...(st.history || []), st.last].slice(-30);
  if (ok) st.pod = null; else st.pod = { ...pod, destroyFailed: err.slice(0, 160) };
  gpu.save(st);
  try { deviceTokens.revoke(keys, cfg.gpuOwner, 'gpu-runpod'); } catch (e) { /* the token dies with the machine either way */ }
  log[ok ? 'info' : 'warn'](`training: rental ${pod.id} ${ok ? 'destroyed' : 'NOT destroyed (' + err + ')'} — ${why}`);
  return { ended: ok, why, cost: st.last.cost, hours: st.last.hours, error: err };
}

/* The newest round the rented machine reported, if any. */
function gpuRound(pod) {
  if (!pod) return null;
  return training.allRounds().find((r) => /^gpu-/i.test(String(r.device || '')) && Date.parse(r.startedAt || '') >= Date.parse(pod.since || '') - 60000) || null;
}

/* THE WATCH. Three minutes: a rented machine nobody is watching is the expensive mistake. */
setInterval(() => {
  (async () => {
    const st = gpu.load();
    if (!st.pod) return;
    const cfg = settingsStore.read();
    const round = gpuRound(st.pod);
    const why = gpu.shouldEnd({ pod: st.pod, round, maxHours: Number(cfg.gpuMaxHours) || 2 });
    if (why) await destroyRental(why);
  })().catch((e) => log.warn(`[gpu] watch: ${e.message}`));
}, 3 * 60 * 1000).unref?.();

async function dispatchRound({ force = false, scope = '', student = '', device = '', bf16 = false, loraR = 0, loraAlpha = 0, epochs = 0, slice = 0, fromScratch = false } = {}) {
  const { plan: planned, usable } = planNow();
  let plan = planned;
  /*
   * ASKED FOR BY NAME. A named scope replaces the planner's pick and carries its own start - the
   * adapter that scope would chain from - so the round is the ordinary round, chosen by a person.
   * A named student is passed to the machine as the model to train; without one the trainer uses
   * its own, which is what every round has done so far.
   */
  if (scope) {
    const rows = scopesNow({ serving: null });
    const row = (rows || []).find((s) => s.key === scope);
    if (!row) return { run: false, why: `no scope called ${scope}` };
    plan = { ...plan, run: true, scope: row, base: training.adapterFor(row).adapter || '', why: `asked for by hand: ${scope}${student ? ` on ${student}` : ''}` };
  }
  if (!plan.run && !force) return plan;
  if (!plan.run && force) {
    const hard = /already running|no machine|no training set|still reading/.test(plan.why || '');
    if (hard) return { ...plan, forced: true };
  }
  /* The scope this round trains, written down for the device to draw against (training.js). */
  /*
   * THE BATCH AND THE HOURS FOLLOW THE MODE. `time`: the round length is the batch's, so each of
   * N machines runs 1/N of it on 1/N of the turns and the batch is done in 1/N of the time.
   * `work`: each machine runs the full round length, the batch is N times the turns.
   */
  const share = Math.max(1, plan.share || 1);
  const mode = settingsStore.read().trainShare === 'work' ? 'work' : 'time';
  /* The batch id is minted HERE, so a second machine handed its share before the first one has
     registered joins the same batch; a round that starts one alone keeps this id as well. */
  const batch = plan.batch || (share > 1 ? `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}` : '');
  const hoursEach = mode === 'time' ? trainHoursNow() / share : trainHoursNow();
  /*
   * THE SHARE IS CUT TO THE MACHINE'S HOURS AT THREE EPOCHS, from the speed it reported on its
   * last round (sizing.js). The batch had a floor of 120 turns; on a CPU a 1.5 h share cannot
   * pass 60 turns three times, and the trainer shortened its schedule to 3 of 12 steps. The
   * epochs are not what gives; the turns are.
   */
  /*
   * THE MACHINE FIRST, BECAUSE THE SIZE DEPENDS ON IT. A named one when two cards are up and the
   * second round must not be offered to the first; otherwise the planner's, or the first free
   * one. Choosing after the sizing is what sized a rented card as a laptop and handed it
   * thirty-six turns for three hours.
   */
  const asked = device ? usable.find((t) => t.online && (String(t.name).toLowerCase() === device.toLowerCase() || t.deviceId === device)) : null;
  if (device && !asked) return { run: false, why: `no machine called ${device} is online and allowed` };
  const free = usable.find((t) => t.online) || {};
  const dev = asked ? { ...plan, device: asked.name, deviceId: asked.deviceId }
    : (plan.device ? plan : { ...plan, device: free.name, deviceId: free.deviceId });
  const onGpu = settingsStore.read().trainOn === 'gpu';
  if (!dev.deviceId && !onGpu) return { run: false, why: 'no machine is connected that can train' };

  const sizing = require('./sizing');
  const gpuNode = !!((deviceHub.deviceList() || []).find((d) => String(d.name || '').toLowerCase() === String(dev.device || '').toLowerCase() && d.caps && d.caps.gpu));
  const speed = sizing.secPerTurnFor(dev.device, training.allRounds(), { gpu: gpuNode });
  const perMachine = sizing.turnsFor({ hours: hoursEach, secPerTurn: speed });
  const batchTurns = perMachine * share;
  training.setPending({ scope: plan.scope || 'base', device: dev.device || (onGpu ? 'gpu-runpod' : ''), base: fromScratch ? '' : (plan.base || ''), batch, share, turns: perMachine, hours: hoursEach, mode, student });
  if (onGpu) return rentRound({ plan });
  /*
   * A RETRY CONTINUES FROM THE CHECKPOINT, NOT FROM ZERO. A round that died or was stopped on
   * this machine, on this scope, within a day, and left its last checkpoint behind (the app
   * reports the path when it reports the death) is where the next round on that machine starts.
   * Twelve hours of a laptop are not thrown away for a crash in the eleventh.
   */
  let base = dev.base || '';
  /* FROM SCRATCH, WHEN A PERSON SAYS SO. A re-roll of a lost adapter must not continue from whatever the
     scope points at - on 2026-12-29 that was a promoted adapter whose file no longer existed. */
  if (fromScratch) base = '';
  /*
   * AND NOT ANOTHER MODEL'S ADAPTER. Shapes come from the network underneath, so a start that
   * belongs to a different student does not degrade - it fails at load, in a rented hour. A new
   * student correctly starts from nothing; it has nothing of its own yet.
   */
  if (student && base) {
    const owner = training.studentOf(base);
    if (owner && owner !== student) {
      log.info(`training: ${String(base).slice(0, 40)} belongs to ${owner}, not ${student} — starting ${student} from the bare model`);
      base = '';
    }
  }
  /*
   * A START NOBODY CAN REACH IS NOT A START. `hub:<round>` travels to any machine; a directory on
   * the laptop or the rented session that trained it does not, and a round told to continue from
   * one that is not there dies at load. Another machine starts from the parent instead, and says so.
   */
  if (base && !/^(hub:|merge:)/.test(String(base))) {
    const owner = training.allRounds().find((r) => r.adapter === base || r.adapterLocal === base);
    const mine = owner && String(owner.device || '').toLowerCase() === String(dev.device || '').toLowerCase();
    if (!mine) {
      log.warn(`training: ${dev.device} cannot continue from ${String(base).slice(0, 60)} (it lives on ${owner ? owner.device : 'another machine'}) — starting from the bare model`);
      base = '';
    }
  }
  let carried = '';
  if (!base && !fromScratch) {
    const key = (plan.scope && plan.scope.key) || 'base';
    /*
     * THE CHECKPOINT TRAVELS. From the same machine, its local path; from any machine, the
     * checkpoint the round uploaded as it went (a GPU session that was cut short leaves nothing
     * on disk, so a node uploads every half hour). A stopped round is not continued.
     */
    const sameDevice = (r) => String(r.device || '').toLowerCase() === String(dev.device || '').toLowerCase();
    const recent = (r) => (Date.parse(r.endedAt || '') || 0) > Date.now() - 24 * 3600 * 1000;
    const prev = training.allRounds().find((r) => r.status === 'failed' && !r.discarded
      && ((r.scope && r.scope.key) || 'base') === key && recent(r)
      /* A checkpoint is another model's too: only this student's own is worth continuing. */
      && (!student || String((r.recipe && r.recipe.base) || '') === student)
      && ((sameDevice(r) && r.adapter && !/^hub:/.test(String(r.adapter))) || r.adapterLast || (r.adapter && /^hub:/.test(String(r.adapter)))));
    if (prev) {
      base = (sameDevice(prev) && prev.adapter && !/^hub:/.test(String(prev.adapter))) ? prev.adapter : (prev.adapterLast || prev.adapter);
      carried = prev.id;
    }
  }
  try {
    const reply = await deviceHub.runCommand(dev.deviceId, {
      path: '/v1/train_round',
      /*
       * TWELVE HOURS, NOT SIX, AND THE ROUND THAT PROVED IT SAID SO ITSELF.
       *
       * The first round to run this path end to end finished with the line "trained on 229 turns
       * in 361 min - the time budget ran out", and its loss was still falling: -0.96 per 100 turns
       * over its last twelve reports against -0.14 across the whole round. It ended on its lowest
       * figure of the night. Nothing had converged; the clock simply stopped it.
       *
       * 229 turns is 13% of a 1,800-turn slice and about 1% of the corpus. At the measured rate,
       * roughly 0.6 turns a minute on a CPU, twelve hours reaches something near 430 - still only a
       * quarter of one slice, which is why coverage-driven chaining exists and why this is a
       * budget rather than a fix.
       *
       * Still an env var, because a machine that has to close its lid at midnight needs a shorter
       * one and that is a property of the machine, not of the method.
       */
      body: {
        base,
        /* The model to train, when a person named one. The trainer's own default stands otherwise. */
        ...(student ? { model: student } : {}),
        /* And in half precision, which anything much larger than the incumbent needs to fit. */
        ...(bf16 ? { bf16: true } : {}),
        hours: Math.max(0.5, Math.round(hoursEach * 4) / 4),
        /*
         * A CONTINUATION TAKES A SMALLER STEP. From nothing, the full rate is right. From an
         * adapter that already serves, the full rate overwrites it: the first platform round
         * continued from base at 2e-4 and knocked `read` from 75% to 62%. A fifth of the rate adds
         * without erasing. The trainer's own default stands when nothing is sent.
         */
        ...(base ? { lr: CONTINUE_LR } : {}),
        /*
         * HYPERPARAMETERS A PERSON SET FOR THIS ONE ROUND, forwarded to the trainer when given and
         * nothing otherwise (the trainer's own defaults then stand, so every other round is unchanged).
         * Used to re-roll a lost adapter at a bigger size: the whole set (slice), more LoRA capacity
         * (loraR/loraAlpha), and the passes over it (epochs).
         */
        ...(loraR ? { loraR } : {}),
        ...(loraAlpha ? { loraAlpha } : {}),
        ...(epochs ? { epochs } : {}),
        ...(slice ? { slice } : {}),
      },
    }, 30000);
    /* The machine answers whether it took the round; a refusal is a refusal, not a hand-over. */
    const said = reply && typeof reply === 'object' ? reply : {};
    if (said.error || said.ok === false) {
      training.clearPending(dev.device);
      log.warn(`training: ${dev.device} would not take the round — ${said.error || 'it said no'}`);
      return { run: false, why: `${dev.device} would not take it: ${said.error || 'it said no'}` };
    }
    log.info(`training: handed a round to ${dev.device} — ${plan.why}${carried ? ` (continuing from ${carried}'s checkpoint)` : ''}${batch ? ` (batch ${batch}, ${share} machines, ${Math.round(hoursEach * 100) / 100} h each)` : ''} — ${perMachine} turns at ${speed} s a turn, ${sizing.EPOCHS} epochs`);
    return { run: true, why: plan.why, device: dev.device, scope: plan.scope || null, base, carried, batch, share, mode, hours: hoursEach, turns: perMachine, forced: !!force };
  } catch (e) {
    log.warn(`training: ${dev.device} would not take the round — ${e.message}`);
    return { run: false, why: `${dev.device} would not take it: ${e.message}` };
  }
}

/** Hand a round to every machine that can take one right now, one after another, until the plan says no. */
async function dispatchAll() {
  const out = [];
  for (let i = 0; i < 8; i++) {
    const d = await dispatchRound({});
    out.push(d);
    if (!d.run) break;
  }
  return out;
}

app.post('/v1/training/dispatch', authed, async (req, res) => {
  const b = req.body || {};
  try { res.json(await dispatchRound({ force: !!b.force, scope: String(b.scope || ''), student: String(b.student || ''), device: String(b.device || ''), bf16: !!b.bf16, loraR: Number(b.loraR) || 0, loraAlpha: Number(b.loraAlpha) || 0, epochs: Number(b.epochs) || 0, slice: Number(b.slice) || 0, fromScratch: !!b.fromScratch })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * THE TICK. Ten minutes, because nothing here is urgent and a round is hours long.
 *
 * Deliberately not a clock-based schedule. "Train at 2am" is the wrong rule for machines in unknown
 * places with lids that close; "train when there is something to learn and a machine free to learn
 * it" is true at any hour and needs no timezone.
 */
/*
 * MODAL BY ITSELF. With the auto switch on, the hub keeps one Modal node up whenever the loop is
 * on and there is something to learn - the node leaves when idle, and it is not restarted within
 * an hour of a start that got no round, so a loop that is waiting for data does not burn credit.
 */
async function modalTick() {
  const cfg = settingsStore.read();
  if (!cfg.modalAuto || !cfg.modalTokenId || !cfg.modalTokenSecret || !training.autoOn()) return;
  const st = nodes.modalState();
  if (st.starting) return;
  const list = (deviceHub.deviceList() || []);
  const online = list.some((d) => d.online && d.caps && d.caps.node === 'modal');
  if (online) return;
  const lastStart = Date.parse(st.lastStart || '') || 0;
  const ranSince = training.allRounds().some((r) => String(r.device || '').startsWith('Modal') && (Date.parse(r.startedAt || '') || 0) > lastStart);
  if (lastStart && !ranSince && Date.now() - lastStart < 60 * 60 * 1000) return;
  const { scopes } = planNow();
  const want = (scopes || []).some((s) => (Number(s.sighted) || 0) - (Number(s.seen) || 0) > 0);
  if (!want) return;
  await modalStartNow(null, 'by itself — something to learn and no node online');
}
const trainingTick = () => {
  try {
    modalTick().catch((e) => log.warn(`training: modal tick — ${e.message}`));
    if (!training.autoOn()) return;
    const { plan } = planNow();
    /* The set has to exist before anything can be decided about it, and it should be rebuilt as
       late as possible so a round learns from everything recorded up to the moment it starts. */
    if (/no training set/.test(plan.why || '')) { buildSet(null); return; }
    if (!plan.run) return;
    /*
     * NO REBUILD WHILE A BATCH IS OPEN. A rebuilt set starts a fresh slice ledger, so a second
     * share drawn after a rebuild could hold the same turns as the first - the two shares of one
     * batch must come from one build. The set is rebuilt only when nothing is running or pending;
     * otherwise the free machines are handed their shares of the build that is already in use.
     */
    /* A batch whose shares are in and whose merge never started (no machine was free when the
       last share arrived) is merged first: the merge is the batch's last step, not a new round. */
    for (const id of training.batchesAwaitingMerge()) mergeIfReady(id).catch((e) => log.warn(`training: merge retry — ${e.message}`));
    /* A dispatch the machine never turned into a round (its push was lost — a Colab node whose tab
       reloaded, a share that died mid-fetch) would otherwise sit for PENDING_MS and block every
       fresh dispatch while a live machine stands idle. Drop the unclaimed ones first, so the pass
       below dispatches afresh to whoever is online. */
    const freed = training.dropUnclaimedPendings();
    if (freed.length) log.info(`training: dropped ${freed.length} unclaimed dispatch(es) nobody turned into a round — ${freed.join(', ')}`);
    const open = training.allRounds().some((r) => r.status === 'running') || training.pendingList().length > 0;
    if (open) { dispatchAll().catch(() => {}); return; }
    /* Every free machine in one pass: the second laptop gets its share now, not in ten minutes. */
    buildSet((ok) => { if (ok) dispatchAll().catch(() => {}); });
  } catch (e) { /* a scheduler that throws must not take the browser with it */ }
};
/*
 * ONE TRIAL AT A TIME, AND NEVER BESIDE A ROUND.
 *
 * A trial is cheap but it is not free: it holds the rented card for as long as it takes to answer
 * three hundred questions. So it waits for a machine that is doing nothing at all - no round
 * running anywhere, no share dispatched and unclaimed - and takes the queue one at a time. It
 * never starts a round; it cannot, because a measure-only round asks for no turns.
 */
/* The trial handed over most recently, until its round shows up. See the wait below. */
const TRIAL_SENT = { id: '', at: 0 };
async function trialTick() {
  try {
    const want = students.next();
    if (!want) return;
    const busy = training.allRounds().some((r) => r.status === 'running') || training.pendingList().length > 0;
    if (busy) return;
    /*
     * AND A TRIAL JUST SENT IS NOT A ROUND YET. The trainer registers only once it has the paper,
     * which is seconds away, and until then "no round running" is true and this would hand the
     * same machine a second candidate. So: wait for the round to appear, or ten minutes, whichever
     * comes first - a trial that never registers must not block the queue for ever.
     */
    if (TRIAL_SENT.id && Date.now() - TRIAL_SENT.at < 10 * 60 * 1000) {
      const c = students.candidate(TRIAL_SENT.id);
      const showed = c && training.allRounds().some((r) => students.isTrial(r)
        && String(r.recipe.base || '') === c.model
        && String(r.recipe.adapter || '') === String(c.adapter || '')
        && (Date.parse(r.startedAt || '') || 0) > TRIAL_SENT.at - 60000);
      if (!showed) return;
    }
    const able = (deviceHub.deviceList() || []).filter((d) => d.online && d.caps && d.caps.trainer);
    /* The rented card first: a trial on a laptop's processor would take most of a day. */
    const dev = able.find((d) => d.caps.gpu) || able[0];
    if (!dev) return;
    /* A candidate is a model and the adapter it wears; `base` is how the node names the second. */
    const c = students.candidate(want);
    if (!c) { students.shift(want); return; }
    log.info(`[students] trial of ${c.name} (${c.model}${c.adapter ? ` wearing ${c.adapter}` : ' bare'}) on ${dev.name || dev.deviceId}`);
    const reply = await deviceHub.runCommand(dev.deviceId, {
      path: '/v1/train_round',
      body: { model: c.model, base: c.adapter || '', measureOnly: true, hours: 1 },
    }, 30000);
    const said = reply && typeof reply === 'object' ? reply : {};
    if (said.error || said.ok === false || said.started === false) {
      log.warn(`[students] ${dev.name || dev.deviceId} refused the trial of ${want}: ${said.error || 'no reason given'}`);
      return;
    }
    students.shift(want);
    TRIAL_SENT.id = want;
    TRIAL_SENT.at = Date.now();
  } catch (e) { log.warn(`[students] ${e.message}`); }
}
setInterval(() => { trialTick().catch(() => {}); }, 60 * 1000).unref?.();
setInterval(trainingTick, 10 * 60 * 1000);
/* And once soon after boot: a deploy restarts the clock, and a share waiting for the tick must not wait ten more minutes for it. */
setTimeout(trainingTick, 60 * 1000).unref?.();

/*
 * ── COLLECTING TRAINING DATA BY ITSELF ─────────────────────────────────────────────────────────
 *
 * Every run in this corpus was typed by the owner and waited for. That is why there are 2,313 of
 * them after months rather than after a week, and why `open` has four thousand examples while
 * `choose_option` had TWO until a prompt was written by hand this afternoon to exercise it.
 *
 * So the browser performs that loop instead: one walk at a time, the next starting when the last
 * ends, with the prompts chosen from what the set is measurably SHORT of. The decision itself and
 * everything it refuses live in harvest.js as pure functions, and are tested there.
 *
 * It hands work to startWalk, the same path the chat uses, rather than driving the agent directly.
 * A second walk machine would drift: its own budgets, its own journalling, and a bug to fix twice.
 */
const harvest = require('./harvest');
const resight = require('./resight');
const coverage = require('./coverage');
const shadow = require('./shadow');
const gpu = require('./gpu');
const judge = require('./judge');
const readiness = require('./readiness');

/**
 * One browser, one walk - but only a walk that is actually ALIVE holds it.
 *
 * This used to ask jobs.listAll() for anything with status 'running'. 160 jobs carry that status
 * on this install and the oldest has carried it for twenty-eight days, because a pod roll cuts a
 * walk off and nothing writes it an ending. The collector saw a permanently busy browser and never
 * dispatched once: the toggle was on, seven prompts were queued, and nothing happened.
 *
 * The rule lives in harvest.busyFrom, where it is tested. It reads the store directly rather than
 * listAll, which summarises steps to a COUNT - so the last step's timestamp, the only evidence of
 * life there is, is not in the rows listAll returns.
 */
function browserBusy() {
  try { return harvest.busyFrom(jobs.jobs.values()); } catch (e) { return false; }
}

/*
 * Per-tool counts read straight off the built set, because that is where the gap actually is —
 * not off the corpus, which includes turns the builder threw away. A hundred-odd megabytes to read
 * and it happens once per batch of prompts, so it is cheaper than being wrong about the gaps.
 */
function toolCountsFromSet() {
  try {
    const p = require('path').join(process.env.PROFILE_DIR || '/profiles', 'traceset', 'train.jsonl');
    const { toolOf } = require('./slice');
    const out = {};
    for (const line of require('fs').readFileSync(p, 'utf8').split(String.fromCharCode(10))) {
      if (!line.trim()) continue;
      const tool = toolOf(line);
      if (tool) out[tool] = (out[tool] || 0) + 1;
    }
    return out;
  } catch (e) { return {}; }
}

/*
 * ASK FOR MORE PROMPTS, grounded in the gaps.
 *
 * Guarded against overlapping calls: the tick runs every minute and a model call takes ten to
 * thirty seconds, so without the flag a slow answer would be asked for three times and the queue
 * would fill with three copies of the same batch.
 */
let refillingPrompts = false;
async function refillPrompts(want) {
  if (refillingPrompts) return { asked: false, why: 'already asking' };
  refillingPrompts = true;
  try {
    const cfg = settingsStore.readAuto();
    if (!cfg.llmModel) return { asked: false, why: 'no model is configured' };
    const known = (agent.TOOLS || []).map((x) => (x.function || x).name).filter(Boolean);
    /* Thin means thin in SIGHTED examples: a tool with two thousand blind turns and none it can
       learn from is a gap. The readiness engine names them; the gap list keeps the counts. */
    const perTool = {};
    try { for (const row of readinessNow().coverage.perTool) perTool[row.tool] = row.sighted; } catch (e) { Object.assign(perTool, toolCountsFromSet()); }
    const gaps = harvest.gapsFrom({ perTool, known });
    /* The thin ROLES too - a role is data, and one added this morning is a gap by noon. */
    let roleGaps = [];
    let roleNames = null;
    try {
      const cov = coverage.cached(require('path').join(process.env.PROFILE_DIR || '/profiles', 'traceset', 'train.jsonl'));
      const list = roles.list().map((r) => ({ name: r.name, platform: trainScopes.platformOf(r.name), label: r.label, description: r.description, prompt: r.prompt }));
      roleNames = new Set(list.map((r) => String(r.name).toLowerCase()));
      roleGaps = harvest.roleGapsFrom({ perRole: cov.perRole || {}, roles: list, floor: Math.max(120, Math.round(trainHoursNow() * 40 / 3)) });
    } catch (e) { roleGaps = []; }
    const s = harvest.load();
    const messages = harvest.askFor({ gaps, roleGaps, history: s.history || [], want: Math.max(4, Math.min(20, Number(want) || 8)) });

    /*
     * THE BACKUP KEY, HERE TOO.
     *
     * The first version took cfg.llmKey or the first of llmKeys and called llm.chat with it. The
     * WALKS were fine — they go through startWalk into askWithRetry, which has rung the keyring
     * primary-first since the day a single weekly allowance took the whole factory offline. But
     * asking for prompts went straight to llm.chat, which has no ring.
     *
     * So on the day the primary runs out, the walks carry on with the backup and the prompts stop
     * arriving. The queue drains, decide() answers "nothing queued", and the collector sits
     * switched ON doing nothing at all — no error on the screen, because nothing failed except a
     * refill nobody was watching. A silent stall is the worst of the shapes this could take.
     *
     * Eight lines rather than a shared helper: askWithRetry sends the full 67-tool catalogue with
     * every call, which is wrong for a request that wants prose back, and keyring.js is explicitly
     * written to be used directly like this.
     */
    const { isSpent } = require('./keyring');
    /* THE SAME RING THE WALKS USE. A ring built fresh here forgot every spend and rejection the
       walks had just recorded, and asked the spent account again on every tick. */
    const ring = agent.ringFor(cfg);
    let key = ring.current();
    if (!key && ring.size > 0) return { asked: false, why: 'every model key was rejected — check the keys in Settings' };
    for (let attempt = 0; attempt < Math.max(1, ring.size); attempt++) {
      let reply;
      try {
        reply = await llm.chat({ host: cfg.llmHost, model: cfg.llmModel, key, messages, timeoutMs: 90000 });
      } catch (e) {
        if (e.status === 401 || e.status === 403) {
          const next = ring.reject(key, e.message);
          if (next && next !== key) {
            key = next;
            log.warn('[harvest] that model key was rejected — asking with the next key');
            continue;
          }
          return { asked: false, why: `the API key was rejected (${e.status}) — check the keys in Settings` };
        }
        if (!isSpent(e)) throw e;
        const next = ring.spend(key, e.message);
        if (next && next !== key) {
          key = next;
          log.info('[harvest] that account is out of allowance for this period — asking with the next key');
          continue;
        }
        /* Every key is spent. The collector stays ON and waits: the tick asks the ring before
           every walk and the spent keys are tried again after they rest. Switching off here made
           a reset allowance sit unused until somebody noticed the switch. */
        log.warn('[harvest] every key is out of allowance — waiting, the collector stays on');
        return { asked: false, why: 'every model key is out of allowance — waiting for the allowance to reset' };
      }
      const lines = String((reply && reply.content) || '').split(String.fromCharCode(10));
      const { kept, rejected, roleOf } = harvest.vet(lines, { history: s.history || [], roles: roleNames });
      const aiming = gaps.slice(0, 8).map((g) => `${g.tool} (${g.examples})`).concat(roleGaps.filter((g) => !g.needsRealUse).slice(0, 4).map((g) => `role ${g.role} (${g.examples})`));
      const queued = harvest.push(kept, aiming, roleOf);
      log.info(`[harvest] asked for prompts: ${kept.length} kept, ${rejected.length} refused, ${queued} queued`);
      for (const r of rejected.slice(0, 4)) log.info(`[harvest] refused — ${r.why}: ${r.prompt}`);
      return { asked: true, kept: kept.length, rejected, queued, aiming: gaps.slice(0, 8) };
    }
    return { asked: false, why: 'no key answered' };
  } catch (e) {
    log.warn(`[harvest] could not get prompts — ${e.message}`);
    return { asked: false, why: e.message };
  } finally { refillingPrompts = false; }
}

/*
 * ── THE PLATFORM AND ROLE COLLECTOR (practice.js) ──────────────────────────────────────────────
 *
 * The loop above is the base collector: public sites, no login, no role. This one takes the
 * thinnest role whose platform has a profile with a saved login, asks the teacher for tasks that
 * role would be handed, and runs them AS that role IN that profile - one walk at a time, never
 * while automatic acting is on, never an account task. Its turns land on the role and on the
 * platform, which is what a platform or a role adapter trains on.
 */
function loginsNow() {
  const base = process.env.PROFILE_DIR || '/profiles';
  const out = [];
  let names = [];
  try { names = require('fs').readdirSync(base); } catch (e) { names = []; }
  for (const name of names) {
    if (/^(training|traceset|jobs|roles|recordings|files|assets|sessions|operator|device-runs|file-assets|people|lost\+found|cust_)/.test(name) || /\./.test(name)) continue;
    let login = false;
    try { login = profiles.hasLogin(name); } catch (e) { login = false; }
    if (!login) continue;
    const platform = practice.platformOfProfile(name, trainScopes.normalizeSite);
    if (platform && platform !== trainScopes.BASE) out.push({ profile: name, platform });
  }
  /* Only the platforms a role works on: a cookie jar for a site no role knows is not a place to
     practise, and forty of them on the screen would hide the six that matter. */
  let known = null;
  try { known = new Set(roles.list().map((r) => trainScopes.platformOf(r.name))); } catch (e) { known = null; }
  return known ? out.filter((l) => known.has(l.platform)) : out;
}
function practiceState() {
  try {
    const alive = harvest.liveFrom(jobs.jobs.values());
    return { ...practice.state({ busy: alive.count > 0, keys: agent.keyState(settingsStore.read()) }), logins: loginsNow(), autoAct: !!settingsStore.read().autoAct };
  } catch (e) { return { on: practice.on(), error: e.message }; }
}
app.get('/v1/training/practice', authed, (_req, res) => res.json(practiceState()));
app.post('/v1/training/practice', authed, (req, res) => {
  const on = practice.setOn(!!(req.body || {}).on);
  log.info(`[practice] ${on ? 'ON' : 'OFF'}`);
  res.json(practiceState());
});

/** One ask of the teacher through the walks' key ring; null when no key can answer. */
async function askRing(messages) {
  const cfg = settingsStore.readAuto();
  if (!cfg.llmModel) return null;
  const { isSpent } = require('./keyring');
  const ring = agent.ringFor(cfg);
  let key = ring.current();
  if (!key && ring.size > 0) return null;
  for (let attempt = 0; attempt < Math.max(1, ring.size); attempt++) {
    try {
      return await llm.chat({ host: cfg.llmHost, model: cfg.llmModel, key, messages, timeoutMs: 90000 });
    } catch (e) {
      if (e.status === 401 || e.status === 403) { const next = ring.reject(key, e.message); if (next && next !== key) { key = next; continue; } return null; }
      if (!isSpent(e)) throw e;
      const next = ring.spend(key, e.message);
      if (next && next !== key) { key = next; continue; }
      return null;
    }
  }
  return null;
}

/* The map exists from the first boot after this shipped, not from the first rebuild after it. */
try {
  const trainFile = require('path').join(process.env.PROFILE_DIR || '/profiles', 'traceset', 'train.jsonl');
  if (!require('fs').existsSync(platformMap.FILE()) && require('fs').existsSync(trainFile)) {
    setTimeout(() => { try { platformMap.rebuild(trainFile); log.info('[training] platform map built'); } catch (e) { /* next build */ } }, 20000).unref?.();
  }
} catch (e) { /* the map is a courtesy */ }

let practising = false;
setInterval(() => {
  (async () => {
    if (!practice.on() || practising) return;
    practising = true;
    try {
      const cfg = settingsStore.readAuto();
      if (!cfg.llmModel) return;
      const s = practice.load();
      const alive = harvest.liveFrom(jobs.jobs.values());
      const gate = practice.decide({ on: true, autoAct: !!cfg.autoAct, busy: false, live: 0, queued: 1, recent: s.recent, keys: agent.keyState(cfg) });
      if (!gate.run) return;   // acting on, cap reached, or keys spent - nothing to plan
      /* The thin roles, and which of them has a signed-in platform to practise on. */
      const cov = coverage.cached(require('path').join(process.env.PROFILE_DIR || '/profiles', 'traceset', 'train.jsonl'));
      const list = roles.list().map((r) => ({ name: r.name, platform: trainScopes.platformOf(r.name), label: r.label, description: r.description, prompt: r.prompt }));
      const gaps = harvest.roleGapsFrom({ perRole: cov.perRole || {}, roles: list, floor: Math.max(120, Math.round(trainHoursNow() * 40 / 3)) });
      const plan = practice.planFor({ gaps, logins: loginsNow(), perRole: s.perRole || {} });
      if (!plan.role) return;
      /* Tasks for that role, asked once and kept per role. */
      if (!(s.queue || []).some((q) => q.role === plan.role)) {
        const rec = list.find((r) => r.name === plan.role) || { name: plan.role };
        const reply = await askRing(practice.askFor({ role: rec, platform: plan.platform, history: s.history || [], want: 6 }));
        if (!reply) { log.warn('[practice] no key could ask for tasks — waiting'); return; }
        const { kept, rejected } = practice.vet(String(reply.content || '').split(String.fromCharCode(10)), { history: s.history || [] });
        const n = practice.push(plan.role, plan.platform, plan.profile, kept);
        log.info(`[practice] ${plan.role}: ${n} task(s) queued, ${rejected.length} refused`);
        for (const r of rejected.slice(0, 3)) log.info(`[practice] refused — ${r.why}: ${r.prompt}`);
        if (!n) return;
      }
      /* One walk, in the platform's own profile, as the role. */
      if (alive.profiles.includes(plan.profile) || profileBusy(plan.profile)) return;
      const go = practice.decide({ on: true, autoAct: !!cfg.autoAct, busy: false, live: 0, queued: 1, recent: s.recent, keys: agent.keyState(cfg) });
      if (!go.run) return;
      const task = practice.take(plan.role);
      if (!task) return;
      const ctx = operatorContext();
      const out = await ctx.startWalk({ goal: task.prompt, ask: task.prompt, profile: task.profile, role: task.role, maxSteps: 40, maxPages: 12 });
      if (out && out.error) {
        log.warn(`[practice] walk refused — ${out.error}`);
        if (/allowance|no model key|quota/i.test(String(out.error))) practice.stop(out.error);
        return;
      }
      if (out && out.jobId) practice.attachJob(out.jobId);
      log.info(`[practice] ${task.role} in ${task.profile}: ${String(task.prompt).slice(0, 80)}`);
    } catch (e) {
      log.warn(`[practice] ${e.message}`);
    } finally { practising = false; }
  })();
}, 60 * 1000);

/*
 * THE LOOP. A minute, because a walk takes two to ten and the cost of checking is nothing.
 *
 * Refilling and dispatching are deliberately independent: the queue is topped up while there are
 * still prompts in it, so the loop never stands idle waiting for a model to answer.
 */
setInterval(() => {
  (async () => {
    try {
      if (!harvest.on()) return;
      const s = harvest.load();
      if ((s.queue || []).length <= harvest.QUEUE_LOW) refillPrompts(8).catch(() => {});
      /*
       * Several walks at once, each in its own login-less profile. A profile holds one session,
       * so width means profiles; and unattended work must not sit in a profile that holds a real
       * login - the collector used to walk in `google`, which does. These four are empty.
       */
      const PUBLIC = String(process.env.HARVEST_PROFILES || 'default,ghostbrowser,livetest,hn').split(',').map((x) => x.trim()).filter(Boolean);
      const alive = harvest.liveFrom(jobs.jobs.values());
      const free = PUBLIC.filter((p) => !alive.profiles.includes(p) && !profileBusy(p));
      if (!settingsStore.readAuto().llmModel) return;
      const plan = harvest.decide({ on: true, live: alive.count, queue: s.queue, recent: s.recent, keys: agent.keyState(settingsStore.read()) });
      if (!plan.run) return;
      if (!free.length) return;
      /*
       * The prompt is BOTH the ask and the goal, and that is the best shape there is for training:
       * no assistant expanded it, so what the set records is exactly a sentence a person would type.
       * The profile is the public one — unattended work never touches a logged-in account.
       */
      const taken = harvest.take(null);
      if (!taken) return;
      const prompt = typeof taken === 'string' ? taken : taken.prompt;
      /* A task written for a specialist runs AS that specialist, so its turns land on that role. */
      const walkRole = typeof taken === 'string' ? undefined : taken.role;
      const ctx = operatorContext();
      /* The batch was written against the current gaps; every walk of it is pointed at them. */
      const hintTools = require('./steer').toolsOfAim(s.aiming || []).slice(0, 4);
      const out = await ctx.startWalk({ goal: prompt, ask: prompt, profile: free[0], role: walkRole, maxSteps: 40, maxPages: 12, hintTools });
      if (out && out.error) {
        log.warn(`[harvest] walk refused — ${out.error}`);
        /* An empty account is the one error worth stopping for: every further walk would be void
           and the only lesson in them is what a billing failure looks like. */
        if (/allowance|no model key|quota/i.test(String(out.error))) harvest.stop(out.error);
        return;
      }
      /* The id belongs against the prompt that made it: take() ran before startWalk answered, so
         without this the history reads "(no id)" and an audit has to match runs by goal text. */
      if (out && out.jobId) harvest.attachJob(out.jobId);
      log.info(`[harvest] walk ${out && out.jobId}: ${String(prompt).slice(0, 90)}`);
    } catch (e) { /* a collector that throws must not take the browser with it */ }
  })();
}, 60 * 1000);

/*
 * WHAT EACH COLLECTED PROMPT ACTUALLY BECAME.
 *
 * harvest.js keeps the prompts and knows nothing about jobs or verdicts, deliberately - it is a pure
 * module with tests and no stores. But a page that says "31 prompts collected" and nothing else is a
 * page nobody can act on: the only question worth asking of a collector is whether what it collected
 * was any GOOD, and that answer lives on the jobs.
 *
 * Reads the STORED verdict rather than re-judging. It was computed at the moment the job finished,
 * with the file store and the workflow runs in reach, and evidence ages - a captured file is cleaned
 * up, a run rolls out of its window - so judging again later gives a worse answer than the one
 * already on the record. jobs.judge would also write and persist, which a screen must never do.
 *
 * A run still going says so. A run whose job has been trimmed out of the store says that too, rather
 * than reading as one that produced nothing.
 */
function harvestRuns(limit = 40) {
  const s = harvest.load();
  const quality = require('./quality');
  const rows = (s.history || []).slice(-limit).reverse();
  const out = [];
  const tally = {};
  for (const h of rows) {
    const row = { at: h.at, prompt: String(h.prompt || '').slice(0, 300), jobId: h.jobId || '' };
    const j = h.jobId ? jobs.get(h.jobId) : null;
    if (!j) {
      row.state = h.jobId ? 'no longer on record' : 'not recorded';
      out.push(row);
      continue;
    }
    row.status = j.status;
    row.calls = (j.steps || []).filter((x) => x && x.kind === 'tool').length;
    const counts = {};
    for (const x of (j.steps || [])) if (x && x.kind === 'tool' && x.tool) counts[x.tool] = (counts[x.tool] || 0) + 1;
    row.tools = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${k} ${n}`);
    if (j.status === 'running') { row.state = 'running'; out.push(row); continue; }
    const v = j.verdict || null;
    if (!v) { row.state = 'unjudged'; out.push(row); continue; }
    row.tier = v.tier || '';
    row.grade = quality.gradeOf(j, v.tier);
    row.why = (v.why && v.why.length) ? String(v.why[0]).slice(0, 120) : (v.voidReason || '');
    row.state = row.grade;
    tally[row.grade] = (tally[row.grade] || 0) + 1;
    out.push(row);
  }
  return { runs: out, tally };
}

/** The toggle. Off by default, and nothing here starts spending on its own. */
/* What each live walk is doing right now - the profile, the goal, how far it is. The card
   said "3 live" and nothing else, and "on" beside a number is not a state anyone can act on. */
function withWalks(s) {
  const walks = [];
  try {
    const mine = new Set(((harvest.load().history) || []).map((h) => h && h.jobId).filter(Boolean));
    for (const j of jobs.jobs.values()) {
      if (!j || j.status !== 'running' || !mine.has(j.id)) continue;
      const steps = j.steps || [];
      walks.push({ jobId: j.id, profile: j.profile || '', goal: String(j.goal || '').slice(0, 160), steps: steps.length,
        since: j.createdAt || '', last: steps.length ? String(steps[steps.length - 1].text || '').slice(0, 120) : '' });
    }
  } catch (e) { /* the list is a courtesy */ }
  return { ...s, walks };
}
app.get('/v1/harvest/state', authed, (_req, res) => {
  try { res.json({ ...withWalks(harvest.state({ busy: false, live: harvest.liveFrom(jobs.jobs.values()).count, keys: agent.keyState(settingsStore.read()) })), ...harvestRuns(40) }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/v1/harvest/on', authed, (req, res) => {
  const v = harvest.setOn(!!(req.body || {}).on);
  log.info(`training: collecting data by itself is ${v ? 'ON' : 'off'}`);
  res.json({ ...withWalks(harvest.state({ busy: false, live: harvest.liveFrom(jobs.jobs.values()).count, keys: agent.keyState(settingsStore.read()) })), ...harvestRuns(40) });
});
/** Ask for a batch now — the owner wanting to see what it would choose, without waiting a minute. */
app.post('/v1/harvest/refill', authed, async (req, res) => {
  const out = await refillPrompts((req.body || {}).want);
  res.json({ ...out, state: withWalks(harvest.state({ busy: false, live: harvest.liveFrom(jobs.jobs.values()).count, keys: agent.keyState(settingsStore.read()) })) });
});

/** The owner allowing, or forbidding, one machine to train. Default is forbidden. */
app.post('/v1/training/trainers/:deviceId', authed, (req, res) => {
  const on = training.setTrainer(req.params.deviceId, !!(req.body || {}).on);
  log.info(`training: ${req.params.deviceId} is ${on ? 'allowed' : 'not allowed'} to train`);
  res.json({ deviceId: req.params.deviceId, on });
});

/**
 * SET A MACHINE UP TO TRAIN — the command that makes an unable machine able.
 *
 * Offered by every desktop node, not only ready ones, because this is what builds the environment
 * in the first place. It refuses on a full disk rather than failing half way through a
 * two-gigabyte download, and it reports what it is doing as it goes.
 */
/* The tail of a machine's round log, from the machine (a node answers /v1/train_log; a laptop app that has it too). */
app.get('/v1/training/trainers/:deviceId/log', authed, async (req, res) => {
  try {
    const out = await deviceHub.runCommand(req.params.deviceId, { path: '/v1/train_log', body: { lines: Math.min(400, Number(req.query.lines) || 80) } }, 20000);
    res.json({ ok: true, lines: (out && out.lines) || '', error: out && out.error ? out.error : '' });
  } catch (e) { res.status(502).json({ ok: false, error: e.message }); }
});
/*
 * ── CHOOSING THE STUDENT ────────────────────────────────────────────────────────────────────────
 *
 * Every candidate sits the same paper, bare, and the numbers decide. A trial trains nothing and
 * claims no turns, so these are safe to run against a corpus that is not growing. What a trial
 * settles and what it does not is written at the top of students.js.
 */
app.get('/v1/training/students', authed, (req, res) => {
  try { res.json(students.list(training.allRounds())); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/v1/training/students/trial', authed, (req, res) => {
  const body = req.body || {};
  const want = Array.isArray(body.models) && body.models.length ? body.models : students.CANDIDATES.map((c) => c.id);
  try {
    const queued = students.queue(want);
    log.info(`[students] queued for trial: ${queued.join(', ')}`);
    trialTick().catch(() => {});
    res.json({ queued });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/v1/training/students/clear', authed, (req, res) => {
  res.json({ queued: students.clear() });
});
app.post('/v1/training/trainers/:deviceId/setup', authed, async (req, res) => {
  try {
    const out = await deviceHub.runCommand(req.params.deviceId, { path: '/v1/train_setup', body: {} }, 30000);
    res.json({ asked: true, reply: out });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

/**
 * THE SLICE — the turns one round should train on, and nothing else.
 *
 * A trainer never receives the whole set. It is 141 MB, a round reaches about seven hundred turns
 * of it, and "whichever laptop is connected" has to include the one with four gigabytes free.
 * Drawing here also makes two machines' slices disjoint by construction; two devices sampling
 * independently would overlap and the second laptop would add almost nothing, silently.
 */
app.get('/v1/training/slice', authed, (req, res) => {
  try {
    const pathx = require('path');
    const base = process.env.PROFILE_DIR || '/profiles';
    const file = pathx.join(base, 'traceset', 'train.jsonl');
    if (!require('fs').existsSync(file)) return res.status(404).json({ error: 'the set has not been built yet' });
    const manifest = JSON.parse(require('fs').readFileSync(pathx.join(base, 'traceset', 'manifest.json'), 'utf8'));
    /* What this scope's model gets wrong, so the draw can train it (weakness.js). */
    const scopeKey = training.scopeOfRound(String(req.query.round || ''), String(req.query.device || ''));
    /*
     * WHO IS ASKING. The learned ledger is per student, so the draw must know which model this
     * round trains: the pending share says so before the round registers, the round's own recipe
     * afterwards. Silence means the incumbent, which is what every round so far has been.
     */
    const studentAsking = (() => {
      const rid = String(req.query.round || '');
      if (rid) { const r = training.allRounds().find((x) => x.id === rid); if (r && r.recipe && r.recipe.base) return String(r.recipe.base); }
      const p = training.peekPending(String(req.query.device || ''));
      return (p && p.student) ? String(p.student) : '';
    })();
    const weights = (() => {
      try {
        const key = require('./trainScopes').parse(scopeKey || 'base').key;
        /* Weighted by THIS student's own exam where it has one - see weakness.forScope. */
        return require('./weakness').forScope({ rounds: training.allRounds(), shadow: shadow.all(), model: (settingsStore.read().studentModels || {})[key] || '', key, student: studentAsking });
      } catch (e) { return null; }
    })();
    const s = require('./slice').draw({
      file, builtAt: manifest.builtAt, student: studentAsking,
      want: (() => { const asked = Math.min(5000, Math.max(50, Number(req.query.turns) || 700)); const p = training.peekPending(); return p && p.turns > 0 && !p.merge ? Math.min(asked, Math.max(20, p.turns)) : asked; })(),
      /* The round's id once registered; before that, the pending share of the machine asking, so
         the ledger says which share of which batch holds each line. */
      roundId: String(req.query.round || '') || (() => { const p = training.peekPending(String(req.query.device || '')); return p ? `${p.batch || 'single'}@${p.device}` : ''; })(),
      /* The round's scope, or the pending dispatch's when the round is not registered yet. */
      scope: scopeKey,
      weights,
    });
    res.set('X-Slice-Count', String(s.count));
    res.set('X-Slice-Remaining', String(s.remaining));
    res.set('X-Slice-Scope', String(s.scope || 'base'));
    res.type('application/x-ndjson').send(s.jsonl);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * THE SCORING TURNS — the same ones every time, on purpose.
 *
 * Comparing two rounds is only meaningful on identical turns, so this is deterministic and small:
 * the first N of the evaluation split, which was already cut BY JOB so no job contributes to both
 * training and scoring. A megabyte, not twenty-one.
 */
app.get('/v1/training/evalslice', authed, (req, res) => {
  try {
    const pathx = require('path');
    const file = pathx.join(process.env.PROFILE_DIR || '/profiles', 'traceset', 'eval.jsonl');
    if (!require('fs').existsSync(file)) return res.status(404).json({ error: 'the set has not been built yet' });
    const want = Math.min(1000, Math.max(20, Number(req.query.turns) || 120));
    /*
     * A SAMPLE of the split, not the top of it. Taking the first N rows looked deterministic and
     * cheap, and it was both, but the split is ordered job by job — so the first 150 rows were a
     * few whole jobs. Measured on the set of 2026-09-23: 39.3% of the exam was `dig` and `open`,
     * which is 15% of what a round trains on, did not appear at all. A round could fix its entire
     * tool distribution and be marked almost solely on one research tool.
     */
    const s = require('./slice').exam({ file, want, scope: training.scopeOfRound(String(req.query.round || ''), String(req.query.device || '')) });
    res.set('X-Exam-Count', String(s.count));
    res.set('X-Exam-Scope', String(s.scope || 'base'));
    /* The paper's identity: the set it came from. A rebuilt set is a new paper and a new baseline. */
    try { res.set('X-Exam-Paper', String(JSON.parse(require('fs').readFileSync(pathx.join(process.env.PROFILE_DIR || '/profiles', 'traceset', 'manifest.json'), 'utf8')).builtAt || '')); } catch (e) { /* no manifest, no paper id */ }
    res.set('X-Exam-Tools', JSON.stringify(s.tools).slice(0, 900));
    res.type('application/x-ndjson').send(s.jsonl);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * THE ROUND SCRIPTS, so a machine that has never trained can become one that does.
 *
 * They live in the image rather than on any one laptop, which is what makes "whichever laptop is
 * connected" true. Without this the second machine needs somebody to walk over with a USB stick,
 * and the setup is only automatic on the machine that happened to be built first.
 */
/*
 * ── GPU NODES ────────────────────────────────────────────────────────────────────────────────
 * A machine made of a Python session with a GPU (nodes.js). The owner mints a join code; the
 * script for it comes with the hub, a device token and a name filled in; the session runs it and
 * is a machine. Modal is started from here with the owner's token.
 */
const nodes = require('./nodes');
const publicUrlOf = (req) => {
  const env = String(process.env.GHOST_PUBLIC_URL || '').trim();
  if (env) return env.replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
};
app.post('/v1/training/nodes/join', authed, (req, res) => {
  const owner = req.client && req.client.owner; if (!owner) return res.status(401).json({ error: 'sign in first' });
  const b = req.body || {};
  const kind = nodes.KINDS.includes(b.kind) ? b.kind : 'gpu';
  const deviceId = `node-${kind}-${require('crypto').randomBytes(6).toString('hex')}`;
  const name = String(b.name || '').trim().slice(0, 60) || `${nodes.LABEL[kind]} node`;
  const rec = deviceTokens.mint(keys, { owner, deviceId, name });
  auditLog.record('device.enroll', { actor: { owner, via: 'machine-join' }, target: rec.deviceId, detail: { name: rec.name, scope: rec.scope } });
  const j = nodes.mintJoin({ kind, name: rec.name, token: rec.token, deviceId: rec.deviceId, owner, publicUrl: publicUrlOf(req) });
  /* A node is allowed to train the moment it is joined: the join is the consent. */
  training.setTrainer(rec.deviceId, true);
  log.info(`training: ${kind} node "${j.name}" joined by ${owner}`);
  res.json({ ok: true, code: j.code, kind, name: j.name, deviceId: rec.deviceId, url: nodes.joinUrl(j), line: nodes.pasteLine(j) });
});
app.get('/v1/training/node.py', (req, res) => {
  const j = nodes.joinFor(String(req.query.join || ''));
  if (!j) return res.status(404).type('text/plain').send('# no such join code, or it expired - mint a new one on the Machines page\n');
  nodes.useJoin(j.code);
  res.type('text/x-python').send(nodes.scriptFor(j, j.publicUrl || publicUrlOf(req)));
});
app.get('/v1/training/nodes', authed, (req, res) => {
  const cfg = settingsStore.read();
  const list = (deviceHub.deviceList() || []);
  const js = nodes.joins().map((j) => {
    const d = list.find((x) => x.deviceId === j.deviceId);
    return { ...j, url: nodes.joinUrl(j), line: nodes.pasteLine(j), online: !!(d && d.online), lastSeen: d ? d.lastSeen : 0, gpu: d && d.caps ? d.caps.gpu : '' };
  });
  res.json({
    joins: js,
    modal: { ...nodes.modalState(), ready: nodes.modalReady(), configured: !!(cfg.modalTokenId && cfg.modalTokenSecret), tokenHint: cfg.modalTokenId ? `…${String(cfg.modalTokenId).slice(-4)}` : '', gpu: cfg.modalGpu || 'T4', auto: !!cfg.modalAuto,
      online: js.some((j) => j.kind === 'modal' && j.online) },
    publicUrl: publicUrlOf(req),
  });
});
app.delete('/v1/training/nodes/:code', authed, (req, res) => {
  const j = nodes.revokeJoin(req.params.code);
  if (!j) return res.status(404).json({ error: 'no such join' });
  try { deviceTokens.revoke(keys, j.owner, j.deviceId); } catch (e) { /* the token may be gone already */ }
  res.json({ ok: true, revoked: j.code });
});
/* Modal: the token, the GPU and the auto switch; start and stop. */
app.post('/v1/training/nodes/modal', authed, (req, res) => {
  const b = req.body || {};
  const patch = {};
  if (typeof b.tokenId === 'string') patch.modalTokenId = b.tokenId;
  if (typeof b.tokenSecret === 'string') patch.modalTokenSecret = b.tokenSecret;
  if (typeof b.gpu === 'string') patch.modalGpu = b.gpu;
  if (typeof b.auto === 'boolean') patch.modalAuto = b.auto;
  const after = settingsStore.write({ ...settingsStore.read(), ...patch });
  log.info(`training: modal settings — ${Object.keys(patch).join(', ')}`);
  res.json({ ok: true, configured: !!(after.modalTokenId && after.modalTokenSecret), gpu: after.modalGpu, auto: !!after.modalAuto });
});
async function modalStartNow(req, why = 'by hand') {
  const cfg = settingsStore.read();
  const owner = (req && req.client && req.client.owner) || nodes.modalState().owner || '';
  if (!owner) return { ok: false, error: 'no owner to mint the node for — start it once from the Studio' };
  const deviceId = `node-modal-${require('crypto').randomBytes(6).toString('hex')}`;
  /*
   * A NAME OF ITS OWN. Shares are handed to machines BY NAME, so a second card called the same
   * thing as the first would take its work. The first keeps the plain name - nothing already
   * running is renamed - and any further one is numbered after the cards already online.
   */
  const card = `Modal ${cfg.modalGpu || 'T4'}`;
  const upNow = (deviceHub.deviceList() || []).filter((d) => d.online && String(d.name || '').startsWith(card)).length;
  const name = upNow ? `${card} #${upNow + 1}` : card;
  const rec = deviceTokens.mint(keys, { owner, deviceId, name });
  auditLog.record('device.enroll', { actor: { owner, via: 'machine-join' }, target: rec.deviceId, detail: { name: rec.name, scope: rec.scope } });
  const publicUrl = req ? publicUrlOf(req) : (nodes.modalState().publicUrl || '');
  const j = nodes.mintJoin({ kind: 'modal', name: rec.name, token: rec.token, deviceId, owner, publicUrl });
  training.setTrainer(deviceId, true);
  nodes.modalPatch({ owner, publicUrl, starting: new Date().toISOString(), lastError: '', code: j.code, deviceId });
  const out = await nodes.modalStart({ tokenId: cfg.modalTokenId, tokenSecret: cfg.modalTokenSecret, joinUrl: nodes.joinUrl(j, publicUrl), gpu: cfg.modalGpu || 'T4' });
  /* EVERY app, not the newest: stopping "the app" with two up left one running and billing. */
  const apps = [...new Set([...(nodes.modalState().apps || []), ...(out.ok && out.app ? [out.app] : [])])];
  nodes.modalPatch(out.ok ? { app: out.app || '', apps, lastStart: new Date().toISOString(), starting: '', lastError: '' } : { starting: '', lastError: out.error || `modal run exited ${out.code}` });
  log.info(`training: modal node ${out.ok ? 'started' : 'NOT started'} ${why}${out.app ? ` (app ${out.app})` : ''}${out.ok ? '' : ` — ${out.error || ''} ${String(out.out || '').slice(-300).replace(/\s+/g, ' ')}`}`);
  return out;
}
app.post('/v1/training/nodes/modal/start', authed, async (req, res) => {
  try { res.json(await modalStartNow(req, 'by hand')); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/v1/training/nodes/modal/stop', authed, async (req, res) => {
  const cfg = settingsStore.read();
  const st = nodes.modalState();
  /* Stop the one named, or every app this hub started - a card left running bills all night. */
  const only = String((req.body || {}).app || '');
  const list = only ? [only] : [...new Set([...(st.apps || []), ...(st.app ? [st.app] : [])])];
  if (!list.length) return res.json({ ok: true, out: 'nothing to stop' });
  const results = [];
  for (const app of list) {
    try { results.push({ app, ...(await nodes.modalStop({ tokenId: cfg.modalTokenId, tokenSecret: cfg.modalTokenSecret, app })) }); }
    catch (e) { results.push({ app, ok: false, error: e.message }); }
  }
  const left = results.filter((r) => !r.ok).map((r) => r.app);
  nodes.modalPatch({ app: left[0] || '', apps: left, stoppedAt: new Date().toISOString() });
  res.json({ ok: !left.length, stopped: results.filter((r) => r.ok).map((r) => r.app), failed: left, results });
});

app.get('/v1/training/script/:name', authed, (req, res) => {
  const ok = ['train_round.py', 'evaluate.py', 'export_model.py', 'export_task.py', 'gb_node.py', 'gb_modal.py'];
  if (!ok.includes(req.params.name)) return res.status(404).json({ error: 'no such script' });
  const p = require('path').join(__dirname, '..', 'training', req.params.name);
  if (!require('fs').existsSync(p)) return res.status(404).json({ error: 'not in this build' });
  res.type('text/plain').send(require('fs').readFileSync(p, 'utf8'));
});

/**
 * A RUN THAT HAPPENED ON A DEVICE, RECORDED AS A JOB.
 *
 * The device ring exists for the work that can only be done on a machine holding a real login at a
 * real address — the most valuable and least reproducible browsing there is. None of it taught the
 * model anything: a device journalled prose (`steps: [{line}]`) into /profiles/device-runs, which
 * nothing reads, while the training set is built only from jobs whose steps are {kind, tool, args}.
 *
 * So the device now sends the same shape a cluster job has, and it is written through the ordinary
 * job machinery rather than to a store of its own. That is the point: the verifiers, the tiering,
 * the corpus tally and the set builder all work on it with no special case, and a device run is
 * gold or silver on exactly the same evidence as anything else.
 *
 * It is NOT a live job — it already finished, somewhere else. So it is created, filled and closed
 * in one call, and finish() takes the verdict at the end as it does for everything.
 */
app.post('/v1/device-runs/trace', authed, (req, res) => {
  try {
    const b = req.body || {};
    const goal = String(b.goal || '').trim();
    if (!goal) return res.status(400).json({ error: 'a run with no goal teaches nothing — send the goal' });
    const steps = Array.isArray(b.steps) ? b.steps : [];
    if (!steps.length) return res.status(400).json({ error: 'no steps' });

    const job = jobs.create({
      owner: req.client.owner,
      goal: goal.slice(0, 4000),
      companyId: null,
      profile: String(b.profile || '').slice(0, 80) || null,
      /* There is no cluster session — the browser was somewhere else. Naming the device instead
         keeps it obvious where this came from when somebody reads the history. */
      sessionId: `device:${String(b.deviceName || 'unknown').slice(0, 60)}`,
      workflowId: null, runId: null, nodeId: null,
    });
    if (b.role) job.role = String(b.role).slice(0, 80);

    /*
     * Replayed through jobs.step so each one is persisted, numbered and broadcast exactly like a
     * cluster step. Writing the array straight onto the job would skip the trimming and the bus,
     * and a reader watching the history would never see it arrive.
     */
    for (const s of steps.slice(0, 600)) {
      const kind = String((s && s.kind) || '').slice(0, 20);
      if (!kind || kind === 'you') continue;   // the goal is already the job's own first line
      const extra = {};
      if (s.tool) extra.tool = String(s.tool).slice(0, 60);
      if (s.args && typeof s.args === 'object') extra.args = s.args;
      if (s.url) extra.url = String(s.url).slice(0, 300);
      /* The numbered list, which is the only thing that makes a click learnable. */
      if (s.marks) extra.marks = String(s.marks).slice(0, 6000);
      if (kind === 'done' || kind === 'end') continue;   // finish() writes the ending itself
      jobs.step(job, kind, String((s && s.text) || ''), extra);
    }

    const status = ['idle', 'stopped', 'failed', 'interrupted'].includes(String(b.status)) ? String(b.status) : 'idle';
    if (b.report) jobs.setReport(job, String(b.report).slice(0, 4000));
    jobs.finish(job, status, String(b.report || status).slice(0, 600));

    log.info(`[device-run] ${b.deviceName || 'a device'} filed ${steps.length} step(s) — ${job.verdict ? job.verdict.tier : 'unjudged'}`);
    res.json({ ok: true, jobId: job.id, tier: job.verdict ? job.verdict.tier : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/v1/agent/roles', authed, (_req, res) => res.json({ roles: roles.list() }));

/*
 * ── AUTHORING ROLES — the marketplace's server side ─────────────────────────────────────────────
 * A role is data now: a person can write one, an AI can draft one, and a pack can carry a set of
 * them between installs. Everything below is strictly additive to the built-ins and gated on the
 * same console account as the rest of /v1/agent — and none of it can widen what the agent may DO,
 * only what it may reach for, because the act gate is elsewhere and unchanged.
 */

// The tools a role may be given, grouped and described, sourced from the agent's own declarations so
// this list can never drift from what the agent actually offers.
const TOOL_GROUPS = [
  { group: 'Getting around', names: roles.HANDS },
  { group: 'Accounts', names: roles.LOGINS },
  { group: 'Conversations', names: roles.CONVERSATION },
  { group: 'Finding things', names: ['sweep', 'google', 'dig'] },
  { group: 'Saving what it finds', names: ['save_lead', 'save_gig', 'save_reply', 'save_reach', 'save_keywords', 'save_search', 'save_gsc_token', 'save_opportunity'] },
  { group: 'Images', names: ['make_brand_image', 'upload_image', 'download_image', 'download_file', 'download_link'] },
  { group: 'Your voice', names: ['remember_about_me', 'save_my_writing', 'describe_my_voice'] },
  { group: 'Diagnostics', names: ['diagnostics'] },
];
const paletteNames = () => agent.TOOLS.map((t) => t.function && t.function.name).filter(Boolean);

/*
 * WHAT HANDS THIS BROWSER ACTUALLY HAS. A Workshop build announced "I see http-request is available"
 * — it was not, and it spent its budget on a tool that never existed. A role is composed from this
 * list, so the list has to be readable by whoever composes one.
 */
app.get('/v1/agent/tools', authed, (_req, res) => {
  res.json({ tools: agent.TOOLS.map((t) => t.function).filter(Boolean).map((f) => ({
    name: f.name,
    description: String(f.description || '').slice(0, 400),
    takes: Object.keys((f.parameters && f.parameters.properties) || {}),
  })) });
});
function toolPalette() {
  const groupOf = {};
  for (const g of TOOL_GROUPS) for (const n of g.names) groupOf[n] = g.group;
  return agent.TOOLS
    .filter((t) => t.function && t.function.name)
    .map((t) => ({
      name: t.function.name,
      description: t.function.description || '',
      group: groupOf[t.function.name] || 'Other',
      // `act` is the only tool that performs a visible action, and it stops for the owner every time.
      // Flagged so a builder UI can say so, not because listing it is any less safe.
      gated: t.function.name === 'act',
    }));
}
app.get('/v1/agent/tools', authed, (_req, res) => res.json({ tools: toolPalette() }));

/*
 * Draft a role from a plain description. The model is asked for JSON only, and whatever it returns is
 * COERCED against the real palette before it is handed back — an invented tool is dropped, not saved,
 * so the suggestion can never be worse than a blank form. It does NOT persist: it fills the form, the
 * person reviews it, and saving is a separate, deliberate act.
 */
app.post('/v1/agent/roles/suggest', authed, async (req, res) => {
  const desc = String(req.body && req.body.description || '').trim();
  if (desc.length < 8) return res.status(400).json({ error: 'Describe what the role should do — a sentence or two.' });
  const cur = settingsStore.read();
  const key = cur.llmKey || String(cur.llmKeys || '').split(/[\s,]+/).filter(Boolean)[0] || null;
  const names = paletteNames();
  const sys = [
    'You design a role for an agent that operates a real web browser on the owner\'s behalf.',
    'Reply with ONE JSON object and nothing else: {"label","site","description","tools","prompt"}.',
    'label: a short human name, e.g. "Reddit · Complaint scout".',
    'site: exactly one of facebook, linkedin, google, reddit, x, youtube, instagram — or null if it works across sites.',
    'description: one sentence a non-technical owner would understand.',
    'tools: an array chosen ONLY from this exact list (use the fewest that do the job): ' + names.join(', ') + '.',
    'Always include the basics look, read, open, click, type, scroll, back, note, finish and the accounts tools list_profiles, use_profile. Include act ONLY if the role must post, send, comment, like or connect — and know that every act still asks the owner first.',
    'prompt: the playbook — plain, direct instructions telling the agent exactly what its job is and, just as importantly, what it must NOT do. Address it as "you". Several short paragraphs.',
  ].join('\n');
  try {
    const out = await llm.chat({ host: cur.llmHost, model: cur.llmModel, key, messages: [
      { role: 'system', content: sys },
      { role: 'user', content: desc },
    ] });
    res.json(userRoles.coerceDraft(out.content, names));
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message || 'The AI model could not be reached — check it under Settings.' });
  }
});

/*
 * Share a set of roles as one pack, and install one someone shares back. A pack that names a tool
 * this build does not have is refused WHOLE — half an install is worse than none.
 */
app.get('/v1/agent/roles/export', authed, (req, res) => {
  const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean);
  res.json(userRoles.exportPack(ids, req.query.name));
});
/*
 * A ROLE PACK IS CODE FOR THE AGENT (roadmap I, 2026-12-27): it decides which tools the agent reaches for (run_script,
 * act) and what it is told. Any key could install one. Now only the owner imports a pack, and the pack's content
 * hash, its roles and the powerful tools they grant are on the audit record, so what was installed can be checked.
 */
const POWER_TOOLS = ['act', 'run_script', 'fetch_data', 'upload_file', 'download_file', 'recon_scan', 'session_invalidation_probe'];
app.post('/v1/agent/roles/import', authed, (req, res) => {
  if (!isOwner(req.client)) return res.status(403).json({ error: 'only the signed-in owner can install a role pack' });
  const pack = req.body || {};
  const roles = Array.isArray(pack.roles) ? pack.roles : [];
  audit(req, 'roles.import', { target: String(pack.name || '').slice(0, 80), detail: { evidence: auditLog.evidenceHash(pack), roles: roles.map((r) => r && (r.id || r.name)).slice(0, 50), powerTools: [...new Set(roles.flatMap((r) => (r && Array.isArray(r.tools) ? r.tools : []).filter((t) => POWER_TOOLS.includes(t))))] } });
  try { res.json({ installed: userRoles.importPack(pack, paletteNames()) }); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

// One full role by name — the builder reads it to CLONE a built-in (which needs its playbook, not
// just the summary the list carries). Registered AFTER /roles/export so ':id' never eats that word.
app.get('/v1/agent/roles/:id', authed, (req, res) => {
  const key = String(req.params.id || '').toLowerCase();
  const canonical = roles.canonical(key);
  if (key !== 'general' && canonical === 'general') return res.status(404).json({ error: 'No such role.' });
  const r = roles.get(key);
  /*
   * WHERE THIS ROLE CAN RUN, ON THE DOOR THAT EXISTS TO BE READ BEFORE CHOOSING.
   *
   * This projection left out `require` — the one field that says where the work can happen. It is
   * the same class of mistake as getRole dropping it (which is why the device gate never fired),
   * and worse here: this is the endpoint a person reads to decide whether a role is the right
   * specialist for their profile, and it was silent about the only thing that can make it
   * impossible. `requireWords` puts it in words a person chooses by, and `runsOn` answers it from
   * the router's own matcher rather than from a second opinion.
   */
  const { requireWords, runsOnWords } = require('./requireWords');
  const need = r.require && typeof r.require === 'object' ? r.require : null;
  /*
   * THE RING IS PER OWNER, and every device registers under the console account. Asking as a key
   * owner answered "no devices are connected" with two online and one of them an exact match — a
   * read door that is right for the app and confidently wrong for anything else is worse than no
   * answer. This file already uses consoleOwner() || req.client.owner in exactly these places.
   */
  const words = requireWords(need);
  let runsOn = null;
  if (need) {
    try { runsOn = runsOnWords(deviceHub.routeDevice(consoleOwner() || req.client.owner, need)); }
    catch (e) { runsOn = { device: null, ready: [], candidates: [], summary: `Could not ask the device ring: ${e.message}` }; }
  }
  /*
   * EVERY WAY THIS ROLE CAN BE RUN, AND WHICH ONE CAN RUN TODAY.
   *
   * A role may carry a method per device. For someone choosing, that is the interesting part —
   * "on your desktop, drag it onto the timeline; on your phone, long-press and drag with your
   * finger" — together with which of those a device you actually own can do, because that is what
   * decides whether this is the right specialist for this profile.
   */
  const variantWords = roleDevices.variantsOf(r).map((v) => {
    const w = requireWords(v.require);
    let on = null;
    if (v.require) {
      try { on = runsOnWords(deviceHub.routeDevice(consoleOwner() || req.client.owner, v.require)); }
      catch (e) { on = { device: null, ready: [], candidates: [], summary: `Could not ask the device ring: ${e.message}` }; }
    }
    return {
      kind: v.kind,
      where: roleDevices.KIND_WORDS[v.kind] || 'any device',
      require: v.require || null,
      requireWords: w.sentence,
      method: v.method || '',
      note: v.note || '',
      ready: v.require ? !!(on && on.device) : true,
      runsOn: on ? on.summary : 'Runs anywhere — the cluster browser is enough for this one.',
    };
  });
  res.json({ name: canonical, builtin: !!roles.ROLES[canonical], site: r.site || null, group: r.group || null,
    label: r.label, description: r.description, tools: r.tools === undefined ? null : r.tools, prompt: r.prompt || '',
    require: need, requireWords: words.sentence, requireNeeds: words.needs, runsOn,
    devices: r.devices || null, variants: variantWords });
});

/*
 * ── AUTOMATION WORKFLOWS — the canvas' engine ────────────────────────────────────────────────────
 * An automation is a stored line of steps; running one dispatches ordinary agent jobs, one per agent
 * step, on the profile that step names, and feeds each step's saved records into the next step's goal.
 * Everything here is additive and isolated: a workflow run uses the same jobs/pool/act-gate machinery
 * everything else does, so a broken automation fails its own run and touches nothing else.
 */
const wfRoleNames = () => roles.list().map((r) => r.name);
const pruneOut = (o) => { const out = {}; for (const k of Object.keys(o)) { const v = o[k]; if (Array.isArray(v) ? v.length : v != null) out[k] = v; } return out; };

// Run ONE agent step: open (or reuse) a session on its profile, dispatch its role+goal exactly as the
// jobs API does, wait for it to finish, and return the records it saved as this step's output.
const record = require('./tools/record');

/*
 * Run ONE verify step: open (or reuse) the profile's session, go to the URL, and read the page back
 * for the text — the act gate's own confirmation, as a step. No model, no act, nothing typed.
 */
function makeRunVerify(client) {
  const owner = client.owner;
  const maxConcurrent = Math.max(client.maxConcurrent || 2, Number(process.env.MAX_CONTEXTS) || 8);
  return async ({ node, url, text, signIn = false }) => {
    if (!/^https?:\/\//i.test(String(url || ''))) throw new Error(signIn ? 'a sign-in check needs an http(s) url' : 'a verify step needs an http(s) url');
    const want = node.profile ? profiles.safeName(node.profile) : '';
    let s = want ? pool.listFor(owner).find((x) => x.profile === want) : null;
    if (s) s = pool.get(s.sessionId);
    if (!s) { const o = await pool.createSession({ owner, maxConcurrent, profile: want || undefined, takeover: true }); s = pool.get(o.sessionId); }
    try { await s.page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch (e) { throw new Error(`could not open ${url}: ${e.message}`); }
    /* A sign-in check answers a different question about the same page, and never types anything. */
    if (signIn) {
      let wall = false;
      try { wall = await s.page.evaluate(agent.loginWall); } catch { wall = false; }
      if (!want) { try { await pool.close(s.id, 'sign-in check finished'); } catch { /* best effort */ } }
      return { signedIn: !wall };
    }
    /*
     * A VERIFY STEP ASKS WHETHER THE PAGE SAYS THIS — it does not ask whether a comment landed, which
     * is what confirmPosted answers and why it refuses anything under 40 characters. Asking the wrong
     * function made every short proof ("PLN", a page heading) permanently unverifiable, so no flow
     * could ever be filed in the library.
     */
    const found = await agent.pageHasText(s.page, String(text));
    if (!want) { try { await pool.close(s.id, 'verify step finished'); } catch { /* best effort */ } }
    return { found: found === true };
  };
}

/*
 * A `fetch` STEP: one GET, in this browser's own session, with no model anywhere near it.
 *
 * Every reading step used to be an agent step, and the model is what a run costs — one Workshop
 * build spent 2.97M tokens and produced nothing, and four of them exhausted a weekly allowance.
 * A JSON feed or a listing page is a request, not a judgement, so this performs it directly:
 * Playwright's request API shares the context's cookies, so a logged-in feed answers exactly as it
 * would in the page, and nothing has to be navigated away from.
 *
 * GET only. A step that cannot act needs no approval gate, and that is the whole reason it may run
 * unattended, every hour, for nothing.
 */
function makeRunFetch(client) {
  const owner = client.owner;
  const maxConcurrent = Math.max(client.maxConcurrent || 2, Number(process.env.MAX_CONTEXTS) || 8);
  /** Walk a dot path into parsed JSON ("data.children.0.title"); undefined when it leads nowhere. */
  const pickPath = (value, path) => (!path ? value
    : String(path).split('.').filter(Boolean).reduce((o, k) => (o == null ? undefined : o[k]), value));
  return async ({ node, url, pick }) => {
    const want = node.profile ? profiles.safeName(node.profile) : '';
    let s = want ? pool.listFor(owner).find((x) => x.profile === want) : null;
    if (s) s = pool.get(s.sessionId);
    if (!s) { const o = await pool.createSession({ owner, maxConcurrent, profile: want || undefined, takeover: true }); s = pool.get(o.sessionId); }
    let status = 0, ctype = '', body = '';
    try {
      const rq = s.context && s.context.request;
      if (!rq) throw new Error('this browser has no request context');
      const r = await rq.get(String(url), { timeout: 30000, failOnStatusCode: false });
      status = r.status(); ctype = String((r.headers() || {})['content-type'] || '');
      body = await r.text();
    } finally {
      /* A throwaway session is closed the moment the step ends — a chain of fetches must not leave
         a trail of open browsers behind it. A named profile stays: it is where the login lives. */
      if (!want) { try { await pool.close(s.id, 'fetch step finished'); } catch { /* best effort */ } }
    }
    let shape = (ctype.split(';')[0] || 'text').trim();
    if (/json/i.test(ctype) || /^\s*[[{]/.test(body)) {
      try {
        const parsed = JSON.parse(body);
        const picked = pick ? pickPath(parsed, pick) : parsed;
        if (pick && picked === undefined) {
          const keys = (parsed && typeof parsed === 'object' ? Object.keys(parsed) : []).slice(0, 30).join(', ');
          throw new Error(`the path "${String(pick).slice(0, 80)}" does not lead anywhere in that JSON. Its top-level keys are: ${keys || '(not an object)'}`);
        }
        body = JSON.stringify(picked, null, 1);
        shape = 'json' + (pick ? ` at ${pick}` : '');
      } catch (e) {
        if (pick) throw e;          // a stated path that does not exist is a defect, not a shrug
        /* not JSON after all — hand back the text exactly as it came */
      }
    }
    return { status, shape, body };
  };
}

/*
 * A `script` STEP: open one page as the profile, run one read-only script in it, return its value.
 * No model anywhere. This is what makes a repeat read of a rendered, cookied page free — the case
 * fetch cannot serve (useme answers a plain request with 403) and an agent step serves at fourteen
 * model calls a time. The script is held to run_script's own refusal list, so it can only read.
 */
function makeRunScript(client) {
  const owner = client.owner;
  const maxConcurrent = Math.max(client.maxConcurrent || 2, Number(process.env.MAX_CONTEXTS) || 8);
  const { scriptRefusal } = require('./agent');
  const { dismissConsent, settle } = require('./inspector');
  return async ({ node, url, script }) => {
    const no = scriptRefusal(script);
    if (no) throw new Error(`the script step was refused: ${no}`);
    const want = node.profile ? profiles.safeName(node.profile) : '';
    let s = want ? pool.listFor(owner).find((x) => x.profile === want) : null;
    if (s) s = pool.get(s.sessionId);
    if (!s) { const o = await pool.createSession({ owner, maxConcurrent, profile: want || undefined, takeover: true }); s = pool.get(o.sessionId); }
    try {
      try { await s.page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: 45000 }); }
      catch (e) { throw new Error(`could not open ${url}: ${e.message}`); }
      try { await dismissConsent(s.page); } catch { /* no banner is the normal case */ }
      /* An app-style page renders after load and may redirect: a probe of olx.pl/adding/ at domcontentloaded
         returned an empty shell with one iframe. Settle first, then read the page that is really there. */
      try { await settle(s.page); } catch { /* page may have navigated */ }
      /* The same wrapping run_script uses: a snippet with `return` is a body, anything else an expression. */
      const src = String(script || '');
      const wrapped = /\breturn\b/.test(src) ? `(async () => { ${src} })()` : `(async () => (${src}))()`;
      let value;
      try { value = await s.page.evaluate(wrapped); }
      catch (e) { throw new Error(`the script threw on ${url}: ${String(e && e.message).slice(0, 300)}`); }
      return { value: value === undefined ? null : value };
    } finally {
      /* A throwaway session closes with the step; a named profile stays, it is where the login lives. */
      if (!want) { try { await pool.close(s.id, 'script step finished'); } catch { /* best effort */ } }
    }
  };
}


/** Fold one role's `require` into an accumulating requirement. */
function foldNeed(into, req) {
  if (!req || typeof req !== 'object') return into;
  for (const k of ['cdp', 'mobileApp', 'model', 'realIp']) if (req[k]) into[k] = true;
  if (req.platform) into.platform = req.platform;
  if (Array.isArray(req.features) && req.features.length) {
    into.features = [...new Set([...(into.features || []), ...req.features])];
  }
  return into;
}

/**
 * WHAT WORKING IN THIS PROFILE NEEDS FROM A DEVICE.
 *
 * The assistant starts a walk with a profile and usually no role at all ("general"), so a
 * requirement carried only by a role would never be seen — which is exactly how a CapCut edit asked
 * for in the phone's chat ended up on the cluster, opening the editor and then unable to drag
 * anything onto the timeline.
 *
 * The profile is always known, and the role that knows that site already states what the work needs
 * (capcut-video-editor: site capcut.com, require click_xy/drag/upload_file). So the requirement is
 * read from the roles belonging to this profile's site. No second list to keep in step: the role that
 * knows the work stays the one place that says what the work needs.
 */
function deviceNeedForProfile(profile) {
  const key = siteKey(profile);
  if (!key) return null;
  const need = {};
  for (const row of (roles.list() || [])) {
    if (siteKey(row.site) !== key) continue;
    foldNeed(need, (roles.get(row.name) || {}).require);
  }
  return Object.keys(need).length ? need : null;
}

/**
 * WHAT THIS FLOW NEEDS FROM A DEVICE, read off its roles.
 *
 * The union over the flow's agent steps, because one step needing a real drag makes the whole flow a
 * device flow: handing half of it to a node and half to the cluster would split the browser session
 * the edit lives in. Returns null for an ordinary flow, which is nearly all of them.
 */
function deviceNeedOf(wf) {
  const need = {};
  for (const n of ((wf && wf.nodes) || [])) {
    if (n.type !== 'agent' || !n.role) continue;
    foldNeed(need, (roles.get(n.role) || {}).require);
  }
  /* A flow's profile counts too: a step with no role still works in that browser. */
  for (const n of ((wf && wf.nodes) || [])) {
    if (n.type === 'agent' && n.profile) foldNeed(need, deviceNeedForProfile(n.profile) || {});
  }
  return Object.keys(need).length ? need : null;
}

/**
 * HAND THE FLOW TO THE DEVICE, with its footage.
 *
 * The flow wants a local path ({{input.path}}) and the recording lives on the cluster's volume, so a
 * recordingId is turned into a ticketed address the device fetches to its own disk; the path that
 * comes back becomes the flow's input. Without this the device would be handed the literal text
 * {{input.path}} and go looking for a file of that name.
 *
 * The run_flow call is acknowledged immediately on purpose: a CapCut edit takes many minutes and the
 * device journals its own run to the shared history (POST /v1/device-runs), which is where it is read.
 */
async function handOverToDevice(route, wf, input, runId) {
  const inp = { ...(input || {}) };
  if (inp.recordingId && !inp.path) {
    let tk = null;
    try { tk = recorder.ticket(inp.recordingId); } catch (e) { tk = null; }
    if (!tk) throw new Error(`no such recording: ${inp.recordingId}`);
    const url = `/v1/recordings/${encodeURIComponent(inp.recordingId)}/mp4?t=${encodeURIComponent(tk.t)}`;
    log.info(`[ring] ${route.name}: fetching recording ${inp.recordingId}`);
    const got = await deviceHub.runCommand(route.deviceId,
      { path: '/v1/download_url', body: { url, name: `${inp.recordingId}.mp4` } }, 25 * 60 * 1000);
    let body = null;
    try { body = typeof got.body === 'string' ? JSON.parse(got.body) : (got.body || got); } catch (e) { body = got; }
    if (!body || !body.path) throw new Error(`the device could not fetch the recording: ${(body && body.error) || 'no path returned'}`);
    inp.path = body.path;
    log.info(`[ring] ${route.name}: recording is at ${body.path} (${body.bytes || 0} bytes)`);
  }
  /*
   * IN THE LANGUAGE OF THE NODE THAT STAYS.
   *
   * This only spoke /v1/run_flow, a path on the Electron node. Electron is being retired and the
   * Kotlin/JCEF node is the one that stays — and it has no local flow runner, nor does it need one:
   * it has an agent, and that agent has the tools (click_xy, drag, upload_file). What it needs is the
   * GOAL, already filled in.
   *
   * The cluster fills it in, because the cluster is the only side holding both the flow and the
   * input. Templating on the device would mean the same logic living twice, which is exactly how the
   * routing rules drifted apart.
   */
  const goal = ((wf.nodes || [])
    .filter((n) => n.type === 'agent' && n.goal)
    .map((n) => fillInput(n.goal, inp))
    .join('\n\n')).trim();

  const can = (f) => ((route.caps && route.caps.features) || []).includes(f);
  if (can('run_goal') && goal) {
    await deviceHub.runCommand(route.deviceId, { path: '/v1/run_goal', body: { goal, runId } }, 60000);
  } else if (can('run_flow')) {
    await deviceHub.runCommand(route.deviceId, { path: '/v1/run_flow', body: { id: wf.id, input: inp, runId } }, 60000);
  } else {
    throw new Error(`${route.name} cannot be handed a job: it advertises neither run_goal nor run_flow`);
  }
  log.info(`[ring] "${wf.name}" is running on ${route.name}`);
}

/**
 * {{input.x}} filled from the run's input, the same way the cluster's own engine does it.
 *
 * An unknown key is left standing rather than replaced with "undefined": a goal that still shows
 * {{input.path}} tells you what was missing, where the word undefined would send the agent looking
 * for a file by that name — which is precisely how a CapCut walk spent its budget once already.
 */
function fillInput(text, input) {
  return String(text || '').replace(/\{\{\s*input\.([\w.]+)\s*\}\}/g, (m, key) => {
    let v = input || {};
    for (const part of String(key).split('.')) v = (v == null ? undefined : v[part]);
    return v == null ? m : String(v);
  });
}

function makeRunAgent(client) {
  // An automation pipeline is the owner's OWN work, not interactive multi-session use, so it is not
  // throttled by the small per-plan concurrency limit — the worker's MAX_CONTEXTS is the real cap. A
  // 5-step flow whose thinking steps briefly overlap must not trip "your plan allows 3 sessions".
  const owner = client.owner;
  const maxConcurrent = Math.max(client.maxConcurrent || 2, Number(process.env.MAX_CONTEXTS) || 8);
  return async ({ node, goal, autoApprove, workflowId, runId, context }) => {
    const cfg = { ...(client.background ? settingsStore.readAuto() : settingsStore.read()) };
    // Auto-reply: when the owner has flipped an automation to auto-send, its acting steps approve
    // themselves instead of parking for a yes. The role's own judgment (skip your own post, skip
    // anyone you've already engaged) still runs — only the human approval of the final text is waived.
    if (autoApprove) cfg.autoAct = true;
    /*
     * THE STEP'S REPLAY LETTER. agent.js reads settings.replayValues when it consults this step's
     * route card; nothing ever assigned it, so a trusted card could never be rebuilt and every repeat
     * of every job walked the UI. A step with no values walks, as before.
     */
    if (node.values && typeof node.values === 'object') cfg.replayValues = node.values;
    if (node.replayVerification) cfg.replayVerification = node.replayVerification;
    if (llm.whyNoModel(cfg)) throw new Error(llm.whyNoModel(cfg));
    const base = node.profile ? profiles.safeName(node.profile) : '';
    // a WATCHER's step crawls in the watchers' own browser copy (see watchProfile.js), never the owner's
    const want = client.watch && base ? watchProfile.ensureWatchProfile(process.env.PROFILE_DIR || '/profiles', base) : base;
    let s = want ? pool.listFor(owner).find((x) => x.profile === want) : null;
    if (s) s = pool.get(s.sessionId);
    if (!s) { const o = await pool.createSession({ owner, maxConcurrent, profile: want || undefined, takeover: true }); s = pool.get(o.sessionId); }
    if (client.watch && base && want !== base) { try { const b = pool.listFor(owner).find((x) => x.profile === base); const live = b && pool.get(b.sessionId); if (live && live.context && s.context) await watchProfile.syncCookies(live.context, s.context); } catch (e) { log.warn(`[watch] cookie sync: ${e.message}`); } }
    const _in = (context && context.input) || {};
    const job = jobs.create({ owner, goal: String(goal).slice(0, 4000), companyId: null, profile: s.profile || null, sessionId: s.id, workflowId: workflowId || null, runId: runId || null, nodeId: node.id || null,
      feedKey: _in.feedKey || null, feedWorkflowId: _in.feedWorkflowId || null,
      /* The step's own budget (see cleanNode); 0 keeps the browser default. */
      maxSteps: Number(node.maxSteps) || 0, maxPages: Number(node.maxPages) || 0 });
    s.job = job.id; job.role = roles.canonical(node.role);
    // PER-NODE AUTO-RECORD. When the builder ticks "record" on this step, the server films the whole
    // step itself — start now, stop when the step ends — so a clip of exactly what the agent did lands
    // in the Files tab every run, with no dependence on the agent remembering start/stop_recording (a
    // drifting run never reached the stop, so it saved nothing). Best-effort: a recorder failure must
    // never break the step it is filming.
    let recStarted = false;
    if (node.record) { try { recStarted = await record.beginRecording(s, s.page); } catch { recStarted = false; } }
    const switchProfile = async (name) => {
      const w = profiles.safeName(name);
      const ex = pool.listFor(owner).find((x) => x.profile === w);
      let ss; if (ex) ss = pool.get(ex.sessionId);
      else { const op = await pool.createSession({ owner, maxConcurrent, profile: w, takeover: true }); ss = pool.get(op.sessionId); }
      ss.job = job.id; return ss;
    };
    // Detached exactly as the jobs endpoint runs it; a workflow step is unattended by definition. Acts
    // still pass through the gate — an automation does not silently earn autoAct.
    agent.run({ job, session: s, settings: cfg, switchProfile, sink: null, convo: null, role: roles.canonical(node.role), ownOrigin: null, unattended: true, log })
      .catch((e) => { try { jobs.finish(job, 'failed', e.message); } catch { /* already ended */ } });
    // The 40-minute limit is a STUCK-work guard, not a review clock. Time the step spends parked on
    // the owner's approval must not count against it — a person reviewing a draft slowly should never
    // silently kill the run — so the deadline is pushed forward for as long as a proposal is pending.
    let deadline = Date.now() + 40 * 60 * 1000;
    let result = null, failure = null;
    for (;;) {
      await new Promise((r) => setTimeout(r, 3000));
      const j = jobs.get(job.id);
      if (!j) { failure = new Error('the browser lost this step\'s job'); break; }
      if (jobs.isOver(j) || j.status === 'idle') {
        const v = jobs.view(j);
        if (j.status === 'failed') { failure = new Error(j.error || 'the step failed'); break; }
        /* What happened, as data: the report, the outcome, the last note and the last URL ride
           beside the saved records, so a branch can test them and an organ can read one field. */
        const lastOf = (kind) => { const xs = (v.steps || []).filter((x) => x && x.kind === kind); return xs.length ? xs[xs.length - 1] : null; };
        const lastUrl = (() => { const xs = (v.steps || []).filter((x) => x && x.url); return xs.length ? xs[xs.length - 1].url : undefined; })();
        result = pruneOut({ leads: v.leads, gigs: v.gigs, reach: v.reach, keywords: v.keywords, searchQueries: v.searchQueries, opportunities: v.opportunities, data: (v.data && Object.keys(v.data).length) ? v.data : undefined, steps: (v.steps || []).length, __jobId: job.id,
          report: v.report ? String(v.report).slice(0, 4000) : undefined,
          outcome: workflows.outcomeOf(v.steps),
          note: (lastOf('note') || lastOf('blocked') || lastOf('unconfirmed') || {}).text,
          url: lastUrl });
        break;
      }
      if ((j.proposals || []).some((p) => p.state === 'pending')) deadline = Date.now() + 40 * 60 * 1000;
      else if (Date.now() > deadline) { try { jobs.finish(j, 'failed', 'workflow step timed out'); } catch { /* */ } failure = new Error('this step ran past its 40-minute limit'); break; }
    }
    // Stop the per-node recording (if any) BEFORE the throwaway session is closed, and save the clip to
    // the Files tab. Surfaced on the node output as __recording so a later step (or the run view) can
    // pick the asset up.
    if (recStarted) {
      try {
        const saved = await record.endRecording(s, { name: `${node.outKey || node.id || 'node'}-${Date.now()}.mp4` });
        if (saved) { log.info(`[workflow] node "${node.label || node.id}" recorded → asset ${saved.id} (${saved.secs}s)`); if (result) result.__recording = saved.id; }
      } catch { /* recording is best-effort — never fail the step over it */ }
    }
    // A throwaway (no-login) step's session is one-off — close it the moment the step ends, so a chain
    // of thinking steps (strategist → ideas → packaging → …) does not leave a trail of open sessions
    // stacking up against the worker limit. A login session is left to linger: later steps reuse it and
    // it expires on its own.
    if (!want) { try { await pool.close(s.id, 'workflow throwaway step finished'); } catch { /* best effort */ } }
    if (failure) throw failure;
    return result;
  };
}

/** Security workflow steps run a fixed recon engine without borrowing a browser session or model. */
function makeRunRecon() {
  return async ({ scan, target, prompt }) => {
    const value = String(target || '').trim();
    if (!/^https?:\/\//i.test(value)) throw new Error('Security recon needs an HTTP(S) target');
    const parsed = new URL(value);
    if (parsed.username || parsed.password) throw new Error('Security recon target cannot contain credentials');
    /* An automation runs unattended and may have been written by a key: always in scope (recon/scope.js). */
    await require('./recon/scope').assertReachable(parsed.origin);
    if (scan === 'prompt') {
      if (llm.whyNoModel(settingsStore.read())) throw new Error(llm.whyNoModel(settingsStore.read()));
      const goal = String(prompt || '').replaceAll('https://target-domain.com', parsed.origin).trim();
      if (!goal) throw new Error('Recon starter prompt is empty');
      const chat = assistant.create(`Recon: ${parsed.hostname}`, 'recon');
      const sent = assistant.send(chat.id, goal);
      if (sent.error) throw new Error(sent.error);
      const deadline = Date.now() + 42 * 60 * 1000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 3000));
        const view = assistant.view(chat.id);
        const last = view?.turns?.at(-1);
        if (!view?.live && last?.role === 'assistant') {
          if (last.status === 'error' || last.status === 'blocked') throw new Error(String(last.text || 'Recon agent could not finish').slice(0, 500));
          return { target: parsed.origin, chatId: chat.id, status: last.status, report: String(last.text || '').slice(0, 8000) };
        }
      }
      assistant.stop(chat.id);
      throw new Error('Recon starter prompt timed out');
    }
    if (scan === 'exposure') return recon.auditExposureFunnel(parsed.origin);
    if (scan === 'perimeter') return recon.auditTarget(parsed.origin);
    throw new Error(`Unsupported security scan: ${scan}`);
  };
}

/*
 * THE FLOW LIST CARRIES ITS OUTCOMES. Without them a caller — the Workshop builder above all — sees
 * only shapes and cannot tell a proven automation from an abandoned probe, so it writes another one.
 * That is how this browser reached 114 flows with 77 for a single site and reused none of them.
 * `verifiedEver` says this flow has worked; `lastVerified` says it still worked last time it ran.
 */
app.get('/v1/workflows', authed, (_req, res) => {
  const outcomes = workflows.latestOutcomes();
  const list = (workflows.all() || []).map((w) => {
    const o = outcomes[w.id] || null;
    return {
      ...w,
      runs: o ? o.runs : 0,
      verifiedRuns: o ? o.verifiedRuns : 0,
      verifiedEver: !!(o && o.verifiedEver),
      lastRunAt: o ? o.lastRunAt : null,
      lastRunStatus: o ? o.lastRunStatus : null,
      lastVerified: !!(o && o.lastVerified),
    };
  });
  res.json({ workflows: list });
});
app.post('/v1/workflows', authed, (req, res) => {
  try { res.json(workflows.save({ ...(req.body || {}), id: null }, wfRoleNames())); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.post('/v1/workflows/import', authed, (req, res) => {
  try { res.json(workflows.importPack(req.body || {}, wfRoleNames())); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.get('/v1/workflows/:id/export', authed, (req, res) => {
  const p = workflows.exportPack(req.params.id); if (!p) return res.status(404).json({ error: 'No such automation.' });
  res.json(p);
});
app.get('/v1/workflows/:id/runs', authed, (req, res) => res.json({ runs: workflows.runsFor(req.params.id) }));
app.post('/v1/workflows/:id/run', watchOrAuthed('run'), (req, res) => {
  const wf = workflows.read(req.params.id);
  if (!wf) return res.status(404).json({ error: 'No such automation.' });
  const runId = `${wf.id}-${Date.now()}`;
  /* A sources pass holds no browser, so it neither waits for the watcher gate nor holds it. */
  if (String(require('./watcherFeed').getConfig(wf.id).mode) === 'sources') {
    if (sourcePasses.has(wf.id)) return res.json({ runId: null, status: 'busy', mode: 'sources', note: 'a pass of this watcher is already reading its sources' });
    const gate = require('./sourceWatch').mayRun(require('./sourceWatch').loadState(wf.id), { force: true });
    if (!gate.ok) return res.status(429).json({ runId: null, status: 'too-soon', mode: 'sources', note: gate.why });
    startSourcePass(wf, { force: true });
    return res.json({ runId, status: 'running', mode: 'sources' });
  }
  /* The run's input, if the caller has one: {"input": {...}} becomes {{input.*}} in every goal. */
  const input = req.body && req.body.input && typeof req.body.input === 'object' ? req.body.input : null;
  if (runningWatchers.size) return res.json({ runId: null, status: 'busy', note: `another watcher pass holds the browser (${[...runningWatchers].join(', ')}) — it starts as soon as that finishes` });
  runningWatchers.add(wf.id);
  if (String(require('./watcherFeed').getConfig(wf.id).mode) === 'replies') {
    replyWatchTick(wf, consoleOwner() || req.client.owner, { force: true }).catch((e) => log.error('[reply-watch] ' + wf.id + ': ' + e.message)).finally(() => runningWatchers.delete(wf.id));
    return res.json({ runId, status: 'running', mode: 'replies' });
  }
  if (String(require('./watcherFeed').getConfig(wf.id).mode) === 'gigs') {
    gigWatchTick(wf, consoleOwner() || req.client.owner, { force: true }).catch((e) => log.error('[gig-watch] ' + wf.id + ': ' + e.message)).finally(() => runningWatchers.delete(wf.id));
    return res.json({ runId, status: 'running', mode: 'gigs' });
  }
  if (String(require('./watcherFeed').getConfig(wf.id).mode) === 'posts') {
    postWatchTick(wf, consoleOwner() || req.client.owner, { force: true }).catch((e) => log.error(`[post-watch] ${wf.id}: ${e.message}`)).finally(() => runningWatchers.delete(wf.id));
    return res.json({ runId, status: 'running', mode: 'posts' });
  }
  if (String(require('./watcherFeed').getConfig(wf.id).mode) === 'gsc') {
    gscWatchTick(wf, consoleOwner() || req.client.owner, { force: true, runId }).catch((e) => log.error('[gsc-watch] ' + wf.id + ': ' + e.message)).finally(() => runningWatchers.delete(wf.id));
    return res.json({ runId, status: 'running', mode: 'gsc' });
  }
  /*
   * A FLOW WHOSE ROLE NEEDS A DEVICE IS HANDED OVER, NOT ATTEMPTED HERE.
   *
   * The CapCut edit is the case this exists for. Its role needs CDP drag-interception, which the
   * cluster's browser does not have — it can load the editor and then cannot drop a clip on the
   * timeline. Driven here anyway, a run spends its whole budget looking at the page and reports on
   * the editor instead of producing a video, which is exactly what happened on 22/09.
   *
   * So: the role states its requirement (data), the ring finds a device that meets it, and the whole
   * flow goes there. No capable device means a refusal WITH the reason, never a cluster attempt —
   * the same rule the Cloudflare-gated platforms already follow.
   */
  const devNeed = deviceNeedOf(wf);
  if (devNeed) {
    const r = deviceHub.routeDevice(req.client.owner, devNeed);
    if (!r.deviceId) {
      runningWatchers.delete(wf.id);
      log.info(`[workflow] "${wf.name}" needs a device — ${r.reason}`);
      return res.status(409).json({ error: `"${wf.name}" runs on a device, not on the cluster`, reason: r.reason, need: devNeed, candidates: r.candidates });
    }
    handOverToDevice(r, wf, input, runId).catch((e) => log.error(`[ring] hand-over of "${wf.name}": ${e.message}`));
    return res.json({ runId, status: 'dispatched', device: r.name, deviceId: r.deviceId, need: devNeed });
  }

  const startedAtM = Date.now();
  workflows.drive(wf, { runAgent: makeRunAgent(req.client), runRecon: makeRunRecon(), runVerify: makeRunVerify(req.client), runFetch: makeRunFetch(req.client), runScript: makeRunScript(req.client), input, persist: workflows.persistRun, runId })
    .then((run) => { if (wf.kind === 'security') recordSecurityPass(wf, startedAtM, run); else { recordRolePass(wf, startedAtM, run); return triggerFollowUps(wf, req.client.owner); } })
    .catch((e) => log.error(`[workflow] ${wf.id} run died: ${e.message}`))
    .finally(() => runningWatchers.delete(wf.id));
  res.json({ runId, status: 'running' });
});

/*
 * Start a Messenger conversation with ONE contact, guided by the owner — fired from a contact card in
 * a run's results. Reuses the workflow step runner so it lands on the facebook profile and its drafted
 * opener parks at the act gate (or auto-sends) exactly like an automation reply — which is why it then
 * shows up in the same approvals queue. Fire-and-forget; the browser work outlives the HTTP response.
 */
app.post('/v1/agent/message-contact', authed, (req, res) => {
  const { name, threadUrl, guidance, autoApprove } = req.body || {};
  if (!String(guidance || '').trim()) return res.status(400).json({ error: 'say what the message should be about' });
  const who = String(name || 'this contact').slice(0, 120);
  const where = /^https?:\/\//.test(String(threadUrl || '')) ? ` at ${String(threadUrl).slice(0, 400)}` : '';
  const goal = `Open the Facebook Messenger chat with ${who}${where}. Start this conversation, in my voice: ${String(guidance).slice(0, 1500)}`;
  try {
    makeRunAgent(req.client)({ node: { role: 'messenger-start-a-chat', profile: 'facebook' }, goal, autoApprove: !!autoApprove })
      .catch((e) => log.error(`[messenger] opener for ${who} failed: ${e.message}`));
    res.json({ ok: true, name: who });
  } catch (e) { fail(res, e); }
});
app.get('/v1/workflows/:id', authed, (req, res) => {
  const w = workflows.read(req.params.id); if (!w) return res.status(404).json({ error: 'No such automation.' });
  res.json(w);
});
app.put('/v1/workflows/:id', authed, (req, res) => {
  if (!workflows.read(req.params.id)) return res.status(404).json({ error: 'No such automation.' });
  try { res.json(workflows.save({ ...(req.body || {}), id: req.params.id }, wfRoleNames())); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.delete('/v1/workflows/:id', authed, (req, res) => {
  /*
   * AN ORGAN'S FLOW IS NOT DELETED FROM HERE. Removing Herald's reply flow would stop every reply
   * the desk sends, with nothing on screen to say what broke — and the desk would simply register
   * it again on its next restart. Disconnecting the organ is how you get rid of it.
   */
  const w = workflows.read(req.params.id);
  if (w && w.owner) return res.status(409).json({ error: `This automation belongs to ${w.owner}. Disconnect ${w.owner} to remove it — deleting it here would stop its work and it would come back on the next restart.` });
  res.json({ removed: workflows.remove(req.params.id) });
});
app.get('/v1/workflow-runs/:id', authed, (req, res) => {
  const r = workflows.readRun(req.params.id); if (!r) return res.status(404).json({ error: 'No such run.' });
  res.json(r);
});
// A watcher's deduped, accumulating result feed (only-new, urgency-ranked, handled-aware).
app.get('/v1/watchers/:id/feed', watchOrAuthed('feed'), (req, res) => {
  try {
    const wf = require('./watcherFeed'); const c = wf.getConfig(req.params.id) || {};
    const hideAfter = Number(c.hideAfterDays) || 14;   // older than this is history, not a to-do
    let items = wf.list(req.params.id).filter((it) => it.handled || wf.ageDays(it) <= hideAfter).map((it) => ({ ...it, draftState: wf.stateOf(it) }));
    const limit = Number(req.query.limit);
    if (Number.isFinite(limit) && limit > 0) items = items.slice(0, Math.min(500, Math.round(limit)));
    /* A sources watcher also says how each source stood on its last read (ok / blocked / thin / …). */
    const extra = String(c.mode) === 'sources' ? require('./sourceWatch').statusOf(req.params.id, c) : {};
    res.json({ items, counts: wf.counts(req.params.id), ...extra });
  }
  catch (e) { res.json({ items: [], counts: { total: 0, unhandled: 0 } }); }
});

/* Where the SERVER leaves the internet — the address a sources pass is seen from. The tailnet exit
   the browser may use is reported beside it, so nobody mistakes one for the other. */
app.get('/v1/egress', watchOrAuthed('egress'), async (req, res) => {
  try {
    const out = await require('./sourceWatch').egress();
    let browserExit = null;
    try { const s = await tailscale.status(); browserExit = (s && s.exitNode) || null; } catch (e) { browserExit = null; }
    res.json({ ...out, browserExit, note: 'a sources watcher reads over this address with no proxy and no device; browser sessions may leave elsewhere' });
  } catch (e) { res.status(502).json({ error: `could not measure the address: ${e.message}`, via: 'cluster' }); }
});

/*
 * A SOURCES WATCHER, MADE IN ONE CALL: the flow (just a schedule) and its config. Hours, not minutes —
 * sourceWatch refuses to read the same pages more than once an hour anyway.
 */
/*
 * WATCH ONE POST FOR NEW COMMENTS (2026-11-20): a session polled the notifications page every ten minutes.
 * A posts watcher (postWatch.js) reads the post's whole comment tree on a schedule, keeps every branch and
 * drafts replies; this makes one for a post, from the connector, and its new comments reach the owner's
 * phone as a notification (notifyPhones). watcher_feed reads what it found.
 */
app.post('/v1/watchers/posts', authed, (req, res) => {
  try {
    const pw = require('./postWatch'); const b = req.body || {};
    const url = String(b.url || '').trim();
    if (!pw.postIdOf(url)) return res.status(400).json({ error: 'that is not a post link (needs post_id or /posts/<id>/)' });
    const hours = Math.max(1, Math.min(24, Math.round(Number(b.everyHours) || 1)));
    const trigger = { type: 'schedule', every: 'hour', n: hours };
    const rec = workflows.save({ name: String(b.name || 'Comments on a post').slice(0, 120), active: true, trigger, nodes: [{ id: 'trigger', type: 'trigger', label: 'Every ' + hours + ' h', trigger }], edges: [] }, wfRoleNames());
    const wid = (rec && rec.id) || (rec && rec.workflow && rec.workflow.id);
    require('./watcherFeed').setConfig(wid, { mode: 'posts', postUrls: [url], selfDiscover: false, notifyPhone: b.notify !== false,
      ...(b.profile ? { profile: profiles.safeName(String(b.profile)) } : {}) });
    res.json({ id: wid, watching: url, everyHours: hours, notify: b.notify !== false,
      next: 'watcher_run starts a pass now; watcher_feed shows the comments it found and the ones waiting on you. The pass reads Facebook in the "facebook" browser profile of this account, which must be signed in.' });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

app.post('/v1/watchers/sources', authed, (req, res) => {
  try {
    const sw = require('./sourceWatch'); const b = req.body || {};
    const sources = sw.normalizeSources(b.sources); const keywords = sw.normalizeKeywords(b.keywords);
    if (!sources.length) return res.status(400).json({ error: 'give at least one https source: [{id, name, url, lang}]' });
    const hours = Math.max(1, Math.min(24, Math.round(Number(b.everyHours) || 1)));
    const trigger = { type: 'schedule', every: 'hour', n: hours };
    const rec = workflows.save({ name: String(b.name || 'Sources watcher'), active: b.active !== false, trigger, nodes: [{ id: 'trigger', type: 'trigger', label: 'Every ' + hours + ' h', trigger }], edges: [] }, wfRoleNames());
    const wid = (rec && rec.id) || (rec && rec.workflow && rec.workflow.id);
    require('./watcherFeed').setConfig(wid, { mode: 'sources', sources, keywords, hideAfterDays: Number(b.hideAfterDays) || 30 });
    res.json({ id: wid, sources: sources.length, keywords: keywords.length, everyHours: hours });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

/*
 * A sources watcher's list and keywords, editable by a watch key with the `sources` scope — so a site's
 * own admin panel can manage what it watches without ever holding a full key. Only these two fields
 * are written, normalised exactly as the pass reads them; the mode, schedule and everything else stay.
 */
app.put('/v1/watchers/:id/sources', watchOrAuthed('sources'), (req, res) => {
  const feed = require('./watcherFeed');
  if (String((feed.getConfig(req.params.id) || {}).mode) !== 'sources') return res.status(400).json({ error: 'not a sources watcher' });
  const sw = require('./sourceWatch'); const b = req.body || {};
  const patch = {};
  if (b.sources !== undefined) { patch.sources = sw.normalizeSources(b.sources); if (!patch.sources.length) return res.status(400).json({ error: 'keep at least one https source' }); }
  if (b.keywords !== undefined) patch.keywords = sw.normalizeKeywords(b.keywords);
  const c = feed.setConfig(req.params.id, patch);
  res.json({ sources: (c.sources || []).length, keywords: (c.keywords || []).length, ...sw.statusOf(req.params.id, c) });
});

/* Watch keys: minted, listed and revoked by the owner only (a watch key cannot reach these). */
app.post('/v1/watchers/:id/keys', authed, (req, res) => {
  if (String((require('./watcherFeed').getConfig(req.params.id) || {}).mode) !== 'sources') return res.status(400).json({ error: 'a watch key is only made for a sources watcher' });
  try { const b = req.body || {}; res.json(watchKeys.mint(req.params.id, { scopes: b.scopes, label: b.label })); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.get('/v1/watchers/:id/keys', authed, (req, res) => res.json({ keys: watchKeys.list(req.params.id) }));
app.delete('/v1/watchers/:id/keys/:kid', authed, (req, res) => {
  const mine = watchKeys.list(req.params.id).some((k) => k.id === req.params.kid);
  res.json({ revoked: mine ? watchKeys.revoke(req.params.kid) : false });
});
app.post('/v1/watchers/:id/feed/handled', authed, (req, res) => {
  try { const b = req.body || {}; res.json({ ok: require('./watcherFeed').markHandled(req.params.id, b.key, b.handled !== false) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
// A watcher's follow-up config (generic): { followUpFlowId, followUpKinds:[] } — any flow, any item kinds.
app.get('/v1/watchers/:id/config', authed, (req, res) => { try { res.json(require('./watcherFeed').getConfig(req.params.id)); } catch (e) { res.json({}); } });
app.put('/v1/watchers/:id/config', authed, (req, res) => { try { res.json(require('./watcherFeed').setConfig(req.params.id, req.body || {})); } catch (e) { res.status(400).json({ error: e.message }); } });

/*
 * APPROVE A DRAFT = POST IT. A follow-up drafts in draft-only mode (the flow saves the text and ends,
 * so the one browser session is free for the next item) — which means nobody is parked at a gate
 * waiting for this yes. So approving runs a small POSTER: open the thread, EXPAND it, re-check that
 * nothing was answered in the meantime (a draft can sit in Results for hours; double-answering in
 * public is the one failure that embarrasses), then post the owner's exact words. If the drafting job
 * happens to still be parked (a live Reply Desk gate), the yes goes to that job instead. `dryRun`
 * does everything except the final act — the safe way to prove the poster on a real thread.
 */
function posterFlow(dryRun) {
  const goal = dryRun
    ? 'DRY RUN - verify only, post NOTHING. use_my_profile, then open {{input.url}}. THE MESSAGE TO ANSWER is by {{input.author}} and begins: "{{input.said}}" - the comment_id in the URL points at it and Facebook highlights it. Find THAT message (expand its hidden replies if needed, at most 3 expands, only around it - ignore other threads on the page). Then call note with ONE line: (a) has {{input.author}} already received a reply from me AFTER that message (yes/no) and (b) which numbered element is the Reply / Beantwoorden control under {{input.author}}\'s message. Then finish. Do NOT call act, do NOT type.'
    : 'use_my_profile, then open {{input.url}}. THE MESSAGE TO ANSWER is by {{input.author}} and begins: "{{input.said}}" - the comment_id in the URL points at it and Facebook highlights it. Find THAT message (expand its hidden replies if needed, at most 3 expands, only around it - ignore other threads on the page). If a reply from me to {{input.author}} already sits AFTER that message, call note "already answered" and finish - post nothing. Otherwise call look, find the Reply / Beantwoorden control directly under {{input.author}}\'s message, and call act(kind: reply, index: <that element>, text: <EXACTLY the text below, unchanged, nothing added>). Then call note "posted" and finish.\n\nTEXT TO POST (verbatim):\n{{input.text}}';
  return { id: 'watcher-post-approved-reply', name: 'Post approved reply', autoApprove: !dryRun,
    nodes: [{ id: 'trigger', type: 'trigger', label: 'Approved in Results', trigger: { type: 'manual' } },
            { id: 'n0', type: 'agent', label: 'Re-check the thread, then post', role: 'facebook-post-approved-reply', profile: 'facebook', goal, maxSteps: 50, maxPages: 10 }],
    edges: [{ from: 'trigger', to: 'n0' }] };
}
const posterVerdict = (run) => {
  const notes = [];
  for (const st of ((run && run.steps) || [])) { const o = (st && st.output) || {}; for (const k of ['note', 'report', 'outcome']) if (o[k]) notes.push(String(o[k])); }
  return notes.join(' | ').slice(0, 700);
};
/* TRIGGER AN OFFER FROM A RESULT. Writes the draft onto the feed item and sends NOTHING: the owner
   approves and sends from the residential node. A demo link is only ever included when it has just
   answered 200 with a certificate a browser will accept - a warning page costs more than no link. */
app.post('/v1/watchers/:id/feed/draft', authed, async (req, res) => {
  try {
    const feed = require('./watcherFeed');
    const gigWatch = require('./gigWatch');
    const key = String((req.body && (req.body.key || req.body.url)) || '');
    const item = feed.list(req.params.id).find((x) => x.key === key || x.url === key);
    if (!item) return res.status(404).json({ error: 'No such result.' });
    const demoUrl = String((req.body && req.body.demoUrl) || '');
    let demoVerified = false;
    if (demoUrl) {
      try {
        const r = await fetch(demoUrl, { redirect: 'follow' });
        demoVerified = !!(r && r.ok);
      } catch (e) { demoVerified = false; }
    }
    /* Price and days are read off the GIG, so they are produced with the words and stored beside
       them - the approve step must never invent a number the owner has not seen. */
    /* pricing comes from THIS watcher's config (rate, discount, hour bounds, rounding), so the rate
       is the owner's and changing it needs no deploy. */
    /* A gig already priced keeps its number: redrafting the words must not move the quote the owner
       has seen. `reprice:true` is the deliberate way to change it. */
    const prev = Number((item.fields || {}).payment) || 0;
    const reprice = !!(req.body && req.body.reprice);
    /* THE TERM IS PINNED LIKE THE PRICE. A pinned price over a free-floating scope is not
       stability: the same gig came back `xl` at 7 days then `large` at 5 days, and because the
       price was held the offer silently drifted to 171 zl/h. An explicit workDays in the body is
       the owner setting the term; otherwise the term the owner has already seen is kept. */
    const prevDays = Number((item.fields || {}).workDays) || 0;
    const askDays = Number((req.body && req.body.workDays) || 0);
    const pinDays = reprice ? askDays : (askDays || prevDays);
    const offer = await gigWatch.offerFor(item, {
      settings: settingsStore.read(), demoUrl, demoVerified,
      pricing: gigWatch.configFor(req.params.id),
      pinnedPayment: reprice ? 0 : prev,
      pinnedWorkDays: pinDays,
    });
    /* english_not_sent is for an owner who does not read Polish: it sits in fields (which the
       results screen renders as its own row) and NEVER in draft, because draft is the text the
       poster types into the offer form. The name says so out loud. */
    const fields = Object.assign({}, item.fields || {}, {
      payment: offer.payment, workDays: offer.workDays, hours: offer.hours, priced: offer.priced,
      size: offer.size || '', english_not_sent: offer.textEn || '',
      /* THE CHECK IS WORTHLESS IF THE OWNER CANNOT SEE IT. offerFor inspects its own Polish
         and retries once, but the first version of this route dropped the surviving findings
         on the floor, so a rough draft still looked clean on the results screen. Stored in
         fields so it renders beside the draft, and echoed in the response below. */
      voice_issues: (offer.voiceIssues || []).join(", "),
      scoped_quote: !!offer.scoped,
    });
    feed.mark(req.params.id, item.key, { draft: offer.text, fields });
    res.json({ ok: true, key: item.key, title: item.title, url: item.url, demoUsed: demoVerified,
      draft: offer.text, english: offer.textEn || '', payment: offer.payment, hours: offer.hours, size: offer.size, pinned: !reprice && prev > 0, workDays: offer.workDays, priced: offer.priced,
      voiceIssues: offer.voiceIssues || [], scoped: !!offer.scoped, bandHours: offer.bandHours || 0,
      daysPinned: !!offer.daysPinned });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/v1/watchers/:id/feed/approve', authed, (req, res) => {
  const feed = require('./watcherFeed'); const b = req.body || {}; const wid = req.params.id;
  const it = feed.list(wid).find((x) => x.key === b.key);
  if (!it) return res.status(404).json({ error: 'no such item' });
  const text = String(b.text || it.draft || '').trim();
  if (!text) return res.status(400).json({ error: 'nothing to post' });
  /* A GIG WATCHER POSTS AN OFFER, NOT A REPLY. Sending it down the comment replier could only ever
     fail on "no comment id in the link", which is exactly what happened the first time a gig was
     approved. Route it to the form driver instead. */
  if (String((feed.getConfig(wid) || {}).mode) === 'gigs') {
    const gigRun = 'gig-offer-' + Date.now();
    const f0 = it.fields || {};
    const pay = Number(b.payment || f0.payment || 0);
    const days = Number(b.workDays || f0.workDays || 0) || 7;
    if (!(pay > 0)) return res.status(400).json({ error: 'no price on this gig yet - press Draft again to price it' });
    feed.mark(wid, it.key, { posting: true, postFailed: false, postRunId: gigRun, draft: text });
    /*
     * APPROVE MEANS SEND. This was `!!b.confirm`, so an absent flag meant fill-and-stop — and no UI
     * has ever sent that flag, which means the Approve button never once completed an offer. It
     * filled the form, reached the summary, verified its own price and body, and stopped one click
     * short while the feed recorded posted:"summary". That reads like success unless you know only
     * "submitted" means sent, so an approved offer sat unsent and looked delivered.
     *
     * The approval rule is unchanged and this is not a loosening of it: a human pressing Approve is
     * the gate, and they have pressed it. Passing confirm:false is still honoured and now means
     * something deliberate — fill and park it for a look, without sending.
     */
    const confirmSend = b.confirm !== false;
    postGigOffer(wid, it, consoleOwner() || req.client.owner, text, pay, days, confirmSend)
      .then((r) => { feed.mark(wid, it.key, { posting: false, posted: r.stage, postUrl: r.url, postNote: r.note, handled: r.stage === 'submitted' }); log.info('[gig-offer] ' + it.key + ': ' + r.stage + ' ' + r.note); })
      .catch((e) => { feed.mark(wid, it.key, { posting: false, postFailed: true, posted: 'failed: ' + e.message }); log.error('[gig-offer] ' + it.key + ': ' + e.message); });
    return res.json({ mode: 'gigs', runId: gigRun, status: 'posting', payment: pay, workDays: days });
  }
  const dryRun = !!b.dryRun;
  // still parked at a live gate? then the yes belongs to that job
  let live = null; try { live = it.draftJobId ? jobs.get(it.draftJobId) : null; } catch (e) { live = null; }
  const pend = live && (live.proposals || []).find((p) => p.pid === it.draftPid && p.state === 'pending');
  if (pend && !jobs.isOver(live) && !dryRun) {
    jobs.decide(live, it.draftPid, 'approved', text);
    feed.mark(wid, it.key, { handled: true, posted: 'live', draft: text });
    return res.json({ mode: 'live' });
  }
  const owner = consoleOwner() || req.client.owner;
  const runId = `watcher-post-approved-reply-${Date.now()}`;
  feed.mark(wid, it.key, dryRun ? { dryRunId: runId, dryRunResult: '' } : { posting: true, postFailed: false, postRunId: runId, draft: text });
  /* THE POSTER IS CODE, NOT AN AGENT (see postWatch.postReply): open the comment's own deep link, find
     that comment by id, press its Reply, type the exact words, submit, and prove the reply is on the
     page with the owner's name — never typing twice. Shares the one browser with the watcher passes:
     wait for a running pass (up to 4 min) and hold the lock while posting. */
  const lockKey = `poster:${wid}:${runId}`;   // one lock PER POST: four approvals of the same watcher take turns instead of typing over each other
  const cfgP = feed.getConfig(wid) || {};
  const want = profiles.safeName(cfgP.profile || 'facebook'); const maxConcurrent = Math.max(2, Number(process.env.MAX_CONTEXTS) || 8);
  /* The reply is posted where the login lives (loginOnDevice): on the phone that holds it, never by the cluster. */
  const home = watchHome(owner, want, 'https://www.facebook.com/');
  if (home.waiting || home.busy) {
    const why = home.busy ? `${home.reason}; approve again in a few minutes` : `${home.reason}; approve again when it is online`;
    feed.mark(wid, it.key, dryRun ? { dryRunResult: 'failed: ' + why } : { posting: false, postFailed: true, posted: 'failed: ' + why });
    return res.json({ mode: dryRun ? 'dry-run' : 'post', runId, waiting: why });
  }
  let devicePage = null;
  if (home.device) {
    const rs = { id: `post-${wid}`, profile: want };
    if (sessionRing.attach(rs, [owner], { device: home.device, profile: home.profile || null })) devicePage = require('./ringPlaywright').ringPage(sessionRing, rs);
  }
  const session = async () => {
    if (devicePage) return { page: devicePage };
    let s = pool.listFor(owner).find((x) => x.profile === want); if (s) s = pool.get(s.sessionId);
    let dead = false; try { dead = !s || !s.page || (s.page.isClosed && s.page.isClosed()); } catch (e) { dead = true; }
    if (dead) { const o = await pool.createSession({ owner, maxConcurrent, profile: want, takeover: true }); s = pool.get(o.sessionId); }
    return s;
  };
  const touch = () => { try { const s = pool.listFor(owner).find((x) => x.profile === want); const live = s && pool.get(s.sessionId); if (live) live.lastUsed = Date.now(); } catch (e) { /* best effort */ } };
  (async () => {
    /* Claim a place at once (so the scheduler starts no NEW pass), then wait for the pass that is
       already running to finish — however long it takes, up to 12 min. Never proceed on top of it:
       a crawl and a post on the same page mean the wrong page for one of them. */
    runningWatchers.add(lockKey);
    const t0 = Date.now(); const others = () => [...runningWatchers].some((k) => k !== lockKey && k.startsWith('poster:'));
    while (others() && Date.now() - t0 < 720000) await new Promise((r) => setTimeout(r, 2000));
    if (others()) { runningWatchers.delete(lockKey); feed.mark(wid, it.key, dryRun ? { dryRunResult: 'failed: browser busy for 12 min' } : { posting: false, postFailed: true, posted: 'failed: the browser stayed busy for 12 minutes — approve again' }); return; }
    try {
      const pw = require('./postWatch');
      const r = await pw.postReply((await session()).page, it.url, text, { meName: cfgP.meName || '', dryRun, touch });
      log.info(`[poster] ${it.fields && it.fields.author}: ${JSON.stringify(r)}`);
      if (dryRun) feed.mark(wid, it.key, { dryRunResult: (r.dryRun ? 'ok: ' : 'failed: ') + r.detail });
      else if (r.posted) {
        feed.mark(wid, it.key, { posting: false, handled: true, posted: 'posted — ' + r.detail, fields: Object.assign({}, it.fields, { status: 'answered' }) });
        // what the owner posted vs what was drafted: the drafter learns from the difference
        try { const o = require('./people').recordOutcome('facebook', (it.fields || {}).author, { draft: it.draft, posted: text }); log.info(`[post-watch] outcome for ${(it.fields || {}).author}: ${o.kind} (${o.similarity})`); } catch (e) { /* bonus */ }
      }
      else if (r.alreadyAnswered) feed.mark(wid, it.key, { posting: false, handled: true, posted: 'already answered on the page', fields: Object.assign({}, it.fields, { status: 'answered' }) });
      else feed.mark(wid, it.key, { posting: false, postFailed: true, posted: 'failed: ' + r.detail });
    } catch (e) {
      log.error(`[poster] ${e.message}`);
      feed.mark(wid, it.key, dryRun ? { dryRunResult: 'failed: ' + e.message } : { posting: false, postFailed: true, posted: 'failed: ' + e.message });
    } finally { runningWatchers.delete(lockKey); }
  })();
  res.json({ mode: dryRun ? 'dry-run' : 'post', runId });
});
app.post('/v1/watchers/:id/feed/deny', authed, (req, res) => {
  const feed = require('./watcherFeed'); const b = req.body || {}; const wid = req.params.id;
  const it = feed.list(wid).find((x) => x.key === b.key);
  if (!it) return res.status(404).json({ error: 'no such item' });
  try { const live = it.draftJobId ? jobs.get(it.draftJobId) : null; if (live && !jobs.isOver(live)) jobs.decide(live, it.draftPid, 'skipped'); } catch (e) { /* no live gate */ }
  feed.mark(wid, it.key, { handled: true, posted: 'denied' });
  res.json({ ok: true });
});

/*
 * THE AUTOMATION SCHEDULER. A quiet once-a-minute tick that fires ACTIVE workflows whose trigger is a
 * schedule and which are due. It is off by construction — a workflow only fires once it is switched
 * Active — and every run is isolated, so a bad schedule fails its own run and touches nothing else.
 * Runs as the single console owner (there is only one), on that owner's profiles.
 */
const consoleOwner = () => { try { const a = accounts.load(); return a && a.username; } catch { return null; } };
/*
 * WHEN A WATCHER IS DUE lives in workflows.js, with the other two rules that read the same trigger
 * (how often it fires, and how long silence means something). It moved there to be testable: at module
 * scope here, unexported, the only thing a test could do was match its source with a regex, and a
 * regex is perfectly happy with a date rule that is wrong.
 */
const scheduleDue = (cfg, lastMs, when) => workflows.scheduleDue(cfg, lastMs, when);
/* One watcher pass at a time. A second pass (a schedule firing, or a hand-started run) that
   overlaps the first fights it for the one browser session and every follow-up draft errors on a
   busy profile. This gate makes collect finish and free the session before the follow-ups draft. */
/*
 * NOT A BARE SET. The flag was released in .finally(), which cleans up after a pass that throws but
 * not after one whose promise never settles — and then nothing ever releases it, because the only
 * code that would is the callback that never ran. Seen in production: a pass sat here for 114
 * minutes on an inactive watcher, holding no session, blocking every other watcher pass, every flow
 * run and the deployer's idle gate, because the gates below ask `.size`. See src/runningWatchers.js.
 */
const { RunningWatchers } = require('./runningWatchers');
const runningWatchers = new RunningWatchers(log);

/*
 * SOURCES PASSES HAVE THEIR OWN FLAG. They read public pages over plain HTTP from this process (see
 * sourceWatch.js) and never touch a browser, a profile, the tailnet or a device, so they must not
 * take the one-browser gate above — nor be held up by it. The same reaping flag, one per watcher.
 */
const sourcePasses = new RunningWatchers(log);
function startSourcePass(wf, { force = false } = {}) {
  if (sourcePasses.has(wf.id)) return false;
  sourcePasses.add(wf.id);
  const feed = require('./watcherFeed');
  /* Recorded BEFORE it runs, as every non-flow mode does: scheduleDue() reads the last run, and a mode
     that never records one fires again on the very next tick. */
  const startedAt = new Date();
  workflows.persistRun({ id: `${wf.id}-${startedAt.getTime()}`, workflow_id: wf.id, name: wf.name, status: 'done', started_at: startedAt.toISOString(), ended_at: startedAt.toISOString(), steps: [] });
  require('./sourceWatch').pass(wf.id, feed.getConfig(wf.id) || {}, { feed, force, log: (m) => log.info(m) })
    .then((r) => {
      if (!r || !r.ran) { if (r && r.why) log.info(`[source-watch] ${wf.id}: skipped — ${r.why}`); return; }
      const blocked = r.sources.filter((s) => s.status === 'blocked').length;
      const ok = r.sources.filter((s) => s.status === 'ok').length;
      feed.setConfig(wf.id, { lastPass: { at: r.at, status: ok ? 'ok' : 'nothing-read', via: 'cluster', note: `${ok}/${r.sources.length} source(s) read from the server, ${blocked} refused it, ${r.filed} new item(s)` } });
    })
    .catch((e) => log.error(`[source-watch] ${wf.id}: ${e.message}`))
    .finally(() => sourcePasses.delete(wf.id));
  return true;
}

/*
 * POST WATCHER PASS. A watcher whose config says mode:"posts" is not driven as a flow: the server
 * crawls each watched post on the profile session (deterministic, no model at the wheel), folds the
 * comment tree into the feed with every branch's standing, and drafts one dedicated reply per person
 * waiting on the owner - a text call with the post and the whole branch as context. See postWatch.js.
 */
/**
 * A GIG PASS. The board needs no login, so this is the cheap sibling of postWatchTick: take a page
 * from the pool, sweep the boards named in THIS WATCHER'S OWN CONFIG, and let gigWatch rank what it
 * finds into the watcher's feed. Applying is never done here - a draft is offered, the owner sends.
 */
async function gigWatchTick(wf, owner, opts) {
  const gigWatch = require('./gigWatch');
  const cfg = require('./watcherFeed').getConfig(wf.id) || {};
  const profile = profiles.safeName(cfg.profile || 'default');
  const cap = Number(process.env.MAX_CONTEXTS) || 8;
  const getPage = async () => {
    let ref = pool.listFor(owner).find((x) => x.profile === profile);
    let live = null;
    try { live = ref ? pool.get(ref.sessionId) : null; } catch (e) { live = null; }
    let dead = false;
    try { dead = !live || !live.page || (live.page.isClosed && live.page.isClosed()); } catch (e) { dead = true; }
    if (dead) { const o = await pool.createSession({ owner, maxConcurrent: cap, profile, takeover: true }); live = pool.get(o.sessionId); }
    live.lastUsed = Date.now();
    return live.page;
  };
  const swept = await gigWatch.tick(getPage, wf.id, { log: (m) => log.info(m), config: (opts && opts.config) || null });
  /*
   * AND DRAFT THE FRESH ONES, so the owner opens the results to words rather than to a list.
   *
   * A gig collects five offers in fourteen minutes here and ninety in six days, so a draft that
   * waits for somebody to ask for it arrives after the board has moved. Narrow on purpose: a draft
   * is a model call, so only what is fresh AND ranks above the bar earns one, a couple per sweep at
   * most, and never something already drafted, handled or sent.
   */
  try { await autoDraftFresh(wf.id, cfg); } catch (e) { log.warn(`[gig-watch] ${wf.id}: auto-draft skipped (${e.message})`); }
  return swept;
}

/** How many fresh gigs may be drafted in one sweep, and what counts as fresh. Owner-editable data. */
async function autoDraftFresh(wid, cfg = {}) {
  if (cfg.autoDraft === false) return 0;                       // opt out, per watcher
  const feed = require('./watcherFeed');
  const gigWatch = require('./gigWatch');
  /* The CHOICE lives in gigWatch as a pure function, so what we spend tokens on is testable. */
  const rows = gigWatch.pickForAutoDraft(feed.list(wid), cfg);
  if (!rows.length) return 0;

  let n = 0;
  for (const it of rows) {
    try {
      /* The SAME call the draft route makes, so a drafted-on-sweep offer and a drafted-by-hand one
         are the same object with the same price, the same pin and the same self-check. */
      const offer = await gigWatch.offerFor(it, {
        settings: settingsStore.readAuto(),
        pricing: gigWatch.configFor(wid),
        pinnedPayment: Number((it.fields || {}).payment) || 0,
      });
      const fields = Object.assign({}, it.fields || {}, {
        payment: offer.payment, workDays: offer.workDays, hours: offer.hours, priced: offer.priced,
        size: offer.size || '', english_not_sent: offer.textEn || '',
        voice_issues: (offer.voiceIssues || []).join(', '), scoped_quote: !!offer.scoped,
        drafted_by: 'sweep',
      });
      feed.mark(wid, it.key, { draft: offer.text, fields });
      n += 1;
      log.info(`[gig-watch] ${wid}: drafted "${String(it.title || '').slice(0, 50)}" on the sweep`
        + ` — ${offer.payment} PLN, ${offer.workDays} d, ${offer.size}`
        + ((offer.voiceIssues || []).length ? ` [${offer.voiceIssues.join(', ')}]` : ''));
    } catch (e) {
      log.warn(`[gig-watch] ${wid}: could not draft "${String(it.title || '').slice(0, 40)}": ${e.message}`);
    }
  }
  if (n) log.info(`[gig-watch] ${wid}: ${n} fresh gig(s) drafted and waiting for approval`);
  return n;
}

/*
 * A SEARCH CONSOLE PASS.
 *
 * The master used to be the courier: it held a daily audit slot, dispatched this walk to the browser,
 * polled the job for its findings and forwarded them to Pulse. The middle step was the single point of
 * failure — one walk that landed on a signed-out account spent the whole slot, and Pulse went eleven
 * days without a reading while the screen still showed the last one as though it were current.
 *
 * The browser is the only thing here that can see the console, so it does the whole job: the flow runs
 * as any role watcher's does, then what it read is FILED to Pulse and written into the feed.
 *
 * NOTHING HERE IS ACTED ON. gsc.audit cannot press anything — no Request indexing, no Validate fix, no
 * marking a message read — so the rows carry no draft and the cards carry no buttons. The only
 * question this watcher answers is what the console says and whether Pulse has today's copy of it.
 */
async function gscWatchTick(wf, owner, opts) {
  const gscWatch = require('./gscWatch');
  const pulseClient = require('./pulse');
  const feed = require('./watcherFeed');
  const cfg = feed.getConfig(wf.id) || {};
  const app = String(cfg.app || '').trim();
  /* ONCE A DAY, whatever the interval says — the watcher editor offers minutes and this is a walk
     through six tabs of a signed-in console for numbers that move daily. See gscWatch.duePass. */
  const due = gscWatch.duePass(cfg, Date.now(), opts || {});
  if (!due.due) { log.info(`[gsc-watch] ${wf.id}: skipped — ${due.why}`); return 0; }
  const startedAt = Date.now();
  const c = { owner, maxConcurrent: 2, watch: true, background: !(opts && opts.force) };
  const run = await workflows.drive(wf, { runAgent: makeRunAgent(c), runRecon: makeRunRecon(), runVerify: makeRunVerify(c), runFetch: makeRunFetch(c), runScript: makeRunScript(c), persist: workflows.persistRun, runId: (opts && opts.runId) || `${wf.id}-${Date.now()}` });

  /* What the walk wrote down as it read, off the job itself — so a walk stopped halfway still counts. */
  const findings = gscWatch.findingsOf(run, (id) => { const j = jobs.get(id); return j ? jobs.view(j) : null; });

  /*
   * FILE, THEN READ BACK. Our own 200 is not evidence that Pulse holds the row, and "is Pulse up to
   * date" is the question the results page answers — so it is answered with what Pulse gives back.
   */
  const filed = (app && findings.length)
    ? await pulseClient.recordGscHealth(app, findings)
    : { ok: false, wired: pulseClient.wired(), filed: 0, skipped: 0, why: app ? 'nothing read this pass' : 'this watcher has no app name in its config' };
  const held = app
    ? await pulseClient.gscHealth(app)
    : { ok: false, wired: pulseClient.wired(), findings: [], latestDay: null, why: 'this watcher has no app name in its config' };

  /*
   * FIRST RETIRE WHAT WE CAN NO LONGER BE READING. A row is keyed on the tab it came from and that tab
   * carries the property, so a watcher repointed at the real property (my-app.engineer is a DOMAIN
   * property; the URL-prefix form was never verified) cannot reach the rows the old one made. Handled,
   * not deleted — each was a true reading once. See gscWatch.staleRows.
   */
  try {
    for (const gone of gscWatch.staleRows(feed.list(wf.id), String(cfg.property || ''))) {
      feed.markHandled(wf.id, gone.key, true);
      log.info(`[gsc-watch] ${wf.id}: retired "${String(gone.title).slice(0, 40)}" — read off a property this watcher no longer watches`);
    }
  } catch (e) { log.warn(`[gsc-watch] ${wf.id}: could not retire old rows (${e.message})`); }

  /* ONE ROW PER FINDING, refreshed in place: upsert only ever creates, so today's value is marked on. */
  const rows = gscWatch.feedRowsFor(findings, { property: String(cfg.property || '') });
  for (const row of rows) {
    try {
      const { item } = feed.upsert(wf.id, row);
      feed.mark(wf.id, item.key, { title: row.title, fields: row.fields, kind: row.kind, draft: '', readOnly: true, urgency: row.urgency });
    } catch (e) { log.warn(`[gsc-watch] ${wf.id}: ${row.title}: ${e.message}`); }
  }
  /*
   * AND WHAT THIS PASS NO LONGER SEES on a tab it did read — a refusal reason that has been fixed is
   * absent from the next read, not zeroed, and would otherwise sit there stating an old number for
   * ever. Only tabs that produced a finding count; see gscWatch.supersededRows for why that matters.
   */
  try {
    for (const gone of gscWatch.supersededRows(feed.list(wf.id), rows)) {
      feed.markHandled(wf.id, gone.key, true);
      log.info(`[gsc-watch] ${wf.id}: retired "${String(gone.title).slice(0, 40)}" — the console no longer shows it`);
    }
  } catch (e) { log.warn(`[gsc-watch] ${wf.id}: could not retire what is gone (${e.message})`); }
  /*
   * AND THE ROW THAT SAYS WHETHER THE REST IS CURRENT, pinned above them and never left handled: it is
   * a status line rather than a to-do, and a dismissed freshness indicator is precisely how a
   * fortnight-old reading goes on passing for today's.
   */
  try {
    const st = gscWatch.pulseRow({ app, read: findings.length, filed, held });
    const { item } = feed.upsert(wf.id, st);
    feed.mark(wf.id, item.key, { title: st.title, fields: st.fields, kind: st.kind, draft: '', readOnly: true, urgency: st.urgency, handled: false });
  } catch (e) { log.warn(`[gsc-watch] ${wf.id}: status row: ${e.message}`); }

  /*
   * AND THE PASS'S OWN HEALTH LINE, LAST. recordRolePass counts the rows whose lastSeen falls inside
   * the pass, so called any earlier it counts the rows this mode has not written yet: a pass that read
   * twenty findings reported "0 messages", which on the watcher card reads exactly like a pass that
   * read nothing. The role path can call it straight after the flow because there the agent's own
   * collect has already written them.
   */
  recordRolePass(wf, startedAt, run);

  log.info(`[gsc-watch] ${wf.id}: read ${findings.length} finding(s), filed ${filed.filed || 0} to Pulse`
    + (held.latestDay ? ` — pulse holds ${held.latestDay}` : ' — pulse holds nothing')
    + (filed.ok ? '' : ` (${filed.why || 'not filed'})`));
  return findings.length;
}

/**
 * POST ONE OFFER ON A JOB BOARD.
 *
 * A gig is not a comment thread: there is nothing to reply under, there is a form. useme's offer
 * flow is /pl/jobs/<id>/offer/start/ with a contenteditable markdown body, a price, a number of
 * working days, and a button through to a summary. So the comment replier can never work here - it
 * looks for a comment id and gives up - and this drives the real form instead.
 *
 * It STOPS AT THE SUMMARY on purpose. The owner already approved the words, but price and days are
 * money, and a summary page is the last place a human can see all three together before a client
 * does. `confirm:true` completes it once that is trusted.
 */
async function postGigOffer(wid, it, owner, text, payment, workDays, confirm) {
  /* Both are owner data, not code: the contract term is a legal choice and the stage label is
     cosmetic, and neither should need a deploy to change. */
  const gcfg = (() => { try { return require('./watcherFeed').getConfig(wid) || {}; } catch (e) { return {}; } })();
  const copyright = String(gcfg.copyrightTransfer || '');
  const stageName = String(gcfg.stageName || 'Etap 1');
  const feed = require('./watcherFeed');
  const cfg = feed.getConfig(wid) || {};
  const want = profiles.safeName(cfg.profile || 'useme');
  const m = String(it.url || '').match(/\/jobs\/[^/]*,(\d+)\/?$/);
  if (!m) throw new Error('no useme job id in the link');
  const jobId = m[1];
  if (!(Number(payment) > 0)) throw new Error('no price for this gig - redraft it');

  const cap = Math.max(2, Number(process.env.MAX_CONTEXTS) || 8);
  let ref = pool.listFor(owner).find((x) => x.profile === want);
  let live = null;
  try { live = ref ? pool.get(ref.sessionId) : null; } catch (e) { live = null; }
  let dead = false;
  try { dead = !live || !live.page || (live.page.isClosed && live.page.isClosed()); } catch (e) { dead = true; }
  if (dead) { const o = await pool.createSession({ owner, maxConcurrent: cap, profile: want, takeover: true }); live = pool.get(o.sessionId); }
  live.lastUsed = Date.now();
  const page = live.page;

  await page.goto('https://useme.com/pl/jobs/' + jobId + '/offer/start/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForTimeout(1500);

  /* Signed out, or the gig stopped taking offers: say so rather than typing into nothing. */
  /* Find the editor by isContentEditable, the DOM PROPERTY. The first version selected
     [contenteditable="true"] and found nothing — useme's markdown box does not carry that literal
     attribute (the analyze tool reported editable:true from the property), so the body silently
     came out empty and the pass aborted with "could not type the offer body". */
  const gate = await page.evaluate(() => {
    const eds = [].slice.call(document.querySelectorAll('*')).filter((e) => e.isContentEditable);
    const pick = eds.sort((a, b) => (b.offsetWidth * b.offsetHeight) - (a.offsetWidth * a.offsetHeight))[0];
    return {
      url: location.href,
      hasBody: !!pick,
      hasPay: !!document.querySelector('#id_payment'),
      editors: eds.length,
      pickTag: pick ? (pick.tagName + '.' + String(pick.className || '').split(' ')[0]) : '',
      textareas: document.querySelectorAll('textarea').length,
    };
  });
  if (!gate.hasBody || !gate.hasPay) {
    throw new Error('offer form not available (' + gate.url + ') - signed out, or this gig no longer takes offers'
      + ' [editors=' + gate.editors + ' textareas=' + gate.textareas + ']');
  }

  const filled = await page.evaluate((arg) => {
    const out = {};
    /* The body is a markdown contenteditable; a framework-bound field ignores a plain value write,
       so generate real input events the way a person typing does. */
    const eds = [].slice.call(document.querySelectorAll('*')).filter((e) => e.isContentEditable);
    const ed = eds.sort((a, b) => (b.offsetWidth * b.offsetHeight) - (a.offsetWidth * a.offsetHeight))[0];
    out.how = 'none';
    if (ed) {
      ed.scrollIntoView({ block: 'center' });
      ed.focus();
      /* SELECT THE EDITOR'S OWN CONTENTS, NOT "the document". execCommand('selectAll') did not
         reliably cover a contenteditable here, so insertText appended to the draft useme had
         restored from the previous run and the body doubled to exactly 2x its length. A Range
         over the node's contents is what insertText then replaces. */
      try {
        const r = document.createRange();
        r.selectNodeContents(ed);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      } catch (e) {}
      try { document.execCommand('insertText', false, arg.body); } catch (e) {}
      out.body = (ed.innerText || '').trim().length;
      if (out.body) out.how = 'execCommand';
      /* Some editors ignore execCommand. Write the text in and announce it the way a keystroke does,
         which is what a framework-bound editor listens for. */
      if (!out.body) {
        try {
          ed.textContent = arg.body;
          ed.dispatchEvent(new InputEvent('input', { bubbles: true, data: arg.body, inputType: 'insertText' }));
          ed.dispatchEvent(new Event('change', { bubbles: true }));
          out.body = (ed.innerText || '').trim().length;
          if (out.body) out.how = 'textContent+input';
        } catch (e) { out.err = String(e && e.message); }
      }
    }
    /* Last resort: a plain textarea behind the fancy editor. */
    if (!out.body) {
      const ta = [].slice.call(document.querySelectorAll('textarea')).filter((t) => t.offsetParent || t.value !== undefined)[0];
      if (ta) {
        try {
          const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          set.call(ta, arg.body);
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          ta.dispatchEvent(new Event('change', { bubbles: true }));
          out.body = String(ta.value || '').trim().length;
          if (out.body) out.how = 'textarea';
        } catch (e) { out.err = String(e && e.message); }
      }
    }
    out.editors = eds.length;
    /* The old setter always used the INPUT prototype's descriptor, which does not apply to a
       textarea, and stages-0-description is a textarea. Pick the descriptor by element type. */
    const setNative = (el, v) => {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
      set.call(el, String(v));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const pay = document.querySelector('#id_payment');
    if (pay) { setNative(pay, arg.payment); out.payment = pay.value; }
    const wd = document.querySelector('#id_work_days');
    if (wd) { setNative(wd, arg.days); out.days = wd.value; }

    /* STAGE 0 IS THE CONTRACT, THE TOP FIELDS ARE A SUMMARY. Filling only the summary is what
       produced ten required-field errors on every run. */
    const q = (n) => document.querySelector('[name="' + n + '"]') || document.getElementById('id_' + n);
    const stage = {};
    const sn = q('stages-0-name');
    if (sn) { setNative(sn, arg.stageName); stage.name = sn.value; }
    const sp = q('stages-0-payment');
    if (sp) { setNative(sp, arg.payment); stage.payment = sp.value; }
    const sw = q('stages-0-work_days');
    if (sw) { setNative(sw, arg.days); stage.days = sw.value; }
    const sd = q('stages-0-description');
    if (sd) { setNative(sd, arg.body); stage.descLen = String(sd.value || '').length; }
    out.stage = stage;

    /* COPYRIGHT IS A CONTRACT TERM AND IS NEVER GUESSED. Report the real options so the owner can
       choose once, then apply their choice to the top-level group and to the stage. */
    const radios = (n) => [].slice.call(document.querySelectorAll('input[type=radio][name="' + n + '"]'));
    const labelOf = (r) => {
      const l = (r.id && document.querySelector('label[for="' + r.id + '"]')) || (r.closest && r.closest('label'));
      return ((l && l.textContent) || '').replace(/\s+/g, ' ').trim().slice(0, 48);
    };
    out.copyrightOptions = radios('copyright_transfer').map((r) => r.value + ' = ' + labelOf(r));
    out.copyrightSet = '';
    if (arg.copyright) {
      let hits = 0;
      ['copyright_transfer', 'stages-0-copyright_transfer'].forEach((n) => {
        const hit = radios(n).filter((r) => r.value === arg.copyright)[0];
        if (hit) {
          if (!hit.checked) { try { hit.click(); } catch (e) { hit.checked = true; } }
          hit.checked = true;
          hit.dispatchEvent(new Event('change', { bubbles: true }));
          hits += 1;
        }
      });
      if (hits) out.copyrightSet = arg.copyright + ' x' + hits;
    }
    return out;
  }, { body: String(text), payment: String(payment), days: String(workDays),
    stageName: String(stageName), copyright: String(copyright || '') });

  if (!filled.body) throw new Error('could not type the offer body [editors=' + filled.editors + ' how=' + filled.how + (filled.err ? ' err=' + filled.err : '') + ']');

  /* STOP RATHER THAN CHOOSE A CONTRACT TERM. copyright_transfer decides whether the client gets
     the copyright or a licence, so it is the owner's call once, in config, not a default here. */
  if (!filled.copyrightSet) {
    return { stage: 'blocked', url: it.url,
      note: 'copyright term is not configured, so nothing was submitted. Set copyrightTransfer in'
        + ' the watcher config to one of: ' + (filled.copyrightOptions || []).join('  |  ') };
  }

  /* MATCH POLISH WHATEVER WAY IT IS SPELLED. Diacritics are stripped before comparing, because
     the ASCII matcher that used to be here could not see "Wyslij" written with the s-acute. NFD
     decomposes most Polish letters, but l-stroke is a single codepoint that does not decompose,
     so it is mapped by hand. `labels` is collected so a failure can say what it actually saw. */
  const went = await page.evaluate(() => {
    const plain = (v) => String(v || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/\u0142/g, 'l').replace(/\u0141/g, 'L')
      .toLowerCase();
    const all = [].slice.call(document.querySelectorAll('button,input[type=submit],a[role=button]'))
      .filter((x) => x.offsetParent);
    const labels = all.map((x) => (x.innerText || x.value || '').trim()).filter(Boolean).slice(0, 25);
    const b = all.filter((x) => /podsumowani|dalej|zapisz|przejdz|kontynu/.test(plain(x.innerText || x.value)));
    if (!b.length) return { ok: false, labels, url: location.href };
    b[0].click();
    return { ok: true, labels, clicked: (b[0].innerText || b[0].value || '').trim() };
  });
  if (!went.ok) {
    throw new Error('no button through to the summary [buttons: ' + (went.labels || []).join(' | ') + ']');
  }
  await page.waitForTimeout(3500);

  /* VERIFY THE ADVANCE, DO NOT ASSUME IT. The previous version read the page here and then
     reported a reached summary unconditionally, so "filled and waiting on the summary" was
     returned on runs where the browser had never left the form. The form refuses to advance
     while a required field is empty or invalid, and that refusal was invisible. */
  const after = await page.evaluate(() => {
    const c = document.body.cloneNode(true);
    c.querySelectorAll('script,style,noscript,svg').forEach((e) => e.remove());
    const errs = [].slice.call(document.querySelectorAll(
      '.error, .errors, .invalid-feedback, .help-block, .alert, [class*="error"], [aria-invalid="true"]'))
      .map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean).slice(0, 10);
    const missing = [].slice.call(document.querySelectorAll('input,select,textarea'))
      .filter((e) => e.required && e.offsetParent && !String(e.value || '').trim())
      .map((e) => e.name || e.id || e.type).slice(0, 10);
    const unchecked = [].slice.call(document.querySelectorAll('input[type=checkbox]'))
      .filter((e) => e.offsetParent && !e.checked)
      .map((e) => e.name || e.id || '?').slice(0, 12);
    /* THE TEN IDENTICAL "this field is required" STRINGS ARE USELESS WITHOUT FIELD NAMES.
       useme does not mark these with the HTML required attribute, so the empty-required list came
       back blank while validation still refused. Walking up from each control to its own wrapper
       and reading the error inside it is what attaches a message to a NAME, which is the only
       form of this diagnostic that can be acted on without another guess-and-deploy cycle. */
    const inventory = [].slice.call(document.querySelectorAll('input,select,textarea'))
      .filter((e) => e.type !== 'hidden')
      .map((e) => {
        let err = '';
        let p = e.parentElement;
        for (let i = 0; i < 3 && p && !err; i += 1) {
          const n = p.querySelector('.error, .errors, .invalid-feedback, .help-block, [class*="error"]');
          if (n && (n.textContent || '').trim()) err = 'ERR';
          p = p.parentElement;
        }
        return [
          e.tagName.toLowerCase(),
          e.name || e.id || '?',
          e.type || '',
          e.offsetParent ? 'vis' : 'hid',
          'len' + String(e.value == null ? '' : e.value).length,
          e.type === 'checkbox' || e.type === 'radio' ? (e.checked ? 'on' : 'off') : '',
          err,
        ].filter(Boolean).join('/');
      }).slice(0, 40);
    /* The markdown editors are not inputs, so they never appear above. */
    const editors = [].slice.call(document.querySelectorAll('*'))
      .filter((e) => e.isContentEditable)
      .map((e) => (e.tagName.toLowerCase() + '/len' + (e.innerText || '').trim().length)).slice(0, 6);
    /* #id_payment exists only on the offer FORM, so its presence means we never advanced. */
    return {
      url: location.href,
      stillOnForm: !!document.querySelector('#id_payment'),
      errs, missing, unchecked, inventory, editors,
      text: (c.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400),
    };
  });

  if (after.stillOnForm) {
    return { stage: 'blocked', url: after.url,
      note: 'the form would not advance past the offer page'
        + (after.errs.length ? ' [errors: ' + after.errs.join(' | ') + ']' : '')
        + (after.missing.length ? ' [empty required: ' + after.missing.join(', ') + ']' : '')
        + (after.unchecked.length ? ' [unchecked: ' + after.unchecked.join(', ') + ']' : '')
        + ' [stage0: ' + JSON.stringify(filled.stage || {}) + ' copyright: ' + (filled.copyrightSet || 'NONE') + ']'
        + ' [fields: ' + (after.inventory || []).join(' ') + ']'
        + (after.editors && after.editors.length ? ' [editors: ' + after.editors.join(' ') + ']' : '')
        + ' [clicked: ' + (went.clicked || '?') + ']' };
  }

  if (!confirm) {
    /* Reaching this line now MEANS something: the stillOnForm guard above has already ruled out
       the case where the browser never left the offer page. */
    return { stage: 'summary', url: after.url, note: 'filled and verified on the summary: ' + payment + ' PLN, ' + workDays + ' d (body via ' + filled.how + ', ' + filled.body + ' chars)' };
  }

  /* THE BUG THAT STOPPED A CONFIRMED SEND. The old pattern was /wyslij|zloz|potwierd/ in ASCII,
     which cannot match "Wyslij" as Polish actually spells it, with the s-acute. Normalising both
     sides fixes every spelling at once, and the labels come back either way so a miss is
     diagnosable from the note instead of needing another deploy to learn anything. */
  const sent = await page.evaluate(() => {
    const plain = (v) => String(v || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/\u0142/g, 'l').replace(/\u0141/g, 'L')
      .toLowerCase();
    const all = [].slice.call(document.querySelectorAll('button,input[type=submit],a[role=button]'))
      .filter((x) => x.offsetParent);
    const labels = all.map((x) => (x.innerText || x.value || '').trim()).filter(Boolean).slice(0, 25);
    const b = all.filter((x) => /wyslij|zloz|potwierdz|zatwierdz|wyslanie|slij ofert/.test(plain(x.innerText || x.value)));
    if (!b.length) return { ok: false, labels, url: location.href };
    b[0].click();
    return { ok: true, labels, clicked: (b[0].innerText || b[0].value || '').trim() };
  });
  if (!sent.ok) {
    return { stage: 'summary', url: sent.url || after.url,
      note: 'summary reached but no submit control found [buttons: ' + (sent.labels || []).join(' | ') + ']' };
  }
  await page.waitForTimeout(4000);
  const done = await page.evaluate(() => location.href);
  return { stage: 'submitted', url: done,
    note: payment + ' PLN, ' + workDays + ' d (submitted via "' + (sent.clicked || '?') + '")' };
}

/**
 * A REPLY PASS. The other half of the gig engine: gigWatch finds work, this watches the answer.
 * Needs the owner's useme login, so it runs in the watcher's own profile like a post pass does.
 */
async function replyWatchTick(wf, owner, opts) {
  const gigReplies = require('./gigReplies');
  const cfg = require('./watcherFeed').getConfig(wf.id) || {};
  const profile = profiles.safeName(cfg.profile || 'useme');
  const cap = Math.max(2, Number(process.env.MAX_CONTEXTS) || 8);
  const getPage = async () => {
    let ref = pool.listFor(owner).find((x) => x.profile === profile);
    let live = null;
    try { live = ref ? pool.get(ref.sessionId) : null; } catch (e) { live = null; }
    let dead = false;
    try { dead = !live || !live.page || (live.page.isClosed && live.page.isClosed()); } catch (e) { dead = true; }
    if (dead) { const o = await pool.createSession({ owner, maxConcurrent: cap, profile, takeover: true }); live = pool.get(o.sessionId); }
    live.lastUsed = Date.now();
    return live.page;
  };
  return gigReplies.tick(getPage, wf.id, { log: (m) => log.info(m), config: (opts && opts.config) || null, settings: settingsStore.readAuto() });
}

/*
 * WHERE A LOGIN LIVES (2026-11-21). A profile that one of the owner's phones (or desktops) holds is that device's:
 * work in it runs there, with the device's own login and home connection, never on the cluster with a copy (the
 * cluster IP drew Facebook's "verify you are human"; the phone, with the same account, never did). Returns
 *   { device }            an online device that holds it: run there (a phone before a desktop)
 *   { waiting, reason }   a device holds it but none is online (or the server just started and devices are still
 *                         registering): wait, do not fall back to the cluster
 *   { busy, reason }      that device is in use in this profile by a session right now: next pass
 *   {}                    no device holds it: the cluster, as before
 */
const SERVER_STARTED_AT = Date.now();
function loginOnDevice(owner, profile, opts = {}) {
  let devices = []; try { devices = deviceHub.deviceList(); } catch (e) { devices = []; }
  let sessions = []; try { sessions = pool.listFor(owner).map((x) => pool.get(x.sessionId)).filter(Boolean); } catch (e) { sessions = []; }
  return require('./loginHome').loginHome({ devices, sessions, owner, profile, startedAt: SERVER_STARTED_AT, ...opts });
}
/* The device and ITS profile holding the login for a site (the phone says which, app 1.01: caps.logins). */
function siteOnDevice(owner, url, opts = {}) {
  let devices = []; try { devices = deviceHub.deviceList(); } catch (e) { devices = []; }
  let sessions = []; try { sessions = pool.listFor(owner).map((x) => pool.get(x.sessionId)).filter(Boolean); } catch (e) { sessions = []; }
  return require('./loginHome').siteHome({ devices, sessions, owner, url, ...opts });
}
/* Where a watcher for `site` in `profile` runs: the device holding the site's login first (whatever that profile
   is called there), else a device holding the profile itself, else {} (the cluster, as before). */
function watchHome(owner, profile, site) {
  const sh = siteOnDevice(owner, site);
  if (sh.device || sh.waiting || sh.busy) return sh;
  return loginOnDevice(owner, profile);
}
async function postWatchTick(wf, owner, opts) {
  const feed = require('./watcherFeed'); const pw = require('./postWatch');
  let cfg = feed.getConfig(wf.id);
  const llmCfg = opts && opts.force ? settingsStore.read() : settingsStore.readAuto();
  /* THE PASS RUNS IN THE WATCHERS' OWN BROWSER (src/watchProfile.js): a copy of the login profile, so
     the owner's browser stays free for walks, looks and the poster while a pass crawls. */
  const base = profiles.safeName(cfg.profile || 'facebook');
  /* THE LOGIN'S OWN PHONE FIRST (2026-11-21): a phone that holds this profile runs the pass itself, with its own
     login and home connection; the cluster never reads it with a copy. No such phone online: wait for it. */
  const home = watchHome(owner, base, 'https://www.facebook.com/');
  if (home.waiting || home.busy) {
    try { feed.setConfig(wf.id, { lastPass: { at: Date.now(), status: home.busy ? 'device-busy' : 'waiting-device', note: home.reason, device: home.name || null } }); } catch (e) { /* the record may not fail the pass */ }
    log.info(`[post-watch] "${wf.name}": ${home.reason}`);
    return;
  }
  if (home.device) return postWatchOnDevice(wf, owner, cfg, feed, pw, llmCfg, opts, home.device, base, home.profile);
  const want = watchProfile.ensureWatchProfile(process.env.PROFILE_DIR || '/profiles', base);
  const maxConcurrent = Math.max(2, Number(process.env.MAX_CONTEXTS) || 8);
  let synced = false;
  const session = async () => {
    let s = pool.listFor(owner).find((x) => x.profile === want); if (s) s = pool.get(s.sessionId);
    let dead = false; try { dead = !s || !s.page || (s.page.isClosed && s.page.isClosed()); } catch (e) { dead = true; }
    if (dead) { const o = await pool.createSession({ owner, maxConcurrent, profile: want, takeover: true }); s = pool.get(o.sessionId); }
    if (!synced) { synced = true; try { const b = pool.listFor(owner).find((x) => x.profile === base); const live = b && pool.get(b.sessionId); if (live && live.context) { const n = await watchProfile.syncCookies(live.context, s.context); if (n) log.info(`[post-watch] ${want}: ${n} cookies synced from ${base}`); } } catch (e) { log.warn(`[post-watch] cookie sync: ${e.message}`); } }
    return s;
  };
  // A crawl drives the page directly; without this the pool reads it as idle and reaps the browser mid-pass.
  const touch = () => { try { const s = pool.listFor(owner).find((x) => x.profile === want); const live = s && pool.get(s.sessionId); if (live) live.lastUsed = Date.now(); } catch (e) { /* best effort */ } };
  const getPage = async () => (await session()).page;
  return postWatchPass(wf, owner, cfg, feed, pw, llmCfg, opts, getPage, touch);
}
/* The post watcher's pass on the phone that holds the login: the same pass, its page the device ring's
   (ringPlaywright.js). Only the phone's own browser reads Facebook; nothing is copied to or read by the cluster. */
async function postWatchOnDevice(wf, owner, cfg, feed, pw, llmCfg, opts, device, base, deviceProfile) {
  const rs = { id: `watch-${wf.id}`, profile: base };
  if (!sessionRing.attach(rs, [owner], { device, profile: deviceProfile || null })) return;
  log.info(`[post-watch] "${wf.name}" runs on ${device.name}, in its own "${deviceProfile || base}" login`);
  const page = require('./ringPlaywright').ringPage(sessionRing, rs);
  return postWatchPass(wf, owner, cfg, feed, pw, llmCfg, opts, async () => page, () => {}, device.name);
}
async function postWatchPass(wf, owner, cfg, feed, pw, llmCfg, opts, getPage, touch, onDevice) {
  // Stand alone: read the owner's notifications page for posts with activity, no other watcher needed.
  if (cfg.selfDiscover !== false) {
    try {
      const found = await pw.discoverOnPage(await getPage(), log);
      const have = new Set((cfg.postUrls || []).map((u) => pw.postIdOf(u)));
      const add = found.filter((u) => !have.has(pw.postIdOf(u)));
      const mineIds = Array.from(new Set((cfg.mineIds || []).concat(found.mine || []).map(String)));
      const theirsIds = Array.from(new Set((cfg.theirsIds || []).concat(found.theirs || []).map(String))).filter((id) => !mineIds.includes(id));   // "your post" wins
      if (add.length || theirsIds.length !== (cfg.theirsIds || []).length || mineIds.length !== (cfg.mineIds || []).length) { cfg = feed.setConfig(wf.id, { postUrls: (cfg.postUrls || []).concat(add), theirsIds, mineIds }); if (add.length) log.info(`[post-watch] now watching ${add.length} new post(s)${(found.theirs || []).length ? ` (${found.theirs.length} under other people's posts)` : ''}`); }
    } catch (e) { log.error(`[post-watch] self-discovery: ${e.message}`); }
  }
  const all = pw.discover(wf.id, cfg, feed);
  if (!all.length) { log.info(`[post-watch] "${wf.name}": no posts to watch yet`); return; }
  // adaptive cadence: a scheduled pass reads only the posts that are due (active every pass, quiet
  // hourly, dead daily, with jitter); a hand-started run reads them all
  const urls = (opts && opts.force) ? all : pw.dueUrls(cfg, all);
  if (!urls.length) { log.info(`[post-watch] "${wf.name}": ${all.length} post(s) watched, none due yet`); return; }
  // oldest-crawled first, so a busy pass still gets round to every post over time
  const last = cfg.lastCrawl || {};
  const order = urls.slice().sort((a, b) => (last[a] || 0) - (last[b] || 0)).slice(0, Number(cfg.maxPostsPerPass) || 6);
  /* PASS HEALTH: what this pass read, verified, corrected, drafted and hit — kept on the watcher so the
     app can show it and a silent failure has nowhere to hide. */
  const health = { startedAt: Date.now(), endedAt: 0, posts: 0, messages: 0, waiting: 0, drafts: 0, verified: 0, corrected: 0, errors: [] };
  for (const url of order) {
    try {
      const tree = await pw.crawl(getPage, url, log, touch);
      /* A READ THAT CANNOT BE RIGHT is not folded in (a partial read would mark real comments handled), the post
         stays due for the next pass, and the owner's phone hears it once per post: "0 messages" was silent. */
      if (tree.broken) {
        health.errors.push(`${url}: reader broken (${tree.broken})`); health.broken = (health.broken || 0) + 1;
        notifyPhones(owner, { tag: `post-broken-${pw.postIdOf(url) || wf.id}`, title: 'Post watcher could not read a post', text: `${tree.broken}. Nothing was marked handled; it tries again next pass.` });
        continue;
      }
      const entries = pw.ingest(wf.id, tree, cfg, feed);
      const v = await pw.verifyWaiting(getPage, tree, entries, cfg, feed, wf.id, log, touch);
      pw.store(tree);
      const made = await pw.draftAll(wf.id, tree, entries, cfg, llmCfg, feed, log);
      const waiting = entries.filter((e) => e.needsReply).length;
      health.posts++; health.messages += tree.nodes.length; health.waiting += waiting; health.drafts += made; health.verified += v.checked; health.corrected += v.corrected;
      if (v.errors) health.errors.push(`${v.errors} verify error(s) on ${url}`);
      log.info(`[post-watch] ${url}: ${tree.nodes.length} message(s), ${waiting} waiting on you (${v.checked} verified, ${v.corrected} corrected), ${made} new draft(s)`);
      feed.setConfig(wf.id, { lastCrawl: Object.assign({}, feed.getConfig(wf.id).lastCrawl || {}, { [url]: Date.now() }) });
    } catch (e) { health.errors.push(`${url}: ${e.message}`); log.error(`[post-watch] ${url}: ${e.message}`); }
  }
  health.endedAt = Date.now();
  if (onDevice) health.device = onDevice;
  const before = (cfg.lastPass && Number(cfg.lastPass.waiting)) || 0;
  feed.setConfig(wf.id, { lastPass: health });
  if (cfg.notifyPhone && health.waiting > before) {
    notifyPhones(owner, { tag: `post-${wf.id}`, title: 'New comments on your post', text: `${health.waiting - before} new comment(s) waiting on you (${wf.name}).` });
  }
}
/* A notification on the owner's online phones (app 0.99+; others answer unsupported). Never throws. */
function notifyPhones(owner, { tag, title, text }) {
  let list = [];
  try { list = deviceHub.deviceList().filter((d) => d.online && d.owner === owner && (!d.caps || d.caps.platform !== 'desktop')); } catch (e) { list = []; }
  for (const d of list) deviceHub.runCommand(d.deviceId, { method: 'POST', path: '/v1/notify', body: { tag, title, text } }, 15000).catch(() => {});
  return list.length;
}
/*
 * ── THE GB OPERATOR ──────────────────────────────────────────────────────────────────────────────
 * An engineer for this browser, self-contained: src/operator/{harness,registry,tools,prompt}.js. A job
 * is a goal in plain words; the harness runs the operator's tools (closures over THIS server's
 * internals — no other service) until the outcome is proven or blocked, journaled under
 * /profiles/operator/jobs. The app's Agent chat and the console are its surfaces.
 */
ops.install({ app, authed, workflows, pool, profiles, consoleOwner, log });
const operatorRuns = new Map();
/* THE LOCK IS PER PROFILE. Passes used to take turns globally — one browser. Each profile has its own
   browser copy now, so a LinkedIn pass never makes a Facebook pass wait; two passes in the SAME profile
   still take turns (they share that copy). A poster lock "poster:<wid>" belongs to its watcher's profile. */
function watcherProfileOf(id) {
  const wid = String(id || '').replace(/^(poster|probe):/, '').replace(/:watcher-post-approved-reply-\d+$/, '');   // a poster lock carries its post id
  try {
    const cfg = require('./watcherFeed').getConfig(wid) || {};
    if (cfg.profile) return profiles.safeName(cfg.profile);
    if (String(cfg.mode) === 'posts') return 'facebook';
    const wf = workflows.read(wid); const node = wf && (wf.nodes || []).find((n) => n && n.type === 'agent' && n.profile);
    if (node) return profiles.safeName(node.profile);
  } catch (e) { /* unknown */ }
  return profiles.safeName(settingsStore.read().browserProfile || 'facebook');
}
function profileBusy(profile) { const want = profiles.safeName(profile || ''); for (const k of runningWatchers) if (watcherProfileOf(k) === want) return k; return null; }
const assistantWalks = new Set();   // every walk any assistant turn started (ids), so a stale one is ours to stop
function operatorContext() {
  // Context for operator tools
  const owner = consoleOwner(); const feed = require('./watcherFeed'); const pw = require('./postWatch');
  const myWalks = new Set();          // this turn's walks
  const c = { owner, maxConcurrent: 2 };
  const maxConcurrent = Math.max(2, Number(process.env.MAX_CONTEXTS) || 8);
  const sessionFor = async (want) => {
    let s = pool.listFor(owner).find((x) => x.profile === want); if (s) s = pool.get(s.sessionId);
    let dead = false; try { dead = !s || !s.page || (s.page.isClosed && s.page.isClosed()); } catch (e) { dead = true; }
    if (dead) { const o = await pool.createSession({ owner, maxConcurrent, profile: want, takeover: true }); s = pool.get(o.sessionId); }
    return s;
  };
  const healthOf = (id) => {
    const cfg = feed.getConfig(id) || {}; const wf = workflows.read(id); const lp = cfg.lastPass || null; const running = runningWatchers.has(id);
    const sinceMin = lp && lp.endedAt ? Math.round((Date.now() - lp.endedAt) / 60000) : null;
    return { id, active: !!(wf && wf.active), running, lastPass: lp, sinceMinutes: sinceMin, stale: !!(wf && wf.active && !running && (sinceMin === null || sinceMin > 45)), mode: cfg.mode || '' };
  };
  const pickJob = (v) => ({ id: v.id, status: v.status, role: v.role, workflowId: v.workflowId, runId: v.runId, steps: Array.isArray(v.steps) ? v.steps.length : 0, proposals: (v.proposals || []).length, error: v.error || null });
  return {
    ops, workflows, feed, runningWatchers, postIdOf: pw.postIdOf, health: healthOf,
    jobsSummary: () => { const live = [...jobs.jobs.values()].map((j) => pickJob(jobs.view(j))); let hist = []; try { hist = (jobs.loadHistory(owner) || []).slice(0, 15).map(pickJob); } catch (e) { hist = []; } return { jobs: live, history: hist }; },
    jobDetail: (id, last) => { const j = jobs.get(id); if (!j) return { error: 'no such job (it may have ended and been pruned — read its run instead)' }; const v = jobs.view(j); return { id: v.id, status: v.status, role: v.role, workflowId: v.workflowId, runId: v.runId, execution: v.data?.execution || null, capture: v.data?.capture || null, error: v.error || null, report: v.report ? String(v.report).slice(0, 1500) : null, proposals: (v.proposals || []).map((p) => ({ pid: p.pid, state: p.state, kind: p.kind, text: String(p.text || '').slice(0, 300), url: p.url })), steps: (v.steps || []).slice(-(last || 40)).map((s) => ({ kind: s.kind, text: String(s.text || '').slice(0, 300), ...(s.url ? { url: s.url } : {}) })) }; },
    sessions: () => pool.listFor(owner),
    look: async (profile) => {
      const s = await sessionFor(profiles.safeName(profile || 'facebook')); const page = s.page;
      const url = page.url(); const title = await page.title().catch(() => '');
      // a blank tab has nothing to show: no picture, and say so (a look before the page loaded)
      if (!url || url === 'about:blank') return { url, title, controls: [], text: '', note: 'the tab is blank — nothing has been opened in this profile yet; a walk opens the page' };
      let controls = []; try { const a = await analyzePage(page); const els = Array.isArray(a) ? a : ((a && (a.elements || a.items)) || []); controls = els.slice(0, 60).map((e) => ({ i: e.index !== undefined ? e.index : e.i, text: String(e.text || e.label || e.ariaLabel || '').slice(0, 80), kind: e.tag || e.role || e.type })); } catch (e) { controls = [{ error: e.message }]; }
      let text = ''; try { text = await page.evaluate(() => (document.body && document.body.innerText || '').replace(/\s+\n/g, '\n').slice(0, 1500)); } catch (e) { /* none */ }
      let shot = null; try { const dir = require('path').join(process.env.PROFILE_DIR || '/profiles', 'operator', 'shots'); require('fs').mkdirSync(dir, { recursive: true }); shot = require('path').join(dir, Date.now() + '.jpg'); await page.screenshot({ path: shot, type: 'jpeg', quality: 55 }); } catch (e) { shot = null; }
      return { url, title, controls, text, screenshot: shot, screenshotUrl: shot ? '/v1/operator/shots/' + require('path').basename(shot) : null };
    },
    probe: async (id, url, expand) => {
      { const holder = profileBusy(watcherProfileOf(id)); if (holder) return { error: `busy: a pass holds the ${watcherProfileOf(id)} browser (${holder}) — wait for it` }; }
      runningWatchers.add('probe:' + id);
      try { const s = await sessionFor(profiles.safeName((feed.getConfig(id) || {}).profile || 'facebook')); return await pw.probePage(s.page, url, { expand: !!expand }); }
      finally { runningWatchers.delete('probe:' + id); }
    },
    runWatcher: (id) => {
      const wf = workflows.read(id); if (!wf) return { error: 'no such watcher' };
      if (String((feed.getConfig(wf.id) || {}).mode) === 'sources') return startSourcePass(wf, { force: true }) ? { runId: `${wf.id}-${Date.now()}`, status: 'running', mode: 'sources' } : { status: 'busy', note: 'a pass of this watcher is already reading its sources' };
      const holder = profileBusy(watcherProfileOf(wf.id));
      if (holder) return { status: 'busy', note: `another pass holds the ${watcherProfileOf(wf.id)} browser (${holder}) — wait with gb_watcher_wait, then run again` };
      runningWatchers.add(wf.id);
      const runId = `${wf.id}-${Date.now()}`;
      if (String((feed.getConfig(wf.id) || {}).mode) === 'replies') { replyWatchTick(wf, owner, { force: true }).catch((e) => log.error('[reply-watch] ' + wf.id + ': ' + e.message)).finally(() => runningWatchers.delete(wf.id)); return { runId, status: 'running' }; }
      if (String((feed.getConfig(wf.id) || {}).mode) === 'gigs') { gigWatchTick(wf, owner, { force: true }).catch((e) => log.error('[gig-watch] ' + wf.id + ': ' + e.message)).finally(() => runningWatchers.delete(wf.id)); return { runId, status: 'running' }; }
      if (String((feed.getConfig(wf.id) || {}).mode) === 'gsc') { gscWatchTick(wf, owner, { force: true, runId }).catch((e) => log.error('[gsc-watch] ' + wf.id + ': ' + e.message)).finally(() => runningWatchers.delete(wf.id)); return { runId, status: 'running' }; }
      if (String((feed.getConfig(wf.id) || {}).mode) === 'posts') postWatchTick(wf, owner, { force: true }).catch((e) => log.error(`[post-watch] ${wf.id}: ${e.message}`)).finally(() => runningWatchers.delete(wf.id));
      else { const t0 = Date.now(); workflows.drive(wf, { runAgent: makeRunAgent({ ...c, watch: true }), runRecon: makeRunRecon(), runVerify: makeRunVerify(c), runFetch: makeRunFetch(c), runScript: makeRunScript(c), persist: workflows.persistRun, runId }).then((run) => { if (wf.kind === 'security') recordSecurityPass(wf, t0, run); else { recordRolePass(wf, t0, run); return triggerFollowUps(wf, owner); } }).catch((e) => log.error(`[workflow] ${wf.id} run died: ${e.message}`)).finally(() => runningWatchers.delete(wf.id)); }
      return { runId, status: 'running' };
    },
    setActive: (id, active) => { const wf = workflows.read(id); if (!wf) return { error: 'no such watcher' }; wf.active = !!active; const r = workflows.save(wf, wfRoleNames()); return { id, active: !!((r && r.workflow) || r || wf).active }; },
    agentTools: () => agent.TOOLS.map((t) => t.function).filter(Boolean).map((f) => ({ name: f.name, description: String(f.description || '').slice(0, 200), takes: Object.keys((f.parameters && f.parameters.properties) || {}) })),
    listRoles: () => roles.list(),
    getRole: (name) => { const key = String(name || '').toLowerCase(); const canonical = roles.canonical(key); if (key !== 'general' && canonical === 'general') return null; const r = roles.get(key); return { name: canonical, builtin: !!roles.ROLES[canonical], site: r.site || null, group: r.group || null, label: r.label, description: r.description, tools: r.tools === undefined ? null : r.tools, prompt: r.prompt || '' }; },
    saveRole: (name, role) => userRoles.save({ ...(role || {}), id: name || null }, paletteNames()),
    // the validator wants ROLE names (it used to get the TOOL palette here — every agent step "named a role that does not exist")
    saveFlow: (flow) => { const r = workflows.save(flow, wfRoleNames()); return (r && r.workflow) || r; },
    runFlow: (id, input) => { const wf = workflows.read(id); if (!wf) return { error: 'no such flow' }; const runId = `${wf.id}-${Date.now()}`; workflows.drive(wf, { runAgent: makeRunAgent(c), runRecon: makeRunRecon(), runVerify: makeRunVerify(c), runFetch: makeRunFetch(c), runScript: makeRunScript(c), input: input || null, persist: workflows.persistRun, runId }).catch((e) => log.error(`[workflow] ${wf.id} run died: ${e.message}`)); return { runId, status: 'running' }; },
    platforms: () => platforms.withLogins(pool.listProfilesDetailed()),
    people: (platform, name, leadsOnly) => { const people = require('./people'); if (name) { const r = people.load(platform || 'facebook', name); return r ? { ...r, profile: people.profileOf(platform || 'facebook', name) } : { error: 'no memory of that person yet' }; } return { people: people.list(platform || 'facebook', { leadsOnly: !!leadsOnly }).slice(0, 40), outcomes: people.outcomes() }; },
    /* FILES the browser captured (a page's Download button lands in the file store): list them, and put
       one in front of the owner — an image is copied into the shots dir so the chat inlines it. */
    /* the recorder (defined further down; called only at run time) */
    recordStart: (a) => { try { const r = recorder.start({ url: a.url, profile: a.profile, until: a.until, maxMinutes: a.maxMinutes, quality: a.quality, title: a.title }); return { ok: true, recordingId: r.id, recording: { id: r.id, state: r.state, until: r.until, maxMinutes: r.maxMinutes, quality: r.quality, title: r.title, url: r.url }, note: r.state === 'queued' ? `QUEUED: one recording runs at a time and one is running now — this one starts by itself when it ends (position ${recorder.queued().length} in the queue). Tell the owner so; the app shows it in the queue.` : 'the recording runs on by itself after this turn — answer the owner now; the app shows its card' }; } catch (e) { return { error: e.message }; } },
    recordStatus: (id) => { const r = recorder.get(String(id || '')); return r ? { recordingId: r.id, ...r } : { error: 'no such recording' }; },
    recordStop: (id) => recorder.stop(String(id || '')),
    recordList: () => ({ recordings: recorder.list().slice(0, 20).map((r) => ({ id: r.id, state: r.state, title: r.title || r.pageTitle, url: r.url, seconds: r.seconds, bytes: r.bytes, startedAt: r.startedAt })), running: [...recorder.running(), ...recorder.runningRemote()], queue: recorder.queued().map((r, i) => ({ position: i + 1, id: r.id, title: r.title || r.url })), oneAtATime: recorder.maxTotal === 1, freeGB: Math.round(require('./recorder/sidecar').freeBytes(recorder.root) / 1073741824) }),
    filesRecent: (kind, limit) => fileAssets.list().filter((f) => !kind || f.kind === kind).sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, Math.min(30, Number(limit) || 10)).map((f) => ({ id: f.id, name: f.name, kind: f.kind, mime: f.mime, size: f.size, at: f.at, width: f.width || 0, height: f.height || 0, downloadUrl: `/v1/files/${f.id}/raw?download=1` })),
    fileShow: (id) => {
      const f = fileAssets.get(String(id || '')); if (!f) return { error: 'no such file' };
      const out = { fileId: f.id, name: f.name, kind: f.kind, mime: f.mime, size: f.size || (f.bytes && f.bytes.length) || 0, source: f.source || '', downloadUrl: `/v1/files/${f.id}/raw?download=1`, saveUrl: `/v1/files/${f.id}/b64` };
      // anything that IS an image shows — a captured download (kind image) or a page screenshot the
      // walk took (kind screenshot); both are image/* and both are what the owner asked to see
      if (/^image\//.test(String(f.mime || '')) || f.kind === 'image' || f.kind === 'screenshot') {
        try {
          const dir = require('path').join(process.env.PROFILE_DIR || '/profiles', 'operator', 'shots'); require('fs').mkdirSync(dir, { recursive: true });
          const ext = /png/.test(f.mime) ? 'png' : /webp/.test(f.mime) ? 'webp' : 'jpg'; const name = `file-${f.id}.${ext}`;
          require('fs').writeFileSync(require('path').join(dir, name), f.bytes); out.screenshotUrl = '/v1/operator/shots/' + name; out.shown = true;
        } catch (e) { out.error = 'could not show the image: ' + e.message; }
      }
      if (!out.shown && !out.error) out.shown = 'file';   // not a picture: the chat shows a file card with Save (the app fetches saveUrl)
      return out;
    },
    /**
     * WHAT THE DEVICE IS DOING — the handle a handed-over walk never had.
     *
     * The hub keeps a log per device; nothing could read it from here, so a walk that went to the
     * desktop became invisible the moment it left. By NAME as well as by id, because the name is
     * what the hand-over reports and what the owner calls it.
     */
    deviceProgress: (device, after) => {
      const want = String(device || '').trim().toLowerCase();
      const all = deviceHub.deviceList() || [];
      const d = all.find((x) => String(x.deviceId).toLowerCase() === want)
        || all.find((x) => String(x.name || '').toLowerCase() === want);
      if (!d) {
        return { error: `no device called "${device}"`, devices: all.map((x) => ({ name: x.name, online: x.online })) };
      }
      const lines = deviceHub.deviceLog(d.deviceId, Number(after) || 0);
      return {
        device: d.name, online: d.online, next: lines.next,
        lines: (lines.lines || []).map((l) => (typeof l === 'string' ? l : (l.line != null ? l.line : JSON.stringify(l)))),
        note: (lines.lines || []).length ? undefined
          : 'the device has reported nothing yet — it may still be starting, or its app may be an older build that does not report progress',
      };
    },
    stopWalk: async (id) => { const j = jobs.get(String(id || '')); if (!j) return { error: 'no such walk' }; if (!assistantWalks.has(j.id)) return { error: 'not a walk of yours' }; try { await jobs.stop(j); } catch (e) { /* ending */ } return { ok: true, id: j.id, status: j.status }; },
    /* When the turn ends, its walks end with it. */
    stopWalks: async () => { let n = 0; for (const id of myWalks) { const j = jobs.get(id); if (j && ['running', 'idle'].includes(j.status)) { try { await jobs.stop(j); n++; } catch (e) { /* ending */ } } } myWalks.clear(); return n; },
    /* A WALK for the assistant: the same browser agent a flow step runs, in the profile asked for,
       unattended (its acts become proposals at the gate — nothing outward without the owner). */
    startWalk: async ({ goal, ask, profile, role, maxSteps, maxPages, hintTools = null }) => {
      const cfg = settingsStore.read(); if (llm.whyNoModel(cfg)) return { error: llm.whyNoModel(cfg) };
      const g = String(goal || '').trim(); if (!g) return { error: 'goal required' };
      /*
       * A WALK THAT NEEDS A DEVICE IS HANDED OVER, NOT ATTEMPTED HERE.
       *
       * This is the door the phone's chat uses, and it was the one still missing. A CapCut edit asked
       * for there ran on the cluster with role "general", opened the editor, and could not drag a clip
       * onto the timeline — the cluster has no pointer. The requirement comes from the profile (see
       * deviceNeedForProfile), because a walk usually has no role to carry it.
       *
       * No capable device is a refusal WITH the reason, so the assistant can say what is needed
       * instead of reporting a walk that could never have finished.
       */
      const wantProfile = profiles.safeName(profile || cfg.browserProfile || 'facebook');

      /*
       * THE PROFILE'S OWN SPECIALIST, WHEN THE CALLER NAMED NONE.
       *
       * The assistant asked for this walk with no role, so it ran as "general" — and a general walk
       * in the capcut profile is an agent with no playbook, working out a video editor from scratch.
       * The role for that site exists and carries the method (every trap the editor has: a caption
       * that overflows a 9:16 frame, "Add heading" doing nothing while a text clip is selected, an
       * export that is not a file until its last Download is pressed). Adopting it is free and it is
       * the difference between a walk that knows the site and one that discovers it again.
       */
      /*
       * WHICH SPECIALIST THIS TASK NEEDS — not which one this profile usually uses.
       *
       * This door took the PROFILE's role, which answers "what does this login usually do". The
       * question here is what THIS task needs, and that is the question the chat asks constantly:
       * a request arrives with no role, ran as general, opened a video editor with no playbook and
       * died after seventy steps. src/roleEngine.js decides it from the named role, the profile's
       * stored choice, the addresses in the goal and the profile's site, in that order.
       *
       * THE REASON TRAVELS WITH THE ANSWER, into the log and back to the caller. "Why did it run
       * as general?" was unanswerable twice, and that is the thing this is here to end.
       */
      const decision = roleEngine.roleForTask({ goal: g, profile: wantProfile, named: role }, { profiles, roles });
      const walkRole = decision.role;
      log.info(`[assistant] walk in ${wantProfile}: ${roleEngine.explainChoice(decision)}`);

      /*
       * WHICH WAY OF DOING THIS WORK FITS A DEVICE YOU ACTUALLY HAVE.
       *
       * A role used to state ONE requirement, and that quietly decided which machine could ever
       * run it: capcut-video-editor asks for cdp + click_xy + drag + upload_file, so the phone was
       * excluded by omission, though a phone could do the same job by long-pressing and dragging
       * with a finger. A role may now state a method PER DEVICE (src/roleDevices.js), and this
       * picks the first variant a real device satisfies.
       *
       * And the half that matters more: the hand-over carries the base playbook plus THAT
       * variant's method and nothing else. "Drag the clip onto the timeline" and "long-press the
       * clip, then drag with your finger" are both correct, and only one of them is correct HERE.
       * Sending both is how an agent starts guessing, and guessing is what cost seventy steps.
       */
      const roleRec = roles.get(walkRole) || {};
      const variants = roleDevices.variantsOf(roleRec);
      let walkNeed = null; let route = null; let variant = null;

      if (variants.some((v) => v.require)) {
        const pick = roleDevices.chooseVariant(roleRec, (n) => deviceHub.routeDevice(owner, n));
        if (!pick.variant) {
          /* Every way this role states was tried, and each is named: a bare "no device" gives a
             person nothing to act on. */
          const why = roleDevices.whyNothingFits(pick.tried);
          log.info(`[assistant] walk in ${wantProfile} as ${walkRole} has no device — ${why}`);
          return { error: `"${walkRole}" runs on a device, not on the cluster: ${why}`, tried: pick.tried };
        }
        variant = pick.variant; route = pick.route; walkNeed = pick.variant.require;
      } else {
        /*
         * The role says nothing about devices. Then what do the roles that know this PROFILE's
         * site say? This is the case the assistant hits constantly: a walk asked for in the chat
         * with no role named at all.
         */
        const pn = deviceNeedForProfile(wantProfile);
        if (pn && Object.keys(pn).length) {
          route = deviceHub.routeDevice(owner, pn);
          if (!route.deviceId) {
            log.info(`[assistant] walk in ${wantProfile} needs a device — ${route.reason}`);
            return { error: `work in "${wantProfile}" runs on a device, not on the cluster: ${route.reason}`, need: pn };
          }
          walkNeed = pn;
        }
        variant = variants.find((v) => !v.require) || { kind: 'any', method: '' };
      }

      if (walkNeed && route && route.deviceId) {
        /*
         * THE PLAYBOOK TRAVELS WITH THE JOB.
         *
         * /v1/run_goal carries a goal and nothing else, so the device's own agent would start with
         * its own prompt and none of the role's method — blind, which is how the first two
         * attempts at this went. Until the node takes a separate `system` field, the playbook leads
         * the goal text. It is the method, so it belongs in front of the task either way.
         */
        const playbook = roleDevices.playbookFor(roleRec, variant);
        const handed = playbook ? `${playbook}

— — —

THE JOB:
${g}` : g;
        try {
          await deviceHub.runCommand(route.deviceId, { path: '/v1/run_goal', body: { goal: handed, role: walkRole } }, 60000);
          log.info(`[assistant] walk handed to ${route.name} as ${walkRole} (${variant.kind}: ${Object.keys(walkNeed).join(',')}) — ${g.slice(0, 80)}`);
          /*
           * NO jobId, ON PURPOSE — AND SAY SO.
           *
           * There is no cluster job: the work runs on the device's own agent. Seen live, the
           * assistant took the only identifier in this answer, called gb_walk_wait("WojMagEmi"),
           * got "no such job", and went round the log reader in a loop before handing the same
           * goal over a second time. A response that leaves the caller nothing to do is a response
           * that invites it to invent something.
           */
          return { device: route.name, deviceId: route.deviceId, role: walkRole, variant: variant.kind,
            status: 'running on your device', need: walkNeed, jobId: null,
            noClusterJob: true,
            watchWith: `gb_device_log with device "${route.name}"`,
            note: `This is running on ${route.name}, not on the cluster, so there is NO jobId and `
              + 'nothing for gb_walk_wait to wait on. Watch it with gb_device_log, and tell the owner '
              + 'it is working on their desktop.',
            /* So the chat can say which specialist it used and why, before anything happens. */
            roleReason: roleEngine.explainChoice(decision), roleSource: decision.source,
            roleAlternatives: decision.alternatives };
        } catch (e) {
          return { error: `${route.name} could not take the job: ${e.message}`, need: walkNeed };
        }
      }
      const s = await sessionFor(wantProfile);
      if (s.job) {
        const held = jobs.get(s.job);
        if (held && ['running', 'idle'].includes(held.status)) {
          if (assistantWalks.has(held.id)) { try { await jobs.stop(held); } catch (e) { /* already ending */ } log.info(`[assistant] stopped the earlier walk ${held.id} in ${s.profile} for a new one`); }
          else {
            // a watcher's step or another walk holds the profile: those are short — wait for it here (up to 2 min)
            // instead of refusing, so the model never has to retry the same walk in a loop
            const t0 = Date.now(); let cur = held;
            while (cur && ['running', 'idle'].includes(cur.status) && Date.now() - t0 < 120000) { await new Promise((r) => setTimeout(r, 5000)); cur = jobs.get(held.id); }
            if (cur && ['running', 'idle'].includes(cur.status)) return { error: `that profile is still busy with job ${held.id} (${held.role || 'a step'}) after 2 minutes — gb_walk_wait on it, then call gb_walk again with the same goal` };
            log.info(`[assistant] waited ${Math.round((Date.now() - t0) / 1000)}s for ${held.id} to free ${s.profile}`);
          }
        }
      }
      /*
       * THE JOB IS RECORDED AS WHAT THE PERSON ASKED FOR, NOT AS THE PLAN.
       *
       * The assistant turns a wish into a recipe, which is useful to the walk and wrong to store as
       * the goal: the training set takes its prompt from job.goal, so the small model was being
       * taught to expect an ordered list of steps with the url already in it. Nobody types that. A
       * live example, measured: the owner wrote "on ns.nl look up a train from Amsterdam to
       * Eindhoven around nine" and the stored goal was a twelve-clause recipe beginning with a url
       * that did not exist.
       *
       * So `ask` is the goal and the recipe becomes `plan` — handed to the walk, journalled as a
       * note so it sits in the transcript where a reader and the set builder both find it, and kept
       * out of the one field that has to read like a person.
       */
      const asked = String(ask || '').trim();
      const plan = asked && asked !== g ? g : '';
      const job = jobs.create({ owner, goal: (asked || g).slice(0, 4000), companyId: null, profile: s.profile || null, sessionId: s.id, workflowId: null, runId: null, nodeId: null,
        maxSteps: Math.min(120, Math.max(0, Math.round(Number(maxSteps) || 40))), maxPages: Math.min(60, Math.max(0, Math.round(Number(maxPages) || 12))) });
      if (Array.isArray(hintTools) && hintTools.length) job.hintTools = hintTools.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6);
      /* The adopted role, not "general": a walk in a profile whose specialist exists should run as
         that specialist even when it stays on the cluster. */
      s.job = job.id; job.role = walkRole || roles.canonical(role || 'general');
      if (plan) job.plan = plan.slice(0, 4000);
      assistantWalks.add(job.id); myWalks.add(job.id);
      const switchProfile = async (name) => { const ss = await sessionFor(profiles.safeName(name)); ss.job = job.id; return ss; };
      agent.run({ job, session: s, settings: cfg, switchProfile, sink: null, convo: null, role: job.role, ownOrigin: null, unattended: true, log })
        .catch((e) => { try { jobs.finish(job, 'failed', e.message); } catch (e2) { /* already ended */ } });
      log.info(`[assistant] walk ${job.id} in ${s.profile || 'default'}: ${g.slice(0, 100)}`);
      return { jobId: job.id, profile: s.profile || null, status: 'running' };
    },
    /* Every call is held to the recon scope (recon/scope.js guardRecon): any key can start the operator. */
    recon: require('./recon/scope').guardRecon({
      ...recon,
      auditTarget: (target) => recon.auditTarget(target),
      probeTarget: (target) => recon.runRedteamAudit(target),
      /* page-bound: held to the scope of the page they run on (recon/scope.js assertPageInScope, audit 2026-12-27) */
      auditActivePage: async (profile) => {
        const s = await sessionFor(profiles.safeName(profile || 'facebook'));
        require('./recon/scope').assertPageInScope(s.page);
        return recon.auditActivePage(s.page);
      },
      runRedteamAudit: (target) => recon.runRedteamAudit(target),
      /* in a THROWAWAY session, never a signed-in profile: it installs a probe script for the whole context (2026-12-27) */
      auditBrowserBehavior: async (target) => {
        const s = await pool.createSession({ owner: 'recon:browser-behavior', maxConcurrent: 1 });
        try { return await require('./recon/browserBehaviorAuditor').auditBrowserBehavior(pool.get(s.sessionId).page, target); }
        finally { await pool.close(s.sessionId, 'recon done').catch(() => {}); }
      },
      testHttpSessionInvalidation: (opts) => recon.testHttpSessionInvalidation(opts),
      executeSecurityScript: async (profile, script) => {
        const s = await sessionFor(profiles.safeName(profile || 'facebook'));
        require('./recon/scope').assertPageInScope(s.page);
        return recon.executeSecurityScript(s.page, script);
      },
      auditBola: (opts) => recon.auditBola(opts),
      auditDomSinks: async (profile) => {
        const s = await sessionFor(profiles.safeName(profile || 'facebook'));
        return recon.auditDomSinks(s.page);
      },
      auditPostMessages: async (profile) => {
        const s = await sessionFor(profiles.safeName(profile || 'facebook'));
        return recon.auditPostMessages(s.page);
      },
      auditApiAndGraphql: async (targetUrl, profile) => {
        let page = null;
        try { const s = await sessionFor(profiles.safeName(profile || 'facebook')); page = s.page; } catch {}
        return recon.auditApiAndGraphql(page, targetUrl);
      },
      auditWebSockets: async (profile) => {
        const s = await sessionFor(profiles.safeName(profile || 'facebook'));
        return recon.auditWebSockets(s.page);
      },
      auditStorageHygiene: async (profile) => {
        const s = await sessionFor(profiles.safeName(profile || 'facebook'));
        return recon.auditStorageHygiene(s.page);
      }
    }),
  };
}
/** One job: fresh from a goal, or resumed from the journal a restart left behind (restore = the record). */
function startOperatorJob(goal, cfg, restore = null, opts = {}) {
  const { Registry } = require('./operator/registry'); const { registerOperatorTools } = require('./operator/tools');
  const { OperatorRun } = require('./operator/harness'); const { operatorPrompt } = require('./operator/prompt');
  const reg = new Registry(); const ctx = operatorContext(); registerOperatorTools(reg, ctx);
  const notes = () => { const m = ops.readMemory(); return m ? 'YOUR NOTES (newest last):\n' + m.slice(-3000) : ''; };
  const extra = typeof opts.orientation === 'function' ? opts.orientation : () => '';
  const run = new OperatorRun({ goal, restore, chat: (o) => llm.chat(o), llm: { host: cfg.llmHost, model: cfg.llmModel, key: cfg.llmKey }, registry: reg,
    systemPrompt: opts.systemPrompt || operatorPrompt(), orientation: () => [extra(), notes()].filter(Boolean).join('\n\n'), log,
    startIterations: opts.startIterations, maxIterations: opts.maxIterations, finishSpec: opts.finishSpec || null, meta: opts.meta || null, maxMs: opts.maxMs || 0 });
  ctx.stopped = () => run.stopped();                       // a waiting tool sees the owner's stop
  run.onStop(() => ctx.stopWalks());                        // and the walk it waited on ends at once
  operatorRuns.set(run.id, run);
  run.done = run.run().catch((e) => { log.error(`[operator] ${run.id}: ${e.message}`); return run.view(); })
    .then(async (v) => { try { const n = await ctx.stopWalks(); if (n) log.info(`[operator] ${run.id}: stopped ${n} walk(s) with the turn`); } catch (e) { /* best effort */ } return v; });
  log.info(`[operator] ${restore ? 'resumed' : 'job'} ${run.id}: ${String(run.goal).slice(0, 120)}`);
  return run;
}
/* THE ASSISTANT — one chat, one agent (src/operator/assistant.js). A turn is an operator run with the
   assistant's identity, the reply exit and a short budget; the chat history rides in the orientation. */
const assistant = require('./operator/assistant').makeAssistant({
  log,
  jobEvidence: id => { const j = jobs.get(id); return j ? { id: j.id, data: { execution: j.data?.execution, capture: j.data?.capture } } : null; },
  startTurn: ({ goal, orientation, finishSpec, meta, maxMs }) => {
    const cfg = settingsStore.read(); if (llm.whyNoModel(cfg)) throw new Error(llm.whyNoModel(cfg));
    const { assistantPrompt } = require('./operator/assistantPrompt');
    const { reconPrompt } = require('./operator/reconPrompt');
    const isRecon = (meta && meta.agentType === 'recon');
    const systemPrompt = isRecon ? reconPrompt() : assistantPrompt();
    return startOperatorJob(goal, cfg, null, { systemPrompt, orientation, finishSpec, meta, maxMs, startIterations: 60, maxIterations: 200 });
  },
});
/** Jobs the last process died on come back by themselves — the journal carries the task list and the
    last steps, the harness tells the model it is resuming. Bounded (see MAX_RESUMES in the harness). */
function resumeOperatorJobs() {
  const { interruptedJobs } = require('./operator/harness');
  const cfg = settingsStore.read(); if (!cfg.llmModel) return 0;
  const jobs = interruptedJobs(); let n = 0;
  for (const j of jobs) {
    if (operatorRuns.has(j.id)) continue;
    try {
      if (j.meta && j.meta.chatId) {
        const { assistantPrompt } = require('./operator/assistantPrompt'); const { REPLY_SPEC } = require('./operator/assistant');
        const chat = assistant.view(j.meta.chatId);
        const run = startOperatorJob(j.goal, cfg, j, { systemPrompt: assistantPrompt(), finishSpec: REPLY_SPEC, meta: j.meta, startIterations: 60, maxIterations: 200, orientation: () => chat ? 'THE CONVERSATION SO FAR (oldest first):\n' + chat.turns.slice(-12).map((x) => `${x.role === 'user' ? 'Owner' : 'You'}: ${String(x.text || '').slice(0, 600)}`).join('\n') : '' });
        assistant.attach(run);
      } else startOperatorJob(j.goal, cfg, j);
      n++;
    } catch (e) { log.error(`[operator] resume ${j.id} failed: ${e.message}`); }
  }
  return n;
}
app.post('/v1/operator/jobs', authed, (req, res) => {
  const goal = String((req.body || {}).goal || '').trim();
  if (!goal) return res.status(400).json({ error: 'goal required — what should the operator do, in plain words' });
  const cfg = settingsStore.read();
  if (llm.whyNoModel(cfg)) return res.status(409).json({ error: llm.whyNoModel(cfg), noModel: true });
  try {
    const run = startOperatorJob(goal, cfg);
    res.json({ id: run.id, status: 'running' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
/* PEOPLE — memory per person across posts, leads, and what the owner's edits taught (people.js). */
app.get('/v1/people', authed, (req, res) => { const people = require('./people'); res.json({ people: people.list(String(req.query.platform || 'facebook'), { leadsOnly: req.query.leads === '1' }), outcomes: people.outcomes() }); });
app.get('/v1/people/outcomes', authed, (_req, res) => res.json(require('./people').outcomes()));
app.get('/v1/people/:platform/:name', authed, (req, res) => { const people = require('./people'); const r = people.load(req.params.platform, req.params.name); if (!r) return res.status(404).json({ error: 'no memory of that person yet' }); res.json({ ...r, profile: people.profileOf(req.params.platform, req.params.name) }); });
/* LOGIN SYNC. A platform signed in on the owner's phone signs the cluster's profile in too: the app
   posts that site's cookies here (no button — whenever they appear or change). They land in the
   profile's pending-cookies file (applied on every launch of that profile, see pool.js) and, when the
   profile's browser is open right now, in it at once. Cookies come without attributes from a WebView,
   so the domain is the site's apex and the life 30 days; __Host- names get the url form. */
app.post('/v1/profiles/:name/cookies', authed, async (req, res) => {
  const name = profiles.safeName(req.params.name); const b = req.body || {};
  const site = String(b.site || ''); let host = ''; try { host = new URL(site).hostname; } catch (e) { host = ''; }
  /* NEVER carry a device-bound cookie across machines: an edge/routing/bot cookie is tied to the IP,
     the browser and a short clock of the device that set it, so the phone's copy makes the cluster's
     session redirect-loop (LinkedIn's `lidc` routing + Cloudflare's `__cf_bm`, seen live). The server
     re-mints every one of these for whoever connects, so dropping them costs nothing and the identity
     cookies (li_at, JSESSIONID, the FB session, ...) still sign the session in. */
  const EPHEMERAL = /^(__cf_bm|cf_clearance|__cfruid|__cf_ob_info|lidc|AWSALB|AWSALBCORS|incap_ses|visid_incap)/i;
  const list = (Array.isArray(b.cookies) ? b.cookies : []).filter((c) => c && c.name && typeof c.value === 'string' && !EPHEMERAL.test(String(c.name))).slice(0, 200).map((c) => {
    const base = { name: String(c.name), value: String(c.value), path: String(c.path || '/'), secure: c.secure !== false, httpOnly: !!c.httpOnly, sameSite: ['Strict', 'Lax', 'None'].includes(c.sameSite) ? c.sameSite : 'Lax', expires: Number(c.expires) > 0 ? Number(c.expires) : Math.floor(Date.now() / 1000) + 30 * 86400 };
    if (/^__Host-/.test(base.name) || !(c.domain || host)) return { ...base, url: site || `https://${host}/`, path: '/' };
    return { ...base, domain: String(c.domain || ('.' + host.split('.').slice(-2).join('.'))) };
  });
  if (!list.length) return res.status(400).json({ error: 'no cookies' });
  const fs_ = require('fs'), path_ = require('path'); const dir = path_.join(process.env.PROFILE_DIR || '/profiles', name); const file = path_.join(dir, 'pending-cookies.json');
  let cur = []; try { cur = JSON.parse(fs_.readFileSync(file, 'utf8')); } catch (e) { cur = []; }
  const key = (c) => `${c.name}|${c.domain || c.url || ''}`; const byKey = new Map(cur.map((c) => [key(c), c])); for (const c of list) byKey.set(key(c), c);
  try { fs_.mkdirSync(dir, { recursive: true }); fs_.writeFileSync(file, JSON.stringify([...byKey.values()]), { mode: 0o600 }); } catch (e) { return res.status(500).json({ error: e.message }); }
  let applied = false;
  try { const owner = consoleOwner(); const s0 = pool.listFor(owner).find((x) => x.profile === name); const s = s0 && pool.get(s0.sessionId); if (s && s.context) { await s.context.addCookies(list); applied = true; } } catch (e) { log.warn(`[login-sync] ${name}: ${e.message}`); }
  log.info(`[login-sync] ${name}: ${list.length} cookie(s) from the app for ${host || 'the site'}${applied ? ' — applied to the open browser' : ' — applied at the next launch'}`);
  res.json({ ok: true, profile: name, stored: byKey.size, applied });
});
/*
 * THE LOGIN LIVES ON THE PHONE AGAIN (2026-11-21): the app calls this when a profile stops copying its login to
 * the cluster. Every copy the cluster keeps goes (cloudLoginCopy.js): the pending cookies, the vault's snapshot
 * and the open browser's jar for those sites (or at its next launch).
 */
app.delete('/v1/profiles/:name/cookies', authed, async (req, res) => {
  const name = profiles.safeName(req.params.name);
  if (!name || name === 'default') return res.status(400).json({ error: 'name a profile other than "default"' });
  const contexts = [];
  try {
    for (const owner of new Set([consoleOwner(), req.client && req.client.owner].filter(Boolean))) {
      for (const x of pool.listFor(owner)) { if (x.profile === name || x.profile === `${name}-watch`) { const live = pool.get(x.sessionId); if (live && live.context) contexts.push(live.context); } }
    }
  } catch (e) { /* none open */ }
  try {
    const sites = Array.isArray(req.body && req.body.sites) ? req.body.sites.map(String).slice(0, 20) : [];
    const r = await require('./cloudLoginCopy').forget({ profileDir: process.env.PROFILE_DIR || '/profiles', profile: name, contexts, sites });
    log.info(`[login-copy] ${name}: the cloud copy of the phone's login is gone (${r.sites.join(', ') || 'no sites'}; ${r.vaultRemoved} from the vault, ${r.clearedOpen} cleared in open browsers)`);
    res.json({ ok: true, ...r });
  } catch (e) { fail(res, e); }
});
app.get('/v1/assistant/chats', authed, (_req, res) => res.json({ chats: assistant.list() }));
app.post('/v1/assistant/chats', authed, (req, res) => res.json(assistant.create((req.body || {}).title, (req.body || {}).agentType)));
/* THE BACKDROP: while a turn runs, the chat view carries a small frame of the browser the agent works
   in (the profile its last walk/look named, else the login browser), so the app can show the live
   browser behind the chat. Cached per profile for 2.5 s; jpeg, ~40–80 KB. Never fails the view. */
const backdropCache = new Map();
async function backdropOf(profile) {
  const owner = consoleOwner(); const want = profiles.safeName(profile || settingsStore.read().browserProfile || 'facebook');
  const hit = backdropCache.get(want); if (hit && Date.now() - hit.t < 2500) return hit.data;
  try {
    const s0 = pool.listFor(owner).find((x) => x.profile === want); const s = s0 && pool.get(s0.sessionId);
    if (!s || !s.page || (s.page.isClosed && s.page.isClosed())) return null;
    const buf = await Promise.race([s.page.screenshot({ type: 'jpeg', quality: 35 }), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 4000))]);
    const data = 'data:image/jpeg;base64,' + buf.toString('base64'); backdropCache.set(want, { t: Date.now(), data }); return data;
  } catch (e) { return null; }
}
app.get('/v1/assistant/chats/:id', authed, async (req, res) => {
  const v = assistant.view(req.params.id); if (!v) return res.status(404).json({ error: 'no such chat' });
  if (v.live && req.query.backdrop !== '0') {
    const last = [...v.live.steps].reverse().find((st) => /"profile"\s*:\s*"/.test(String(st.args || '')));
    let prof = last ? (String(last.args).match(/"profile"\s*:\s*"([^"]+)"/) || [])[1] : '';
    // no profile named by a step yet: the browser the owner's newest session is in (a walk just opened it)
    if (!prof) { try { const mine = pool.listFor(consoleOwner()).slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)); if (mine[0] && mine[0].profile) prof = mine[0].profile; } catch (e) { prof = ''; } }
    v.live.backdrop = await backdropOf(prof); v.live.backdropProfile = prof || (settingsStore.read().browserProfile || 'facebook');
  }
  res.json(v);
});
app.delete('/v1/assistant/chats/:id', authed, (req, res) => res.json({ ok: assistant.remove(req.params.id) }));
app.post('/v1/assistant/chats/:id/messages', authed, (req, res) => {
  const cfg = settingsStore.read();
  if (llm.whyNoModel(cfg)) return res.status(409).json({ error: llm.whyNoModel(cfg), noModel: true });
  try { const r = assistant.send(req.params.id, (req.body || {}).text); if (r.error) return res.status(400).json(r); res.json(r); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/v1/assistant/chats/:id/stop', authed, (req, res) => res.json(assistant.stop(req.params.id)));
/* THE RECORDER, Phase 0 (docs/RECORDER-PLAN.md): a probe records ONE page for a few seconds through the
   recording sidecar — its own display, its own sound server, its own Chromium on a copy of the profile's
   cookies — and reports whether the result has sound. The pool never notices. */
/* What this machine can record with: the docker image has everything; a bare Linux install gets an apt
   line; macOS/Windows run the image. The app and the agent read this before offering a recording. */
/* THE RECORDER, Phase 1 (docs/RECORDER-PLAN.md): a recording is a job with a journal — its own display,
   sound server, browser and encoder, HLS segments on the recordings volume, end rules, owner stop,
   closed as a playable partial after a restart. Streams while recording; an mp4 on demand. */
const recorder = (() => {
  const sc = require('./recorder/sidecar'); const pg = require('./recorder/page'); const { Recorder } = require('./recorder/engine');
  const liveContextFor = (profile) => { try { const o = consoleOwner(); const s = pool.listFor(o).find((x) => x.profile === profile); const sess = s && pool.get(s.sessionId); return sess && sess.context ? sess.context : null; } catch { return null; } };
  const deps = { capabilities: sc.capabilities, freeBytes: sc.freeBytes, sizeOf: sc.sizeOf, startDisplay: sc.startDisplay, startPulse: sc.startPulse, launchBrowser: sc.launchBrowser, startFfmpeg: sc.startFfmpeg,
    cookiesFor: (profile) => pg.cookiesFor(profile, { liveContextFor, profileDir: process.env.PROFILE_DIR || '/profiles', log }), preparePage: pg.preparePage, videoState: pg.videoState, platformCookies: pg.platformCookies,
    profileConfig: (p) => { try { return profiles.read(p) || {}; } catch { return {}; } } };
  deps.remote = require('./recorder/remote').chooseRemote({ log });   // Phase 5: the platform spawns recorders when RECORDER_PLATFORM_URL/TOKEN are set
  const rec = new Recorder({ root: sc.recordingsRoot(), deps, log, maxConcurrent: Math.max(1, Number(process.env.MAX_RECORDINGS) || 2) });
  // pods of their own: a pod gone or silent leaves a playable partial; checked every minute
  setInterval(() => rec.reconcile().catch((e) => log.warn(`[recorder] reconcile: ${e.message}`)), 60000).unref();
  return rec;
})();
/* Media may be fetched with the owner's session OR a short-lived ticket in the URL (?t=): a native player or a
   download cannot carry the session reliably. The ticket is per recording and expires; it is never a key. */
const recMedia = (req, res, next) => (req.query.t && recorder.checkTicket(req.params.id, String(req.query.t))) ? next() : authed(req, res, next);
app.post('/v1/recordings/:id/ticket', authed, (req, res) => { if (!recorder.get(req.params.id)) return res.status(404).json({ error: 'no such recording' }); const tk = recorder.ticket(req.params.id); res.json({ ...tk, playlist: `/v1/recordings/${req.params.id}/index.m3u8?t=${tk.t}`, mp4: `/v1/recordings/${req.params.id}/mp4?t=${tk.t}` }); });
/* A finished recording's addresses, absolute and ticketed, for something that fetches the file itself (a
   workspace's fetch_to_file, a video build): the connector's record_status hands these out. */
app.get('/v1/recordings/:id/link', authed, (req, res) => {
  const r = recorder.get(req.params.id); if (!r) return res.status(404).json({ error: 'no such recording' });
  const tk = recorder.ticket(req.params.id); const at = publicAddress.of(req);
  res.json({ ...r, ...(['done', 'partial'].includes(r.state) ? { mp4Url: `${at}/v1/recordings/${req.params.id}/mp4?t=${tk.t}`, linkExpires: new Date(tk.exp).toISOString() } : {}) });
});
/*
 * A SESSION FILMS ITS OWN WORK (sessionRecorder.js, owner 2026-12-10). The Recorder above records a page
 * nobody touches, with sound; this films the page an agent is WORKING in, without sound, and leaves both
 * the recorder and the pool as they are. The film is an mp4 on the recordings volume, fetched by ticket.
 */
const films = require('./sessionRecorder').makeSessionRecorder({ root: require('./recorder/sidecar').recordingsRoot(), log });
try { const n = films.prune(); if (n) log.info(`[film] ${n} old or cut film(s) cleared`); } catch (e) { log.warn(`[film] prune: ${e.message}`); }
const filmOut = (req, v) => (v && v.state === 'done' ? (() => { const tk = recorder.ticket(v.id); return { ...v, mp4Url: `${publicAddress.of(req)}/v1/films/${v.id}/mp4?t=${tk.t}`, linkExpires: new Date(tk.exp).toISOString() }; })() : v);
app.post('/v1/sessions/:id/film/start', async (req, res) => {
  try {
    const s = mine(req);
    if (s.ring) return res.status(409).json({ error: 'this session runs on the owner\'s device, which this browser cannot film. Open the session with device "cluster" to film it, or record the phone itself.' });
    const b = req.body || {};
    res.json(await films.start(req.params.id, { session: s, page: s.page, owner: req.client.owner, cursor: b.cursor !== false, maxMinutes: b.maxMinutes }));
  } catch (e) { fail(res, e); }
});
app.post('/v1/sessions/:id/film/mark', (req, res) => { try { mine(req); res.json(films.mark(req.params.id, (req.body || {}).name)); } catch (e) { fail(res, e); } });
app.post('/v1/sessions/:id/film/stop', async (req, res) => { try { mine(req); res.json(filmOut(req, await films.stop(req.params.id))); } catch (e) { fail(res, e); } });
const filmMedia = (req, res, next) => (req.query.t && recorder.checkTicket(req.params.id, String(req.query.t))) ? next() : authed(req, res, next);
app.get('/v1/films', authed, (req, res) => res.json({ films: films.list(req.client.console ? null : req.client.owner).map((v) => filmOut(req, v)) }));
app.get('/v1/films/:id/mp4', filmMedia, (req, res) => {
  const f = films.fileOf(req.params.id); if (!f) return res.status(404).json({ error: 'no such film (or it is not finished)' });
  res.set('Cache-Control', 'private, max-age=600'); res.type('video/mp4').sendFile(f, { acceptRanges: true });
});
app.delete('/v1/films/:id', authed, (req, res) => {
  const o = films.ownerOf(req.params.id);
  if (o !== null && o !== req.client.owner && !req.client.console) return res.status(403).json({ error: 'not your film' });
  const r = films.remove(req.params.id); res.status(r.error ? 409 : 200).json(r);
});
/* A RECORDER POD talks to GB with the recording's own token: the handoff (the ask, the owner's cookies, the
   profile's identity, the stop flag), the segments and the playlist as they come, its journal. */
const recPod = (req, res, next) => { const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''); const want = recorder.tokenOf(req.params.id); if (!tok || !want || tok.length !== want.length || !require('crypto').timingSafeEqual(Buffer.from(tok), Buffer.from(want))) return res.status(401).json({ error: 'not this recording\'s token' }); next(); };
app.get('/v1/recordings/:id/handoff', recPod, async (req, res) => {
  const h = recorder.handoff(req.params.id); if (!h) return res.status(404).json({ error: 'no such recording' });
  try { const pg = require('./recorder/page'); const cookies = await pg.cookiesFor(h.profile, { liveContextFor: (p) => { try { const o = consoleOwner(); const x = pool.listFor(o).find((y) => y.profile === p); const sess = x && pool.get(x.sessionId); return sess && sess.context ? sess.context : null; } catch { return null; } }, profileDir: process.env.PROFILE_DIR || '/profiles', log });
    let cfg = {}; try { cfg = profiles.read(h.profile) || {}; } catch { cfg = {}; }
    // the exit: the same proxy the profile's browser would use here, reachable from the pod by the headless name
    let proxyServer = '';
    try { const ts = require('./tailscale'); const routeAll = require('./settings').read().routeThroughTailnet !== false; const px = profiles.launchProxy(cfg.proxy, ts.proxyUrl(), { routeAll }); if (px && px.server) proxyServer = String(px.server).replace('127.0.0.1', process.env.RECORDER_PROXY_HOST || (recorder.deps.remote && recorder.deps.remote.host) || 'ghost-browser-pods'); } catch (e) { log.warn(`[recorder] handoff exit: ${e.message}`); }
    res.json({ ...h, cookies, cfg: { locale: cfg.locale, timezone: cfg.timezone, userAgent: cfg.userAgent, proxy: cfg.proxy, proxyServer } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/v1/recordings/:id/segments/:name', recPod, express.raw({ type: '*/*', limit: '400mb' }), (req, res) => {
  const name = String(req.params.name || ''); if (!/^(seg-\d+\.ts|index\.m3u8)$/.test(name)) return res.status(400).json({ error: 'not a segment' });
  try { const dir = recorder.dirOf(req.params.id); require('fs').mkdirSync(dir, { recursive: true }); require('fs').writeFileSync(require('path').join(dir, name), req.body || Buffer.alloc(0)); res.json({ ok: true, bytes: (req.body || []).length }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/v1/recordings/:id/control', recPod, (req, res) => { const h = recorder.handoff(req.params.id); if (!h) return res.status(404).json({ error: 'no such recording' }); res.json({ stop: h.stop }); });
app.get('/v1/recordings/:id/thumb.jpg', recMedia, (req, res) => { const f = require('path').join(recorder.dirOf(req.params.id), 'thumb.jpg'); if (!require('fs').existsSync(f)) return res.status(404).end(); res.set('Cache-Control', 'public, max-age=3600').type('jpeg').sendFile(f); });
app.get('/v1/recordings/:id/sprite.jpg', recMedia, (req, res) => { const f = require('path').join(recorder.dirOf(req.params.id), 'sprite.jpg'); if (!require('fs').existsSync(f)) return res.status(404).end(); res.set('Cache-Control', 'public, max-age=3600').type('jpeg').sendFile(f); });
/* A SHARE LINK: a long-lived ticket on a public player page — private by default, the owner's own content only. */
app.post('/v1/recordings/:id/share', authed, (req, res) => { const sh = recorder.share(req.params.id, (req.body || {}).days); if (!sh) return res.status(404).json({ error: 'no such recording' }); res.json(sh); });
app.get('/r/:id', (req, res) => {
  const id = String(req.params.id || '').replace(/[^a-z0-9_-]/gi, ''); const t = String(req.query.t || '');
  if (!recorder.checkTicket(id, t)) return res.status(404).type('html').send('<!doctype html><title>Not here</title><p style="font:15px system-ui;padding:40px">This link has expired or never existed.</p>');
  const r = recorder.get(id); if (!r) return res.status(404).end();
  const name = String(r.title || r.pageTitle || 'Recording').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  const src = `/v1/recordings/${id}/mp4?t=${encodeURIComponent(t)}`; const poster = r.thumb ? `${r.thumb}?t=${encodeURIComponent(t)}` : '';
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${name}</title>
<style>body{margin:0;background:#0b0b0c;color:#eee;font:15px system-ui,sans-serif}main{max-width:1100px;margin:0 auto;padding:16px}video{width:100%;background:#000;border-radius:10px}h1{font-size:18px;font-weight:600;margin:12px 0 4px}p{color:#9a9a9a;margin:0 0 12px}</style></head>
<body><main><video controls playsinline preload="metadata" ${poster ? `poster="${poster}"` : ''} src="${src}"></video><h1>${name}</h1><p>${Math.round((r.seconds || 0) / 60)} min · shared from Ghost Browser · this link expires</p></main></body></html>`);
});
/* The desktop installer and the app, served by GB itself (the installer is past GitHub's file limit): /recordings/.dist */
app.get('/dist/:file', (req, res) => { const f = String(req.params.file || '').replace(/[^A-Za-z0-9._-]/g, ''); const p = require('path').join(recorder.root, '.dist', f); if (!f || !require('fs').existsSync(p)) return res.status(404).end(); res.set('Content-Disposition', `attachment; filename="${f}"`).sendFile(p); });
app.put('/v1/recordings/:id/journal', recPod, (req, res) => { const v = recorder.remoteUpdate(req.params.id, req.body || {}); if (!v) return res.status(404).json({ error: 'no such recording' }); if (!v.live && v.segments > 0 && !v.thumb) recorder.postProcess(v.id).catch(() => {}); res.json({ ok: true, state: v.state, stop: recorder.handoff(req.params.id).stop }); });

app.get('/v1/recordings', authed, (req, res) => {
  const q = recorder.queued().map((r) => r.id); const pos = new Map(q.map((id, i) => [id, i + 1]));
  res.json({ recordings: recorder.list().map((r) => (pos.has(r.id) ? { ...r, queuePos: pos.get(r.id) } : r)), queued: q, running: recorder.running(), runningRemote: recorder.runningRemote(), maxTotal: recorder.maxTotal, demand: recorder.demand, maxRemote: recorder.maxRemote, root: recorder.root, freeBytes: require('./recorder/sidecar').freeBytes(recorder.root), ...(req.query.films ? { films: films.list(req.client.console ? null : req.client.owner).map((v) => filmOut(req, v)) } : {}) });
});
app.post('/v1/recordings', authed, (req, res) => { try { res.json({ ok: true, recording: recorder.start(req.body || {}) }); } catch (e) { res.status(400).json({ error: e.message }); } });
app.get('/v1/recordings/capabilities', authed, (req, res) => res.json(require('./recorder/sidecar').capabilities()));
app.get('/v1/recordings/:id', authed, (req, res) => { const r = recorder.get(req.params.id); if (!r) return res.status(404).json({ error: 'no such recording' }); res.json(r); });
app.post('/v1/recordings/:id/stop', authed, (req, res) => res.json(recorder.stop(req.params.id)));
app.delete('/v1/recordings/:id', authed, (req, res) => { const r = recorder.remove(req.params.id); res.status(r.error ? 409 : 200).json(r); });
/* The stream: the playlist and its segments, straight from disk — live while recording (no ENDLIST yet), whole after. */
app.get('/v1/recordings/:id/index.m3u8', recMedia, (req, res) => {
  const f = require('path').join(recorder.dirOf(req.params.id), 'index.m3u8'); if (!require('fs').existsSync(f)) return res.status(404).end();
  res.set('Cache-Control', 'no-store').type('application/vnd.apple.mpegurl');
  // only the segments that are HERE (a pod's playlist may name the one it is still writing) — and a
  // ticketed playlist carries the ticket on every segment line, so the player's segment fetches pass too
  let m3u8 = require('./recorder/engine').servePlaylist(recorder.dirOf(req.params.id)); if (m3u8 == null) return res.status(404).end();
  if (req.query.t) m3u8 = m3u8.replace(/^(seg-\d+\.ts)$/gm, `$1?t=${encodeURIComponent(String(req.query.t))}`);
  res.send(m3u8);
});
app.get('/v1/recordings/:id/:seg', recMedia, (req, res, next) => {
  const seg = String(req.params.seg || ''); if (!/^seg-\d+\.ts$/.test(seg)) return next();
  const f = require('path').join(recorder.dirOf(req.params.id), seg); if (!require('fs').existsSync(f)) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=86400').type('video/mp2t').sendFile(f);
});
/* The file: one mp4 built by stream copy the first time, then served with Range so a player can seek and a download can resume. */
app.get('/v1/recordings/:id/mp4', recMedia, async (req, res) => {
  try {
    const f = await recorder.mp4(req.params.id); const r = recorder.get(req.params.id);
    const name = ((r && (r.title || r.pageTitle)) || req.params.id).replace(/[^\w .-]+/g, '_').slice(0, 80) + '.mp4';
    if (req.query.download) res.set('Content-Disposition', `attachment; filename="${name}"`);
    res.type('video/mp4').sendFile(f);
  } catch (e) { res.status(409).json({ error: e.message }); }
});
app.post('/v1/recordings/probe', authed, async (req, res) => {
  const { probe } = require('./recorder/probe');
  const caps = require('./recorder/sidecar').capabilities(); if (!caps.ok) return res.status(400).json({ error: `cannot record here: ${caps.hint}`, capabilities: caps });
  const url = String((req.body || {}).url || '').trim(); if (!/^https?:\/\//.test(url)) return res.status(400).json({ error: 'url required' });
  const profile = String((req.body || {}).profile || 'default').replace(/[^a-z0-9_-]/gi, '') || 'default';
  const cfg = (() => { try { return profiles.read(profile) || {}; } catch { return {}; } })();
  try {
    const out = await probe({ url, profile, seconds: Number((req.body || {}).seconds) || 20, quality: (req.body || {}).quality, profileDir: process.env.PROFILE_DIR || '/profiles', cfg, log,
      store: (bytes, name) => fileAssets.put({ mime: 'video/mp4', kind: 'video', name, bytes, source: 'recorder-probe' }) });
    log.info(`[recorder] probe ${url} → ${out.fileId} (${Math.round(out.bytes / 1024)} KB, sound=${out.sound}, ${JSON.stringify(out.audio)})`);
    res.json({ ok: true, ...out, downloadUrl: out.fileId ? `/v1/files/${out.fileId}/raw?download=1` : null });
  } catch (e) { log.warn(`[recorder] probe failed: ${e.message}`); res.status(500).json({ error: e.message }); }
});
/* Screenshots gb_look stored, for the app (png, by file name only). */
app.get('/v1/operator/shots/:file', authed, (req, res) => {
  const f = String(req.params.file || '').replace(/[^0-9a-z._-]/gi, ''); if (!/\.(png|jpg|webp)$/.test(f)) return res.status(404).end();
  const full = require('path').join(process.env.PROFILE_DIR || '/profiles', 'operator', 'shots', f);
  if (!require('fs').existsSync(full)) return res.status(404).end(); res.type(f.endsWith('.jpg') ? 'jpeg' : f.endsWith('.webp') ? 'webp' : 'png').sendFile(full);
});
app.get('/v1/operator/jobs', authed, (req, res) => {
  const { listPersisted } = require('./operator/harness');
  const live = [...operatorRuns.values()].map((r) => r.view()); const ids = new Set(live.map((r) => r.id));
  const past = listPersisted().filter((r) => !ids.has(r.id)).slice(0, 30).map((r) => ({ ...r, events: (r.events || []).slice(-20) }));
  res.json({ jobs: [...live, ...past] });
});
app.get('/v1/operator/jobs/:id', authed, (req, res) => {
  const r = operatorRuns.get(req.params.id); if (r) return res.json(r.view());
  const { listPersisted } = require('./operator/harness'); const p = listPersisted().find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'no such operator job' }); res.json(p);
});
app.post('/v1/operator/jobs/:id/say', authed, (req, res) => { const r = operatorRuns.get(req.params.id); if (!r) return res.status(404).json({ error: 'not running' }); r.say(String((req.body || {}).text || '')); res.json({ ok: true }); });
app.post('/v1/operator/jobs/:id/stop', authed, (req, res) => { const r = operatorRuns.get(req.params.id); if (!r) return res.status(404).json({ error: 'not running' }); r.stop(); res.json({ ok: true }); });
// Which watcher passes hold the browser right now. NOT owner-scoped on purpose: the deploy gate asks
// with the master's key and sessions are per owner, so it rolled the pod straight through a crawl.
app.get('/v1/watchers/busy', authed, (req, res) => res.json({ running: [...runningWatchers], recording: (typeof recorder !== 'undefined' && recorder) ? recorder.running() : [], recordingRemote: (typeof recorder !== 'undefined' && recorder) ? recorder.runningRemote() : [] }));
/*
 * WHO IS HOLDING THE BROWSER, AND WHICH OF THEM SHOULD STOP A DEPLOY.
 *
 * The auto-deployer must not roll the pod under a live walk. It used to work that out itself, by
 * adding up three separate endpoints, and it got it wrong in the one direction that costs: a
 * session whose job record had aged out read as "someone is in their browser" and blocked every
 * roll until the pool's two-hour TTL closed it. See src/deployReadiness.js for the three failures.
 *
 * One question, answered where the facts are, with the reasons attached. Reading it also reaps the
 * watcher run-flags (RunningWatchers reaps on every read), so asking makes the answer truer.
 */
app.get('/v1/deploy/readiness', authed, (_req, res) => {
  try {
    const { readiness, explain } = require('./deployReadiness');
    const titles = new Map((assistant.list() || []).map((c) => [c.id, c.title]));
    const snap = {
      sessions: pool.listAll().map((s) => ({ ...s, job: heldBy(s.sessionId) })),
      watchers: [...runningWatchers],
      recordings: (typeof recorder !== 'undefined' && recorder)
        ? [...(recorder.running() || []), ...(recorder.runningRemote() || [])] : [],
      chats: [...(assistant.live || new Map()).entries()].map(([id, run]) => ({
        id, title: titles.get(id) || id, startedAt: (run && run.startedAt) || 0,
      })),
    };
    const r = readiness(snap);
    res.json({ ...r, explain: explain(r) });
  } catch (e) { res.status(500).json({ error: e.message, busy: 1, blocking: [{ kind: 'error', why: e.message, blocking: true }] }); }
});
// A watcher's health: its last pass, whether one is running now, and whether it has gone quiet.
app.get('/v1/watchers/:id/health', authed, (req, res) => {
  try {
    const feed = require('./watcherFeed'); const c = feed.getConfig(req.params.id) || {}; const wf = workflows.read(req.params.id);
    const lp = c.lastPass || null; const running = runningWatchers.has(req.params.id);
    const sinceMin = lp && lp.endedAt ? Math.round((Date.now() - lp.endedAt) / 60000) : null;
    /* Against its OWN schedule: a daily watcher is not stale an hour after it read. See staleAfterMs. */
    const staleAfterMin = Math.round(workflows.staleAfterMs(wf) / 60000);
    const stale = !!(wf && wf.active && !running && (sinceMin === null || sinceMin > staleAfterMin));
    /*
     * HOW LONG THE PASS HAS BEEN RUNNING, which this could not say before. `stale` is
     * `active && !running && ...`, so while a flag is stuck `running` is true and staleness is
     * false: the check was blinded by the exact state it exists to find. A pass whose recorded
     * lastPass ENDED while it still reads running is the signature, and now it is visible.
     */
    const heldMs = running ? Date.now() - runningWatchers.startedAt(req.params.id) : 0;
    res.json({ active: !!(wf && wf.active), running,
      runningMinutes: running ? Math.round(heldMs / 60000) : null,
      lastPass: lp, sinceMinutes: sinceMin, stale, staleAfterMinutes: staleAfterMin, mode: c.mode || '' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Ground truth for one thread, as the watcher's OWN session sees it (same owner, same login): every
// comment article on that comment's page. For checking "it says waiting but I answered" without guessing.
/*
 * A BUSINESS SEARCH, CALLED DIRECTLY (2026-11-21). maps_search was only reachable inside an AI job: LeadFlow started a
 * walk, the model was meant to call the tool, and when the model could not answer (Ollama 402, out of credit) the
 * search "completed" with 0 leads. The routine itself needs no model: Google's Places list, each place's Maps card,
 * the category and town checked. So it is a call of its own, for LeadFlow and for Claude over MCP (maps_search).
 * In its own short-lived session (the google profile, else a fresh one), closed afterwards, kept alive while it runs.
 */
const MAPS_LANG = { NL: 'nl', BE: 'nl', PL: 'pl', DE: 'de', AT: 'de', FR: 'fr', ES: 'es', IT: 'it', GB: 'en', US: 'en', IE: 'en' };
app.post('/v1/maps/search', authed, async (req, res) => {
  const b = req.body || {};
  const { searchPlaces, inputs } = require('./sites/maps');
  const country = /^[a-z]{2}$/i.test(String(b.country || '')) ? String(b.country).toUpperCase() : '';
  const args = { business: b.business, city: b.city, country, language: b.language || MAPS_LANG[country] || 'en',
    categoryTerms: Array.isArray(b.categoryTerms) && b.categoryTerms.length ? b.categoryTerms : undefined, limit: Math.min(25, Number(b.limit) || 10) };
  try { inputs(args); } catch (e) { return res.status(400).json({ error: e.message }); }
  try { if (sites.needsDevice('google')) return res.status(409).json({ error: 'Google refuses this browser\'s address right now (a challenge was recorded); try again later.', needsDevice: true }); } catch { /* the routine reports a block itself */ }
  const owner = req.client.owner; const maxConcurrent = req.client.maxConcurrent || 2;
  let sessionId = null; let keep = null;
  try {
    let o;
    try { o = await pool.createSession({ owner, maxConcurrent, profile: sites.profileNameFor('google') }); }
    catch (e) { o = await pool.createSession({ owner, maxConcurrent }); }
    sessionId = o.sessionId;
    const s = pool.get(sessionId);
    keep = setInterval(() => { try { s.lastUsed = Date.now(); } catch { /* gone */ } }, 15000);   // busy, not idle: never reaped mid-search
    const r = await searchPlaces(s.page, args, { store: agent.cardStore });
    log.info(`[maps] ${args.business} in ${args.city}${country ? ', ' + country : ''}: ${r.kind}, ${r.leads.length} place(s), ${(r.rejected || []).length} rejected`);
    res.json({ kind: r.kind, complete: !!r.complete, count: r.leads.length, leads: r.leads, rejected: r.rejected || [], reason: r.reason || null, input: r.input });
  } catch (e) { fail(res, e); }
  finally {
    if (keep) clearInterval(keep);
    if (sessionId) { try { await pool.close(sessionId, 'maps search finished'); } catch { /* already gone */ } }
  }
});

app.post('/v1/watchers/:id/probe', authed, async (req, res) => {
  const feed = require('./watcherFeed'); const pw = require('./postWatch');
  const url = String((req.body || {}).url || '').trim();
  if (!/^https?:\/\//.test(url)) return res.status(400).json({ error: 'url required' });
  if (runningWatchers.size) return res.status(409).json({ error: `busy: a watcher pass holds the browser (${[...runningWatchers].join(', ')})` });
  const owner = consoleOwner() || req.client.owner; const cfg = feed.getConfig(req.params.id) || {};
  const want = profiles.safeName(cfg.profile || 'facebook'); const maxConcurrent = Math.max(2, Number(process.env.MAX_CONTEXTS) || 8);
  runningWatchers.add(req.params.id);
  try {
    const popts = { expand: !!(req.body || {}).expand, html: !!(req.body || {}).html };
    /* WHERE THE WATCHER READS (2026-11-21): the phone holding the login, else the cluster. The probe is the
       ground truth for a pass, so it reads the same page the pass reads, in the same layout. */
    const home = watchHome(owner, want, 'https://www.facebook.com/');
    if (home.waiting || home.busy) return res.status(409).json({ error: home.reason });
    if (home.device) {
      const rs = { id: `probe-${req.params.id}`, profile: want };
      if (!sessionRing.attach(rs, [owner], { device: home.device, profile: home.profile || null })) return res.status(503).json({ error: `${home.name} did not take the session` });
      const out = await pw.probePage(require('./ringPlaywright').ringPage(sessionRing, rs), url, popts);
      return res.json(Object.assign(out, { onDevice: home.name }));
    }
    let s = pool.listFor(owner).find((x) => x.profile === want); if (s) s = pool.get(s.sessionId);
    if (!s) { const o = await pool.createSession({ owner, maxConcurrent, profile: want, takeover: true }); s = pool.get(o.sessionId); }
    res.json(await pw.probePage(s.page, url, popts));
  } catch (e) { res.status(500).json({ error: e.message }); }
  finally { runningWatchers.delete(req.params.id); }
});
// The posts a post-watcher follows: list / add one / remove one.
app.get('/v1/watchers/:id/posts', authed, (req, res) => { try { const c = require('./watcherFeed').getConfig(req.params.id); let cadence = []; try { cadence = require('./postWatch').cadenceOf(c, c.postUrls || []); } catch (e) { cadence = []; } res.json({ postUrls: c.postUrls || [], mode: c.mode || '', lastCrawl: c.lastCrawl || {}, cadence }); } catch (e) { res.json({ postUrls: [] }); } });
app.post('/v1/watchers/:id/posts', authed, (req, res) => {
  const feed = require('./watcherFeed'); const pw = require('./postWatch');
  const url = String((req.body || {}).url || '').trim(); const pid = pw.postIdOf(url);
  if (!pid) return res.status(400).json({ error: 'that is not a post link (needs post_id or /posts/<id>/)' });
  const c = feed.getConfig(req.params.id); const urls = Array.isArray(c.postUrls) ? c.postUrls.slice() : [];
  if (!urls.some((u) => pw.postIdOf(u) === pid)) urls.push(url);
  res.json(feed.setConfig(req.params.id, { postUrls: urls, mode: 'posts' }));
});
app.delete('/v1/watchers/:id/posts', authed, (req, res) => {
  const feed = require('./watcherFeed'); const pw = require('./postWatch');
  const pid = pw.postIdOf(String((req.body || {}).url || req.query.url || ''));
  const c = feed.getConfig(req.params.id);
  res.json(feed.setConfig(req.params.id, { postUrls: (c.postUrls || []).filter((u) => pw.postIdOf(u) !== pid) }));
});

/*
 * FOLLOW-UPS (generic). After a watcher run, for each NEW collected item matching the watcher's
 * follow-up config, run the chosen follow-up flow ON that item (as the same owner, so it reuses the
 * one profile session by takeover rather than colliding). The flow's action is correlated back to the
 * item by URL in the UI. Nothing here is site- or reply-specific.
 */

/* One health record for a ROLE watcher's pass (a post watcher writes its own in postWatchTick). */
function recordRolePass(wf, startedAt, run) {
  try {
    const feed = require('./watcherFeed'); const items = feed.list(wf.id);
    const fresh = items.filter((it) => (it.lastSeen || 0) >= startedAt).length;
    const waiting = items.filter((it) => !it.handled && ((it.fields || {}).status === 'waiting on you' || it.draft)).length;
    const errored = run && (run.status === 'error' || (run.steps || []).some((s) => s && s.status === 'error'));
    feed.setConfig(wf.id, { lastPass: { startedAt, endedAt: Date.now(), posts: 0, messages: fresh, waiting, drafts: items.filter((it) => it.draft && (it.lastSeen || 0) >= startedAt).length, verified: 0, corrected: 0, errors: errored ? [String((run && run.error) || 'a step errored')] : [] } });
  } catch (e) { /* best effort */ }
}

function recordSecurityPass(wf, startedAt, run) {
  try {
    const feed = require('./watcherFeed');
    const errors = (run.steps || []).filter(s => s.type === 'recon' && s.status === 'error').map(s => String(s.error || 'scan failed'));
    let count = 0;
    for (const step of (run.steps || []).filter(s => s.type === 'recon' && s.status === 'done' && s.output)) {
      const result = step.output;
      const target = result.target || wf.name;
      const details = result.chatId ? { status: String(result.status || 'done'), chatId: String(result.chatId), report: String(result.report || '').slice(0, 1000) }
        : result.stages ? { openPorts: String(result.stages[0]?.evidence?.length || 0), identifiedServices: String(result.stages[1]?.evidence?.length || 0), routes: String(result.stages[2]?.evidence?.length || 0), verifiedExposures: String(result.stages[3]?.evidence?.length || 0), rce: 'not tested' }
          : { findings: String(result.findingsCount || (result.findings || []).length || 0), grade: String(result.postureGrade || result.overallGrade || 'unknown') };
      const item = feed.upsert(wf.id, { title: `Recon: ${target}`, url: String(target), kind: 'security', fields: details });
      feed.mark(wf.id, item.item.key, { fields: details, readOnly: true, draft: '' });
      count++;
    }
    feed.setConfig(wf.id, { lastPass: { startedAt, endedAt: Date.now(), posts: 0, messages: count, waiting: 0, drafts: 0, verified: 0, corrected: 0, errors } });
  } catch (e) { log.warn(`[security-watch] could not store results: ${e.message}`); }
}

async function triggerFollowUps(wf, owner) {
  try {
    if (!wf || !wf.id || !owner) return;
    const feed = require('./watcherFeed');
    const cfg = feed.getConfig(wf.id) || {};
    /* THE ENGINE: each notification KIND goes to its own flow - mentions to one, invites to another,
       replies to a third. config.followUps = [{ kinds:[...], flowId }] in order; empty kinds = any.
       The old single followUpFlowId + followUpKinds still works as one route. */
    const routes = (Array.isArray(cfg.followUps) && cfg.followUps.length ? cfg.followUps : (cfg.followUpFlowId ? [{ kinds: cfg.followUpKinds || [], flowId: cfg.followUpFlowId }] : []))
      .map((r) => ({ kinds: (Array.isArray(r.kinds) ? r.kinds : []).map((k) => String(k).toLowerCase()).filter(Boolean), flow: r && r.flowId ? workflows.read(r.flowId) : null }))
      .filter((r) => r.flow);
    if (!routes.length) return;
    const kindOf = (it) => String((it.fields && (it.fields.type || it.fields.action)) || it.kind || '').toLowerCase();
    const routeFor = (it) => routes.find((r) => !r.kinds.length || r.kinds.includes(kindOf(it)));
    const items = feed.list(wf.id).filter((it) => !it.followedUp && !it.handled && it.url && routeFor(it));
    // A thread older than the watcher's horizon (default 7 days) nobody expects an answer on any
    // more — mark it seen without the drive, so a pass spends its budget on what matters today.
    const maxAge = Number(cfg.maxAgeDays) || 7; const fresh = [];
    for (const it of items) { if (feed.ageDays(it) > maxAge) feed.mark(wf.id, it.key, { draftChecked: true, tooOld: true }); else fresh.push(it); }
    for (const it of fresh.slice(0, 6)) {
      const flow = routeFor(it).flow;
      const rid = `${flow.id}-${Date.now()}`;
      feed.mark(wf.id, it.key, { followedUp: true, draftRunId: rid, followedUpAt: Date.now() });
      const input = { url: it.url, title: it.title, said: (it.fields && (it.fields.detail || it.fields.said)) || '', feedKey: it.key, feedWorkflowId: wf.id };
      let rres = null;
      try {
        rres = await workflows.drive(flow, { runAgent: makeRunAgent({ owner, maxConcurrent: 2, background: true }), runRecon: makeRunRecon(), runVerify: makeRunVerify({ owner, maxConcurrent: 2 }), runFetch: makeRunFetch({ owner, maxConcurrent: 2 }), runScript: makeRunScript({ owner, maxConcurrent: 2 }), input, persist: workflows.persistRun, runId: rid });
      } catch (e) { log.error(`[follow-up] ${flow.id} on ${it.key}: ${e.message}`); }
      /* The draft, if one was made, was written onto the item at propose-time (agent.js draft-only).
         Decide the item's fate from what actually happened. */
      const cur = feed.list(wf.id).find((x) => x.key === it.key);
      if (cur && cur.draft) continue;                                     // drafted — done
      const errored = !rres || ['error', 'interrupted', 'failed'].includes(String(rres.status || '').toLowerCase());
      if (errored) feed.mark(wf.id, it.key, { followedUp: false, draftRunId: null });   // transient — retry next pass
      else feed.mark(wf.id, it.key, { draftChecked: true });               // ran clean, nothing to say (already answered)
    }
  } catch (e) { log.error(`[follow-up] ${wf && wf.id}: ${e.message}`); }
}

/*
 * RESTART-SAFE DRAFT RECONCILE. The follow-up flow can be interrupted by a pod roll (the 15-min
 * auto-deploy) and RESUME in a fresh process — but the in-process .then() that wrote the draft back
 * onto the feed item died with the old process. So we also reconcile out-of-band: for every feed item
 * that was followed-up but has no draft yet, look up its follow-up run by the STABLE runId (which
 * survives resume) and, once that run has a pending proposal, write it onto the item. If the run has
 * finished with nothing to propose (e.g. already-answered), mark it checked so it stops pending.
 */
async function reconcileDrafts() {
  try {
    const feed = require('./watcherFeed');
    for (const wf of workflows.all()) {
      let items; try { items = feed.list(wf.id); } catch (e) { continue; }
      for (const it of items) {
        if (!it.followedUp || it.draft || it.draftChecked) continue;
        if (!it.draftRunId) { if (it.followedUpAt && Date.now() - it.followedUpAt > 20 * 60000) feed.mark(wf.id, it.key, { draftChecked: true }); continue; }
        let fjob = null; try { for (const j of jobs.jobs.values()) if (j.runId === it.draftRunId) { fjob = j; break; } } catch (e) {}
        if (fjob) {
          const fprop = (fjob.proposals || []).find((pp) => pp.state === 'pending');
          if (fprop) { feed.mark(wf.id, it.key, { draft: fprop.text || '', draftJobId: fjob.id, draftPid: fprop.pid }); continue; }
          const st = String(fjob.status || '').toLowerCase();
          if (st === 'done') { feed.mark(wf.id, it.key, { draftChecked: true }); continue; }
          if (st === 'error' || st === 'failed' || st === 'stopped') {
            if (it.followedUpAt && Date.now() - it.followedUpAt > 20 * 60000) feed.mark(wf.id, it.key, { draftChecked: true });
            else feed.mark(wf.id, it.key, { followedUp: false, draftRunId: null });
            continue;
          }
        }
        if (it.followedUpAt && Date.now() - it.followedUpAt > 20 * 60000) feed.mark(wf.id, it.key, { draftChecked: true });
      }
    }
  } catch (e) { log.error(`[reconcile-drafts] ${e.message}`); }
}

/*
 * ── THE RING GATE — may this job run on the cluster at all? ──────────────────────────────────────
 *
 * Two reasons it may not, and they are different facts with different remedies:
 *
 *   wall         Cloudflare refuses this exit. The phone is the answer, and only the phone.
 *   signed-out   the surface needs a login this profile does not have. The owner can sign in HERE,
 *                or connect the device that already holds it.
 *
 * Learned once and cached in siteWalls, so this is not a page load per job.
 */
function urlsInGoal(goal) {
  const out = [];
  const re = /https?:\/\/[^\s"'<>)]+/g;
  let m;
  while ((m = re.exec(String(goal || ''))) && out.length < 40) out.push(m[0]);
  return out;
}

/**
 * Which declared surface this job is going to, and whether the cluster may do it.
 *
 * Reads the goal's own addresses: the role cannot answer this, because one profile serves surfaces
 * with opposite requirements (the same Google login runs search, used signed out on purpose, and
 * Search Console, which says nothing at all signed out).
 */
async function ringGate({ goal, owner, owners }) {
  /* WHOSE DEVICES. A connected tool's job runs under its own key (LeadFlow: gb_42c3f), while the phone is the owner's:
     looking only under the key's name said "connect the device that holds this login" with that phone online. */
  const who = (Array.isArray(owners) && owners.length ? owners : [owner]).filter(Boolean);
  let surfaces = [];
  try {
    const seen = new Set();
    for (const u of urlsInGoal(goal)) {
      const f = sites.surfaceFor(u);
      if (f && !seen.has(f.key)) { seen.add(f.key); surfaces.push(f); }
    }
  } catch (e) { surfaces = []; }
  for (const f of surfaces) {
    let blocked = false;
    let reason = '';
    try {
      if (f.needsDevice) { blocked = true; reason = 'wall'; }
      else if (sites.needsDevice(f.key)) { blocked = true; reason = require('./siteWalls').reasonFor(f.site) || 'wall'; }
    } catch (e) { blocked = false; }
    if (!blocked) continue;
    const prof = sites.profileNameFor ? (f.profile || f.key) : (f.profile || f.key);
    let dev = null;
    for (const o of who) { if (dev) break; try { dev = deviceHub.capableDevice(o, { realIp: true, profile: prof }); } catch (e) { dev = null; } }
    const why = reason === 'signed-out'
      ? `${f.label} needs a signed-in session and the "${prof}" profile here is signed out`
        + (dev ? `. ${dev.name} holds that login — run it there, or sign in on this profile.`
          : `. Sign in on the "${prof}" profile in Ghost Browser, or connect the device that holds it.`)
      : `${f.label} is behind a challenge this exit cannot pass`
        + (dev ? `. It runs on ${dev.name}, never here.` : `. Connect the device that holds this login — it never runs here.`);
    return { blocked: true, surface: f.key, reason, profile: prof, device: dev ? dev.name : null, why };
  }
  return { blocked: false };
}

/*
 * ── THE RING DISPATCHER — a gated pass, run on the device that holds the login ───────────────────
 *
 * The device is the eyes and hands; the cluster is the brain (Principle 1). So this sends the phone
 * the same addresses the cluster pass would have opened, in the profile where the login actually
 * lives, and brings the text back for the cluster to ingest. Nothing about identity crosses machines
 * and no cookie is copied: the phone uses its own session, its own fingerprint and its own IP.
 *
 * WHAT IT DOES NOT DO YET, stated rather than implied: the LinkedIn comment DOM on mobile web does
 * not render reliably, which is the open half of Phase 2 of the ring plan. So a pass brings back the
 * page as the device saw it and records that honestly. Turning that text into a thread and a draft
 * is the same cluster-side ingest as Facebook and lands the moment the reader is stable.
 */
async function devicePassTargets(wid, wProfile) {
  /* Whatever the watcher was pointed at, in its own config — the same source the cluster pass uses,
     never a second list that can disagree with it. */
  let cfg = {};
  try { cfg = require('./watcherFeed').getConfig(wid) || {}; } catch (e) { cfg = {}; }
  const urls = Array.isArray(cfg.postUrls) ? cfg.postUrls.filter(Boolean) : [];
  if (urls.length) return urls.slice(0, 5);
  /* No explicit targets: open the site itself, which is what a profile watch reads. */
  try { const s = sites.get(wProfile); if (s && s.start) return [s.start]; } catch (e) { /* none */ }
  return [];
}

const { deviceProfileFor } = require('./deviceProfile');
async function runPassOnDevice(wf, owner, dev, wProfile) {
  const targets = await devicePassTargets(wf.id, wProfile);
  // The name this device holds the profile under (deviceProfile.js): "linkedin", or "p_linkedin" before app 0.92.
  const profile = deviceProfileFor(dev && dev.caps, wProfile) || wProfile;
  const read = [];
  if (!targets.length) {
    log.warn(`[ring] "${wf.name}" has nothing to open — no postUrls and no start URL for ${wProfile}`);
  }
  /*
   * A THREAD, NOT A PAGE, where the people are the point.
   *
   * Body text proves the ring routes but cannot be ingested: the desk needs the author, who else is
   * in the thread and their profile slugs. And on LinkedIn mobile web the comments are often not in
   * the document until something is pressed, so a reader that only looks reports a post with no
   * replies — which reads exactly like a post that has none. On a reply desk that silence means
   * nothing is drafted and nobody finds out.
   */
  const wantsThread = (() => {
    try { const f = sites.surfaceFor(targets[0] || ''); return !!(f && /linkedin|facebook/.test(f.key)); }
    catch (e) { return false; }
  })();

  for (const url of targets) {
    try {
      if (wantsThread) {
        const th = await deviceThread.readThread({
          run: deviceHub.runCommand, deviceId: dev.deviceId, profile, url, log,
        });
        read.push({
          url, chars: th.chars, thread: th,
          who: th.author ? th.author.slug : '', people: (th.participants || []).length,
          text: String(th.text || '').slice(0, 4000),
        });
        log.info(`[ring] ${dev.name} read a thread at ${url} — author ${th.author ? th.author.slug : '?'},`
          + ` ${(th.participants || []).length} other(s), pressed ${th.pressed}x, ${th.chars} chars`
          + (th.truncated ? ' (more remains)' : th.nothingToExpand ? ' (nothing to expand)' : ''));
      } else {
        await deviceHub.runCommand(dev.deviceId, { method: 'POST', path: '/v1/navigate', body: { url, profile } }, 120000);
        const got = await deviceHub.runCommand(dev.deviceId, { method: 'POST', path: '/v1/content', body: { profile } }, 120000);
        const r = (got && got.result) || {};
        const text = String(r.text || r.content || '').replace(/\s+/g, ' ').trim();
        read.push({ url, chars: text.length, text: text.slice(0, 4000) });
        log.info(`[ring] ${dev.name} read ${url} in ${profile} — ${text.length} chars`);
      }
    } catch (e) {
      read.push({ url, chars: 0, error: e.message });
      log.warn(`[ring] ${dev.name} could not read ${url}: ${e.message}`);
    }
  }
  const okCount = read.filter((x) => x.chars > 0).length;
  try {
    require('./watcherFeed').setConfig(wf.id, {
      lastPass: {
        at: Date.now(),
        status: okCount ? 'on-device' : 'device-read-failed',
        device: dev.name,
        note: okCount
          ? `${wProfile} ran on ${dev.name}: ${okCount}/${read.length} page(s) read with the device's own login`
          : `${wProfile} reached ${dev.name} but read nothing — see the device log`,
        pages: read.map((x) => ({
          url: x.url, chars: x.chars, error: x.error || '',
          /* Who the pass actually found, so the screen can say it without anybody opening a log. */
          author: x.who || '', people: x.people || 0,
          pressed: x.thread ? x.thread.pressed : 0,
          truncated: !!(x.thread && x.thread.truncated),
          nothingToExpand: !!(x.thread && x.thread.nothingToExpand),
        })),
      },
    });
  } catch (e) { /* the record is not allowed to fail the pass */ }
  return { read, okCount };
}

async function scheduleTick() {
  const owner = consoleOwner(); if (!owner) return;
  /* scheduled replays run as the deployment itself, beside the watchers and never in their way */
  replayService.tick('owner', replayService.ownKey()).catch((e) => log.warn(`[replays] schedule: ${e.message}`));
  const when = new Date();
  for (const wf of workflows.all()) {
    if (!wf.active) continue;
    const trig = (wf.nodes || []).find((n) => n.type === 'trigger');
    const cfg = (trig && trig.trigger) || wf.trigger || {};
    if (cfg.type !== 'schedule') continue;
    const last = workflows.runsFor(wf.id, 1)[0];
    if (!scheduleDue(cfg, last ? Date.parse(last.started_at) : 0, when)) continue;
    /* A SOURCES watcher is read from this server only: before the profile gate, the device ring and the
       browser gate, none of which it uses — so it can never be moved to the owner's device. */
    if (String(require('./watcherFeed').getConfig(wf.id).mode) === 'sources') { startSourcePass(wf); continue; }
    const holder = profileBusy(watcherProfileOf(wf.id));
    if (holder) { log.info(`[workflow-sched] "${wf.name}" waits — another pass holds the ${watcherProfileOf(wf.id)} browser (${holder})`); continue; }
    // A Cloudflare-gated platform (LinkedIn) must run on a real device — the phone that holds the login,
    // its own fingerprint and residential IP. The cluster's exit only redirect-loops there. If no capable
    // device is connected, DO NOT run on the cluster: skip and say so, visibly, until the device is back.
    const wProfile = watcherProfileOf(wf.id);
    if (sites.needsDevice(wProfile)) {
      // Cloudflare-gated: NEVER on the cluster (it only redirect-loops there). It runs on a real device.
      // The on-device pass is dispatched by the device ring; here we only make sure the cluster never
      // attempts it, and we record whether a capable device is connected so the app can show the state.
      const dev = deviceHub.capableDevice(owner, { realIp: true, profile: wProfile });
      if (!dev) {
        /* NO DEVICE MEANS WAIT, NOT FALL BACK. The cluster never runs a gated platform — not as a
           fallback and not "to try" (Principle 6). It waits, visibly, until the device is back. */
        const note = `${wProfile} needs your device connected — it runs there, never on the cluster`;
        try { require('./watcherFeed').setConfig(wf.id, { lastPass: { at: Date.now(), status: 'waiting-device', note, device: null } }); } catch (e) {}
        log.info(`[workflow-sched] "${wf.name}" waiting-device — ${note}`);
        runningWatchers.delete(wf.id);
        continue;
      }
      /*
       * PHASE 4 — the pass is DISPATCHED to the ring rather than skipped. The run is persisted first,
       * exactly as the cluster-side modes do, because scheduleDue() reads the last run to decide
       * whether a watcher is due: a pass that never records one looks like it has never run and fires
       * again on the very next tick.
       */
      log.info(`[workflow-sched] "${wf.name}" → ${dev.name} (your device), not the cluster`);
      workflows.persistRun({ id: `${wf.id}-${Date.now()}`, workflow_id: wf.id, name: wf.name, status: 'done', started_at: when.toISOString(), ended_at: when.toISOString(), steps: [] });
      runPassOnDevice(wf, owner, dev, wProfile)
        .catch((e) => log.error(`[ring] ${wf.id}: ${e.message}`))
        .finally(() => runningWatchers.delete(wf.id));
      continue;
    }
    log.info(`[workflow-sched] firing "${wf.name}"`);
    /* The same hands as a hand-started run: a scheduled flow with a verify step used to die on
       "this browser cannot run a verify step", so no nightly automation could ever prove itself. */
    runningWatchers.add(wf.id);
    if (String(require('./watcherFeed').getConfig(wf.id).mode) === 'replies') {
      workflows.persistRun({ id: `${wf.id}-${Date.now()}`, workflow_id: wf.id, name: wf.name, status: 'done', started_at: when.toISOString(), ended_at: when.toISOString(), steps: [] });
      replyWatchTick(wf, owner).catch((e) => log.error('[reply-watch] ' + wf.id + ': ' + e.message)).finally(() => runningWatchers.delete(wf.id));
      continue;
    }
    if (String(require('./watcherFeed').getConfig(wf.id).mode) === 'gigs') {
      /* Record the pass BEFORE it runs, exactly as the posts branch does: scheduleDue() reads the
         last run to decide whether a watcher is due, so a mode that never persists a run looks like
         it has never run and fires on every single scheduler tick. */
      workflows.persistRun({ id: `${wf.id}-${Date.now()}`, workflow_id: wf.id, name: wf.name, status: 'done', started_at: when.toISOString(), ended_at: when.toISOString(), steps: [] });
      gigWatchTick(wf, owner).catch((e) => log.error('[gig-watch] ' + wf.id + ': ' + e.message)).finally(() => runningWatchers.delete(wf.id));
      continue;
    }
    if (String(require('./watcherFeed').getConfig(wf.id).mode) === 'posts') {
      workflows.persistRun({ id: `${wf.id}-${Date.now()}`, workflow_id: wf.id, name: wf.name, status: 'done', started_at: when.toISOString(), ended_at: when.toISOString(), steps: [] });
      postWatchTick(wf, owner).catch((e) => log.error(`[post-watch] ${wf.id}: ${e.message}`)).finally(() => runningWatchers.delete(wf.id));
      continue;
    }
    /* A gsc pass DRIVES THE FLOW, so it persists its own run through drive() exactly as the plain role
       path below does — no stub needed here, and a stub would make scheduleDue() count a pass twice. */
    if (String(require('./watcherFeed').getConfig(wf.id).mode) === 'gsc') {
      gscWatchTick(wf, owner).catch((e) => log.error('[gsc-watch] ' + wf.id + ': ' + e.message)).finally(() => runningWatchers.delete(wf.id));
      continue;
    }
    const startedAtS = Date.now();
    workflows.drive(wf, { runAgent: makeRunAgent({ owner, maxConcurrent: 2, watch: true, background: true }), runRecon: makeRunRecon(), runVerify: makeRunVerify({ owner, maxConcurrent: 2 }), runFetch: makeRunFetch({ owner, maxConcurrent: 2 }), runScript: makeRunScript({ owner, maxConcurrent: 2 }), persist: workflows.persistRun, runId: `${wf.id}-${Date.now()}` })
      .then((run) => { if (wf.kind === 'security') recordSecurityPass(wf, startedAtS, run); else { recordRolePass(wf, startedAtS, run); return triggerFollowUps(wf, owner); } })
      .catch((e) => log.error(`[workflow-sched] ${wf.id}: ${e.message}`))
      .finally(() => runningWatchers.delete(wf.id));
  }
}
const _schedTimer = setInterval(() => { scheduleTick().catch(() => {}); reconcileDrafts().catch(() => {}); nightlyTick(); }, 60000);
/* THE NIGHTLY SELF-CHECK (src/nightly.js): once a night the assistant gets a turn of its own — health,
   runs, errors, leads and promises — fixes the small things, reports in a chat named "Nightly check". */
let _prunedDay = '';
function nightlyTick() {
  // recordings retention, once a night in the quiet hour, model or no model
  try { const d = new Date(); const day = d.toISOString().slice(0, 10); if (d.getUTCHours() === require('./nightly').HOUR_UTC && _prunedDay !== day) { _prunedDay = day; const p = recorder.prune({ days: Math.max(1, Number(process.env.RECORDINGS_KEEP_DAYS) || 14), maxBytes: (Number(process.env.RECORDINGS_KEEP_GB) || 30) * 1073741824 }); if (p.removed.length) log.info(`[recorder] retention removed ${p.removed.length} recording(s): ${p.removed.map((r) => r.id + ' (' + r.why + ')').join(', ')}`); } } catch (e) { log.warn(`[recorder] retention: ${e.message}`); }
  try {
    const nightly = require('./nightly');
    if (!nightly.due()) return;
    const cfg = settingsStore.readAuto(); if (!cfg.llmModel) return;
    if (assistant.list().some((c) => c.running)) return;   // never on top of the owner's own turn; tomorrow then
    const day = nightly.markRun();
    const chat = assistant.create(`Nightly check ${day}`);
    const r = assistant.send(chat.id, nightly.GOAL);
    log.info(`[nightly] self-check started for ${day}: chat ${chat.id} job ${r.jobId || '?'}`);
  } catch (e) { log.error(`[nightly] ${e.message}`); }
}
setTimeout(() => reconcileDrafts().catch(() => {}), 20000);
if (_schedTimer.unref) _schedTimer.unref();

// Create / edit / forget an authored role. Editing and deleting only ever touch the user store, so a
// built-in cannot be changed or removed through here — to tweak a built-in you clone it into one of
// your own, which the UI does client-side.
const rolePower = (r) => (r && Array.isArray(r.tools) ? r.tools.filter((t) => POWER_TOOLS.includes(t)) : []);
app.post('/v1/agent/roles', authed, (req, res) => {
  try { const saved = userRoles.save({ ...(req.body || {}), id: null }, paletteNames()); audit(req, 'roles.create', { target: saved && (saved.id || saved.name), detail: { powerTools: rolePower(saved), evidence: auditLog.evidenceHash(saved || {}) } }); res.json(saved); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.put('/v1/agent/roles/:id', authed, (req, res) => {
  if (!userRoles.read(req.params.id)) return res.status(404).json({ error: 'No such authored role — built-ins cannot be edited.' });
  try { const saved = userRoles.save({ ...(req.body || {}), id: req.params.id }, paletteNames()); audit(req, 'roles.update', { target: req.params.id, detail: { powerTools: rolePower(saved), evidence: auditLog.evidenceHash(saved || {}) } }); res.json(saved); }
  catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});
app.delete('/v1/agent/roles/:id', authed, (req, res) => {
  const removed = userRoles.remove(req.params.id);
  if (removed) audit(req, 'roles.delete', { target: req.params.id });
  res.json({ removed });
});

/*
 * WHAT IT HAS LEARNED ABOUT WHERE LEADS ARE — earned from what places actually returned, not from
 * anything the agent claimed. Readable, because a score nobody can see is a score nobody trusts.
 */
app.get('/v1/agent/playbook', authed, (req, res) => res.json(playbook.summary(req.query.site || 'facebook')));
app.delete('/v1/agent/playbook', authed, (req, res) => { playbook.forget(req.query.site || 'facebook'); res.json({ ok: true }); });

app.get('/v1/agent/settings', authed, (_req, res) => {
  /* The key STATE rides along — how many model keys are usable right now, never the keys. Both
     accounts hitting their weekly allowance on the same afternoon stopped every walk on its third
     step, and nothing on screen said why. */
  const s = settingsStore.read();
  res.json({ ...settingsStore.redacted(), keyState: require('./agent').keyState(s) });
});

/*
 * SETTINGS THAT DECIDE WHERE DATA GOES (audit 2026-12-27). Any key could PUT these: a connector or a script's token
 * could turn auto-act on (no approval before public actions), point the model host at its own server (every goal and
 * every page the agent reads would go there), or send the page screenshots elsewhere. Only the owner and the
 * deployment's own key change them now; the rest of the settings are unchanged.
 */
const SENSITIVE_SETTINGS = /^(llm(Host|Key|Model|Off|Background|Forget)|studentHost|autoAct|autopilot|gpu|modal|publicUrl|screenSet(On|Url|Key)|routeThroughTailnet|singleBrowser|browserProfile|trainShare)/;
app.put('/v1/agent/settings', authed, (req, res) => {
  const body = req.body || {};
  const touched = Object.keys(body).filter((k) => SENSITIVE_SETTINGS.test(k));
  if (touched.length && !trustedCaller(req.client)) {
    audit(req, 'settings.change', { outcome: 'refused', detail: { fields: touched } });
    return res.status(403).json({ error: `only the owner can change ${touched.join(', ')}` });
  }
  try {
    settingsStore.write(body);
    if (Object.keys(body).length) audit(req, 'settings.change', { detail: { fields: Object.keys(body).slice(0, 40), ...(body.autoAct !== undefined ? { autoAct: !!body.autoAct } : {}), ...(body.llmHost ? { llmHost: String(body.llmHost) } : {}) } });
    res.json(settingsStore.redacted());
  }
  catch (e) { res.status(400).json({ error: e.message }); }
});

/* What the host can serve. Never fails: an unlistable host is still usable by typing a name. */
app.post('/v1/agent/models', authed, async (req, res) => {
  const cur = settingsStore.read();
  res.json(await llm.listModels({
    host: req.body?.llmHost || cur.llmHost,
    key: req.body?.llmKey || settingsStore.keyFor(req.body?.llmHost),   // the key saved for THAT provider, never another one's
  }));
});

/* Prove the key, host and model work together BEFORE a job is started — otherwise the first sign
   that the model is wrong is a job that dies forty seconds in with a 404 nobody can read. */
/* The on-device agent (phone) posts here so it never needs its own model key — it uses the
 * cluster's configured LLM. Body: {system, prompt} or {messages:[{role,content}]}. Returns {text}. */
app.post('/v1/agent/chat', authed, async (req, res) => {
  const cfg = settingsStore.read();
  if (!cfg.llmModel) return res.status(400).json({ error: 'no model configured on the cluster - set one in the GB console agent settings' });
  const b = req.body || {};
  const messages = (Array.isArray(b.messages) && b.messages.length) ? b.messages
    : [ ...(b.system ? [{ role: 'system', content: String(b.system) }] : []), { role: 'user', content: String(b.prompt || b.text || '') } ];
  try {
    const out = await llm.chat({ host: cfg.llmHost, model: cfg.llmModel, key: cfg.llmKey, messages });
    res.json({ text: (out && out.content) || '', model: cfg.llmModel });
  } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});

app.post('/v1/agent/test', authed, async (req, res) => {
  const cur = settingsStore.read();
  try {
    res.json(await llm.testConnection({
      host: req.body?.llmHost || cur.llmHost,
      model: req.body?.llmModel || cur.llmModel,
      // Test the key being typed if there is one, otherwise the saved one — so it can be checked
      // before it is committed.
      key: req.body?.llmKey || settingsStore.keyFor(req.body?.llmHost),
    }));
  } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});

// ── Who we are selling for ──────────────────────────────────────────────────────────────
app.get('/v1/agent/companies', authed, (_req, res) => res.json({ companies: company.readAll() }));
app.put('/v1/agent/companies', authed, (req, res) => {
  try { res.json(company.save(req.body || {})); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete('/v1/agent/companies/:id', authed, (req, res) => res.json({ removed: company.remove(req.params.id) }));

// ── Jobs ────────────────────────────────────────────────────────────────────────────────
app.get('/v1/agent/jobs', authed, (req, res) => {
  /* Same rule as sessions: the owner's console sees the owner's browser working, whoever dispatched
     it. Without this, "watch what it is doing" opened a page that said nothing was happening. */
  const list = req.client.console ? jobs.listAll() : jobs.listFor(req.client.owner);
  /* And whether each one is actually WAITING for the session rather than working in it — a control
     room that cannot tell those apart shows a queue of things that all look busy. */
  res.json({
    jobs: list.map((j) => { const place = queuePosition(j.id); return place ? { ...j, queued: true, position: place } : j; }),
    history: jobs.loadHistory(20),
  });
});

app.post('/v1/agent/jobs', authed, async (req, res) => {
  const { goal, companyId, sessionId, leadflow, role, ownOrigin, unattended, autoApprove, maxSteps, maxPages } = req.body || {};

  /*
   * WHERE THE LEADS GO.
   *
   * Handed in per conversation rather than configured once, because it carries a token scoped to
   * ONE search on the other side — that is the whole point of the design, and storing it would
   * turn a credential that expires in hours into one that sits in a settings file.
   *
   * Validated here so a bad destination fails before the browser does forty minutes of work.
   */
  let sink = null;
  if (leadflow) {
    try { sink = makeSink({ api: leadflow.api, searchId: leadflow.searchId, token: leadflow.token }); }
    catch (e) { return res.status(400).json({ error: `that lead destination is not usable: ${e.message}` }); }
  }

  /*
   * THE CONVERSATION SIDE, on its own token.
   *
   * Separate from the lead sink because it outlives it: replies come days after the search that
   * found them, and a credential scoped to that search would expire exactly when it starts being
   * useful. It also arrives on its own — opening the Browser tab to check for answers hands over a
   * conversation token and no search at all.
   */
  let convo = null;
  const social = req.body?.social;
  if (social && social.api && social.token) {
    try { convo = makeConversation({ api: social.api, token: social.token }); }
    catch (e) { return res.status(400).json({ error: `that conversation endpoint is not usable: ${e.message}` }); }
  }
  if (!goal || !String(goal).trim()) return res.status(400).json({ error: 'say what the agent should do' });

  /*
   * THE CLUSTER NEVER RUNS A GATED SURFACE (Principle 6). Refused BEFORE a model is touched and
   * before a session is claimed, because the whole cost of getting this wrong was paid downstream:
   * the run "succeeded", reported that it had no access to the property, and that was filed as
   * evidence about the property rather than about the browser.
   */
  try {
    const gate = await ringGate({ goal, owner: req.client.owner, owners: ringOwners(req) });
    if (gate.blocked) {
      log.warn(`[ring] refusing a cluster job for ${gate.surface}: ${gate.why}`);
      return res.status(409).json({ error: gate.why, needsDevice: true, surface: gate.surface, reason: gate.reason, device: gate.device });
    }
  } catch (e) { log.warn(`[ring] gate could not decide (${e.message}) — letting the job run`); }

  // Sent by a tool on its own (Master, Research, ...) = background work; one the owner pressed Approve on is theirs.
  const cfg = unattended && !autoApprove ? settingsStore.readAuto() : settingsStore.read();
  if (llm.whyNoModel(cfg)) return res.status(409).json({ error: llm.whyNoModel(cfg), noModel: true });

  /*
   * PRE-AUTHORISED BY THE CALLER. A job the owner explicitly TRIGGERED — pressing "Create Facebook
   * Page" in Herald — is already approved by that press; making its acts wait in the queue for a
   * SECOND approval is redundant, and parking there is what let the session idle-close before the
   * owner clicked again. So a caller may pass autoApprove:true to run this ONE job with autoAct on,
   * without touching the global setting (posts the loop composes on its own still go through the
   * queue). Per-job only — the stored default is unchanged.
   */
  const runCfg = autoApprove ? { ...cfg, autoAct: true } : cfg;

  /*
   * The job runs in the session the person is WATCHING. That is the whole point of doing this in a
   * visible browser: when the agent hits a checkpoint the human is already looking at it and can
   * click through, and the agent carries on in the same logged-in context.
   */
  let session;
  try { session = pool.get(sessionId); } catch { session = null; }
  if (!session || session.owner !== req.client.owner) {
    return res.status(409).json({ error: 'open a browser session first — the agent works in the one you are watching' });
  }
  /*
   * One live conversation per session: two agents driving the same browser would fight over the
   * same page, and the second one's first click would land on whatever the first just opened. That
   * rule stands — what changed is the answer to the second caller. It used to be a 409, which for a
   * connected organ is a dead end: it cannot see the holding job (a key sees only its own work), so
   * it cannot stop it, and it has nothing to do but fail. Four approved Herald replies sat unsent
   * for a day that way. Now the job is ACCEPTED and started when the session frees.
   */
  const free = sessionFree(session);
  if (free.release) { try { await jobs.stop(jobs.get(free.release)); } catch { /* already gone */ } }

  const job = jobs.create({
    owner: req.client.owner, goal: String(goal).trim().slice(0, 4000),
    companyId: companyId || null, profile: session.profile || null, sessionId,
    /* Clamped, because a budget is a promise about cost and a caller must not be able to ask for
       an unbounded walk by typing a big number. Omitted means the instance default, as before. */
    maxSteps: Math.min(300, Math.max(0, Math.round(Number(maxSteps) || 0))),
    maxPages: Math.min(200, Math.max(0, Math.round(Number(maxPages) || 0))),
  });
  /* The session is claimed WHEN THE JOB ACTUALLY STARTS — see the launch below. Claiming it here
     would take it from the walk still running in it, which is the one thing the queue exists to
     prevent: the second caller would own the session while the first was still clicking in it. */
  job.sink = sink ? { label: sink.label, searchId: sink.searchId } : null;
  job.role = roles.canonical(role);

  /*
   * MOVING BETWEEN LOGINS MID-JOB.
   *
   * "Search LinkedIn" is a different account from the Facebook one, and the agent has to be able to
   * go there. Reuse first: a profile that already has a session IS that login, and opening a second
   * context for the same profile would fight over the same Chromium profile directory.
   *
   * `takeover` matters here. There are only a couple of contexts to go around, and without it the
   * second switch fails on the concurrency limit rather than doing the obvious thing — the person
   * asked for LinkedIn, so close what is idle and open LinkedIn.
   */
  const switchProfile = async (name) => {
    const wanted = profiles.safeName(name);
    const leaving = (() => { try { return pool.get(job.sessionId); } catch { return null; } })();

    const existing = pool.listFor(req.client.owner).find((x) => x.profile === wanted);
    let s;
    if (existing) {
      s = pool.get(existing.sessionId);
    } else {
      const opened = await pool.createSession({
        owner: req.client.owner, maxConcurrent: req.client.maxConcurrent,
        profile: wanted, takeover: true,
      });
      s = pool.get(opened.sessionId);
    }
    s.job = job.id;

    /*
     * Let go of a THROWAWAY it has walked away from. There are two browser contexts in total, and
     * an unnamed session — the one the panel calls "throwaway (no saved cookies)" — has nothing in
     * it worth keeping the moment the agent decides it needs a real login. Holding it means the
     * next switch fails at the cap for no reason anyone could see.
     *
     * A NAMED profile is never closed here: that is somebody's logged-in browser, and they may well
     * be about to go back to it.
     */
    if (leaving && leaving.id !== s.id && !leaving.profile) {
      await pool.close(leaving.id, 'the agent moved to a stored login').catch(() => {});
    }
    return s;
  };

  // Deliberately not awaited: the loop outlives this request by design, and the client follows it
  // over the websocket.
  /*
   * NO SEARCH? OPEN ONE.
   *
   * A conversation started from the Browser tab had nowhere to put what it found, so its leads sat
   * in a job file nobody reads — twenty-nine of them, in the run that exposed this. Anything the
   * agent finds belongs in the library regardless of which door the person came through.
   */
  const started = (async () => {
    if (sink || !convo) return sink;
    try {
      const r = await convo.openSearch(String(goal).slice(0, 200));
      const s2 = makeSink({ api: social.api.replace(/\/social$/, '/leads/browser'), searchId: r.searchId, token: r.token });
      job.sink = s2 ? { label: s2.label, searchId: s2.searchId } : null;
      jobs.step(job, 'note', `leads from this conversation go to LeadFlow search #${r.searchId}`);
      return s2;
    } catch (e) {
      jobs.step(job, 'error', `could not open a LeadFlow search — leads will stay here only: ${e.message}`);
      return null;
    }
  })();

  /*
   * THE LAUNCH, which may be now or may be when the session frees. Everything above has already
   * happened — the job exists, it has its id and its role — so a queued caller gets the same answer
   * shape it always did and polls the same way; only the start is deferred.
   */
  const launch = (useSession) => started.then((s2) => agent.run({ job, session: useSession || session, settings: runCfg, switchProfile, sink: s2 || sink, convo,
    // A caller picks a NAME. The prompt and the tool set are resolved from the registry
    // server-side, so nothing can inject instructions or hand itself a tool.
    role: roles.canonical(role),
    /* The app this job was sent to test, if it was sent to one. agent.js honours it only for a
       role that declared trustsOwnOrigin, and only on that exact origin — see ownGround(). */
    ownOrigin: ownOrigin ? String(ownOrigin) : null,
    /* Whether anyone is watching. A console conversation parks at its step limit so a person can
       say "carry on"; a job the master dispatched has nobody coming, so it concludes and hands the
       session back instead of sitting idle for half an hour with its findings unwritten. */
    unattended: !!unattended,
    log })).catch((e) => {
    log.error(`[agent] ${job.id} died: ${e.message}`);
    jobs.finish(job, 'failed', e.message);
  });

  if (free.free) {
    session.job = job.id;
    launch();
    return res.json({ jobId: job.id, ...jobs.view(job) });
  }

  /*
   * WAITING, NOT REFUSED. The queue holds the launcher; pumpQueues starts it when the session comes
   * free. 202 rather than 200 so a caller that cares can tell "queued" from "running", and the body
   * carries the position so a person can be told they are second in line instead of "it failed".
   */
  const q = queueFor(sessionId);
  if (q.length >= QUEUE_MAX) {
    jobs.finish(job, 'failed', 'the browser already has ' + q.length + ' jobs waiting on that session');
    return res.status(503).json({ error: 'the browser already has ' + q.length + ' jobs waiting on that session — try again once it has caught up', jobId: job.id });
  }
  q.push({ jobId: job.id, at: Date.now(), start: (useSession) => { useSession.job = job.id; return launch(useSession); } });
  log.info?.(`[queue] session ${sessionId}: ${job.id} is ${q.length} in line (held by ${free.heldBy} — ${free.why})`);
  return res.status(202).json({
    jobId: job.id, ...jobs.view(job),
    queued: true, position: q.length, heldBy: free.heldBy, why: free.why,
    note: 'the browser is busy — this is queued and starts on its own when the session frees',
  });
});

/*
 * THE SESSION QUEUE — one conversation at a time, and everyone else waits their turn.
 *
 * A browser session holds one conversation because two agents driving one page would fight over
 * it. That rule is right; refusing the second caller was not. Live, four approved Herald replies
 * died on "that session already has a conversation" — held by another organ's job, which Herald
 * could not even see, let alone stop. Now the second job is accepted and started when the session
 * frees, which is what every caller wanted the 409 to mean.
 *
 * Polled rather than event-driven ON PURPOSE: a job can end through finish, stop, an error, an
 * abort or a process that simply moved on, and a queue that hooks four of those five is a queue
 * that strands work on the fifth.
 */
const QUEUE_MAX = 20;
const QUEUE_TTL_MS = 60 * 60 * 1000;   // nobody wants a reply that has waited an hour
const sessionQueues = new Map();       // sessionId -> [{ jobId, at, start }]

function queueFor(sessionId) {
  if (!sessionQueues.has(sessionId)) sessionQueues.set(sessionId, []);
  return sessionQueues.get(sessionId);
}

/** Where this job stands in its session's line, 1-based. 0 means it is not waiting. */
function queuePosition(jobId) {
  for (const q of sessionQueues.values()) {
    const i = q.findIndex((x) => x.jobId === jobId);
    if (i >= 0) return i + 1;
  }
  return 0;
}

/*
 * Is this session free for the next job, and may we take it?
 *   running  → no. A live walk is never interrupted for something queued behind it.
 *   idle     → yes, and the parked conversation is closed — idle means finished and waiting for a
 *              "carry on" that nobody typed. Unless it owes a decision: a pending act is the
 *              owner's to answer and is never discarded to make room.
 *   over     → yes.
 */
function sessionFree(session) {
  const held = session && session.job && jobs.get(session.job);
  if (!held || jobs.isOver(held)) return { free: true };
  const pending = (held.proposals || []).some((p) => p && p.state === 'pending');
  if (held.status === 'idle' && !pending) return { free: true, release: held.id };
  return { free: false, heldBy: held.id, why: pending ? 'it is waiting for your decision on an act' : 'a walk is running in it' };
}

/** Start whatever is next in line on any session that has come free. Safe to call often. */
async function pumpQueues(log = console) {
  for (const [sessionId, q] of sessionQueues) {
    if (!q.length) { sessionQueues.delete(sessionId); continue; }
    /* A caller that gave up is not kept alive by us. */
    while (q.length && Date.now() - q[0].at > QUEUE_TTL_MS) {
      const dead = q.shift();
      try { const j = jobs.get(dead.jobId); if (j) jobs.finish(j, 'failed', 'waited over an hour for the browser and gave up'); } catch { /* gone */ }
    }
    if (!q.length) continue;
    let session = null;
    try { session = pool.get(sessionId); } catch { session = null; }
    if (!session) {
      /* The session it was queued on is gone; nothing can run there. Say so on each job. */
      for (const x of q.splice(0)) {
        try { const j = jobs.get(x.jobId); if (j) jobs.finish(j, 'failed', 'the browser session it was waiting for was closed'); } catch { /* gone */ }
      }
      continue;
    }
    const state = sessionFree(session);
    if (!state.free) continue;
    if (state.release) { try { await jobs.stop(jobs.get(state.release)); } catch { /* already gone */ } }
    const next = q.shift();
    try {
      log.info?.(`[queue] session ${sessionId}: starting ${next.jobId} (${q.length} still waiting)`);
      await next.start(session);
    } catch (e) {
      log.error?.(`[queue] ${next.jobId} failed to start: ${e.message}`);
      try { const j = jobs.get(next.jobId); if (j) jobs.finish(j, 'failed', e.message); } catch { /* gone */ }
    }
  }
}
setInterval(() => { pumpQueues().catch(() => {}); }, 5000).unref?.();
const myJob = (req) => {
  const j = jobs.get(req.params.id);
  if (!j || j.owner !== req.client.owner) throw Object.assign(new Error('no such job'), { status: 404 });
  return j;
};

app.get('/v1/agent/jobs/:id', authed, (req, res) => {
  try {
    const j = myJob(req);
    const place = queuePosition(j.id);
    /* A caller polling a queued job must not read it as 'running and doing nothing'. */
    res.json({ ...jobs.view(j), ...(place ? { queued: true, position: place } : {}) });
  } catch (e) { fail(res, e); }
});

/* Talking to it while it works. Queued rather than injected mid-action: an agent halfway through
   typing should finish the keystroke and then read the note. */
app.post('/v1/agent/jobs/:id/say', authed, (req, res) => {
  try {
    const j = myJob(req);
    // Idle is exactly when you most want to say something: it has reported and is waiting.
    if (jobs.isOver(j)) return res.status(409).json({ error: `that conversation is ${j.status} — start a new one` });
    res.json(jobs.say(j, String(req.body?.text || '')));
  } catch (e) { fail(res, e); }
});

/* The approval. `edit` rewrites the text before it is sent, which is the normal case — the agent
   gets the person right and the wording nearly right. */
app.post('/v1/agent/jobs/:id/proposals/:pid', authed, (req, res) => {
  try {
    const j = myJob(req);
    const decision = req.body?.approve ? 'approved' : 'skipped';
    const p = jobs.decide(j, req.params.pid, decision, req.body?.edit);
    if (!p) return res.status(404).json({ error: 'no such proposal' });
    audit(req, 'act.' + decision, { target: `${req.params.id}/${req.params.pid}`, detail: { kind: p.kind, edited: !!req.body?.edit } });
    res.json(p);
  } catch (e) { fail(res, e); }
});

app.post('/v1/agent/jobs/:id/stop', authed, (req, res) => {
  try { res.json(jobs.view(jobs.stop(myJob(req)))); } catch (e) { fail(res, e); }
});

/*
 * WHAT THE AGENT HAS LEARNED ABOUT THE OWNER.
 *
 * Readable and deletable, deliberately. This is a profile of a person, built from their own
 * accounts — the only version of that worth building is one they can read back and correct. It is
 * also the thing that makes a reply sound like them rather than like software, so it is worth
 * showing off rather than hiding in a file.
 */
app.get('/v1/agent/me', authed, (_req, res) => res.json(me.summary()));

app.put('/v1/agent/me', authed, (req, res) => {
  const cur = me.read();
  const next = { ...cur };
  if (typeof req.body?.name === 'string') next.name = req.body.name.trim().slice(0, 200);
  if (typeof req.body?.style === 'string') next.style = req.body.style.trim().slice(0, 2000);
  if (req.body?.facts && typeof req.body.facts === 'object') next.facts = req.body.facts;
  // Editing a sample would defeat the point — they are evidence of how someone writes. Removing one
  // is different, and is the whole reason this is editable at all.
  if (Array.isArray(req.body?.samples)) next.samples = req.body.samples.slice(0, 40);
  me.save(next);
  res.json(me.summary());
});

app.delete('/v1/agent/me', authed, (_req, res) => { me.forget(); res.json(me.summary()); });

/* The leads are the product, and a list trapped in a browser tab is not a deliverable. */
app.get('/v1/agent/jobs/:id/leads.csv', authed, (req, res) => {
  try {
    const j = myJob(req);
    const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
    const rows = [['found', 'name', 'why', 'quote', 'contact', 'url'].join(',')]
      .concat(j.leads.map((l) => [l.at, l.name, l.why, l.quote, l.contact, l.url].map(esc).join(',')));
    res.type('text/csv').attachment(`leads-${j.id}.csv`).send(rows.join(String.fromCharCode(10)));
  } catch (e) { fail(res, e); }
});

/*
 * THE EXIT. Owned by whoever runs this, not by the platform underneath it.
 *
 * Everything here is gated on the console account rather than an API key: connecting a tailnet is
 * an act of the owner, and an auth key is a credential that should never travel in a script's
 * config.
 */
app.get('/v1/tailscale/status', authed, async (_req, res) => {
  try { res.json(await tailscale.status()); }
  catch (e) { fail(res, e); }
});

app.post('/v1/tailscale/up', authed, async (req, res) => {
  try {
    const out = await tailscale.up({ authKey: req.body && req.body.authKey ? String(req.body.authKey).trim() : null, log });
    // The key is used and forgotten — it is never written to the profile or echoed back.
    res.json(out);
  } catch (e) { fail(res, e); }
});

app.post('/v1/tailscale/exit-node', authed, async (req, res) => {
  try { res.json(await tailscale.setExitNode(req.body && req.body.node)); }
  catch (e) { fail(res, e); }
});

app.post('/v1/tailscale/down', authed, async (_req, res) => {
  try { res.json(await tailscale.down()); }
  catch (e) { fail(res, e); }
});

/** The page as text — what an extraction step reads, once there is one. */
/*
 * A DOM PROBE, so a sweep that returns nothing can be told apart from a page that changed shape.
 * It reports how each of the extractor's routes fares against the LIVE markup and hands back a
 * sample of the nodes that look like posts — which is the only way to fix a selector that a
 * synthetic test cannot, because it is the real site that moved.
 */
app.get('/v1/sessions/:id/probe', async (req, res) => {
  try {
    const s = mine(req);
    const out = await s.page.evaluate(() => {
      const r = { url: location.href, chars: (document.body?.innerText || '').length };
      const RE = /urn:li:activity:(\d+)/;
      // how many elements carry the urn, by route
      r.byAttrSelector = document.querySelectorAll('[data-urn],[data-id],[data-entity-urn],[data-chameleon-result-urn],[data-activity-urn]').length;
      let scan = 0, href = 0;
      for (const el of Array.from(document.querySelectorAll('*'))) {
        const a = el.attributes; if (!a) continue;
        for (let i = 0; i < a.length; i++) { if (RE.test(a[i].value || '')) { scan++; break; } }
      }
      r.anyAttrHasUrn = scan;
      href = document.querySelectorAll('a[href*="urn:li:activity:"]').length;
      r.hrefHasUrn = href;
      // the attribute NAMES actually present on likely post containers, and a sample of one
      const long = Array.from(document.querySelectorAll('div,article,li,section'))
        .filter((e) => (e.innerText || '').trim().length > 120)
        .sort((a, b) => (b.innerText.length - a.innerText.length));
      r.longNodeCount = long.length;
      const sample = long.slice(0, 3).map((e) => ({
        tag: e.tagName.toLowerCase(),
        attrs: Array.from(e.attributes).map((x) => x.name + '=' + String(x.value).slice(0, 80)),
        cls: (e.className || '').toString().slice(0, 200),
        html: e.outerHTML.slice(0, 900),
      }));
      r.sample = sample;
      // any data-* attribute anywhere whose NAME contains 'urn' or 'activity'
      const names = new Set();
      for (const el of Array.from(document.querySelectorAll('*')).slice(0, 4000)) {
        for (const a of Array.from(el.attributes || [])) {
          if (/urn|activity|chameleon|entity/i.test(a.name)) names.add(a.name);
        }
      }
      r.urnishAttrNames = Array.from(names).slice(0, 40);

      // The href patterns present, bucketed — the post permalink shape shows up here if it exists.
      const hrefs = {};
      for (const a of Array.from(document.querySelectorAll('a[href]')).slice(0, 800)) {
        const h = a.getAttribute('href') || '';
        const key = h.replace(/[0-9]+/g, 'N').replace(/\?.*$/, '').slice(0, 60);
        hrefs[key] = (hrefs[key] || 0) + 1;
      }
      r.hrefShapes = Object.entries(hrefs).sort((a, b) => b[1] - a[1]).slice(0, 25);

      // ACTUAL posts: a container holding an author link (/in/ or /company/) and real body text.
      const authorLinks = Array.from(document.querySelectorAll('a[href*="/in/"], a[href*="/company/"]'));
      const seen = new Set(); const posts = [];
      for (const a of authorLinks) {
        let node = a;
        for (let i = 0; i < 12 && node.parentElement; i++) {
          if ((node.innerText || '').trim().length > 200) break;
          node = node.parentElement;
        }
        if (seen.has(node)) continue; seen.add(node);
        posts.push(node);
      }
      r.postishCount = posts.length;

      // The per-post container: walk the feed list's children directly. This is the selector the
      // extractor actually needs, rather than a heuristic that overshoots to the whole feed.
      const feedRoot = document.querySelector('[data-testid="mainFeed"], [data-finite-scroll-hotkey-context], main [role="list"]');
      r.feedRootFound = !!feedRoot;
      if (feedRoot) {
        const kids = Array.from(feedRoot.children).filter((k) => (k.innerText || '').trim().length > 40);
        r.feedChildCount = kids.length;
        r.feedChildren = kids.slice(0, 3).map((k) => ({
          tag: k.tagName.toLowerCase(),
          attrs: Array.from(k.attributes).map((x) => x.name + '=' + String(x.value).slice(0, 70)),
          text: (k.innerText || '').replace(/\s+/g, ' ').slice(0, 220),
          authorLinks: Array.from(k.querySelectorAll('a[href*="/in/"], a[href*="/company/"]')).slice(0, 3).map((a) => a.getAttribute('href').slice(0, 60)),
          allLinks: Array.from(k.querySelectorAll('a[href]')).map((a) => a.getAttribute('href').slice(0, 70)).filter((h) => /update|posts|activity|feed\/update/.test(h)).slice(0, 5),
        }));
      }
      r.postSamples = posts.slice(0, 2).map((e) => ({
        tag: e.tagName.toLowerCase(),
        attrs: Array.from(e.attributes).map((x) => x.name + '=' + String(x.value).slice(0, 60)),
        textHead: (e.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
        links: Array.from(e.querySelectorAll('a[href]')).slice(0, 8).map((x) => x.getAttribute('href').slice(0, 80)),
        times: Array.from(e.querySelectorAll('time')).map((t) => (t.getAttribute('datetime') || '') + '|' + (t.innerText || '').slice(0, 20)),
        html: e.outerHTML.slice(0, 1400),
      }));
      return r;
    });
    res.json(out);
  } catch (e) { fail(res, e); }
});

const { readPart } = require('./readPart');   // a page in parts, and what it folds away

app.get('/v1/sessions/:id/content', async (req, res) => {
  try {
    const s = mine(req);
    /* links=1: also the links and the heading (replays turn a page into a row with them; the /mcp answer leaves them out) */
    const linked = req.query.links === '1';
    if (s.ring) { const part = readPart(await sessionRing.content(s), req.query); return res.json(linked && !part.notice ? { ...part, ...(await sessionRing.links(s)) } : part); }
    const facts = linked ? await s.page.evaluate(require('./ringPage').LINKS_JS).catch(() => ({ links: [], h1: '' })) : {};
    const content = await s.page.evaluate(require('./ringPage').PAGE_TEXT_JS);
    res.json({ ...readPart({ url: s.page.url(), title: await s.page.title().catch(() => ''), content }, req.query), ...facts });
  } catch (e) { fail(res, e); }
});

app.get('/v1/sessions/:id/screenshot', async (req, res) => {
  try {
    const s = mine(req);
    if (s.ring) { const shot = await sessionRing.screenshot(s); return res.type(shot.type).send(shot.data); }
    const buf = await s.page.screenshot({ type: 'jpeg', quality: 80 });
    res.type('jpeg').send(buf);
  } catch (e) { fail(res, e); }
});

// ── Lifecycle ───────────────────────────────────────────────────────────────────────────
const server = app.listen(PORT, '0.0.0.0', () => {
  log.info(`listening on ${PORT} · ${keys.size} key(s) · max ${LIMITS.maxContexts} sessions`);
  // An exit that disappears on restart is worse than no exit: a profile routed through the tailnet
  // would quietly point at a dead port, or fall back to the address it was configured to avoid.
  tailscale.resumeIfConfigured(log).catch(() => {});
  if (!keys.size) log.warn('API_KEYS is not set — every request will be refused until it is');
  // Resume any automation run a restart interrupted — a deploy mid-run must not strand it. Delayed a
  // beat so settings/pool are warm; fire-and-forget, so it never blocks startup.
  setTimeout(() => {
    try {
      const owner = consoleOwner(); if (!owner) return;
      const n = workflows.recoverRuns({ runAgent: makeRunAgent({ owner, maxConcurrent: 2, background: true }), runRecon: makeRunRecon(), runVerify: makeRunVerify({ owner, maxConcurrent: 2 }), runFetch: makeRunFetch({ owner, maxConcurrent: 2 }), persist: workflows.persistRun, log });
      if (n) log.info(`[workflow] found ${n} interrupted run(s) to resume`);
    } catch (e) { log.error(`[workflow] recovery failed: ${(e && e.message) || e}`); }
    try { const n = recorder.adopt(); if (n) log.info(`[recorder] closed ${n} recording(s) a restart left open (playable partials)`); } catch (e) { log.warn(`[recorder] adopt: ${e.message}`); }
    recorder.reconcile().then((n) => { if (n) log.info(`[recorder] closed ${n} recording(s) whose pod is gone`); }).catch(() => {});
    if (recorder.deps.remote && recorder.deps.remote.available()) recorder.deps.remote.sweep(new Set(recorder.list().map((r) => r.id))).catch(() => {});
    try { const n = resumeOperatorJobs(); if (n) log.info(`[operator] resumed ${n} interrupted job(s)`); }
    catch (e) { log.error(`[operator] recovery failed: ${(e && e.message) || e}`); }
  }, 5000);
});

/*
 * A browser does not survive SIGTERM on its own, and an orphaned Chromium keeps a node's memory
 * until something kills it. Close the sessions, then the browser, then go.
 */
const bye = async (sig) => {
  log.info(`${sig} — closing sessions`);
  server.close();
  await pool.shutdown();
  process.exit(0);
};
/*
 * THE LIVE VIEW. Screencast frames out, real input events in — the difference between looking at a
 * picture of a browser and using one.
 */
/*
 * WHO IS AT THE SOCKET DOOR. The cookie is the PERSON who owns this browser, signed in to their own
 * console; a key is a program. The distinction matters for what they may WATCH: an organ's walk is
 * owned by the key's owner, and without this flag the owner pressed Watch on her own running job
 * and got a refused socket and a black viewport, while Herald over REST showed it progressing.
 * The REST door has carried `console: true` since v194; the sockets are the same door.
 */
const wsAuth = (req, url) => {
  const who = accounts.verifyToken(accounts.readCookie(req));
  if (who) return { owner: who.username, console: true };
  const k = url.searchParams.get('key');
  const found = k && keys.get(k);
  return found && found.scope !== 'node' ? { owner: found.owner } : null;   // a machine never watches or drives
};

/* The agent's own socket. Separate path, same door. */
require('./agent-ws').attach({ server, logger: log, authorize: wsAuth });

require('./live').attach({
  server,
  pool,
  logger: log,
  authorize: (req, url) => {
    // Same two doors as the REST API: the owner's cookie, or a key for a program. The cookie is the
    // console, and the console may watch any session in this browser — see wsAuth above.
    const who = accounts.verifyToken(accounts.readCookie(req));
    if (who) return { owner: who.username, console: true };
    const k = url.searchParams.get('key');
    const found = k && keys.get(k);
    return found && found.scope !== 'node' ? { owner: found.owner } : null;   // a machine never watches the screen
  },
});

process.on('SIGTERM', () => bye('SIGTERM'));
process.on('SIGINT', () => bye('SIGINT'));

module.exports = { app, pool };
