// Verify service: checks entry codes at the gate. It holds ONLY the Ed25519 public key, so even
// if this service were compromised it could not mint tickets. Admission is a single atomic
// UPDATE, so two scanners racing on the same ticket can never both admit it.
package main

import (
	"context"
	"crypto/ed25519"
	_ "embed"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"
	"uuid"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"eztix/internal/auth"
	"eztix/internal/db"
	"eztix/internal/events"
	"eztix/internal/httpx"
	"eztix/internal/token"
)

//go:embed schema.sql
var schema string

type app struct {
	pool *pgxpool.Pool
	key  ed25519.PublicKey
}

func main() {
	ctx, stop := httpx.Context()
	defer stop()
	key, err := token.PublicKey(os.Getenv("TICKET_PUBLIC_KEY"))
	if err != nil {
		slog.Error("startup", "err", err)
		os.Exit(1)
	}
	pool, err := db.Open(ctx, os.Getenv("DATABASE_URL"), schema)
	if err != nil {
		slog.Error("startup", "err", err)
		os.Exit(1)
	}
	cl, err := events.Client("verify", "ticket.issued", "ticket.transferred")
	if err != nil {
		slog.Error("kafka", "err", err)
		os.Exit(1)
	}
	defer cl.Close()
	a := &app{pool, key}
	go events.Relay(ctx, pool, cl)
	go events.Consume(ctx, pool, cl, map[string]events.Handler{
		"ticket.issued":      a.onIssued,
		"ticket.transferred": a.onTransferred,
	})

	v := auth.FromEnv(ctx)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", httpx.Health(pool.Ping))
	mux.HandleFunc("POST /api/verify/scan", v.Require("gate", a.scan))
	mux.HandleFunc("POST /api/verify/check", a.check) // public: anyone can ask "is this genuine?"
	if err := httpx.Serve(ctx, mux); err != nil {
		slog.Error("serve", "err", err)
		os.Exit(1)
	}
}

func (a *app) onIssued(ctx context.Context, tx pgx.Tx, data json.RawMessage) error {
	var in struct {
		EventID   string `json:"eventId"`
		EventName string `json:"eventName"`
		Tickets   []struct {
			TicketID string `json:"ticketId"`
			Version  int    `json:"version"`
		} `json:"tickets"`
	}
	if err := json.Unmarshal(data, &in); err != nil {
		return err
	}
	for _, t := range in.Tickets {
		if err := upsertTicket(ctx, tx, t.TicketID, in.EventID, in.EventName, t.Version); err != nil {
			return err
		}
	}
	return nil
}

// upsertTicket records a ticket at the gate, keeping the highest version seen. ticket.issued and
// ticket.transferred come from different topics, so a transfer can arrive before the issue.
func upsertTicket(ctx context.Context, tx pgx.Tx, ticketID, eventID, eventName string, version int) error {
	_, err := tx.Exec(ctx, `INSERT INTO gate_tickets (ticket_id, event_id, event_name, version) VALUES ($1, $2, $3, $4)
		ON CONFLICT (ticket_id) DO UPDATE SET version = GREATEST(gate_tickets.version, EXCLUDED.version)`,
		ticketID, eventID, eventName, version)
	return err
}

func (a *app) onTransferred(ctx context.Context, tx pgx.Tx, data json.RawMessage) error {
	var in struct {
		TicketID  string `json:"ticketId"`
		EventID   string `json:"eventId"`
		EventName string `json:"eventName"`
		Version   int    `json:"version"`
	}
	if err := json.Unmarshal(data, &in); err != nil {
		return err
	}
	return upsertTicket(ctx, tx, in.TicketID, in.EventID, in.EventName, in.Version)
}

// Result is what the gate screen shows.
type Result struct {
	Result     string     `json:"result"` // ADMITTED, ALREADY_USED, EXPIRED_CODE, WRONG_EVENT, TRANSFERRED, TRANSFER_PENDING, INVALID, UNKNOWN_TICKET
	TicketID   string     `json:"ticketId,omitempty"`
	EventName  string     `json:"eventName,omitempty"`
	AdmittedAt *time.Time `json:"admittedAt,omitempty"`
	Gate       string     `json:"gate,omitempty"`
}

// lookup classifies a correctly signed, unexpired code against the current ticket state.
func lookup(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, c token.Claims) Result {
	r := Result{TicketID: c.TicketID}
	var version int
	err := q.QueryRow(ctx, `SELECT event_name, version, admitted_at, coalesce(admitted_gate, '') FROM gate_tickets WHERE ticket_id = $1`,
		c.TicketID).Scan(&r.EventName, &version, &r.AdmittedAt, &r.Gate)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		r.Result = "UNKNOWN_TICKET" // signed by us but not yet synced here (or data lost): send to the help desk
	case err != nil:
		r.Result = "ERROR"
	case r.AdmittedAt != nil:
		r.Result = "ALREADY_USED"
	case c.Version < version:
		r.Result = "TRANSFERRED" // an old owner's code (or a screenshot of it)
	case c.Version > version:
		r.Result = "TRANSFER_PENDING" // a new owner's code; the transfer has not reached the gate yet
	default:
		r.Result = "VALID"
	}
	return r
}

func (a *app) scan(w http.ResponseWriter, r *http.Request, u auth.User) {
	var in struct {
		Code    string `json:"code"`
		EventID string `json:"eventId"`
		Gate    string `json:"gate"`
	}
	if !httpx.Decode(w, r, &in) {
		return
	}
	in.Gate = strings.TrimSpace(in.Gate)
	if _, err := uuid.Parse(in.EventID); err != nil || in.Gate == "" || len(in.Gate) > 40 {
		httpx.Error(w, http.StatusBadRequest, "eventId and gate (up to 40 characters) are required")
		return
	}
	var res Result
	err := pgx.BeginFunc(r.Context(), a.pool, func(tx pgx.Tx) error {
		c, err := token.Verify(a.key, in.Code, time.Now())
		switch {
		case errors.Is(err, token.ErrInvalid):
			res = Result{Result: "INVALID"}
		case errors.Is(err, token.ErrExpired):
			res = Result{Result: "EXPIRED_CODE", TicketID: c.TicketID}
		case c.EventID != in.EventID:
			res = Result{Result: "WRONG_EVENT", TicketID: c.TicketID}
		default:
			// The one line that makes admission single-use: only one concurrent UPDATE can match.
			var at time.Time
			var name string
			err := tx.QueryRow(r.Context(), `UPDATE gate_tickets SET admitted_at = now(), admitted_gate = $3, admitted_by = $4
				WHERE ticket_id = $1 AND version = $2 AND admitted_at IS NULL RETURNING admitted_at, event_name`,
				c.TicketID, c.Version, in.Gate, u.Sub).Scan(&at, &name)
			switch {
			case err == nil:
				res = Result{Result: "ADMITTED", TicketID: c.TicketID, EventName: name, AdmittedAt: &at, Gate: in.Gate}
				if err := events.Publish(r.Context(), tx, "ticket.admitted", c.TicketID, map[string]any{
					"ticketId": c.TicketID, "eventId": c.EventID, "gate": in.Gate, "admittedAt": at,
				}); err != nil {
					return err
				}
			case errors.Is(err, pgx.ErrNoRows):
				res = lookup(r.Context(), tx, c) // explain why not: used, transferred, unknown
			default:
				return err
			}
		}
		var ticketID *string
		if res.TicketID != "" {
			ticketID = &res.TicketID
		}
		_, err = tx.Exec(r.Context(), `INSERT INTO scans (ticket_id, event_id, gate, scanned_by, result) VALUES ($1, $2, $3, $4, $5)`,
			ticketID, in.EventID, in.Gate, u.Sub, res.Result)
		return err
	})
	if err != nil {
		slog.Error("scan", "err", err)
		httpx.Error(w, http.StatusInternalServerError, "scan failed, try again")
		return
	}
	httpx.JSON(w, http.StatusOK, res)
}

// check tells anyone whether a code is genuine, without admitting it. It returns no personal
// data and no gate details: just the verdict and the event name.
func (a *app) check(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Code string `json:"code"`
	}
	if !httpx.Decode(w, r, &in) {
		return
	}
	c, err := token.Verify(a.key, in.Code, time.Now())
	var res Result
	switch {
	case errors.Is(err, token.ErrInvalid):
		res = Result{Result: "INVALID"}
	case errors.Is(err, token.ErrExpired):
		res = Result{Result: "EXPIRED_CODE"}
	default:
		res = lookup(r.Context(), a.pool, c)
	}
	httpx.JSON(w, http.StatusOK, map[string]any{
		"genuine":   res.Result == "VALID",
		"result":    res.Result,
		"eventName": res.EventName,
	})
}
