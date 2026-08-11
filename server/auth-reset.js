import { join } from "node:path";
import { homedir } from "node:os";
import { AuthStore } from "./auth-store.js";

// Revocation for a lost device: drops every enrolled credential AND rotates the
// signing key, so outstanding session cookies stop verifying immediately.
// Recovery needs no special path — localhost:4280 never requires a passkey, so
// re-enrolling is just opening FleetView at the machine itself.
const store = new AuthStore(join(homedir(), ".fleetview", "auth.json"));
store.reset();
console.log("[fleetview] passkeys cleared and sessions revoked — re-enroll at http://localhost:4280");
