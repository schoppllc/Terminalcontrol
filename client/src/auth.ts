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
  if (!res.ok) {
    // server/auth-routes.js's catch blocks include `error` (err.message) in the
    // JSON body precisely so this doesn't have to happen blind — a bare status
    // code can't distinguish "RP ID mismatch" from "you cancelled the prompt"
    // from "already registered", and this code has never run in a real
    // browser, so that distinction is the difference between a five-minute
    // and a two-hour debug.
    let message = String(res.status);
    try {
      const data = await res.json();
      if (data && typeof data.error === "string" && data.error) message = data.error;
    } catch {
      // body wasn't JSON (or was empty) — fall back to the status code above
    }
    throw new Error(message);
  }
  return res.json();
}

async function enroll() {
  const options = await post("/auth/register/options");
  const attestation = await startRegistration({ optionsJSON: options });
  await post("/auth/register/verify", attestation);
  // Registering a credential does not itself mint a session. Without this,
  // reloading after a successful registration lands back on
  // {authenticated:false, enrolled:true, enrollOpen:true} — the same "add
  // this device's passkey" screen — and pressing it again hits
  // excludeCredentials and throws InvalidStateError. Log straight in.
  await signIn();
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

// This device is already enrolled (globally — the store has a credential) but
// has nothing to assert with: a genuinely new device loading the ts.net URL
// during an open enrollment window. Falls through to registration within the
// SAME click (same user-gesture chain WebAuthn requires), so "Unlock" quietly
// does the right thing either way instead of the user having to know which
// button applies to them.
async function unlockOrEnroll(enrollOpen: boolean) {
  try {
    await signIn();
  } catch (e) {
    console.error("[fleetview] unlock failed", e);
    if (!enrollOpen) throw e;
    await enroll();
  }
}

function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : (e as { message?: unknown })?.message;
  return typeof m === "string" && m ? m : String(e);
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
    } catch (e) {
      // Every ceremony failure used to look identical ("That didn't work.").
      // SecurityError (RP ID mismatch), NotAllowedError (cancel / insecure
      // context), InvalidStateError (already registered), and a rejected HTTP
      // call are all different bugs — log the real error and show its message.
      console.error("[fleetview] auth action failed", e);
      msgEl.textContent = `That didn't work — ${errorText(e)}`;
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
  //
  // Prefer Unlock whenever a credential exists anywhere (store-wide): the
  // overwhelmingly common case is THIS device signing back in (expired
  // session, browser restart), and checking enrollOpen first used to offer
  // "Add passkey" even then — which walks straight into excludeCredentials
  // throwing InvalidStateError for a device that already has the passkey.
  // unlockOrEnroll() falls back to registration only if the assertion itself
  // proves this device has nothing to unlock with.
  if (status.enrolled) {
    show("Unlock to reach your terminals.", "Unlock", () => unlockOrEnroll(status.enrollOpen));
    return false;
  }
  if (status.enrollOpen) {
    show("Enrollment is open — create your passkey.", "Add passkey", enroll);
    return false;
  }
  msgEl.textContent =
    "No passkey yet. On the Mac, open FleetView at localhost:4280 and turn on " +
    "“Allow a new passkey”, then reload this page.";
  btnEl.hidden = true;
  gateEl.hidden = false;
  return false;
}
