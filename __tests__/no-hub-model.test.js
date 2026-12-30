import { describe, it, expect, beforeAll } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
/* 2026-12-30: ollama.com answered 402 "Add usage credits" from 2026-11-10; the hub took it for a hiccup and ~165 jobs a
   day failed on it, unseen. The owner's rule since: the Claude connector is the only AI provider. */
process.env.PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-nomodel-'));
const settings = require('../src/settings');
const llm = require('../src/llm');
const { isSpent, makeKeyring } = require('../src/keyring');
const reply = (status, body) => ({ ok: status === 200, status, text: async () => JSON.stringify(body) });
const ask = (host, key, fetchImpl) => llm.chat({ host, model: 'm', key, messages: [{ role: 'user', content: 'x' }], fetchImpl });

describe('a hub without a model of its own', () => {
  beforeAll(() => settings.write({ llmModel: 'gemma4:31b' }));
  it('the switch hides the model from every reader and keeps what was saved', () => {
    settings.write({ llmOff: true });
    expect(settings.read().llmModel).toBe('');
    expect(llm.whyNoModel(settings.read())).toMatch(/Let Claude do it through the connector/);
    settings.write({ maxSteps: 50 });            // another setting saved while it is off must not lose the model
    settings.write({ llmOff: false });
    expect(settings.read().llmModel).toBe('gemma4:31b');
  });
  it('every place that starts a job asks before a browser is opened', () => {
    const s = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    expect((s.match(/if \(llm\.whyNoModel\(/g) || []).length).toBe(7);
    const route = s.slice(s.indexOf("app.post('/v1/agent/jobs', "));
    expect(route.indexOf('whyNoModel')).toBeLessThan(route.indexOf('pool.createSession('));
  });
});

describe('an AI account without credit', () => {
  it('402 is an empty account: the next key is used', () => {
    expect(isSpent({ status: 402, message: 'Add usage credits or subscribe' })).toBe(true);
    expect(isSpent({ status: 500, message: 'x' })).toBe(false);
    const ring = makeKeyring(['a', 'b'], { log: { warn() {}, info() {} } });
    expect(ring.spend('a', '402')).toBe('b');
  });
  it('is asked once, then left alone for a day, per key', async () => {
    let calls = 0; const empty = async () => { calls++; return reply(402, { error: 'Add usage credits' }); };
    await expect(ask('http://h1', 'k1', empty)).rejects.toMatchObject({ status: 402 });
    await expect(ask('http://h1', 'k1', empty)).rejects.toMatchObject({ status: 402 });
    expect(calls).toBe(1);
    await expect(ask('http://h1', 'k2', async () => reply(200, { message: { content: 'hi' } }))).resolves.toMatchObject({ content: 'hi' });
    const cfg = { llmHost: 'http://h1', llmModel: 'm', llmKey: 'k1' };
    expect(llm.outOfCredit(cfg)).toBe(true);
    expect(llm.whyNoModel(cfg)).toMatch(/no credit/);
    expect(llm.outOfCredit({ ...cfg, llmKeys: 'k2' })).toBe(false);
    expect(llm.outOfCredit(cfg, Date.now() + 25 * 3600e3)).toBe(false);
  });
});
