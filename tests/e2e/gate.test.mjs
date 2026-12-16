import { test } from "node:test";
import assert from "node:assert/strict";
import * as e from "./lib.mjs";

async function oneTicket(user, seats = 4) {
  const r = await e.setupRound({ seats });
  const req = await e.request(user, r.roundId, r.typeId, 1);
  await e.waitDrawn(r.roundId);
  const order = await e.orderFor(user, req.body.id);
  await e.pay(user, order.id);
  const [ticket] = await e.ticketsFor(user, order.id, 1);
  return { ...r, ticket };
}

test("20 simultaneous scans of one ticket admit it exactly once", async () => {
  const { ticket, eventId } = await oneTicket("buyer6");
  const c = await e.code("buyer6", ticket.id);
  await e.until("verify to know the ticket", async () => e.sql("verify_db", `SELECT count(*) FROM gate_tickets WHERE ticket_id = '${ticket.id}'`) === "1");
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => e.scan(c, eventId, `Gate ${i % 4}`)));
  const counts = Object.groupBy(results, (x) => x.result);
  assert.equal(counts.ADMITTED?.length, 1, JSON.stringify(results.map((x) => x.result)));
  assert.equal(counts.ALREADY_USED?.length, 19);
  assert.equal(e.sql("verify_db", `SELECT count(*) FROM scans WHERE ticket_id = '${ticket.id}'`), "20", "every scan is logged");
});

test("forged, wrong-event and expired codes are refused", async () => {
  const { ticket, eventId } = await oneTicket("buyer7");
  const c = await e.code("buyer7", ticket.id);
  const [p, payload, sig] = c.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url"));
  const forgedPayload = Buffer.from(JSON.stringify({ ...claims, x: claims.x + 3600 })).toString("base64url");
  assert.equal((await e.scan(`${p}.${forgedPayload}.${sig}`, eventId)).result, "INVALID", "edited payload");
  assert.equal((await e.scan("EZT1.bm90.YXJlYWw", eventId)).result, "INVALID", "made-up code");
  assert.equal((await e.scan(c, "00000000-0000-0000-0000-000000000001")).result, "WRONG_EVENT");
  await e.until("verify to know the ticket", async () => e.sql("verify_db", `SELECT count(*) FROM gate_tickets WHERE ticket_id = '${ticket.id}'`) === "1");
  const check = await e.ok(null, "POST", "/api/verify/check", { code: c });
  assert.equal(check.result, "VALID", "check says genuine...");
  assert.deepEqual(Object.keys(check).sort(), ["eventName", "genuine", "result"], "...and reveals nothing personal");
  await e.sleep(31_000); // codes live 30 seconds
  assert.equal((await e.scan(c, eventId)).result, "EXPIRED_CODE", "a screenshot stops working");
  assert.equal((await e.ok(null, "POST", "/api/verify/check", { code: c })).result, "EXPIRED_CODE");
  assert.equal((await e.scan(await e.code("buyer7", ticket.id), eventId)).result, "ADMITTED", "the live code still works");
});

test("after an official transfer the old owner's code (or screenshot) fails and the new owner's works", async () => {
  const { ticket, eventId } = await oneTicket("buyer8");
  const oldCode = await e.code("buyer8", ticket.id);
  const { claimPath } = await e.ok("buyer8", "POST", `/api/tickets/${ticket.id}/transfer`);
  const token = claimPath.split("/").pop();
  assert.equal((await e.call("buyer8", "POST", `/api/claims/${token}`)).status, 409, "cannot claim your own ticket");
  await e.ok("buyer1", "POST", `/api/claims/${token}`);
  assert.equal((await e.call("buyer2", "POST", `/api/claims/${token}`)).status, 410, "a claim link works once");
  assert.equal((await e.call("buyer8", "POST", `/api/tickets/${ticket.id}/code`)).status, 404, "old owner lost it");
  await e.until("verify to see the transfer", async () =>
    e.sql("verify_db", `SELECT version FROM gate_tickets WHERE ticket_id = '${ticket.id}'`) === "2");
  assert.equal((await e.scan(oldCode, eventId)).result, "TRANSFERRED");
  assert.equal((await e.scan(await e.code("buyer1", ticket.id), eventId)).result, "ADMITTED");
});
