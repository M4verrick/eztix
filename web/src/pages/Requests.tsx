import { useEffect, useState } from "react";
import { api, ApiError, money, when, type Audit, type BallotRequest, type Order } from "../api";
import { keycloak } from "../auth";
import { countdown, Empty, Link, Loading, navigate, Problem, Stamp, useLoad, useNow } from "../ui";

export function MyRequests() {
  const { data, error, loading, reload } = useLoad(
    () => Promise.all([api<BallotRequest[]>("/api/ballot/requests/mine"), api<Order[]>("/api/orders")]),
    [],
  );
  const now = useNow(1000);
  // Keep refreshing while something is still being decided, so results appear without a reload.
  const waiting = data?.[0].some((r) => r.status === "PENDING" || (r.status === "ALLOCATED" && !data[1].some((o) => o.requestId === r.id)));
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [waiting, reload]);

  if (loading && !data) return <Loading what="your requests" />;
  if (error) return <Problem message={error} retry={reload} />;
  const [requests, orders] = data!;
  return (
    <>
      <h1>My requests</h1>
      {requests.length === 0 && (
        <Empty>
          You have no requests yet. <Link to="/">Find an event</Link> with an open round.
        </Empty>
      )}
      <ul className="stubs">
        {requests.map((r) => {
          const order = orders.find((o) => o.requestId === r.id && o.status !== "EXPIRED") ?? orders.find((o) => o.requestId === r.id);
          return (
            <li key={r.id} className="stub">
              <div className="stub-number" aria-label={r.drawPosition ? `Draw position ${r.drawPosition}` : "Not drawn yet"}>
                <small>Draw no.</small>
                <span>{r.drawPosition ?? "—"}</span>
              </div>
              <div className="stub-body">
                <p className="eyebrow">{when(r.eventStartsAt)}</p>
                <h2>{r.eventName}</h2>
                <p className="muted">{r.quantity} × {r.ticketTypeName} · {money(r.unitPriceCents * r.quantity)}</p>
                <RequestStatus r={r} order={order} now={now} />
                <p className="small">
                  <Link to={`/audit/${r.roundId}`}>Draw audit</Link>
                  <span className="muted"> · request ID <code>{r.id.slice(0, 8)}</code></span>
                </p>
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function RequestStatus({ r, order, now }: { r: BallotRequest; order?: Order; now: number }) {
  if (r.status === "PENDING") {
    const left = Date.parse(r.closesAt) - now;
    return <p><Stamp tone="wait">In the draw</Stamp> {left > 0 ? <>Draw in {countdown(left)}</> : "Drawing now…"}</p>;
  }
  if (r.status === "WAITLISTED") {
    return (
      <p>
        <Stamp tone="plain">Not this time</Stamp> If a winner ahead of you does not pay, their seats are offered in draw order and we will email you.
      </p>
    );
  }
  if (r.status === "EXPIRED" || order?.status === "EXPIRED") {
    return <p><Stamp tone="stop">Expired</Stamp> The pay-by time passed, so these seats went to the next person in the draw.</p>;
  }
  if (!order) return <p><Stamp tone="go">You won</Stamp> Preparing your order…</p>;
  if (order.status === "PAID") {
    return <p><Stamp tone="go">Paid</Stamp> Your tickets are in <Link to="/tickets">My tickets</Link>.</p>;
  }
  const left = Date.parse(order.payBy) - now;
  return (
    <div className="pay-row">
      <p><Stamp tone="go">You won</Stamp> Pay within <strong className="num">{countdown(left)}</strong></p>
      <button className="primary" disabled={left <= 0} onClick={() => navigate(`/checkout/${order.id}`)}>
        Pay {money(order.totalCents)}
      </button>
    </div>
  );
}

export function Checkout({ orderId }: { orderId: string }) {
  const { data: order, error, loading, reload } = useLoad(() => api<Order>(`/api/orders/${orderId}`), [orderId]);
  const [session, setSession] = useState<string>();
  const [state, setState] = useState<{ busy?: boolean; message?: string; paid?: boolean }>({});
  const now = useNow(1000);

  useEffect(() => {
    if (order?.status !== "AWAITING_PAYMENT") return;
    api<{ sessionId: string }>(`/api/orders/${orderId}/checkout`, { method: "POST" }).then(
      (s) => setSession(s.sessionId),
      (e: Error) => setState({ message: e.message }),
    );
  }, [order?.status, orderId]);

  async function pay(outcome: "success" | "declined") {
    setState({ busy: true });
    try {
      const s = await api<{ status: string; lastError?: string }>(`/api/payments/sessions/${session}/pay`, { method: "POST", body: { outcome } });
      setState(s.status === "SUCCEEDED" ? { paid: true } : { message: "The (simulated) card was declined. Nothing was charged; try again." });
    } catch (e) {
      setState({ message: e instanceof ApiError ? e.message : "Payment failed" });
    }
  }

  if (loading && !order) return <Loading what="your order" />;
  if (error || !order) return <Problem message={error ?? "Order not found"} retry={reload} />;
  const left = Date.parse(order.payBy) - now;
  return (
    <div className="panel narrow checkout">
      <p className="eyebrow">Checkout</p>
      <h1>{order.eventName}</h1>
      <p className="muted">{order.quantity} × {order.ticketTypeName} at {money(order.unitPriceCents)}</p>
      <p className="total"><span>Total</span><strong className="num">{money(order.totalCents)}</strong></p>

      {state.paid || order.status === "PAID" ? (
        <div className="result result-go" role="status">
          <strong>Paid.</strong> Your tickets are being issued. <Link to="/tickets">Go to My tickets</Link>
        </div>
      ) : order.status === "EXPIRED" || left <= 0 ? (
        <Problem message="The pay-by time has passed. The seats are being offered to the next person in the draw." />
      ) : (
        <>
          <p>Pay within <strong className="num">{countdown(left)}</strong></p>
          <div className="sim-note" role="note">
            <strong>Simulated payment.</strong> This demo never takes card details and no money moves. Pick an outcome to see how the system reacts.
          </div>
          <div className="actions">
            <button className="primary" disabled={!session || state.busy} onClick={() => pay("success")}>Pay successfully</button>
            <button className="quiet" disabled={!session || state.busy} onClick={() => pay("declined")}>Card declined</button>
          </div>
          {!session && !state.message && <p className="muted small" role="status">Opening payment session…</p>}
        </>
      )}
      {state.message && <p className="error" role="alert">{state.message}</p>}
    </div>
  );
}

// ---- draw audit: shows the published data and re-computes the order in the browser ----
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const bytes = (h: string) => new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16)));

async function recompute(a: Audit): Promise<string> {
  const seed = bytes(a.seed!);
  if (hex(await crypto.subtle.digest("SHA-256", seed)) !== a.round.seedCommitment) return "The seed does NOT match the commitment.";
  const key = await crypto.subtle.importKey("raw", seed, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const keyed = await Promise.all(
    a.entries.map(async (e) => ({ e, k: hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(e.requestId))) })),
  );
  keyed.sort((x, y) => (x.k < y.k ? -1 : 1));
  const ok = keyed.every((x, i) => x.e.drawPosition === i + 1);
  return ok
    ? `Checked in your browser: the seed matches its commitment and every one of the ${a.entries.length} positions matches.`
    : "Mismatch: the published positions do not follow from the seed.";
}

export function DrawAudit({ roundId }: { roundId: string }) {
  const { data: a, error, loading, reload } = useLoad(() => api<Audit>(`/api/ballot/rounds/${roundId}/audit`), [roundId]);
  const mine = useLoad(
    () => (keycloak.authenticated ? api<BallotRequest[]>("/api/ballot/requests/mine") : Promise.resolve([])),
    [],
  );
  const [check, setCheck] = useState<string>();
  if (loading && !a) return <Loading what="draw audit" />;
  if (error || !a) return <Problem message={error ?? "Round not found"} retry={reload} />;
  const myIds = new Set(mine.data?.map((r) => r.id));
  return (
    <>
      <p className="eyebrow">Draw audit</p>
      <h1>{a.round.eventName}</h1>
      <dl className="facts">
        <dt>Round closed</dt><dd>{when(a.round.closesAt)}</dd>
        <dt>Requests</dt><dd className="num">{a.round.requestCount}</dd>
        <dt>Seed commitment (published before the draw)</dt><dd><code className="wrap">{a.round.seedCommitment}</code></dd>
        <dt>Seed (revealed after the draw)</dt><dd>{a.seed ? <code className="wrap">{a.seed}</code> : <span className="muted">Not drawn yet</span>}</dd>
      </dl>
      <details className="method">
        <summary>How to check it yourself</summary>
        <p>{a.method}</p>
        <p className="muted small">Honest limit: the operator holds the key the seed is made from, so it could know the seed in advance. The commitment proves the seed was not changed after requests came in.</p>
      </details>
      {a.seed && (
        <div className="actions">
          <button className="primary" onClick={() => recompute(a).then(setCheck)}>Re-compute the draw in my browser</button>
        </div>
      )}
      {check && <p className="result result-go" role="status">{check}</p>}
      {a.entries.length > 0 && (
        <div className="table-wrap">
          <table className="audit">
            <thead>
              <tr><th scope="col">Pos.</th><th scope="col">Request ID</th><th scope="col">Qty</th><th scope="col">Result at draw</th></tr>
            </thead>
            <tbody>
              {a.entries.map((e) => (
                <tr key={e.requestId} className={myIds.has(e.requestId) ? "mine" : undefined}>
                  <td className="num">{e.drawPosition}</td>
                  <td><code>{e.requestId}</code>{myIds.has(e.requestId) && <span className="you"> you</span>}</td>
                  <td className="num">{e.quantity}</td>
                  <td>{e.result === "ALLOCATED" ? "Allocated" : "Not allocated"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
