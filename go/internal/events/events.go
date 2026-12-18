// Package events implements the two reliability patterns every Go service uses:
//
//   - Transactional outbox: Publish writes the event into the service's own "outbox" table in
//     the same database transaction as the state change. Relay later copies unsent rows to
//     Kafka. So an event is never lost and never sent for a change that rolled back.
//   - Idempotent consumer: Consume records each event id in "processed_events" in the same
//     transaction as the handler, so a redelivered event is skipped.
//
// Together that gives "at least once" delivery with "effectively once" processing.
package events

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"strings"
	"time"
	"uuid"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/twmb/franz-go/pkg/kgo"
)

// Envelope is the JSON shape of every event on every topic (Java services use the same).
type Envelope struct {
	ID         string          `json:"id"`
	Type       string          `json:"type"`
	OccurredAt time.Time       `json:"occurredAt"`
	Data       json.RawMessage `json:"data"`
}

// Publish adds an event to the outbox inside the caller's transaction. The topic is the event type.
func Publish(ctx context.Context, tx pgx.Tx, topic, key string, data any) error {
	d, err := json.Marshal(data)
	if err != nil {
		return err
	}
	env := Envelope{ID: uuid.New().String(), Type: topic, OccurredAt: time.Now().UTC(), Data: d}
	payload, _ := json.Marshal(env)
	_, err = tx.Exec(ctx, `INSERT INTO outbox (id, topic, msg_key, payload) VALUES ($1, $2, $3, $4)`,
		env.ID, topic, key, payload)
	return err
}

// Client connects to Kafka. group may be empty for a producer-only service.
func Client(group string, topics ...string) (*kgo.Client, error) {
	opts := []kgo.Opt{
		kgo.SeedBrokers(strings.Split(os.Getenv("KAFKA_BROKERS"), ",")...),
		kgo.AllowAutoTopicCreation(),
	}
	if group != "" {
		opts = append(opts,
			kgo.ConsumerGroup(group),
			kgo.ConsumeTopics(topics...),
			kgo.DisableAutoCommit(),
			kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()),
		)
	}
	return kgo.NewClient(opts...)
}

// Relay copies unsent outbox rows to Kafka until ctx ends. FOR UPDATE SKIP LOCKED lets
// several replicas run it at once without sending the same row twice in parallel.
func Relay(ctx context.Context, pool *pgxpool.Pool, cl *kgo.Client) {
	t := time.NewTicker(300 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := relayOnce(ctx, pool, cl); err != nil && ctx.Err() == nil {
				slog.Warn("outbox relay", "err", err)
			}
		}
	}
}

func relayOnce(ctx context.Context, pool *pgxpool.Pool, cl *kgo.Client) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id, topic, msg_key, payload FROM outbox
			WHERE sent_at IS NULL ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED`)
		if err != nil {
			return err
		}
		var ids []string
		var recs []*kgo.Record
		for rows.Next() {
			var id, topic, key string
			var payload []byte
			if err := rows.Scan(&id, &topic, &key, &payload); err != nil {
				return err
			}
			ids = append(ids, id)
			recs = append(recs, &kgo.Record{Topic: topic, Key: []byte(key), Value: payload})
		}
		if rows.Err() != nil || len(recs) == 0 {
			return rows.Err()
		}
		if err := cl.ProduceSync(ctx, recs...).FirstErr(); err != nil {
			return err // rows stay unsent and are retried next tick
		}
		_, err = tx.Exec(ctx, `UPDATE outbox SET sent_at = now() WHERE id = ANY($1)`, ids)
		return err
	})
}

// Handler processes one event's data inside the consumer's transaction.
type Handler func(ctx context.Context, tx pgx.Tx, data json.RawMessage) error

// Consume runs until ctx ends. Offsets are committed only after the handler's transaction
// commits, so a crash means redelivery, which processed_events then de-duplicates.
func Consume(ctx context.Context, pool *pgxpool.Pool, cl *kgo.Client, handlers map[string]Handler) {
	for {
		fetches := cl.PollFetches(ctx)
		if ctx.Err() != nil || fetches.IsClientClosed() {
			return
		}
		fetches.EachError(func(topic string, _ int32, err error) {
			slog.Warn("kafka fetch", "topic", topic, "err", err)
		})
		fetches.EachRecord(func(rec *kgo.Record) { handle(ctx, pool, rec, handlers[rec.Topic]) })
		if ctx.Err() != nil {
			return // shutting down mid-batch: commit nothing, so unfinished events are redelivered
		}
		if err := cl.CommitUncommittedOffsets(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("kafka commit", "err", err)
		}
	}
}

func handle(ctx context.Context, pool *pgxpool.Pool, rec *kgo.Record, h Handler) {
	var env Envelope
	err := json.Unmarshal(rec.Value, &env)
	if err == nil && h != nil {
		for attempt := 1; attempt <= 5 && ctx.Err() == nil; attempt++ {
			err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
				tag, err := tx.Exec(ctx, `INSERT INTO processed_events (event_id, topic) VALUES ($1, $2)
					ON CONFLICT DO NOTHING`, env.ID, rec.Topic)
				if err != nil || tag.RowsAffected() == 0 {
					return err // duplicate delivery: already handled, nothing to do
				}
				return h(ctx, tx, env.Data)
			})
			if err == nil {
				return
			}
			slog.Warn("event handler failed, retrying", "topic", rec.Topic, "attempt", attempt, "err", err)
			time.Sleep(time.Duration(attempt) * time.Second)
		}
	}
	if err == nil || ctx.Err() != nil {
		return
	}
	// Park the event so one bad message cannot block the partition. There is no replay command yet.
	slog.Error("parking event in failed_events", "topic", rec.Topic, "err", err)
	park(ctx, pool, time.Second, rec.Topic, string(rec.Value), err.Error())
}

type execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

// park keeps trying to store a failed event until it succeeds or ctx ends. The offset is committed
// only after handle returns, so an event is never acknowledged without being handled or parked.
func park(ctx context.Context, db execer, wait time.Duration, topic, payload, reason string) {
	for ctx.Err() == nil {
		_, err := db.Exec(ctx, `INSERT INTO failed_events (topic, payload, error) VALUES ($1, $2, $3)`, topic, payload, reason)
		if err == nil {
			return
		}
		slog.Error("could not park event, retrying", "topic", topic, "err", err)
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
	}
}
