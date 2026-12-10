# Ghost Browser

Real browser sessions and real phone apps for AI agents, over MCP.

Ghost Browser runs a real Chromium and gives an agent a numbered picture of the page instead of CSS
selectors. The agent says `click 3`. Logins are made once by a person and kept in named profiles. The
same commands can run on a server, on your own phone or on your own desktop, so the work can leave from
your own device and connection. On Android it can also read and operate other apps.

## What it does today

- **Numbered pages (Set-of-Mark).** Every control on screen gets a numbered box, the page is
  photographed, and the boxes are removed again. The caller gets the picture and the numbered list.
  Code: [src/inspector.js](src/inspector.js).
- **Logins that stay.** Each profile has its own browser data. A signed-in session is saved to disk and
  put back when the browser comes back without it. Code: [src/profiles.js](src/profiles.js),
  [src/sessionVault.js](src/sessionVault.js).
- **Your own phone and desktop as browsers.** GB Mobile (Android) and GB Desktop (Windows) register as
  devices, and a session can run on them. A server session that meets a 403, a 429 or a captcha can be
  handed over to a device. Code: [src/nodes.js](src/nodes.js), [src/sessionRing.js](src/sessionRing.js),
  [mobile/](mobile/).
- **Android app control.** The phone's accessibility service opens, reads, taps, types, scrolls and
  swipes in other apps. Only apps on the owner's allow list can be touched. While it works, the app
  window shows a green frame with the label "Ghost Browser is working here" and a **Take over** button,
  and a notification has a Stop button. Code: [src/appControl.js](src/appControl.js),
  [AppControl.kt](mobile/app/src/main/java/engineer/myapp/gbmobile/AppControl.kt),
  [AppShield.kt](mobile/app/src/main/java/engineer/myapp/gbmobile/AppShield.kt),
  [AppWindows.kt](mobile/app/src/main/java/engineer/myapp/gbmobile/AppWindows.kt).
- **MCP server at `/mcp`.** 60 tools: 26 for the browser, 14 for phone apps, 4 for screen recording, and 16 for watchers, screen collection, compliance scans, wake-ups, Maps search and an exit-address check. It takes an API key or MCP OAuth sign-in. Code:
  [src/mcp.js](src/mcp.js), [src/mcpOauth.js](src/mcpOauth.js). Setup: [docs/mcp.md](docs/mcp.md).
- **An agent loop with an approval gate.** The built-in agent looks at the numbered page, picks one
  action and repeats. A post, a message or a join waits in a queue until the owner approves it. Code:
  [src/agent.js](src/agent.js).
- **Tests.** 205 JavaScript test files in [__tests__/](__tests__/), run with `npm test`. 34 Kotlin
  test files for the phone and desktop apps, run with Gradle from [mobile/](mobile/). Both run in CI:
  [ci.yml](.github/workflows/ci.yml), [android.yml](.github/workflows/android.yml).

## In use

- Connected to an outside agent platform as a custom MCP server: its agent opened an app on a phone, read the screen and tapped through it.
- Runs the research and checks behind my-app.engineer.

## Quick start

```
npm install
npx playwright install chromium
API_KEYS=somekey:solo npm start
```

The server listens on port 3000 (set `PORT` to change it). Open `http://localhost:3000` for the console.
Send the key as `Authorization: Bearer somekey`. To connect an MCP client such as Claude or Codex, point
it at `http://localhost:3000/mcp` and follow [docs/mcp.md](docs/mcp.md).

## Why it looks like this

The trick it is built on is **Set-of-Mark**: before any decision, every interactive element on
screen gets a numbered box painted over it *in the live DOM*, the page is screenshotted, the boxes
are stripped off again, and the caller gets the annotated picture plus a numbered list. You then say
`click 3`.

That is the whole reason this works where selector-based automation does not. A selector breaks when
the site is redesigned; a numbered screenshot is redrawn from whatever is on screen right now. And a
language model is far better at looking at a picture than at parsing a DOM tree.

`src/inspector.js` is the marking code, lifted unchanged from the agent platform where it has been
running in production.

## What is here

- [src/](src/): the server: sessions, the numbered-page code, the guard, the API, the MCP server, the agent.
- [public/](public/): the web console.
- [mobile/](mobile/): the Android app, the Windows desktop app and the code they share (Kotlin).
- [desktop/](desktop/): the earlier Electron desktop app.
- [__tests__/](__tests__/): the JavaScript tests.
- [docs/](docs/): guides and plans, with the MCP setup in [docs/mcp.md](docs/mcp.md).
- [training/](training/): scripts for training a model on the browser's own work.

The security reconnaissance tools and the research notes are described in
[docs/security-research.md](docs/security-research.md).

## The limits are the product

A browser session is not a request — it is a live process holding memory for its whole life. One
Chromium per pod with a **context** per session (isolated cookies and storage, shared process) is
the difference between roughly two sessions per pod and ten.

| Limit | Default | Env |
|---|---|---|
| Sessions per pod | 8 | `MAX_CONTEXTS` |
| Idle before close | 5 min | `IDLE_MS` |
| Absolute session TTL | 2 h | `SESSION_TTL_MS` |
| Longest keep (`browser_open { keepMinutes }`, `browser_keep`: no idle close, no TTL until then) | 24 h | `MAX_KEEP_MS` |
| Drain at memory | 80% | `MEMORY_LIMIT_PCT` |

These are starting points from the plan, not measurements. Watch `/v1/capacity` under a real
workload and move them.

Memory is read from the **cgroup**, not from the host: in Kubernetes a 4 GB pod on a 64 GB node
would otherwise look like it had endless headroom right up until it was killed. When the ceiling is
crossed the pod stops accepting sessions, finishes what it has, and exits so it is replaced — on our
terms rather than the OOM killer's.

## The guard

`src/guard.js` is the most important file here. A browser anyone can point at any URL is a
server-side request forgery engine, and this one runs *inside* the cluster it would be attacking —
the metadata endpoint, the Kubernetes API, another tenant's service are all just URLs from in here.

Two bypasses it specifically closes: a public hostname that **resolves** to a private address (so
names are resolved and every returned address is checked), and a public URL that **redirects** to
one (so the landing URL is re-checked after navigation, and the page is blanked if it moved
somewhere it should not).

## API

```
POST   /v1/sessions                      → { sessionId, expiresAt, plan }
POST   /v1/sessions/:id/navigate         { url }
GET    /v1/sessions/:id/analyze          → { elements, summary, screenshot }
POST   /v1/sessions/:id/click            { index } | { text }
POST   /v1/sessions/:id/type             { index, text, submit }
GET    /v1/sessions/:id/content          → cleaned page text
GET    /v1/sessions/:id/screenshot       → image/jpeg
DELETE /v1/sessions/:id

GET    /v1/capacity                      → open; what this worker can still take
GET    /v1/config                        → open; what is configured, never a secret
```

Auth is `Authorization: Bearer <key>`. Keys come from `API_KEYS` as `key:plan,key:plan` or JSON.
There is no plan that opens a browser without a key: a session costs real memory for its whole life,
so an anonymous one is a way to spend someone else's money.

## Running it

```
API_KEYS=somekey:solo npm start
```

Its own image, because the platform's shared runner has no browser and installing one at container
start would mean a 300 MB download on every pod restart. The Dockerfile's Playwright tag must track
the `playwright` version in `package.json` — they are one thing.

## The agent

The console has a second half: an agent that drives the same browser, in the same logged-in session,
through the same numbered view the **Agent view** button shows a person. Every action it takes is
"the number of the thing I mean", which is checkable and replayable — there are no selectors to get
subtly wrong.

**What it needs before it can run.** A model, in *Model*: Ollama Cloud (host `https://ollama.com`
plus an API key) or a self-hosted Ollama (host only). The key lives on this browser's own volume
and never comes back out of the API. *Test* proves the three settings work together before a job
depends on them.

**Who it works for.** A company profile — what you offer, who you want, where, what a good lead
sounds like, and who never to approach. `signals` does the most work; `avoid` is the one nobody
thinks to fill in and the one that prevents an embarrassing reply to a competitor.

**Who it is.** *Study me* sends it to read the owner's own posts and comments and keep them
verbatim. Those samples are what make a reply sound like the person rather than like software —
a description of a writing style produces an imitation of a description. Everything it learns is
readable, editable and deletable under *What it knows*.

**More than one account.** Each stored profile can be labelled with the site it is signed in to.
The agent lists them, and switches with `use_profile` when a job is about a site the current
session is not logged in to — so "search LinkedIn" uses the LinkedIn login.

### The line that matters

Reading is free. Commenting, joining, following, liking and messaging are not: they happen under a
real name and the notification has already reached a person. So they go through `act`, which shows
the exact text and waits. Approving with an edit is the normal case.

That is enforced twice. The prompt says so, and a guard checks the label of anything the agent tries
to click and turns a "Plaatsen" or "Lid worden" into a proposal anyway. The guard matches the START
of a short label, because a substring match refused to let it open a post — "Open the post" contains
"post".

*Let it act without asking* removes the first line and keeps the record. It is off by default and
should stay off until you have read a few of its drafts.

### Pacing

Deliberately slow: 1–3 seconds between reads, 7–16 after anything that writes. Not a fingerprinting
trick — a person does not open eleven posts in four seconds, and the accounts that get restricted
are the ones that do.

### Which operating system a profile says it is

Both Facebook's and LinkedIn's "was this you?" screens name the device, and both said Linux. Once
the traffic leaves through the owner's own connection, that is the last thing still describing a
datacentre — so a profile can be set to present as **Windows** or **macOS** (default: the truth).

It goes through CDP's `Emulation.setUserAgentOverride`, never a user-agent string, because Chrome
states its platform in three places — `navigator.userAgent`, `navigator.userAgentData` and the
`Sec-CH-UA-Platform` header — and only that call sets all three together. Change one and the other
two contradict it; a browser that disagrees with itself is a louder signal than an unusual OS. The
Chrome version is read from the binary actually running, for the same reason.

It does **not** make the browser undetectable. Canvas, fonts, WebGL, timing and TLS all still
describe what this is. It removes one specific mismatch — the one both sites showed the owner — and
it applies to popups too, since a sign-in window still announcing Linux gives it away at the exact
moment it matters. Fixed at launch, so it needs a fresh session.
