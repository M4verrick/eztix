// Replays a published draw: the same steps as java/ballot/.../Draw.java, run with WebCrypto.
// Kept free of React so it can be tested with plain Node (web/replay.test.mjs).
import type { Audit } from "./api";

type Entry = Audit["entries"][number];
export type Step = { position: number; entry: Entry; type: string; before: number; won: boolean; after: number; mismatch: boolean };
export type Replay = { problems: string[]; steps: Step[]; sawCommitment: boolean };

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const bytes = (h: string) => new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16)));

/**
 * Checks the seed against its commitment (and against the commitment this browser saw when the
 * buyer entered, if any), checks the entry list is complete, then sorts requests by
 * HMAC-SHA256(seed, requestId) and allocates all-or-nothing from the starting seats.
 */
export async function replay(a: Audit, savedCommitment?: string | null): Promise<Replay> {
  const problems: string[] = [];
  const seed = bytes(a.seed!);
  if (hex(await crypto.subtle.digest("SHA-256", seed)) !== a.round.seedCommitment) problems.push("The seed does not match its commitment.");
  if (savedCommitment && savedCommitment !== a.round.seedCommitment)
    problems.push("The commitment changed since you entered this round.");
  if (a.entries.length !== a.round.requestCount)
    problems.push(`The round had ${a.round.requestCount} requests but the audit lists ${a.entries.length}.`);
  if (new Set(a.entries.map((e) => e.requestId)).size !== a.entries.length) problems.push("A request appears more than once.");
  if (a.entries.some((e) => !a.stock.some((s) => s.ticketTypeId === e.ticketTypeId)))
    problems.push("A request is for a ticket type that was not in the round.");

  const key = await crypto.subtle.importKey("raw", seed, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const keyed = await Promise.all(
    a.entries.map(async (entry) => ({ entry, k: hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(entry.requestId))) })),
  );
  keyed.sort((x, y) => (x.k < y.k ? -1 : 1));
  const left = new Map(a.stock.map((s) => [s.ticketTypeId, s.seats]));
  const steps = keyed.map(({ entry }, i) => {
    const before = left.get(entry.ticketTypeId) ?? 0;
    const won = entry.quantity <= before;
    const after = won ? before - entry.quantity : before;
    left.set(entry.ticketTypeId, after);
    const type = a.stock.find((s) => s.ticketTypeId === entry.ticketTypeId)?.name ?? "?";
    return { position: i + 1, entry, type, before, won, after, mismatch: entry.drawPosition !== i + 1 || (entry.result === "ALLOCATED") !== won };
  });
  const wrong = steps.filter((s) => s.mismatch).length;
  if (wrong) problems.push(`${wrong} of ${steps.length} published results do not follow from the seed. They are marked in red below.`);
  return { problems, steps, sawCommitment: !!savedCommitment };
}

export const commitmentKey = (roundId: string) => `eztix.commitment.${roundId}`;
