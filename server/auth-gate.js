export const SESSION_COOKIE = "fleet_session";

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // Malformed percent-encoding: skip this segment, continue parsing others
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
 *
 * Identity filtering (the allow list) only NARROWS who a valid passkey session
 * lets in — it can never be the sole gate. An EMPTY list means "not narrowed":
 * every valid session passes, exactly as if nobody had ever set up a list at
 * all. This matches `loginHeaderForbidden` in auth-routes.js, which already
 * treats an empty list the same way. Do NOT read an empty list as "nobody is
 * allowed" — a bare `allowedLogins().includes(x)` alone can't express this
 * (`[].includes(x)` is always false), so check `allowedLogins().length`
 * explicitly before consulting it. The settings panel can drive the list to
 * empty (removing the last login) with the credential still enrolled, so this
 * is reachable, not theoretical: getting it wrong locks out every session
 * until the allow list gains an entry again, with no way to fix it except
 * returning to the host.
 */
export function makeGate({ store, servePort }) {
  return function gate({ localPort, headers }) {
    // Treat as local (no auth required) only if localPort is provably a valid number and differs
    // from servePort. Anything unexpected — wrong type, NaN, missing — requires auth.
    // This fails closed: a type mismatch or missing port forces the auth-required branch.
    if (typeof localPort === "number" && !Number.isNaN(localPort) && localPort !== servePort) {
      return { ok: true, login: null }; // local: status quo
    }
    const raw = parseCookies(headers?.cookie)[SESSION_COOKIE];
    const claims = raw ? store.verifySession(raw) : null;
    if (!claims) return { ok: false, reason: "unauthenticated" };
    const allowed = store.allowedLogins();
    if (allowed.length > 0 && !allowed.includes(claims.login)) {
      return { ok: false, reason: "forbidden-login" };
    }
    return { ok: true, login: claims.login };
  };
}
