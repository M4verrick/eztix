package token

import (
	"crypto/ed25519"
	"crypto/rand"
	"strings"
	"testing"
	"time"
)

func keys(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return pub, priv
}

func TestSignThenVerify(t *testing.T) {
	pub, priv := keys(t)
	now := time.Unix(1_800_000_000, 0)
	want := Claims{TicketID: "t1", EventID: "e1", Version: 3, Expires: now.Add(Lifetime).Unix()}
	got, err := Verify(pub, Sign(priv, want), now)
	if err != nil || got != want {
		t.Fatalf("got %+v, %v", got, err)
	}
}

func TestExpiredCodeRefused(t *testing.T) {
	pub, priv := keys(t)
	now := time.Unix(1_800_000_000, 0)
	code := Sign(priv, Claims{TicketID: "t1", EventID: "e1", Version: 1, Expires: now.Add(Lifetime).Unix()})
	if _, err := Verify(pub, code, now.Add(Lifetime)); err != ErrExpired {
		t.Fatalf("want ErrExpired, got %v", err)
	}
}

func TestTamperedPayloadRefused(t *testing.T) {
	pub, priv := keys(t)
	now := time.Unix(1_800_000_000, 0)
	code := Sign(priv, Claims{TicketID: "t1", EventID: "e1", Version: 1, Expires: now.Add(Lifetime).Unix()})
	// Swap in a payload claiming a later expiry and another ticket, keeping the old signature.
	forged := Sign(priv, Claims{TicketID: "t2", EventID: "e1", Version: 1, Expires: now.Add(time.Hour).Unix()})
	parts, forgedParts := strings.Split(code, "."), strings.Split(forged, ".")
	tampered := parts[0] + "." + forgedParts[1] + "." + parts[2]
	if _, err := Verify(pub, tampered, now); err != ErrInvalid {
		t.Fatalf("want ErrInvalid, got %v", err)
	}
}

func TestOtherKeyRefused(t *testing.T) {
	pub, _ := keys(t)
	_, otherPriv := keys(t)
	now := time.Unix(1_800_000_000, 0)
	code := Sign(otherPriv, Claims{TicketID: "t1", EventID: "e1", Version: 1, Expires: now.Add(Lifetime).Unix()})
	if _, err := Verify(pub, code, now); err != ErrInvalid {
		t.Fatalf("want ErrInvalid, got %v", err)
	}
}

func TestGarbageRefused(t *testing.T) {
	pub, _ := keys(t)
	for _, code := range []string{"", "hello", "EZT1.", "EZT1.abc", "EZT1.abc.def", "EZT2.a.b"} {
		if _, err := Verify(pub, code, time.Now()); err != ErrInvalid {
			t.Errorf("%q: want ErrInvalid, got %v", code, err)
		}
	}
}
