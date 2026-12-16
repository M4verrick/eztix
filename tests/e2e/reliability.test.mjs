import { test } from "node:test";
import assert from "node:assert/strict";
import * as e from "./lib.mjs";

test("duplicate delivery of order.paid issues no extra tickets", async () => {
  const r = await e.setupRound({ seats: 4 });
  const req = await e.request("buyer2", r.roundId, r.typeId, 3);
  await e.waitDrawn(r.roundId);
  const order = await e.orderFor("buyer2", req.body.id);
  await e.pay("buyer2", order.id);
  await e.ticketsFor("buyer2", order.id, 3);
  const count = () => e.sql("ticket_db", `SELECT count(*) FROM tickets WHERE order_id = '${order.id}'`);
  assert.equal(count(), "3");

  // 1. Same event sent again (as if the relay crashed after sending, before marking it sent).
  e.sql("order_db", `UPDATE outbox SET sent_at = NULL WHERE topic = 'order.paid' AND msg_key = '${order.id}'`);
  // 2. A copy with a NEW event id (a bug upstream): the UNIQUE (order_id, seq) guard still holds.
  e.sql("order_db", `INSERT INTO outbox (id, topic, msg_key, payload)
    SELECT gen_random_uuid(), topic, msg_key, jsonb_set(payload, '{id}', to_jsonb(gen_random_uuid()::text))
    FROM outbox WHERE topic = 'order.paid' AND msg_key = '${order.id}'`);
  await e.until("both re-sent", async () =>
    e.sql("order_db", `SELECT count(*) FROM outbox WHERE topic = 'order.paid' AND msg_key = '${order.id}' AND sent_at IS NULL`) === "0");
  await e.sleep(3000); // give the ticket service time to consume both
  assert.equal(count(), "3");
  const issued = await e.until("issued emails", async () => {
    const m = (await e.inbox("buyer2@example.test")).filter((x) => x.Subject.includes(order.eventName ?? "") && x.Subject.endsWith("are ready"));
    return m.length >= 1 && m;
  });
  assert.equal(issued.length, 1, "one 'tickets ready' email, not three");
});
