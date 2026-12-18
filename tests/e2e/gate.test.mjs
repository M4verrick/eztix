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

test("after a transfer the old owner's code fails and the new owner's works", async () => {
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

test("a transfer that reaches the gate before the ticket itself still wins", async () => {
  const { ticket, eventId } = await oneTicket("buyer2");
  await e.until("verify to know the ticket", async () => e.sql("verify_db", `SELECT count(*) FROM gate_tickets WHERE ticket_id = '${ticket.id}'`) === "1");
  e.sql("verify_db", `DELETE FROM gate_tickets WHERE ticket_id = '${ticket.id}'`); // as if ticket.issued had not arrived yet
  const oldCode = await e.code("buyer2", ticket.id);
  const { claimPath } = await e.ok("buyer2", "POST", `/api/tickets/${ticket.id}/transfer`);
  await e.ok("buyer3", "POST", `/api/claims/${claimPath.split("/").pop()}`);
  const processed = (id) => e.until("verify to process the event", async () =>
    e.sql("verify_db", `SELECT count(*) FROM processed_events WHERE event_id = '${id}'`) === "1");
  await processed(e.sql("ticket_db", `SELECT id FROM outbox WHERE topic = 'ticket.transferred' AND payload->'data'->>'ticketId' = '${ticket.id}'`));

  // Now ticket.issued arrives, late (re-published with a new event id).
  await processed(e.sql("ticket_db", `WITH n AS (SELECT gen_random_uuid() AS id)
    INSERT INTO outbox (id, topic, msg_key, payload)
    SELECT n.id, topic, msg_key, jsonb_set(payload, '{id}', to_jsonb(n.id::text)) FROM outbox, n
    WHERE topic = 'ticket.issued' AND payload->'data'->'tickets' @> '[{"ticketId": "${ticket.id}"}]' RETURNING id`));
  assert.equal((await e.scan(oldCode, eventId)).result, "TRANSFERRED");
  assert.equal((await e.scan(await e.code("buyer3", ticket.id), eventId)).result, "ADMITTED");
});

test("a new owner's code scanned before the gate hears of the transfer asks staff to wait", async () => {
  const { ticket, eventId } = await oneTicket("buyer4");
  const { claimPath } = await e.ok("buyer4", "POST", `/api/tickets/${ticket.id}/transfer`);
  await e.ok("buyer5", "POST", `/api/claims/${claimPath.split("/").pop()}`);
  await e.until("verify to see the transfer", async () =>
    e.sql("verify_db", `SELECT version FROM gate_tickets WHERE ticket_id = '${ticket.id}'`) === "2");
  e.sql("verify_db", `UPDATE gate_tickets SET version = 1 WHERE ticket_id = '${ticket.id}'`); // as if the transfer were still on its way
  const c = await e.code("buyer5", ticket.id);
  assert.equal((await e.scan(c, eventId)).result, "TRANSFER_PENDING");
  assert.equal((await e.ok(null, "POST", "/api/verify/check", { code: c })).genuine, false);
});
