/**
 * llm.js — talking to Ollama, hosted or self-hosted, and to the owner's own account at another provider.
 *
 * Ollama's own chat API rather than the OpenAI-compatible shim, because the native one is where
 * tool calling is documented and where the hosted models advertise it. The URL is a setting, so the
 * same code reaches ollama.com with a key or a box on the owner's own network without one — which
 * is the point of this whole image: the browser is theirs and so is the model.
 *
 * WHAT THIS FILE REFUSES TO DO is paper over failure. An agent that silently gets an empty response
 * looks like an agent that decided to stop, and the person watching has no way to tell those apart.
 * Every failure here comes back as a message a human can act on: no key, wrong model, out of quota.
 */

const { providerFetch, translatedProvider, failureKind, providerMessage } = require('./llm-providers');

/* The other providers (Claude, OpenAI, Featherless, ... : llm-providers.js) answer through the same two Ollama paths:
   providerFetch translates a call to their address, both ways. An Ollama address goes out as it always did. */

const NET_TIMEOUT_MS = 120000;   // a large hosted model thinking about a full page is not fast

/**
 * One turn. `messages` is the running transcript, `tools` the JSON-schema tool list; the reply comes
 * back as { content, toolCalls } with toolCalls already normalised to { name, args }.
 */
/*
 * NO CREDENTIAL OF OURS GOES TO A MODEL (security roadmap I, 2026-12-27).
 *
 * The agent reads pages, files and tool results and passes them on to whatever model host is configured. If one of
 * this browser's own credentials ends up in that text (a device or API token on a settings page the agent opened, a
 * key echoed in a tool result, a log line), it would leave for the model host. Every outgoing message is masked:
 * the platform's own token shapes (gbd_ device, gbt_ API, gbw_ watch keys) and the exact values of the secrets the
 * server registers (the deployment's API keys, the model key, GPU and screenshot keys). Tokens that belong to the
 * page under audit (a JWT in localStorage) are NOT masked: reading them is what a security audit does.
 */
const OWN_TOKEN = /\bgb[dtw]_[A-Za-z0-9_\-]{16,}/g;
let secretSource = () => [];
/** The server tells the model client which values are secrets (a function, read at every call). */
function setSecretSource(fn) { secretSource = typeof fn === 'function' ? fn : () => []; }
function maskText(t, secrets) {
  let out = String(t).replace(OWN_TOKEN, (m) => m.slice(0, 4) + '…[masked]');
  for (const v of secrets) if (out.includes(v)) out = out.split(v).join('[masked secret]');
  return out;
}
function maskMessages(messages) {
  let secrets = [];
  try { secrets = (secretSource() || []).map((v) => String(v || '')).filter((v) => v.length >= 8); } catch { secrets = []; }
  const walk = (v, depth) => {
    if (typeof v === 'string') return maskText(v, secrets);
    if (!v || typeof v !== 'object' || depth > 6) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const o = {}; for (const [k, x] of Object.entries(v)) o[k] = (k === 'images' ? x : walk(x, depth + 1)); return o;   // images are base64 pictures
  };
  return Array.isArray(messages) ? messages.map((m) => walk(m, 0)) : messages;
}

/*
 * AN ACCOUNT WITHOUT CREDIT IS LEFT ALONE FOR A DAY. After a 402 the same key on the same host is not called again
 * until then: the answer cannot change by asking, and callers (jobs, watchers, the judge) can see it beforehand with
 * outOfCredit() instead of opening a browser for a run that cannot think. One call a day finds out when it is back.
 */
const NO_CREDIT_MS = 24 * 3600 * 1000;
const NO_MODEL = 'This Ghost Browser has no AI model of its own. Let Claude do it through the connector, or use the model on your phone.';
const KEPT = 'The AI key of this Ghost Browser is kept for what you ask yourself. To let schedules and other tools use it too, switch on "Also for automations" in Settings, AI model.';
const noCredit = new Map();
const creditKey = (host, key) => `${String(host || 'https://ollama.com').replace(/\/+$/, '')}\n${key || ''}`;
/** Every key this configuration has is known to be without credit. */
function outOfCredit(cfg = {}, now = Date.now()) {
  const keys = [cfg.llmKey, ...String(cfg.llmKeys || '').split(',')].map((k) => String(k || '').trim()).filter(Boolean);
  return keys.length > 0 && keys.every((k) => (noCredit.get(creditKey(cfg.llmHost, k)) || 0) > now);
}
/** Why no job that needs a model can start here, or '' when one can. */
function whyNoModel(cfg = {}, now = Date.now()) {
  if (cfg.keptForOwner) return KEPT;
  if (!cfg.llmModel) return NO_MODEL;
  return outOfCredit(cfg, now) ? `The AI account of this Ghost Browser has no credit, so nothing that needs it can run. ${NO_MODEL.split('. ')[1]}` : '';
}

async function chat({ host, model, key, messages, tools, signal, timeoutMs = NET_TIMEOUT_MS, fetchImpl = fetch, options: extra = null, keepAlive = null }) {
  if (!model) throw Object.assign(new Error('No model is configured — set one in the agent settings.'), { status: 400 });
  const base = String(host || 'https://ollama.com').replace(/\/+$/, '');
  // A hosted endpoint without a key produces a 401 whose body is not always readable; saying it up
  // front is clearer than relaying somebody else's error page.
  if (/ollama\.com/.test(base) && !key) {
    throw Object.assign(new Error('Ollama Cloud needs an API key — add one in the agent settings.'), { status: 400 });
  }

  const provider = translatedProvider(base);
  if (provider && !key) throw Object.assign(new Error(`${provider.name} needs an API key — add yours in Settings, AI model.`), { status: 400 });

  const account = creditKey(base, key);
  if ((noCredit.get(account) || 0) > Date.now()) throw Object.assign(new Error('the AI account has no credit (402) — not asked again until tomorrow'), { status: 402 });

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  // Stopping a job must stop the request it is waiting on, not wait out the timeout first.
  if (signal) signal.addEventListener('abort', () => ctl.abort(), { once: true });

  let r, text;
  try {
    r = await providerFetch(fetchImpl)(`${base}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: maskMessages(messages),
        ...(tools && tools.length ? { tools } : {}),
        stream: false,
        options: {
          temperature: 0.3,
          ...(extra && typeof extra === 'object' ? extra : {}),
        },
        ...(keepAlive ? { keep_alive: keepAlive } : {}),
      }),
      signal: ctl.signal,
    });
    text = await r.text();
  } catch (e) {
    if (e.name === 'AbortError') {
      throw Object.assign(new Error(signal?.aborted ? 'stopped' : `the model did not answer within ${Math.round(timeoutMs / 1000)}s`), { status: 504 });
    }
    throw Object.assign(new Error(`could not reach ${base}: ${e.message}`), { status: 502 });
  } finally {
    clearTimeout(timer);
  }
  if (r.status === 402) noCredit.set(account, Date.now() + NO_CREDIT_MS); else if (r.ok) noCredit.delete(account);
  if (!r.ok) {
    let detail = text.slice(0, 400);
    try { detail = JSON.parse(text).error || detail; } catch { /* not JSON, keep the raw body */ }
    if (provider) {
      detail = providerMessage(text) || `status ${r.status}`;
      const kind = failureKind(r.status, text);       // Gemini and xAI refuse a key with a 400; a 403 can be about one model
      if (kind === 'key') throw Object.assign(new Error(`${provider.name} did not accept the API key (${r.status}): ${detail}`), { status: 401 });
      if (kind === 'access') throw Object.assign(new Error(`${provider.name} does not let this key use "${model}": ${detail}`), { status: 404 });
      if (r.status === 402) throw Object.assign(new Error(`${provider.name} asks for credit or a subscription (402): ${detail}`), { status: 402 });
    }
    // 401 and 404 are the two everybody hits, and neither error text explains itself.
    if (r.status === 401 || r.status === 403) {
      throw Object.assign(new Error(`the API key was rejected (${r.status}): ${detail}`), { status: 401 });
    }
    if (r.status === 404) {
      throw Object.assign(new Error(`"${model}" is not available on ${base}: ${detail}`), { status: 404 });
    }
    /*
     * PRESERVE THE REAL STATUS — a 429 must stay a 429. Flattening every non-401/404 to 502 hid the
     * one status the keyring rolls on (isSpent needs status===429): a weekly-limit 429 read as a 502,
     * so the ring never moved to the backup key and a walk died on the exhausted primary while a good
     * key sat unused. Seen live: a Facebook setup walk stopped at step one, "weekly usage limit", with
     * the backup account still working. Keep the upstream status; 502 stays only for a truly unknown one.
     */
    throw Object.assign(new Error(`the model returned ${r.status}: ${detail}`), { status: r.status || 502 });
  }

  let body;
  try { body = JSON.parse(text); }
  catch { throw Object.assign(new Error(`${base} did not return JSON — is that an Ollama endpoint?`), { status: 502 }); }

  const msg = body.message || {};
  return {
    content: typeof msg.content === 'string' ? msg.content : '',
    thinking: typeof msg.thinking === 'string' ? msg.thinking : '',
    /*
     * Preserve c.id so tool responses match tool_call_id strictly for models that enforce ID alignment (e.g. Gemma/DeepSeek).
     */
    toolCalls: (msg.tool_calls || []).map((c) => {
      const fn = c.function || {};
      let args = fn.arguments;
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { _raw: args }; } }
      return { id: c.id, name: fn.name, args: args && typeof args === 'object' ? args : {} };
    }),
    raw: body,
  };
}

/**
 * A one-line proof that the key, host and model actually work together — before someone starts a
 * job and watches it fail forty seconds in.
 */
async function testConnection({ host, model, key }) {
  const started = Date.now();
  const r = await chat({
    host, model, key,
    messages: [{ role: 'user', content: 'Reply with the single word: ready' }],
    timeoutMs: 45000,
  });
  return { ok: true, model, reply: (r.content || '').trim().slice(0, 80), ms: Date.now() - started };
}


/**
 * What this host actually has.
 *
 * A free-text model box is a box you must already know the answer to, and picking a name that is
 * not there fails forty seconds into a job with a 404. Ollama answers /api/tags with what it can
 * serve, so ask it.
 *
 * NEVER THROWS. A host that will not list its models is still a host you can type a name into, so
 * an unanswered list falls back to the well-known cloud ones — and SAYS it fell back, because a
 * guessed list presented as fetched is the version of this that wastes an afternoon.
 */
const KNOWN_CLOUD = ['gpt-oss:120b', 'gpt-oss:20b', 'qwen3-coder:480b', 'deepseek-v3.1:671b',
                     'kimi-k2:1t', 'glm-4.6', 'minimax-m2'];

async function listModels({ host, key, timeoutMs = 20000, fetchImpl = fetch } = {}) {
  const base = String(host || 'https://ollama.com').replace(/\/+$/, '');
  const provider = translatedProvider(base);
  // Another provider's list is never guessed: these names are Ollama's.
  const known = provider ? [] : KNOWN_CLOUD;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await providerFetch(fetchImpl)(`${base}/api/tags`, {
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      signal: ctl.signal,
    });
    if (!r.ok) {
      const kind = provider ? failureKind(r.status, await r.text()) : '';
      const reason = kind === 'key' ? (key ? `${provider.name} did not accept this API key (${r.status})` : `${provider.name} needs your API key first`) : `${provider ? provider.name : base} answered ${r.status}`;
      return { models: known, fetched: false, host: base, reason };
    }
    const body = await r.json();
    const names = (body.models || []).map((m) => m.name || m.model).filter(Boolean);
    if (!names.length) return { models: known, fetched: false, host: base, reason: 'the host listed nothing' };
    return { models: names.sort(), fetched: true, host: base };
  } catch (e) {
    return { models: known, fetched: false, host: base, reason: e.name === 'AbortError' ? 'timed out' : e.message };
  } finally { clearTimeout(timer); }
}

module.exports = { NO_MODEL, outOfCredit, whyNoModel, maskMessages, setSecretSource, chat, testConnection, listModels, KNOWN_CLOUD };
