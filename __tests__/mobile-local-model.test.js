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

describe('the on-device agent never touches the WebView off its thread (owner 2026-12-27)', () => {
  // compare CODE only: drop // comment tails so a comment mentioning web.url does not count
  const codeOnly = main.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  it('agentTabContext and the list_profiles tool read the cached lastUrl, not web.url', () => {
    const ctx = codeOnly.slice(codeOnly.indexOf('private fun agentTabContext'), codeOnly.indexOf('private fun agentTabContext') + 400);
    expect(ctx).toMatch(/val u = lastUrl/);
    expect(ctx).not.toMatch(/web\.url/);
    const lp = codeOnly.slice(codeOnly.indexOf('"list_profiles" ->'), codeOnly.indexOf('"list_profiles" ->') + 400);
    expect(lp).not.toMatch(/web\.url/);
  });
  it('the only remaining web.url read in code is the share button, which runs on the UI thread', () => {
    expect([...codeOnly.matchAll(/web\.url/g)].length).toBe(1);
    expect(codeOnly.slice(codeOnly.indexOf('private fun doShare'))).toMatch(/web\.url/);
  });
});

describe('the App Map surfaces every scan and the chain trigger (owner 2026-12-27)', () => {
  const screen = mobile('shared', 'src', 'commonMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'AssistantScreen.kt');
  const map = screen.slice(screen.indexOf('val vectorMap = mutableMapOf'), screen.indexOf('\n    )\n', screen.indexOf('val vectorMap = mutableMapOf')));
  const ids = [...map.matchAll(/"([a-z_]+)" to AuditVectorItem\(/g)].map((m) => m[1]);
  it('has far more than the original 15 vectors, each still PENDING', () => {
    expect(ids.length).toBeGreaterThanOrEqual(48);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...map.matchAll(/status = AuditVectorStatus\.PENDING/g)].length).toBe(ids.length);
  });
  it('covers the newest scans and the attack-chain trigger', () => {
    for (const id of ['csrf', 'account_enumeration', 'password_reset', 'path_traversal', 'known_libs', 'data_retention', 'refresh_tokens', 'session_lifecycle', 'uploads', 'dual_tenant', 'graphql', 'web_cache', 'cswsh', 'sse', 'dom_sinks', 'postmessage', 'oauth_oidc', 'cookie_isolation', 'policy_quality', 'api_versions', 'mass_assignment', 'second_order', 'concurrency', 'throttling', 'webauthn', 'prompt_injection', 'attack_chains'])
      expect(ids, id).toContain(id);
  });
  it('every vector added in the 2026-12-27 catalogue names a gb_ tool in its prompt', () => {
    const added = map.slice(map.indexOf('2026-12-27: the full scan and chain catalogue'));
    const prompts = [...added.matchAll(/prompt = "([^"]+)"/g)].map((m) => m[1]);
    expect(prompts.length).toBeGreaterThanOrEqual(36);
    for (const p of prompts) expect(p, p).toMatch(/gb_[a-z_]+/);
  });
});

describe('the director runs in the recon chat and has a UI (owner 2026-12-27)', () => {
  it('a bare target or /recon <target> in the recon chat goes to the director, not the agent', () => {
    expect(main).toMatch(/private fun reconTargetIn\(/);
    expect(main).toMatch(/private fun runDirectorInChat\(/);
    expect(main).toMatch(/runDirectorInChat\(tgt, text\.trim\(\)\); return/);
    const dir = main.slice(main.indexOf('private fun runDirectorInChat'), main.indexOf('private fun runDirectorInChat') + 1800);
    expect(dir).toMatch(/\/v1\/recon\/full/);
    expect(dir).not.toMatch(/assistant\/chats|buildBrain|LocalLlm|OllamaClient/);   // no agent, no model
  });
  it('a predefined recon prompt (a target plus a gb_ tool or a recon verb) is recognised, so a tapped recon never hits the model', () => {
    const fn = main.slice(main.indexOf('private fun reconTargetIn'), main.indexOf('private fun runDirectorInChat'));
    expect(fn).toMatch(/gb_\[a-z_\]\+/);                       // matches a named gb_ tool in the prompt
    expect(fn).toMatch(/execute\|perform\|run\|scan\|audit\|map/i);   // matches the imperative recon verbs
    expect(fn).toMatch(/https\?:\/\//);                          // extracts a URL from inside the worded prompt
  });
  it('every predefined recon prompt resolves to its own target, and never to a host it merely mentions', () => {
    // Runs the app's OWN patterns, read from the Kotlin source, over the prompts the app ships.
    const fn = main.slice(main.indexOf('private fun reconTargetIn'), main.indexOf('private fun runDirectorInChat'));
    const [cmd, bare, url, host, ...signs] = [...fn.matchAll(/Regex\("((?:[^"\\]|\\.)*)"/g)].map((m) => new RegExp(m[1].replace(/\\\\/g, '\\'), 'i'));
    expect(signs).toHaveLength(3);
    const target = (text) => {
      const t = text.trim();
      if (cmd.test(t)) return t.match(cmd)[1];
      if (bare.test(t)) return t;
      const u = (t.match(url) || [])[0] || (t.match(host) || [])[1];
      return u && signs.some((r) => r.test(t)) ? u : null;
    };
    const screen = fs.readFileSync(path.join(__dirname, '../mobile/shared/src/commonMain/kotlin/engineer/myapp/gb/shared/AssistantScreen.kt'), 'utf8');
    const prompts = [...screen.matchAll(/(?:prompt = |onLaunchAudit\()"((?:[^"\\]|\\.)*)"/g)]
      .map((m) => m[1].replace(/\$domain/g, 'target-domain.com').replace(/\$targetUrl/g, 'https://target-domain.com'));
    const withTarget = prompts.filter((p) => p.includes('https://target-domain.com'));
    expect(withTarget.length).toBeGreaterThan(80);
    expect(withTarget.filter((p) => target(p) !== 'https://target-domain.com')).toEqual([]);
    expect(prompts.filter((p) => !p.includes('https://target-domain.com') && target(p) !== null)).toEqual([]);
    expect(target('Scan example.com for open ports')).toBe('example.com');
    expect(target('Run a recon on 10.0.0.5:8080.')).toBe('10.0.0.5:8080');
    expect(target('Audit package.json')).toBe(null);
    expect(target('what does the TLS finding mean?')).toBe(null);
  });
  it('the shared Security category has a Recon training section wired on every surface', () => {
    const shared = mobile('shared', 'src', 'commonMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'SettingsShared.kt');
    expect(shared).toMatch(/private fun ReconTrainingSection\(/);
    expect(shared).toMatch(/onLoadReconTraining/);
    const main2 = main;
    const desk = mobile('desktop', 'src', 'main', 'kotlin', 'engineer', 'myapp', 'gb', 'desktop', 'DesktopScreens.kt');
    const web = mobile('shared', 'src', 'wasmJsMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'WebRepo.kt');
    for (const [name, src] of [['phone', main2], ['desktop', desk], ['web', web]]) {
      for (const p of ['/v1/recon/dataset', '/v1/recon/collect', '/v1/recon/train', '/v1/recon/full']) expect(src, `${name} ${p}`).toContain(p);
    }
  });
});

describe('the trained agent model is one tap on the phone', () => {
  /* 2026-12-30: round r-my92lg2b-9qo9 converted to gb-agent.task (516,094,641 bytes) and hosted on the
     download page. The catalog entry is what the phone downloads; its size is the progress fallback. */
  const catalog = mobile('app', 'src', 'main', 'java', 'engineer', 'myapp', 'gbmobile', 'ModelManager.kt');
  it('points at the shared model on the download page, ChatML', () => {
    const first = catalog.slice(catalog.indexOf('"gb-agent"'), catalog.indexOf('"qwen-0_5b"'));
    expect(first).toMatch(/"gb-agent", "Ghost Browser agent — trained · no token · ~520 MB", 522,/);
    expect(first).toMatch(/"https:\/\/my-app\.engineer\/download\/ghost-browser\/model\/gb-agent\.task"/);
    expect(first).toMatch(/"chatml"/);
  });
});

describe('Custom on-device model has a URL field', () => {
  /* Owner 2026-12-30: "when i select custom i dont get a form to fill in the url". vm.customUrl was read by
     the download but nothing on any screen ever set it, so Custom always said "paste a .task URL". */
  const shared = fs.readFileSync(path.join(__dirname, '..', 'mobile', 'shared', 'src', 'commonMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'SettingsShared.kt'), 'utf8').replace(/\r\n/g, '\n');
  const shell = mobile('app', 'src', 'main', 'java', 'engineer', 'myapp', 'gbmobile', 'ui', 'AppShell.kt');
  it('the shared Settings page shows a URL field when Custom is picked and reports every edit', () => {
    // The field lives on the "On this phone" card since the AI model became a carousel; Settings hands it the callback.
    const card = fs.readFileSync(path.join(__dirname, '..', 'mobile', 'shared', 'src', 'commonMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'AiModelCarousel.kt'), 'utf8').replace(/\r\n/g, '\n');
    expect(card).toMatch(/if \(local\.isCustom\.value\) \{[\s\S]{0,200}OutlinedTextField\(local\.customUrl\.value, \{ local\.customUrl\.value = it; act\.onCustomUrl\(it\.trim\(\)\) \}/);
    expect(shared).toMatch(/LocalModelActions\(h\.onSetUseLocal,[^\n]*\{ u -> h\.onSetCustomModelUrl\?\.invoke\(u\) \}\)/);
  });
  it('the phone marks Custom by its catalog id and fills the saved URL back in', () => {
    expect(shell).toMatch(/local\.isCustom\.value = engineer\.myapp\.gbmobile\.ModelCatalog\.models\.getOrNull\(ui\.modelIndex\.value\)\?\.id == "custom"/);
    expect(shell).toMatch(/local\.customUrl\.value = ui\.customUrl\.value/);
    expect(shell).toMatch(/onSetCustomModelUrl = sa\.onSetCustomModelUrl/);
  });
  it('an edit lands in vm.customUrl, the value the download reads', () => {
    expect(main).toMatch(/onSetCustomModelUrl = \{ u -> vm\.customUrl = u; settingsUi\.customUrl\.value = u \}/);
    expect(main).toMatch(/val url = if \(m\.id == "custom"\) vm\.customUrl else m\.url/);
    expect(main).toMatch(/settingsUi\.customUrl\.value = vm\.customUrl/);
  });
});

describe('Re-download downloads again', () => {
  /* Owner 2026-12-30: "i keep pressing the redownload and noting is happening". startModelDownload returned with
     "already downloaded" whenever the file existed, so a replaced model on the download page never reached the phone. */
  it('a press is never short-circuited by the file already being there', () => {
    const start = main.slice(main.indexOf('private fun startModelDownload('), main.indexOf('private fun doSignIn('));
    expect(start).not.toMatch(/already downloaded/);
    expect(start).not.toMatch(/models\.isReady\(m\.id\)/);
    expect(start).toMatch(/models\.download\(m\.id, url, m\.sizeMb, vm\.hfToken,/);
    expect(start).toMatch(/if \(settingsUi\.modelProgress\.value in 0\.\.100\) \{ vm\.log\("● a model download is already running"\); return \}/);
  });
});

describe('the trained model is driven the way it was trained', () => {
  /* Owner 2026-12-30: "it gives unrelated respons and its not doing the job". The phone sent AgentCore's prompt (other
     tool names, {"reply"}, 1024 tokens, sampled); the model was trained on the hub's localPrompt.js/student.js turns. */
  const sp = fs.readFileSync(path.join(__dirname, '..', 'mobile', 'shared', 'src', 'commonMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'StudentPrompt.kt'), 'utf8').replace(/\r\n/g, '\n');
  const lp = fs.readFileSync(path.join(__dirname, '..', 'src', 'localPrompt.js'), 'utf8');
  const llm = mobile('app', 'src', 'main', 'java', 'engineer', 'myapp', 'gbmobile', 'LocalLlm.kt');
  const cat = mobile('app', 'src', 'main', 'java', 'engineer', 'myapp', 'gbmobile', 'ModelManager.kt');
  it('the system prompt is localPrompt.systemFor word for word', () => {
    for (const line of ['You act inside a real browser that is already signed in. You see a page by calling look, which',
      'numbers everything clickable; you act by those numbers, and they are only valid until the page',
      'changes. When you are not sure what is on screen, look again.', 'Answer with exactly one JSON object and nothing else:']) {
      expect(lp).toContain(line);
      expect(sp).toContain(line);
    }
    expect(sp).toMatch(/"You are Ghost Browser working as \$role" \+ \(if \(site\.isNotBlank\(\)\) " in the \$site profile" else ""\) \+ "\."/);
  });
  it('the user message and its windows are userFor / observedOf', () => {
    expect(lp).toMatch(/return `GOAL: \$\{goal\}\\n\\nSEEN SO FAR:\\n\$\{seen\.join\('\\n'\) \|\| '- nothing yet'\}`/);
    expect(sp).toMatch(/"GOAL: \$goal\\n\\nSEEN SO FAR:\\n" \+ \(if \(seen\.isEmpty\(\)\) "- nothing yet"/);
    expect(sp).toMatch(/const val MAX_OBS = 600/); expect(sp).toMatch(/const val MAX_MARKS = 6000/);
    expect(sp).toMatch(/const val MAX_CONTENT = 6000/); expect(sp).toMatch(/const val MAX_HISTORY = 6/);
    expect(sp).toMatch(/val OBSERVE = setOf\("read", "open", "look", "click", "scroll", "note", "blocked"\)/);
  });
  it('every catalogue line is a tool the phone runs, and finish ends the job', () => {
    for (const t of ['look', 'read', 'click_text', 'run_script', 'press_key', 'wait_for', 'open', 'click', 'type', 'scroll', 'back', 'current_url', 'google', 'dig', 'note']) {
      expect(sp).toMatch(new RegExp(`"${t}\\(`));
      expect(main).toMatch(new RegExp(`"${t}" -> `));
    }
    expect(main).toMatch(/if \(name == "finish"\) return a\.optString\("summary"\)/);
    expect(main).toMatch(/else -> StudentPrompt\.Obs\("blocked", "refused \$name — this phone does not have it"\)/);
  });
  it('only the trained model takes the student path, with 4096 tokens and greedy decoding', () => {
    expect(cat).toMatch(/maxTokens = 1280, trained = true/);
    expect(main).toMatch(/LocalLlm\(this, models\.path\(vm\.selectedModel\), model\.family, model\.maxTokens, greedy = model\.trained,/);
    expect(main).toMatch(/else if \(model\.trained\) reply = runStudent\(local!!, text, vm\.currentProfile\.value \?: "default", host, model\.maxTokens\)\n\s+else AgentCore\.run\(host\)/);
    expect(llm).toMatch(/setTopK\(1\)\.setTemperature\(0\.0f\)/);
    expect(llm).toMatch(/\.setMaxTokens\(maxTokens\)/);
  });
});

describe('the prompt fits the 2048 window the way training fitted it', () => {
  /* 2026-12-30: the 4096 file crashed the phone while loading; the 2048 file needs the prompt fitted (hub
     evaluate.fit_messages: oldest observations first, the end of the newest page last). */
  const sp = fs.readFileSync(path.join(__dirname, '..', 'mobile', 'shared', 'src', 'commonMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'StudentPrompt.kt'), 'utf8').replace(/\r\n/g, '\n');
  it('drops the oldest observations first, then cuts the newest block, within a budget tied to the window', () => {
    expect(sp).toMatch(/if \(rows\.size > 1\) \{ rows = rows\.drop\(1\); continue \}/);
    expect(sp).toMatch(/fun budgetFor\(maxTokens: Int\): Int = \(maxTokens - 160\) \* 4/);
    expect(main).toMatch(/brain\.chat\(system, fitted\(seen\)\)/);
    expect(main).toMatch(/brain\.fits\(system, user\)\) return user/);
    expect(main).toMatch(/val budget = StudentPrompt\.budgetFor\(maxTokens\)/);
  });
});

describe('a replaced model never meets the old weight cache', () => {
  /* 2026-12-30, apps 1.32-1.36: "Cannot reserve space in a cache that isn't building". The engine finds its cache by the
     model's file name, so every re-downloaded model crashed the app while loading. Behaviour: ModelCacheTest.kt. */
  const llm = mobile('app', 'src', 'main', 'java', 'engineer', 'myapp', 'gbmobile', 'LocalLlm.kt');
  it('the cache is checked before the engine is created', () => {
    const at = llm.indexOf('ModelCache.prepare(java.io.File(modelPath), listOf(ctx.cacheDir))');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(llm.indexOf('LlmInference.createFromOptions('));
  });
});

describe('Gemma 4 on the phone (2026-12-31)', () => {
  /* The job test: Gemma 4 E2B did the steps of every job, the 0.5B and 1.5B none. It runs in another engine (LiteRT-LM). */
  const cat = mobile('app', 'src', 'main', 'java', 'engineer', 'myapp', 'gbmobile', 'ModelManager.kt');
  const gemma = mobile('app', 'src', 'main', 'java', 'engineer', 'myapp', 'gbmobile', 'GemmaLlm.kt');
  it('is the first model in the list and downloads without a token', () => {
    const first = cat.slice(cat.indexOf('val models = listOf('), cat.indexOf('"gb-agent"'));
    expect(first).toMatch(/"gemma4-e2b"/);
    expect(first).toMatch(/https:\/\/huggingface\.co\/litert-community\/gemma-4-E2B-it-litert-lm\/resolve\/main\/gemma-4-E2B-it\.litertlm/);
    expect(first).not.toMatch(/, true/);
  });
  it('a dropped download goes on where it stopped', () => {
    expect(cat).toMatch(/setRequestProperty\("Range", "bytes=\$had-"\)/);
    expect(cat).toMatch(/FileOutputStream\(tmp, append\)/);
  });
  it('a graphics chip that takes the app down is not tried again: noted BEFORE the load, on disk', () => {
    expect(gemma.indexOf('putString(key, "trying").commit()')).toBeGreaterThan(0);
    expect(gemma.indexOf('putString(key, "trying").commit()')).toBeLessThan(gemma.indexOf('GemmaEngine.load(modelPath, true'));
    expect(gemma).toMatch(/== "trying"\) sp\.edit\(\)\.putString\(key, "cpu"\)\.commit\(\)/);
  });
  it('the answer is checked against what was read, and the page is read as a list', () => {
    expect(main).toMatch(/fun reply\(answer: String\) = GemmaSteps\.checked\(answer, read\)\.also \{ logStep\("answer", it\) \}/);
    expect(main).toMatch(/logStep\("calls \$name", a\.toString\(\)\)/);   // the hub keeps the phone's log: every step can be read back
    // A finish without the numbers the owner asked for goes back to the model, twice at most; the best answer is kept.
    expect(main).toMatch(/if \(more == null \|\| sentBack >= 2\) return if \(anyLead\(\)\) leads\(\) else reply\(best\)/);
    expect(main).toMatch(/window\.__gb\.entries\(\)/);
  });
  it('the chat can be used without a Ghost Browser connection when the model is on the phone (Send stayed grey)', () => {
    const screen = mobile('shared', 'src', 'commonMain', 'kotlin', 'engineer', 'myapp', 'gb', 'shared', 'AssistantScreen.kt');
    expect(screen).toMatch(/fun canAnswer\(\) = connected\.value \|\| onDevice\.value\.isNotBlank\(\)/);
    expect(screen).toMatch(/Composer\(live != null, ui\.canAnswer\(\)/);
    expect(screen).toMatch(/if \(!ui\.canAnswer\(\)\) ConnectCard/);
    expect(main).toMatch(/onSetUseLocal = \{[^}]*showOnDeviceModel\(\) \}/);
    expect((main.match(/^ +showOnDeviceModel\(\)$/gm) || []).length).toBe(2);
  });
  it('downloading a model also chooses it (Gemma was downloaded and the old small model went on answering)', () => {
    const dl = main.slice(main.indexOf('private fun startModelDownload('), main.indexOf('private fun doSignIn('));
    expect(dl.indexOf('vm.selectedModel = m.id')).toBeGreaterThan(0);
    expect(dl.indexOf('vm.selectedModel = m.id')).toBeLessThan(dl.indexOf('models.download('));
  });
});
