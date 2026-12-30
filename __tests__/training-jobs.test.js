import { describe, it, expect } from 'vitest';
const fs = require('fs');
const path = require('path');
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8').replace(/\r\n/g, '\n');
const py = read('training', 'train_round.py');
/* 2026-12-30, the first trained model on a phone: with results in front of it, it repeated the search, and it never
   reported. Those turns were ~2% and 3% of the set. Behaviour is tested in training/test_job_turns.py (stdlib python). */
describe('a round teaches whole jobs and the phone prompt', () => {
  it("the trainer's phone catalogue is the app's, word for word and in order", () => {
    const kt = read('mobile', 'shared', 'src', 'commonMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'StudentPrompt.kt');
    const app = [...kt.matchAll(/^ {8}"([a-z_]+\(.*)",$/gm)].map((m) => m[1]);
    const block = py.slice(py.indexOf('PHONE_CATALOGUE = ('), py.indexOf('PHONE_TOOLS = {'));
    const trained = [...block.matchAll(/^ {4}"([a-z_]+\(.*)",$/gm)].map((m) => m[1]);
    expect(app).toHaveLength(16);
    expect(trained).toEqual(app);
  });
  it('the starved turns come from the whole set, and a failed download falls back to the slice', () => {
    expect(py).toMatch(/job_turns\(whole_set\(args, hub\), n_job, draw_seed\)/);
    expect(py).toMatch(/if got < 1:\n\s+path = os\.path\.join\(args\.data, "train\.jsonl"\)/);
    expect(py).toMatch(/"jobShare": args\.job_share, "phoneShare": args\.phone_share/);
  });
});
