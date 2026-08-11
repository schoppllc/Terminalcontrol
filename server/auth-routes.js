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
