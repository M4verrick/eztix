import { hasRole, keycloak, login, logout } from "./auth";
import { CheckTicket, GateScanner } from "./pages/Gate";
import { EventDetail, EventList } from "./pages/Events";
import { Organiser } from "./pages/Organiser";
import { Checkout, DrawAudit, MyRequests } from "./pages/Requests";
import { Claim, MyTickets } from "./pages/Tickets";
import { Link, SignedIn, usePath } from "./ui";
import { useEffect } from "react";

const TITLES: Record<string, string> = {
  events: "Event", audit: "Draw audit", check: "Check a ticket", requests: "My requests", checkout: "Checkout",
  tickets: "My tickets", claim: "Claim a ticket", gate: "Gate scanner", organiser: "Organiser",
};

function route(path: string) {
  const [, a, b] = path.split("/");
  switch (a) {
    case "": return <EventList />;
    case "events": return <EventDetail id={b} />;
    case "audit": return <DrawAudit roundId={b} />;
    case "check": return <CheckTicket />;
    case "requests": return <SignedIn><MyRequests /></SignedIn>;
    case "checkout": return <SignedIn><Checkout orderId={b} /></SignedIn>;
    case "tickets": return <SignedIn><MyTickets /></SignedIn>;
    case "claim": return <SignedIn><Claim token={b} /></SignedIn>;
    case "gate": return <SignedIn role="gate"><GateScanner /></SignedIn>;
    case "organiser": return <SignedIn role="organiser"><Organiser /></SignedIn>;
    default: return <p>Page not found. <Link to="/">Back to events</Link></p>;
  }
}

export function App() {
  const path = usePath();
  useEffect(() => {
    const title = TITLES[path.split("/")[1]];
    document.title = title ? `${title} · EZTix` : "EZTix";
  }, [path]);
  const buyer = keycloak.authenticated && !hasRole("gate");
  const name = keycloak.tokenParsed?.preferred_username as string | undefined;
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="masthead">
        <Link to="/" className="brand">EZ<span>Tix</span></Link>
        <nav aria-label="Main">
          {hasRole("gate") && <Link to="/gate">Gate</Link>}
          <Link to="/">Events</Link>
          {buyer && <Link to="/requests"><span className="wide">My </span>requests</Link>}
          {buyer && <Link to="/tickets"><span className="wide">My </span>tickets</Link>}
          <Link to="/check">Check a ticket</Link>
          {hasRole("organiser") && <Link to="/organiser">Organiser</Link>}
        </nav>
        <div className="account">
          {keycloak.authenticated ? (
            <>
              <span className="muted small">{name}</span>
              <button className="quiet" onClick={logout}>Sign out</button>
            </>
          ) : (
            <button className="primary" onClick={login}>Sign in</button>
          )}
        </div>
      </header>
      <main id="main">{route(path)}</main>
      <footer className="footer muted small">
        EZTix demo · test payments only · emails go to a test inbox
      </footer>
    </>
  );
}
