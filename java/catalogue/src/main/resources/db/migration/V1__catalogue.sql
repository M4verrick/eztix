CREATE TABLE events (
  id            uuid PRIMARY KEY,
  organiser_sub text NOT NULL,
  name          text NOT NULL,
  venue         text NOT NULL,
  starts_at     timestamptz NOT NULL,
  description   text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Ticket types are never edited after creation, so a round's snapshot can never go stale.
CREATE TABLE ticket_types (
  id          uuid PRIMARY KEY,
  event_id    uuid NOT NULL REFERENCES events (id),
  name        text NOT NULL,
  price_cents bigint NOT NULL CHECK (price_cents >= 0),   -- money is always integer cents
  quantity    int NOT NULL CHECK (quantity > 0)
);

CREATE TABLE rounds (
  id                     uuid PRIMARY KEY,
  event_id               uuid NOT NULL REFERENCES events (id),
  opens_at               timestamptz NOT NULL,
  closes_at              timestamptz NOT NULL,
  payment_window_seconds int NOT NULL CHECK (payment_window_seconds > 0),
  created_at             timestamptz NOT NULL DEFAULT now(),
  CHECK (closes_at > opens_at)
);

-- How many of each ticket type a round sells. Across all rounds this never exceeds the type's quantity.
CREATE TABLE round_allocations (
  round_id       uuid NOT NULL REFERENCES rounds (id),
  ticket_type_id uuid NOT NULL REFERENCES ticket_types (id),
  quantity       int NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (round_id, ticket_type_id)
);
