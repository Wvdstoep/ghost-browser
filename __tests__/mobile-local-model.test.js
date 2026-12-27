/*
 * mobile-local-model.test.js (owner 2026-12-27).
 *
 * THE BUG: on the phone, with a model downloaded and "Use on-device model" switched on, the assistant chat still
 * answered with the Ollama model set on the cluster. The switch was read only by the older agent chat
 * (sendAgentMessage → buildBrain); the assistant screen everyone uses (assistantSend) always posted to the cluster
 * assistant, which runs on the cluster's model. These hold the fix in the Kotlin source, and the Settings ▸ Security
 * page that came in the same release.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const mobile = (...p) => fs.readFileSync(path.join(__dirname, '..', 'mobile', ...p), 'utf8').replace(/\r\n/g, '\n');
const main = mobile('app', 'src', 'main', 'java', 'engineer', 'myapp', 'gbmobile', 'MainActivity.kt');

describe('the on-device model means on-device', () => {
  const send = main.slice(main.indexOf('private fun assistantSend(text: String)'), main.indexOf('private fun assistantSend(text: String)') + 2500);
  it('the assistant chat checks the on-device switch BEFORE it posts anything to the cluster assistant', () => {
    expect(send.indexOf('if (vm.useLocal) { runLocalAssistantTurn(text); return }')).toBeGreaterThan(0);
    expect(send.indexOf('if (vm.useLocal) { runLocalAssistantTurn(text); return }')).toBeLessThan(send.indexOf('/v1/assistant/chats'));
  });
  it('a local turn runs the downloaded model on this phone and never the cluster or an Ollama client', () => {
    const local = main.slice(main.indexOf('private fun runLocalAssistantTurn('), main.indexOf('private fun runOnDeviceReconTurn('));
    expect(local).toMatch(/LocalLlm\(this, models\.path\(vm\.selectedModel\)/);
    expect(local).toMatch(/AgentCore\.run\(host\)/);
    expect(local).not.toMatch(/ClusterLlm|OllamaClient|apiAwait\("POST", "\/v1\/assistant/);
  });
  it('no downloaded model is said out loud, never a silent fall back to the cluster model', () => {
    const local = main.slice(main.indexOf('private fun runLocalAssistantTurn('), main.indexOf('private fun runOnDeviceReconTurn('));
    expect(local.indexOf('if (!models.isReady(vm.selectedModel))')).toBeLessThan(local.indexOf('LocalLlm('));
    expect(local).toMatch(/is not downloaded on this phone yet/);
  });
  it('the release carries it: the phone version moved past 1.15', () => {
    const gradle = mobile('app', 'build.gradle.kts');
    const code = Number((gradle.match(/versionCode = (\d+)/) || [])[1]);
    expect(code).toBeGreaterThanOrEqual(136);
  });
});

describe('Settings ▸ Security in every surface', () => {
  const shared = mobile('shared', 'src', 'commonMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'SettingsShared.kt');
  it('the shared page has the category, shown when the host can load it', () => {
    expect(shared).toMatch(/if \(h\.onLoadSecurity != null\) add\("Security"\)/);
    for (const f of ['private fun AuditSection(', 'private fun SignInsSection(', 'private fun ScopeSection(', 'private fun ProtectionsSection(']) expect(shared).toContain(f);
  });
  it('phone, desktop and web each load /v1/audit, /v1/device/tokens and /v1/recon/scope and can revoke a sign-in', () => {
    const desk = mobile('desktop', 'src', 'main', 'kotlin', 'engineer', 'myapp', 'gb', 'desktop', 'DesktopScreens.kt');
    const web = mobile('shared', 'src', 'wasmJsMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'WebRepo.kt');
    for (const [name, src] of [['phone', main], ['desktop', desk], ['web', web]]) {
      for (const p of ['/v1/audit?limit=30', '/v1/device/tokens', '/v1/recon/scope']) expect(src, `${name} ${p}`).toContain(p);
      expect(src, name).toMatch(/"DELETE", "\/v1\/device\/tokens\/"/);
    }
    const webMain = mobile('shared', 'src', 'wasmJsMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'Main.kt');
    expect(webMain).toMatch(/onLoadSecurity = \{ repo\.loadSecurity\(s\.security\) \}/);
    expect(desk).toMatch(/onLoadSecurity = \{ loadSecurity\(s\.security\) \}/);
    expect(main).toMatch(/onLoadSecurity = \{ loadSecurity\(\) \}/);
  });
});
