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
      })
    );
  } catch {
    return null;
  }
}
