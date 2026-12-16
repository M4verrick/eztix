// Package db opens the service's own Postgres database and applies its schema.
package db

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// Shared tables every Go service needs: the outbox it publishes from and the
// processed-events table it de-duplicates incoming events with.
const common = `
CREATE TABLE IF NOT EXISTS outbox (
  id         uuid PRIMARY KEY,
  topic      text NOT NULL,
  msg_key    text NOT NULL,
  payload    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz
);
CREATE INDEX IF NOT EXISTS outbox_unsent ON outbox (created_at) WHERE sent_at IS NULL;
CREATE TABLE IF NOT EXISTS processed_events (
  event_id     uuid PRIMARY KEY,
  topic        text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS failed_events (
  id        bigserial PRIMARY KEY,
  topic     text NOT NULL,
  payload   text NOT NULL,
  error     text NOT NULL,
  failed_at timestamptz NOT NULL DEFAULT now()
);
`

// Open connects (retrying while Postgres starts) and runs the schema.
// ponytail: idempotent CREATE IF NOT EXISTS instead of a migration tool; add
// golang-migrate when a schema needs to change after first release.
func Open(ctx context.Context, url, schema string) (*pgxpool.Pool, error) {
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	for i := 0; ; i++ {
		if err = pool.Ping(ctx); err == nil {
			break
		}
		if i == 30 {
			return nil, fmt.Errorf("database not reachable: %w", err)
		}
		slog.Info("waiting for database", "err", err)
		time.Sleep(2 * time.Second)
	}
	if _, err := pool.Exec(ctx, common+schema); err != nil {
		return nil, fmt.Errorf("apply schema: %w", err)
	}
	return pool, nil
}
