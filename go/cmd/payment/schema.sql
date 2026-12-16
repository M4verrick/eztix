CREATE TABLE IF NOT EXISTS sessions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id       uuid NOT NULL UNIQUE,          -- one checkout session per order (idempotency)
  amount_cents   bigint NOT NULL CHECK (amount_cents > 0),
  description    text NOT NULL,
  customer_sub   text NOT NULL,
  customer_email text NOT NULL,                 -- personal data: needed for receipt/refund emails
  status         text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'SUCCEEDED', 'REFUNDED')),
  last_error     text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  paid_at        timestamptz,
  refunded_at    timestamptz
);
