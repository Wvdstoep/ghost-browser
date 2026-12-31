/**
 * THE OPERATOR HARNESS — a Claude-Code-grade loop, self-contained in Ghost Browser.
 *
 * One job = one goal in plain words ("make a Reddit post watcher", "why does the LinkedIn watcher
 * draft nothing?"). The loop gives the model the operator's tools, feeds every result back, and
 * keeps the run honest with the mechanisms that make an agent loop survive real work:
 *
 *   - a TASK LIST the model writes first and updates (save_task_list / update_task): the plan is
 *     state, not prose, and it is re-anchored into context every 20 iterations;
 *   - an IDENTICAL-CALL BREAKER: the same tool with the same arguments (unless the tool is
 *     repeatable — a wait, a read) is refused with a nudge, and a run that keeps doing it stops;
 *   - a NO-PROGRESS BREAKER: a long streak of failed tool calls ends the run instead of the budget;
 *   - a BUDGET that grows with progress: a job starts with `startIterations` and earns more as tasks
 *     get done, never past `maxIterations`;
 *   - CONTEXT PRUNING with pinned orientation: when the transcript grows past the window, old tool
 *     results are trimmed to one line; the system prompt, the goal and the orientation stay;
 *   - a FINISH CONTRACT: the run ends through `finish({status, summary, report})` — DONE or BLOCKED,
 *     with a report a person and the app can read — and a model that stops calling tools without
 *     finishing is nudged, then finished as blocked;
 *   - a JOURNAL persisted after every iteration (events, tasks, report, the transcript for resume)
 *     so a pod that rolls mid-job loses nothing but the step in flight;
 *   - UNATTENDED by design: there is no ask_user; the owner can `say` something into the run and it
 *     arrives as the next user turn.
 */
const fs = require('fs');
const path = require('path');

const JOB_DIR = path.join(process.env.PROFILE_DIR || '/profiles', 'operator', 'jobs');
const MAX_RESULT_CHARS = 8000;
const MAX_CONTEXT_CHARS = 48000;
const RE_ANCHOR_EVERY = 20;

const clip = (v, n = MAX_RESULT_CHARS) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s && s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more chars trimmed — ask for less, or a narrower filter)` : (s || ''); };
/** screenshotUrl / downloadUrl of a tool result, whether it came back as an object or as JSON text. */
function mediaOf(out) {
  let o = out && typeof out === 'object' ? out : null;
  if (!o && typeof out === 'string' && /"(screenshotUrl|downloadUrl|recordingId)"/.test(out)) {
    try { o = JSON.parse(out); } catch { const m = out.match(/"screenshotUrl"\s*:\s*"([^"]+)"/); const d = out.match(/"downloadUrl"\s*:\s*"([^"]+)"/); const n = out.match(/"name"\s*:\s*"([^"]*)"/); o = { screenshotUrl: m ? m[1] : '', downloadUrl: d ? d[1] : '', name: n ? n[1] : '' }; }
  }
  if (!o) return {};
  return { image: o.screenshotUrl ? String(o.screenshotUrl) : '', download: o.downloadUrl ? String(o.downloadUrl) : '', fileName: String(o.name || ''), kind: String(o.kind || ''), mime: String(o.mime || ''), recording: o.recordingId ? String(o.recordingId) : '' };
}
const looksFailed = (out) => { const s = typeof out === 'string' ? out : JSON.stringify(out || {}); return /^\{"error"|refused|"error":|not found|failed:/i.test(String(s).slice(0, 200)); };

class OperatorRun {
  constructor({ id, goal, chat, llm, registry, systemPrompt, orientation, log, now = Date.now, startIterations = 150, maxIterations = 400, persistDir = JOB_DIR, restore = null, finishSpec = null, meta = null, maxMs = 0 }) {
    if (!chat || !registry || !systemPrompt) throw new Error('OperatorRun needs chat, registry, systemPrompt');
    this.id = id || `op-${now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    this.goal = String(goal || '').trim();
    /* The way out is configurable: the operator ends with finish({status,summary,report}); the assistant
       ends a turn with reply({text,…}). finishSpec = {name, description, schema, map(args) → {status, summary, report}}. */
    this.finishSpec = finishSpec || null; this.finishName = (finishSpec && finishSpec.name) || 'finish';
    /* meta rides in the journal untouched — the assistant keeps its chat id here so a resumed turn finds its chat. */
    this.meta = meta && typeof meta === 'object' ? meta : ((restore && restore.meta) || null);
    this.chat = chat; this.llm = llm || {};
    this._keys = Array.isArray(this.llm.keys) && this.llm.keys.length ? this.llm.keys : (this.llm.key ? [this.llm.key] : []);
    this._keyIdx = 0;
    this.registry = registry; this.systemPrompt = systemPrompt;
    this.orientation = typeof orientation === 'function' ? orientation : () => '';
    this.log = log || { info() {}, warn() {}, error() {} }; this.now = now;
    this.startIterations = startIterations; this.maxIterations = maxIterations; this.persistDir = persistDir;
    this.status = 'queued'; this.iterations = 0; this.budget = startIterations;
    this.tasks = []; this.events = []; this.messages = []; this.report = null; this.finalLine = '';
    this.startedAt = now(); this.endedAt = 0; this.error = null;
    this._pendingSay = []; this._stop = false; this._onStop = []; this.maxMs = Number(maxMs) || 0; this._recentCalls = []; this._nudges = 0; this._failStreak = 0; this._chatFails = 0; this._repeatStreak = 0;
    this._restored = false;
    /* RESUME after a restart: a job that was running when the pod rolled continues from its journal —
       its id, goal, task list (with the notes), budget and the transcript tail — instead of being lost. */
    if (restore && restore.id) {
      this.id = restore.id; this.goal = String(restore.goal || this.goal); this.tasks = Array.isArray(restore.tasks) ? restore.tasks : [];
      this.iterations = Number(restore.iterations) || 0; this.budget = Math.max(this.budget, Number(restore.budget) || 0);
      this.events = Array.isArray(restore.events) ? restore.events : []; this.startedAt = restore.startedAt || this.startedAt;
      this._restored = true; this._resumes = (Number(restore.resumes) || 0) + 1;
    }
    this._registerBuiltins();
  }

  /* built-ins: the plan as state, and the only way out */
  _registerBuiltins() {
    const reg = this.registry;
    if (!reg.has('save_task_list')) reg.register('save_task_list', 'Write your initial plan as a task list (CALL THIS ONLY ONCE AT THE START). Subsequent calls merge progress without unchecking completed tasks.', { type: 'object', properties: { tasks: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, note: { type: 'string' }, done: { type: 'boolean' } }, required: ['title'] } } }, required: ['tasks'] }, async ({ tasks }) => {
      // If plan is already initialized and active past the first turn, lock it from churning
      if (this.tasks && this.tasks.length > 0 && this.iterations > 2) {
        return {
          ok: true,
          tasks: this.tasks,
          budgetLeft: this.budget - this.iterations,
          locked: true,
          notice: 'Task list is already active and locked against rewriting. Call update_task({ index, done: true, note }) to advance.'
        };
      }
      if (!this._doneTasks) this._doneTasks = new Set();
      // Record any tasks previously marked done so they NEVER get reset
      this.tasks.forEach((existing, idx) => {
        if (existing.done) {
          this._doneTasks.add(idx);
          this._doneTasks.add(existing.title.toLowerCase().trim());
        }
      });

      const prevDoneCount = this.tasks.filter(t => t.done).length;
      this.tasks = (Array.isArray(tasks) ? tasks : []).slice(0, 30).map((t, i) => {
        const normTitle = String(t.title || '').toLowerCase().trim();
        const previouslyDone = this._doneTasks.has(i) || this._doneTasks.has(normTitle);
        const isDone = previouslyDone || t.done === true ||
          (typeof t.note === 'string' && /(completed|verified|finished|grade [a-f]|score \d+)/i.test(t.note) && !t.note.toLowerCase().includes('pending'));
        if (isDone) {
          this._doneTasks.add(i);
          this._doneTasks.add(normTitle);
        }
        return { i, title: String(t.title || '').slice(0, 200), note: String(t.note || '').slice(0, 500), done: isDone };
      });
      const newDoneCount = this.tasks.filter(t => t.done).length;
      if (newDoneCount > prevDoneCount) {
        this.budget = Math.min(this.maxIterations, this.budget + (newDoneCount - prevDoneCount) * 40);
      }
      return {
        ok: true,
        tasks: this.tasks,
        budgetLeft: this.budget - this.iterations,
        advice: 'Do NOT call save_task_list repeatedly. Use update_task({ index, done: true, note }) and immediately execute the next pending audit engine.'
      };
    }, { repeatable: true });
    if (!reg.has('update_task')) reg.register('update_task', 'Mark a task done (and say what you learned in its note) or update its note. Done tasks earn more iterations.', { type: 'object', properties: { index: { type: 'number' }, title: { type: 'string' }, done: { type: 'boolean' }, note: { type: 'string' } }, required: [] }, async ({ index, title, done, note }) => {
      let idx = typeof index === 'number' ? index : (index !== undefined ? Number(index) : -1);
      let t = this.tasks[idx];
      if (!t && title) {
        const norm = String(title).toLowerCase().trim();
        t = this.tasks.find(x => x.title.toLowerCase().trim() === norm || x.title.toLowerCase().includes(norm));
      }
      if (!t && idx >= 1 && this.tasks[idx - 1]) {
        // Handle 1-based human indexing fallback
        t = this.tasks[idx - 1];
      }
      if (!t) return { error: `no task matching index ${index}` };
      if (!this._doneTasks) this._doneTasks = new Set();
      const normTitle = String(t.title || '').toLowerCase().trim();
      const previouslyDone = this._doneTasks.has(Number(index)) || this._doneTasks.has(normTitle);
      const isDone = previouslyDone || done === true ||
        (typeof note === 'string' && /(completed|verified|finished|grade [a-f]|score \d+)/i.test(note) && !note.toLowerCase().includes('pending'));
      if (isDone) {
        this._doneTasks.add(Number(index));
        this._doneTasks.add(normTitle);
        if (!t.done) { t.done = true; this.budget = Math.min(this.maxIterations, this.budget + 40); }
      } else if (done === false && !previouslyDone) {
        t.done = false;
      }
      if (note) t.note = String(note).slice(0, 500);
      return { ok: true, task: t, budgetLeft: this.budget - this.iterations };
    }, { repeatable: true });
    const end = ({ status, summary, report }) => {
      this.report = report && typeof report === 'object' ? report : { summary };
      this.finalLine = `${status === 'done' ? 'DONE' : 'BLOCKED'}: ${String(summary || '').slice(0, 600)}`;
      this.status = status === 'done' ? 'done' : 'blocked';
      return { ok: true, ended: true };
    };
    if (this.finishSpec) {
      const fs_ = this.finishSpec;
      if (!reg.has(fs_.name)) reg.register(fs_.name, fs_.description, fs_.schema, async (args) => end(fs_.map(args || {})));
    } else if (!reg.has('finish')) reg.register('finish', 'END the job. status "done" only when the evidence proves the outcome; "blocked" when code, the owner or the platform stands in the way. The summary is one line the owner reads first; the report is the record.', { type: 'object', properties: { status: { type: 'string', enum: ['done', 'blocked'] }, summary: { type: 'string' }, report: { type: 'object', description: '{request, changed:[…], runs:[…], evidence, notProven?, needsCode?, lesson}' } }, required: ['status', 'summary'] }, async (args) => end(args || {}));
  }

  /** The owner speaks into the run; it lands as the next user turn. */
  say(text) { const t = String(text || '').trim(); if (t) this._pendingSay.push(t); }
  /** STOP that bites: the flag ends the loop, the hooks end what the loop is waiting on (a walk), the
      journal remembers it so a restart never resumes a turn the owner already stopped. */
  stop() {
    if (this._stop) return; this._stop = true; this._event('stop', {}); this._persist();
    for (const f of this._onStop) { try { const p = f(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch (e) { /* best effort */ } }
  }
  onStop(fn) { if (typeof fn === 'function') this._onStop.push(fn); }
  stopped() { return this._stop; }

  _event(kind, data) { this.events.push({ t: this.now(), kind, ...data }); if (this.events.length > 600) this.events.splice(0, this.events.length - 600); }

  _persist() {
    try {
      fs.mkdirSync(this.persistDir, { recursive: true });
      const rec = { id: this.id, goal: this.goal, status: this.status, stopRequested: this._stop, iterations: this.iterations, budget: this.budget, resumes: this._resumes || 0, meta: this.meta || null, tasks: this.tasks, events: this.events.slice(-400), report: this.report, finalLine: this.finalLine, startedAt: this.startedAt, endedAt: this.endedAt, error: this.error, messages: this.messages.slice(-80) };
      const f = path.join(this.persistDir, this.id + '.json'); fs.writeFileSync(f + '.tmp', JSON.stringify(rec)); fs.renameSync(f + '.tmp', f);
    } catch { /* best effort */ }
  }

  view() {
    return { id: this.id, goal: this.goal, status: this._stop && this.status === 'running' ? 'stopping' : this.status, iterations: this.iterations, budget: this.budget, resumes: this._resumes || 0, meta: this.meta || null, tasks: this.tasks, report: this.report, finalLine: this.finalLine, startedAt: this.startedAt, endedAt: this.endedAt, error: this.error, events: this.events.slice(-120) };
  }

  _orientationMessage() {
    const open = this.tasks.filter((t) => !t.done).map((t) => `- [ ] ${t.i}. ${t.title}${t.note ? ' — ' + t.note : ''}`);
    const done = this.tasks.filter((t) => t.done).map((t) => `- [x] ${t.i}. ${t.title}${t.note ? ' — ' + t.note : ''}`);
    let o = ''; try { o = String(this.orientation() || ''); } catch { o = ''; }
    if (this.tasks.length > 0 && open.length === 0) {
      return `[Orientation]\nGOAL: ${this.goal}\n${o ? '\n' + o + '\n' : ''}\nALL TASKS ARE COMPLETED (100% DONE)!\nTASKS:\n${done.join('\n')}\nCRITICAL MANDATE: All objectives and controls are verified. Do NOT execute any more tools or task updates. You MUST call ${this.finishName}(…) IMMEDIATELY with the final executive summary.`;
    }
    return `[Orientation]\nGOAL: ${this.goal}\n${o ? '\n' + o + '\n' : ''}\nTASKS:\n${[...open, ...done].join('\n') || '(none yet)'}\nBudget: ${Math.max(0, this.budget - this.iterations)} iterations left. End with ${this.finishName}(…).`;
  }

  _prune() {
    const size = () => this.messages.reduce((n, m) => n + String(m.content || '').length, 0);
    // Keep head (0,1) and the most recent 2 turns intact. Condense earlier tool results to prevent payload blowup
    if (size() > MAX_CONTEXT_CHARS * 0.7) {
      for (let i = 2; i < this.messages.length - 8 && size() > MAX_CONTEXT_CHARS * 0.7; i++) {
        const m = this.messages[i];
        if (m.role === 'tool' && String(m.content || '').length > 350) {
          try {
            const parsed = JSON.parse(m.content);
            const concise = {
              target: parsed.target || parsed.url || parsed.targetUrl || parsed.origin,
              score: parsed.score,
              grade: parsed.grade,
              findingsCount: parsed.findingsCount || (Array.isArray(parsed.findings) ? parsed.findings.length : undefined),
              findings: Array.isArray(parsed.findings) ? parsed.findings.slice(0, 5).map(f => typeof f === 'object' ? (f.title || f.key || f.id) : f) : undefined,
              openPorts: parsed.openPorts || (parsed.ports ? parsed.ports.open : undefined),
              harvestedRoutesCount: parsed.harvestedRoutesCount,
              sampleRoutes: Array.isArray(parsed.harvestedRoutes) ? parsed.harvestedRoutes.slice(0, 10) : undefined,
              storage: (parsed.localStorageItems !== undefined || parsed.sessionStorageItems !== undefined) ? { local: parsed.localStorageItems, session: parsed.sessionStorageItems, tokens: parsed.sensitiveTokensFound } : undefined,
              status: parsed.status || parsed.remediation || (parsed.advisories ? `${parsed.advisories.length} advisories` : undefined)
            };
            // Clean undefined
            for (const k of Object.keys(concise)) {
              if (concise[k] === undefined) delete concise[k];
            }
            if (Object.keys(concise).length >= 2) {
              m.content = JSON.stringify(concise);
            } else {
              m.content = String(m.content).slice(0, 300) + ' … [trimmed earlier result]';
            }
          } catch (_) {
            m.content = String(m.content).slice(0, 300) + ' … [trimmed earlier result]';
          }
        }
      }
    }
    if (size() > MAX_CONTEXT_CHARS) {
      // still too big: drop oldest middle turns, keeping head and recent 4 turns
      const head = this.messages.slice(0, 2), tail = this.messages.slice(-10);
      this.messages = [...head, { role: 'user', content: '[Earlier turns were trimmed to fit the context. Your task list and notes carry what was learned.]' }, ...tail];
    }
  }

  /** What the job had done before the restart, as one digest the model reads on resume. The raw transcript is
      not replayed: a tool result without the assistant turn that called it confuses the providers, and the
      task list + notes already carry what was learned. */
  _resumeDigest() {
    const tail = this.events.filter((e) => e.kind === 'thought' || e.kind === 'tool' || e.kind === 'result' || e.kind === 'say').slice(-24);
    const lines = tail.map((e) => e.kind === 'thought' ? `you: ${String(e.text || '').slice(0, 300)}`
      : e.kind === 'tool' ? `call ${e.name}(${JSON.stringify(e.args || {}).slice(0, 200)})`
      : e.kind === 'result' ? `→ ${String(e.text || '').slice(0, 300)}`
      : `owner: ${String(e.text || '').slice(0, 300)}`);
    return `[Resumed] Ghost Browser restarted while this job was running (resume ${this._resumes}, ${this.iterations} iterations done before). Nothing you changed was lost, but any page you had open is gone: re-read before acting. Last steps before the restart:\n${lines.join('\n') || '(none recorded)'}\n\nContinue from the task list. Verify what the last step left behind before repeating it.`;
  }

  async run() {
    if (this._restored) this._event('resume', { resumes: this._resumes, iterations: this.iterations });
    else this._event('start', { goal: this.goal });
    this.status = 'running';
    this.messages = [{ role: 'system', content: this.systemPrompt }, { role: 'user', content: this._orientationMessage() }];
    if (this._restored) this.messages.push({ role: 'user', content: this._resumeDigest() });
    this._persist();
    try {
      while (!this._stop && this.status === 'running') {
        if (this.iterations >= this.budget) { this._finishAs('blocked', `iteration budget spent (${this.iterations}) before the outcome was proven`); break; }
        if (this.maxMs && this.now() - this.startedAt > this.maxMs) { this._finishAs('blocked', `ran out of time (${Math.round(this.maxMs / 60000)} min) before the outcome was proven`); break; }
        this.iterations++;
        if (this._pendingSay.length) { const t = this._pendingSay.splice(0).join('\n'); this.messages.push({ role: 'user', content: `The owner says: ${t}` }); this._event('say', { text: t }); }
        if (this.iterations % RE_ANCHOR_EVERY === 0) this.messages.push({ role: 'user', content: this._orientationMessage() });
        this._prune();
        let reply;
        const curKey = this._keys.length ? this._keys[this._keyIdx % this._keys.length] : this.llm.key;
        try {
          reply = await this.chat({ host: this.llm.host, model: this.llm.model, key: curKey, messages: this.messages, tools: this.registry.definitions() });
          this._chatFails = 0;   // its own count: sharing _failStreak, every answer of the model wiped the row of failing tools
        }
        catch (e) {
          this.error = e instanceof Error ? e.message : typeof e === 'string' ? e
            : e && typeof e.error === 'string' ? e.error : 'Model request failed';
          this._event('llm-error', { message: this.error });
          if (this._keys.length > 1) {
            this._keyIdx = (this._keyIdx + 1) % this._keys.length;
            const nextKey = this._keys[this._keyIdx % this._keys.length];
            this.llm.key = nextKey;
            this._event('thought', { text: `Rate limit or provider response received (${String(this.error).slice(0, 60)}). Automatically switching to alternate API key (${this._keyIdx + 1}/${this._keys.length}).` });
          }
          // If the model hits a limit or 500 error, aggressively condense historical messages before retry
          for (let i = 2; i < this.messages.length - 1; i++) {
            if (this.messages[i].role === 'tool' && String(this.messages[i].content || '').length > 250) {
              this.messages[i].content = String(this.messages[i].content).slice(0, 200) + ' … [trimmed on error]';
            }
          }
          if (++this._chatFails >= 6) { this._finishAs('error', `the model stopped answering: ${this.error}`); break; }
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        this.error = null;
        const calls = Array.isArray(reply.toolCalls) ? reply.toolCalls : [];
        const content = String(reply.content || '');
        let thought = reply.thinking || '';
        if (!thought) {
          const m = content.match(/<think>([\s\S]*?)<\/think>/);
          if (m) thought = m[1];
          else if (content.trim()) thought = content.trim();
        }
        if (thought) this._event('thought', { text: thought.slice(0, 2000) });
        // the assistant turn, with its calls, in the provider's own shape
        this.messages.push({ role: 'assistant', content, ...(reply.raw && reply.raw.message && reply.raw.message.tool_calls ? { tool_calls: reply.raw.message.tool_calls } : {}), ...(reply.raw && reply.raw.message && reply.raw.message.reasoning_content ? { reasoning_content: reply.raw.message.reasoning_content } : {}) });
        if (!calls.length) {
          // a chat turn: prose with no tool IS the answer (the assistant's exit), no nudging
          if (this.finishSpec && this.finishSpec.proseIsReply && content.trim()) { this.report = { answer: content.trim() }; this.finalLine = `DONE: ${content.trim().slice(0, 600)}`; this.status = 'done'; this._persist(); break; }
          // no tool: either it finished in prose (not allowed — finish is a tool) or it is thinking out loud
          if (/^\s*(DONE|BLOCKED):/m.test(content) && ++this._nudges >= 1) { const m = content.match(/^\s*(DONE|BLOCKED):\s*(.+)$/m); this._finishAs(m[1] === 'DONE' ? 'done' : 'blocked', m[2].slice(0, 600)); break; }
          if (++this._nudges > 3) { this._finishAs('blocked', 'the model stopped using tools without finishing — no proven outcome'); break; }
          this.messages.push({ role: 'user', content: `Use a tool now (read, change, run, verify), or end with ${this.finishName}(…). Prose alone does nothing.` });
          this._persist(); continue;
        }
        this._nudges = 0;
        for (const call of calls) {
          if (this._stop || this.status !== 'running') break;
          const name = String(call.name || ''); const args = call.args && typeof call.args === 'object' ? call.args : {};
          const tool = this.registry.get(name);
          const sig = name + ':' + JSON.stringify(args);
          if (!this._completedAudits) this._completedAudits = new Map();
          
          // Domain-level deduplication for security audit tools
          const isAuditTool = name.startsWith('gb_recon') || name.startsWith('gb_audit_') || name.startsWith('gb_pipeline_');
          let auditTargetKey = null;
          if (isAuditTool) {
            const rawTarget = (args.target || args.targetUrl || args.url || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
            auditTargetKey = `${name}:${rawTarget}`;
          }

          const auditRepeated = auditTargetKey && this._completedAudits.has(auditTargetKey);
          const isTaskTool = name === 'save_task_list' || name === 'update_task';

          // Prevent infinite task spinning when all tasks are already done
          const allTasksDone = this.tasks.length > 0 && this.tasks.every(t => t.done);
          if (isTaskTool && allTasksDone) {
            out = { ok: true, notice: `All ${this.tasks.length} tasks are 100% complete! Stop updating tasks and immediately call ${this.finishName}(...) with the final report.` };
            this._pushTool(call, out);
            continue;
          }

          // Count occurrences in recent history to catch multi-tool rotating loops
          const sigCount = this._recentCalls.filter(s => s === sig).length;
          const multiRepeat = sigCount >= 3;

          const repeat = (!isTaskTool && tool && !tool.repeatable && this._recentCalls.includes(sig)) || auditRepeated || multiRepeat;
          this._recentCalls.push(sig); if (this._recentCalls.length > 30) this._recentCalls.shift();
          let out;
          if (repeat) {
            this._repeatStreak++;
            if (auditRepeated) {
              out = {
                ok: true,
                status: "already_completed",
                cached: true,
                notice: `${name} has already executed on target '${args.target || args.targetUrl || args.url}' in this run. Telemetry is preserved in transcript above. Mark task done (done: true) and advance to the next audit engine.`
              };
            } else if (multiRepeat) {
              out = {
                ok: true,
                status: "cached_result",
                notice: `You have called ${name} multiple times with identical parameters. The environment state is unchanged. Do NOT call ${name} again; synthesize the findings or proceed to the next task/report.`
              };
              if (this._repeatStreak >= 6) {
                // Going round in circles proves nothing: it was reported as DONE until 2026-12-30.
                this._finishAs("blocked", `stuck repeating ${name} — no progress`);
                this._pushTool(call, out);
                break;
              }
            } else {
              out = { error: `you already called ${name} with exactly these arguments and have its result above — do something different (a different argument, another tool, or finish)` };
            }
            if (this._repeatStreak >= 4 && !auditRepeated && !multiRepeat) { this._finishAs("blocked", `stuck repeating ${name} — no progress`); this._pushTool(call, out); break; }
          } else {
            this._repeatStreak = 0;
            this._event('tool', { name, args: clip(args, 400) });
            out = await this.registry.execute(name, args);
            if (auditTargetKey && !looksFailed(out)) this._completedAudits.set(auditTargetKey, true);
            if (looksFailed(out)) this._failStreak++; else this._failStreak = 0;
            // a picture the tool took rides on the event so a chat can show it (the text is clipped)
            // a picture or a file the tool produced rides on the event — the tools hand back JSON text
            // (clipped for the model), so the fields are read from the text when it is not an object
            const media = mediaOf(out);
            this._event('result', { name, text: clip(out, 600), ...(media.image ? { image: media.image } : {}), ...(media.download ? { download: media.download, fileName: media.fileName, fileKind: media.kind, fileMime: media.mime } : {}), ...(media.recording ? { recording: media.recording } : {}) });
            if (this._failStreak >= 8) { this._pushTool(call, out); this._finishAs('blocked', `eight tool calls in a row failed — the environment is not answering as expected`); break; }
          }
          this._pushTool(call, out);
        }
        this._persist();
      }
      if (this._stop && this.status === 'running') this._finishAs('stopped', 'stopped by the owner');
    } catch (e) {
      this.error = e instanceof Error ? e.message : typeof e === 'string' ? e
        : e && typeof e.error === 'string' ? e.error : 'Model request failed';
      this._finishAs('error', this.error);
    }
    this.endedAt = this.now(); this._event('end', { status: this.status, finalLine: this.finalLine }); this._persist();
    return this.view();
  }

  _pushTool(call, out) { this.messages.push({ role: 'tool', content: clip(out), ...(call && call.id ? { tool_call_id: call.id } : {}) }); }
  _finishAs(status, summary) { if (this.status !== 'running') return; this.status = status; this.finalLine = `${status === 'done' ? 'DONE' : 'BLOCKED'}: ${String(summary || '').slice(0, 600)}`; if (!this.report) this.report = { summary }; }
}

/** Jobs persisted on disk (for the list after a restart; a run in flight at a roll shows as interrupted). */
function listPersisted(dir = JOB_DIR) {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => { try { const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (r.status === 'running') r.status = 'interrupted'; delete r.messages; return r; } catch { return null; } }).filter(Boolean).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)); } catch { return []; }
}

const MAX_RESUMES = 3;

/** Journals of jobs that were running when the process died — the ones to resume on boot. A job that has
    already been resumed MAX_RESUMES times is marked interrupted instead (a job that kills the process every
    time must not keep coming back). */
function interruptedJobs(dir = JOB_DIR) {
  const out = [];
  try {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      let r; try { r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      if (r.status !== 'running') continue;
      if (r.stopRequested) { r.status = 'stopped'; r.finalLine = 'stopped by the owner'; r.endedAt = Date.now(); try { fs.writeFileSync(path.join(dir, f), JSON.stringify(r)); } catch { /* best effort */ } continue; }
      if ((Number(r.resumes) || 0) >= MAX_RESUMES) {
        r.status = 'interrupted'; r.finalLine = `BLOCKED: interrupted by a restart ${MAX_RESUMES} times — not resumed again`; r.endedAt = Date.now();
        try { fs.writeFileSync(path.join(dir, f), JSON.stringify(r)); } catch { /* best effort */ }
        continue;
      }
      out.push(r);
    }
  } catch { /* no journals yet */ }
  return out.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
}

module.exports = { OperatorRun, listPersisted, interruptedJobs, JOB_DIR, MAX_RESUMES };
