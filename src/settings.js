/**
 * settings.js — the console's own settings, kept off the platform.
 *
 * One file, on the same volume as the browser profiles, for the same reason they are there: this
 * image is meant to be liftable to anyone's cluster, so nothing it needs may live in the platform's
 * secret store. A restart, a redeploy or a move to another cluster keeps whatever was configured.
 *
 * THE API KEY NEVER COMES BACK OUT. Everything else round-trips to the UI so it can be edited; the
 * key is answered as "set" or "not set" with the last four characters, which is enough to recognise
 * which key it is and useless to anyone reading it over a shoulder.
 */

const fs = require('fs');
const path = require('path');
const { providerForUrl } = require('./llm-providers');

const FILE = path.join(process.env.PROFILE_DIR || '/profiles', 'settings.json');

const DEFAULTS = {
  /*
   * Ollama's hosted service. Pointing this at a self-hosted Ollama works too — same API — which is
   * why it is a field rather than a constant: the whole design goal here is that the browser and
   * the model it uses are both the owner's choice, not the platform's.
   */
  llmHost: 'https://ollama.com',
  llmModel: 'gpt-oss:120b',
  /* NO MODEL ON THIS HUB (owner 2026-12-30: "only provider is the claude connector"). On, read() reports no model, so
     every path that needs one refuses at once instead of calling a provider; the model and keys saved here are kept. */
  llmOff: false,
  /* WHAT THE MODEL MAY WORK ON. Off (the default, owner 2026-12-31) = only what a person asks for: the chat, a job or an
     automation they start. Schedules, the judge, the collector, the nightly check and jobs another tool sends by itself
     then find no model (readAuto). From 2026-11-10 to 12-30 the Master sent ~165 of those a day (keyword research,
     pictures for pages) without anyone having switched them on; now the owner's own key would pay for them. */
  llmBackground: false,
  /* THE OTHER PROVIDERS' KEYS. llmHost/llmKey/llmKeys/llmModel are the provider in use; the ones used before wait here
     by provider, so a switch back needs no typing and a key is never sent to another provider than its own. */
  llmAccounts: {},
  /* A SECOND account, used only when the first is out of allowance for the period. One key meant
     one weekly limit took the browser, the builder and the master down together. */
  llmKeys: '',
  /* The model WE trained, served beside the teacher. Off until a person turns it on; the
     host is the Ollama sidecar in this pod, the model a tag `ollama create` made. */
  studentHost: 'http://127.0.0.1:11434',
  studentModel: '',
  studentMode: 'off',        // off | shadow | canary | primary
  studentShare: 10,          // canary: share of jobs the student drives, in percent
  /* THE MODEL MAP (platforms.js, autopilot.js): one served tag per scope - base, a platform, a
     role - filled in by promotion. Autopilot picks the most specific tag that has earned its
     stage; off, the mode above applies to the most specific tag there is. */
  studentModels: {},
  autopilot: true,
  /* WHERE ROUNDS RUN. One flow at a time, chosen by a person: the laptops that offered, or a
     card rented per round and destroyed after it. The key never leaves the server. */
  trainOn: 'laptop',         // laptop | gpu
  /* How long a laptop round may run. Three hours proves the chain the same afternoon; twelve
     is a night. The slice a round draws follows from it (about 110 turns an hour, seen thrice). */
  trainHours: 12,            // 3 | 6 | 12 | 24 - the length of one BATCH
  /* HOW THE MACHINES ARE USED, every machine on one batch of one scope, the shares merged:
       time  the round length is the batch's - two machines each run half of it, done in half the time
       work  every machine runs the full round length on its own share - twice the turns in the time */
  trainShare: 'time',
  /* A shadow trial for a round refused on score alone - off: refused is discarded (the owner's rule). */
  trialInShadow: false,
  /* Modal (a GPU node the hub starts by itself): the owner's token, the GPU, and whether the hub
     keeps a node up whenever there is something to learn. */
  modalTokenId: '',
  modalTokenSecret: '',
  modalGpu: 'T4',
  modalAuto: false,
  gpuProvider: 'runpod',
  gpuKey: '',
  gpuOwner: '',              // who saved the key - the rented machine reports as their device
  gpuHub: '',                // this cluster's public address, as the machine must reach it
  publicUrl: '',             // the address the outside reaches this browser at, remembered from the front door (publicAddress.js)
  gpuType: 'NVIDIA GeForce RTX 4090',
  gpuCloud: 'COMMUNITY',     // COMMUNITY (cheaper) | SECURE
  gpuMaxHours: 2,            // the hard stop, whatever the round says
  llmKey: null,
  /*
   * WHETHER THE AGENT MAY ACT WITHOUT ASKING.
   *
   * Off, and it stays off unless someone deliberately changes it. Reading a page is reversible;
   * joining a group, commenting, messaging and following are not — they happen under the owner's
   * real name, on their real account, and there is no undo that unsends a notification. Facebook
   * also restricts accounts for exactly this pattern, and a wrong comment posted forty times is
   * how that happens.
   */
  autoAct: false,
  /*
   * ROUTE EVERYTHING THROUGH THE TAILNET when one is connected with an exit node.
   *
   * On, because a datacentre address is never what anybody wants and needing to remember it per
   * login means one day forgetting. A profile can still opt out; it just has to say so rather than
   * getting it by omission.
   */
  routeThroughTailnet: true,

  /* How long the agent may work before it has to stop and report. A runaway loop on someone's real
     account is the failure that matters, so there is always a ceiling. */
  maxSteps: 120,

  /*
   * ONE BROWSER FOR EVERYTHING.
   *
   * A "login" is a Chromium profile — one cookie jar. Separate profiles per site earn their keep
   * only when you need a distinct identity (a second account, a different exit country). For one
   * person using their own accounts, they were pure friction: the picker was a "what to open next"
   * control that drifted from the running session, so choosing LinkedIn while a Facebook session
   * ran read as "I chose LinkedIn and it went to Facebook".
   *
   * On, there is a single browser signed into every site, you navigate rather than switch, and the
   * agent is always signed in — which also removes its "switched to the wrong login" failure. The
   * jar is `browserProfile`; it is whichever one already holds the logins, presented simply as
   * "Browser".
   */
  singleBrowser: true,
  browserProfile: 'facebook',
  /*
   * WHICH GOOGLE ACCOUNT OWNS THE PROPERTY. A profile holding two Google accounts lands on an
   * account chooser, which is served from accounts.google.com and so reads as "signed out" — that is
   * how a signed-in profile produced a 31-minute stall and a "no access" verdict on Search Console.
   * Empty on purpose: a flow must never pick a Google account for the owner, because the wrong one
   * reads someone else's console and files the numbers as ours. Unset means report and stop.
   */
  googleAccountEmail: '',
  /*
   * THE SCREEN DATASET (screenSet.js, 2026-12-05). Off until the owner points it at their screens app: every page
   * read is then kept (blurred, controls boxed) for training a model that finds controls by sight. The key is the
   * app's ingest key and, like the other keys here, never comes back out.
   */
  screenSetOn: false,
  screenSetUrl: '',
  screenSetKey: null,
  screenSetEverySec: 20,
  screenSetSkipHosts: '',
  /* THE NIGHTLY WALK (owner 2026-12-06: "add a daily walk at night"): every night from this hour (Europe/Warsaw) one
     collection walk over all platforms; the date of the last one is kept so a restart never walks twice a night. */
  screenSetWalkNightly: true,
  screenSetWalkHour: 3,
  screenSetWalkLast: '',
};

function readRaw() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
  catch { return { ...DEFAULTS }; }
}

function read() {
  const s = readRaw();
  return s.llmOff ? { ...s, llmModel: '' } : s;
}

/** The settings for work nobody asked for just now: no model when the owner keeps it for their own requests. */
function readAuto() {
  const s = read();
  return s.llmBackground === true ? s : { ...s, llmModel: '', keptForOwner: !!s.llmModel };
}

/** One name per provider, whatever form its address has; an address we do not know is its own name. */
const accountId = (host) => { const p = providerForUrl(host); return p ? p.id : String(host || '').replace(/\/+$/, ''); };
/** The address as we store it: a known provider always the one of the table. */
function canonicalHost(host) {
  const p = providerForUrl(host);
  if (!p) return String(host).trim().replace(/\/+$/, '');
  return p.dialect === 'ollama' ? 'https://ollama.com' : p.baseUrl;
}
/** The key saved for this address, or null. Never the key of another provider. */
function keyFor(host) {
  const s = readRaw();
  if (!host || accountId(host) === accountId(s.llmHost)) return s.llmKey || null;
  return ((s.llmAccounts || {})[accountId(host)] || {}).key || null;
}
/** Every saved model key, for the mask that keeps them out of what a model reads. */
function allKeys() {
  const s = readRaw();
  return [s, ...Object.values(s.llmAccounts || {}).map((a) => ({ llmKey: a.key, llmKeys: a.keys }))]
    .flatMap((a) => [a.llmKey, ...String(a.llmKeys || '').split(',')]).map((k) => String(k || '').trim()).filter(Boolean);
}

function write(input = {}) {
  const cur = readRaw();
  const out = { ...cur };
  if (typeof input.llmHost === 'string' && /^https?:\/\/[^\s]+$/.test(input.llmHost.trim())) {
    const host = canonicalHost(input.llmHost.trim()); const from = accountId(cur.llmHost); const to = accountId(host);
    out.llmHost = host;
    if (from !== to) {
      const { [to]: next = {}, ...rest } = cur.llmAccounts || {};
      out.llmAccounts = cur.llmKey || cur.llmKeys ? { ...rest, [from]: { host: cur.llmHost, key: cur.llmKey, keys: cur.llmKeys, model: cur.llmModel } } : rest;
      out.llmKey = next.key || null; out.llmKeys = next.keys || '';
      // Between two Ollama servers a model name can be the same; at another provider it never is.
      const ollamaLike = (h) => { const p = providerForUrl(h); return !p || p.dialect === 'ollama'; };
      out.llmModel = next.model || (ollamaLike(host) && ollamaLike(cur.llmHost) ? cur.llmModel : '');
    }
  }
  if (typeof input.llmModel === 'string' && input.llmModel.trim()) out.llmModel = input.llmModel.trim().slice(0, 120);
  if (typeof input.llmOff === 'boolean') out.llmOff = input.llmOff;
  if (typeof input.llmBackground === 'boolean') out.llmBackground = input.llmBackground;
  if (typeof input.llmKeys === 'string') out.llmKeys = input.llmKeys.trim().slice(0, 2000);
  if (typeof input.studentHost === 'string' && /^https?:\/\/[^\s]+$/.test(input.studentHost.trim())) out.studentHost = input.studentHost.trim().replace(/\/+$/, '');
  if (typeof input.studentModel === 'string') out.studentModel = input.studentModel.trim().slice(0, 120);
  if (['off', 'shadow', 'canary', 'primary'].includes(input.studentMode)) out.studentMode = input.studentMode;
  if (Number.isFinite(Number(input.studentShare))) out.studentShare = Math.max(1, Math.min(100, Math.round(Number(input.studentShare))));
  if (input.studentModels && typeof input.studentModels === 'object' && !Array.isArray(input.studentModels)) {
    out.studentModels = Object.fromEntries(Object.entries(input.studentModels)
      .filter(([k, v]) => typeof v === 'string' && v.trim() && /^(base|platform:[a-z0-9-]+|role:[a-z0-9._-]+)$/.test(String(k)))
      .map(([k, v]) => [String(k), v.trim().slice(0, 120)]));
  }
  if (typeof input.autopilot === 'boolean') out.autopilot = input.autopilot;
  if (['laptop', 'gpu'].includes(input.trainOn)) out.trainOn = input.trainOn;
  if ([3, 6, 12, 24].includes(Number(input.trainHours))) out.trainHours = Number(input.trainHours);
  if (['time', 'work'].includes(input.trainShare)) out.trainShare = input.trainShare;
  if (typeof input.trialInShadow === 'boolean') out.trialInShadow = input.trialInShadow;
  if (typeof input.modalTokenId === 'string') out.modalTokenId = input.modalTokenId.trim().slice(0, 120);
  if (typeof input.modalTokenSecret === 'string') out.modalTokenSecret = input.modalTokenSecret.trim().slice(0, 200);
  if (['T4', 'L4', 'A10G', 'A100'].includes(input.modalGpu)) out.modalGpu = input.modalGpu;
  if (typeof input.modalAuto === 'boolean') out.modalAuto = input.modalAuto;
  if (typeof input.gpuKey === 'string') out.gpuKey = input.gpuKey.trim().slice(0, 200);
  if (typeof input.gpuOwner === 'string') out.gpuOwner = input.gpuOwner.trim().slice(0, 120);
  if (typeof input.gpuHub === 'string' && /^https?:\/\/[^\s]+$/.test(input.gpuHub.trim())) out.gpuHub = input.gpuHub.trim().replace(/\/+$/, '');
  if (typeof input.publicUrl === 'string' && /^https:\/\/[^\s/]+$/.test(input.publicUrl.trim())) out.publicUrl = input.publicUrl.trim();
  if (typeof input.gpuType === 'string' && input.gpuType.trim()) out.gpuType = input.gpuType.trim().slice(0, 80);
  if (['COMMUNITY', 'SECURE'].includes(input.gpuCloud)) out.gpuCloud = input.gpuCloud;
  if (Number.isFinite(Number(input.gpuMaxHours))) out.gpuMaxHours = Math.max(0.25, Math.min(12, Number(input.gpuMaxHours)));
  // An empty string means "clear it"; undefined means "leave it alone". Those are different asks and
  // collapsing them would make the key impossible to remove.
  if (input.llmKey === null || input.llmKey === '') out.llmKey = null;
  else if (typeof input.llmKey === 'string' && input.llmKey.trim()) out.llmKey = input.llmKey.trim();
  if (typeof input.llmForget === 'string' && input.llmForget) {
    if (input.llmForget === accountId(out.llmHost)) { out.llmKey = null; out.llmKeys = ''; }
    else { const { [input.llmForget]: gone, ...rest } = out.llmAccounts || {}; out.llmAccounts = rest; }
  }
  if (typeof input.autoAct === 'boolean') out.autoAct = input.autoAct;
  if (typeof input.routeThroughTailnet === 'boolean') out.routeThroughTailnet = input.routeThroughTailnet;
  if (typeof input.singleBrowser === 'boolean') out.singleBrowser = input.singleBrowser;
  if (typeof input.browserProfile === 'string' && input.browserProfile.trim()) {
    out.browserProfile = input.browserProfile.trim().replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
  }
  if (Number.isFinite(input.maxSteps)) out.maxSteps = Math.max(5, Math.min(300, Math.round(input.maxSteps)));
  if (typeof input.screenSetOn === 'boolean') out.screenSetOn = input.screenSetOn;
  if (typeof input.screenSetUrl === 'string') {
    const u = input.screenSetUrl.trim().replace(/\/+$/, '');
    if (u && !/^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(u)) throw new Error('The screens app address must be an https:// address.');
    out.screenSetUrl = u;
  }
  if (input.screenSetKey === null || input.screenSetKey === '') out.screenSetKey = null;
  else if (typeof input.screenSetKey === 'string' && input.screenSetKey.trim()) out.screenSetKey = input.screenSetKey.trim().slice(0, 200);
  if (Number.isFinite(Number(input.screenSetEverySec)) && input.screenSetEverySec !== null && input.screenSetEverySec !== '') out.screenSetEverySec = Math.max(5, Math.min(3600, Math.round(Number(input.screenSetEverySec))));
  if (typeof input.screenSetSkipHosts === 'string') out.screenSetSkipHosts = input.screenSetSkipHosts.trim().slice(0, 2000);
  if (typeof input.screenSetWalkNightly === 'boolean') out.screenSetWalkNightly = input.screenSetWalkNightly;
  if (input.screenSetWalkHour !== undefined && input.screenSetWalkHour !== null && input.screenSetWalkHour !== '' && Number.isFinite(Number(input.screenSetWalkHour))) out.screenSetWalkHour = Math.max(0, Math.min(23, Math.round(Number(input.screenSetWalkHour))));
  if (typeof input.screenSetWalkLast === 'string' && /^(\d{4}-\d{2}-\d{2})?$/.test(input.screenSetWalkLast)) out.screenSetWalkLast = input.screenSetWalkLast;

  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(out, null, 2), { mode: 0o600 });
  return out;
}

/** What the UI may see. */
function redacted() {
  const s = read(); const raw = readRaw();
  const hint = (k) => (k ? `…${String(k).slice(-4)}` : null);
  const accounts = Object.fromEntries(Object.entries({ ...raw.llmAccounts, [accountId(raw.llmHost)]: { host: raw.llmHost, key: raw.llmKey, model: raw.llmModel } })
    .map(([id, a]) => [id, { host: a.host, model: a.model || '', keySet: !!a.key, keyHint: hint(a.key) }]));
  return {
    ...s,
    llmAccounts: undefined,
    // Per provider what is saved, for the provider cards in the apps: the key only as its last characters.
    accounts, activeAccount: accountId(raw.llmHost),
    llmKey: undefined,
    /* The backups are keys too. The spread above carried them to every screen that asked. */
    llmKeys: undefined,
    gpuKey: undefined,
    screenSetKey: undefined,
    screenSetKeySet: !!s.screenSetKey,
    gpuKeySet: !!s.gpuKey,
    gpuKeyHint: s.gpuKey ? `…${String(s.gpuKey).slice(-4)}` : null,
    keySet: !!s.llmKey,
    // Whether a backup account exists — never the key itself, same rule as the first.
    keys2Set: !!(s.llmKeys && String(s.llmKeys).trim()),
    // Enough to tell two keys apart, not enough to be one.
    keyHint: s.llmKey ? `…${String(s.llmKey).slice(-4)}` : null,
    /* The backups too, so a person can tell on the screen which account is which. */
    keys2Hint: String(s.llmKeys || "").split(",").map((k) => k.trim()).filter(Boolean).map((k) => `…${k.slice(-4)}`).join(", ") || null,
  };
}

module.exports = { read, readAuto, write, redacted, keyFor, allKeys, accountId, DEFAULTS, FILE };
