// Package token makes and checks the short-lived entry codes shown as a QR on a ticket.
//
// A code is "EZT1.<payload>.<signature>", both parts base64url. The payload is a tiny JSON
// object naming the ticket, its event, the ticket's current version and an expiry time.
// The ticket service signs with an Ed25519 private key; the verify service holds only the
// public key, so it can check codes but can never create one.
package token

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// Lifetime is how long a code stays valid. Short enough that a screenshot is useless.
const Lifetime = 30 * time.Second

const prefix = "EZT1."

var (
	ErrInvalid = errors.New("invalid code")
	ErrExpired = errors.New("expired code")
)

type Claims struct {
	TicketID string `json:"t"`
	EventID  string `json:"e"`
	Version  int    `json:"v"`
	Expires  int64  `json:"x"` // unix seconds
}

var b64 = base64.RawURLEncoding

// Sign returns a code for the claims.
func Sign(key ed25519.PrivateKey, c Claims) string {
	payload, _ := json.Marshal(c) // a struct of strings and ints cannot fail to marshal
	p := b64.EncodeToString(payload)
	sig := ed25519.Sign(key, []byte(prefix+p))
	return prefix + p + "." + b64.EncodeToString(sig)
}

// Verify checks the signature first, then the expiry. A code with a bad signature is
// always ErrInvalid, whatever its payload says.
func Verify(key ed25519.PublicKey, code string, now time.Time) (Claims, error) {
	var c Claims
	rest, ok := strings.CutPrefix(strings.TrimSpace(code), prefix)
	if !ok {
		return c, ErrInvalid
	}
	p, s, ok := strings.Cut(rest, ".")
	if !ok {
		return c, ErrInvalid
	}
	sig, err := b64.DecodeString(s)
	if err != nil || !ed25519.Verify(key, []byte(prefix+p), sig) {
		return c, ErrInvalid
	}
	payload, err := b64.DecodeString(p)
	if err != nil || json.Unmarshal(payload, &c) != nil || c.TicketID == "" {
		return c, ErrInvalid
	}
	if now.Unix() >= c.Expires {
		return c, ErrExpired
	}
	return c, nil
}

// PrivateKey and PublicKey decode the base64url keys written by scripts/setup.mjs.
func PrivateKey(seed string) (ed25519.PrivateKey, error) {
	b, err := b64.DecodeString(seed)
	if err != nil || len(b) != ed25519.SeedSize {
		return nil, errors.New("TICKET_SIGNING_KEY must be a base64url 32-byte seed")
	}
	return ed25519.NewKeyFromSeed(b), nil
}

func PublicKey(s string) (ed25519.PublicKey, error) {
	b, err := b64.DecodeString(s)
	if err != nil || len(b) != ed25519.PublicKeySize {
		return nil, errors.New("TICKET_PUBLIC_KEY must be a base64url 32-byte key")
	}
	return ed25519.PublicKey(b), nil
}
