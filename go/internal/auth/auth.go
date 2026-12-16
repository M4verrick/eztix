// Package auth checks Keycloak access tokens on every API request.
//
// The token's issuer is the browser-facing URL (http://localhost:8088/auth/...), but the
// signing keys are fetched over the internal network (http://keycloak:8080/...). go-oidc
// lets us set both separately, which is exactly that split.
package auth

import (
	"context"
	"net/http"
	"os"
	"slices"
	"strings"

	"github.com/coreos/go-oidc/v3/oidc"

	"eztix/internal/httpx"
)

type User struct {
	Sub   string
	Email string
	Roles []string
}

func (u User) Has(role string) bool { return slices.Contains(u.Roles, role) }

type Verifier struct{ v *oidc.IDTokenVerifier }

// FromEnv builds a verifier from OIDC_ISSUER, OIDC_JWKS_URL and OIDC_AUDIENCE.
// It checks signature, issuer, expiry and that the audience includes our API.
func FromEnv(ctx context.Context) *Verifier {
	keys := oidc.NewRemoteKeySet(ctx, os.Getenv("OIDC_JWKS_URL"))
	return &Verifier{oidc.NewVerifier(os.Getenv("OIDC_ISSUER"), keys, &oidc.Config{ClientID: os.Getenv("OIDC_AUDIENCE")})}
}

func (v *Verifier) user(r *http.Request) (User, bool) {
	raw, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok {
		return User{}, false
	}
	tok, err := v.v.Verify(r.Context(), raw)
	if err != nil {
		return User{}, false
	}
	var c struct {
		Sub         string `json:"sub"`
		Email       string `json:"email"`
		RealmAccess struct {
			Roles []string `json:"roles"`
		} `json:"realm_access"`
	}
	if tok.Claims(&c) != nil || c.Sub == "" {
		return User{}, false
	}
	return User{Sub: c.Sub, Email: c.Email, Roles: c.RealmAccess.Roles}, true
}

// Require wraps a handler: 401 without a valid token, 403 without the role.
func (v *Verifier) Require(role string, h func(http.ResponseWriter, *http.Request, User)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		u, ok := v.user(r)
		if !ok {
			httpx.Error(w, http.StatusUnauthorized, "sign in required")
			return
		}
		if !u.Has(role) {
			httpx.Error(w, http.StatusForbidden, "missing role "+role)
			return
		}
		h(w, r, u)
	}
}
