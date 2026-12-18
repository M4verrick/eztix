import { useEffect, useState } from "react";
import { api, ApiError, money, when, type Audit, type BallotRequest, type Order } from "../api";
import { keycloak } from "../auth";
import { commitmentKey, replay, type Replay, type Step } from "../replay";
import { countdown, Empty, Link, Loading, navigate, Problem, Stamp, useLoad, useNow } from "../ui";

export function MyRequests() {
  const { data, error, loading, reload } = useLoad(
    () => Promise.all([api<BallotRequest[]>("/api/ballot/requests/mine"), api<Order[]>("/api/orders")]),
    [],
  );
  const now = useNow(1000);
  // Keep refreshing until every request is settled (paid or expired): draws, offers to the
  // waitlist and pay-by deadlines all change what this page shows.
  const settled = data?.[0].every((r) => r.status === "EXPIRED" || r.status === "UNSUCCESSFUL" || data[1].some((o) => o.requestId === r.id && o.status === "PAID"));
  useEffect(() => {
    if (settled !== false) return;
    const t = setInterval(reload, 4000);
    const onShow = () => document.visibilityState === "visible" && reload();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [settled, reload]);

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
                {r.drawPosition ? <span>{r.drawPosition}</span> : <em>Not drawn</em>}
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
        <Stamp tone="plain">Not this time</Stamp> If a winner ahead of you does not pay, their seats are offered in draw order
        and we will email you.
      </p>
    );
  }
  if (r.status === "UNSUCCESSFUL") {
    return <p><Stamp tone="plain">Unsuccessful</Stamp> Every seat in this round has been paid for. You were not charged.</p>;
  }
  if (r.status === "EXPIRED" || order?.status === "EXPIRED") {
    return <p><Stamp tone="stop">Expired</Stamp> The pay-by time passed, so these seats went to the next request in the draw.</p>;
  }
  if (!order) return <p><Stamp tone="go">You won</Stamp> Preparing your order…</p>;
  if (order.status === "PAID") {
    return (
      <p>
        <Stamp tone="go">{order.totalCents ? "Paid" : "Confirmed"}</Stamp> Your tickets are in <Link to="/tickets">My tickets</Link>.
      </p>
    );
  }
  const left = Date.parse(order.payBy) - now;
  if (left <= 0) return <p><Stamp tone="wait">Time's up</Stamp> The pay-by time has passed.</p>;
  return (
    <div className="pay-row">
      <p><Stamp tone="go">You won</Stamp> Pay within <strong className="num">{countdown(left)}</strong></p>
      <button className="primary" onClick={() => navigate(`/checkout/${order.id}`)}>Pay {money(order.totalCents)}</button>
    </div>
  );
}

export function Checkout({ orderId }: { orderId: string }) {
  const { data: order, error, loading, reload } = useLoad(() => api<Order>(`/api/orders/${orderId}`), [orderId]);
  const [session, setSession] = useState<string>();
  const [state, setState] = useState<{ busy?: boolean; message?: string; charged?: boolean }>({});
  const now = useNow(1000);
  const left = order ? Date.parse(order.payBy) - now : 0;
  // After a successful charge the order service still has to accept it (it refuses late payments),
  // so wait for the order itself to say PAID or EXPIRED.
  const deciding = order?.status === "AWAITING_PAYMENT" && (state.charged || left <= 0);

  useEffect(() => {
    if (order?.status !== "AWAITING_PAYMENT") return;
    api<{ sessionId: string }>(`/api/orders/${orderId}/checkout`, { method: "POST" }).then(
      (s) => setSession(s.sessionId),
      (e: Error) => setState({ message: e.message }),
    );
  }, [order?.status, orderId]);

  useEffect(() => {
    if (!deciding) return;
    const t = setInterval(reload, 1500);
    return () => clearInterval(t);
  }, [deciding, reload]);

  async function pay(outcome: "success" | "declined") {
    setState({ busy: true });
    try {
      const s = await api<{ status: string }>(`/api/payments/sessions/${session}/pay`, { method: "POST", body: { outcome } });
      setState(s.status === "SUCCEEDED" ? { charged: true } : { message: "The card was declined. Nothing was charged; try again." });
      if (s.status === "SUCCEEDED") reload();
    } catch (e) {
      setState({ message: e instanceof ApiError ? e.message : "Payment failed" });
    }
  }

  if (loading && !order) return <Loading what="your order" />;
  if (error || !order) return <Problem message={error ?? "Order not found"} retry={reload} />;
  return (
    <div className="panel narrow checkout">
      <p className="eyebrow">Checkout</p>
      <h1>{order.eventName}</h1>
      <p className="muted">{order.quantity} × {order.ticketTypeName} at {money(order.unitPriceCents)}</p>
      <p className="total"><span>Total</span><strong className="num">{money(order.totalCents)}</strong></p>

      {order.status === "PAID" ? (
        <div className="result result-go" role="status">
          <strong>Paid.</strong> Your tickets are on their way. <Link to="/tickets">Go to My tickets</Link>
        </div>
      ) : order.status === "EXPIRED" ? (
        <Expired sessionId={order.paymentSessionId} />
      ) : deciding ? (
        <p className="muted" role="status">Confirming your payment…</p>
      ) : (
        <>
          <p>Pay within <strong className="num">{countdown(left)}</strong></p>
          <div className="sim-note" role="note">
            <strong>Test checkout.</strong> No card details are taken and no money moves. Choose how the payment should go.
          </div>
          <div className="actions">
            <button className="primary" disabled={!session || state.busy} onClick={() => pay("success")}>Pay successfully</button>
            <button className="quiet" disabled={!session || state.busy} onClick={() => pay("declined")}>Card declined</button>
          </div>
          {!session && !state.message && <p className="muted small" role="status">Opening checkout…</p>}
        </>
      )}
      {state.message && <p className="error" role="alert">{state.message}</p>}
    </div>
  );
}

/** Why an order expired, and what happened to any money: read from the payment itself. */
function Expired({ sessionId }: { sessionId: string | null }) {
  const { data, reload } = useLoad(
    () => (sessionId ? api<{ status: string }>(`/api/payments/sessions/${sessionId}`) : Promise.resolve({ status: "OPEN" })),
    [sessionId],
  );
  const refunding = data?.status === "SUCCEEDED";
  useEffect(() => {
    if (!refunding) return;
    const t = setInterval(reload, 2000);
    return () => clearInterval(t);
  }, [refunding, reload]);
  if (!data) return <Loading what="payment" />;
  const message = {
    OPEN: "The pay-by time passed and nothing was charged. The seats went to the next request in the draw.",
    SUCCEEDED: "Your payment arrived after the pay-by time, so no tickets were issued. A full refund is on its way.",
    REFUNDED: "Your payment arrived after the pay-by time, so no tickets were issued. It has been refunded in full.",
  }[data.status] ?? "The pay-by time has passed.";
  return <Problem message={message} />;
}

// ---- draw audit: replays the draw in the browser from the published data (see replay.ts) ----
const seats = (n: number) => `${n} seat${n === 1 ? "" : "s"}`;

function yourResult(step: Step, steps: Step[]) {
  const { position, entry, type, before, won } = step;
  if (won) return `Yours was number ${position} in the draw. ${seats(before)} of ${type} were left when it came up, enough for your ${entry.quantity}, so you got them.`;
  const later = steps.filter((s) => s.position > position && s.won && s.type === type).map((s) => s.position);
  return `Yours was number ${position} in the draw. Only ${seats(before)} of ${type} ${before === 1 ? "was" : "were"} left when it came up, `
    + `fewer than the ${entry.quantity} you asked for. Requests are all or nothing, so it was passed over.`
    + (later.length ? ` Later requests for fewer seats still fitted (number ${later.join(", ")}).` : "");
}

export function DrawAudit({ roundId }: { roundId: string }) {
  const { data: a, error, loading, reload } = useLoad(() => api<Audit>(`/api/ballot/rounds/${roundId}/audit`), [roundId]);
  const mine = useLoad(() => (keycloak.authenticated ? api<BallotRequest[]>("/api/ballot/requests/mine") : Promise.resolve([])), []);
  const [result, setResult] = useState<Replay>();
  useEffect(() => {
    if (a?.seed) replay(a, localStorage.getItem(commitmentKey(roundId))).then(setResult);
  }, [a]);

  if (loading && !a) return <Loading what="draw audit" />;
  if (error || !a) return <Problem message={error ?? "Round not found"} retry={reload} />;
  const myIds = new Set(mine.data?.map((r) => r.id));
  const mineStep = result?.steps.find((s) => myIds.has(s.entry.requestId));
  const good = result?.problems.length === 0;
  return (
    <>
      <p className="eyebrow">Draw audit</p>
      <h1>{a.round.eventName}</h1>
      <dl className="facts">
        <dt>{a.seed ? "Round closed" : "Round closes"}</dt><dd>{when(a.round.closesAt)}</dd>
        <dt>Requests</dt><dd className="num">{a.round.requestCount}</dd>
        <dt>Seats in the round</dt><dd>{a.stock.map((s) => `${s.seats} ${s.name}`).join(" · ")}</dd>
        <dt>Seed commitment, published before the draw</dt><dd><code className="wrap">{a.round.seedCommitment}</code></dd>
        <dt>Seed, revealed after the draw</dt><dd>{a.seed ? <code className="wrap">{a.seed}</code> : <span className="muted">Revealed when the round closes</span>}</dd>
      </dl>

      {result && (
        <div className={`result ${good ? "result-go" : "result-stop"}`} role="status">
          {good
            ? `Replayed in your browser: the seed matches ${result.sawCommitment ? "the commitment you saw when you entered" : "its commitment"}, all ${result.steps.length} requests are listed, and every position and outcome matches the published results.`
            : result.problems.map((p) => <p key={p}>{p}</p>)}
        </div>
      )}
      {mineStep && (
        <p className="your-result">
          {yourResult(mineStep, result!.steps)}
          {!mineStep.won && mine.data?.some((r) => r.id === mineStep.entry.requestId && r.status !== "WAITLISTED") &&
            " Later, seats a winner did not pay for were offered to you."}
        </p>
      )}

      {result && result.steps.length > 0 && (
        <div className="table-wrap">
          <p className="small muted">Requests in draw order. Each one gets its seats only if all of them are still left.</p>
          <table className="audit">
            <thead>
              <tr>
                <th scope="col" className="num">No.</th><th scope="col" className="id">Request</th><th scope="col">Asked for</th>
                <th scope="col" className="num">Left before</th><th scope="col">Outcome</th><th scope="col" className="num">Left after</th>
              </tr>
            </thead>
            <tbody>
              {result.steps.map((s) => {
                const you = myIds.has(s.entry.requestId);
                return (
                  <tr key={s.entry.requestId} className={[you && "mine", s.mismatch && "mismatch", !s.won && "passed"].filter(Boolean).join(" ") || undefined}>
                    <td className="num">{s.position}</td>
                    <td className="id"><code title={s.entry.requestId}>{s.entry.requestId.slice(0, 8)}</code></td>
                    <td>{s.entry.quantity} × {s.type}{you && <strong className="you"> You</strong>}</td>
                    <td className="num">{s.before}</td>
                    <td>
                      {s.won ? <span className="won">Allocated</span> : "Not enough left"}
                      {s.mismatch && (
                        <span className="small"> · published as no. {s.entry.drawPosition}, {s.entry.result === "ALLOCATED" ? "allocated" : "not allocated"}</span>
                      )}
                    </td>
                    <td className="num">{s.after}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <details className="method">
        <summary>Check it yourself</summary>
        <p>{a.method}</p>
        <p>
          <a href={`/api/ballot/rounds/${roundId}/audit`}>The published data (JSON)</a> lists request IDs, never who made them.
        </p>
        <p className="muted small">
          The commitment proves the seed was not changed after requests came in. It does not stop the operator, who holds the
          key the seed is made from, from knowing the seed in advance.
        </p>
      </details>
    </>
  );
}
