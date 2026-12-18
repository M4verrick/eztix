# EZTix

Fans request concert tickets during a sales round. Once the round closes, anyone can replay the draw to see who received seats and why a request missed out. At the venue, the gate admits each ticket once, even if several scanners read it together.

[Run locally](#running-it-locally) · [Follow a ticket through the system](docs/life-of-a-ticket.md) · [Run the tests](#tests)

![The draw audit, replayed in the browser: each request in draw order with the seats left before and after it](docs/images/draw-replay.png)

## How the ballot works

An organiser gives a sales round a number of seats per ticket type. The catalogue locks the ticket types before counting what earlier rounds already took, so two rounds created at the same moment cannot promise more seats than the venue has.

While the round is open, each account can put in one request for 1 to 4 tickets. Requesting early gives no advantage: when the round closes, the ballot service sorts requests by `HMAC-SHA256(seed, requestId)` and walks that order, giving each request its seats only if all of them are still left. A request takes a shared lock on the round and the draw an exclusive one, so a request either makes the draw or is refused; it cannot slip in after the draw has read the list.

Winners get a set time to pay. Seats from unpaid orders go to the next waitlisted requests in draw order. Once every offer in a round is paid, the rest of the waitlist is told it was unsuccessful.

The ballot with a time limit to pay comes from a CS203 university team project started in August 2023. This version keeps the idea but none of the team's code.

## Replay a real draw

The seed's SHA-256 is published when the round is scheduled. The seed itself is revealed after the draw, together with each request's ID, size, position and result, and the seats each ticket type started with. No names or emails.

The **Draw audit** page re-runs the draw with WebCrypto (`web/src/replay.ts`, the same steps as `java/ballot/.../Draw.java`). It checks that the seed matches its commitment, that the commitment is the one your browser saw when you entered, and that every request in the round is listed exactly once. Then it shows each request with the seats left before and after it, highlights yours, says in one sentence why you won or lost, and marks in red any published result that does not follow from the seed.

The limit: the operator holds the key the seeds are made from, so it could know a seed early. The commitment proves only that the seed did not change after requests came in.

## From payment to the gate

Payment is a test checkout: no card details, nothing charged. The payment service only takes the money; the order service decides whether it counts, so a payment that arrives after the deadline is refunded and issues nothing. The checkout page waits for the order itself to say paid, and the receipt email is sent from the same event. Free tickets skip checkout.

![A ticket's live entry code, and the gate admitting it](docs/images/ticket-and-gate.png)

Each ticket shows an Ed25519-signed QR code that expires after 30 seconds. The gate service holds only the public key and admits with one conditional `UPDATE ... WHERE admitted_at IS NULL`, so only the first valid scan wins; later scans show when and where it was used. A transfer raises the ticket's version, and the old owner's codes then scan as transferred.

The gate learns about tickets and transfers through Kafka events, usually within a second. Until then a new ticket scans as "not recognised yet" and a just-transferred one as "just transferred", and an old owner's code could still be admitted once in that gap.

Seven services (three Java/Spring Boot, four Go) each own a Postgres database and publish through a transactional outbox to idempotent consumers. What each one owns is listed in [docs/life-of-a-ticket.md](docs/life-of-a-ticket.md).

## Running it locally

Needs Docker (about 2.5 GB of memory) and Node 24. Java and Go build inside Docker.

```sh
node scripts/setup.mjs                # writes a git-ignored .env with fresh secrets and signing keys
docker compose up -d --build --wait   # the first build takes a few minutes
node scripts/seed.mjs                 # demo events, and a 3-minute round for the Winter Programme
```

Open http://localhost:8088 (use `localhost`; sign-in is registered for that name). Emails land in http://localhost:8025. Demo accounts share the password `demo-only-local`: `buyer1` to `buyer8`, `organiser1`, `gate1`.

**To follow the portfolio demo**, open **Harbour Lights Orchestra: Winter Programme**. The seed script adds seven requests. Let the round close, then choose **See and check the draw**. The browser verifies the result and shows how many seats remain after every request. Each draw has its own order, so your results may differ from the recording.

**To enter the draw yourself**, sign in as `buyer1` and request seats for **Harbour Lights Orchestra: Winter Programme**; the seed has already entered the other seven buyers. When the round closes, open **Draw audit** from My requests. A winner pays, opens **Show entry code** in My tickets, and `gate1` pastes the code into **Gate**. Running the seed again adds a new short round for the Winter Programme only when it has no round open or coming up and still has seats left.

## Tests

Use a local demo stack. The end-to-end tests create sample rounds and deliberately interrupt individual test transactions.

```sh
(cd web && npm ci && npm run build)
docker build --target test java                                             # 6 JUnit tests: draw order and allocation
docker run --rm -v "$PWD/go":/src -w /src golang:1.27-alpine go test ./...   # 7 tests: entry codes, parking failed events
node --test web/replay.test.mjs                                             # 6 tests: the replay catches a tampered audit
node --test "tests/e2e/*.test.mjs"                                          # 19 tests against the running stack, about 80 s
```

The end-to-end tests fake faults through each service's own database: 20 simultaneous scans of one ticket, eight rounds created at once, a request racing the draw, a transfer reaching the gate early or late, duplicated events, a late payment, and one buyer reading another's orders.

## Demo limits

Payments are simulated (`go/cmd/payment` marks where a provider would plug in), one request per account is not one per person, and Keycloak runs in dev mode over plain HTTP with demo passwords. `k8s/` holds kustomize manifests for the same stack (`kubectl kustomize --load-restrictor LoadRestrictionsNone k8s`); images are built locally, not pulled.
