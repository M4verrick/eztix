CREATE TABLE orders (
  id                 uuid PRIMARY KEY,
  request_id         uuid NOT NULL UNIQUE,   -- one order per allocated request, even if the event is redelivered
  round_id           uuid NOT NULL,
  event_id           uuid NOT NULL,
  event_name         text NOT NULL,
  venue              text NOT NULL,
  event_starts_at    timestamptz NOT NULL,
  ticket_type_id     uuid NOT NULL,
  ticket_type_name   text NOT NULL,
  quantity           int NOT NULL CHECK (quantity BETWEEN 1 AND 4),
  unit_price_cents   bigint NOT NULL CHECK (unit_price_cents >= 0),
  total_cents        bigint NOT NULL CHECK (total_cents >= 0),
  customer_sub       text NOT NULL,
  customer_email     text NOT NULL,          -- personal data: passed on to issue tickets and receipts
  status             text NOT NULL DEFAULT 'AWAITING_PAYMENT' CHECK (status IN ('AWAITING_PAYMENT', 'PAID', 'EXPIRED')),
  pay_by             timestamptz NOT NULL,
  payment_session_id uuid,
  payment_id         uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  paid_at            timestamptz,
  expired_at         timestamptz
);
CREATE INDEX orders_customer ON orders (customer_sub);
CREATE INDEX orders_due ON orders (pay_by) WHERE status = 'AWAITING_PAYMENT';
