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
        // Corrupt file: warn, preserve the original, then start over.
        // This avoids silent mass-revocation and allows manual recovery.
        // Find an unused .corrupt filename to avoid overwriting prior incidents.
        let corruptPath = this.path + ".corrupt";
        let i = 1;
        while (existsSync(corruptPath)) {
          corruptPath = this.path + ".corrupt." + i;
          i++;
        }
        console.warn(`[fleetview] could not read ${this.path} (${e.message}); saving corrupt copy to ${corruptPath} and starting fresh.`);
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
    // Deliberately unguarded: a failed write here means credentials or the signing key did not persist, and continuing as if they had would leave the next start silently disagreeing about who is enrolled.
    writeFileSync(this.path, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    chmodSync(this.path, 0o600); // correct permissions on an already-existing file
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

  // Removing the last allowed login is permitted: an empty list means "not
  // narrowed" everywhere it's consulted — both the request gate (see the
  // empty-list handling in auth-gate.js's gate()) and loginHeaderForbidden in
  // auth-routes.js already treat it that way — never "nobody is allowed."
  // An absent/empty login, or one not on the list, is a silent no-op — never
  // throws, never touches the file.
  removeLogin(login) {
    const l = String(login || "").toLowerCase();
    const next = this.data.logins.filter((x) => x !== l);
    if (next.length !== this.data.logins.length) {
      this.data.logins = next;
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
    // Compare via Buffers of equal length; timingSafeEqual throws only on unequal length.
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
