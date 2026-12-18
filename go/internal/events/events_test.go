package events

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

type flakyDB struct{ failures, calls int }

func (f *flakyDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	f.calls++
	if f.calls <= f.failures {
		return pgconn.CommandTag{}, errors.New("database down")
	}
	return pgconn.NewCommandTag("INSERT 0 1"), nil
}

func TestParkRetriesUntilTheEventIsStored(t *testing.T) {
	db := &flakyDB{failures: 3}
	park(context.Background(), db, time.Millisecond, "order.paid", "{}", "boom")
	if db.calls != 4 {
		t.Fatalf("park returned after %d attempts, want 4 (3 failures, then success)", db.calls)
	}
}

func TestParkGivesUpOnlyWhenShuttingDown(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	db := &flakyDB{failures: 1 << 30}
	park(ctx, db, time.Millisecond, "order.paid", "{}", "boom")
	if ctx.Err() == nil {
		t.Fatal("park returned while the database was still failing")
	}
}
