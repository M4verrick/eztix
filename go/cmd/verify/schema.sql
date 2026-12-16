-- Verify's own copy of what it needs to admit a ticket, kept up to date from ticket events.
-- No owner names or emails: the gate never needs to know who you are, only that the code is genuine.
CREATE TABLE IF NOT EXISTS gate_tickets (
  ticket_id     uuid PRIMARY KEY,
  event_id      uuid NOT NULL,
  event_name    text NOT NULL,
  version       int NOT NULL,
  admitted_at   timestamptz,
  admitted_gate text,
  admitted_by   text
);

-- Every scan attempt, including failures, for audit and fraud investigation.
CREATE TABLE IF NOT EXISTS scans (
  id         bigserial PRIMARY KEY,
  ticket_id  uuid,                 -- null when the code could not be read at all
  event_id   uuid NOT NULL,        -- the event the gate is admitting for
  gate       text NOT NULL,
  scanned_by text NOT NULL,
  result     text NOT NULL,
  scanned_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scans_ticket ON scans (ticket_id);
