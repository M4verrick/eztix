// Generates a git-ignored .env with fresh local secrets. Run once: node scripts/setup.mjs
// Re-running keeps an existing .env unless you pass --force.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

const path = new URL("../.env", import.meta.url);
if (existsSync(path) && !process.argv.includes("--force")) {
  console.log(".env already exists; keeping it (use --force to regenerate).");
  process.exit(0);
}

const secret = () => randomBytes(24).toString("base64url");
// Ed25519 key pair for ticket entry codes. JWK "d" is the 32-byte private seed, "x" the public key.
const { privateKey } = generateKeyPairSync("ed25519");
const jwk = privateKey.export({ format: "jwk" });

const env = {
  POSTGRES_PASSWORD: secret(),
  CATALOGUE_DB_PASSWORD: secret(),
  BALLOT_DB_PASSWORD: secret(),
  ORDER_DB_PASSWORD: secret(),
  PAYMENT_DB_PASSWORD: secret(),
  TICKET_DB_PASSWORD: secret(),
  VERIFY_DB_PASSWORD: secret(),
  NOTIFY_DB_PASSWORD: secret(),
  KEYCLOAK_ADMIN_PASSWORD: secret(),
  BALLOT_SEED_KEY: randomBytes(32).toString("base64url"),
  TICKET_SIGNING_KEY: jwk.d,
  TICKET_PUBLIC_KEY: jwk.x,
};
writeFileSync(path, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
console.log("Wrote .env with fresh local secrets.");
