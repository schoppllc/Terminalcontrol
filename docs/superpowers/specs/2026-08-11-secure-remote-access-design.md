# Secure remote access — design

Date: 2026-08-11

## Problem

FleetView has no authentication anywhere. `server/index.js` binds `127.0.0.1`
(`server/index.js:26`) and that bind is the *entire* security model: every
`/api/*` route and both WebSocket endpoints are unauthenticated, so any process
that can open a socket to port 4280 can spawn a shell. `FLEET_HOST=0.0.0.0` is
the only existing escape hatch and it converts the tool into unauthenticated
remote code execution for the whole LAN.

The user wants to reach the terminals from an iPhone and a second laptop while
the host MacBook sits at a desk on power. That requires reachability from
outside loopback, which today means removing the only control that exists.

## Goal

Reach FleetView from the user's own devices with no publicly reachable
endpoint, no open router port, and no single credential whose theft grants a
shell. Plus a phone-usable client, since the 4-up terminal grid is unusable at
390px.

Non-goals: multi-user access, sharing with other people, access from machines
the user does not control, and access while the host is asleep or travelling.

## Trust model

Three layers. Only the third is authoritative.

1. **Tailscale (transport).** WireGuard device-to-device. No router port
   opened, nothing publicly resolvable, no public DNS record. Removes the
   network from the attack surface.
2. **Tailscale identity header (hint).** `tailscale serve` injects
   `Tailscale-User-Login`, `Tailscale-User-Name`, and
   `Tailscale-User-Profile-Pic` into proxied requests, and strips those headers
   from inbound requests so a remote client cannot spoof them. Used to label
   the session and to reject unknown logins before the auth ceremony. **Never
   sufficient on its own.**
3. **Passkey session cookie (gate).** WebAuthn assertion mints a signed cookie.
   This is what actually authorizes a request.

### Why layer 2 is not trusted alone

Tailscale's own guidance is that header identity is only as trustworthy as the
backend's bind: anything that can reach the backend directly can set those
headers itself. Serve strips them from *inbound* tailnet traffic, but it cannot
stop a process on the host from connecting to the backend port and inventing
them. A live bug of exactly this shape exists in another project — trusting
`Tailscale-User-Login` whenever the immediate peer is loopback, which a local
reverse proxy defeats (denoland/clawpatrol#316).

A forged header cannot produce a WebAuthn assertion. Layer 3 holds even when
layer 2 is lied to.

### The loopback-provenance problem

`tailscale serve` proxies to `localhost`, so a proxied request and the user's
local browser both arrive from `127.0.0.1`. They are indistinguishable by peer
IP. If loopback remains implicitly trusted (today's behavior), Serve traffic
inherits that trust and layer 3 is bypassed entirely.

Resolved by **provenance by listener, not by inspection**:

| Listener | Reachable by | Auth required |
|---|---|---|
| `127.0.0.1:4280` (existing) | local browser, `npm run go` | none — status quo |
| `127.0.0.1:4281` (new, Serve target) | `tailscale serve` only | always |

Two listeners sharing one Express app and one `PtyManager`; the listener a
request arrived on determines the rule. Nothing is sniffed, nothing is spoofable
by header. The dedicated port is the only thing `tailscale serve` is configured
to proxy to.

Loopback on 4280 staying unauthenticated is deliberate: physical access to an
unlocked Mac is already game over, and preserving it keeps `npm run go` working
untouched. It also gives the two host-only controls a home — opening an
enrollment window, and editing the allowed-logins list — which is what makes
"only from the Mac" enforceable rather than advisory.

## Components

### `server/auth.js` (new)

Owns credentials, sessions, and the signing key. One purpose, no HTTP wiring.

- Stores enrolled credentials and allowed logins in `~/.fleetview/auth.json`
  (mode `0600`), alongside the existing `~/.fleetview/` tmux sockets.
- Signs session cookies with an HMAC key generated on first run and stored in
  the same file. Rotating the key invalidates every session.
- Exports: `isEnrolled()`, `allowedLogins()`, `beginRegistration()`,
  `finishRegistration()`, `beginAuthentication()`, `finishAuthentication()`,
  `verifySession(cookieValue)`, `reset()`.
- WebAuthn RP ID is the `ts.net` hostname, read from `tailscale status --json`
  at startup and cached. Credentials are therefore bound to the remote origin.

### `server/auth-routes.js` (new)

Express router mounting `/auth/*`: challenge issue/verify for registration and
authentication, session status, and logout. Kept separate from `auth.js` so the
credential logic is testable without HTTP.

### `server/index.js` (changed)

- Second `createServer(app)` listener on the Serve port.
- A gate that, for requests on the Serve listener, requires a valid session
  cookie and an allowed `Tailscale-User-Login`; requests on 4280 pass through.
- **The `server.on("upgrade")` handler (`server/index.js:410`) applies the same
  gate.** Guarding `/api/*` alone would leave `/term?pane=` open, which is the
  terminal itself. This is the single most important line in the change.

### Client (changed)

- Auth screen shown when `/auth/status` reports no session: one button that runs
  the WebAuthn ceremony, plus an enrollment path shown only on 4280.
- Mobile breakpoint at `max-width: 700px`, gated on viewport width — not
  user-agent — so a narrow desktop window gets the same view.

### `package.json` (changed)

Adds `auth:reset` (`node server/auth-reset.js`) for revocation and lockout
recovery, alongside the existing `service:install` / `doctor` scripts.

### `scripts/install-service.js` (changed)

Add a `caffeinate` power assertion so the host stays network-reachable at the
desk. Remote access is worthless if the MacBook sleeps. Scoped to the service's
lifetime, not a global `pmset` change.

## Session lifecycle

- **Enrollment:** over `https://<device>.<tailnet>.ts.net`, opened from the host
  itself via MagicDNS. **Not** over `localhost:4280` — WebAuthn requires `rp.id`
  to equal or be a registrable suffix of the calling page's domain, and the
  `ts.net` name is neither for `localhost`, so `navigator.credentials.create()`
  would throw `SecurityError` before a request ever left the browser. A passkey
  bound to `localhost` would be useless remotely, so there is no second
  credential; there is one origin, and it is the remote one.

  Because that origin is the remote listener, registration is not gated on which
  listener the request arrived at. It is gated on an **explicitly opened
  enrollment window**: `POST /auth/enroll/open`, reachable only on
  `localhost:4280`, opens a 10-minute window during which the register routes
  work. Outside a window they return 403. The window is in-memory only — a
  server restart closes it, which is intended.

  The iPhone inherits the credential through iCloud Keychain passkey sync; no
  separate enrollment. Adding an unrelated device means opening a new window
  from the host.
- **Authentication:** on the Serve listener, `/auth/status` returns unauthorized,
  the client runs an assertion, the server verifies and sets the cookie.
- **Cookie:** `HttpOnly`, `Secure`, `SameSite=Strict`, signed. 12-hour lifetime,
  sliding on activity.
- **Revocation / lockout:** `npm run auth:reset` clears credentials and rotates
  the signing key — instant revocation for a lost phone. Recovery needs no
  special path because `localhost:4280` never requires a passkey; walk to the
  Mac and re-enroll.
- **Allowed logins:** an explicit list checked against `Tailscale-User-Login`
  before a challenge is issued, so an unknown tailnet user never reaches the
  ceremony. The list is **curated, never self-growing** — the login path must
  not add to it, or the "list" becomes whatever a forgeable header claims. It is
  written once at enrollment (the identity that completed the ceremony) and
  edited thereafter from a settings panel served only on `localhost:4280`, so
  who may connect remotely can only be changed while sitting at the Mac.

## Mobile view

Below `max-width: 700px` the grid is replaced by a list. No drag, no zoom, no
multi-pane layout.

Each row renders the pane's name (falling back to the folder basename), a status
badge, and the pinned prompt as a subtitle. Status is derived from data that
already exists — no new server model:

| Status | Source |
|---|---|
| Needs you | `attention.waiting && attention.kind === "question"` |
| Done | `attention.waiting && attention.kind === "done"` |
| Running | live pane, no attention |
| Set aside | pane is dormant |
| Flagged | `followUp` |

Subtitle is `lastInput`, the prompt already pinned by the `UserPromptSubmit`
hook. This makes the list a second renderer over the model that drives the
existing tray chips, not a new concept.

Tapping a row opens that pane full-screen with a back button. **One xterm is
mounted at a time**; the others stay attached server-side and keep buffering, so
nothing is missed while another pane is on screen.

A **soft-key row** sits above the keyboard with Esc, Ctrl, Tab, and arrows. No
iOS keyboard has these and Claude Code is unusable without Esc and arrows.

## Data flow

```
iPhone ──WireGuard──▶ tailscaled ──▶ tailscale serve (TLS, injects identity)
                                          │
                                          ▼  http://127.0.0.1:4281
                                   [Serve listener] ── gate: cookie + allowed login
                                          │                     │ fail → /auth
                                          ▼
                                   Express app / PtyManager ──▶ tmux ──▶ shell
                                          ▲
local browser ──▶ [127.0.0.1:4280] ───────┘  (no gate — status quo)
```

## Error handling

- **Tailscale not installed or not running:** the Serve listener does not start;
  4280 behaves exactly as today. `npm run doctor` gains a Tailscale check
  alongside the existing tmux/curl/claude checks.
- **RP ID unavailable** (`tailscale status` fails): Serve listener refuses to
  start rather than falling back to a weaker RP ID. Fail closed.
- **No credential enrolled:** the Serve listener serves only the auth screen,
  which explains that enrollment must happen at the host on 4280.
- **Expired session:** WebSocket upgrade is rejected with 401; the client
  already auto-reconnects (`client/src/terminal.ts`), so it shows the auth
  screen instead of retrying blindly.
- **Port conflict on the Serve port:** the existing readable EADDRINUSE exit
  (`server/index.js:454`) is extended to cover it.

## Testing

Per the repo's convention — no test framework, throwaway Node scripts against
isolated state, never booting a real server (it would read the live
`sessions.json` and reattach real tmux sessions).

- `server/auth.js` in isolation with a temp `auth.json`: sign/verify round trip,
  tampered cookie rejected, expired cookie rejected, key rotation invalidates
  prior sessions, allowed-login list enforced.
- The gate as a pure function over `(listener, headers, cookie)`: the matrix of
  Serve-vs-local × valid-vs-missing-vs-forged.
- **Explicit case: a request to the Serve listener carrying a forged
  `Tailscale-User-Login` and no cookie must be rejected.** This is the bug this
  design exists to avoid; it gets its own test.
- WebSocket upgrade rejection, using `fetch` against an in-process app on a
  unique port. Never `spawnSync` curl — it deadlocks the event loop.

## Sequencing

The auth work and the mobile view are independent and can ship separately. Auth
first: the mobile view is not useful until the phone can reach the server.

1. `server/auth.js` + tests
2. Serve listener, gate, upgrade-handler gate + tests
3. Client auth screen and enrollment
4. `tailscale serve` setup, documented in CLAUDE.md prerequisites
5. `caffeinate` assertion in the service installer
6. Mobile list, full-screen pane, soft-key row

## Open decisions

None. Session lifetime (12h sliding), second factor (passkey, not TOTP), and
access scope (own devices only) were settled during design.
