export const SESSION_COOKIE = "fleet_session";

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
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
    if (localPort !== servePort) return { ok: true, login: null }; // local: status quo
    const raw = parseCookies(headers?.cookie)[SESSION_COOKIE];
    const claims = raw ? store.verifySession(raw) : null;
    if (!claims) return { ok: false, reason: "unauthenticated" };
    if (!store.isAllowed(claims.login)) return { ok: false, reason: "forbidden-login" };
    return { ok: true, login: claims.login };
  };
}
