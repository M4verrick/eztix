// Ticket service: issues tickets when an order is paid, shows a buyer their wallet, signs the
// short-lived entry codes shown as QR codes, and runs official transfers. It is the only
// service holding the Ed25519 private key.
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"time"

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

const claimLifetime = 48 * time.Hour

type app struct {
	pool *pgxpool.Pool
	key  ed25519.PrivateKey
}

func main() {
	ctx, stop := httpx.Context()
	defer stop()
	key, err := token.PrivateKey(os.Getenv("TICKET_SIGNING_KEY"))
	if err != nil {
		slog.Error("startup", "err", err)
		os.Exit(1)
	}
	pool, err := db.Open(ctx, os.Getenv("DATABASE_URL"), schema)
	if err != nil {
		slog.Error("startup", "err", err)
		os.Exit(1)
	}
	cl, err := events.Client("ticket", "order.paid", "ticket.admitted")
	if err != nil {
		slog.Error("kafka", "err", err)
		os.Exit(1)
	}
	defer cl.Close()
	a := &app{pool, key}
	go events.Relay(ctx, pool, cl)
	go events.Consume(ctx, pool, cl, map[string]events.Handler{
		"order.paid":      a.issue,
		"ticket.admitted": a.markUsed,
	})

	v := auth.FromEnv(ctx)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", httpx.Health(pool.Ping))
	mux.HandleFunc("GET /api/tickets", v.Require("buyer", a.list))
	mux.HandleFunc("POST /api/tickets/{id}/code", v.Require("buyer", a.code))
	mux.HandleFunc("POST /api/tickets/{id}/transfer", v.Require("buyer", a.startTransfer))
	mux.HandleFunc("GET /api/claims/{token}", v.Require("buyer", a.previewClaim))
	mux.HandleFunc("POST /api/claims/{token}", v.Require("buyer", a.claim))
	if err := httpx.Serve(ctx, mux); err != nil {
		slog.Error("serve", "err", err)
		os.Exit(1)
	}
}

// issue creates one ticket per seat in a paid order. UNIQUE (order_id, seq) plus
// processed_events mean a duplicate order.paid can never create extra tickets.
func (a *app) issue(ctx context.Context, tx pgx.Tx, data json.RawMessage) error {
	var o struct {
		OrderID        string    `json:"orderId"`
		EventID        string    `json:"eventId"`
		EventName      string    `json:"eventName"`
		Venue          string    `json:"venue"`
		EventStartsAt  time.Time `json:"eventStartsAt"`
		TicketTypeName string    `json:"ticketTypeName"`
		Quantity       int       `json:"quantity"`
		CustomerSub    string    `json:"customerSub"`
		CustomerEmail  string    `json:"customerEmail"`
	}
	if err := json.Unmarshal(data, &o); err != nil {
		return err
	}
	type issued struct {
		TicketID string `json:"ticketId"`
		Version  int    `json:"version"`
	}
	var tickets []issued
	for seq := 1; seq <= o.Quantity; seq++ {
		var id string
		err := tx.QueryRow(ctx, `INSERT INTO tickets (order_id, seq, event_id, event_name, venue, event_starts_at,
			ticket_type_name, owner_sub, owner_email) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
			ON CONFLICT (order_id, seq) DO NOTHING RETURNING id`,
			o.OrderID, seq, o.EventID, o.EventName, o.Venue, o.EventStartsAt, o.TicketTypeName, o.CustomerSub, o.CustomerEmail).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			continue // already issued
		}
		if err != nil {
			return err
		}
		tickets = append(tickets, issued{id, 1})
	}
	if len(tickets) == 0 {
		return nil
	}
	return events.Publish(ctx, tx, "ticket.issued", o.OrderID, map[string]any{
		"orderId": o.OrderID, "eventId": o.EventID, "eventName": o.EventName,
		"customerEmail": o.CustomerEmail, "tickets": tickets,
	})
}

func (a *app) markUsed(ctx context.Context, tx pgx.Tx, data json.RawMessage) error {
	var in struct {
		TicketID   string    `json:"ticketId"`
		AdmittedAt time.Time `json:"admittedAt"`
	}
	if err := json.Unmarshal(data, &in); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE tickets SET status = 'USED', used_at = $2 WHERE id = $1`, in.TicketID, in.AdmittedAt)
	return err
}

type ticket struct {
	ID              string     `json:"id"`
	OrderID         string     `json:"orderId"`
	EventID         string     `json:"eventId"`
	EventName       string     `json:"eventName"`
	Venue           string     `json:"venue"`
	EventStartsAt   time.Time  `json:"eventStartsAt"`
	TicketTypeName  string     `json:"ticketTypeName"`
	Version         int        `json:"version"`
	Status          string     `json:"status"`
	UsedAt          *time.Time `json:"usedAt"`
	TransferPending bool       `json:"transferPending"`
}

func (a *app) list(w http.ResponseWriter, r *http.Request, u auth.User) {
	rows, err := a.pool.Query(r.Context(), `SELECT t.id, t.order_id, t.event_id, t.event_name, t.venue, t.event_starts_at,
		t.ticket_type_name, t.version, t.status, t.used_at,
		EXISTS (SELECT 1 FROM claims c WHERE c.ticket_id = t.id AND c.version = t.version
		        AND c.claimed_at IS NULL AND c.cancelled_at IS NULL AND c.expires_at > now())
		FROM tickets t WHERE t.owner_sub = $1 ORDER BY t.event_starts_at, t.id`, u.Sub)
	if err != nil {
		slog.Error("list tickets", "err", err)
		httpx.Error(w, http.StatusInternalServerError, "could not load tickets")
		return
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (t ticket, err error) {
		err = row.Scan(&t.ID, &t.OrderID, &t.EventID, &t.EventName, &t.Venue, &t.EventStartsAt,
			&t.TicketTypeName, &t.Version, &t.Status, &t.UsedAt, &t.TransferPending)
		return
	})
	if err != nil {
		slog.Error("list tickets", "err", err)
		httpx.Error(w, http.StatusInternalServerError, "could not load tickets")
		return
	}
	httpx.JSON(w, http.StatusOK, out)
}

// owned loads one of the caller's tickets. Someone else's ticket gets the same 404 as a missing one.
func (a *app) owned(w http.ResponseWriter, r *http.Request, u auth.User) (id, eventID, status string, version int, ok bool) {
	id, ok = httpx.PathID(w, r, "id")
	if !ok {
		return
	}
	err := a.pool.QueryRow(r.Context(), `SELECT event_id, status, version FROM tickets WHERE id = $1 AND owner_sub = $2`,
		id, u.Sub).Scan(&eventID, &status, &version)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.Error(w, http.StatusNotFound, "ticket not found")
		return id, "", "", 0, false
	}
	if err != nil {
		slog.Error("load ticket", "err", err)
		httpx.Error(w, http.StatusInternalServerError, "could not load ticket")
		return id, "", "", 0, false
	}
	if status != "ACTIVE" {
		httpx.Error(w, http.StatusConflict, "ticket already used at the gate")
		return id, "", "", 0, false
	}
	return id, eventID, status, version, true
}

// code returns a fresh signed entry code. The website asks again before the old one expires,
// so the QR on screen keeps changing and a screenshot is useless after about 30 seconds.
func (a *app) code(w http.ResponseWriter, r *http.Request, u auth.User) {
	id, eventID, _, version, ok := a.owned(w, r, u)
	if !ok {
		return
	}
	exp := time.Now().Add(token.Lifetime)
	c := token.Sign(a.key, token.Claims{TicketID: id, EventID: eventID, Version: version, Expires: exp.Unix()})
	httpx.JSON(w, http.StatusOK, map[string]any{"code": c, "expiresAt": time.Unix(exp.Unix(), 0).UTC()})
}

func hashToken(t string) string {
	h := sha256.Sum256([]byte(t))
	return hex.EncodeToString(h[:])
}

// startTransfer makes a one-time claim link. Any earlier unclaimed link for the ticket is cancelled.
func (a *app) startTransfer(w http.ResponseWriter, r *http.Request, u auth.User) {
	id, _, _, version, ok := a.owned(w, r, u)
	if !ok {
		return
	}
	secret := make([]byte, 32)
	_, _ = rand.Read(secret) // crypto/rand.Read never fails on supported platforms
	tok := base64.RawURLEncoding.EncodeToString(secret)
	exp := time.Now().Add(claimLifetime).UTC()
	err := pgx.BeginFunc(r.Context(), a.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(r.Context(), `UPDATE claims SET cancelled_at = now()
			WHERE ticket_id = $1 AND claimed_at IS NULL AND cancelled_at IS NULL`, id); err != nil {
			return err
		}
		_, err := tx.Exec(r.Context(), `INSERT INTO claims (token_hash, ticket_id, version, expires_at) VALUES ($1, $2, $3, $4)`,
			hashToken(tok), id, version, exp)
		return err
	})
	if err != nil {
		slog.Error("start transfer", "err", err)
		httpx.Error(w, http.StatusInternalServerError, "could not create transfer link")
		return
	}
	httpx.JSON(w, http.StatusCreated, map[string]any{"claimPath": "/claim/" + tok, "expiresAt": exp})
}

// previewClaim shows what the link is for, without revealing who sent it.
func (a *app) previewClaim(w http.ResponseWriter, r *http.Request, u auth.User) {
	var p struct {
		EventName      string    `json:"eventName"`
		Venue          string    `json:"venue"`
		EventStartsAt  time.Time `json:"eventStartsAt"`
		TicketTypeName string    `json:"ticketTypeName"`
		Claimable      bool      `json:"claimable"`
		YoursAlready   bool      `json:"yoursAlready"`
	}
	err := a.pool.QueryRow(r.Context(), `SELECT t.event_name, t.venue, t.event_starts_at, t.ticket_type_name,
		c.claimed_at IS NULL AND c.cancelled_at IS NULL AND c.expires_at > now() AND t.status = 'ACTIVE' AND t.version = c.version,
		t.owner_sub = $2
		FROM claims c JOIN tickets t ON t.id = c.ticket_id WHERE c.token_hash = $1`, hashToken(r.PathValue("token")), u.Sub).
		Scan(&p.EventName, &p.Venue, &p.EventStartsAt, &p.TicketTypeName, &p.Claimable, &p.YoursAlready)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.Error(w, http.StatusNotFound, "transfer link not found")
		return
	}
	if err != nil {
		slog.Error("preview claim", "err", err)
		httpx.Error(w, http.StatusInternalServerError, "could not load transfer link")
		return
	}
	httpx.JSON(w, http.StatusOK, p)
}

var errGone = errors.New("gone")

// claim moves the ticket to the signed-in user and bumps its version, so every code the
// previous owner made (including screenshots) stops working at the gate.
func (a *app) claim(w http.ResponseWriter, r *http.Request, u auth.User) {
	var ticketID string
	var newVersion int
	err := pgx.BeginFunc(r.Context(), a.pool, func(tx pgx.Tx) error {
		var claimVersion int
		var fromSub, fromEmail, eventID, eventName, status string
		var ticketVersion int
		err := tx.QueryRow(r.Context(), `SELECT c.ticket_id, c.version, t.owner_sub, t.owner_email, t.event_id, t.event_name, t.status, t.version
			FROM claims c JOIN tickets t ON t.id = c.ticket_id
			WHERE c.token_hash = $1 AND c.claimed_at IS NULL AND c.cancelled_at IS NULL AND c.expires_at > now()
			FOR UPDATE OF c, t`, hashToken(r.PathValue("token"))).
			Scan(&ticketID, &claimVersion, &fromSub, &fromEmail, &eventID, &eventName, &status, &ticketVersion)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && (status != "ACTIVE" || ticketVersion != claimVersion)) {
			return errGone
		}
		if err != nil {
			return err
		}
		if fromSub == u.Sub {
			return errSelf
		}
		if err := tx.QueryRow(r.Context(), `UPDATE tickets SET owner_sub = $2, owner_email = $3, version = version + 1
			WHERE id = $1 RETURNING version`, ticketID, u.Sub, u.Email).Scan(&newVersion); err != nil {
			return err
		}
		if _, err := tx.Exec(r.Context(), `UPDATE claims SET claimed_at = now(), claimed_by = $2 WHERE token_hash = $1`,
			hashToken(r.PathValue("token")), u.Sub); err != nil {
			return err
		}
		return events.Publish(r.Context(), tx, "ticket.transferred", ticketID, map[string]any{
			"ticketId": ticketID, "eventId": eventID, "eventName": eventName, "version": newVersion,
			"fromEmail": fromEmail, "toEmail": u.Email,
		})
	})
	switch {
	case errors.Is(err, errGone):
		httpx.Error(w, http.StatusGone, "this transfer link has expired or was already used")
	case errors.Is(err, errSelf):
		httpx.Error(w, http.StatusConflict, "you already own this ticket")
	case err != nil:
		slog.Error("claim", "err", err)
		httpx.Error(w, http.StatusInternalServerError, "could not claim ticket")
	default:
		httpx.JSON(w, http.StatusOK, map[string]any{"ticketId": ticketID, "version": newVersion})
	}
}

var errSelf = errors.New("self")
