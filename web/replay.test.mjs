// node --test web/replay.test.mjs  (Node 24 runs the TypeScript module directly)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { replay } from "./src/replay.ts";

// Builds an audit the way the ballot service does: draw order by HMAC(seed, id), all-or-nothing.
function audit(quantities, seats = 3) {
  const seed = Buffer.from("7".repeat(64), "hex");
  const type = randomUUID();
  let left = seats;
  const entries = quantities
    .map((quantity) => ({ requestId: randomUUID(), ticketTypeId: type, quantity }))
    .sort((a, b) => (createHmac("sha256", seed).update(a.requestId).digest("hex") < createHmac("sha256", seed).update(b.requestId).digest("hex") ? -1 : 1))
    .map((e, i) => {
      const won = e.quantity <= left;
      if (won) left -= e.quantity;
      return { ...e, drawPosition: i + 1, result: won ? "ALLOCATED" : "NOT_ALLOCATED" };
    });
  return {
    round: { seedCommitment: createHash("sha256").update(seed).digest("hex"), requestCount: entries.length },
    seed: seed.toString("hex"), stock: [{ ticketTypeId: type, name: "Stalls", seats }], entries,
  };
}

test("an honest draw replays cleanly", async () => {
  const a = audit([2, 1, 2, 1]);
  const r = await replay(a, a.round.seedCommitment);
  assert.deepEqual(r.problems, []);
  assert.equal(r.steps.filter((s) => s.won).reduce((n, s) => n + s.entry.quantity, 0) <= 3, true);
});

test("a missing entry is caught even though the rest replays", async () => {
  const a = audit([2, 1, 2, 1]);
  a.entries.pop();
  assert.match((await replay(a)).problems.join(), /had 4 requests but the audit lists 3/);
});

test("a duplicated entry is caught", async () => {
  const a = audit([2, 1, 2]);
  a.entries[2] = { ...a.entries[1] };
  assert.match((await replay(a)).problems.join(), /more than once/);
});

test("an entry for a ticket type outside the round is caught", async () => {
  const a = audit([1, 1]);
  a.entries[0].ticketTypeId = randomUUID();
  assert.match((await replay(a)).problems.join(), /not in the round/);
});

test("a commitment that changed after you entered is caught", async () => {
  const a = audit([1, 2]);
  assert.match((await replay(a, "0".repeat(64))).problems.join(), /changed since you entered/);
});

test("a published result that does not follow from the seed is caught", async () => {
  const a = audit([2, 2, 2]);
  const lost = a.entries.find((e) => e.result === "NOT_ALLOCATED");
  lost.result = "ALLOCATED";
  assert.match((await replay(a)).problems.join(), /1 of 3 published results/);
});
