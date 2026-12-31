'use strict';
/**
 * llm-providers.js: the AI providers an account can bring its own key for, in ONE table, and the few
 * translations between the message shape our code speaks and the shape each provider speaks.
 *
 * The platform offers no model of its own. A user has a key at one of these providers, or works through
 * Claude with the MCP connector.
 *
 * Read by: the settings page and its key check (provisioner), the build agents (shared/src/llm-client.js),
 * the platform's helpers (cluster-buddy/llm.js) and the tools (agent-tools-source/<tool>). They do not share
 * an npm package, so this file is dependency-free and COPIED, the way keyring.js is. The original is
 * shared/src/llm-providers.js; after a change run
 * `node scripts/sync-llm-providers.js` (a test fails when a copy differs).
 *
 * THREE DIALECTS besides Ollama's own API:
 *   chat       POST /chat/completions, the shape most providers share.
 *   anthropic  POST /v1/messages. Anthropic has an OpenAI-shaped layer but its docs call it unfit for production.
 *   responses  POST /v1/responses. OpenAI's current models take tools together with reasoning only here.
 * `dialect: 'ollama'` and any address we do not know keep the path they always had.
 */

/* Some providers turn away a client that does not say who it is. Featherless answers GET /v1/models with
   404 "Gone." to the default name of Node's fetch ("node"), with a good key as much as a bad one. */
const CLIENT_NAME = 'my-app-platform/1.0';

const ANTHROPIC_VERSION = '2026-10-21';
// Anthropic requires a limit on every request. Room for a large file in one tool call.
const ANTHROPIC_MAX_TOKENS = 32000;

/** What anything that needs AI says when the account has none. */
const NO_AI = 'No AI key yet. Add your own at https://my-app.engineer/app#settings/ai, or work through Claude with the connector https://my-app.engineer/mcp.';

/* `models` and `keyCheck` are paths on baseUrl. A provider whose model list is public (OpenRouter, Ollama)
   needs another address to find out whether a key works: there the list answers 200 to any key. */
const PROVIDERS = [
  { id: 'anthropic', name: 'Anthropic (Claude)', baseUrl: 'https://api.anthropic.com/v1', dialect: 'anthropic', auth: 'x-api-key',
    models: '/models?limit=1000', keyHint: 'sk-ant-...', keysUrl: 'https://platform.claude.com/settings/keys', docsUrl: 'https://platform.claude.com/docs' },
  { id: 'openai', name: 'OpenAI (ChatGPT)', baseUrl: 'https://api.openai.com/v1', dialect: 'responses', auth: 'bearer',
    models: '/models', keyHint: 'sk-...', keysUrl: 'https://platform.openai.com/api-keys', docsUrl: 'https://platform.openai.com/docs',
    notChat: /embedding|whisper|tts|dall-e|image|realtime|audio|moderation|transcribe|sora|babbage|davinci/i },
  { id: 'gemini', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', dialect: 'chat', auth: 'bearer',
    models: '/models', keyHint: 'AIza...', keysUrl: 'https://aistudio.google.com/apikey', docsUrl: 'https://ai.google.dev/gemini-api/docs/openai',
    notChat: /embedding|imagen|veo|lyria|tts|aqa|-live|image|audio/i },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', dialect: 'chat', auth: 'bearer', temperature: 0.7,
    models: '/models', keyCheck: { path: '/key' }, keyHint: 'sk-or-v1-...', keysUrl: 'https://openrouter.ai/keys', docsUrl: 'https://openrouter.ai/docs' },
  { id: 'featherless', name: 'Featherless', baseUrl: 'https://api.featherless.ai/v1', dialect: 'chat', auth: 'bearer', temperature: 0.7,
    models: '/models?per_page=1000&page=1', keyHint: 'rc_...', keysUrl: 'https://featherless.ai/account/api-keys', docsUrl: 'https://featherless.ai/docs' },
  { id: 'ollama', name: 'Ollama', baseUrl: 'https://ollama.com/api', dialect: 'ollama', auth: 'bearer', ownAddress: true, modelOptional: true,
    models: '/tags', keyCheck: { path: '/me', method: 'POST' }, keyHint: '', keysUrl: 'https://ollama.com/settings/keys', docsUrl: 'https://docs.ollama.com/cloud' },
  { id: 'mistral', name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', dialect: 'chat', auth: 'bearer', callIdLength: 9,
    models: '/models', keyHint: '', keysUrl: 'https://console.mistral.ai/api-keys', docsUrl: 'https://docs.mistral.ai', notChat: /embed|moderation|ocr|transcribe|voxtral/i },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', dialect: 'chat', auth: 'bearer', echoReasoning: true,
    models: '/models', keyHint: 'sk-...', keysUrl: 'https://platform.deepseek.com/api_keys', docsUrl: 'https://api-docs.deepseek.com' },
  { id: 'xai', name: 'xAI (Grok)', baseUrl: 'https://api.x.ai/v1', dialect: 'chat', auth: 'bearer',
    models: '/models', keyHint: 'xai-...', keysUrl: 'https://console.x.ai', docsUrl: 'https://docs.x.ai', notChat: /image|video|embedding/i },
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', dialect: 'chat', auth: 'bearer',
    models: '/models', keyHint: 'gsk_...', keysUrl: 'https://console.groq.com/keys', docsUrl: 'https://console.groq.com/docs', notChat: /whisper|tts|guard|orpheus/i },
  { id: 'zai', name: 'Z.ai (GLM)', baseUrl: 'https://api.z.ai/api/paas/v4', dialect: 'chat', auth: 'bearer', echoReasoning: true,
    models: '/models', keyHint: '', keysUrl: 'https://z.ai/manage-apikey/apikey-list', docsUrl: 'https://docs.z.ai', notChat: /image|video|asr|embedding/i },
];

const hostOf = (url) => { try { return new URL(String(url)).hostname.toLowerCase(); } catch { return ''; } };
const BY_HOST = new Map(PROVIDERS.map((p) => [hostOf(p.baseUrl), p]));

const providerById = (id) => PROVIDERS.find((p) => p.id === id) || null;
/** The provider behind an address. Exact host only, so a key never follows a look-alike address. */
const providerForUrl = (url) => BY_HOST.get(hostOf(url).replace(/^www\./, '')) || null;
/** The provider when it needs a translation; null for Ollama and for addresses we do not know. */
const translatedProvider = (url) => { const p = providerForUrl(url); return p && p.dialect !== 'ollama' ? p : null; };

function authHeaders(provider, key) {
  const h = { 'User-Agent': CLIENT_NAME };
  if (provider && provider.dialect === 'anthropic') h['anthropic-version'] = ANTHROPIC_VERSION;
  if (key) { if (provider && provider.auth === 'x-api-key') h['x-api-key'] = key; else h.Authorization = `Bearer ${key}`; }
  return h;
}

const chatUrl = (p) => p.baseUrl + (p.dialect === 'anthropic' ? '/messages' : p.dialect === 'responses' ? '/responses' : '/chat/completions');
const modelsUrl = (p) => p.baseUrl + p.models;

/* ── what a failure means ─────────────────────────────────────────────────────────────────────────── */

function providerMessage(body) {
  let d = body;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { return /^\s*</.test(d) ? '' : d.replace(/\s+/g, ' ').trim().slice(0, 300); } }
  if (Array.isArray(d)) d = d[0];
  const m = d && ((d.error && typeof d.error === 'object' ? d.error.message : d.error) || d.message || d.detail);
  return typeof m === 'string' ? m.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
}

const ABOUT_KEY = /api[ _-]?key|x-api-key|unauthori[sz]ed|authentication|invalid credentials/i;

/**
 * key | credit | access | address | limit | provider | request. Only a refused key is ever called a key problem:
 * Gemini and xAI say so with a 400, everyone else with a 401. A 403 can also be one model the key may not use.
 */
function failureKind(status, body) {
  const s = Number(status) || 0;
  const text = providerMessage(body);
  if (s === 401) return 'key';
  if (s === 402) return 'credit';
  if (s === 403) return /model|gated|region|country|terms|permission/i.test(text) && !/api[ _-]?key/i.test(text) ? 'access' : 'key';
  if (s === 400 && ABOUT_KEY.test(text)) return 'key';
  if (s === 404 || s === 405 || s === 410) return 'address';
  if (s === 429) return 'limit';
  if (!s || s === 408 || s >= 500) return 'provider';
  return 'request';
}

/* ── our messages, made valid for providers that check them ───────────────────────────────────────── */

const parseArgs = (a) => {
  if (a && typeof a === 'object') return a;
  try { const v = JSON.parse(a || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
};
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => (typeof p === 'string' ? p : p && p.text) || '').join('\n') : c == null ? '' : String(c));

/**
 * The transcript as { system, turns }, where a turn is
 *   { role:'user', text, images } | { role:'assistant', text, calls, reasoning } | { role:'tool', results:[{ id, text }] }.
 *
 * The harness shortens its history and puts a screenshot between two tool results. Ollama does not mind; these
 * providers refuse a request in which a tool call has no result directly after it, or a result has no call.
 */
function normalise(messages = []) {
  const system = [];
  const turns = [];
  let open = null;   // the assistant turn whose results are still coming in
  let serial = 0;
  const user = (text, images) => {
    const last = turns[turns.length - 1];
    if (last && last.role === 'user') { last.text = [last.text, text].filter(Boolean).join('\n\n'); last.images.push(...images); }
    else turns.push({ role: 'user', text, images: [...images] });
  };
  for (const m of messages) {
    if (!m) continue;
    const text = textOf(m.content);
    if (m.role === 'system') { if (!turns.length) { if (text) system.push(text); } else if (text) user(`[System] ${text}`, []); continue; }
    if (m.role === 'assistant') {
      const calls = (m.tool_calls || []).filter((c) => c && c.function && c.function.name)
        .map((c) => ({ id: String(c.id || `call_${++serial}`), name: c.function.name, args: parseArgs(c.function.arguments), extra: c.extra_content }));
      const last = turns[turns.length - 1];
      if (!text && !calls.length) continue;
      if (!calls.length && last && last.role === 'assistant' && !last.calls.length) { last.text += `\n\n${text}`; continue; }
      const turn = { role: 'assistant', text, calls, reasoning: m.reasoning_content };
      turns.push(turn);
      open = calls.length ? turn : null;
      if (open) { open.results = { role: 'tool', results: calls.map((c) => ({ id: c.id, text: null })) }; turns.push(open.results); }
      continue;
    }
    if (m.role === 'tool') {
      const slots = open ? open.results.results : [];
      const slot = slots.find((r) => r.text === null && r.id === m.tool_call_id) || (m.tool_call_id && open && open.calls.some((c) => c.id === m.tool_call_id) ? null : !m.tool_call_id && slots.find((r) => r.text === null));
      if (slot) slot.text = text || '(empty)'; else user(`[Tool Result]\n${text}`, m.images || []);
      continue;
    }
    user(text, m.images || []);
  }
  for (const t of turns) if (t.role === 'tool') for (const r of t.results) if (r.text === null) r.text = '(the result is in the next message, or was not recorded)';
  if (!turns.length || turns[0].role !== 'user') turns.unshift({ role: 'user', text: turns.length ? 'Continue.' : system.length ? 'Begin.' : '', images: [] });
  if (turns[turns.length - 1].role === 'assistant') turns.push({ role: 'user', text: 'Continue.', images: [] });
  return { system: system.join('\n\n'), turns };
}

const mediaType = (b64) => (/^iVBOR/.test(b64) ? 'image/png' : /^R0lG/.test(b64) ? 'image/gif' : /^UklGR/.test(b64) ? 'image/webp' : 'image/jpeg');
const rawBase64 = (img) => String(img).replace(/^data:[^,]*,/, '');
const dataUrl = (img) => (/^data:/.test(img) ? img : `data:${mediaType(img)};base64,${img}`);
const toolFn = (t) => (t && t.function) || t || {};
const emptySchema = { type: 'object', properties: {} };

/**
 * One request, as { url, headers, body }. `messages` and `tools` in the shape the agents use (roles
 * system/user/assistant/tool, images as base64). `json` asks for one JSON object in words: not every model
 * has a JSON mode, and every caller already reads JSON out of an answer with text around it.
 */
function buildRequest(provider, { key, model, messages, tools = [], stream = false, json = false }) {
  const { system: sys, turns } = normalise(messages);
  const system = [sys, json ? 'Answer with one JSON object and nothing else.' : ''].filter(Boolean).join('\n\n');
  const headers = { 'Content-Type': 'application/json', ...authHeaders(provider, key) };
  const url = chatUrl(provider);

  if (provider.dialect === 'anthropic') {
    const id = (x) => String(x).replace(/[^a-zA-Z0-9_-]/g, '_');
    const msgs = [];
    for (const t of turns) {
      let content;
      if (t.role === 'assistant') {
        content = [...(t.text ? [{ type: 'text', text: t.text }] : []), ...t.calls.map((c) => ({ type: 'tool_use', id: id(c.id), name: c.name, input: c.args }))];
      } else if (t.role === 'tool') content = t.results.map((r) => ({ type: 'tool_result', tool_use_id: id(r.id), content: r.text }));
      else content = [...t.images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: mediaType(rawBase64(i)), data: rawBase64(i) } })), { type: 'text', text: t.text || '(no text)' }];
      const role = t.role === 'assistant' ? 'assistant' : 'user';
      const last = msgs[msgs.length - 1];
      if (last && last.role === role) last.content.push(...content); else msgs.push({ role, content });
    }
    return { url, headers, body: {
      model, max_tokens: ANTHROPIC_MAX_TOKENS, messages: msgs,
      ...(system ? { system } : {}),
      // A build sends the same long start on every turn; caching it is what keeps a long build affordable.
      ...(tools.length ? { cache_control: { type: 'ephemeral' }, tools: tools.map(toolFn).map((f) => ({ name: f.name, description: f.description || '', input_schema: f.parameters || emptySchema })) } : {}),
      ...(stream ? { stream: true } : {}),
    } };
  }

  if (provider.dialect === 'responses') {
    const input = [];
    for (const t of turns) {
      if (t.role === 'assistant') {
        if (t.text) input.push({ role: 'assistant', content: t.text });
        for (const c of t.calls) input.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.args) });
      } else if (t.role === 'tool') for (const r of t.results) input.push({ type: 'function_call_output', call_id: r.id, output: r.text });
      else input.push({ role: 'user', content: t.images.length ? [{ type: 'input_text', text: t.text }, ...t.images.map((i) => ({ type: 'input_image', image_url: dataUrl(i) }))] : t.text });
    }
    return { url, headers, body: {
      model, input, store: false,
      ...(system ? { instructions: system } : {}),
      ...(tools.length ? { tools: tools.map(toolFn).map((f) => ({ type: 'function', name: f.name, description: f.description || '', parameters: f.parameters || emptySchema, strict: false })) } : {}),
      ...(stream ? { stream: true } : {}),
    } };
  }

  const n = provider.callIdLength;
  const id = (x) => (n ? String(x).replace(/[^a-z0-9]/gi, '').slice(-n).padStart(n, '0') : String(x));
  const msgs = system ? [{ role: 'system', content: system }] : [];
  for (const t of turns) {
    if (t.role === 'assistant') {
      msgs.push({ role: 'assistant', content: t.text || (t.calls.length ? null : ''),
        ...(t.calls.length ? { tool_calls: t.calls.map((c) => ({ id: id(c.id), type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) }, ...(c.extra ? { extra_content: c.extra } : {}) })) } : {}),
        ...(provider.echoReasoning && t.reasoning ? { reasoning_content: t.reasoning } : {}) });
    } else if (t.role === 'tool') for (const r of t.results) msgs.push({ role: 'tool', tool_call_id: id(r.id), content: r.text });
    else msgs.push({ role: 'user', content: t.images.length ? [{ type: 'text', text: t.text }, ...t.images.map((i) => ({ type: 'image_url', image_url: { url: dataUrl(i) } }))] : t.text });
  }
  return { url, headers, body: {
    model, messages: msgs, stream,
    ...(provider.temperature != null ? { temperature: provider.temperature } : {}),
    ...(tools.length ? { tools } : {}),
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  } };
}

/* ── their answers, in our shape ──────────────────────────────────────────────────────────────────── */

const call = (id, name, args, extra) => ({ id, type: 'function', function: { name, arguments: parseArgs(args) }, ...(extra ? { extra_content: extra } : {}) });
const CUT_OFF = 'The answer reached the length limit of the model and was cut off, so nothing in it was carried out. Continue in smaller steps, one file or one part at a time.';
const usageOf = (u) => {
  if (!u) return undefined;
  const input = u.input_tokens != null ? u.input_tokens + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) : u.prompt_tokens;
  return { prompt_tokens: input || 0, completion_tokens: (u.output_tokens != null ? u.output_tokens : u.completion_tokens) || 0 };
};

/** { message: { role, content, tool_calls? }, usage? }. The arguments of a tool call are always an object. */
function parseResponse(provider, data) {
  const out = { message: { role: 'assistant', content: '' }, usage: usageOf(data && data.usage) };
  let calls = [];
  let cut = false;
  if (provider.dialect === 'anthropic') {
    const blocks = (data && data.content) || [];
    out.message.content = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
    if (data.stop_reason === 'refusal') out.message.content = out.message.content || 'The model declined this request. Phrase it differently or choose another model.';
    // Only a turn that stopped FOR its tools has complete tool calls.
    else if (data.stop_reason === 'tool_use') calls = blocks.filter((b) => b.type === 'tool_use').map((b) => call(b.id, b.name, b.input));
    else cut = data.stop_reason === 'max_tokens' && blocks.some((b) => b.type === 'tool_use');
  } else if (provider.dialect === 'responses') {
    for (const item of (data && data.output) || []) {
      if (item.type === 'message') out.message.content += (item.content || []).map((c) => c.text || c.refusal || '').join('');
      else if (item.type === 'function_call') calls.push(call(item.call_id, item.name, item.arguments));
    }
    if (data && data.status === 'incomplete' && calls.length) { calls = []; cut = true; }
  } else {
    const choice = (data && data.choices && data.choices[0]) || {};
    const m = choice.message || {};
    out.message.content = textOf(m.content);
    if (m.reasoning_content) out.message.reasoning_content = m.reasoning_content;
    calls = (m.tool_calls || []).filter((c) => c && c.function).map((c, i) => call(c.id || `call_${i + 1}`, c.function.name, c.function.arguments, c.extra_content));
    if (choice.finish_reason === 'length' && calls.length) { calls = []; cut = true; }
  }
  if (cut) out.message.content = [out.message.content, CUT_OFF].filter(Boolean).join('\n\n');
  if (calls.length) out.message.tool_calls = calls;
  return out;
}

/** One `data:` line of a stream, as { text?, usage?, done?, error? }. */
function parseStreamLine(provider, line) {
  const raw = String(line || '').trim();
  if (!raw.startsWith('data:')) return {};
  const payload = raw.slice(5).trim();
  if (payload === '[DONE]') return { done: true };
  let d;
  try { d = JSON.parse(payload); } catch { return {}; }
  if (d.type === 'error' || d.error) return { error: providerMessage(d) || 'the provider stopped the answer' };
  if (provider.dialect === 'anthropic') {
    if (d.type === 'content_block_delta') return { text: (d.delta && d.delta.type === 'text_delta' && d.delta.text) || '' };
    if (d.type === 'message_start') return { usage: usageOf(d.message && d.message.usage) };
    if (d.type === 'message_delta') return { usage: d.usage ? { completion_tokens: d.usage.output_tokens || 0 } : undefined };
    return d.type === 'message_stop' ? { done: true } : {};
  }
  if (provider.dialect === 'responses') {
    if (d.type === 'response.output_text.delta') return { text: d.delta || '' };
    if (d.type === 'response.failed') return { error: providerMessage(d.response) || 'the provider stopped the answer' };
    return d.type === 'response.completed' || d.type === 'response.incomplete' ? { usage: usageOf(d.response && d.response.usage), done: true } : {};
  }
  const c = d.choices && d.choices[0];
  return { text: (c && c.delta && textOf(c.delta.content)) || '', usage: usageOf(d.usage) };
}

/** The models someone can work with, as [{ id, name, raw }]: no embeddings, speech or pictures. */
function parseModels(provider, data) {
  const list = (data && (data.data || data.models)) || (Array.isArray(data) ? data : []);
  const seen = new Set();
  return list.map((m) => (typeof m === 'string' ? { id: m, name: m, raw: {} } : { id: String(m.id || m.name || '').replace(/^models\//, ''), name: m.display_name || m.name || m.id, raw: m }))
    .filter((m) => m.id && !seen.has(m.id) && seen.add(m.id))
    .filter((m) => !(provider && provider.notChat && provider.notChat.test(m.id)))
    .filter((m) => !(m.raw.capabilities && m.raw.capabilities.completion_chat === false));
}

/* ── for a tool that already speaks one of the two common shapes ──────────────────────────────────── */

/**
 * A `fetch` that lets existing code talk to every provider. A call to <base>/chat/completions or <base>/models
 * (OpenAI shape) or to <base>/api/chat or <base>/api/tags (Ollama shape) at a provider that needs a translation
 * is translated both ways; everything else goes through as it is, with our client name on it.
 */
function providerFetch(fetchImpl = fetch) {
  return async function llmFetch(url, init = {}, ...rest) {
    const provider = translatedProvider(url);
    if (!provider) return providerForUrl(url) ? fetchImpl(url, { ...init, headers: { 'User-Agent': CLIENT_NAME, ...(init.headers || {}) } }, ...rest) : fetchImpl(url, init, ...rest);
    const path = new URL(url).pathname;
    const native = /\/api\/(chat|tags)$/.test(path);
    const h = init.headers || {};
    const key = String(h.Authorization || h.authorization || '').replace(/^Bearer\s+/i, '');
    const answer = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });

    if (/\/(models|tags)$/.test(path)) {
      const r = await fetchImpl(modelsUrl(provider), { ...init, headers: authHeaders(provider, key) }, ...rest);
      if (!r.ok) return r;
      const models = parseModels(provider, JSON.parse(await r.text())).map((m) => ({ id: m.id, name: m.id }));
      return answer(native ? { models } : { data: models });
    }
    const b = JSON.parse(init.body || '{}');
    const req = buildRequest(provider, { key, model: b.model, messages: b.messages, tools: b.tools || [], json: !!b.format || !!b.response_format });
    const r = await fetchImpl(req.url, { ...init, method: 'POST', headers: req.headers, body: JSON.stringify(req.body) }, ...rest);
    if (!r.ok) return r;
    const out = parseResponse(provider, JSON.parse(await r.text()));
    if (native) return answer({ message: out.message, prompt_eval_count: out.usage && out.usage.prompt_tokens, eval_count: out.usage && out.usage.completion_tokens });
    const m = { ...out.message };
    if (m.tool_calls) m.tool_calls = m.tool_calls.map((c) => ({ ...c, function: { ...c.function, arguments: JSON.stringify(c.function.arguments) } }));
    return answer({ choices: [{ index: 0, message: m, finish_reason: m.tool_calls ? 'tool_calls' : 'stop' }], usage: out.usage });
  };
}

module.exports = {
  PROVIDERS, CLIENT_NAME, NO_AI, providerById, providerForUrl, translatedProvider, authHeaders, chatUrl, modelsUrl,
  providerMessage, failureKind, buildRequest, parseResponse, parseStreamLine, parseModels, providerFetch,
};
