import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { api, ApiError, when, type Ticket } from "../api";
import { Empty, Link, Loading, navigate, Problem, Stamp, useLoad, useNow } from "../ui";
import { Poster } from "../Poster";

export function MyTickets() {
  const { data, error, loading, reload } = useLoad(() => api<Ticket[]>("/api/tickets"), []);
  const [open, setOpen] = useState<string>();
  if (loading && !data) return <Loading what="your tickets" />;
  if (error) return <Problem message={error} retry={reload} />;
  return (
    <>
      <h1>My tickets</h1>
      {data!.length === 0 && (
        <Empty>
          No tickets yet. Once you pay for a winning request they appear here within a few seconds.{" "}
          <button className="quiet" onClick={reload}>Refresh</button>
        </Empty>
      )}
      <ul className="stubs">
        {[...data!].sort((a, b) => a.status.localeCompare(b.status)).map((t) => (
          <li key={t.id} className={`stub ticket ${t.status === "USED" ? "used" : ""}`}>
            <Poster name={t.eventName} />
            <div className="stub-body">
              <p className="eyebrow">{when(t.eventStartsAt)} · {t.venue}</p>
              <h2>{t.eventName}</h2>
              <p className="muted">{t.ticketTypeName} · ticket <code>{t.id.slice(0, 8)}</code></p>
              {t.status === "USED" ? (
                <p><Stamp tone="plain">Used</Stamp> Admitted {t.usedAt ? when(t.usedAt) : ""}</p>
              ) : open === t.id ? (
                <LiveCode ticket={t} onClose={() => setOpen(undefined)} />
              ) : (
                <div className="actions">
                  <button className="primary" onClick={() => setOpen(t.id)}>Show entry code</button>
                  <Transfer ticket={t} onDone={reload} />
                </div>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Fetches a fresh signed code every 20 s; each one expires 30 s after it is made. */
function LiveCode({ ticket, onClose }: { ticket: Ticket; onClose: () => void }) {
  const [code, setCode] = useState<{ code: string; expiresAt: string; img: string }>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const now = useNow(250);
  useEffect(() => {
    let stop = false;
    async function refresh() {
      try {
        const c = await api<{ code: string; expiresAt: string }>(`/api/tickets/${ticket.id}/code`, { method: "POST" });
        const img = await QRCode.toDataURL(c.code, { errorCorrectionLevel: "M", margin: 1, width: 260 });
        if (!stop) {
          setCode({ ...c, img });
          setError(undefined);
        }
      } catch (e) {
        if (!stop) setError(e instanceof ApiError ? e.message : "Could not load the code");
      }
    }
    refresh();
    const t = setInterval(refresh, 20_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [ticket.id, attempt]);

  const left = code ? Date.parse(code.expiresAt) - now : 0;
  return (
    <div className="live-code">
      {left > 0 ? (
        <>
          <img src={code!.img} alt="Entry QR code. Show this at the gate." width={260} height={260} />
          <div className="drain" aria-hidden="true"><span style={{ transform: `scaleX(${left / 30000})` }} /></div>
          <p className="small muted">Live code · refreshes by itself · valid {Math.ceil(left / 1000)} s</p>
          <details>
            <summary className="small">Copy code as text</summary>
            <textarea readOnly rows={3} value={code!.code} onFocus={(e) => e.currentTarget.select()} aria-label="Entry code text" />
          </details>
        </>
      ) : (
        !error && <p className="muted" role="status">Making a fresh code…</p>
      )}
      {error && <Problem message={error} retry={() => setAttempt((n) => n + 1)} />}
      <button className="quiet" onClick={onClose}>Hide code</button>
    </div>
  );
}

function Transfer({ ticket, onDone }: { ticket: Ticket; onDone: () => void }) {
  const [link, setLink] = useState<string>();
  const [error, setError] = useState<string>();
  const [asking, setAsking] = useState(false);
  async function start() {
    setAsking(false);
    try {
      const r = await api<{ claimPath: string }>(`/api/tickets/${ticket.id}/transfer`, { method: "POST" });
      setLink(location.origin + r.claimPath);
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not create the link");
    }
  }
  if (link) {
    return (
      <div className="transfer-link">
        <label className="full">
          One-time transfer link (valid 48 h; making a new one cancels this)
          <input readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
        </label>
        <button className="quiet" onClick={() => navigator.clipboard.writeText(link)}>Copy link</button>
      </div>
    );
  }
  if (asking) {
    return (
      <div className="ask" role="group" aria-label="Confirm transfer">
        <p>Whoever claims the link gets this ticket. Your codes stop working at the gate a few seconds later.</p>
        <div className="actions">
          <button className="primary" autoFocus onClick={start}>Create the link</button>
          <button className="quiet" onClick={() => setAsking(false)}>Keep my ticket</button>
        </div>
      </div>
    );
  }
  return (
    <>
      <button className="quiet" onClick={() => setAsking(true)}>{ticket.transferPending ? "New transfer link" : "Transfer"}</button>
      {ticket.transferPending && <span className="muted small">A transfer link is waiting to be claimed.</span>}
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}

type ClaimPreview = { eventName: string; venue: string; eventStartsAt: string; ticketTypeName: string; claimable: boolean; yoursAlready: boolean };

export function Claim({ token }: { token: string }) {
  const { data: p, error, loading, reload } = useLoad(() => api<ClaimPreview>(`/api/claims/${token}`), [token]);
  const [state, setState] = useState<{ busy?: boolean; error?: string }>({});
  async function claim() {
    setState({ busy: true });
    try {
      await api(`/api/claims/${token}`, { method: "POST" });
      navigate("/tickets");
    } catch (e) {
      setState({ error: e instanceof ApiError ? e.message : "Could not claim the ticket" });
    }
  }
  if (loading && !p) return <Loading what="transfer" />;
  if (error || !p) return <Problem message={error ?? "Transfer link not found"} retry={reload} />;
  return (
    <div className="panel narrow">
      <p className="eyebrow">Ticket transfer</p>
      <h1>{p.eventName}</h1>
      <p className="muted">{p.ticketTypeName} · {when(p.eventStartsAt)} · {p.venue}</p>
      {p.yoursAlready ? (
        <p>This ticket is already yours. Send the link to the person you want to give it to.</p>
      ) : p.claimable ? (
        <>
          <p>Claiming moves the ticket into your wallet with a new code. Within a few seconds the sender's old codes, and any screenshots of them, stop working at the gate.</p>
          <button className="primary" disabled={state.busy} onClick={claim}>Claim this ticket</button>
        </>
      ) : (
        <Problem message="This link has expired or was already used. Ask the sender for a new one." />
      )}
      {state.error && <p className="error" role="alert">{state.error}</p>}
      <p className="small"><Link to="/check">How do I know a ticket is real?</Link></p>
    </div>
  );
}
