// Host-only settings panel: the enrollment window toggle and the allowed-
// logins list. These are the two things that must only be changeable while
// physically at the Mac, so this module renders nothing — not even the
// button that opens it — unless /auth/status says this page loaded from the
// local listener (`canEnroll`). A remote device never sees this, even
// cosmetically: the markup stays `hidden` in the DOM until that check passes.
//
// Deliberately imports only the ceremony-adjacent helpers from auth.ts
// (authStatus, openEnrollment, closeEnrollment) — never the WebAuthn
// ceremony internals themselves.
import { authStatus, openEnrollment, closeEnrollment } from "./auth";

const POLL_MS = 15000;

let panelEl: HTMLElement;
let urlEl: HTMLElement;
let enrollMsgEl: HTMLElement;
let enrollBtn: HTMLButtonElement;
let loginsEl: HTMLElement;
let loginInput: HTMLInputElement;
let pollTimer: ReturnType<typeof setInterval> | undefined;
let busy = false; // guards overlapping enroll-toggle / add / remove requests

export async function initSettings() {
  const status = await authStatus();
  if (!status.canEnroll) return; // never reachable off the local listener

  const openBtn = document.getElementById("settingsBtn") as HTMLButtonElement;
  panelEl = document.getElementById("settings")!;
  urlEl = document.getElementById("settingsUrl")!;
  enrollMsgEl = document.getElementById("settingsEnrollMsg")!;
  enrollBtn = document.getElementById("settingsEnrollBtn") as HTMLButtonElement;
  loginsEl = document.getElementById("settingsLogins")!;
  loginInput = document.getElementById("settingsLoginInput") as HTMLInputElement;
  const closeBtn = document.getElementById("settingsClose")!;
  const addBtn = document.getElementById("settingsLoginAdd")!;

  urlEl.textContent = status.rpID ? `https://${status.rpID}` : "(Tailscale not detected)";

  openBtn.hidden = false;
  panelEl.hidden = false;

  openBtn.addEventListener("click", () => setOpen(!panelEl.classList.contains("open")));
  closeBtn.addEventListener("click", () => setOpen(false));
  enrollBtn.addEventListener("click", toggleEnroll);
  addBtn.addEventListener("click", addLogin);
  loginInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") addLogin();
  });

  renderEnroll(status);
  await loadLogins();
}

function setOpen(open: boolean) {
  panelEl.classList.toggle("open", open);
  if (open) {
    refresh();
    // Poll only while the panel is actually visible — no leaked interval once
    // it's closed.
    if (pollTimer === undefined) pollTimer = setInterval(refresh, POLL_MS);
  } else if (pollTimer !== undefined) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

async function refresh() {
  const status = await authStatus();
  renderEnroll(status);
}

function renderEnroll(status: Awaited<ReturnType<typeof authStatus>>) {
  if (status.enrollOpen) {
    const remaining = status.enrollExpiresAt ? status.enrollExpiresAt - Date.now() : 0;
    const mins = Math.max(0, Math.ceil(remaining / 60000));
    enrollMsgEl.textContent =
      `Open — visit the tailnet URL above on the new device and add its passkey. ` +
      `Closes in ${mins} min${mins === 1 ? "" : "s"}.`;
    enrollBtn.textContent = "Close enrollment";
  } else {
    enrollMsgEl.textContent =
      "Closed. Open it, then visit the tailnet URL above on the device you're adding.";
    enrollBtn.textContent = "Allow a new passkey";
  }
}

async function toggleEnroll() {
  if (busy) return;
  busy = true;
  enrollBtn.disabled = true;
  try {
    const status = await authStatus();
    if (status.enrollOpen) await closeEnrollment();
    else await openEnrollment();
    await refresh();
  } catch {
    enrollMsgEl.textContent = "That didn't work. Try again.";
  } finally {
    enrollBtn.disabled = false;
    busy = false;
  }
}

async function loadLogins() {
  const res = await fetch("/auth/logins");
  const { logins } = await res.json();
  renderLogins(logins || []);
}

function renderLogins(logins: string[]) {
  loginsEl.replaceChildren();
  if (!logins.length) {
    const empty = document.createElement("div");
    empty.className = "settings-empty";
    empty.textContent = "No logins allowed yet — enrollment will add the first automatically.";
    loginsEl.appendChild(empty);
    return;
  }
  for (const login of logins) {
    const row = document.createElement("div");
    row.className = "settings-login";
    const name = document.createElement("span");
    name.className = "slogin";
    name.textContent = login;
    const del = document.createElement("button");
    del.className = "sdel";
    del.title = `Remove ${login}`;
    del.textContent = "✕";
    del.addEventListener("click", () => removeLogin(login));
    row.appendChild(name);
    row.appendChild(del);
    loginsEl.appendChild(row);
  }
}

async function addLogin() {
  const login = loginInput.value.trim().toLowerCase();
  if (!login || busy) return;
  busy = true;
  try {
    const res = await fetch("/auth/logins", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ login }),
    });
    const { logins } = await res.json();
    renderLogins(logins || []);
    loginInput.value = "";
  } finally {
    busy = false;
  }
}

async function removeLogin(login: string) {
  if (busy) return;
  busy = true;
  try {
    const res = await fetch(`/auth/logins/${encodeURIComponent(login)}`, { method: "DELETE" });
    const { logins } = await res.json();
    renderLogins(logins || []);
  } finally {
    busy = false;
  }
}
