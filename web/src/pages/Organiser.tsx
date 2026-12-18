import { useState, type FormEvent } from "react";
import { api, ApiError, money, period, when, type EventT } from "../api";
import { Empty, Link, Loading, Problem, useLoad } from "../ui";

/** datetime-local value for "now + minutes", in the browser's local time. */
function localInput(minutesFromNow: number) {
  const d = new Date(Date.now() + minutesFromNow * 60_000);
  d.setSeconds(0, 0);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
const iso = (local: string) => new Date(local).toISOString();

function useSubmit(after: () => void) {
  const [state, setState] = useState<{ busy?: boolean; error?: string }>({});
  async function run(fn: () => Promise<unknown>) {
    setState({ busy: true });
    try {
      await fn();
      setState({});
      after();
    } catch (e) {
      setState({ error: e instanceof ApiError ? e.message : "Something went wrong" });
    }
  }
  return { ...state, run };
}

const allocated = (e: EventT, typeId: string) =>
  e.rounds.flatMap((r) => r.allocations).filter((a) => a.ticketTypeId === typeId).reduce((n, a) => n + a.quantity, 0);

export function Organiser() {
  const { data, error, loading, reload } = useLoad(() => api<EventT[]>("/api/catalogue/organiser/events"), []);
  return (
    <>
      <h1>Organiser</h1>
      <NewEvent onDone={reload} />
      <h2 className="section-title">Your events</h2>
      {loading && !data && <Loading what="your events" />}
      {error && <Problem message={error} retry={reload} />}
      {data?.length === 0 && <Empty>You have not created an event yet.</Empty>}
      {data?.map((e) => (
        <section key={e.id} className="panel">
          <p className="eyebrow">{when(e.startsAt)} · {e.venue}</p>
          <h2><Link to={`/events/${e.id}`}>{e.name}</Link></h2>
          {e.ticketTypes.length > 0 && (
            <div className="table-wrap"><table className="prices stock">
              <thead>
                <tr><th scope="col">Type</th><th scope="col" className="num">Price</th><th scope="col" className="num">Seats</th><th scope="col" className="num">In rounds</th><th scope="col" className="num">Left</th></tr>
              </thead>
              <tbody>
                {e.ticketTypes.map((t) => (
                  <tr key={t.id}>
                    <th scope="row">{t.name}</th><td className="num">{money(t.priceCents)}</td><td className="num">{t.quantity}</td>
                    <td className="num">{allocated(e, t.id)}</td><td className="num">{t.quantity - allocated(e, t.id)}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
          <NewTicketType eventId={e.id} onDone={reload} />
          {e.rounds.map((r) => (
            <p key={r.id} className="small">Round {period(r.opensAt, r.closesAt)} · <Link to={`/audit/${r.id}`}>audit</Link></p>
          ))}
          {e.ticketTypes.some((t) => t.quantity > allocated(e, t.id)) ? (
            <NewRound event={e} onDone={reload} />
          ) : (
            e.ticketTypes.length > 0 && <p className="muted small">Every seat is already in a sales round. Add a ticket type to sell more.</p>
          )}
        </section>
      ))}
    </>
  );
}

function NewEvent({ onDone }: { onDone: () => void }) {
  const s = useSubmit(onDone);
  const [f, setF] = useState({ name: "", venue: "", startsAt: localInput(60 * 24 * 30), description: "" });
  return (
    <details className="panel">
      <summary>Create an event</summary>
      <form
        className="grid-form"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          s.run(() => api("/api/catalogue/events", { method: "POST", body: { ...f, startsAt: iso(f.startsAt) } }));
        }}
      >
        <label>Name<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required maxLength={120} /></label>
        <label>Venue<input value={f.venue} onChange={(e) => setF({ ...f, venue: e.target.value })} required maxLength={120} /></label>
        <label>Starts<input type="datetime-local" value={f.startsAt} onChange={(e) => setF({ ...f, startsAt: e.target.value })} required /></label>
        <label className="full">Description<textarea value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} rows={2} maxLength={2000} /></label>
        <button className="primary" disabled={s.busy}>Create event</button>
        {s.error && <p className="error full" role="alert">{s.error}</p>}
      </form>
    </details>
  );
}

function NewTicketType({ eventId, onDone }: { eventId: string; onDone: () => void }) {
  const s = useSubmit(onDone);
  const [f, setF] = useState({ name: "", price: "50.00", quantity: 100 });
  return (
    <details className="tool">
      <summary>Add a ticket type</summary>
      <form
        className="grid-form"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          const priceCents = Math.round(Number(f.price) * 100);
          s.run(() => api(`/api/catalogue/events/${eventId}/ticket-types`, { method: "POST", body: { name: f.name, priceCents, quantity: f.quantity } }));
        }}
      >
        <label>Name<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required maxLength={60} /></label>
        <label>Price (SGD)<input inputMode="decimal" pattern="\d+(\.\d{1,2})?" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} required /></label>
        <label>Seats<input type="number" min={1} max={100000} value={f.quantity} onChange={(e) => setF({ ...f, quantity: Number(e.target.value) })} required /></label>
        <button className="primary" disabled={s.busy}>Add</button>
        {s.error && <p className="error full" role="alert">{s.error}</p>}
      </form>
    </details>
  );
}

function NewRound({ event, onDone }: { event: EventT; onDone: () => void }) {
  const s = useSubmit(onDone);
  const [opensAt, setOpens] = useState(localInput(0));
  const [closesAt, setCloses] = useState(localInput(60));
  const [minutes, setMinutes] = useState(30);
  const [alloc, setAlloc] = useState<Record<string, number>>({});
  return (
    <details className="tool">
      <summary>Schedule a sales round</summary>
      <form
        className="grid-form"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          const allocations = Object.entries(alloc).filter(([, q]) => q > 0).map(([ticketTypeId, quantity]) => ({ ticketTypeId, quantity }));
          s.run(() => api(`/api/catalogue/events/${event.id}/rounds`, {
            method: "POST",
            body: { opensAt: iso(opensAt), closesAt: iso(closesAt), paymentWindowSeconds: minutes * 60, allocations },
          }));
        }}
      >
        <label>Opens<input type="datetime-local" value={opensAt} onChange={(e) => setOpens(e.target.value)} required /></label>
        <label>Closes<input type="datetime-local" value={closesAt} onChange={(e) => setCloses(e.target.value)} required /></label>
        <label>Minutes to pay<input type="number" min={1} max={10080} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} required /></label>
        {event.ticketTypes.map((t) => {
          const left = t.quantity - allocated(event, t.id);
          return (
            <label key={t.id}>
              {t.name} seats ({left} left)
              <input type="number" min={0} max={left} disabled={left === 0} value={alloc[t.id] ?? 0} onChange={(e) => setAlloc({ ...alloc, [t.id]: Number(e.target.value) })} />
            </label>
          );
        })}
        <button className="primary" disabled={s.busy}>Schedule round</button>
        {s.error && <p className="error full" role="alert">{s.error}</p>}
      </form>
    </details>
  );
}
