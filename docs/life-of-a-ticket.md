# The life of a ticket

1. **An organiser schedules a round.** `POST /api/catalogue/events/{id}/rounds` checks the organiser owns the event and that rounds never allocate more seats than the ticket type has. It locks the ticket types first and counts existing allocations in a second statement, because a statement that waited for the lock would still count from its old snapshot. In the same transaction it writes a `round.scheduled` event with a full snapshot (names, prices, seats, times) into the outbox. File: `java/catalogue/src/main/java/dev/eztix/catalogue/CatalogueController.java`.
2. **The ballot copies the round.** It stores the snapshot and its own stock, and computes the seed commitment: `seed = HMAC-SHA256(server key, roundId)`, `commitment = SHA-256(seed)`. The commitment is public from now on. File: `java/ballot/.../BallotEngine.java` (`onRoundScheduled`).
3. **A buyer requests.** `POST /api/ballot/rounds/{id}/requests`: the round must be open, quantity 1 to 4, and a `UNIQUE (round_id, customer_sub)` constraint means one request per account per round, whatever the timing. The round row is read `FOR SHARE`, so a request cannot slip in after the draw has read the requests (the draw holds `FOR UPDATE`). File: `BallotController.java`.
4. **The round closes and the draw runs.** A job every second claims a closed round with `FOR UPDATE SKIP LOCKED` (two replicas never draw the same round), sorts requests by `HMAC-SHA256(seed, requestId)`, and walks that order allocating each request that fits in full. Stock has `CHECK (remaining >= 0)`, so the database itself refuses to oversell. Winners get `request.allocated` with a pay-by time; others `request.unsuccessful`. Files: `Draw.java` (pure functions, unit tested in `DrawTest.java`), `BallotEngine.drawOne`.
5. **The order service creates an order** from `request.allocated` (`UNIQUE (request_id)`, so a redelivered event cannot make two). A free order is marked paid straight away. File: `java/order/.../OrderEngine.java`.
6. **The buyer pays.** `POST /api/orders/{id}/checkout` forwards the buyer's token to the payment service, which creates one session per order (`order_id UNIQUE`). The buyer picks a simulated outcome; success writes `payment.succeeded`. File: `go/cmd/payment/main.go`.
7. **The order is marked paid** if it is still awaiting payment, before its deadline, and the amount matches. Otherwise it publishes `order.payment_rejected` and the payment service refunds. An expiry job turns overdue orders into `order.expired`; the ballot returns the seats and offers them to the next waitlisted requests in draw order. The ballot also hears `order.paid`; once no offer in a round is still unpaid, the remaining waitlist is marked unsuccessful.
8. **Tickets are issued** from `order.paid`, one row per seat with `UNIQUE (order_id, seq)`. `ticket.issued` goes to the verify and notify services. File: `go/cmd/ticket/main.go`.
9. **The buyer shows a live code.** `POST /api/tickets/{id}/code` returns `EZT1.<payload>.<signature>`, Ed25519-signed, with ticket id, event id, ticket version and an expiry 30 s ahead. The website fetches a new one every 20 s. File: `go/internal/token/token.go`.
10. **The gate learns about the ticket** from `ticket.issued` and `ticket.transferred`. They come from different topics and can arrive in either order, so both upsert the gate's row and keep the highest version. A code newer than the gate's copy scans as "just transferred" until the transfer arrives.
11. **The gate scans.** The verify service checks signature, expiry, event, then runs one atomic statement: `UPDATE gate_tickets SET admitted_at = now() ... WHERE ticket_id = $1 AND version = $2 AND admitted_at IS NULL`. Only one concurrent scan can match. Every scan is logged. File: `go/cmd/verify/main.go`.
12. **Transfer (optional).** The owner makes a one-time link (only its SHA-256 is stored). The recipient claims it while signed in; the ticket's owner changes and its version goes up, so every older code, including screenshots, scans as TRANSFERRED.

## Who owns what

- **catalogue** (Java): events, prices and how many seats each round may sell.
- **ballot** (Java): requests, the draw, its stock and the public audit.
- **order** (Java): pay-by deadlines; the only service that decides whether a payment counts.
- **payment** (Go): the simulated checkout and refunds; a real provider would plug in here.
- **ticket** (Go): tickets, transfers and the private signing key.
- **verify** (Go): the gate. It holds only the public key and no names or emails.
- **notify** (Go): emails, so a mail outage never blocks a sale.

Every service writes the events it publishes into its own outbox table in the same transaction as the change, and every consumer records the event id in `processed_events` in the same transaction as its effect. A consumer that fails five times parks the event in `failed_events`, and the Kafka offset is committed only after the event is handled or parked.

Browsers reach Keycloak at `http://localhost:8088/auth`, services fetch its keys from `http://keycloak:8080/auth`. Tokens carry the browser-facing issuer, which the services check while downloading keys internally (`PlatformConfig.java`, `go/internal/auth/auth.go`).
