import { describe, it, expect, beforeEach } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
/* 2026-12-31: the owner picks a provider on the phone; Ghost Browser makes the calls, with the platform's provider table. */
process.env.PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-providers-'));
const settings = require('../src/settings');
const llm = require('../src/llm');
const { PROVIDERS } = require('../src/llm-providers');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const answer = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const FEATHERLESS = 'https://api.featherless.ai/v1';

beforeEach(() => { try { fs.unlinkSync(settings.FILE); } catch { /* first */ } });

describe('one key per provider', () => {
  it('a key never goes to another provider, and comes back when its own is chosen again', () => {
    settings.write({ llmHost: 'https://ollama.com', llmKey: 'ollama-key-1', llmKeys: 'ollama-key-2', llmModel: 'gemma4:31b' });
    settings.write({ llmHost: 'https://api.featherless.ai', llmModel: 'a/b' });
    expect(settings.read()).toMatchObject({ llmHost: FEATHERLESS, llmKey: null, llmKeys: '', llmModel: 'a/b' });
    settings.write({ llmHost: FEATHERLESS, llmKey: 'rc_feather' });
    expect(settings.keyFor('https://ollama.com')).toBe('ollama-key-1');
    expect(settings.keyFor('https://api.openai.com/v1')).toBeNull();
    settings.write({ llmHost: 'https://ollama.com' });
    expect(settings.read()).toMatchObject({ llmKey: 'ollama-key-1', llmKeys: 'ollama-key-2', llmModel: 'gemma4:31b' });
    expect(settings.allKeys().sort()).toEqual(['ollama-key-1', 'ollama-key-2', 'rc_feather']);
  });
  it('another setting saved by code that sends everything back changes nothing', () => {
    settings.write({ llmHost: FEATHERLESS, llmKey: 'rc_feather', llmModel: 'a/b' });
    settings.write({ ...settings.read(), maxSteps: 50 });
    expect(settings.read()).toMatchObject({ llmHost: FEATHERLESS, llmKey: 'rc_feather', llmModel: 'a/b' });
  });
  it('the apps see what is saved, never a key', () => {
    settings.write({ llmHost: 'https://ollama.com', llmKey: 'ollama-key-1', llmKeys: 'ollama-key-2' });
    settings.write({ llmHost: FEATHERLESS, llmKey: 'rc_feather', llmModel: 'a/b' });
    const r = settings.redacted();
    expect(r.accounts.featherless).toEqual({ host: FEATHERLESS, model: 'a/b', keySet: true, keyHint: '…ther' });
    expect(r.accounts.ollama.keySet).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/rc_feather|ollama-key/);
  });
  it('a key can be removed, the one in use and a waiting one', () => {
    settings.write({ llmHost: 'https://ollama.com', llmKey: 'ollama-key-1' });
    settings.write({ llmHost: FEATHERLESS, llmKey: 'rc_feather' });
    settings.write({ llmForget: 'ollama' }); expect(settings.keyFor('https://ollama.com')).toBeNull();
    settings.write({ llmForget: 'featherless' }); expect(settings.allKeys()).toEqual([]);
  });
});

describe('work nobody asked for', () => {
  it('has no model by default, also after a hub that was off gets a provider', () => {
    settings.write({ llmOff: true });
    settings.write({ llmHost: FEATHERLESS, llmKey: 'rc_feather', llmModel: 'a/b', llmOff: false });
    expect(settings.read().llmModel).toBe('a/b'); expect(llm.whyNoModel(settings.read())).toBe('');
    expect(settings.readAuto().llmModel).toBe(''); expect(llm.whyNoModel(settings.readAuto())).toMatch(/Also for automations/);
    settings.write({ llmBackground: true }); expect(settings.readAuto().llmModel).toBe('a/b');
  });
  it('is what the schedules, the judge, the collector and the other tools ask with', () => {
    const s = read('src/server.js');
    const from = (mark, len) => { const i = s.indexOf(mark); expect(i, mark).toBeGreaterThan(0); return s.slice(i, i + len); };
    for (const [mark, len] of [['async function judgeTick(', 300], ['async function refillPrompts(', 300], ['async function askRing(', 200], ['if (!practice.on() || practising)', 200],
      ['function nightlyTick(', 900]]) expect(from(mark, len), mark).toMatch(/readAuto\(\)/);
    expect(from("app.post('/v1/agent/jobs'", 4000)).toMatch(/unattended && !autoApprove \? settingsStore\.readAuto\(\)/);
    expect(s).toMatch(/if \(!settingsStore\.readAuto\(\)\.llmModel\) return;\n\s+const plan = harvest\.decide/);
    for (const m of s.matchAll(/workflows\.(?:recoverRuns|drive\(flow)[^\n]*?makeRunAgent\(\{([^}]*)\}/g)) expect(m[1]).toMatch(/background: true/);
    expect(s).toMatch(/owner, maxConcurrent: 2, watch: true, background: true \}/);
    expect(s).toMatch(/SENSITIVE_SETTINGS = \/\^\(llm\(Host\|Key\|Model\|Off\|Background\|Forget\)/);
  });
  it('a list or a test of one provider never carries the key of another', () => {
    const s = read('src/server.js');
    for (const r of ["app.post('/v1/agent/models'", "app.post('/v1/agent/test'"]) { const i = s.indexOf(r); const b = s.slice(i, i + 700); expect(b).toMatch(/keyFor\(req\.body\?\.llmHost\)/); expect(b).not.toMatch(/cur\.llmKey/); }
  });
});

describe('every provider answers through the same call', () => {
  const ask = (host, reply, extra = {}) => { const seen = {}; return llm.chat({ host, model: 'm1', key: 'key-of-the-owner', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'open', description: '', parameters: { type: 'object', properties: {} } } }],
    fetchImpl: async (url, init) => { seen.url = url; seen.headers = init.headers; seen.body = JSON.parse(init.body); return reply; }, ...extra }).then((out) => ({ out, seen }), (err) => ({ err, seen })); };
  it('Featherless: its own address, a tool call comes back as ours', async () => {
    const { out, seen } = await ask(FEATHERLESS, answer(200, { choices: [{ message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'open', arguments: '{"url":"x"}' } }] }, finish_reason: 'tool_calls' }] }));
    expect(seen.url).toBe('https://api.featherless.ai/v1/chat/completions'); expect(seen.headers.Authorization).toBe('Bearer key-of-the-owner');
    expect(out.toolCalls).toEqual([{ id: 'c1', name: 'open', args: { url: 'x' } }]);
  });
  it('Claude: /messages with x-api-key', async () => {
    const { out, seen } = await ask('https://api.anthropic.com/v1', answer(200, { content: [{ type: 'text', text: 'ready' }], stop_reason: 'end_turn' }));
    expect(seen.url).toBe('https://api.anthropic.com/v1/messages'); expect(seen.headers['x-api-key']).toBe('key-of-the-owner'); expect(out.content).toBe('ready');
  });
  it('a refused key, also when it comes as a 400, and a missing one are said as such', async () => {
    expect((await ask('https://generativelanguage.googleapis.com/v1beta/openai', answer(400, [{ error: { message: 'API key not valid' } }]))).err).toMatchObject({ status: 401, message: expect.stringMatching(/Google Gemini did not accept the API key/) });
    expect((await ask(FEATHERLESS, null, { key: '' })).err).toMatchObject({ status: 400, message: expect.stringMatching(/Featherless needs an API key/) });
    expect((await ask(FEATHERLESS, answer(429, { error: { message: 'slow down' } }))).err.status).toBe(429);
  });
  it('lists the models of a provider, and never guesses them', async () => {
    const ok = await llm.listModels({ host: FEATHERLESS, key: 'k', fetchImpl: async () => answer(200, { data: [{ id: 'b/2' }, { id: 'a/1' }] }) });
    expect(ok).toMatchObject({ models: ['a/1', 'b/2'], fetched: true });
    const bad = await llm.listModels({ host: FEATHERLESS, key: 'k', fetchImpl: async () => answer(401, {}) });
    expect(bad).toMatchObject({ models: [], fetched: false, reason: expect.stringMatching(/did not accept this API key/) });
  });
});

describe('the cards in the apps', () => {
  it('are the providers of the platform, with the same address and key page', () => {
    const kt = read('mobile/shared/src/commonMain/kotlin/engineer/myapp/gb/shared/AiProviders.kt');
    const cards = [...kt.matchAll(/^ {8}AiProvider\("([^"]*)", "([^"]*)", "([^"]*)", "([^"]*)", "([^"]*)", "([^"]*)"\)/gm)].map((m) => ({ id: m[1], name: m[2], host: m[4], keyHint: m[5], keysUrl: m[6] }));
    expect(cards).toEqual(PROVIDERS.map((p) => ({ id: p.id, name: p.name, host: p.id === 'ollama' ? 'https://ollama.com' : p.baseUrl, keyHint: p.keyHint, keysUrl: p.keysUrl })));
  });
});
