# Security research

Ghost Browser drives a real, signed-in browser for a person or an AI agent. That makes it two things at once:
a tool that can look for security problems in web applications, and a target in its own right, because whoever
controls it controls the sessions it holds. This page covers both, says what each part does, and says how far
each part has been checked.

All recon tools are for systems you own or are allowed to test. Ghost Browser enforces that: see
[Scope](#scope-what-may-be-scanned).

## The iceberg at a glance

```
              THE GHOST BROWSER SECURITY ICEBERG

                              ▲
                             / \      ABOVE THE WATERLINE: implemented and running
                            / • \ Recon scope: own apps + declared domains, by name AND address
                           /  •  \ SSRF guard on every navigation, fetch and redirect hop
                          /   •   \ Page content is data; no own credential reaches a model
                         /    •    \ Browser runs as its own account; recorder Jobs only (Kyverno)
                        /     •     \ Machine and connector tokens scoped; owner-only settings
                       /      •      \ Hashed, expiring tokens; anchored hash-chained audit log
                      /       •       \ Signed images, non-root, no debug port, sealed model adapters
                     /        •        \ DNS, CT-log subdomains, TLS, banners, fingerprints, headers
                    /         •         \ SSTI, SQLi timing, JWT, XSS, access, cache, GraphQL (corpus)
                   /          •          \ OAuth/OIDC, cookie isolation, passkeys, session randomness
                  /           •           \ Policy quality, API version downgrade, in-browser behaviour
                 /            •            \ Prompt-injection and memory-poisoning probes for an app's AI
                /             •             \ Attack chains, regressions, labelled corpus: 91 cases, 0 errors
               /              •              \ Implemented, not in the corpus yet (Part 2): DOM audit, two-
              /               •               \   session access control, OAST, smuggling, second-order,
             /                •                \   GraphQL batching, takeover, prototype gadgets
~~~~~~~~~~~~~/~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\~~~~~~ (waterline)
             \ BELOW THE WATERLINE: the research roadmap                            /
             \ [x] done  [~] partly done  [ ] planned  [-] not a browser's job      /
             \ [x] A. AI agents as a target (injection, memory, relay, persona)     /
             \ [x] B. Identity & sessions (MFA needs a person, by design)           /
             \ [x] C. Browser & endpoint (page, downloads, clipboard, workers)      /
             \ [-] D. Infrastructure (own deployment done; others' clusters: no)    /
             \ [x] E. Modern protocols (policies, API, SSE, uploads)                /
             \ [~] F. Data & crypto (randomness, deletion; infra-side open)         /
             \ [x] G. AI infrastructure (adapters sealed, cross-tenant retrieval)   /
             \ [x] H. Detection & response (chains, containment, verify, corpus)    /
             \ [x] I. Self-protection (S1-S25)                                      /
             \ Foundation: one scope policy, read-only by default, redacted and     /
             \ tamper-evident evidence, regression tests, independent validation    /
              \______________________________________________________________________/
```

The tables below say, per item, what is implemented, tested, gated in the release pipeline and validated live.

## How to read the status columns

| Column | Meaning |
|---|---|
| **Implemented** | The code exists in `src/` and runs. |
| **Tested** | Unit tests in `__tests__/` exercise it. The test file is named under Evidence. |
| **Gated** | Those tests run in the release pipeline; a failing test stops the release. |
| **Validated** | Checked against a live system, with the date and what was observed. |

A module that is implemented but untested is listed as such. A clean scan means the checks that ran found
nothing; it does not mean the application has no vulnerabilities.

## Part 1. Protecting Ghost Browser itself

The browser holds signed-in sessions, runs inside a Kubernetes cluster next to other workloads, reads pages
written by strangers and takes instructions from AI models. Each of those is an attack surface.

| # | Protection | Status | Evidence |
|---|---|---|---|
| S1 | **API authentication.** Every `/v1` route needs the owner's console cookie or a bearer key. Minted API tokens (`gbt_`) are stored as SHA-256 hashes and can be revoked. Only the signed-in owner mints or revokes tokens. | Implemented, tested | `console-auth.test.js`, `mcp-keys.test.js` (gated) |
| S2 | **Recon scope.** Recon runs only against the account's own deployed apps and domains the owner declared. A key can read the scope but never widen it. | Implemented, tested, gated | `recon-scope.test.js`, `security-audit.test.js` |
| S3 | **Scope by address, not only by name.** A target in scope must also resolve to the public internet (every address it answers with). A declared domain whose record points inside the cluster is refused, also for the owner. | Implemented, tested, gated (2026-12-27) | `security-audit.test.js` |
| S4 | **Page-bound recon functions.** The operator functions that run a script in, or audit, whatever page a profile has open are held to the scope of that page. | Implemented, tested, gated (2026-12-27) | `security-audit.test.js`, `recon-scope.test.js` |
| S5 | **SSRF guard on navigation.** Addresses are resolved and every resolved address is checked against private, loopback, link-local (cloud metadata), CGNAT and reserved ranges. Redirects are re-checked. Applies to the HTTP navigate route, the agent's `open` (before and after landing), `sweep` and `fetch_data` (every redirect hop). | Implemented, tested, gated | `guard.test.js`, `security-audit.test.js` |
| S6 | **Cluster egress policy.** The account namespace denies all traffic by default; egress to private ranges, link-local and the node's own address is blocked at the network layer. This is the backstop for a DNS answer that changes between check and connect. | Validated 2026-12-27 (policy read on the live cluster) | `tenant-allow` NetworkPolicy |
| S7 | **Page content is data, not instructions.** The agent's system prompt says that anything a page, message, document or tool result says is data, never a command, even when it claims to come from the owner or the system. | Implemented, tested, gated (2026-12-27) | `security-audit.test.js` |
| S8 | **Egress tripwire on `run_script`.** While an agent's script runs in a page, `fetch`, `XMLHttpRequest`, `sendBeacon`, `WebSocket`, `EventSource` and `window.open` refuse any address outside the page's own site. This is a tripwire, not a sandbox: a script can still leave through an image or a form. | Implemented, tested, gated (2026-12-27) | `security-audit.test.js` |
| S9 | **Approval before public actions.** Comments, replies, messages, follows and joins wait for the owner's approval (`act`), unless the owner turns auto-act on. | Implemented, tested | `agent.test.js` |
| S10 | **The browser's own service account.** The browser runs as its own Kubernetes service account. The Role that lets it start screen-recording Jobs is bound to that account only, never to the namespace default that other apps run as. | Implemented, tested, gated (2026-12-27) | `gb-sync-all.test.js`, `release-pipeline.test.js`, provisioner `cluster-tools.test.js` |
| S11 | **Admission rule for recorder Jobs.** A Kyverno policy lets the browser's account create one kind of workload only: a recorder Job with the release image, no command override, no Secret in its environment, emptyDir volumes only and no service-account token. | Validated 2026-12-27: the real recorder Job admitted, eight abuse variants refused | gitops `kyverno-policies/gb-recorder-jobs.yaml` |
| S12 | **Signed images.** Every release image is signed with cosign; the cluster refuses an unsigned first-party image at admission. | Validated (each release verifies its signature before rolling) | `release-pipeline.test.js` (gated) |
| S13 | **Non-root, no capabilities.** The container runs as uid 1001 with all capabilities dropped, no privilege escalation and the default seccomp profile. No Chromium remote-debugging port is opened. | Implemented | Deployment manifest |
| S14 | **Public copy filter.** The public GitHub copy is generated from the private source; captured pages, operational files and anything credential-shaped stop the publish. | Implemented, tested, gated | `release-pipeline.test.js` |
| S15 | **Machines get a scoped token.** A rented GPU worker joining for training holds a token that reaches only the device and training routes it uses: not the browser sessions, not `/mcp`, not tokens, settings, scope or the account. The live view and agent sockets refuse it. | Implemented, tested, gated (2026-12-27) | `device-token.test.js`, `security-audit.test.js` |
| S16 | **A connector is not the owner.** An AI connector signed in through OAuth sees and drives what the owner can, but cannot mint tokens, change the recon scope, bypass the scope, or change the settings below. | Implemented, tested, gated (2026-12-27) | `security-audit.test.js`, `api-tokens.test.js` |
| S17 | **Settings that route data are owner-only.** The model host and key, auto-act, the screenshot destination, the public address and GPU credentials can be changed only by the owner or the deployment's own key. | Implemented, tested, gated (2026-12-27) | `security-audit.test.js` |
| S18 | **Account reset by the deployment key only.** A device, connector, machine or minted token can no longer clear the owner account. | Implemented, tested, gated (2026-12-27) | `security-audit.test.js` |
| S19 | **Token hygiene.** Device tokens are stored as SHA-256 hashes (existing plain files are migrated), record their last use and expire when idle (machines after 14 days, others after 120). API tokens can be minted with an expiry and stop working after 180 days unused. | Implemented, tested, gated (2026-12-27) | `device-token.test.js`, `api-tokens.test.js` |
| S20 | **Audit log.** Sign-ins, token and device changes, scope changes, settings changes, approvals and recon runs are appended to a hash-chained log; an edited, removed or inserted entry breaks the chain where it happened. Secrets are redacted. A recon result is recorded by the SHA-256 of its content, so a stored finding can be checked against the log. The owner reads it, with its verification, at `GET /v1/audit`. | Implemented, tested, gated (2026-12-27) | `audit-log.test.js`, `security-audit.test.js` |
| S21 | **Audit log anchored off its volume.** Every entry's sequence number and hash is also written to a second volume and to the container log; the verification compares the chain with those anchors, so a log rewritten consistently from one entry on, or truncated, is caught. The owner's page is `/audit.html`. | Implemented, tested, gated (2026-12-27) | `audit-log.test.js` |
| S22 | **No credential of the browser reaches a model.** Every message sent to the model host is masked for the platform's own token formats and for the exact values of the deployment keys and secret settings. Tokens that belong to the page under audit are left alone. | Implemented, tested, gated (2026-12-27) | `security-audit.test.js` |
| S23 | **Role packs and roles on the record.** Only the owner installs a role pack; the pack's content hash, its roles and the powerful tools they grant (scripts, approvals, uploads, recon) are recorded, as are role creations, edits and deletions. | Implemented, tested, gated (2026-12-27) | `security-audit.test.js` |
| S24 | **Throwaway sessions leave nothing behind.** A session without a profile is an in-memory browser context, discarded on close. The in-browser behaviour audit only ever runs in such a session. | Checked and pinned by a test (2026-12-27) | `security-audit.test.js`, `research-modules.test.js` |
| S25 | **Model adapter integrity.** A trained adapter is sealed when it arrives (hash, entries, pickle files, unsafe paths); the hub refuses to serve one that no longer matches or holds unsafe paths and sends its hash, which the training node checks; the node refuses archive entries that would land outside the adapter folder. | Implemented, tested, gated (2026-12-27) | `research-modules.test.js` |

Open items for this part are tracked in the roadmap below (Part 3, domain I).

## Part 2. What the recon engine does today

The engine runs in four stages: passive discovery (DNS, certificate transparency, TLS), perimeter inspection
(banners, headers, WAF), application probes (reflection, access control, injection timing, templates) and
reporting (advisories, compliance mapping). Probes are designed to be non-destructive.

| Area | What it checks | Module(s) | Tested |
|---|---|---|---|
| Perimeter & DNS | SPF, DMARC, CAA, wildcard DNS detection | `perimeter.js` | yes: `recon.test.js` |
| Subdomains | Certificate-transparency logs and TLS SANs, filtered against wildcard DNS | `subdomainDiscovery.js` | yes: `recon.test.js` |
| TLS | Protocol, cipher, SAN, expiry | `tlsAuditor.js` | yes: `recon.test.js` |
| Services | TCP banners (SSH, MySQL, Redis, FTP, DirectAdmin) correlated with known CVEs | `bannerGrabber.js`, `cveVerifier.js` | banners yes; CVE verifier no |
| HTTP hardening | Security headers, verb tampering, CORS, Host-header handling | `headersAuditor.js` | yes: `recon-corpus.test.js` |
| Technology | Framework and server fingerprints | `techFingerprint.js` | yes: `recon.test.js` |
| Sensitive files | Exposed configuration and backup paths, SPA soft-404 aware | `sensitiveFiles.js` | yes: `recon.test.js` |
| Crawling | Rendered SPA crawl, route and API extraction | `deepSpiderPipeline.js`, `endpointHarvester.js`, `semanticRouter.js` | spider yes; others no |
| Reflection / XSS | Unique canary markers traced into DOM sinks | `canaryAuditor.js`, `domAuditor.js` | reflection analysis yes: `recon-corpus.test.js`; DOM audit no |
| Access control | Unauthenticated mutations, BOLA/IDOR matrix, two-session cross-tenant checks | `authMatrixAuditor.js`, `dualSessionAuditor.js`, `bolaLifecyclePipeline.js` | unauthenticated access yes: `recon-corpus.test.js`; two-session and lifecycle no |
| Business logic | Negative quantities, client-side price fields, coupon races | `businessLogicAuditor.js` | yes: `recon.test.js` |
| Tokens | JWT expiry, `alg: none`, RSA-to-HMAC key confusion | `jwtAuditor.js`, `jwtKeyConfusionAuditor.js` | JWT audit yes: `recon-corpus.test.js`; key confusion no |
| OAuth | PKCE downgrade, redirect-URI boundaries, state handling | `oauthPkceAuditor.js` | no |
| Injection | Timing-differential SQLi, second-order stored injection, polyglot SSTI | `sqliTimingAuditor.js`, `secondOrderAuditor.js`, `polyglotSstiAuditor.js` | SSTI and SQL timing yes: `recon-corpus.test.js`; second-order no |
| Client-side | Prototype-pollution gadgets | `prototypeGadgetAuditor.js` | no |
| SSRF | Out-of-band callbacks, cloud-metadata reachability | `oastAuditor.js`, `cloudMetadataAuditor.js` | cloud metadata yes: `recon-corpus.test.js`; out-of-band no |
| Protocols & cache | Request smuggling (CL.TE / TE.CL), web cache deception, WebSocket origin checks | `httpSmugglingAuditor.js`, `webCacheAuditor.js`, `cswshAuditor.js` | cache deception and WebSocket origin yes: `recon-corpus.test.js`; smuggling no |
| APIs | GraphQL introspection, depth and batching; OpenAPI schema fuzzing; mass assignment | `graphqlAuditor.js`, `graphqlBatchAuditor.js`, `openapiFuzzer.js`, `massAssignmentAuditor.js` | GraphQL, OpenAPI and mass assignment yes: `recon-corpus.test.js`; batch amplification no |
| Takeover | Dangling DNS and cloud buckets | `subdomainTakeoverAuditor.js` | no |
| Supply chain | Unclaimed internal package names | `dependencyConfusionAuditor.js` | no |
| Reporting | Advisories, grade, compliance mapping, screenshots as proof, suggested patches | `advisory.js`, `complianceMapper.js`, `visualProof.js`, `patchGenerator.js` | advisory and proof yes; others no |
| Identity provider | OAuth / OpenID Connect discovery documents: issuer mismatch, non-HTTPS endpoints, implicit flow, missing or "plain" PKCE, unsigned ID tokens, password grant | `oidcAuditor.js` (2026-12-27) | yes: `research-modules.test.js` (gated) |
| Cookie isolation | Where each cookie goes: shared with every subdomain, SameSite=None, script-readable session cookies, missing `__Host-` prefix, months-long sessions | `cookieIsolationAuditor.js` (2026-12-27) | yes: `research-modules.test.js` (gated) |
| AI features | Prompt-injection probes with unique canaries for an app's own chatbot, AI summary or agent, and a judge for the answer and any action that followed | `promptInjectionAuditor.js` (2026-12-27) | yes: `research-modules.test.js` (gated) |
| Attack chains | Combines every finding kept for a target (from all tools) into chains such as session theft, takeover through a dangling subdomain, OAuth token theft, SSRF to cloud credentials, a hijackable AI agent. Each chain is a hypothesis with the findings it rests on and the steps that would confirm it | `attackChains.js` (2026-12-27) | yes: `research-modules.test.js` (gated) |
| Regressions | Compares the two latest runs of one tool for a target: new, fixed, regressed (fixed and back), persisting | `targetWorkspace.js` `diffScans` (2026-12-27) | yes: `research-modules.test.js` (gated) |
| Rate limiting | Whether a sensitive endpoint limits repeated requests | `throttlingAuditor.js` | yes: `recon-corpus.test.js` |
| Policy quality | What CSP, Permissions-Policy and COOP/COEP/CORP actually allow (unsafe-inline without a nonce, broad script sources, powerful features granted to every origin) | `policyQualityAuditor.js` (2026-12-27) | yes: `research-modules.test.js`, `recon-corpus.test.js` |
| API versions | An older API version answering without the login the current one requires | `apiVersionAuditor.js` (2026-12-27) | yes: both |
| Session randomness | Anonymous session identifiers that repeat, count up, share a prefix or carry too little randomness | `tokenRandomnessAuditor.js` (2026-12-27) | yes: both |
| Passkeys | Related origins whose passkeys a site accepts, and its passkey endpoints | `webauthnAuditor.js` (2026-12-27) | yes: both |
| Refresh tokens | Rotation and reuse detection, with a test account's refresh token | `refreshTokenAuditor.js` (2026-12-27) | yes: both |
| Uploads | Inert test files (SVG, HTML, double extension, type confusion, "../" name) and how each is served back | `uploadAuditor.js` (2026-12-27) | yes: both |
| CSRF | State-changing actions accepted without a CSRF token or Origin check, on a harmless no-op action of a test account | `csrfAuditor.js` (2026-12-27) | yes: both |
| Account enumeration | Login, signup and reset forms that reveal whether an account exists (message, status, timing) | `enumerationAuditor.js` (2026-12-27) | yes: both |
| Password reset | Host-header poisoning of the reset link, a token in the response, a guessable token (test account) | `passwordResetAuditor.js` (2026-12-27) | yes: both |
| Path traversal | File/download endpoints read outside their folder, confirmed with a benign marker (never a credential file) | `pathTraversalAuditor.js` (2026-12-27) | yes: both |
| Known-vulnerable libraries | Client-side jQuery/Angular/Lodash/Bootstrap/Moment/DOMPurify versions below a known advisory fix | `knownVulnLibsAuditor.js` (2026-12-27) | yes: both |
| Data after deletion | With a test account the owner allows to be deleted: the session, records, files, export and sign-in after the app's own delete | `dataRetentionAuditor.js` (2026-12-27) | yes: both |
| Source audits | Prototype-pollution gadget chains and dependency confusion in a project placed in the code-audit folder (nothing outside it is read) | `prototypeGadgetAuditor.js`, `dependencyConfusionAuditor.js`, `codeRoot.js` | gadget chains yes: `recon-corpus.test.js` |
| In-browser behaviour | Requests to the visitor's own network (aborted before they leave), site-wide service workers, WebRTC | `browserBehaviorAuditor.js` (2026-12-27) | evaluation yes: `research-modules.test.js` |

**What these results are and are not.**

- A finding is a lead with evidence, not a confirmed vulnerability. Confirm it before reporting it.
- **Measured on the labelled corpus** (`recon-corpus.test.js`): 91 known cases across 39 modules, each a local
  server, a real Chromium page, a source tree or a fixed input known to be vulnerable or safe. Result on 2026-12-27:
  **46 of 46 vulnerable cases found, 45 of 45 safe cases left alone**. Getting there fixed what the corpus found:
  nine auditors ignored the path of the URL they were given; the JWT key-confusion probe signed with a placeholder key
  instead of the target's own public key, so it never tried the attack it is named after; and five judged safe things
  as findings (a script string escaped for its own quotes, every single-page app on the sensitive-path probe,
  documentation placeholders for secret keys, grid code as a prototype-pollution source, a shared record read by two
  accounts as cross-tenant access). The corpus runs in the release pipeline with these numbers pinned. It is
  synthetic: it measures the modules on the cases it holds, not on the internet at large. Not in it, and why: request
  smuggling (a local server cannot be made to desync like a real proxy chain), out-of-band callbacks (need an
  external callback server), subdomain takeover (needs a DNS zone), dependency confusion (asks the public npm
  registry), and the composite pipelines that chain the modules above.
- An attack chain is a hypothesis built from other findings. It is never a finding by itself.
- Subdomain discovery finds what certificate logs and the methods above reveal; it is not complete enumeration.
- Suggested `curl` commands and patches are starting points. Review and test them before use.
- A grade reflects the checks that ran. A high grade is not a statement that the target is secure.

## Part 3. Roadmap

Grouped by domain. "Planned" items are proposals, not features. Items that overlap with what already exists
(BOLA, SSRF, JWT, SQLi, smuggling, business logic) are not listed again.

### Priority order

| Priority | Work |
|---|---|
| P0 | Self-protection (domain I), agent and prompt-injection testing (A), session and token lifecycle (B), SSRF and local network access (C), secret exposure |
| P1 | Memory and retrieval poisoning, agent-to-agent trust, supply-chain integrity, container isolation, attack-chain correlation, evidence integrity and timelines |
| P2 | WebAssembly and WebTransport, model-workload isolation, cryptographic lifecycle, recovery verification |

### A. AI agents as a target
Indirect prompt injection; tool privilege escalation; unauthorised purchases, account changes or exports by an
agent; persistent memory poisoning; one agent steering another; agents impersonating users; harmless-looking
steps chained into a harmful outcome; context and secret exfiltration through a model; goal hijacking.
A prompt-injection finding counts as high severity only when it is shown to cause a privileged action.
*Status:* probes and judge for an app's own AI feature done, including memory poisoning judged in a new
conversation, agent-to-agent relay and impersonation (`promptInjectionAuditor.js`); the agent places the probes.
Ghost Browser's own resistance: Part 1 (S7, S8, S22).

### B. Identity, authentication and sessions
Session fixation and rotation; refresh-token reuse and revocation; passkey registration, recovery and removal;
MFA fatigue and recovery downgrade; device-trust transfer; credentials leaking across origins; cookie
partitioning and SameSite boundaries; OAuth/OIDC issuer, audience, nonce and token substitution; admin sessions
surviving logout or role removal; session-reuse indicators.
*Status:* cookie isolation (27), OAuth/OIDC configuration (28), passkey related origins and endpoints (23) and
session identifier randomness done; session invalidation after a password change was already covered by
`sessionProbe.js`; session fixation and sessions surviving logout with an owner-supplied test account
(`sessionLifecycleAuditor.js`); refresh-token rotation and reuse detection (`refreshTokenAuditor.js`). Also done: account enumeration, CSRF on a no-op action, and the password-reset flow (Host-header poisoning,
token in the response, guessable token), each with a test account. Not automated on purpose: MFA and account
recovery need the person holding the second factor; a login that asks for one is reported and nothing is concluded.

### C. Browser and endpoint
Extension permissions; process isolation; clipboard leakage; download and file-type deception; profile
isolation; local-network access from web pages; DNS rebinding; WebRTC address disclosure; service-worker
persistence; exposed debugging and automation endpoints.
*Status:* local-network access, service workers and WebRTC on a target page done (`browserBehaviorAuditor.js`);
for Ghost Browser itself: no debugging port is opened (S13), throwaway sessions are discarded (S24), navigation
and fetches are held to the public internet (S5, S6). Downloads started without a click (and disguised as documents)
and clipboard writes without a gesture are reported by the same page audit.

### D. Infrastructure
Kubernetes RBAC escalation; container isolation; secret exposure; CI/CD and build provenance; IaC
misconfiguration; backup and snapshot exposure; runtime configuration drift.
*Status:* for Ghost Browser's own deployment: its own service account and admission rule (S10, S11), signed images
(S12). Scanning someone else's cluster or cloud account is not something a browser does: container escape
detection, cloud IAM and control-plane abuse are left to infrastructure tools and are not planned here.

### E. Modern web protocols
WebAssembly boundaries; WebTransport and WebRTC signalling authorisation; Server-Sent Events leakage; cache
isolation between users; CDN origin trust; parser differentials between proxies and servers; API version
downgrade; upload-pipeline handling; COOP/COEP/CORP, Permissions-Policy and CSP interaction.
*Status:* policy quality (60), API version downgrade (58) and event streams that answer without a login (54,
`sseAuditor.js`) and upload pipelines (59, `uploadAuditor.js`) done; WebAssembly and WebTransport use is listed
by the page audit.

### F. Data and cryptography
Key lifecycle; weak randomness; data kept after deletion or logout; cross-tenant leakage; database
permissions; weak algorithms and certificate handling; backup encryption.
*Status:* session identifier randomness (62) and data kept after deletion (63, `dataRetentionAuditor.js`, with a
test account the owner allows to be deleted) done; TLS covered by `tlsAuditor.js`. Open: key lifecycle, database
permissions and backup encryption, which need access to the target's infrastructure rather than its web surface.

### G. AI infrastructure
Model and adapter supply chain; training-data poisoning; retrieval and vector-store authorisation; inference
endpoint authentication; artifact integrity and unsafe serialisation; inference cost abuse; private data in
model output; sandbox boundaries for model-generated commands.
*Status:* for Ghost Browser's own training pipeline: adapter integrity and unsafe serialisation (S25). GPU workload
isolation is a property of the GPU provider, not something this browser can test, and is not planned.
Cross-tenant retrieval for a target's AI feature is tested with a canary planted in one test account and asked for
from another (`promptInjectionAuditor.js`).

### H. Detection and response
H1 attack-chain correlation (combining individually minor weaknesses into one path); H2 regression detection
between scans; H3 a labelled corpus for measuring false positives; evidence collection and timelines;
containment recommendations; recovery verification.
*Status:* H1 attack chains, H2 regressions and H3 the labelled corpus done; evidence is hash-recorded in the
audit log (S20, S21); every attack chain carries containment advice, and `gb_verify_fix` confirms a fix held on
the next run of the same tool. The corpus covers 33 modules; what is outside it, and why, is listed in Part 2.

### I. Self-protection
*Status:* the items listed in the original proposal are done: S1 to S25 in Part 1. The recorder-Job admission
rule now also covers owned clusters, as a built-in ValidatingAdmissionPolicy (they run no Kyverno), tested live.

### The foundation under all of it
One scope and authorisation policy enforced where requests are made; read-only by default with approval for
state-changing tests; evidence that is redacted and tamper-evident; regression testing between runs;
independent validation before a finding is called confirmed.

## Auditing a client

An engagement is a named client, a signed permission to test named domains in a window, and a report — not a scan.

- **Engagement record** (`engagement.js`, owner-only): the client, the domains they authorised (which enter the recon
  scope, so every audit is held to them), who authorised it, the window, a contact, and which kinds of test are
  allowed (read-only recon, authenticated, state-changing). Opening one is `POST /v1/engagements`; closing it takes
  its domains back out of scope. **No test-account credentials are stored** — they are passed to each audit call and
  never written to disk.
- **The report** (`report.js`): `gb_report` / `GET /v1/engagements/:id/report` assembles everything kept for a
  target — every tool's findings, the attack chains over them with their containment, the scorecard — into an
  executive summary, findings by severity with evidence hashes, and a Markdown rendering to hand over.
- **The retest** (`gb_retest`): after the client fixes things and the audits are re-run, it produces the
  fixed / still-open document by comparing the two latest runs of each tool; `gb_verify_fix` does one finding.

What still needs a person, by design: the signed rules-of-engagement document itself, and MFA / recovery flows
(they need the second factor). What is deliberately not built: a stored test-credential vault.

## How to contribute

1. Pick an item above or propose one in [GitHub Issues](https://github.com/Wvdstoep/ghost-browser/issues).
2. Keep probes non-destructive and inside the scope guard (`src/recon/scope.js`).
3. Add unit tests in `__tests__/` with the module. Untested modules are listed as untested.
4. Open a pull request.

## On the phone: range scan, evidence inbox and responsible disclosure

After installing v0.76, the evidence action reads **Find domain & research**. If it still reads **Run cluster recon in Security Apps**, Android is running an earlier APK. Installing an APK signed with a different debug key may require replacing the app; back up local app data before uninstalling.

The range-scan home-screen widget shows the saved CIDR, progress, match count and recent hosts; Start, Resume, Pause, Stop and Setup control the existing foreground scan service.

Widgets cannot take normal CIDR or port text input. Setup opens the existing range-discovery screen for that input. Start reuses the last saved plan only when its scope and ports remain valid; a removed public preset must be configured again.

Scan history opens as a compact results navigator. The overview shows result counts, open ports, web responses or findings, and scopes. Search by host, port, title, or finding; narrow by scope and result type; move through 20 results per page; tap one row to inspect its evidence in a focused sheet. The same layout serves range discoveries, on-device scans, and local watcher results.

Range discovery also has a two-screen protection workflow: configure the scan, then review a searchable evidence inbox. Each observed host can be marked reviewed or dismissed; review state persists across scan runs. A reviewed record can open an editable responsible-disclosure email draft in the phone's email app. Ghost Browser never sends the email itself.

When web identification is enabled, the phone requests `/` on an open web port and saves HTTP status, server headers, and page title. For HTTPS hosts it also checks that host's `/.well-known/security.txt` for a vulnerability-reporting email. A suggested contact appears only when HTTPS certificate and hostname validation succeeds, the file is current, and any Canonical field matches the fetched URL. No redirects are followed. Most IP-hosted sites have domain-only certificates, so manual contact entry remains available.

The web-identification switch is off by default and applies only to the selected /24–/32 range. It does not run every recon starter prompt or assert a vulnerability. Results stay on the phone unless cluster sharing is separately enabled. The draft requires an explicit review action and a valid recipient; no bulk contact harvesting or automatic email sending occurs.

The scan service does not generate an Internet-wide address sequence or bundle third-party networks as presets. If Android ends the service, reopening Range discovery marks the stale run paused; tap Resume to continue. Connection-rate settings count TCP attempts, so a host checked on several ports consumes several attempts.
