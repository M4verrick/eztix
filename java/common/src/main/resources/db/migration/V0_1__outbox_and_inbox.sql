-- Shared by every Java service (each runs it in its own database).
-- outbox: events written in the same transaction as the change they describe; OutboxRelay sends them.
CREATE TABLE outbox (
  id         uuid PRIMARY KEY,
  topic      text NOT NULL,
  msg_key    text NOT NULL,
  payload    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz
);
CREATE INDEX outbox_unsent ON outbox (created_at) WHERE sent_at IS NULL;

-- processed_events: ids of events already handled, so a redelivered event is skipped.
CREATE TABLE processed_events (
  event_id     uuid PRIMARY KEY,
  topic        text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);
