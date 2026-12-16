CREATE TABLE IF NOT EXISTS tickets (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         uuid NOT NULL,
  seq              int NOT NULL,                 -- 1..quantity within the order
  event_id         uuid NOT NULL,
  event_name       text NOT NULL,
  venue            text NOT NULL,
  event_starts_at  timestamptz NOT NULL,
  ticket_type_name text NOT NULL,
  owner_sub        text NOT NULL,
  owner_email      text NOT NULL,                -- personal data: needed for transfer emails
  version          int NOT NULL DEFAULT 1,       -- bumps on transfer, killing older entry codes
  status           text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'USED')),
  issued_at        timestamptz NOT NULL DEFAULT now(),
  used_at          timestamptz,
  UNIQUE (order_id, seq)                         -- a redelivered order.paid cannot add tickets
);
CREATE INDEX IF NOT EXISTS tickets_owner ON tickets (owner_sub);

CREATE TABLE IF NOT EXISTS claims (
  token_hash   text PRIMARY KEY,                 -- sha256 of the link secret; the secret itself is never stored
  ticket_id    uuid NOT NULL REFERENCES tickets (id),
  version      int NOT NULL,                     -- the ticket version the link was made for
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  claimed_at   timestamptz,
  claimed_by   text,
  cancelled_at timestamptz
);
CREATE INDEX IF NOT EXISTS claims_ticket ON claims (ticket_id);
