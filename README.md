# EZTix

A ticketing platform built around two promises:

1. **Fair, painless booking.** No queue to camp in. While a sales round is open you put in one request (up to 4 tickets). When it closes, a published, checkable random draw sets the order. Winners get a set time to pay; unpaid tickets go to the next people in draw order.
2. **Proof that a ticket is genuine.** Every ticket shows a live QR code signed with Ed25519 that expires after 30 seconds, so a screenshot is useless. The gate checks the signature and admits each ticket exactly once. Anyone handed a code can check it is real, and tickets change hands through an official transfer that kills the old owner's codes.

**Project:** started in August 2023 as a CS203 university team project ("eztix", Java Spring Boot), where the idea of a ballot with limited time to pay comes from. This repository holds the 2026 version, which contains none of the team's code and adds the Go services, signed tickets, event messaging and Kubernetes setup.

## How it fits together

```
                      browser (React + Vite, Keycloak login with PKCE)
                                       |
                      gateway: nginx on 127.0.0.1:8088 (website, /api/*, /auth, rate limits, headers)
     ______________________________________|_______________________________________
    |            |            |            |            |            |            |
 catalogue    ballot       order       payment      ticket       verify      keycloak
  (Java)      (Java)       (Java)       (Go)         (Go)         (Go)       (login)
    |            |            |            |            |            |
    +------------+------------+---- Kafka events -------+------------+----> notify (Go) -> Mailpit
    |            |            |            |            |            |
  one Postgres container, a separate database and login per service (no service reads another's)
```

| Service | Language | Owns | Publishes |
|---|---|---|---|
| catalogue | Java | events, ticket types (price in cents), sales rounds | `round.scheduled` (full snapshot) |
| ballot | Java | stock, requests, the draw | `request.allocated`, `request.unsuccessful` |
| order | Java | orders and their pay-by deadline | `order.paid`, `order.expired`, `order.payment_rejected` |
| payment | Go | simulated checkout sessions, refunds | `payment.succeeded`, `payment.refunded` |
| ticket | Go | tickets, wallet, signing key, transfers | `ticket.issued`, `ticket.transferred` |
| verify | Go | gate copy of tickets (public key only), scan log | `ticket.admitted` |
| notify | Go | nothing but de-duplication | emails to Mailpit |

Every publisher uses a transactional outbox; every consumer records processed event ids in the same transaction.

## Run it

Needs Docker (about 2.5 GB of memory for the stack) and Node 24. Nothing else; Java and Go build inside Docker.

```sh
node scripts/setup.mjs              # writes a git-ignored .env with fresh secrets and signing keys
docker compose up -d --build --wait # first build takes a few minutes
node scripts/seed.mjs               # fictional demo events; one round closes ~3 minutes later
```

- Website: http://localhost:8088 (use `localhost`, not `127.0.0.1`: login is registered for that address)
- Fake inbox for all emails: http://localhost:8025
- Demo accounts (local only), password `demo-only-local`: `buyer1` … `buyer8`, `organiser1`, `gate1`

Stop with `docker compose down`. Add `-v` to also delete the data.

## Demo script (about 5 minutes)

1. Open the site, sign in as `buyer1`, open **Harbour Lights Orchestra**, request 2 Stalls. **My requests** shows "In the draw" and a countdown.
2. In a private window, sign in as `buyer2` and request too. Point out it does not matter who is faster.
3. When the round closes, refresh **My requests**: a draw number and a result. Open **Draw audit**, press **Re-compute the draw in my browser**.
4. **Pay** (simulated: "Pay successfully" or "Card declined"; no card details exist anywhere). Show the emails in Mailpit.
5. **My tickets** → **Show entry code**: the QR changes every 20 s and each code dies after 30 s.
6. Sign in as `gate1`, open **Gate**, paste the code (or use the camera where the browser supports `BarcodeDetector`): **Admit**. Scan again: **Already used**, with when and which gate.
7. As the buyer, **Transfer** a ticket, open the link as another buyer and claim it. The old owner's code now scans as **Transferred away**.
8. **Check a ticket** (no sign-in) tells anyone whether a code is genuine without admitting it or showing personal data.

## Tests

| What | Command | Last result |
|---|---|---|
| Draw order and allocation (Java, JUnit) | `docker build --target test java` | 6 passed |
| Entry-code sign/verify, tamper, wrong key, expiry (Go) | `docker run --rm -v "$PWD/go":/src -w /src golang:1.27-alpine go test ./...` | 5 passed |
| End to end against the running stack | `node --test "tests/e2e/*.test.mjs"` | 13 passed (about 55 s) |

The end-to-end tests cover: the happy path to ADMITTED with emails; an over-subscribed round never oversells; a second request in a round is refused; 20 simultaneous scans of one ticket give exactly 1 ADMITTED and 19 ALREADY_USED, all logged; forged, wrong-event and expired codes are refused; an old code fails after transfer; an unpaid order expires and the next request in draw order is offered the seats; a late payment is refunded and issues no ticket; a declined card can be retried and paying twice is a no-op; re-delivered and duplicated `order.paid` events issue no extra tickets or emails; buyer A cannot read buyer B's orders, tickets or requests; a buyer cannot scan and a forged JWT is refused; the draw can be recomputed from the published seed. Two tests fake faults by editing a service's own database through `docker compose exec`.

## Kubernetes

`k8s/` holds plain kustomize manifests: 2 replicas of every app service and the gateway, startup/readiness/liveness probes, CPU and memory limits, non-root containers, and a Secret generated from your `.env` (never committed).

```sh
kubectl kustomize --load-restrictor LoadRestrictionsNone k8s | kubectl apply -f -
kubectl -n eztix port-forward svc/gateway 8088:8080
```

Images are built locally (`docker compose build`) and must be loaded into the cluster (they use `imagePullPolicy: Never`). This was run in a throwaway `rancher/k3s` container: all 20 pods became ready and 12 of 13 end-to-end tests passed (`EZTIX_SQL=kubectl` points the fault-injection SQL at the cluster). The failure was a timing bug in one test; after fixing it, that test file passed, but the full suite has not been rerun on Kubernetes. A few pods restarted once while their dependencies started; Kubernetes recovered them.

## Known limits (honest list)

- **Payments are simulated.** The payment service marks where Stripe Checkout, its webhook and its refunds API would plug in (`go/cmd/payment/main.go`).
- **The operator can know the draw seed early.** Seeds come from a server key, so the commitment proves the seed did not change after requests arrived, not that the operator could not predict it. A public randomness beacon or a commit-reveal with users would fix that.
- **The gate needs the network.** Verification is online (it must check single use). An offline mode would cache the public key and ticket versions and reconcile later, accepting a small double-entry risk.
- **Eventual consistency.** The gate learns about tickets and transfers from events, usually within a second. A ticket scanned before that shows "Not recognised yet"; an old code scanned in the second after a transfer could still be admitted once.
- **One request per account, not per person.** Fake accounts could enter the ballot many times. Real systems add verified phone or ID checks.
- **Leftover stock** from a round is not rolled into the next round; organisers allocate seats per round.
- **Emails can be sent twice** if the notify service crashes between sending and committing; there is no idempotency key with a local SMTP server.
- **Local-only security.** Keycloak runs in dev mode with demo passwords over plain HTTP, and the `eztix-e2e` client allows password login for tests. Never deploy this configuration.
- Internal calls (order → payment) rely on the private network plus the forwarded user token; production would add mTLS or network policies.

## Next steps (not done)

Terraform for a cloud environment, CI (build, unit and end-to-end tests on every push), real deployment, managed Postgres/Kafka, Stripe test mode, tracing and metrics dashboards, load tests (k6), and Kubernetes NetworkPolicies.
