package mcpserver

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	clerk "github.com/clerk/clerk-sdk-go/v2"
	"github.com/clerk/clerk-sdk-go/v2/jwks"
	jose "github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	mcpauth "github.com/modelcontextprotocol/go-sdk/auth"
	"golang.org/x/sync/singleflight"

	"github.com/samyung0/capy-notebook/server/internal/obs"
)

// clockSkew is the tolerance on a token's times, here and in the SDK's
// expiry check.
const clockSkew = 30 * time.Second

// Key cache: the set is read again after an hour, or when a token names a key
// it lacks (Clerk rotated). Reads are at least a minute apart, whether the
// last one worked or not, so made-up key ids and a Clerk outage cannot drive a
// read per request; a failed read keeps the keys already held.
const (
	keysMaxAge       = time.Hour
	keysMissInterval = time.Minute
	keysFetchTimeout = 10 * time.Second
)

// errKeysUnavailable: no signing key is held, since Clerk has not answered
// since boot.
var errKeysUnavailable = errors.New("token keys unavailable")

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
	// now is the key cache's clock; tests move it.
	now func() time.Time

	refresh singleflight.Group
	mu      sync.Mutex
	keys    map[string]*clerk.JSONWebKey
	// fetchedAt is the last read that worked, triedAt the last read.
	fetchedAt, triedAt time.Time
}

func newVerifier(cfg Config, fetch fetchKeys) *verifier {
	return &verifier{issuer: cfg.Issuer, resource: cfg.ResourceURL, fetch: fetch, now: time.Now}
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
	if header.KeyID == "" {
		return nil, invalid("no key id")
	}
	keys := v.keySet(ctx, header.KeyID)
	key := keys[header.KeyID]
	switch {
	case key == nil && len(keys) == 0:
		return nil, errKeysUnavailable
	case key == nil:
		return nil, invalid("unknown signing key")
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
	slices.Sort(scopes)
	return &mcpauth.TokenInfo{
		UserID:     claims.Subject,
		Scopes:     scopes,
		Expiration: claims.Expiry.Time(),
		Extra:      map[string]any{"client_id": claims.ClientID},
	}, nil
}

func invalid(reason string) error { return fmt.Errorf("%w: %s", mcpauth.ErrInvalidToken, reason) }

// keySet returns the signing keys, read again first when they are over an
// hour old or lack kid and the last read was over a minute ago. Concurrent
// callers share one read, and none holds the mutex during it. A failed read
// keeps the keys held. An empty kid asks only for some keys.
func (v *verifier) keySet(ctx context.Context, kid string) map[string]*clerk.JSONWebKey {
	v.mu.Lock()
	keys, due := v.keys, v.now().Sub(v.triedAt) >= keysMissInterval
	stale := len(keys) == 0 || v.now().Sub(v.fetchedAt) >= keysMaxAge || (kid != "" && keys[kid] == nil)
	v.mu.Unlock()
	if !stale || !due {
		return keys
	}
	v.refresh.Do("keys", func() (any, error) {
		v.mu.Lock()
		due := v.now().Sub(v.triedAt) >= keysMissInterval
		v.mu.Unlock()
		if due {
			v.read(ctx)
		}
		return nil, nil
	})
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.keys
}

// read fetches the key set once, detached from the caller's cancellation,
// since the callers waiting on it share the answer.
func (v *verifier) read(ctx context.Context) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), keysFetchTimeout)
	defer cancel()
	fetched, err := v.fetch(ctx)
	v.mu.Lock()
	defer v.mu.Unlock()
	v.triedAt = v.now()
	if err != nil {
		obs.Log(ctx).Error("mcp: read Clerk signing keys", "error", err, "keys_held", len(v.keys))
		return
	}
	keys := map[string]*clerk.JSONWebKey{}
	for _, key := range fetched {
		if key != nil && key.Algorithm == string(jose.RS256) {
			keys[key.KeyID] = key
		}
	}
	v.keys, v.fetchedAt = keys, v.triedAt
}

// available answers 503 to a request with a token while no signing key is
// held, so a token is never refused as invalid only because Clerk is down.
func (v *verifier) available(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" && len(v.keySet(r.Context(), "")) == 0 {
			w.Header().Set("Retry-After", strconv.Itoa(int(keysMissInterval.Seconds())))
			writeJSON(w, http.StatusServiceUnavailable, "token_keys_unavailable",
				"Capy cannot check tokens right now; try again shortly.")
			return
		}
		next.ServeHTTP(w, r)
	})
}
