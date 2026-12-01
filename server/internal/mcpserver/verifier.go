package mcpserver

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	clerk "github.com/clerk/clerk-sdk-go/v2"
	"github.com/clerk/clerk-sdk-go/v2/jwks"
	jose "github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	mcpauth "github.com/modelcontextprotocol/go-sdk/auth"

	"github.com/samyung0/capy-notebook/server/internal/obs"
)

// clockSkew is the tolerance on a token's times, here and in the SDK's
// expiry check.
const clockSkew = 30 * time.Second

// Key cache: the set is read again after an hour, or when a token names a key
// it lacks (Clerk rotated), at most once a minute so made-up key ids cannot
// drive a read per request.
const (
	keysMaxAge       = time.Hour
	keysMissInterval = time.Minute
)

// fetchKeys reads Clerk's signing keys.
type fetchKeys func(context.Context) ([]*clerk.JSONWebKey, error)

// clerkKeys reads the instance's JWKS through the Backend API with
// CLERK_SECRET_KEY, as the session middleware does.
func clerkKeys(ctx context.Context) ([]*clerk.JSONWebKey, error) {
	set, err := (&jwks.Client{Backend: clerk.GetBackend()}).Get(ctx, &jwks.GetParams{})
	if err != nil {
		return nil, err
	}
	return set.Keys, nil
}

// accessClaims are the claims of a Clerk OAuth access token (RFC 9068
// profile): Clerk sends scopes as a space-separated scope, an scp array, or
// both.
type accessClaims struct {
	jwt.Claims
	ClientID string   `json:"client_id"`
	Scope    string   `json:"scope"`
	Scp      []string `json:"scp"`
}

// verifier checks a bearer token for /mcp: a JWT access token (typ at+jwt)
// signed by a Clerk instance key, from the configured issuer, unexpired, with
// the MCP resource URL in aud, a subject, a client id and a Capy scope. A
// Clerk session token fails on typ and aud.
type verifier struct {
	issuer, resource string
	fetch            fetchKeys

	mu        sync.Mutex
	keys      map[string]*clerk.JSONWebKey
	fetchedAt time.Time
}

func newVerifier(cfg Config, fetch fetchKeys) *verifier {
	return &verifier{issuer: cfg.Issuer, resource: cfg.ResourceURL, fetch: fetch}
}

// Verify is the SDK's TokenVerifier. TokenInfo.UserID is the Clerk user id,
// Scopes the Capy scopes granted and Extra["client_id"] the OAuth client.
func (v *verifier) Verify(ctx context.Context, raw string, _ *http.Request) (*mcpauth.TokenInfo, error) {
	token, err := jwt.ParseSigned(raw, []jose.SignatureAlgorithm{jose.RS256})
	if err != nil || len(token.Headers) != 1 {
		return nil, invalid("not a signed JWT")
	}
	header := token.Headers[0]
	if typ, _ := header.ExtraHeaders[jose.HeaderType].(string); !strings.EqualFold(typ, "at+jwt") &&
		!strings.EqualFold(typ, "application/at+jwt") {
		return nil, invalid("not an OAuth access token")
	}
	key, err := v.key(ctx, header.KeyID)
	if err != nil {
		return nil, err
	}
	var claims accessClaims
	if err := token.Claims(key.Key, &claims); err != nil {
		return nil, invalid("bad signature")
	}
	if claims.Expiry == nil {
		return nil, invalid("no expiry")
	}
	if err := claims.ValidateWithLeeway(jwt.Expected{Issuer: v.issuer, Time: time.Now()}, clockSkew); err != nil {
		return nil, invalid(err.Error())
	}
	if !slices.Contains([]string(claims.Audience), v.resource) {
		return nil, invalid("audience is not this server")
	}
	if claims.Subject == "" || claims.ClientID == "" {
		return nil, invalid("no subject or client")
	}
	var scopes []string
	for _, scope := range append(strings.Fields(claims.Scope), claims.Scp...) {
		if (scope == ScopeRead || scope == ScopeWrite) && !slices.Contains(scopes, scope) {
			scopes = append(scopes, scope)
		}
	}
	if len(scopes) == 0 {
		return nil, invalid("no Capy scope")
	}
	return &mcpauth.TokenInfo{
		UserID:     claims.Subject,
		Scopes:     scopes,
		Expiration: claims.Expiry.Time(),
		Extra:      map[string]any{"client_id": claims.ClientID},
	}, nil
}

func invalid(reason string) error { return fmt.Errorf("%w: %s", mcpauth.ErrInvalidToken, reason) }

// key returns the signing key a token names.
func (v *verifier) key(ctx context.Context, kid string) (*clerk.JSONWebKey, error) {
	if kid == "" {
		return nil, invalid("no key id")
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	age := time.Since(v.fetchedAt)
	if key := v.keys[kid]; key != nil && age < keysMaxAge {
		return key, nil
	}
	if v.keys != nil && age < keysMissInterval {
		return nil, invalid("unknown signing key")
	}
	keys, err := v.fetch(ctx)
	if err != nil {
		obs.Log(ctx).Error("mcp: read Clerk signing keys", "error", err)
		return nil, errors.New("token keys unavailable")
	}
	v.keys, v.fetchedAt = map[string]*clerk.JSONWebKey{}, time.Now()
	for _, key := range keys {
		if key != nil && key.Algorithm == string(jose.RS256) {
			v.keys[key.KeyID] = key
		}
	}
	if key := v.keys[kid]; key != nil {
		return key, nil
	}
	return nil, invalid("unknown signing key")
}
