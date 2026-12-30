# Ghost Browser MCP

Ghost Browser exposes a Streamable HTTP MCP endpoint at `/mcp`. It accepts the same
`Authorization: Bearer <key>` credential as the browser API. The endpoint is
`https://<your-ghost-browser-host>/mcp`. It also supports MCP OAuth,
so claude.ai can connect by signing in instead of holding a key (see **Claude (claude.ai)** below).
An API key also authorizes other Ghost Browser API operations: give it only to a client you trust. The authenticated owner can find
the existing keys under **Settings → Account → MCP setup** in the Ghost Browser web console;
never commit a key to a repository. Setup uses the current instance's host and reveals its key
only when requested. It no longer floats over the bottom navigation.

The Docker build compiles the shared Kotlin/Wasm console from the release commit, so Settings
changes ship with the server. The installed watcher's sync entry point now delegates
to `gb-sync-all.js`: it discovers installed platform browsers and hosted user clusters, updates
idle browsers, and retries busy or unreachable instances on later cycles. It can recover an
unavailable instance when all its reported containers are blocked on image pulls.

## Codex

Set `GHOST_BROWSER_KEY` in the environment that launches Codex, then add to your Codex config:

```toml
[mcp_servers.ghost_browser]
url = "https://<your-ghost-browser-host>/mcp"
bearer_token_env_var = "GHOST_BROWSER_KEY"
tool_timeout_sec = 90
```

See the [Codex MCP documentation](https://developers.openai.com/codex/mcp) for configuration.
Restart or start a new Codex session after configuring it.

## Claude (claude.ai)

In claude.ai open **Settings → Connectors → Add custom connector**, give it a name and paste the
endpoint above as the URL. Leave the OAuth client fields empty: Claude registers itself. Click
**Connect**. A Ghost Browser page opens and asks you, the owner, to allow the connection. If you are
not signed in, it sends you to sign in first and then continues by itself.

Allowing it adds a device login named "Claude (connector)" for your account. That device login is
the connector's credential. To revoke it, find it with `GET /v1/device/tokens` and remove it with
`DELETE /v1/device/tokens/:deviceId` (the console has no button for this yet). Claude then asks you
to connect again. Connecting the same client again
replaces its old token.

What is implemented: Protected Resource Metadata (RFC 9728) at
`/.well-known/oauth-protected-resource`, Authorization Server Metadata (RFC 8414) at
`/.well-known/oauth-authorization-server`, open Dynamic Client Registration (RFC 7591) at
`/oauth/register`, the authorization code flow with PKCE S256 only, and resource binding (RFC 8707).
Codes are single use and expire after one minute. Consent is accepted only from this server's own
page. The issuer is `TOOL_PUBLIC_URL` (or `PUBLIC_URL`) when set, otherwise the forwarded host.

## Claude Code

`claude mcp add --transport http ghost-browser <endpoint>`, then run `/mcp` in Claude Code and choose
to authenticate. It follows the same sign-in. Alternatively, configure an `Authorization` header
containing `Bearer ` followed by your key. Use a private configuration or environment variable, not a
checked-in project file containing the secret.

## Tools

`browser_open` starts an isolated session and returns an ID. `browser_navigate`, `browser_analyze`,
`browser_click`, `browser_type`, `browser_scroll`, `browser_read`, `browser_extract_product`, and `browser_screenshot` operate
on that session; `browser_list` lists your sessions and `browser_close` releases one. Analyze before
using numbered click or type. Click and type can perform real actions on websites, and page content
is untrusted. The existing browser API enforces ownership, session limits and URL checks. Sessions
still expire under the browser's existing idle and maximum-lifetime limits.

## Product A webshop drafts

Connect both Ghost Browser and Product A's merchant MCP to the same assistant. Open an AliExpress
product page in Ghost Browser, then call `browser_extract_product` on that session. It returns the
source URL, title, description, images, any structured price/currency/SKU, and warnings for missing
facts. This is read-only and does not save or publish anything. A login or challenge page returns no
product data; complete sign-in in the browser before trying again.

After reviewing the facts, use Product A's `list_shops` and `create_product_draft` for the selected
shop. Pass the original AliExpress URL as `data.originalUrl`; Product A stores it with the draft.
Set a real shop-currency retail price, a unique SKU and stock quantity based on verified facts.
AliExpress prices, variants, availability, shipping and fulfillment must be checked separately.
Product A's normal publication approval applies before the product goes live. Neither connector
places supplier orders or sets up automatic fulfillment.

## Replays: do a job once, repeat it with other inputs

Every job driven with the `browser_` tools is recorded (kept 14 days, never a password). `replay_save` turns it into a replay:

1. Do the job once. `replay_save` with `preview: true` shows the numbered steps.
2. Save it with a name and its inputs. An input is a value that was typed or opened, e.g. `{"name": "city", "example": "Hilversum"}`. A click on "the first result" goes in `byPosition`.
3. `replay_run` with other inputs. No model is involved.

Any later session on this connector or on the my-app.engineer connector sees it: `replay_list`, a note when a browser is opened, and a note when its site is reached.

What a run answers:

| state | meaning |
|---|---|
| `done` | every step was done; `result` is what the pages said |
| `done_with_doubts` | the steps ran, but the outcome looks wrong (e.g. the page is the one from the recording) |
| `waiting_to_send` | everything is filled in; the next step posts, sends, joins or buys. `replay_run` with the `runId` and `send: true` does it |
| `failed` | `failedStep`, `reason` (`not_found`, `signed_out`, `human_check`, `refused`), the page as it is, and a session that is still open |

A stopped run goes on with its `runId`. If the site changed, finish by hand in the same session and call `replay_save` with that `sessionId` and the `replayId`: the replay is repaired.

The same inputs are never sent twice unless `again: true` is given.

### Tables, whole lists, many inputs

- `fields` on `replay_save` makes a run return rows. Each field is a name and the value exactly as the recorded page showed it. Where it stands is learned from that, and a save is refused when the example cannot be found again.
- `list: true`: the fields are one row of a list on one page; every row comes back.
- `repeat: {"from": 3, "to": 4, "max": 10}`: do those steps for every item of the list, not only the one opened in the recording. Never possible with a step that sends.
- `runs` on `replay_run`: up to 25 sets of inputs, one after the other, one table without doubles.

### On a schedule

`replay_schedule` runs a job every day at a time or every few hours. The first run learns what is there. After that the owner gets a phone notification only for new rows, or once when the job stopped working.

### Phone apps

Work with the `app_` tools is recorded from the first `app_open`, whose answer gives the `sessionId` for `replay_save`. App control's own limits stay: only allowed apps, not while the phone is locked, and a run stops when another app comes to the front. An input that is a name to tap (a person in a chat list) is only matched by that name.

The phone, desktop and web app show the replays under Flows, Replays: fill in the inputs and press Run.
