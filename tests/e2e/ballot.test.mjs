import { test } from "node:test";
import assert from "node:assert/strict";
import * as e from "./lib.mjs";

const buyers = ["buyer1", "buyer2", "buyer3", "buyer4", "buyer5", "buyer6", "buyer7", "buyer8"];

test("an over-subscribed round never oversells", async () => {
  const r = await e.setupRound({ seats: 5 });
  const reqs = await Promise.all(buyers.map((u, i) => e.request(u, r.roundId, r.typeId, 1 + (i % 4))));
  reqs.forEach((x) => assert.equal(x.status, 201));
  await e.waitDrawn(r.roundId);
  const audit = await e.ok(null, "GET", `/api/ballot/rounds/${r.roundId}/audit`);
  const sold = audit.entries.filter((x) => x.result === "ALLOCATED").reduce((s, x) => s + x.quantity, 0);
  assert.ok(sold <= 5, `sold ${sold} of 5`);
  assert.ok(sold >= 4, "the draw should fill most seats with requests of 1-4"); // 8 requests of 1..4 always leave at most 1 unused here
  assert.equal(e.sql("ballot_db", `SELECT remaining FROM round_stock WHERE round_id = '${r.roundId}'`), String(5 - sold));
});

test("an unpaid order expires and the next request in draw order is offered the seats", async () => {
  const r = await e.setupRound({ seats: 1, paymentWindowSeconds: 10 });
  const ids = {};
  for (const u of ["buyer1", "buyer2", "buyer3"]) ids[u] = (await e.request(u, r.roundId, r.typeId, 1)).body.id;
  await e.waitDrawn(r.roundId);
  const audit = await e.ok(null, "GET", `/api/ballot/rounds/${r.roundId}/audit`);
  const order = audit.entries.sort((a, b) => a.drawPosition - b.drawPosition).map((x) => x.requestId);
  const user = (id) => Object.keys(ids).find((u) => ids[u] === id);
  const [first, second] = order.map(user);

  const firstOrder = await e.orderFor(first, ids[first]);
  assert.equal(firstOrder.status, "AWAITING_PAYMENT");
  // Nobody pays. After ~10 s the order expires and the seat goes to draw position 2.
  const offered = await e.orderFor(second, ids[second]);
  assert.equal(offered.status, "AWAITING_PAYMENT");
  assert.equal((await e.ok(first, "GET", `/api/orders/${firstOrder.id}`)).status, "EXPIRED");
  assert.equal((await e.call(first, "POST", `/api/orders/${firstOrder.id}/checkout`)).status, 409, "expired orders cannot be paid");
  const mine = await e.ok(second, "GET", "/api/ballot/requests/mine");
  assert.equal(mine.find((q) => q.id === ids[second]).status, "ALLOCATED");
});

test("a payment that arrives after expiry is refunded, never turned into a ticket", async () => {
  const r = await e.setupRound({ seats: 1, paymentWindowSeconds: 10 });
  const req = await e.request("buyer4", r.roundId, r.typeId, 1);
  await e.waitDrawn(r.roundId);
  const order = await e.orderFor("buyer4", req.body.id);
  const session = await e.ok("buyer4", "POST", `/api/orders/${order.id}/checkout`); // opened in time...
  await e.until("order to expire", async () => (await e.ok("buyer4", "GET", `/api/orders/${order.id}`)).status === "EXPIRED", 30_000);
  const paid = await e.call("buyer4", "POST", `/api/payments/sessions/${session.sessionId}/pay`, { outcome: "success" }); // ...paid too late
  assert.equal(paid.body.status, "SUCCEEDED");
  await e.until("refund", async () =>
    (await e.ok("buyer4", "GET", `/api/payments/sessions/${session.sessionId}`)).status === "REFUNDED");
  assert.equal((await e.ok("buyer4", "GET", `/api/orders/${order.id}`)).status, "EXPIRED");
  assert.ok(!(await e.ok("buyer4", "GET", "/api/tickets")).some((t) => t.orderId === order.id), "no ticket issued");
  await e.until("refund email", async () => (await e.inbox("buyer4@example.test")).some((m) => m.Subject === "Refund issued"));
  const mail = await e.inbox("buyer4@example.test");
  assert.ok(!mail.some((m) => m.Subject === "Payment received" && m.Snippet.includes(order.eventName)), "no receipt for a rejected payment");
});

test("a declined card charges nothing and can be retried", async () => {
  const r = await e.setupRound({ seats: 2 });
  const req = await e.request("buyer5", r.roundId, r.typeId, 1);
  await e.waitDrawn(r.roundId);
  const order = await e.orderFor("buyer5", req.body.id);
  const s = await e.ok("buyer5", "POST", `/api/orders/${order.id}/checkout`);
  const s2 = await e.ok("buyer5", "POST", `/api/orders/${order.id}/checkout`);
  assert.equal(s.sessionId, s2.sessionId, "one checkout session per order");
  const declined = await e.call("buyer5", "POST", `/api/payments/sessions/${s.sessionId}/pay`, { outcome: "declined" });
  assert.equal(declined.status, 402);
  assert.equal((await e.ok("buyer5", "GET", `/api/orders/${order.id}`)).status, "AWAITING_PAYMENT");
  assert.equal((await e.call("buyer5", "POST", `/api/payments/sessions/${s.sessionId}/pay`, { outcome: "success" })).body.status, "SUCCEEDED");
  const again = await e.call("buyer5", "POST", `/api/payments/sessions/${s.sessionId}/pay`, { outcome: "success" });
  assert.equal(again.body.status, "SUCCEEDED", "paying twice is a no-op");
  await e.ticketsFor("buyer5", order.id, 1);
});

test("a request that races the draw is refused, not left out of it", async () => {
  const r = await e.setupRound({ seats: 2, closeInMs: 60_000 });
  // Hold the round the way the draw does, and mark it drawn while a request is in flight.
  const draw = e.sqlInBackground("ballot_db", `BEGIN; SELECT id FROM rounds WHERE id = '${r.roundId}' FOR UPDATE;
    SELECT pg_sleep(2); UPDATE rounds SET status = 'DRAWN', drawn_at = now() WHERE id = '${r.roundId}'; COMMIT;`);
  await e.sleep(500);
  const res = await e.request("buyer3", r.roundId, r.typeId, 1);
  await draw;
  assert.equal(res.status, 409);
  assert.equal(e.sql("ballot_db", `SELECT count(*) FROM requests WHERE round_id = '${r.roundId}'`), "0");
});

test("free tickets are issued without a checkout", async () => {
  const r = await e.setupRound({ seats: 2, priceCents: 0 });
  const req = await e.request("buyer6", r.roundId, r.typeId, 2);
  await e.waitDrawn(r.roundId);
  const order = await e.orderFor("buyer6", req.body.id);
  await e.ticketsFor("buyer6", order.id, 2);
  assert.equal((await e.ok("buyer6", "GET", `/api/orders/${order.id}`)).status, "PAID");
});

test("rounds created at the same moment never promise more seats than exist", async () => {
  const ev = await e.ok("organiser1", "POST", "/api/catalogue/events", {
    name: `Capacity ${Math.random().toString(36).slice(2, 7)}`, venue: "Test Hall", startsAt: e.iso(30 * 86400_000), description: "e2e",
  });
  const type = await e.ok("organiser1", "POST", `/api/catalogue/events/${ev.id}/ticket-types`, { name: "Standard", priceCents: 5000, quantity: 5 });
  const round = { opensAt: e.iso(60_000), closesAt: e.iso(120_000), paymentWindowSeconds: 600, allocations: [{ ticketTypeId: type.id, quantity: 3 }] };
  const results = await Promise.all(Array.from({ length: 8 }, () => e.call("organiser1", "POST", `/api/catalogue/events/${ev.id}/rounds`, round)));
  assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results.map((r) => r.status)));
});

test("once every offer is paid, the rest of the waitlist is told it was unsuccessful", async () => {
  const r = await e.setupRound({ seats: 1 });
  const ids = {};
  for (const u of ["buyer1", "buyer2"]) ids[u] = (await e.request(u, r.roundId, r.typeId, 1)).body.id;
  await e.waitDrawn(r.roundId);
  const mine = async (u) => (await e.ok(u, "GET", "/api/ballot/requests/mine")).find((q) => q.id === ids[u]);
  const [winner, loser] = (await mine("buyer1")).status === "ALLOCATED" ? ["buyer1", "buyer2"] : ["buyer2", "buyer1"];
  assert.equal((await mine(loser)).status, "WAITLISTED");
  await e.pay(winner, (await e.orderFor(winner, ids[winner])).id);
  await e.until("the waitlist to close", async () => (await mine(loser)).status === "UNSUCCESSFUL");
  assert.equal((await mine(winner)).status, "PAID");
});
