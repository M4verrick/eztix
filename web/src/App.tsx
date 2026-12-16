import { hasRole, keycloak, login, logout } from "./auth";
import { CheckTicket, GateScanner } from "./pages/Gate";
import { EventDetail, EventList } from "./pages/Events";
import { Organiser } from "./pages/Organiser";
import { Checkout, DrawAudit, MyRequests } from "./pages/Requests";
import { Claim, MyTickets } from "./pages/Tickets";
import { Link, SignedIn, usePath } from "./ui";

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
  const name = keycloak.tokenParsed?.preferred_username as string | undefined;
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="masthead">
        <Link to="/" className="brand">EZ<span>Tix</span></Link>
        <nav aria-label="Main">
          <Link to="/">Events</Link>
          {keycloak.authenticated && <Link to="/requests">My requests</Link>}
          {keycloak.authenticated && <Link to="/tickets">My tickets</Link>}
          <Link to="/check">Check a ticket</Link>
          {hasRole("gate") && <Link to="/gate">Gate</Link>}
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
        EZTix demo · payments are simulated · emails go to a local test inbox
      </footer>
    </>
  );
}
