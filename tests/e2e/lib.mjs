// Helpers for the end-to-end tests. They talk to the running stack only through the gateway,
// exactly like the website, plus `docker compose exec` where a test needs to fake a fault.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

export const BASE = process.env.EZTIX_URL ?? "http://127.0.0.1:8088";
export const PASSWORD = "demo-only-local"; // seeded local demo accounts only

const tokens = new Map();
/** Gets an access token with the local-only e2e client (password grant), cached per user. */
export async function token(user) {
  const hit = tokens.get(user);
  if (hit && hit.exp > Date.now() + 30_000) return hit.token;
  const res = await fetch(`${BASE}/auth/realms/eztix/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "password", client_id: "eztix-e2e", username: user, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`login ${user}: ${res.status} ${await res.text()}`);
  const body = await res.json();
  tokens.set(user, { token: body.access_token, exp: Date.now() + body.expires_in * 1000 });
  return body.access_token;
}

/** Calls the API. Returns {status, body}; never throws on HTTP errors. */
export async function call(user, method, path, body) {
  const headers = {};
  if (user) headers.Authorization = `Bearer ${await token(user)}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json };
}

export async function ok(user, method, path, body) {
  const r = await call(user, method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls fn until it returns a truthy value, or fails after `ms`. */
export async function until(what, fn, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
}

export const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();

/**
 * Creates an event with one ticket type and a round that is open now and closes in `closeInMs`.
 * Returns ids. Waits until the ballot has received the round snapshot.
 */
export async function setupRound({ seats, priceCents = 5000, closeInMs = 6000, paymentWindowSeconds = 600, name = "Test night" }) {
  const ev = await ok("organiser1", "POST", "/api/catalogue/events", {
    name: `${name} ${Math.random().toString(36).slice(2, 7)}`, venue: "Test Hall", startsAt: iso(30 * 86400_000), description: "e2e",
  });
  const type = await ok("organiser1", "POST", `/api/catalogue/events/${ev.id}/ticket-types`, { name: "Standard", priceCents, quantity: seats });
  const round = await ok("organiser1", "POST", `/api/catalogue/events/${ev.id}/rounds`, {
    opensAt: iso(-1000), closesAt: iso(closeInMs), paymentWindowSeconds, allocations: [{ ticketTypeId: type.id, quantity: seats }],
  });
  await until("ballot to receive the round", async () => (await call(null, "GET", `/api/ballot/rounds/${round.id}`)).status === 200);
  return { eventId: ev.id, typeId: type.id, roundId: round.id };
}

export const request = (user, roundId, typeId, quantity) =>
  call(user, "POST", `/api/ballot/rounds/${roundId}/requests`, { ticketTypeId: typeId, quantity });

export const waitDrawn = (roundId) =>
  until("the draw", async () => (await call(null, "GET", `/api/ballot/rounds/${roundId}`)).body?.status === "DRAWN", 40_000);

/** The buyer's order for a request, once the order service has created it. */
export const orderFor = (user, requestId) =>
  until("order", async () => (await ok(user, "GET", "/api/orders")).find((o) => o.requestId === requestId));

export async function pay(user, orderId) {
  const s = await ok(user, "POST", `/api/orders/${orderId}/checkout`);
  return call(user, "POST", `/api/payments/sessions/${s.sessionId}/pay`, { outcome: "success" });
}

export const ticketsFor = (user, orderId, n) =>
  until("tickets", async () => {
    const t = (await ok(user, "GET", "/api/tickets")).filter((x) => x.orderId === orderId);
    return t.length >= n && t;
  });

export const code = async (user, ticketId) => (await ok(user, "POST", `/api/tickets/${ticketId}/code`)).code;
export const scan = (code, eventId, gate = "Test gate", user = "gate1") => ok(user, "POST", "/api/verify/scan", { code, eventId, gate });

/** Scan until the verify service has synced the ticket (it learns about tickets from events). */
export const scanWhenSynced = (c, eventId) =>
  until("verify to know the ticket", async () => {
    const r = await scan(c, eventId);
    return r.result !== "UNKNOWN_TICKET" && r;
  });

function psql(db, query) {
  const args = ["psql", "-qtA", "-U", "postgres", "-d", db, "-c", query];
  const [cmd, ...rest] = process.env.EZTIX_SQL === "kubectl"
    ? ["kubectl", "-n", "eztix", "exec", "postgres-0", "--", ...args]
    : ["docker", "compose", "exec", "-T", "postgres", ...args];
  return [cmd, rest, { cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8" }];
}

/** Runs SQL in one service's own database (used only to simulate faults). EZTIX_SQL=kubectl targets the k8s copy. */
export const sql = (db, query) => execFileSync(...psql(db, query)).trim();
/** Same, without waiting: for holding a lock while the test does something else. */
export const sqlInBackground = (db, query) => promisify(execFile)(...psql(db, query));

/** Lists Mailpit messages for an address. */
export async function inbox(address) {
  const r = await fetch(`http://127.0.0.1:8025/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`);
  return (await r.json()).messages ?? [];
}
