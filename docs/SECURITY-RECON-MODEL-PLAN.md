# A security-recon model for Ghost Browser — audit and plan

Written for: the owner, deciding whether and how to build a purpose-built recon model. 2026-12-27.

## 1. What you asked, answered plainly

**"Qwen 1.5B took 24 steps to list profiles and did no recon — is it the small model or the logic?"**
It is the model. A 0.5–1.5B model is too weak to follow a multi-step tool protocol: it repeats the easy call
(`list_profiles`) instead of planning. The loop guard is working (it stopped at 24), so it is not a logic bug. Tiny
on-device models are for offline, private use, not for driving a recon. The model section now shows free device memory
and says this.

**"Can the entire recon be done without the agent?"**
Yes. Measured today: **no recon module calls an LLM** — they are plain functions over HTTP and the browser page. The
agent was only *choosing* which module to run next and passing one stage's output to the next. That choice is a fixed
dependency order, so it needs no model. This is now built: `gb_recon_full` (`src/recon/director.js`) runs the whole
implemented recon from one URL or IP, in order, feeding each stage forward, then correlates the findings into attack
chains — with no agent and no model.

**"Do I have enough data to train the mini model?"**
For the *browser-use* model, yes — there are 43 rounds and a serving 0.5B adapter (34.55% tool-agreement, shadow
grade), trained on agent-turn traces. For a *security-recon* model, **no, not yet**: the volume holds 24 target maps
(scan *results*, not decision episodes) and no recorded recon *episodes*. The director now records one episode per
module run (`recon-episodes.jsonl`), so the data starts accumulating from the first full scan.

**"Is the plan with the new structure still there?"**
Yes — the GB Training Studio roadmap (Claude Docs `e012542d-61c3-4796-80bc-e624535cdcd1`, 7 phases). But that plan is
for the **browser-use** model. This document is the separate plan for the **recon** model you now want.

## 2. The key realisation

You do not need a model to *run* recon — the director already does it deterministically. A model earns its place only
for two jobs a fixed order cannot do well:

1. **Prioritise and prune.** The full sweep runs every applicable module. On a large target that is slow and noisy. A
   policy that, given what is known so far, predicts which module is *worth running next* turns a 34-module sweep into
   the handful that will actually find something.
2. **See the chains earlier.** The chain correlator runs at the end over all findings. A model trained on episodes can
   predict, mid-scan, "these two partial findings are heading toward session theft — run the cookie and XSS checks
   next," steering the scan toward a provable chain instead of discovering it only in hindsight.

So the design is two layers: the **deterministic director** (built, needs nothing) and, on top of it and optional, a
**recon policy model** (designed below). The director is also what *generates the data* the model needs — you cannot
train the model until the director has run many scans.

## 3. The deterministic director (built)

`src/recon/director.js`, tool `gb_recon_full`:

- Input: a URL or IP. `dryRun` returns the plan without running it.
- Stages, in dependency order, each feeding the next:
  1. **perimeter** — DNS, TLS, apex IP, WAF, subdomains (`auditTarget`)
  2. **network** — subdomain discovery, TLS health, service banners, takeover
  3. **transport & identity** — security headers, CSP/Permissions-Policy quality, cookie isolation, session-token
     randomness, OAuth/OIDC, WebAuthn
  4. **surface** — SPA crawl / semantic surface (a browser page), sensitive paths, OpenAPI → **endpoints**
  5. **application** — fed the endpoints from stage 4: reflection/XSS, SQLi timing, SSTI, access-control matrix, API
     version downgrade, GraphQL, web cache, mass assignment, path traversal, cloud-metadata SSRF, WebSocket origin,
     business logic
  6. **client-side** (a browser page) — DOM sinks, postMessage, in-browser behaviour, known-vulnerable libraries,
     storage; event streams found here feed the SSE check
  7. **supply & secrets** — exposed secrets
  8. **correlate & report** — attack chains over everything, then the client report
- **Authenticated / state-changing** audits (session lifecycle, refresh tokens, CSRF, data retention, uploads,
  cross-tenant, password reset, enumeration) are **never run automatically** — they are listed as "needs a test
  account" for the operator to offer.
- Page stages are skipped (and said so) when no browser page is available.
- Every step is scope-gated already, and every step records an episode.

## 4. The recon policy model (designed, not built)

### 4.1 What it is
Not a language model. A small **policy / value network** that, given the *state of a scan so far*, outputs for each
recon module a score: how likely running it now is to produce a finding or advance a chain. The scan loop then runs the
top-scoring untried modules, re-scores as findings arrive, and stops when the expected value drops below a threshold.
Input is a URL/IP (plus the growing state); output is the next recon actions. This is a contextual bandit / RL-shaped
problem, not next-token prediction.

### 4.2 The state (the model's input features)
A fixed-width vector built from the target workspace as it fills, all already produced by the modules:
- **Target facts:** has TLS, TLS grade, WAF present, is an SPA, server/tech fingerprint (one-hot of the common ones),
  number of subdomains, number of discovered endpoints, has a GraphQL endpoint, has an OpenAPI schema, has a login
  form, has an upload form, cloud provider guess.
- **What has run:** a bit per module (ran / not), and a bit per module (found something / not).
- **Findings so far:** a count per finding family (xss, access-control, injection, ssrf, headers, cookies, tokens,
  secrets, …) and the max severity seen.
- **Chain signals present:** the signal bits the chain engine already computes (`attackChains.signalsOf`).
- **Budget left:** requests and time remaining.

### 4.3 The label (what it learns from)
From the recorded **episodes** (`recon-episodes.jsonl`): each step is `(state-before, module-run, findings-produced,
severities, whether it advanced a chain)`. The training signal per (state, module):
- immediate reward = did it produce a finding, weighted by severity;
- credit for chains = +reward if this finding later completed an attack chain (assigned by replaying the episode and
  checking which findings a chain rested on);
- cost = requests/time the module spent (so the policy prefers cheap, high-yield modules).
This is enough for a value model (regression: predict expected severity-weighted yield of a module in a state) now, and
for policy-gradient / DPO later once there are negatives (modules that ran and found nothing in that state).

### 4.4 How the chains are learned
Two complementary ways, both from episodes:
- **Supervised chain head:** alongside the per-module value, a head that predicts, from the state, which of the known
  chains is reachable. Trained on episodes where a chain did complete (positive) vs did not (negative). This is what
  lets it steer mid-scan toward a provable chain.
- **The chain *rules* stay hand-written** (`attackChains.js`) — they are the ground truth and the explanation. The
  model predicts *which rule is worth chasing*, it does not invent chains. (Inventing chains is exactly where an
  unsupervised model would hallucinate; we do not want that in a client report.)

### 4.5 The data you need, concretely
- **Volume:** aim for a few thousand episodes across varied targets before the first useful round. The director
  produces ~30–40 episodes per full scan, so ~100 full scans of varied sites (your own apps, deliberately vulnerable
  training targets like OWASP Juice Shop / DVWA / a WebGoat, and in-scope client staging during engagements).
- **Variety matters more than count:** scans that find nothing are as valuable as scans that find a lot — they are the
  negatives. Run the director against hardened targets too.
- **Labelled vulnerable targets** give clean chain positives: stand up Juice Shop etc. in the code-audit sandbox, run
  the director, and you get episodes where chains genuinely complete.
- **No credentials in the data:** episodes record module names, counts and severities — never request bodies, tokens
  or page contents. (The director already records only that.)

### 4.6 Model size and serving
- Tiny by design: the state is a few hundred features, so a small MLP (a few hidden layers) or a gradient-boosted tree
  is enough — **kilobytes to low megabytes**, runs on CPU in microseconds. No GPU, no Modal, no Ollama. It can run in
  the Node process beside the recon, or be exported to run on the phone.
- This is the opposite of the browser-use model's problem (which is bottlenecked by prefill of large contexts). The
  recon policy has a tiny fixed input, so serving is free.

### 4.7 Phases
- **P0 (done):** the deterministic director + episode recording. Every scan now generates training data.
- **P1:** a target-features extractor and an episode→dataset builder (pure, tested), reusing the workspace fields.
- **P2:** collect — run the director against your own apps and 3–4 deliberately vulnerable targets in the sandbox;
  accumulate a few thousand episodes.
- **P3:** train a value model (predict a module's expected yield in a state) — a small MLP/GBT, measured by whether
  "run the top-k the model picks" finds the same findings as the full sweep in far fewer requests.
- **P4:** add the chain head; measure whether it names the right chain before the full sweep would.
- **P5:** serve it in the scan loop as the module scheduler, with the full sweep as the fallback and as the thing it is
  measured against (regression: it must never miss what the full sweep finds on the corpus).
- **P6 (optional):** policy-gradient / DPO once there are enough negatives.

### 4.8 What this is not
- Not a replacement for the modules — they do the actual testing and are the evidence.
- Not a chain inventor — the rules stay hand-written and explainable.
- Not a reason to need the agent or a language model for recon — the director already removed that.

## 5. Immediate recommendation
Use `gb_recon_full` now for recon — it needs no model and no agent. Keep the on-device language model off for recon;
it is only for offline browser work. Let the director accumulate episodes. Build P1–P2 when you want the policy model;
there is no point training before the episodes exist.
