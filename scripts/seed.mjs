// Adds fictional demo events through the public API, signed in as the demo organiser.
// Run after the stack is up: node scripts/seed.mjs
// One round closes about 3 minutes after you run this, so the whole flow can be shown quickly.
import { ok, until, call } from "../tests/e2e/lib.mjs";

const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
const days = (d) => at(d * 24 * 60);

const events = [
  {
    name: "Harbour Lights Orchestra: Winter Programme", venue: "Pier Seven Concert Hall", startsAt: days(21),
    description: "A fictional orchestra plays a fictional winter programme. Demo event.",
    types: [["Stalls", 12000, 6], ["Balcony", 6500, 10]],
    round: { opensAt: at(-1), closesAt: at(3), minutes: 10 }, // the quick demo round
  },
  {
    name: "Neon Tide Open-Air Weekend", venue: "Marina Field Grounds", startsAt: days(45),
    description: "Two days, three stages, all made up. Demo event.",
    types: [["Weekend pass", 18000, 200], ["Saturday only", 9500, 100]],
    round: { opensAt: at(-1), closesAt: days(2), minutes: 60 },
  },
  {
    name: "Paper Lanterns: Late Show", venue: "The Loft Room", startsAt: days(60),
    description: "A small fictional indie band in a small fictional room. Demo event.",
    types: [["Standing", 3500, 80]],
    round: { opensAt: days(3), closesAt: days(5), minutes: 60 },
  },
];

for (const e of events) {
  const ev = await ok("organiser1", "POST", "/api/catalogue/events", { name: e.name, venue: e.venue, startsAt: e.startsAt, description: e.description });
  const allocations = [];
  for (const [name, priceCents, quantity] of e.types) {
    const t = await ok("organiser1", "POST", `/api/catalogue/events/${ev.id}/ticket-types`, { name, priceCents, quantity });
    allocations.push({ ticketTypeId: t.id, quantity });
  }
  const r = await ok("organiser1", "POST", `/api/catalogue/events/${ev.id}/rounds`, {
    opensAt: e.round.opensAt, closesAt: e.round.closesAt, paymentWindowSeconds: e.round.minutes * 60, allocations,
  });
  await until("ballot to receive the round", async () => (await call(null, "GET", `/api/ballot/rounds/${r.id}`)).status === 200);
  console.log(`Added "${e.name}" (round closes ${new Date(e.round.closesAt).toLocaleString()})`);
}
console.log("Open http://localhost:8088 and sign in as buyer1 / demo-only-local");
