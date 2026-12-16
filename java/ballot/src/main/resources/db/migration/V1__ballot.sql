-- Snapshot of each round, copied from the catalogue's round.scheduled event.
CREATE TABLE rounds (
  id                     uuid PRIMARY KEY,
  event_id               uuid NOT NULL,
  event_name             text NOT NULL,
  venue                  text NOT NULL,
  event_starts_at        timestamptz NOT NULL,
  opens_at               timestamptz NOT NULL,
  closes_at              timestamptz NOT NULL,
  payment_window_seconds int NOT NULL,
  status                 text NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED', 'DRAWN')),
  seed_commitment        text NOT NULL,   -- SHA-256 of the secret draw seed, public from the start
  drawn_at               timestamptz
);
CREATE INDEX rounds_due ON rounds (closes_at) WHERE status = 'SCHEDULED';

-- Stock the ballot owns: decremented on allocation, returned when an order expires.
CREATE TABLE round_stock (
  round_id       uuid NOT NULL REFERENCES rounds (id),
  ticket_type_id uuid NOT NULL,
  name           text NOT NULL,
  price_cents    bigint NOT NULL,
  remaining      int NOT NULL CHECK (remaining >= 0),   -- the database itself refuses to oversell
  PRIMARY KEY (round_id, ticket_type_id)
);

CREATE TABLE requests (
  id             uuid PRIMARY KEY,
  round_id       uuid NOT NULL REFERENCES rounds (id),
  ticket_type_id uuid NOT NULL,
  quantity       int NOT NULL CHECK (quantity BETWEEN 1 AND 4),
  customer_sub   text NOT NULL,
  customer_email text NOT NULL,   -- personal data: needed to address result emails
  status         text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ALLOCATED', 'WAITLISTED', 'EXPIRED')),
  draw_position  int,
  draw_result    text CHECK (draw_result IN ('ALLOCATED', 'NOT_ALLOCATED')),  -- fixed at the draw, for the audit
  created_at     timestamptz NOT NULL DEFAULT now(),
  decided_at     timestamptz,
  UNIQUE (round_id, customer_sub)  -- one request per customer per round, enforced by the database
);
CREATE INDEX requests_customer ON requests (customer_sub);
