// Small shared pieces: a tiny router, a data-loading hook, and a few display components.
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { keycloak, login } from "./auth";

// ---- router (history API; no library needed for a dozen routes) ----
export function navigate(to: string) {
  history.pushState(null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
  window.scrollTo(0, 0);
}

const subscribe = (cb: () => void) => {
  addEventListener("popstate", cb);
  return () => removeEventListener("popstate", cb);
};
export const usePath = () => useSyncExternalStore(subscribe, () => location.pathname);

export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  return (
    <a
      href={to}
      className={className}
      aria-current={location.pathname === to ? "page" : undefined}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        navigate(to);
      }}
    >
      {children}
    </a>
  );
}

// ---- data loading with loading / error states ----
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  const run = useCallback(load, deps);
  const reload = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    run().then(
      (data) => setState({ data, loading: false }),
      (e: Error) => setState({ error: e.message, loading: false }),
    );
  }, [run]);
  useEffect(reload, [reload]);
  return { ...state, reload };
}

/** Re-renders every `ms` so countdowns tick. */
export function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function countdown(msLeft: number) {
  if (msLeft <= 0) return "0:00";
  const s = Math.floor(msLeft / 1000);
  if (s >= 86_400) return `${Math.floor(s / 86_400)} d ${Math.floor((s % 86_400) / 3600)} h`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

// ---- display ----
export function Loading({ what }: { what: string }) {
  return <p className="muted" role="status">Loading {what}…</p>;
}

export function Problem({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="problem" role="alert">
      <p>{message}</p>
      {retry && <button className="quiet" onClick={retry}>Try again</button>}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

/** A stamp-style status mark. tone picks the ink colour. */
export function Stamp({ tone, children }: { tone: "go" | "wait" | "stop" | "plain"; children: ReactNode }) {
  return <span className={`stamp stamp-${tone}`}>{children}</span>;
}

/** Wraps pages that need a signed-in user (and optionally a role). */
export function SignedIn({ role, children }: { role?: string; children: ReactNode }) {
  if (!keycloak.authenticated) {
    return (
      <div className="panel narrow">
        <h1>Sign in to continue</h1>
        <p className="muted">This page shows your own requests and tickets, so we need to know who you are.</p>
        <button className="primary" onClick={login}>Sign in</button>
      </div>
    );
  }
  if (role && !keycloak.hasRealmRole(role)) {
    return <Problem message={`This page is for ${role} accounts only.`} />;
  }
  return <>{children}</>;
}
