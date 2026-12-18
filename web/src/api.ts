import { keycloak } from "./auth";

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Calls our API through the gateway, adding a fresh access token when signed in. */
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (keycloak.authenticated) {
    await keycloak.updateToken(30).catch(() => keycloak.login());
    headers.Authorization = `Bearer ${keycloak.token}`;
  }
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  // Java services answer errors as problem details ({detail}); Go services as {error}.
  if (!res.ok && res.status !== 402) {
    const msg = data?.detail ?? data?.error ?? (res.status === 429 ? "Too many requests, slow down a little." : `Request failed (${res.status})`);
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

// ---- shapes returned by the services ----
export type TicketType = { id: string; name: string; priceCents: number; quantity: number };
export type Round = { id: string; opensAt: string; closesAt: string; paymentWindowSeconds: number; allocations: { ticketTypeId: string; quantity: number }[] };
export type EventT = { id: string; name: string; venue: string; startsAt: string; description: string; ticketTypes: TicketType[]; rounds: Round[] };
export type BallotRequest = {
  id: string; roundId: string; eventId: string; eventName: string; eventStartsAt: string; ticketTypeId: string; ticketTypeName: string;
  quantity: number; unitPriceCents: number; status: "PENDING" | "ALLOCATED" | "PAID" | "WAITLISTED" | "EXPIRED" | "UNSUCCESSFUL"; drawPosition: number | null; closesAt: string;
};
export type Order = {
  id: string; requestId: string; eventId: string; eventName: string; venue: string; eventStartsAt: string; ticketTypeName: string;
  quantity: number; unitPriceCents: number; totalCents: number; status: "AWAITING_PAYMENT" | "PAID" | "EXPIRED"; payBy: string;
  paymentSessionId: string | null; paidAt: string | null;
};
export type Ticket = {
  id: string; orderId: string; eventId: string; eventName: string; venue: string; eventStartsAt: string; ticketTypeName: string;
  version: number; status: "ACTIVE" | "USED"; usedAt: string | null; transferPending: boolean;
};
export type ScanResult = { result: string; ticketId?: string; eventName?: string; admittedAt?: string; gate?: string };
export type Audit = {
  round: { id: string; eventId: string; eventName: string; opensAt: string; closesAt: string; status: string; seedCommitment: string; drawnAt: string | null; requestCount: number };
  seed: string | null; method: string;
  stock: { ticketTypeId: string; name: string; seats: number }[];
  entries: { requestId: string; ticketTypeId: string; quantity: number; drawPosition: number; result: string }[];
};

export const money = (cents: number) =>
  cents === 0 ? "Free" : new Intl.NumberFormat("en-SG", { style: "currency", currency: "SGD" }).format(cents / 100);
/** "Thu, 17 Dec, 8:20 am – 8:24 am", repeating the date only when the round ends on another day. */
export const period = (from: string, to: string) =>
  new Date(from).toDateString() === new Date(to).toDateString()
    ? `${when(from)} – ${new Date(to).toLocaleTimeString("en-SG", { hour: "numeric", minute: "2-digit" })}`
    : `${when(from)} – ${when(to)}`;
export const when = (iso: string) =>
  new Date(iso).toLocaleString("en-SG", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
