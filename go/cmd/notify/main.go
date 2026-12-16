// Notify service: turns events into emails, sent over SMTP to Mailpit (a local fake inbox at
// http://localhost:8025). processed_events makes it one email per event, even when Kafka
// redelivers. It has no HTTP API apart from its health check.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/smtp"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"eztix/internal/db"
	"eztix/internal/events"
	"eztix/internal/httpx"
)

const from = "tickets@eztix.example.test"

var site = os.Getenv("SITE_URL")

func main() {
	ctx, stop := httpx.Context()
	defer stop()
	pool, err := db.Open(ctx, os.Getenv("DATABASE_URL"), "")
	if err != nil {
		slog.Error("startup", "err", err)
		os.Exit(1)
	}
	handlers := map[string]events.Handler{
		"request.allocated":    mail(allocated),
		"request.unsuccessful": mail(unsuccessful),
		"payment.succeeded":    mail(paid),
		"payment.refunded":     mail(refunded),
		"ticket.issued":        mail(issued),
		"ticket.transferred":   mail(transferred),
	}
	topics := make([]string, 0, len(handlers))
	for t := range handlers {
		topics = append(topics, t)
	}
	cl, err := events.Client("notify", topics...)
	if err != nil {
		slog.Error("kafka", "err", err)
		os.Exit(1)
	}
	defer cl.Close()
	go events.Consume(ctx, pool, cl, handlers)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", httpx.Health(pool.Ping))
	if err := httpx.Serve(ctx, mux); err != nil {
		slog.Error("serve", "err", err)
		os.Exit(1)
	}
}

// fields is the union of what the events below carry. Emails are personal data; these events
// carry them only because a message has to be addressed to someone.
type fields struct {
	CustomerEmail  string    `json:"customerEmail"`
	FromEmail      string    `json:"fromEmail"`
	ToEmail        string    `json:"toEmail"`
	EventName      string    `json:"eventName"`
	TicketTypeName string    `json:"ticketTypeName"`
	Quantity       int       `json:"quantity"`
	PayBy          time.Time `json:"payBy"`
	DrawPosition   int       `json:"drawPosition"`
	AmountCents    int64     `json:"amountCents"`
	Description    string    `json:"description"`
	Reason         string    `json:"reason"`
	Tickets        []any     `json:"tickets"`
}

type email struct{ to, subject, body string }

func mail(build func(fields) []email) events.Handler {
	return func(ctx context.Context, _ pgx.Tx, data json.RawMessage) error {
		var f fields
		if err := json.Unmarshal(data, &f); err != nil {
			return err
		}
		for _, m := range build(f) {
			if m.to == "" {
				continue
			}
			// ponytail: an email can be sent twice if the commit fails right after SMTP accepts it;
			// a provider idempotency key fixes that when moving to a real email API.
			if err := send(m); err != nil {
				return err
			}
		}
		return nil
	}
}

func clean(s string) string { return strings.NewReplacer("\r", " ", "\n", " ").Replace(s) }

func send(m email) error {
	msg := "From: EZTix <" + from + ">\r\nTo: " + clean(m.to) + "\r\nSubject: " + clean(m.subject) +
		"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n" + m.body + "\r\n"
	return smtp.SendMail(os.Getenv("SMTP_ADDR"), nil, from, []string{clean(m.to)}, []byte(msg))
}

func money(c int64) string { return fmt.Sprintf("$%d.%02d", c/100, c%100) }

func allocated(f fields) []email {
	return []email{{f.CustomerEmail, "You got tickets for " + f.EventName,
		fmt.Sprintf("Good news: your request for %d x %s was successful.\n\nPay by %s UTC or the tickets go to the next person in the draw.\n\n%s/requests",
			f.Quantity, f.TicketTypeName, f.PayBy.UTC().Format("2 Jan 15:04"), site)}}
}

func unsuccessful(f fields) []email {
	return []email{{f.CustomerEmail, "Ballot result for " + f.EventName,
		fmt.Sprintf("Your request was not successful this time (draw position %d).\n\nIf a winner does not pay in time, the tickets are offered to the next requests in draw order and we will email you.\n\n%s/requests",
			f.DrawPosition, site)}}
}

func paid(f fields) []email {
	return []email{{f.CustomerEmail, "Payment received",
		fmt.Sprintf("We received %s (simulated payment) for %s. Your tickets are being issued.\n\n%s/tickets", money(f.AmountCents), f.Description, site)}}
}

func refunded(f fields) []email {
	return []email{{f.CustomerEmail, "Refund issued",
		fmt.Sprintf("We refunded %s (simulated) for %s. Reason: %s.", money(f.AmountCents), f.Description, f.Reason)}}
}

func issued(f fields) []email {
	return []email{{f.CustomerEmail, "Your tickets for " + f.EventName + " are ready",
		fmt.Sprintf("%d ticket(s) are in your wallet. Show the live QR code at the gate; screenshots stop working after 30 seconds.\n\n%s/tickets", len(f.Tickets), site)}}
}

func transferred(f fields) []email {
	return []email{
		{f.ToEmail, "A ticket for " + f.EventName + " is now yours",
			fmt.Sprintf("A ticket was transferred to you. It is in your wallet:\n\n%s/tickets", site)},
		{f.FromEmail, "Your ticket for " + f.EventName + " was transferred",
			"The ticket you sent was claimed. Codes from your old copy no longer work."},
	}
}
