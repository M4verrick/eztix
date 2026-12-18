import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import * as e from "./lib.mjs";

test("happy path: request -> draw -> pay -> ticket -> ADMITTED, with emails", async () => {
  const r = await e.setupRound({ seats: 10, priceCents: 4500 });
  const req = await e.request("buyer1", r.roundId, r.typeId, 2);
  assert.equal(req.status, 201);
  await e.waitDrawn(r.roundId);
  const order = await e.orderFor("buyer1", req.body.id);
  assert.equal(order.totalCents, 9000);
  assert.equal((await e.pay("buyer1", order.id)).body.status, "SUCCEEDED");
  const tickets = await e.ticketsFor("buyer1", order.id, 2);
  assert.equal(tickets.length, 2);
  const res = await e.scanWhenSynced(await e.code("buyer1", tickets[0].id), r.eventId);
  assert.equal(res.result, "ADMITTED");
  // Ticket service learns about the admission and marks it used in the wallet.
  await e.until("ticket marked used", async () =>
    (await e.ok("buyer1", "GET", "/api/tickets")).find((t) => t.id === tickets[0].id).status === "USED");
  const subjects = await e.until("emails", async () => {
    const s = (await e.inbox("buyer1@example.test")).map((m) => m.Subject);
    return s.some((x) => x.includes("are ready")) && s;
  });
  assert.ok(subjects.some((s) => s.startsWith("You got tickets")));
  assert.ok(subjects.includes("Payment received"));
});

test("a second request in the same round is refused", async () => {
  const r = await e.setupRound({ seats: 5, closeInMs: 60_000 });
  assert.equal((await e.request("buyer2", r.roundId, r.typeId, 1)).status, 201);
  const again = await e.request("buyer2", r.roundId, r.typeId, 3);
  assert.equal(again.status, 409);
  assert.equal((await e.request("buyer2", r.roundId, r.typeId, 5)).status, 400, "quantity above 4 is refused");
});

test("customer A cannot read customer B's orders, tickets or requests", async () => {
  const r = await e.setupRound({ seats: 5 });
  const req = await e.request("buyer3", r.roundId, r.typeId, 1);
  await e.waitDrawn(r.roundId);
  const order = await e.orderFor("buyer3", req.body.id);
  await e.pay("buyer3", order.id);
  const [ticket] = await e.ticketsFor("buyer3", order.id, 1);

  assert.equal((await e.call("buyer4", "GET", `/api/orders/${order.id}`)).status, 404);
  assert.equal((await e.call("buyer4", "POST", `/api/orders/${order.id}/checkout`)).status, 404);
  assert.equal((await e.call("buyer4", "POST", `/api/tickets/${ticket.id}/code`)).status, 404);
  assert.equal((await e.call("buyer4", "POST", `/api/tickets/${ticket.id}/transfer`)).status, 404);
  assert.ok(!(await e.ok("buyer4", "GET", "/api/orders")).some((o) => o.id === order.id));
  assert.ok(!(await e.ok("buyer4", "GET", "/api/tickets")).some((t) => t.id === ticket.id));
  assert.ok(!(await e.ok("buyer4", "GET", "/api/ballot/requests/mine")).some((q) => q.id === req.body.id));
  // The public audit lists request ids but no customer data.
  const audit = await e.ok(null, "GET", `/api/ballot/rounds/${r.roundId}/audit`);
  assert.ok(!JSON.stringify(audit).includes("example.test"));
});

test("roles and tokens are enforced", async () => {
  const body = { code: "EZT1.x.y", eventId: "00000000-0000-0000-0000-000000000000", gate: "G" };
  assert.equal((await e.call("buyer1", "POST", "/api/verify/scan", body)).status, 403, "a buyer cannot scan");
  assert.equal((await e.call(null, "POST", "/api/verify/scan", body)).status, 401, "no token, no scan");
  assert.equal((await e.call(null, "GET", "/api/orders")).status, 401);
  assert.equal((await e.call("buyer1", "POST", "/api/catalogue/events", { name: "x" })).status, 403, "a buyer cannot create events");
  const forged = (await e.token("buyer1")).slice(0, -4) + "AAAA";
  const res = await fetch(`${e.BASE}/api/orders`, { headers: { Authorization: `Bearer ${forged}` } });
  assert.equal(res.status, 401, "a token with a broken signature is refused");
});

test("the draw can be replayed from the published audit", async () => {
  const r = await e.setupRound({ seats: 3 });
  for (const [u, n] of [["buyer5", 2], ["buyer6", 1], ["buyer7", 2], ["buyer8", 1]]) await e.request(u, r.roundId, r.typeId, n);
  const before = await e.ok(null, "GET", `/api/ballot/rounds/${r.roundId}/audit`);
  assert.equal(before.seed, null, "seed is secret until the draw");
  const commitment = before.round.seedCommitment;
  await e.waitDrawn(r.roundId);
  const a = await e.ok(null, "GET", `/api/ballot/rounds/${r.roundId}/audit`);
  const seed = Buffer.from(a.seed, "hex");
  assert.equal(a.round.seedCommitment, commitment, "commitment did not change");
  assert.equal(createHash("sha256").update(seed).digest("hex"), commitment);
  const recomputed = a.entries
    .map((x) => ({ ...x, k: createHmac("sha256", seed).update(x.requestId).digest("hex") }))
    .sort((x, y) => (x.k < y.k ? -1 : 1));
  assert.deepEqual(recomputed.map((x) => x.requestId), [...a.entries].sort((x, y) => x.drawPosition - y.drawPosition).map((x) => x.requestId));
  assert.deepEqual(a.stock, [{ ticketTypeId: r.typeId, name: "Standard", seats: 3 }]);
  let left = a.stock[0].seats;
  for (const x of recomputed) {
    const fits = x.quantity <= left;
    if (fits) left -= x.quantity;
    assert.equal(x.result, fits ? "ALLOCATED" : "NOT_ALLOCATED", `position ${x.drawPosition}`);
  }
});
