package auth_test

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	jose "github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"

	"github.com/samyung0/capy-notebook/server/internal/auth"
)

// Security regression (todo-mcp.md §2, Fable review blocker 1): the session
// path takes only Clerk session tokens. A token Clerk signed for an OAuth
// client (aud, scope, scp or client_id, no sid) is refused, so an MCP token
// never reaches the app API.
func TestSessionPathRefusesOAuthShapedTokens(t *testing.T) {
	f := startFakeClerk(t)
	handler := auth.Middleware(auth.Config{
		SecretKey: "sk_test_fake",
		Store:     liveSessionStore{},
	})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	signer, err := jose.NewSigner(jose.SigningKey{
		Algorithm: jose.RS256, Key: jose.JSONWebKey{Key: f.key, KeyID: f.kid},
	}, (&jose.SignerOptions{}).WithType("JWT"))
	if err != nil {
		t.Fatal(err)
	}
	status := func(extra map[string]any) int {
		t.Helper()
		now := time.Now()
		raw, err := jwt.Signed(signer).Claims(jwt.Claims{
			Subject: "u_oauth", Issuer: "https://clerk.example.test",
			IssuedAt: jwt.NewNumericDate(now), NotBefore: jwt.NewNumericDate(now.Add(-time.Minute)),
			Expiry: jwt.NewNumericDate(now.Add(time.Hour)),
		}).Claims(extra).Serialize()
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		req.Header.Set("Authorization", "Bearer "+raw)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec.Code
	}
	if got := status(map[string]any{"sid": "sess_1"}); got != http.StatusNoContent {
		t.Fatalf("session token: %d, want 204", got)
	}
	for name, extra := range map[string]map[string]any{
		"no sid":    {},
		"aud":       {"sid": "sess_1", "aud": "https://mcp.example.test/mcp"},
		"scope":     {"sid": "sess_1", "scope": "capy:read"},
		"scp":       {"sid": "sess_1", "scp": []string{"capy:read"}},
		"client_id": {"sid": "sess_1", "client_id": "https://client.example.test/meta"},
		"null aud":  {"sid": "sess_1", "aud": nil},
		"mcp token": {"aud": "https://mcp.example.test/mcp", "scope": "capy:read", "client_id": "c_1"},
	} {
		if got := status(extra); got != http.StatusUnauthorized {
			t.Errorf("%s: %d, want 401", name, got)
		}
	}
}
