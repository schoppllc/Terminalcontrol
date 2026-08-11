import { startRegistration, startAuthentication } from "@simplewebauthn/browser";

export type Status = {
  authenticated: boolean;
  enrolled: boolean;
  login: string | null;
  /** true when this request arrived on the local (4280) listener */
  canEnroll: boolean;
  /** true while an enrollment window is open */
  enrollOpen: boolean;
  /** tailnet DNS name (WebAuthn RP ID) — null when Tailscale isn't configured.
   *  Consumed by settings.ts to show which URL to visit; not sensitive beyond
   *  what /auth/login/options already discloses (it embeds the same rpID). */
  rpID?: string | null;
  /** epoch ms when the current enrollment window closes, else null. Consumed
   *  by settings.ts to show remaining time. */
  enrollExpiresAt?: number | null;
};

const gateEl = document.getElementById("authgate") as HTMLElement;
const msgEl = document.getElementById("authmsg") as HTMLElement;
const btnEl = document.getElementById("authbtn") as HTMLButtonElement;

export async function authStatus(): Promise<Status> {
  const res = await fetch("/auth/status");
  return res.json();
}

// Exported so settings.ts can reuse it for its own POSTs (e.g. adding a
// login) instead of duplicating the res.ok-checking fetch wrapper.
export async function post(path: string, body?: unknown) {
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
 *
 * Accepts an already-fetched status so the boot sequence (main.ts) can fetch
 * `/auth/status` once and share it with initSettings() rather than each
 * doubling the round-trip; omit it to fetch fresh (e.g. if ever called on its
 * own).
 */
export async function ensureAuthenticated(prefetched?: Status): Promise<boolean> {
  const status = prefetched ?? (await authStatus());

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
