import { describe, it, expect, beforeEach } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../src/deviceLogStore');

/*
 * Owner 2026-12-30: "make the app logs go to the device hub so we always have access to the logs". The phone app
 * crashed hard on a prompt and nothing could be read back: the hub kept a device log only in memory and only for a
 * device registered at that moment. These hold the disk store, the hub routes and the phone's sender.
 */
describe('deviceLogStore keeps every device line on disk', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-devlogs-')); });

  it('appends with a timestamp and reads the tail back', () => {
    expect(store.append('SM-F926B', ['one', 'two'], { root, now: Date.UTC(2026, 11, 30, 12, 0, 0) })).toBe(2);
    store.append('SM-F926B', 'three', { root });
    const t = store.tail('SM-F926B', 2, { root });
    expect(t).toHaveLength(2);
    expect(t[1]).toMatch(/ three$/);
    expect(store.tail('SM-F926B', 10, { root })[0]).toBe('2026-12-30T12:00:00.000Z one');
  });

  it('a device name can never become a path', () => {
    expect(store.safeName('../../etc/passwd')).not.toMatch(/\//);
    expect(store.safeName('')).toBe('unknown');
    store.append('../evil', 'x', { root });
    expect(fs.readdirSync(path.join(root, 'device-logs')).every((f) => !f.includes('/'))).toBe(true);
  });

  it('rotates past the size cap and keeps one previous file', () => {
    const dir = path.join(root, 'device-logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'phone.log'), 'x'.repeat(store.MAX_BYTES + 10) + '\n');
    store.append('phone', 'after rotation', { root });
    expect(fs.existsSync(path.join(dir, 'phone.log.1'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'phone.log'), 'utf8')).toMatch(/after rotation/);
  });

  it('lists devices that have a log', () => {
    store.append('A', 'a', { root }); store.append('B', 'b', { root });
    expect(store.list({ root }).map((d) => d.device).sort()).toEqual(['A', 'B']);
  });
});

describe('the hub routes and the phone sender', () => {
  const hub = fs.readFileSync(path.join(__dirname, '..', 'src', 'device-hub.js'), 'utf8');
  const m = (...p) => fs.readFileSync(path.join(__dirname, '..', 'mobile', 'app', 'src', 'main', 'java', 'engineer', 'myapp', 'gbmobile', ...p), 'utf8').replace(/\r\n/g, '\n');
  const main = m('MainActivity.kt'); const vmk = m('GbViewModel.kt'); const crash = m('LlmCrashReport.kt'); const llm = m('LocalLlm.kt');
  it('/v1/device/log also writes to disk, and keeps a named line from a device not registered yet', () => {
    expect(hub).toMatch(/if \(name\) logStore\.append\(name, lines\);/);
    expect(hub).toMatch(/if \(!d\) return name \? res\.json\(\{ ok: true, stored: lines\.length \}\) : res\.status\(404\)/);
  });
  it('GET /v1/device/logs lists devices or returns a tail, behind authed', () => {
    expect(hub).toMatch(/app\.get\("\/v1\/device\/logs", authed,/);
    expect(hub).toMatch(/logStore\.tail\(name, req\.query\.tail\)/);
  });
  it('every log line waits in an outbox the shipper sends with the phone key, re-queued when it did not arrive', () => {
    expect(vmk).toMatch(/logOutbox\.offerLast\(/);
    expect(vmk).toMatch(/while \(logOutbox\.size > 2000\) logOutbox\.pollFirst\(\)/);
    expect(main).toMatch(/if \(vm\.clusterKey\.isBlank\(\) \|\| vm\.clusterUrl\.isBlank\(\) \|\| vm\.logOutbox\.isEmpty\(\)\) continue/);
    expect(main).toMatch(/apiAwait\("POST", "\/v1\/device\/log", body, 20\)/);
    expect(main).toMatch(/for \(l in batch\.asReversed\(\)\) vm\.logOutbox\.offerFirst\(l\)/);
    expect(main).toMatch(/\n\s+live = this\n\s+startLogShipper\(\)/);
  });
  it('a crash inside the model is reported at the next start, with the step it died in', () => {
    expect(llm).toMatch(/trace\("loading the model/); expect(llm).toMatch(/trace\("generating \(prompt/);
    expect(main).toMatch(/LlmCrashReport\.crumb\(this, "\$\{model\.id\}: \$step"\); vm\.log\("· model/);
    expect(main).toMatch(/LlmCrashReport\.idle\(this\)/);
    expect(main).toMatch(/report\.lines\(\)\.filter \{ it\.isNotBlank\(\) \}\.forEach \{ vm\.log\("! \$it"\) \}/);
    // 1.35 still crashed and the trace showed other threads: decode the CRASHING thread and read the system log.
    expect(crash).toMatch(/val th = threads\[tid\] \?: return null/);
    expect(crash).toMatch(/f == 14 && wt == 2 -> abortMsg = String\(r\.bytes\(\)\)/);
    expect(crash).toMatch(/exec\(arrayOf\("logcat", "-d", "-v", "time", "-t", "3000"\)\)/);
    expect(crash).toMatch(/check failed\|mediapipe\|tflite/);
    expect(crash).toMatch(/!it\.contains\("\/DEBUG"\)/);
    expect(crash).toMatch(/f == 4 && wt == 2\) \{ val fr/);
    expect(crash).toMatch(/getHistoricalProcessExitReasons\(ctx\.packageName, 0, 10\)/);
    expect(crash).toMatch(/recent\.firstOrNull \{ it\.processName == ctx\.packageName \}/);
    expect(crash).toMatch(/ApplicationExitInfo\.REASON_CRASH_NATIVE -> "native crash"/);
  });
});
