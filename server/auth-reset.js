import { join } from "node:path";
import { homedir } from "node:os";
import { AuthStore } from "./auth-store.js";

// Revocation for a lost device: drops every enrolled credential AND rotates the
// signing key, so outstanding session cookies stop verifying immediately.
// Recovery needs no special path — localhost:4280 never requires a passkey, so
// re-enrolling is just opening FleetView at the machine itself.
//
// AuthStore reads its file once at construction and never re-reads, and a
// separate process rewriting the file doesn't touch a running server's copy —
// worse, that server's next updateCounter()/allowLogin() call re-saves its
// stale in-memory state over the file wholesale, silently undoing the reset.
// So this must reach the LIVE server's in-process store, not just the file on
// disk: try POST /auth/reset against the running server first (server/auth-
// routes.js, local-listener-only), and only touch the file directly when no
// server answers.
const PORT = process.env.FLEET_PORT || 4280;
const url = `http://127.0.0.1:${PORT}/auth/reset`;

async function resetViaServer() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(url, { method: "POST", signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

const ok = await resetViaServer();
if (ok) {
  console.log(`[fleetview] passkeys cleared and sessions revoked (live, via ${url}) — re-enroll at http://localhost:${PORT}`);
} else {
  console.log(`[fleetview] no running server at ${url} — resetting ~/.fleetview/auth.json directly.`);
  const store = new AuthStore(join(homedir(), ".fleetview", "auth.json"));
  store.reset();
  console.log(
    "[fleetview] passkeys cleared and sessions revoked ON DISK ONLY. " +
      "If FleetView is already running, its in-memory credentials were NOT touched and the " +
      "old passkey/session will keep working until you RESTART FleetView (npm start / restart the service)."
  );
}
