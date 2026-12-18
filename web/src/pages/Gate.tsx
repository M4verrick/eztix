import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError, when, type EventT, type ScanResult } from "../api";
import { Loading, Problem, useLoad } from "../ui";

// What each result means for the person at the gate.
const VERDICT: Record<string, { tone: "go" | "stop" | "wait"; title: string; help: string }> = {
  ADMITTED: { tone: "go", title: "Admit", help: "Genuine ticket, first use. Let them in." },
  ALREADY_USED: { tone: "stop", title: "Already used", help: "This ticket was already scanned in." },
  EXPIRED_CODE: { tone: "wait", title: "Code expired", help: "Probably a screenshot. Ask them to open the live code in the app." },
  WRONG_EVENT: { tone: "stop", title: "Wrong event", help: "This ticket is for a different event." },
  TRANSFERRED: { tone: "stop", title: "Transferred away", help: "This code belongs to an old owner. The ticket now belongs to someone else." },
  INVALID: { tone: "stop", title: "Not genuine", help: "The signature does not check out. Do not admit." },
  TRANSFER_PENDING: { tone: "wait", title: "Just transferred", help: "This ticket changed hands moments ago. Wait a few seconds and scan again." },
  UNKNOWN_TICKET: { tone: "wait", title: "Not recognised yet", help: "Signed correctly but not synced to the gate. Send to the help desk." },
};

/**
 * Opens the camera and reports QR codes, if the browser has BarcodeDetector. After a scan it
 * waits for the code to leave the frame, so a ticket held in front of the camera is read once.
 */
function Camera({ onCode }: { onCode: (code: string) => Promise<void> }) {
  const video = useRef<HTMLVideoElement>(null);
  const handler = useRef(onCode);
  handler.current = onCode;
  const [error, setError] = useState<string>();
  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const Detector = (window as unknown as { BarcodeDetector: new (o: object) => { detect(v: HTMLVideoElement): Promise<{ rawValue: string }[]> } }).BarcodeDetector;
    const detector = new Detector({ formats: ["qr_code"] });
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .then((s) => {
        stream = s;
        video.current!.srcObject = s;
        return video.current!.play();
      })
      .then(() => {
        let ready = true, emptyFrames = 0, busy = false;
        timer = setInterval(async () => {
          if (busy) return;
          const code = (await detector.detect(video.current!).catch(() => []))[0]?.rawValue;
          if (!code) {
            if (++emptyFrames >= 3) ready = true;
            return;
          }
          emptyFrames = 0;
          if (!ready) return;
          ready = false;
          busy = true;
          await handler.current(code).finally(() => (busy = false));
        }, 300);
      })
      .catch(() => setError("Camera not available. Paste the code instead."));
    return () => {
      clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);
  return error ? <p className="error">{error}</p> : <video ref={video} className="camera" muted playsInline aria-label="Camera preview" />;
}

export function GateScanner() {
  const events = useLoad(() => api<EventT[]>("/api/catalogue/events"), []);
  const [eventId, setEventId] = useState("");
  const [gate, setGate] = useState("North gate");
  const [code, setCode] = useState("");
  const [camera, setCamera] = useState(false);
  const [result, setResult] = useState<ScanResult & { error?: string }>();
  const [busy, setBusy] = useState(false);
  const hasDetector = "BarcodeDetector" in window;

  useEffect(() => {
    if (!eventId && events.data?.length) setEventId(events.data[0].id);
  }, [events.data, eventId]);

  async function scan(value: string) {
    setBusy(true);
    try {
      setResult(await api<ScanResult>("/api/verify/scan", { method: "POST", body: { code: value.trim(), eventId, gate } }));
      setCode("");
    } catch (e) {
      setResult({ result: "ERROR", error: e instanceof ApiError ? e.message : "Scan failed" });
    } finally {
      setBusy(false);
    }
  }

  if (events.loading && !events.data) return <Loading what="events" />;
  if (events.error) return <Problem message={events.error} retry={events.reload} />;
  const v = result && VERDICT[result.result];
  return (
    <div className="gate">
      <h1>Gate scanner</h1>
      <div className="gate-setup">
        <label>
          Admitting for
          <select value={eventId} onChange={(e) => setEventId(e.target.value)}>
            {events.data!.map((e) => <option key={e.id} value={e.id}>{new Date(e.startsAt).toLocaleString("en-SG", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })} · {e.name}</option>)}
          </select>
        </label>
        <label>
          Gate
          <input value={gate} onChange={(e) => setGate(e.target.value)} maxLength={40} required />
        </label>
      </div>

      <div aria-live="assertive">
        {result && (
          <div className={`verdict verdict-${v?.tone ?? "stop"}`} role="status">
            <strong>{v?.title ?? "Scan failed"}</strong>
            <p>{v?.help ?? result.error}</p>
            {result.result === "ALREADY_USED" && result.admittedAt && <p>First admitted {when(result.admittedAt)} at {result.gate}.</p>}
            {result.ticketId && <p className="small">Ticket <code>{result.ticketId.slice(0, 8)}</code></p>}
          </div>
        )}
      </div>

      {hasDetector && (
        <div className="actions">
          <button className="quiet" onClick={() => setCamera(!camera)}>{camera ? "Stop camera" : "Scan with camera"}</button>
        </div>
      )}
      {camera && <Camera onCode={scan} />}

      <form onSubmit={(e: FormEvent) => { e.preventDefault(); scan(code); }} className="paste">
        <label className="full">
          Or paste a code
          <textarea value={code} onChange={(e) => setCode(e.target.value)} rows={3} placeholder="EZT1.…" required />
        </label>
        <button className="primary" disabled={busy || !eventId}>{busy ? "Checking…" : "Scan"}</button>
      </form>
    </div>
  );
}

export function CheckTicket() {
  const [code, setCode] = useState("");
  const [res, setRes] = useState<{ genuine: boolean; result: string; eventName: string } | { error: string }>();
  async function check(e: FormEvent) {
    e.preventDefault();
    try {
      setRes(await api("/api/verify/check", { method: "POST", body: { code: code.trim() } }));
    } catch (err) {
      setRes({ error: err instanceof ApiError ? err.message : "Check failed" });
    }
  }
  const explain: Record<string, string> = {
    VALID: "Genuine and unused. This does not admit it; only the gate can.",
    ALREADY_USED: "This ticket has already been used to enter.",
    EXPIRED_CODE: "Entry codes expire after 30 seconds, so an old screenshot or photo cannot be checked. Ask the owner to transfer the ticket to you instead.",
    TRANSFERRED: "This code is from an old owner. The ticket has since been transferred to someone else.",
    TRANSFER_PENDING: "This ticket was transferred moments ago. Check again in a few seconds.",
    INVALID: "Not a genuine EZTix code.",
    UNKNOWN_TICKET: "Signed by EZTix but not recognised yet. Try again in a minute.",
  };
  return (
    <div className="panel narrow">
      <h1>Is this ticket real?</h1>
      <p className="muted">
        Paste an entry code to check it is genuine. The check never admits the ticket and shows no personal details.
        The safest way to receive a ticket is an official transfer link: then it is yours, with your own live code.
      </p>
      <form onSubmit={check} className="paste">
        <label className="full">
          Entry code
          <textarea value={code} onChange={(e) => setCode(e.target.value)} rows={3} placeholder="EZT1.…" required />
        </label>
        <button className="primary">Check</button>
      </form>
      {res && "error" in res && <Problem message={res.error} />}
      {res && "result" in res && (
        <div className={`verdict verdict-${res.genuine ? "go" : res.result === "EXPIRED_CODE" ? "wait" : "stop"}`} role="status">
          <strong>{res.genuine ? "Genuine" : res.result.replaceAll("_", " ").toLowerCase()}</strong>
          {res.eventName && <p>{res.eventName}</p>}
          <p>{explain[res.result] ?? res.result}</p>
        </div>
      )}
    </div>
  );
}
