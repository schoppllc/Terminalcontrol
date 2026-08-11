# Secure Remote Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reach FleetView from the user's own devices over Tailscale, with a passkey session cookie as the authoritative gate, and no publicly reachable endpoint.

**Architecture:** A second HTTP listener on a dedicated loopback port is the only thing `tailscale serve` proxies to. Requests arriving on that listener always require a valid passkey-minted session cookie; requests on the existing port 4280 keep today's unauthenticated local behavior. Provenance is determined by `req.socket.localPort` — which listener the kernel accepted the connection on — never by an HTTP header, which a local process could forge.

**Tech Stack:** Node 20 ESM, Express 4, `ws`, `@simplewebauthn/server` v13 + `@simplewebauthn/browser` v13, Tailscale Serve, Node `crypto` for HMAC session cookies.

## Global Constraints

- Node `>=20.0.0` (required by `@simplewebauthn/server` v13; host is on v20.20.0).
- **Never boot a real server in a test.** `server/index.js` hardcodes `sessions.json` / `layouts.json` / `tasks.json` under the repo root and reattaches real tmux sessions. Test modules directly with temp files and unique ports.
- **No test framework, no committed tests.** Verify with throwaway Node scripts run ad-hoc via `node`; delete them before committing. Each task below names the script, its assertions, and the exact command.
- When exercising HTTP in-process, use `fetch` (async). A synchronous `spawnSync` curl against an in-process server **deadlocks the event loop**.
- `npm run typecheck` (`tsc --noEmit`) must pass — `vite build` uses esbuild and does NOT typecheck.
- Auth state lives in `~/.fleetview/auth.json`, mode `0600`, beside the existing tmux sockets. It is machine-local state and must never be committed.
- Match surrounding style: small single-purpose modules, comments that explain *why*, no defensive noise.
- Commit only at the steps that say commit.

## File Structure

| File | Responsibility |
|---|---|
| `server/auth-store.js` (new) | Persist credentials + allowed logins; mint and verify signed session cookies. No HTTP. |
| `server/auth-gate.js` (new) | Pure decision: given listener port, headers, and cookie, is this request allowed? |
| `server/auth-routes.js` (new) | Express router for `/auth/*` — WebAuthn ceremonies over `auth-store`. |
| `server/auth-reset.js` (new) | CLI entry for `npm run auth:reset`. |
| `server/tailscale.js` (new) | Read the tailnet DNS name from `tailscale status --json`; detect availability. |
| `server/index.js` (modify) | Second listener; apply gate to Express and to the `upgrade` handler. |
| `client/src/auth.ts` (new) | Auth screen + WebAuthn ceremony calls. |
| `client/src/main.ts` (modify) | Gate boot on `/auth/status`. |
| `package.json` (modify) | Deps + `auth:reset` script. |
| `scripts/preflight.js` (modify) | Tailscale check in `npm run doctor`. |
| `scripts/install-service.js` (modify) | `caffeinate` power assertion. |
| `CLAUDE.md` (modify) | Prerequisites + remote-access invariants. |

**Deviation from the spec, intentional:** the spec named a single `server/auth.js`. It is split into `auth-store.js` (state) and `auth-gate.js` (decision) because the gate must be a pure function to be testable against the forged-header case, and mixing it with file I/O would make that test require a temp file for no reason.

---

### Task 1: Auth store — credentials and signed sessions

**Files:**
- Create: `server/auth-store.js`
- Test: `scripts/tmp-test-auth-store.mjs` (throwaway, deleted before commit)

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:
  - `new AuthStore(path)` — reads/creates the JSON file at `path`.
  - `store.isEnrolled(): boolean`
  - `store.allowedLogins(): string[]`
  - `store.isAllowed(login: string): boolean`
  - `store.credentials(): Array<{id: string, publicKey: string, counter: number, transports: string[]}>` — `publicKey` is base64url.
  - `store.addCredential({id, publicKey, counter, transports}): void`
  - `store.updateCounter(id: string, counter: number): void`
  - `store.allowLogin(login: string): void`
  - `store.mintSession(login: string, ttlMs: number): string`
  - `store.verifySession(value: string): {login: string, exp: number} | null`
  - `store.reset(): void` — clears credentials and rotates the signing key.

- [ ] **Step 1: Write the failing test**

Create `scripts/tmp-test-auth-store.mjs`:

```js
import { AuthStore } from "../server/auth-store.js";
import { mkdtempSync, statSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const dir = mkdtempSync(join(tmpdir(), "fleet-auth-"));
const path = join(dir, "auth.json");

// --- enrollment state ---
const s = new AuthStore(path);
assert.equal(s.isEnrolled(), false, "fresh store is not enrolled");
s.addCredential({ id: "cred-1", publicKey: "cHVibGlj", counter: 0, transports: ["internal"] });
assert.equal(s.isEnrolled(), true, "enrolled after adding a credential");
assert.equal(s.credentials()[0].id, "cred-1");

// --- file permissions: the signing key lives here ---
assert.equal(statSync(path).mode & 0o777, 0o600, "auth.json must be 0600");

// --- counter updates persist across reload ---
s.updateCounter("cred-1", 7);
assert.equal(new AuthStore(path).credentials()[0].counter, 7, "counter persists");

// --- allowed logins ---
assert.equal(s.isAllowed("nobody@example.com"), false, "unknown login rejected");
s.allowLogin("me@example.com");
assert.equal(s.isAllowed("me@example.com"), true, "allowed login accepted");
assert.equal(s.isAllowed("ME@EXAMPLE.COM"), true, "login match is case-insensitive");

// --- session round trip ---
const cookie = s.mintSession("me@example.com", 60_000);
assert.equal(s.verifySession(cookie).login, "me@example.com", "valid cookie verifies");

// --- tampering ---
assert.equal(s.verifySession(cookie.slice(0, -1) + "x"), null, "bad signature rejected");
assert.equal(s.verifySession("garbage"), null, "malformed cookie rejected");
assert.equal(s.verifySession(""), null, "empty cookie rejected");
const [payload] = cookie.split(".");
assert.equal(s.verifySession(payload + ".") , null, "missing signature rejected");

// --- payload swap keeps the old signature: must fail ---
const forged =
  Buffer.from(JSON.stringify({ login: "attacker@evil.com", exp: Date.now() + 60_000 }))
    .toString("base64url") + "." + cookie.split(".")[1];
assert.equal(s.verifySession(forged), null, "re-signed payload swap rejected");

// --- expiry ---
const expired = s.mintSession("me@example.com", -1);
assert.equal(s.verifySession(expired), null, "expired cookie rejected");

// --- a corrupt store is set aside, never silently destroyed ---
const cdir = mkdtempSync(join(tmpdir(), "fleet-corrupt-"));
const cpath = join(cdir, "auth.json");
writeFileSync(cpath, "{not json");
const recovered = new AuthStore(cpath);
assert.equal(readFileSync(`${cpath}.corrupt`, "utf8"), "{not json", "original bytes preserved");
assert.equal(recovered.isEnrolled(), false, "recovered store starts fresh");
assert.ok(recovered.verifySession(recovered.mintSession("x", 60_000)), "recovered store works");

// --- a first run must NOT leave a .corrupt file behind ---
const fresh = join(mkdtempSync(join(tmpdir(), "fleet-first-")), "auth.json");
new AuthStore(fresh);
assert.equal(existsSync(`${fresh}.corrupt`), false, "first run creates no .corrupt file");

// --- reset revokes everything ---
const live = s.mintSession("me@example.com", 60_000);
s.reset();
assert.equal(s.verifySession(live), null, "reset invalidates existing sessions");
assert.equal(s.isEnrolled(), false, "reset clears credentials");

console.log("auth-store: all assertions passed");
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/tmp-test-auth-store.mjs`
Expected: FAIL — `Cannot find module '.../server/auth-store.js'`

- [ ] **Step 3: Write minimal implementation**

Create `server/auth-store.js`:

```js
import { randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, renameSync } from "node:fs";
import { dirname } from "node:path";

// Credentials + the session signing key for remote access.
//
// The signing key is the revocation lever: rotating it invalidates every
// outstanding cookie at once, which is what `npm run auth:reset` is for when a
// device is lost. Because the key lives here, the file is 0600.
export class AuthStore {
  constructor(path) {
    this.path = path;
    this._load();
  }

  _load() {
    let data = null;
    if (existsSync(this.path)) {
      try {
        data = JSON.parse(readFileSync(this.path, "utf8"));
      } catch (e) {
        // Starting over is right — a store we can't read can't authorize
        // anyone. Destroying it silently is not: this file holds every
        // enrolled passkey. Set the original aside under an unused name so a
        // second incident can't erase the first one's copy, and say where.
        let corruptPath = `${this.path}.corrupt`;
        let i = 1;
        while (existsSync(corruptPath)) corruptPath = `${this.path}.corrupt.${i++}`;
        console.warn(
          `[fleetview] could not read ${this.path} (${e.message}); saved to ${corruptPath}, starting fresh`
        );
        renameSync(this.path, corruptPath);
        data = null;
      }
    }
    this.data = {
      key: data?.key || randomBytes(32).toString("base64url"),
      credentials: data?.credentials || [],
      logins: data?.logins || [],
    };
    if (!data) this._save();
  }

  _save() {
    mkdirSync(dirname(this.path), { recursive: true });
    // Deliberately unguarded, unlike LayoutStore._persist(): a failed write
    // means the signing key or a credential did not persist, and continuing as
    // if it had would leave the next start silently disagreeing about who is
    // enrolled.
    writeFileSync(this.path, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    chmodSync(this.path, 0o600); // corrects an already-existing file
  }

  isEnrolled() {
    return this.data.credentials.length > 0;
  }

  credentials() {
    return this.data.credentials.map((c) => ({ ...c, transports: [...c.transports] }));
  }

  addCredential({ id, publicKey, counter, transports }) {
    this.data.credentials.push({
      id,
      publicKey,
      counter: counter || 0,
      transports: transports || [],
    });
    this._save();
  }

  updateCounter(id, counter) {
    const c = this.data.credentials.find((x) => x.id === id);
    if (!c) return;
    c.counter = counter;
    this._save();
  }

  allowedLogins() {
    return [...this.data.logins];
  }

  isAllowed(login) {
    return this.data.logins.includes(String(login || "").toLowerCase());
  }

  allowLogin(login) {
    const l = String(login || "").toLowerCase();
    if (l && !this.data.logins.includes(l)) {
      this.data.logins.push(l);
      this._save();
    }
  }

  _sign(payloadB64) {
    return createHmac("sha256", this.data.key).update(payloadB64).digest("base64url");
  }

  mintSession(login, ttlMs) {
    const payload = Buffer.from(
      JSON.stringify({ login, exp: Date.now() + ttlMs })
    ).toString("base64url");
    return `${payload}.${this._sign(payload)}`;
  }

  verifySession(value) {
    const [payload, sig] = String(value || "").split(".");
    if (!payload || !sig) return null;
    const expected = this._sign(payload);
    // timingSafeEqual throws on unequal LENGTH (not unequal content), so the
    // length check below is a precondition, not an optimization.
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    let claims;
    try {
      claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    if (!claims?.exp || claims.exp < Date.now()) return null;
    return claims;
  }

  reset() {
    this.data.key = randomBytes(32).toString("base64url");
    this.data.credentials = [];
    this._save();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node scripts/tmp-test-auth-store.mjs`
Expected: PASS — `auth-store: all assertions passed`

- [ ] **Step 5: Delete the throwaway test and commit**

```bash
rm scripts/tmp-test-auth-store.mjs
git add server/auth-store.js
git commit -m "feat(auth): credential store with signed session cookies"
```

---

### Task 2: The gate — provenance by listener, not by header

This is the security core. It gets its own task so a reviewer can reject it independently.

**Files:**
- Create: `server/auth-gate.js`
- Test: `scripts/tmp-test-auth-gate.mjs` (throwaway)

**Interfaces:**
- Consumes: `AuthStore#verifySession`, `AuthStore#isAllowed` from Task 1.
- Produces: `makeGate({ store, servePort })` returning
  `gate({ localPort, headers }) => {ok: true, login: string|null} | {ok: false, reason: "unauthenticated"|"forbidden-login"}`
  and the named export `parseCookies(header: string) => Record<string,string>`, plus the constant `SESSION_COOKIE = "fleet_session"`.

- [ ] **Step 1: Write the failing test**

Create `scripts/tmp-test-auth-gate.mjs`:

```js
import { AuthStore } from "../server/auth-store.js";
import { makeGate, parseCookies, SESSION_COOKIE } from "../server/auth-gate.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const store = new AuthStore(join(mkdtempSync(join(tmpdir(), "fleet-gate-")), "auth.json"));
store.allowLogin("me@example.com");
const gate = makeGate({ store, servePort: 4290, sessionTtlMs: 60_000 });

const cookieHdr = (v) => ({ cookie: `${SESSION_COOKIE}=${v}` });
const good = store.mintSession("me@example.com", 60_000);

// --- cookie parsing ---
assert.deepEqual(parseCookies("a=1; b=2"), { a: "1", b: "2" });
assert.deepEqual(parseCookies(""), {});
assert.deepEqual(parseCookies("weird"), {});

// --- local listener: unauthenticated, exactly as today ---
assert.equal(gate({ localPort: 4280, headers: {} }).ok, true, "local port needs no auth");

// --- serve listener: cookie required ---
assert.equal(gate({ localPort: 4290, headers: {} }).ok, false, "serve port rejects no cookie");
assert.equal(
  gate({ localPort: 4290, headers: {} }).reason,
  "unauthenticated",
  "missing cookie reports unauthenticated"
);
assert.equal(
  gate({ localPort: 4290, headers: cookieHdr(good) }).ok,
  true,
  "serve port accepts a valid cookie"
);
assert.equal(
  gate({ localPort: 4290, headers: cookieHdr(good) }).login,
  "me@example.com",
  "gate reports the session login"
);

// --- THE bug this design exists to prevent ---
// A forged Tailscale identity header with no cookie must NOT authenticate.
assert.equal(
  gate({ localPort: 4290, headers: { "tailscale-user-login": "me@example.com" } }).ok,
  false,
  "forged identity header alone must be rejected"
);

// --- tampered and expired cookies ---
assert.equal(
  gate({ localPort: 4290, headers: cookieHdr(good.slice(0, -1) + "x") }).ok,
  false,
  "tampered cookie rejected"
);
assert.equal(
  gate({ localPort: 4290, headers: cookieHdr(store.mintSession("me@example.com", -1)) }).ok,
  false,
  "expired cookie rejected"
);

// --- a login removed from the allowlist loses access even with a live cookie ---
const revoked = new AuthStore(join(mkdtempSync(join(tmpdir(), "fleet-gate2-")), "auth.json"));
const gate2 = makeGate({ store: revoked, servePort: 4290, sessionTtlMs: 60_000 });
const orphan = revoked.mintSession("ghost@example.com", 60_000);
const res = gate2({ localPort: 4290, headers: cookieHdr(orphan) });
assert.equal(res.ok, false, "cookie for a non-allowed login is rejected");
assert.equal(res.reason, "forbidden-login", "reports forbidden-login");

console.log("auth-gate: all assertions passed");
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/tmp-test-auth-gate.mjs`
Expected: FAIL — `Cannot find module '.../server/auth-gate.js'`

- [ ] **Step 3: Write minimal implementation**

Create `server/auth-gate.js`:

```js
export const SESSION_COOKIE = "fleet_session";

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // Malformed percent-encoding (`x=%`): treat this segment as absent rather
      // than letting a URIError escape — the gate must always return a verdict.
      continue;
    }
  }
  return out;
}

/**
 * Decides whether a request may proceed.
 *
 * Provenance comes from `localPort` — the port the kernel accepted the
 * connection on — because `tailscale serve` proxies to loopback, so a proxied
 * request and a local browser request are indistinguishable by peer IP. A
 * dedicated listener is the only thing serve is pointed at, so the port is an
 * unforgeable statement about how the request arrived.
 *
 * Tailscale's identity headers are deliberately NOT consulted here. Serve
 * strips them from inbound traffic, but any process on this machine can connect
 * to the serve port and invent them; only the signed cookie is authoritative.
 */
export function makeGate({ store, servePort }) {
  return function gate({ localPort, headers }) {
    // Fails closed on purpose: only a port that is provably a number AND not
    // the serve port skips auth. A string, undefined, or NaN would otherwise
    // satisfy `!== servePort` and bypass the gate on the port it protects.
    if (typeof localPort === "number" && !Number.isNaN(localPort) && localPort !== servePort) {
      return { ok: true, login: null }; // local: status quo
    }
    const raw = parseCookies(headers?.cookie)[SESSION_COOKIE];
    const claims = raw ? store.verifySession(raw) : null;
    if (!claims) return { ok: false, reason: "unauthenticated" };
    if (!store.isAllowed(claims.login)) return { ok: false, reason: "forbidden-login" };
    return { ok: true, login: claims.login };
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node scripts/tmp-test-auth-gate.mjs`
Expected: PASS — `auth-gate: all assertions passed`

- [ ] **Step 5: Delete the throwaway test and commit**

```bash
rm scripts/tmp-test-auth-gate.mjs
git add server/auth-gate.js
git commit -m "feat(auth): request gate keyed on listener provenance"
```

---

### Task 3: Tailnet identity helper

**Files:**
- Create: `server/tailscale.js`
- Test: `scripts/tmp-test-tailscale.mjs` (throwaway)

**Interfaces:**
- Consumes: nothing.
- Produces: `tailnetName(): string | null` — the host's tailnet DNS name with the trailing dot stripped and lowercased (e.g. `mymac.tailnet-1234.ts.net`), or `null` when Tailscale is absent or not logged in. Also `parseTailnetName(json: string): string | null`, exported so it can be tested without Tailscale installed.

- [ ] **Step 1: Write the failing test**

Create `scripts/tmp-test-tailscale.mjs`:

```js
import { parseTailnetName } from "../server/tailscale.js";
import assert from "node:assert/strict";

assert.equal(
  parseTailnetName(JSON.stringify({ Self: { DNSName: "MyMac.tailnet-1234.ts.net." } })),
  "mymac.tailnet-1234.ts.net",
  "strips the trailing dot and lowercases"
);
assert.equal(parseTailnetName(JSON.stringify({ Self: {} })), null, "no DNSName -> null");
assert.equal(parseTailnetName(JSON.stringify({})), null, "no Self -> null");
assert.equal(parseTailnetName("not json"), null, "malformed json -> null");
assert.equal(parseTailnetName(""), null, "empty -> null");

console.log("tailscale: all assertions passed");
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/tmp-test-tailscale.mjs`
Expected: FAIL — `Cannot find module '.../server/tailscale.js'`

- [ ] **Step 3: Write minimal implementation**

Create `server/tailscale.js`:

```js
import { execFileSync } from "node:child_process";

export function parseTailnetName(json) {
  let status;
  try {
    status = JSON.parse(json);
  } catch {
    return null;
  }
  const name = status?.Self?.DNSName;
  if (!name) return null;
  return String(name).replace(/\.$/, "").toLowerCase();
}

// The tailnet DNS name doubles as the WebAuthn RP ID, so a passkey is bound to
// the remote origin and is useless anywhere else. null means Tailscale isn't
// installed or isn't logged in — the caller must then refuse to start the
// remote listener rather than fall back to a weaker RP ID.
export function tailnetName() {
  try {
    return parseTailnetName(
      execFileSync("tailscale", ["status", "--json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        // Bounded because this runs synchronously at startup, before the
        // listener exists. An installed-but-logged-out daemon never answers
        // `status`, which would otherwise hang FleetView forever. A healthy
        // daemon replies in milliseconds; timing out just means remote off.
        timeout: 2000,
      })
    );
  } catch {
    return null;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node scripts/tmp-test-tailscale.mjs`
Expected: PASS — `tailscale: all assertions passed`

- [ ] **Step 5: Delete the throwaway test and commit**

```bash
rm scripts/tmp-test-tailscale.mjs
git add server/tailscale.js
git commit -m "feat(auth): read the tailnet DNS name for use as the WebAuthn RP ID"
```

---

### Task 4: WebAuthn routes

**Files:**
- Create: `server/auth-routes.js`
- Modify: `package.json` (add deps + `auth:reset` script)
- Create: `server/auth-reset.js`
- Test: `scripts/tmp-test-auth-routes.mjs` (throwaway)

**Interfaces:**
- Consumes: `AuthStore` (Task 1), `SESSION_COOKIE` (Task 2), `tailnetName` (Task 3).
- Produces: `makeAuthRouter({ store, rpID, servePort, sessionTtlMs })` — an Express `Router` mounting:
  - `GET  /auth/status` → `{authenticated: boolean, enrolled: boolean, login: string|null, canEnroll: boolean}`
  - `POST /auth/register/options` → registration options JSON (local listener only)
  - `POST /auth/register/verify` → `{verified: boolean}` (local listener only)
  - `POST /auth/login/options` → authentication options JSON
  - `POST /auth/login/verify` → `{verified: boolean}`, sets the session cookie
  - `POST /auth/logout` → clears the cookie

- [ ] **Step 1: Install dependencies**

```bash
npm install @simplewebauthn/server@^13.3.2 @simplewebauthn/browser@^13.3.0
```

Then add to the `scripts` block of `package.json`:

```json
"auth:reset": "node server/auth-reset.js"
```

- [ ] **Step 2: Write the failing test**

Create `scripts/tmp-test-auth-routes.mjs`. This exercises the router in-process on a unique port with `fetch` — never the real server.

```js
import express from "express";
import { AuthStore } from "../server/auth-store.js";
import { makeAuthRouter } from "../server/auth-routes.js";
import { SESSION_COOKIE } from "../server/auth-gate.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const store = new AuthStore(join(mkdtempSync(join(tmpdir(), "fleet-routes-")), "auth.json"));
const app = express();
app.use(express.json());
app.use(
  makeAuthRouter({ store, rpID: "mymac.tailnet-1234.ts.net", servePort: 4290, sessionTtlMs: 60_000 })
);

const server = app.listen(0);
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${server.address().port}`;

// --- status on a fresh store ---
let res = await fetch(`${base}/auth/status`);
let body = await res.json();
assert.equal(body.enrolled, false, "fresh store reports not enrolled");
assert.equal(body.authenticated, false, "no cookie -> not authenticated");

// --- registration options are issued and carry the right RP ID ---
res = await fetch(`${base}/auth/register/options`, { method: "POST" });
assert.equal(res.status, 200, "register options issued on the local listener");
body = await res.json();
assert.equal(body.rp.id, "mymac.tailnet-1234.ts.net", "RP ID is the tailnet name");
assert.ok(body.challenge, "a challenge is issued");

// --- login options are refused before anything is enrolled ---
res = await fetch(`${base}/auth/login/options`, { method: "POST" });
assert.equal(res.status, 409, "login options refused while unenrolled");

// --- with a credential present, login options list it ---
store.addCredential({ id: "cred-1", publicKey: "cHVibGlj", counter: 0, transports: ["internal"] });
res = await fetch(`${base}/auth/login/options`, { method: "POST" });
assert.equal(res.status, 200, "login options issued once enrolled");
body = await res.json();
assert.equal(body.allowCredentials[0].id, "cred-1", "enrolled credential is offered");

// --- a garbage assertion must not mint a session ---
res = await fetch(`${base}/auth/login/verify`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "cred-1", response: {} }),
});
assert.equal(res.status, 401, "malformed assertion is rejected");
assert.equal(res.headers.get("set-cookie"), null, "no cookie on a failed assertion");

// --- status reflects a valid cookie ---
const cookie = store.mintSession("me@example.com", 60_000);
store.allowLogin("me@example.com");
res = await fetch(`${base}/auth/status`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } });
body = await res.json();
assert.equal(body.authenticated, true, "valid cookie -> authenticated");
assert.equal(body.login, "me@example.com", "status reports the login");

// --- logout clears the cookie ---
res = await fetch(`${base}/auth/logout`, {
  method: "POST",
  headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
});
assert.match(res.headers.get("set-cookie") || "", /Max-Age=0/, "logout expires the cookie");

server.close();
console.log("auth-routes: all assertions passed");
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node scripts/tmp-test-auth-routes.mjs`
Expected: FAIL — `Cannot find module '.../server/auth-routes.js'`

- [ ] **Step 4: Write minimal implementation**

Create `server/auth-routes.js`:

```js
import { Router } from "express";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { SESSION_COOKIE, parseCookies } from "./auth-gate.js";

// Challenges are single-use and short-lived, so memory is the right home: a
// server restart invalidating an in-flight ceremony is harmless (retry), and
// persisting them would only widen what an attacker could read.
const CHALLENGE_TTL_MS = 120_000;

export function makeAuthRouter({ store, rpID, servePort, sessionTtlMs }) {
  const router = Router();
  const origin = `https://${rpID}`;
  const challenges = new Map(); // key -> {challenge, exp}

  const putChallenge = (key, challenge) => {
    challenges.set(key, { challenge, exp: Date.now() + CHALLENGE_TTL_MS });
  };
  const takeChallenge = (key) => {
    const e = challenges.get(key);
    challenges.delete(key); // single use, success or failure
    return e && e.exp > Date.now() ? e.challenge : null;
  };
  // Enrollment happens at the machine itself; allowing it over the remote
  // listener would let a stolen session enroll a second, permanent credential.
  const isLocal = (req) => req.socket.localPort !== servePort;

  const sessionOf = (req) => {
    const raw = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    return raw ? store.verifySession(raw) : null;
  };

  router.get("/auth/status", (req, res) => {
    const claims = sessionOf(req);
    res.json({
      authenticated: Boolean(claims && store.isAllowed(claims.login)),
      enrolled: store.isEnrolled(),
      login: claims?.login || null,
      canEnroll: isLocal(req),
    });
  });

  router.post("/auth/register/options", async (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ error: "enroll at the host" });
    const options = await generateRegistrationOptions({
      rpName: "FleetView",
      rpID,
      userName: "fleetview",
      attestationType: "none",
      excludeCredentials: store.credentials().map((c) => ({
        id: c.id,
        transports: c.transports,
      })),
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "required",
      },
    });
    putChallenge("register", options.challenge);
    res.json(options);
  });

  router.post("/auth/register/verify", async (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ error: "enroll at the host" });
    const expectedChallenge = takeChallenge("register");
    if (!expectedChallenge) return res.status(400).json({ error: "no challenge" });
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: req.body,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
      });
    } catch {
      return res.status(400).json({ verified: false });
    }
    if (!verification.verified) return res.status(400).json({ verified: false });
    const { credential } = verification.registrationInfo;
    store.addCredential({
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: credential.transports || [],
    });
    const login = String(req.body?.fleetLogin || "").toLowerCase();
    if (login) store.allowLogin(login);
    res.json({ verified: true });
  });

  router.post("/auth/login/options", async (_req, res) => {
    if (!store.isEnrolled()) return res.status(409).json({ error: "no credential enrolled" });
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: "required",
      allowCredentials: store.credentials().map((c) => ({
        id: c.id,
        transports: c.transports,
      })),
    });
    putChallenge("login", options.challenge);
    res.json(options);
  });

  router.post("/auth/login/verify", async (req, res) => {
    const expectedChallenge = takeChallenge("login");
    if (!expectedChallenge) return res.status(401).json({ verified: false });
    const stored = store.credentials().find((c) => c.id === req.body?.id);
    if (!stored) return res.status(401).json({ verified: false });

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: req.body,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: stored.id,
          publicKey: Buffer.from(stored.publicKey, "base64url"),
          counter: stored.counter,
          transports: stored.transports,
        },
      });
    } catch {
      return res.status(401).json({ verified: false });
    }
    if (!verification.verified) return res.status(401).json({ verified: false });

    store.updateCounter(stored.id, verification.authenticationInfo.newCounter);
    // The tailnet identity is a label, not the credential: the passkey already
    // proved who this is. Falling back to the first allowed login keeps the
    // cookie valid when the header is absent (e.g. enrollment at the host).
    const login =
      String(req.headers["tailscale-user-login"] || "").toLowerCase() ||
      store.allowedLogins()[0] ||
      "local";
    store.allowLogin(login);
    res.cookie(SESSION_COOKIE, store.mintSession(login, sessionTtlMs), {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      maxAge: sessionTtlMs,
      path: "/",
    });
    res.json({ verified: true });
  });

  router.post("/auth/logout", (_req, res) => {
    res.set("set-cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`);
    res.json({ ok: true });
  });

  return router;
}
```

Create `server/auth-reset.js`:

```js
import { join } from "node:path";
import { homedir } from "node:os";
import { AuthStore } from "./auth-store.js";

// Revocation for a lost device: drops every enrolled credential AND rotates the
// signing key, so outstanding session cookies stop verifying immediately.
// Recovery needs no special path — localhost:4280 never requires a passkey, so
// re-enrolling is just opening FleetView at the machine itself.
const store = new AuthStore(join(homedir(), ".fleetview", "auth.json"));
store.reset();
console.log("[fleetview] passkeys cleared and sessions revoked — re-enroll at http://localhost:4280");
```

- [ ] **Step 5: Run test to verify it passes**

Run: `node scripts/tmp-test-auth-routes.mjs`
Expected: PASS — `auth-routes: all assertions passed`

- [ ] **Step 6: Delete the throwaway test and commit**

```bash
rm scripts/tmp-test-auth-routes.mjs
git add server/auth-routes.js server/auth-reset.js package.json package-lock.json
git commit -m "feat(auth): WebAuthn registration and login routes"
```

---

### Task 5: Wire the second listener into the server

**Files:**
- Modify: `server/index.js` — imports at `1-15`, constants near `21-30`, router mount after the `sameOrigin` middleware at `125-127`, `upgrade` handler at `410-444`, `EADDRINUSE` text at `448-459`, listener setup at `460-468`.

**Middleware order is load-bearing.** `express.static(DIST)` must be mounted BEFORE the gate, or the remote origin cannot serve the very bundle that runs the WebAuthn ceremony, and enrollment becomes impossible. The existing `app.use(express.static(DIST))` near the end of the file moves up; only the SPA catch-all stays below.
- Test: `scripts/tmp-test-server-gate.mjs` (throwaway)

**Interfaces:**
- Consumes: `AuthStore` (1), `makeGate`/`SESSION_COOKIE` (2), `tailnetName` (3), `makeAuthRouter` (4).
- Produces: no new exports. Behavior: a second listener on `FLEET_SERVE_PORT` (default `4290`) that requires a session for everything except `/auth/*` and the static client.

**Why 4290 and not 4281:** the existing `EADDRINUSE` message tells the user to retry on `4281`, so claiming it for the serve listener would collide with documented advice.

- [ ] **Step 1: Write the failing test**

Create `scripts/tmp-test-server-gate.mjs`. It builds a miniature app with the same middleware order as `server/index.js` — the real server is never booted.

```js
import express from "express";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { AuthStore } from "../server/auth-store.js";
import { makeGate, SESSION_COOKIE } from "../server/auth-gate.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const store = new AuthStore(join(mkdtempSync(join(tmpdir(), "fleet-srv-")), "auth.json"));
store.allowLogin("me@example.com");

const LOCAL = 44280;
const SERVE = 44290;
const gate = makeGate({ store, servePort: SERVE });

const app = express();
app.use((req, res, next) => {
  if (req.path.startsWith("/auth/")) return next();
  const v = gate({ localPort: req.socket.localPort, headers: req.headers });
  return v.ok ? next() : res.status(401).json({ error: v.reason });
});
app.get("/auth/status", (_req, res) => res.json({ ok: true }));
app.get("/api/panes", (_req, res) => res.json([{ id: "p1" }]));

const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const v = gate({ localPort: req.socket.localPort, headers: req.headers });
  if (!v.ok) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => ws.close());
});
server.listen(LOCAL, "127.0.0.1");
const server2 = createServer(app);
server2.on("upgrade", (req, socket, head) => server.emit("upgrade", req, socket, head));
server2.listen(SERVE, "127.0.0.1");
await new Promise((r) => server2.once("listening", r));

const good = store.mintSession("me@example.com", 60_000);

// --- local listener is unauthenticated ---
let res = await fetch(`http://127.0.0.1:${LOCAL}/api/panes`);
assert.equal(res.status, 200, "local listener serves the API without a cookie");

// --- serve listener demands a cookie ---
res = await fetch(`http://127.0.0.1:${SERVE}/api/panes`);
assert.equal(res.status, 401, "serve listener rejects an uncredentialed API call");

// --- forged identity header must not help ---
res = await fetch(`http://127.0.0.1:${SERVE}/api/panes`, {
  headers: { "tailscale-user-login": "me@example.com" },
});
assert.equal(res.status, 401, "forged identity header does not authenticate");

// --- valid cookie passes ---
res = await fetch(`http://127.0.0.1:${SERVE}/api/panes`, {
  headers: { cookie: `${SESSION_COOKIE}=${good}` },
});
assert.equal(res.status, 200, "valid cookie is accepted on the serve listener");

// --- /auth/* is reachable unauthenticated so login is possible at all ---
res = await fetch(`http://127.0.0.1:${SERVE}/auth/status`);
assert.equal(res.status, 200, "/auth/status is reachable without a session");

// --- the WebSocket upgrade is gated too: this is the terminal itself ---
const upgraded = (port, headers) =>
  new Promise((resolve) => {
    import("node:http").then(({ request }) => {
      const req = request({
        port,
        host: "127.0.0.1",
        path: "/term?pane=x",
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
          "sec-websocket-version": "13",
          ...headers,
        },
      });
      req.on("upgrade", () => resolve("upgraded"));
      req.on("response", (r) => resolve(`status:${r.statusCode}`));
      req.on("error", () => resolve("error"));
      req.end();
    });
  });

assert.equal(await upgraded(LOCAL, {}), "upgraded", "local upgrade succeeds");
assert.notEqual(
  await upgraded(SERVE, {}),
  "upgraded",
  "UNAUTHENTICATED WEBSOCKET UPGRADE MUST BE REFUSED"
);
assert.equal(
  await upgraded(SERVE, { cookie: `${SESSION_COOKIE}=${good}` }),
  "upgraded",
  "authenticated upgrade succeeds"
);

server.close();
server2.close();
console.log("server-gate: all assertions passed");
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/tmp-test-server-gate.mjs`
Expected: PASS on the local assertions but FAIL at the first serve-listener assertion, because nothing wires the gate yet. (If it passes outright, the test is wrong — check that `makeGate` is imported from the real module.)

- [ ] **Step 3: Add imports and constants to `server/index.js`**

After the existing import block (`server/index.js:1-15`), add:

```js
import { AuthStore } from "./auth-store.js";
import { makeGate, SESSION_COOKIE } from "./auth-gate.js";
import { makeAuthRouter } from "./auth-routes.js";
import { tailnetName } from "./tailscale.js";
```

After `const HOST = ...` (`server/index.js:26`), add:

```js
// The remote listener. `tailscale serve` is pointed at THIS port and nothing
// else is, which is what makes the port a trustworthy statement about how a
// request arrived — see server/auth-gate.js. 4281 is deliberately avoided: the
// EADDRINUSE message below tells users to retry there.
const SERVE_PORT = Number(process.env.FLEET_SERVE_PORT) || 4290;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h, refreshed on activity
const authStore = new AuthStore(join(homedir(), ".fleetview", "auth.json"));
const RP_ID = tailnetName();
const gate = makeGate({ store: authStore, servePort: SERVE_PORT });
```

- [ ] **Step 4: Mount the router and the gate**

Immediately after the existing `sameOrigin` middleware (`server/index.js:125-127`) and after `express.json()` (`server/index.js:130`), add:

```js
if (RP_ID) {
  app.use(makeAuthRouter({ store: authStore, rpID: RP_ID, servePort: SERVE_PORT, sessionTtlMs: SESSION_TTL_MS }));
}

// The SPA shell and its bundle MUST be served before the gate. The remote
// origin is the only place enrollment can happen, and the page that runs the
// WebAuthn ceremony cannot load itself if its own `type="module"` script comes
// back as a 401 with an HTML content-type — browsers refuse it on MIME grounds.
// Static files are public code and the visitor is already on the tailnet.
app.use(express.static(DIST));

// Everything below is shells and shell state. On the remote listener a valid
// passkey session is required; on loopback nothing changes.
const AUTH_ROUTES = new Set([
  "/auth/status",
  "/auth/enroll/open",
  "/auth/enroll/close",
  "/auth/register/options",
  "/auth/register/verify",
  "/auth/login/options",
  "/auth/login/verify",
  "/auth/logout",
]);
app.use((req, res, next) => {
  // Exact membership, not a prefix test: a prefix would silently hand any future
  // /auth/* route an unauthenticated pass.
  if (AUTH_ROUTES.has(req.path)) return next();
  const verdict = gate({ localPort: req.socket.localPort, headers: req.headers });
  if (verdict.ok) {
    // Slide the window: an active session shouldn't expire mid-use. Re-issuing
    // costs an HMAC, and only on the remote listener.
    if (verdict.login) {
      res.cookie(SESSION_COOKIE, authStore.mintSession(verdict.login, SESSION_TTL_MS), {
        httpOnly: true,
        secure: true,
        sameSite: "strict",
        maxAge: SESSION_TTL_MS,
        path: "/",
      });
    }
    return next();
  }
  // The client is a SPA: serving index.html lets it render the auth screen
  // instead of showing a bare 401 body.
  if (req.method === "GET" && req.accepts("html")) return res.status(401).sendFile(join(DIST, "index.html"));
  res.status(401).json({ error: verdict.reason });
});
```

- [ ] **Step 5: Gate the WebSocket upgrade**

In `server/index.js:410`, inside `server.on("upgrade", ...)`, immediately after the existing `sameOrigin` check (`410-415`), add:

```js
  // Guarding /api alone would leave /term?pane= open — that IS the terminal.
  const verdict = gate({ localPort: req.socket.localPort, headers: req.headers });
  if (!verdict.ok) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
```

- [ ] **Step 6: Start the second listener**

After the existing `server.listen(...)` block (`server/index.js:460-468`), add:

```js
// Remote access. Refuses to start without an RP ID rather than falling back to
// a weaker one: a passkey bound to the wrong origin is worse than no remote
// access, because it looks like it works.
if (RP_ID) {
  const serveServer = createServer(app);
  serveServer.on("upgrade", (req, socket, head) => server.emit("upgrade", req, socket, head));
  serveServer.on("error", (e) => {
    console.error(`[fleetview] remote listener failed on ${SERVE_PORT}: ${e.code || e.message}`);
  });
  serveServer.listen(SERVE_PORT, "127.0.0.1", () => {
    console.log(`  ▦ remote → https://${RP_ID}  (tailscale serve → 127.0.0.1:${SERVE_PORT})`);
    if (!authStore.isEnrolled()) {
      // Enrollment CANNOT happen at localhost: a passkey is bound to the domain
      // of the page that created it, so it must be created at the ts.net origin.
      // The window that permits it is opened from localhost — hence both URLs.
      console.log(`    no passkey yet — open enrollment at http://localhost:${PORT},`);
      console.log(`    then visit https://${RP_ID} to add it.`);
    }
  });
} else {
  console.log("  ▦ remote access off — Tailscale not detected (npm run doctor).");
}
```

Also extend the `EADDRINUSE` message (`server/index.js:454`) to mention the serve port:

```js
        `  • or pick another port: FLEET_PORT=4281 npm start (remote: FLEET_SERVE_PORT)\n`
```

Add `FLEET_ALLOWED_HOSTS` handling so the existing `sameOrigin` check trusts the tailnet name. Replace the `ALLOWED_HOSTS` initializer (`server/index.js:90-93`) with:

```js
const ALLOWED_HOSTS = (process.env.FLEET_ALLOWED_HOSTS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
// The tailnet name is inherently trusted: serve terminates TLS for it and
// proxies here, so requiring the user to also set FLEET_ALLOWED_HOSTS by hand
// would only produce confusing 403s.
{
  const tn = tailnetName();
  if (tn && !ALLOWED_HOSTS.includes(tn)) ALLOWED_HOSTS.push(tn);
}
```

Note: this reads the tailnet name before `RP_ID` is defined, so keep `import { tailnetName }` at the top and call it directly here.

- [ ] **Step 7: Run the test to verify it passes**

Run: `node scripts/tmp-test-server-gate.mjs`
Expected: PASS — `server-gate: all assertions passed`

- [ ] **Step 8: Verify the real server still constructs**

A clean module parse is not proof the server runs. Start it and confirm it answers.

```bash
node --check server/index.js
npm run build && npm start &
sleep 3
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:4280/api/panes   # expect 200
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:4290/api/panes    # expect 401
curl -s http://127.0.0.1:4290/auth/status                                   # expect JSON
kill %1
```

Expected: `200`, then `401`, then a JSON status body. If the remote listener did not start, the console will have said Tailscale was not detected — that is Task 6.

- [ ] **Step 9: Commit**

```bash
rm scripts/tmp-test-server-gate.mjs
git add server/index.js
git commit -m "feat(auth): gate a dedicated remote listener behind a passkey session"
```

---

### Task 6: Tailscale setup, doctor check, and docs

**Files:**
- Modify: `scripts/preflight.js`
- Modify: `CLAUDE.md`

**Interfaces:**
- Consumes: `tailnetName` (Task 3).
- Produces: no code exports. `npm run doctor` reports Tailscale state alongside tmux/curl/claude.

- [ ] **Step 1: Read the existing preflight structure**

Run: `sed -n '1,80p' scripts/preflight.js` and match the existing check shape (each dep reports name, whether it is present, and the per-platform install command). Do not restructure the file.

- [ ] **Step 2: Add the Tailscale check**

Add a check entry following the existing pattern, with install command `brew install tailscale` on darwin and `curl -fsSL https://tailscale.com/install.sh | sh` on linux. Unlike tmux, a missing Tailscale is **not** a warning about durability — it only means remote access is off. Word it that way, and mark it optional so `doctor` does not imply the tool is broken without it.

- [ ] **Step 3: Verify doctor runs**

Run: `npm run doctor`
Expected: exits cleanly, listing Tailscale as present or as an optional missing dep with the install command.

- [ ] **Step 4: Enable serve (one-time, on the host)**

```bash
tailscale serve --bg --https=443 http://127.0.0.1:4290
tailscale serve status
```

Expected: status shows `https://<device>.<tailnet>.ts.net` proxying to `127.0.0.1:4290`. To undo: `tailscale serve reset`.

- [ ] **Step 5: Document it in CLAUDE.md**

Add Tailscale to **Prerequisites** as optional-for-remote-access, and add a bullet to **Key invariants**:

```markdown
- **Remote access:** `tailscale serve` proxies the tailnet to `127.0.0.1:4290`
  (`FLEET_SERVE_PORT`) — a listener separate from 4280. Requests arriving on it
  ALWAYS require a passkey session cookie; 4280 stays unauthenticated for local
  use. Provenance is `req.socket.localPort`, never a header: serve proxies from
  loopback, so a local process could forge `Tailscale-User-Login`. The identity
  header is a label only; the signed cookie is the sole authority. The
  `upgrade` handler must apply the same gate — `/term?pane=` is the terminal.
  The SPA shell and `/assets/*` are served BEFORE the gate on both listeners: the
  remote origin must be able to load the bundle that runs the ceremony, or login
  is impossible. Everything else stays gated.
- **Enrollment is over `https://<device>.<tailnet>.ts.net`, never `localhost`.** A
  passkey is bound to the domain of the page that created it, so one made at
  `localhost` can never work remotely — the browser rejects the mismatched RP ID
  before any request is sent. Registration is therefore gated on a 10-minute
  window opened by `POST /auth/enroll/open`, which is reachable *only* on 4280.
  The allowed-logins list is curated and must never self-grow from the identity
  header. `npm run auth:reset` revokes every passkey and rotates the signing key.
```

- [ ] **Step 6: Commit**

```bash
git add scripts/preflight.js CLAUDE.md
git commit -m "docs(auth): tailscale prerequisite, doctor check, remote-access invariants"
```

---

### Task 7: Client auth screen

**Files:**
- Create: `client/src/auth.ts`
- Create: `client/src/settings.ts` — host-only panel (enrollment window + allowed logins)
- Modify: `client/src/main.ts` — the boot block at the end of the file (currently `resolveSession().then(...)`)
- Modify: `client/index.html` — auth overlay + settings panel markup
- Modify: `client/src/styles.css` — auth overlay and settings panel styles
- Modify: `server/auth-routes.js` — `/auth/logins` GET/POST/DELETE, host-only
- Modify: `server/auth-store.js` — add `removeLogin(login)`
- Modify: `server/index.js` — add the new auth paths to `AUTH_ROUTES`

**Interfaces:**
- Consumes: the `/auth/*` routes from Task 4.
- Produces: `ensureAuthenticated(): Promise<boolean>` — resolves `true` when the app may boot; renders the auth screen and resolves `false` otherwise. Also `authStatus(): Promise<{authenticated: boolean, enrolled: boolean, login: string|null, canEnroll: boolean}>`.

- [ ] **Step 1: Add the overlay element**

In `client/index.html`, immediately before `<main id="grid">`, add:

```html
    <!-- Remote access gate. Hidden on localhost, where the server never asks. -->
    <div id="authgate" hidden>
      <div class="authbox">
        <div class="authtitle">FleetView</div>
        <p class="authmsg" id="authmsg"></p>
        <button id="authbtn" class="authbtn"></button>
      </div>
    </div>
```

- [ ] **Step 2: Write the auth module**

Create `client/src/auth.ts`:

```ts
import { startRegistration, startAuthentication } from "@simplewebauthn/browser";

type Status = {
  authenticated: boolean;
  enrolled: boolean;
  login: string | null;
  /** true when this request arrived on the local (4280) listener */
  canEnroll: boolean;
  /** true while an enrollment window is open */
  enrollOpen: boolean;
};

const gateEl = document.getElementById("authgate") as HTMLElement;
const msgEl = document.getElementById("authmsg") as HTMLElement;
const btnEl = document.getElementById("authbtn") as HTMLButtonElement;

export async function authStatus(): Promise<Status> {
  const res = await fetch("/auth/status");
  return res.json();
}

async function post(path: string, body?: unknown) {
  const res = await fetch(path, {
    method: "POST",
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

async function enroll() {
  const options = await post("/auth/register/options");
  const attestation = await startRegistration({ optionsJSON: options });
  await post("/auth/register/verify", attestation);
}

export async function openEnrollment() {
  return post("/auth/enroll/open");
}
export async function closeEnrollment() {
  return post("/auth/enroll/close");
}

async function signIn() {
  const options = await post("/auth/login/options");
  const assertion = await startAuthentication({ optionsJSON: options });
  await post("/auth/login/verify", assertion);
}

function show(message: string, label: string, action: () => Promise<void>) {
  msgEl.textContent = message;
  btnEl.textContent = label;
  btnEl.hidden = false;
  gateEl.hidden = false;
  btnEl.onclick = async () => {
    btnEl.disabled = true;
    try {
      await action();
      location.reload();
    } catch {
      msgEl.textContent = "That didn't work. Try again.";
      btnEl.disabled = false;
    }
  };
}

/**
 * Resolves true when the app may boot. On localhost the server never gates, so
 * this returns immediately and the overlay is never seen.
 */
export async function ensureAuthenticated(): Promise<boolean> {
  const status = await authStatus();

  // The local listener is never gated, so the overlay must never appear there —
  // otherwise `npm run go` at the desk would demand a passkey it cannot create.
  if (status.canEnroll || status.authenticated) return true;

  // Remote origin from here down. This is the only origin where a passkey can
  // be created, because a passkey is bound to the domain that created it.
  if (status.enrollOpen) {
    show(
      status.enrolled
        ? "Enrollment is open — add this device's passkey."
        : "Enrollment is open — create your passkey.",
      "Add passkey",
      enroll
    );
    return false;
  }
  if (!status.enrolled) {
    msgEl.textContent =
      "No passkey yet. On the Mac, open FleetView at localhost:4280 and turn on " +
      "“Allow a new passkey”, then reload this page.";
    btnEl.hidden = true;
    gateEl.hidden = false;
    return false;
  }
  show("Unlock to reach your terminals.", "Unlock", signIn);
  return false;
}
```

- [ ] **Step 3: Gate the boot sequence**

In `client/src/main.ts`, add to the imports at the top:

```ts
import { ensureAuthenticated } from "./auth";
```

Replace the final boot block:

```ts
resolveSession().then(() => {
  connectControl();
  loadLayouts();
  loadPrefs();
  setCurrentLayout(currentLayout); // restore the indicator after a refresh
  renderWorkspaces(); // empty window? offer the workspaces nobody is holding
});
```

with:

```ts
// Authenticate before anything talks to the server about panes: on the remote
// listener every one of those calls would 401 and the grid would render empty,
// which looks like data loss rather than a locked door.
ensureAuthenticated().then((ok) => {
  if (!ok) return;
  resolveSession().then(() => {
    connectControl();
    loadLayouts();
    loadPrefs();
    setCurrentLayout(currentLayout); // restore the indicator after a refresh
    renderWorkspaces(); // empty window? offer the workspaces nobody is holding
  });
});
```

- [ ] **Step 4: Style the overlay**

Append to `client/src/styles.css`:

```css
/* ---- Remote auth gate ----
   Covers everything: until the passkey check passes there is nothing behind it
   worth showing, and a half-rendered grid would read as lost terminals. */
#authgate {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: grid;
  place-items: center;
  background: var(--bg);
}
.authbox {
  display: flex;
  flex-direction: column;
  gap: 10px;
  align-items: center;
  width: min(320px, 86vw);
  text-align: center;
}
.authtitle {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: var(--text);
}
.authmsg {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-dim);
}
.authbtn {
  background: var(--btn);
  color: var(--text);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 8px 18px;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}
.authbtn:hover:not(:disabled) {
  border-color: var(--done);
}
.authbtn:disabled {
  opacity: 0.5;
  cursor: default;
}
```

- [ ] **Step 4b: Host-only settings panel (enrollment window + allowed logins)**

This is the control surface for the two things that must only be changeable while sitting at the Mac. It is rendered **only when `status.canEnroll` is true** — i.e. only on the local listener.

First, the server side. Add to `server/auth-routes.js`, alongside the existing enroll routes and guarded by the same `isLocal` check:

```js
  router.get("/auth/logins", (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ error: "host only" });
    res.json({ logins: store.allowedLogins() });
  });

  router.post("/auth/logins", (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ error: "host only" });
    const login = String(req.body?.login || "").trim().toLowerCase();
    if (!login) return res.status(400).json({ error: "empty login" });
    store.allowLogin(login);
    res.json({ logins: store.allowedLogins() });
  });

  router.delete("/auth/logins/:login", (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ error: "host only" });
    store.removeLogin(String(req.params.login || "").toLowerCase());
    res.json({ logins: store.allowedLogins() });
  });
```

`removeLogin` does not exist yet — add it to `server/auth-store.js` beside `allowLogin`, following that method's shape (filter the list, `_save()`).

**Removing the last allowed login requires a change to `gate()` first.** `loginHeaderForbidden` treats an empty list as "no restriction", but `gate()` calls `isAllowed()`, and `[].includes(x)` is always false — so an empty list currently rejects every authenticated request, producing an endless "Unlock" loop that only a trip to the Mac can fix. Reconcile them: `gate()` must reject on identity only when the list is **non-empty** and the session's login is absent from it. An empty list passes, because the passkey signature is the authoritative gate and an empty list simply means identity filtering is off. Add a client-side confirmation before removing the final entry, since doing so silently disables that filtering.

Add the three new paths to `AUTH_ROUTES` in `server/index.js` — but note `/auth/logins/:login` is parameterised, so exact-membership matching will not cover it. Handle that explicitly rather than reverting to a prefix test: match `/auth/logins/` with a `startsWith` **only for the DELETE method**, and keep exact membership for everything else. Comment why.

Then the client. Create `client/src/settings.ts` exporting `initSettings()`, which renders into a panel that is hidden unless `canEnroll`. It shows:
- a toggle for the enrollment window, calling `openEnrollment()` / `closeEnrollment()` from `auth.ts`, displaying the remaining time while open (poll `/auth/status` every 15s while the panel is visible; stop polling when hidden);
- the allowed-logins list with an add field and a remove control per row;
- the current tailnet name, so the user can see which URL to visit.

Wire `initSettings()` into the boot sequence in `client/src/main.ts`, after `ensureAuthenticated()` resolves true. Add the panel's markup to `client/index.html` and its styles to `client/src/styles.css`, matching the existing panel styling (see the `#picker` and `#tasks` patterns).

- [ ] **Step 5: Typecheck and build**

Run: `npm run typecheck && npm run build`
Expected: both succeed. `tsc` is the only thing that typechecks — `vite build` uses esbuild and will not catch type errors.

- [ ] **Step 6: Verify locally**

```bash
npm start &
sleep 3
curl -s http://localhost:4280/auth/status   # expect canEnroll:true, authenticated:false
kill %1
```

Then open `http://localhost:4280` in a browser: the grid must load normally with **no** auth overlay, because the local listener does not gate. The overlay only appears on the `ts.net` origin.

- [ ] **Step 7: Commit**

```bash
git add client/src/auth.ts client/src/main.ts client/index.html client/src/styles.css
git commit -m "feat(auth): passkey enrollment and unlock screen"
```

---

### Task 8: Keep the host reachable

**Files:**
- Modify: `scripts/install-service.js`

**Interfaces:**
- Consumes: nothing.
- Produces: no exports. The installed service holds a power assertion so the MacBook stays network-reachable at the desk.

- [ ] **Step 1: Read the current service generation**

Run: `sed -n '1,120p' scripts/install-service.js`
Note how the launchd plist `ProgramArguments` are built — the existing code already captures a working PATH because launchd/systemd give a minimal one.

- [ ] **Step 2: Wrap the launchd command**

On darwin, change the program invocation so `node server/index.js` runs under `caffeinate -i -s`, which prevents idle *and* system sleep for the lifetime of that process only. Do not touch global `pmset` state — the user's battery behavior away from the desk must be unchanged.

The resulting `ProgramArguments` shape:

```js
["/usr/bin/caffeinate", "-i", "-s", nodeBin, join(ROOT, "server", "index.js")]
```

Leave the linux/systemd path alone; the stated use case is a MacBook at a desk, and a systemd equivalent would be inhibitor plumbing nobody has asked for.

- [ ] **Step 3: Verify the generated plist**

Reinstall and inspect, rather than trusting the edit:

```bash
npm run service:uninstall
npm run service:install
grep -A 8 ProgramArguments ~/Library/LaunchAgents/*fleetview*.plist
```

Expected: `caffeinate` is the first argument, followed by the node binary and the server path.

- [ ] **Step 4: Confirm the assertion is actually held**

```bash
pmset -g assertions | grep -i -E "PreventUserIdleSystemSleep|caffeinate"
```

Expected: an assertion attributed to `caffeinate`. If nothing appears, the service is not running — check `launchctl list | grep fleetview`.

- [ ] **Step 5: Commit**

```bash
git add scripts/install-service.js
git commit -m "feat(service): hold a power assertion so the host stays reachable"
```

---

### Task 9: End-to-end verification from a second device

No code. This is the acceptance gate — every prior task was verified in isolation and none of them proves the whole path works.

- [ ] **Step 1: Confirm the pieces are up**

```bash
tailscale status | head -3
tailscale serve status
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:4290/api/panes   # expect 401
```

- [ ] **Step 2: Enroll at the host**

Open `http://localhost:4280`, use the enroll button, complete Touch ID. Confirm the credential landed:

```bash
test -f ~/.fleetview/auth.json && stat -f "%Sp" ~/.fleetview/auth.json   # expect -rw-------
```

- [ ] **Step 3: Connect from the iPhone**

On the iPhone with Tailscale connected, open `https://<device>.<tailnet>.ts.net`. Expected: the unlock screen, then Face ID, then the grid with the real terminals. Type a command in a pane and confirm it executes.

- [ ] **Step 4: Verify the negative cases**

These are the ones that matter.

```bash
# From another device on the same LAN but NOT on the tailnet — must fail to connect:
curl -m 5 -s -o /dev/null -w "%{http_code}\n" http://<mac-lan-ip>:4290/api/panes   # expect a timeout/refusal, not 200
```

Then, on the host, confirm a forged header still cannot reach a terminal:

```bash
curl -s -o /dev/null -w "%{http_code}\n" \
  -H "Tailscale-User-Login: $(whoami)@example.com" \
  http://127.0.0.1:4290/api/panes    # expect 401
```

Both must fail. A `200` from either means the gate is not doing its job — stop and re-open Task 2.

- [ ] **Step 5: Verify revocation**

```bash
npm run auth:reset
```

Reload the iPhone page. Expected: it drops back to a screen saying no passkey is enrolled, and the terminals are unreachable until re-enrollment at the host.

- [ ] **Step 6: Commit nothing, report findings**

If every step passed, the feature is done. Report which steps were run and their actual output — not a summary claiming success.

---

## Self-Review

**Spec coverage:**

| Spec section | Task |
|---|---|
| Trust model layers 1–3 | 2, 5, 6 |
| Loopback-provenance problem | 2, 5 |
| `server/auth.js` (split into store + gate) | 1, 2 |
| `server/auth-routes.js` | 4 |
| `server/index.js` gate + upgrade gate | 5 |
| Client auth screen | 7 |
| `install-service.js` caffeinate | 8 |
| `package.json` `auth:reset` | 4 |
| Session lifecycle, revocation, allowed logins | 1, 4, 9 |
| Error handling (Tailscale absent, RP ID unavailable, no credential, expired session, port conflict) | 5, 6 |
| Testing (incl. the forged-header case) | 1, 2, 5 |
| Mobile view | **deferred to plan 2 of 2** — independent subsystem, not useful until auth lands |

**Deferred deliberately:** the spec's mobile view section. It shares no code with this plan and is worth its own spec-to-plan cycle once the auth surface is real.

**Type consistency check:** `SESSION_COOKIE`, `parseCookies`, and `makeGate` are defined in Task 2 and consumed under those exact names in Tasks 4, 5, and the Task 5 test. `AuthStore` method names used in Tasks 2, 4, and 5 (`verifySession`, `isAllowed`, `mintSession`, `allowedLogins`, `credentials`, `updateCounter`, `addCredential`, `allowLogin`, `isEnrolled`, `reset`) all match the Task 1 definitions. `tailnetName` / `parseTailnetName` match between Tasks 3, 5, and 6.

**No known gaps.** Sliding session renewal is implemented in the Task 5 middleware, matching the spec's "12 hours, sliding on activity."
