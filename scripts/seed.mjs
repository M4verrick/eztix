// Adds the demo events through the public API, signed in as the demo organiser.
// Safe to run again: existing events are kept. Harbour Lights: Winter Programme gets a new short
// sales round only when it has no round open or coming up and still has seats left.
//
//   node scripts/seed.mjs              # the short round closes in 3 minutes
//   node scripts/seed.mjs --minutes 1  # sooner
import { parseArgs } from "node:util";
import { ok, until, call } from "../tests/e2e/lib.mjs";

const { values } = parseArgs({ options: { minutes: { type: "string", default: "3" } } });
const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
const days = (d) => at(d * 24 * 60);
/** `d` days from now at a Singapore wall-clock time, e.g. local(21, "19:30"). */
const local = (d, time) => {
  const day = new Date(Date.now() + d * 86_400_000).toLocaleDateString("en-CA", { timeZone: "Asia/Singapore" });
  return new Date(`${day}T${time}:00+08:00`).toISOString();
};

// types: [name, price in cents, seats in the venue, seats per sales round]
const events = [
  {
    name: "Harbour Lights Orchestra: Winter Programme", venue: "Pier Seven Concert Hall", startsAt: local(21, "19:30"), quick: true,
    description: "Sibelius's Violin Concerto with soloist Ines Halvorsen, then Dvořák's Symphony No. 8. "
      + "Doors open 7:00 pm. About 2 hours, including a 20-minute interval.",
    types: [["Stalls", 12000, 60, 6], ["Balcony", 6500, 100, 10]],
  },
  {
    name: "Neon Tide Open-Air Weekend", venue: "Marina Field Grounds", startsAt: local(45, "14:00"),
    description: "Two days of electronic and indie acts on three waterfront stages. "
      + "Gates open 2:00 pm both days and the last set ends at 11:00 pm. Rain or shine.",
    types: [["Weekend pass", 18000, 400, 200], ["Saturday only", 9500, 200, 100]],
    round: { opensAt: at(-1), closesAt: days(2), minutes: 60 },
  },
  {
    name: "Harbour Lights Orchestra: Open Rehearsal", venue: "Pier Seven Concert Hall", startsAt: local(20, "19:00"),
    description: "Watch the orchestra rehearse the Winter Programme the evening before opening night. "
      + "Doors open 6:30 pm. About 90 minutes, no interval. Free, but seats are limited.",
    types: [["Stalls", 0, 40, 40]],
    round: { opensAt: at(-1), closesAt: days(1), minutes: 60 },
  },
  {
    name: "Paper Lanterns: Late Show", venue: "The Loft Room", startsAt: local(60, "22:15"),
    description: "The Paper Lanterns play their new album in full, plus a few older songs. "
      + "Doors 9:30 pm, on stage 10:15 pm. About 90 minutes. Standing only, 18 and over.",
    types: [["Standing", 3500, 80, 80]],
    round: { opensAt: days(3), closesAt: days(5), minutes: 60 },
  },
];

// Other demo buyers enter the short round so its draw has competition. buyer1 is left for you.
const crowd = [["buyer2", "Stalls", 2], ["buyer3", "Stalls", 3], ["buyer4", "Stalls", 1], ["buyer5", "Balcony", 4],
  ["buyer6", "Stalls", 2], ["buyer7", "Balcony", 2], ["buyer8", "Stalls", 1]];

async function schedule(ev, round, perType) {
  const allocations = perType.filter(([, q]) => q > 0).map(([t, quantity]) => ({ ticketTypeId: t.id, quantity }));
  if (allocations.length === 0) return null;
  const r = await ok("organiser1", "POST", `/api/catalogue/events/${ev.id}/rounds`, {
    opensAt: round.opensAt, closesAt: round.closesAt, paymentWindowSeconds: round.minutes * 60, allocations,
  });
  await until("ballot to receive the round", async () => (await call(null, "GET", `/api/ballot/rounds/${r.id}`)).status === 200);
  return r;
}

const existing = await ok("organiser1", "GET", "/api/catalogue/organiser/events");
for (const e of events) {
  let ev = existing.find((x) => x.name === e.name);
  if (!ev) {
    ev = await ok("organiser1", "POST", "/api/catalogue/events", { name: e.name, venue: e.venue, startsAt: e.startsAt, description: e.description });
    for (const [name, priceCents, quantity] of e.types) {
      ev.ticketTypes.push(await ok("organiser1", "POST", `/api/catalogue/events/${ev.id}/ticket-types`, { name, priceCents, quantity }));
    }
    if (e.round) await schedule(ev, e.round, e.types.map(([name, , , perRound]) => [ev.ticketTypes.find((t) => t.name === name), perRound]));
    console.log(`Added ${e.name}`);
  }
  if (!e.quick) continue;

  if (ev.rounds.some((r) => Date.parse(r.closesAt) > Date.now())) {
    console.log(`${e.name} already has a round open or coming up`);
    continue;
  }
  const used = (id) => ev.rounds.flatMap((r) => r.allocations).filter((a) => a.ticketTypeId === id).reduce((s, a) => s + a.quantity, 0);
  const perType = e.types.map(([name, , , perRound]) => {
    const t = ev.ticketTypes.find((x) => x.name === name);
    return [t, Math.min(perRound, t.quantity - used(t.id))];
  });
  const r = await schedule(ev, { opensAt: at(-1), closesAt: at(Number(values.minutes)), minutes: 10 }, perType);
  if (!r) {
    console.log(`${e.name} has no seats left for another round`);
    continue;
  }
  let entered = 0;
  for (const [user, typeName, quantity] of crowd) {
    const t = ev.ticketTypes.find((x) => x.name === typeName);
    if (!r.allocations.some((a) => a.ticketTypeId === t.id)) continue;
    await ok(user, "POST", `/api/ballot/rounds/${r.id}/requests`, { ticketTypeId: t.id, quantity });
    entered++;
  }
  console.log(`${e.name}: new round, ${entered} requests already in, closes ${new Date(r.closesAt).toLocaleTimeString()}`);
}
console.log("Open http://localhost:8088 and sign in as buyer1 (password demo-only-local)");
