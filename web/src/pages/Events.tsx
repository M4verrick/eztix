import { useState, type FormEvent } from "react";
import { api, ApiError, money, period, when, type EventT, type Round } from "../api";
import { keycloak, login } from "../auth";
import { countdown, Empty, Link, Loading, navigate, Problem, Stamp, useLoad, useNow } from "../ui";
import { Poster } from "../Poster";
import { commitmentKey } from "../replay";

function roundState(r: Round, now: number) {
  if (now < Date.parse(r.opensAt)) return "upcoming" as const;
  if (now < Date.parse(r.closesAt)) return "open" as const;
  return "closed" as const;
}

/** Events with an open round first, then upcoming rounds, then the rest; by date within each. */
function byStatus(events: EventT[], now: number) {
  const rank = (e: EventT) => {
    const states = e.rounds.map((r) => roundState(r, now));
    return states.includes("open") ? 0 : states.includes("upcoming") ? 1 : 2;
  };
  return [...events].sort((a, b) => rank(a) - rank(b));
}

export function EventList() {
  const { data, error, loading, reload } = useLoad(() => api<EventT[]>("/api/catalogue/events"), []);
  const now = useNow(1000);
  return (
    <>
      <section className="intro">
        <h1>No queues. No refresh wars.</h1>
        <p>Request while a sales round is open. When it closes, a draw anyone can check decides who gets the seats.</p>
      </section>
      <h2 className="section-title">On sale</h2>
      {loading && !data && <Loading what="events" />}
      {error && <Problem message={error} retry={reload} />}
      {data && data.length === 0 && <Empty>No events yet. Organisers can add one from the Organiser page.</Empty>}
      <ul className="board">
        {data && byStatus(data, now).map((e) => {
          const open = e.rounds.find((r) => roundState(r, now) === "open");
          const next = e.rounds.find((r) => roundState(r, now) === "upcoming");
          const from = e.ticketTypes.length ? Math.min(...e.ticketTypes.map((t) => t.priceCents)) : null;
          return (
            <li key={e.id}>
              <Link to={`/events/${e.id}`} className="board-row">
                <span className="board-date">
                  <span>{new Date(e.startsAt).toLocaleDateString("en-SG", { day: "numeric" })}</span>
                  <small>{new Date(e.startsAt).toLocaleDateString("en-SG", { month: "short" })}</small>
                </span>
                <Poster name={e.name} />
                <span className="board-main">
                  <strong>{e.name}</strong>
                  <span className="muted">{e.venue}</span>
                </span>
                <span className="board-side">
                  {open ? (
                    <Stamp tone="go">Requests open · {countdown(Date.parse(open.closesAt) - now)}</Stamp>
                  ) : next ? (
                    <Stamp tone="wait">Opens {when(next.opensAt)}</Stamp>
                  ) : (
                    <Stamp tone="plain">No open round</Stamp>
                  )}
                  {from !== null && <span className="muted small">{from === 0 && e.ticketTypes.every((t) => !t.priceCents) ? "Free" : `from ${money(from)}`}</span>}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      <h2 className="section-title">How it works</h2>
      <ol className="steps">
        <li><strong>Request</strong><span>One request per account per round, any time before it closes. Being first gives no advantage.</span></li>
        <li><strong>Draw</strong><span>A random draw sets the order. Its seed is published afterwards, so anyone can replay it.</span></li>
        <li><strong>Pay</strong><span>Winners get a set time to pay. Unpaid seats go to the next request in the draw.</span></li>
        <li><strong>Enter</strong><span>Entry codes expire after 30 seconds. Only the first valid scan admits the ticket.</span></li>
      </ol>
    </>
  );
}

export function EventDetail({ id }: { id: string }) {
  const { data: e, error, loading, reload } = useLoad(() => api<EventT>(`/api/catalogue/events/${id}`), [id]);
  const now = useNow(1000);
  if (loading && !e) return <Loading what="event" />;
  if (error || !e) return <Problem message={error ?? "Event not found"} retry={reload} />;
  return (
    <article className="event">
      <header className="event-head">
        <Poster name={e.name} />
        <div>
          <p className="eyebrow">{when(e.startsAt)} · {e.venue}</p>
          <h1>{e.name}</h1>
          {e.description && <p className="lede">{e.description}</p>}
        </div>
      </header>

      <h2 className="section-title">Prices</h2>
      <table className="prices">
        <tbody>
          {e.ticketTypes.map((t) => (
            <tr key={t.id}>
              <th scope="row">{t.name}</th>
              <td className="num">{money(t.priceCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2 className="section-title">Sales rounds</h2>
      {e.rounds.length === 0 && <Empty>No sales round scheduled yet.</Empty>}
      {e.rounds.map((r) => {
        const state = roundState(r, now);
        return (
          <section key={r.id} className="panel round">
            <div className="round-head">
              <div>
                <strong>{period(r.opensAt, r.closesAt)}</strong>
                <p className="muted small">
                  Winners get {Math.round(r.paymentWindowSeconds / 60) || "<1"} min to pay. Up to 4 tickets, one request per account.
                </p>
              </div>
              {state === "open" && <Stamp tone="go">Closes in {countdown(Date.parse(r.closesAt) - now)}</Stamp>}
              {state === "upcoming" && <Stamp tone="wait">Opens in {countdown(Date.parse(r.opensAt) - now)}</Stamp>}
              {state === "closed" && <Stamp tone="plain">Closed</Stamp>}
            </div>
            {state === "open" && <RequestForm event={e} round={r} />}
            {state === "closed" && <Link to={`/audit/${r.id}`}>See and check the draw →</Link>}
          </section>
        );
      })}
    </article>
  );
}

function RequestForm({ event, round }: { event: EventT; round: Round }) {
  const types = round.allocations
    .map((a) => event.ticketTypes.find((t) => t.id === a.ticketTypeId))
    .filter((t) => t !== undefined);
  const [typeId, setTypeId] = useState(types[0]?.id ?? "");
  const [qty, setQty] = useState(2);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const price = types.find((t) => t.id === typeId)?.priceCents ?? 0;

  if (!keycloak.authenticated) {
    return (
      <div className="request-cta">
        <p>Sign in to put in your request. It does not matter when you do it before the round closes.</p>
        <button className="primary" onClick={login}>Sign in to request</button>
      </div>
    );
  }

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      // Remember the draw commitment as it was when you entered, so the audit can show it never changed.
      const { seedCommitment } = await api<{ seedCommitment: string }>(`/api/ballot/rounds/${round.id}`);
      await api(`/api/ballot/rounds/${round.id}/requests`, { method: "POST", body: { ticketTypeId: typeId, quantity: qty } });
      localStorage.setItem(commitmentKey(round.id), seedCommitment);
      navigate("/requests");
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not send your request");
      setBusy(false);
    }
  }

  return (
    <form className="request-form" onSubmit={submit}>
      <label>
        Ticket type
        <select value={typeId} onChange={(e) => setTypeId(e.target.value)} required>
          {types.map((t) => (
            <option key={t.id} value={t.id}>{t.name} · {money(t.priceCents)}</option>
          ))}
        </select>
      </label>
      <label>
        How many
        <select value={qty} onChange={(e) => setQty(Number(e.target.value))}>
          {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <div className="request-total">
        <span className="muted small">If you win</span>
        <strong className="num">{money(price * qty)}</strong>
      </div>
      <button className="primary" disabled={busy || !typeId}>{busy ? "Sending…" : "Put in my request"}</button>
      <p className="muted small full">All or nothing: you get all {qty} together, or none. You only pay if you win.</p>
      {error && <p className="error full" role="alert">{error}</p>}
    </form>
  );
}
