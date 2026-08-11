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
const ENROLL_WINDOW_MS = 10 * 60_000;

// Whether a new passkey may be registered right now. Deliberately a single
// module-level timestamp, not AuthStore state: it must NOT survive a restart
// (a restarted server has no open window until someone at the host opens one
// again), and it is not a secret worth persisting or revoking.
let enrollExpiresAt = null;
const isEnrollOpen = () => enrollExpiresAt !== null && enrollExpiresAt > Date.now();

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
  // Provenance comes from localPort, same as auth-gate.js's gate(): fail
  // closed on anything that isn't provably a real, distinct local port.
  const isLocal = (req) => {
    const p = req.socket.localPort;
    return typeof p === "number" && !Number.isNaN(p) && p !== servePort;
  };

  // A forged tailscale-user-login header (any local process can set one; see
  // auth-gate.js) must never expand who can log in. If the allow list is
  // non-empty and the header names someone not on it, refuse outright.
  const loginHeaderForbidden = (req) => {
    const login = String(req.headers["tailscale-user-login"] || "").toLowerCase();
    const allowed = store.allowedLogins();
    return Boolean(login) && allowed.length > 0 && !allowed.includes(login);
  };

  const sessionOf = (req) => {
    const raw = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    return raw ? store.verifySession(raw) : null;
  };

  // Same empty-allow-list semantics as gate() in auth-gate.js: a valid session
  // is authenticated unless a NON-EMPTY allow list excludes it. A bare
  // `allowedLogins().includes(x)` can't express "empty list" (`[].includes(x)`
  // is always false), so this checks allowedLogins().length directly — same
  // fix, same reason as gate().
  const sessionAuthenticated = (claims) => {
    if (!claims) return false;
    const allowed = store.allowedLogins();
    return allowed.length === 0 || allowed.includes(claims.login);
  };

  router.get("/auth/status", (req, res) => {
    const claims = sessionOf(req);
    res.json({
      authenticated: sessionAuthenticated(claims),
      enrolled: store.isEnrolled(),
      login: claims?.login || null,
      canEnroll: isLocal(req),
      enrollOpen: isEnrollOpen(),
      // Not new exposure: rpID and enrollOpen (above) are already sent to any
      // caller via /auth/login/options and this same endpoint respectively.
      // The settings panel (host-only UI, but this data isn't sensitive) uses
      // these to show which URL to visit and how long enrollment stays open.
      rpID,
      enrollExpiresAt,
    });
  });

  // Enrollment window controls: local listener only. A stolen remote session
  // must never be able to open the window that lets it add a credential.
  router.post("/auth/enroll/open", (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ error: "enroll at the host" });
    enrollExpiresAt = Date.now() + ENROLL_WINDOW_MS;
    res.json({ open: true, expiresAt: enrollExpiresAt });
  });

  router.post("/auth/enroll/close", (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ error: "enroll at the host" });
    enrollExpiresAt = null;
    res.json({ open: false });
  });

  // The allowed-logins list itself: local listener only, same reasoning as the
  // enrollment window above — a stolen remote session must never be able to
  // grow or inspect who else is allowed in.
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

  // Registration happens over the tailnet https origin (MagicDNS), not
  // localhost — WebAuthn requires rp.id to match the calling page's own
  // domain, so a localhost-bound ceremony can never succeed against this
  // rpID. The enrollment window, not the listening port, is the gate here.
  router.post("/auth/register/options", async (req, res) => {
    if (!isEnrollOpen()) return res.status(403).json({ error: "enrollment closed" });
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
    if (!isEnrollOpen()) return res.status(403).json({ error: "enrollment closed" });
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
    } catch (err) {
      console.warn(`[fleetview] registration verification failed: ${err.message}`);
      return res.status(400).json({ verified: false, error: err.message });
    }
    if (!verification.verified) return res.status(400).json({ verified: false });
    const { credential } = verification.registrationInfo;
    store.addCredential({
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: credential.transports || [],
    });
    // The enrolling device's tailnet identity is the only auto-added login,
    // and only while the window is open — a curated allow list, not a
    // self-service one. No header, no addition (never invent "local" here).
    const login = String(req.headers["tailscale-user-login"] || "").toLowerCase();
    if (login) store.allowLogin(login);
    // One open equals one enrollment: without this, the window stays open for
    // the rest of its 10 minutes and a second device loading the ts.net URL in
    // that time enrolls a permanent, invisible credential — there's no
    // enrolled-credentials UI to notice it in later.
    enrollExpiresAt = null;
    console.log("[fleetview] enrollment closed automatically after a successful registration");
    res.json({ verified: true });
  });

  router.post("/auth/login/options", async (req, res) => {
    if (!store.isEnrolled()) return res.status(409).json({ error: "no credential enrolled" });
    if (loginHeaderForbidden(req)) return res.status(403).json({ error: "forbidden-login" });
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
    // Re-check independently of /auth/login/options — never trust an earlier
    // request's decision for this one.
    if (loginHeaderForbidden(req)) return res.status(401).json({ verified: false });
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
    } catch (err) {
      console.warn(`[fleetview] authentication verification failed: ${err.message}`);
      return res.status(401).json({ verified: false, error: err.message });
    }
    if (!verification.verified) return res.status(401).json({ verified: false });

    store.updateCounter(stored.id, verification.authenticationInfo.newCounter);
    // The tailnet identity is a label, not the credential: the passkey already
    // proved who this is. Falling back to the first allowed login keeps the
    // cookie valid when the header is absent (e.g. enrollment at the host).
    // This never grows the allow list — that only happens during enrollment.
    const login =
      String(req.headers["tailscale-user-login"] || "").toLowerCase() ||
      store.allowedLogins()[0] ||
      "local";
    res.cookie(SESSION_COOKIE, store.mintSession(login, sessionTtlMs), {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      maxAge: sessionTtlMs,
      path: "/",
    });
    res.json({ verified: true });
  });

  // Revocation for a lost/stolen device, called by server/auth-reset.js. Local
  // listener only — same reasoning as the enrollment window: a stolen remote
  // session must never be able to wipe its own trail. Acts on the IN-PROCESS
  // store (not just its file) so a running server actually forgets the
  // credential and every outstanding cookie stops verifying immediately; a
  // reset that only rewrote the file would be silently undone by the next
  // updateCounter/allowLogin, which re-saves the store's in-memory state
  // wholesale over whatever auth-reset.js just wrote on disk.
  router.post("/auth/reset", (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ error: "reset at the host" });
    store.reset();
    enrollExpiresAt = null; // a reset credential shouldn't leave a stale enrollment window open
    console.log("[fleetview] passkeys cleared and sessions revoked via /auth/reset");
    res.json({ ok: true });
  });

  router.post("/auth/logout", (_req, res) => {
    res.set("set-cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`);
    res.json({ ok: true });
  });

  return router;
}
