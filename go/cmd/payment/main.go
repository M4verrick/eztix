// Payment service: SIMULATED card payments. It never sees or accepts card numbers; the buyer
// chooses "pay successfully" or "card declined". Where Stripe would plug in:
//   - createSession would create a Stripe Checkout Session (with the order id as the
//     idempotency key) and return its URL instead of our own session id;
//   - the /pay endpoint would be replaced by a Stripe webhook ("checkout.session.completed"),
//     verified with the webhook signing secret, that records the payment;
//   - refund would call the Stripe Refunds API.
package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"eztix/internal/auth"
	"eztix/internal/db"
	"eztix/internal/events"
	"eztix/internal/httpx"
)

//go:embed schema.sql
var schema string

type session struct {
	ID          string `json:"id"`
	OrderID     string `json:"orderId"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
	Status      string `json:"status"` // OPEN, SUCCEEDED, REFUNDED
	LastError   string `json:"lastError,omitempty"`
	customerSub string
	email       string
}

type app struct{ pool *pgxpool.Pool }

func main() {
	ctx, stop := httpx.Context()
	defer stop()
	pool, err := db.Open(ctx, os.Getenv("DATABASE_URL"), schema)
	if err != nil {
		slog.Error("startup", "err", err)
		os.Exit(1)
	}
	cl, err := events.Client("payment", "order.payment_rejected")
	if err != nil {
		slog.Error("kafka", "err", err)
		os.Exit(1)
	}
	defer cl.Close()
	a := &app{pool}
	go events.Relay(ctx, pool, cl)
	go events.Consume(ctx, pool, cl, map[string]events.Handler{"order.payment_rejected": a.refund})

	v := auth.FromEnv(ctx)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", httpx.Health(pool.Ping))
	// Internal: called by the order service (not routed by the gateway), with the buyer's token forwarded.
	mux.HandleFunc("POST /internal/checkout-sessions", v.Require("buyer", a.createSession))
	mux.HandleFunc("GET /api/payments/sessions/{id}", v.Require("buyer", a.getSession))
	mux.HandleFunc("POST /api/payments/sessions/{id}/pay", v.Require("buyer", a.pay))
	if err := httpx.Serve(ctx, mux); err != nil {
		slog.Error("serve", "err", err)
		os.Exit(1)
	}
}

const cols = `id, order_id, amount_cents, description, status, last_error, customer_sub, customer_email`

func scan(row pgx.Row) (s session, err error) {
	err = row.Scan(&s.ID, &s.OrderID, &s.AmountCents, &s.Description, &s.Status, &s.LastError, &s.customerSub, &s.email)
	return
}

// createSession is idempotent per order: asking twice returns the same session.
func (a *app) createSession(w http.ResponseWriter, r *http.Request, u auth.User) {
	var in struct {
		OrderID     string `json:"orderId"`
		AmountCents int64  `json:"amountCents"`
		Description string `json:"description"`
	}
	if !httpx.Decode(w, r, &in) {
		return
	}
	if in.OrderID == "" || in.AmountCents <= 0 {
		httpx.Error(w, http.StatusBadRequest, "orderId and a positive amountCents are required")
		return
	}
	s, err := scan(a.pool.QueryRow(r.Context(), `
		WITH ins AS (
		  INSERT INTO sessions (order_id, amount_cents, description, customer_sub, customer_email)
		  VALUES ($1, $2, $3, $4, $5) ON CONFLICT (order_id) DO NOTHING RETURNING `+cols+`)
		SELECT `+cols+` FROM ins UNION ALL SELECT `+cols+` FROM sessions WHERE order_id = $1 LIMIT 1`,
		in.OrderID, in.AmountCents, in.Description, u.Sub, u.Email))
	if err != nil {
		slog.Error("create session", "err", err)
		httpx.Error(w, http.StatusInternalServerError, "could not create session")
		return
	}
	if s.customerSub != u.Sub {
		httpx.Error(w, http.StatusForbidden, "not your order")
		return
	}
	httpx.JSON(w, http.StatusOK, s)
}

func (a *app) own(w http.ResponseWriter, r *http.Request, q pgx.Row, u auth.User) (session, bool) {
	s, err := scan(q)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && s.customerSub != u.Sub) {
		httpx.Error(w, http.StatusNotFound, "payment session not found") // same answer for "not yours"
		return s, false
	}
	if err != nil {
		slog.Error("load session", "err", err)
		httpx.Error(w, http.StatusInternalServerError, "could not load session")
		return s, false
	}
	return s, true
}

func (a *app) getSession(w http.ResponseWriter, r *http.Request, u auth.User) {
	id, ok := httpx.PathID(w, r, "id")
	if !ok {
		return
	}
	if s, ok := a.own(w, r, a.pool.QueryRow(r.Context(), `SELECT `+cols+` FROM sessions WHERE id = $1`, id), u); ok {
		httpx.JSON(w, http.StatusOK, s)
	}
}

// pay simulates the card network's answer. Only two outcomes exist; no card details are taken.
// It does not check the order's deadline on purpose: the order service decides, and refunds a
// payment that arrives too late (see refund).
func (a *app) pay(w http.ResponseWriter, r *http.Request, u auth.User) {
	id, ok := httpx.PathID(w, r, "id")
	if !ok {
		return
	}
	var in struct {
		Outcome string `json:"outcome"` // "success" or "declined"
	}
	if !httpx.Decode(w, r, &in) {
		return
	}
	if in.Outcome != "success" && in.Outcome != "declined" {
		httpx.Error(w, http.StatusBadRequest, `outcome must be "success" or "declined"`)
		return
	}
	var out session
	status := http.StatusOK
	err := pgx.BeginFunc(r.Context(), a.pool, func(tx pgx.Tx) error {
		s, ok := a.own(w, r, tx.QueryRow(r.Context(), `SELECT `+cols+` FROM sessions WHERE id = $1 FOR UPDATE`, id), u)
		if !ok {
			status = 0 // response already written
			return nil
		}
		out = s
		if s.Status != "OPEN" {
			return nil // already paid (or refunded): paying twice is a no-op, never a second charge
		}
		if in.Outcome == "declined" {
			out.LastError, status = "card_declined", http.StatusPaymentRequired
			_, err := tx.Exec(r.Context(), `UPDATE sessions SET last_error = 'card_declined', updated_at = now() WHERE id = $1`, s.ID)
			return err
		}
		out.Status, out.LastError = "SUCCEEDED", ""
		if _, err := tx.Exec(r.Context(), `UPDATE sessions SET status = 'SUCCEEDED', last_error = '', paid_at = now(), updated_at = now() WHERE id = $1`, s.ID); err != nil {
			return err
		}
		return events.Publish(r.Context(), tx, "payment.succeeded", s.OrderID, map[string]any{
			"paymentId": s.ID, "orderId": s.OrderID, "amountCents": s.AmountCents,
			"customerEmail": s.email, "description": s.Description,
		})
	})
	if err != nil {
		slog.Error("pay", "err", err)
		httpx.Error(w, http.StatusInternalServerError, "payment failed")
		return
	}
	if status != 0 {
		httpx.JSON(w, status, out)
	}
}

// refund runs when the order service rejects a payment (e.g. it arrived after the order expired).
func (a *app) refund(ctx context.Context, tx pgx.Tx, data json.RawMessage) error {
	var in struct {
		PaymentID string `json:"paymentId"`
		OrderID   string `json:"orderId"`
		Reason    string `json:"reason"`
	}
	if err := json.Unmarshal(data, &in); err != nil {
		return err
	}
	var amount int64
	var email, desc string
	err := tx.QueryRow(ctx, `UPDATE sessions SET status = 'REFUNDED', refunded_at = now(), updated_at = now()
		WHERE id = $1 AND status = 'SUCCEEDED' RETURNING amount_cents, customer_email, description`, in.PaymentID).Scan(&amount, &email, &desc)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // not paid, or already refunded
	}
	if err != nil {
		return err
	}
	return events.Publish(ctx, tx, "payment.refunded", in.OrderID, map[string]any{
		"paymentId": in.PaymentID, "orderId": in.OrderID, "amountCents": amount,
		"customerEmail": email, "description": desc, "reason": in.Reason,
	})
}
