package auth

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	clerk "github.com/clerk/clerk-sdk-go/v2"
	clerkhttp "github.com/clerk/clerk-sdk-go/v2/http"
	"github.com/clerk/clerk-sdk-go/v2/user"
)

// Header names for the E2E-only identity bypass. Enabled only when Config.E2EAuth
// is true and Config.E2ESecret is non-empty; production must leave both unset.
const (
	HeaderE2EUserID = "X-E2E-User-Id"
	HeaderE2ESecret = "X-E2E-Secret"
)

// Config drives auth middleware behaviour.
type Config struct {
	SecretKey    string
	Disabled     bool // AUTH_DISABLED=true → use DevUserID without JWT
	DevUserID    string
	Store        UserStore
	PublicPrefix []string // path prefixes that skip auth
	// Read-only resource routes may be anonymous; handlers still enforce each
	// resource's private/link/public visibility. Requests that carry credentials
	// (Authorization or E2E headers) are still authenticated so owners keep
	// their identity on private GETs.
	PublicReadPrefix []string
	// E2EAuth enables the X-E2E-User-Id / X-E2E-Secret identity headers.
	// Must only be true in the disposable E2E environment.
	E2EAuth    bool
	E2ESecret  string
	E2EUserIDs []string
	// AuthorizedParties are the browser origins whose Clerk session tokens are
	// accepted (the token's azp claim). A token minted for another origin is
	// refused; a token without azp (Backend API) and an empty list are not
	// checked.
	AuthorizedParties []string
}

// UserStore lazily provisions users on first authenticated request and reports
// whether the account may still hold a session.
type UserStore interface {
	// ClerkSession is AccountSessionAllowed for a Clerk identity in the same
	// read, plus what the request must provision: readProfile when the identity
	// has no local row or this request claimed the hourly profile refresh,
	// starterPending while the one-time starter workspace is missing.
	ClerkSession(ctx context.Context, userID string) (allowed bool, code string, readProfile, starterPending bool, err error)
	// UpsertUserFromClerk returns true while the one-time starter workspace is
	// still pending.
	UpsertUserFromClerk(ctx context.Context, id, name, email, avatarURL string) (bool, error)
	CreateDefaultWorkspace(ctx context.Context, userID string) error
	// UserProvisioned distinguishes an existing local account from an identity
	// whose first-request provisioning has not completed.
	UserProvisioned(ctx context.Context, userID string) (bool, error)
	// AccountSessionAllowed reports whether the account may hold a session at
	// all. code is a machine-readable reason when it may not. The verdict is
	// reduced to a bool here so this package stays free of the store types.
	AccountSessionAllowed(ctx context.Context, userID string) (allowed bool, code string, err error)
}

func isPublic(path string, prefixes []string) bool {
	for _, p := range prefixes {
		if path == p || strings.HasPrefix(path, p) {
			return true
		}
	}
	return false
}

func hasBearer(r *http.Request) bool {
	auth := r.Header.Get("Authorization")
	return strings.HasPrefix(strings.ToLower(auth), "bearer ") && len(auth) > len("Bearer ")
}

func hasE2EHeaders(r *http.Request) bool {
	return r.Header.Get(HeaderE2EUserID) != "" || r.Header.Get(HeaderE2ESecret) != ""
}

// tryE2EAuth validates E2E headers when enabled. ok=true means the request is
// authenticated as userID. errWritten=true means a 401 response was already sent.
func tryE2EAuth(w http.ResponseWriter, r *http.Request, cfg Config) (userID string, ok, errWritten bool) {
	if !cfg.E2EAuth {
		if hasE2EHeaders(r) {
			writeUnauthorized(w)
			return "", false, true
		}
		return "", false, false
	}
	if cfg.E2ESecret == "" {
		writeUnauthorized(w)
		return "", false, true
	}
	secret := r.Header.Get(HeaderE2ESecret)
	userID = strings.TrimSpace(r.Header.Get(HeaderE2EUserID))
	if secret == "" && userID == "" {
		return "", false, false
	}
	if secret != cfg.E2ESecret || userID == "" {
		writeUnauthorized(w)
		return "", false, true
	}
	allowed := false
	for _, id := range cfg.E2EUserIDs {
		if userID == id {
			allowed = true
			break
		}
	}
	if !allowed {
		writeUnauthorized(w)
		return "", false, true
	}
	return userID, true, false
}

func sessionAllowed(w http.ResponseWriter, r *http.Request, store UserStore, userID string) bool {
	if store == nil {
		return true
	}
	allowed, code, err := store.AccountSessionAllowed(r.Context(), userID)
	if err != nil {
		writeSessionUnavailable(w)
		return false
	}
	if !allowed {
		writeAccountForbidden(w, code)
		return false
	}
	return true
}

// Middleware validates Clerk JWTs (or bypasses when Disabled / E2E auth).
func Middleware(cfg Config) func(http.Handler) http.Handler {
	if cfg.DevUserID == "" {
		cfg.DevUserID = "u_1"
	}
	public := append([]string{
		"/healthz",
		"/webhooks/clerk",
		"/webhooks/stripe",
	}, cfg.PublicPrefix...)

	if cfg.SecretKey != "" {
		clerk.SetKey(cfg.SecretKey)
	}

	var clerkMW func(http.Handler) http.Handler
	if cfg.SecretKey != "" && !cfg.Disabled {
		clerkMW = clerkhttp.WithHeaderAuthorization(
			clerkhttp.AuthorizedPartyMatches(cfg.AuthorizedParties...),
			clerkhttp.CustomClaimsConstructor(SessionMarkers),
		)
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if isPublic(r.URL.Path, public) {
				next.ServeHTTP(w, r)
				return
			}

			// Only /api/* requires auth (except public prefixes above).
			if !strings.HasPrefix(r.URL.Path, "/api/") {
				next.ServeHTTP(w, r)
				return
			}

			// An in-process request from the MCP chain, which already checked
			// the token, the account and the connection.
			if userID := dispatchedUser(r.Context()); userID != "" {
				next.ServeHTTP(w, r.WithContext(WithUserID(r.Context(), userID)))
				return
			}

			publicRead := (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
				isPublic(r.URL.Path, cfg.PublicReadPrefix)
			wantsCredentials := hasBearer(r) || hasE2EHeaders(r)

			// Local development is a single-user authenticated environment.
			// Apply DevUserID before anonymous-public-read handling so private
			// resources remain available when Clerk is intentionally disabled.
			if cfg.Disabled && !cfg.E2EAuth {
				if hasE2EHeaders(r) {
					writeUnauthorized(w)
					return
				}
				if !sessionAllowed(w, r, cfg.Store, cfg.DevUserID) {
					return
				}
				next.ServeHTTP(w, r.WithContext(WithUserID(r.Context(), cfg.DevUserID)))
				return
			}

			// Anonymous public reads: no credentials → empty user id; handlers
			// enforce private/link/public themselves.
			if publicRead && !wantsCredentials {
				next.ServeHTTP(w, r)
				return
			}

			if userID, ok, written := tryE2EAuth(w, r, cfg); written {
				return
			} else if ok {
				if !sessionAllowed(w, r, cfg.Store, userID) {
					return
				}
				next.ServeHTTP(w, r.WithContext(WithUserID(r.Context(), userID)))
				return
			}

			if cfg.E2EAuth {
				// Protected E2E routes require an allowlisted identity header.
				writeUnauthorized(w)
				return
			}

			if clerkMW == nil {
				writeUnauthorized(w)
				return
			}

			clerkMW(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				claims, ok := clerk.SessionClaimsFromContext(r.Context())
				if !ok || claims == nil || claims.Subject == "" || !SessionToken(claims) {
					writeUnauthorized(w)
					return
				}
				userID := claims.Subject
				if cfg.Store != nil && !admitClerkIdentity(w, r, cfg.Store, userID, profileFromSession) {
					return
				}
				next.ServeHTTP(w, r.WithContext(WithUserID(r.Context(), userID)))
			})).ServeHTTP(w, r)
		})
	}
}

// oauthMarkers are claims an OAuth access token carries and a Clerk session
// token never does. clerk-sdk-go checks no audience and accepts a token
// without azp, so an MCP token Clerk signs would otherwise pass as a session
// (todo-mcp.md §2). Any value, null included, counts as present.
type oauthMarkers struct {
	Audience json.RawMessage `json:"aud"`
	Scope    json.RawMessage `json:"scope"`
	Scopes   json.RawMessage `json:"scp"`
	ClientID json.RawMessage `json:"client_id"`
}

// SessionMarkers is the custom claims constructor every Clerk session check
// passes to clerk-sdk-go (the gateway's and the Ops API's), so SessionToken
// can see the OAuth markers.
func SessionMarkers(context.Context) any { return &oauthMarkers{} }

// SessionToken admits only a session token: it names its session (sid) and
// carries no OAuth marker. The claims must come from a check that passed
// SessionMarkers. A token without azp stays accepted (Epo 2026-10-21).
func SessionToken(claims *clerk.SessionClaims) bool {
	markers, ok := claims.Custom.(*oauthMarkers)
	return ok && claims.SessionID != "" && len(markers.Audience) == 0 && len(markers.Scope) == 0 &&
		len(markers.Scopes) == 0 && len(markers.ClientID) == 0
}

type profileFetcher func(context.Context, string) (name, email, avatar string, err error)

// admitClerkIdentity applies the account boundary to a verified Clerk identity.
// One read per request carries the lifecycle verdict; the Clerk profile is read
// only to provision the account and then at most hourly (Epo 2026-10-17). A
// purged, suspended or deletion-pending account is refused here rather than per
// handler, on every request, so a Clerk token that outlived the state change
// cannot reach any route; store failures fail closed with 503.
func admitClerkIdentity(
	w http.ResponseWriter,
	r *http.Request,
	store UserStore,
	userID string,
	fetch profileFetcher,
) bool {
	ctx := r.Context()
	allowed, code, readProfile, starterPending, err := store.ClerkSession(ctx, userID)
	if err != nil {
		writeSessionUnavailable(w)
		return false
	}
	if !allowed {
		writeAccountForbidden(w, code)
		return false
	}
	if !readProfile && !starterPending {
		return true
	}
	if readProfile {
		err = syncClerkAccount(ctx, store, userID, fetch)
	} else {
		err = store.CreateDefaultWorkspace(ctx, userID)
	}
	if err != nil {
		writeSessionUnavailable(w)
		return false
	}
	// Provisioning can race a deletion or suspension; admit the state it left.
	return sessionAllowed(w, r, store, userID)
}

var errAccountNotProvisioned = errors.New("account not provisioned")

// syncClerkAccount keeps profile refresh best-effort for an existing local
// account, but refuses a first request while its local identity is still
// unknown. A concurrent successful provision wins because the final existence
// check observes that row and lets both requests continue.
func syncClerkAccount(
	ctx context.Context,
	store UserStore,
	userID string,
	fetch profileFetcher,
) error {
	name, email, avatar, profileErr := fetch(ctx, userID)
	if profileErr == nil {
		needsDefaultWorkspace, upsertErr := store.UpsertUserFromClerk(ctx, userID, name, email, avatar)
		if upsertErr == nil {
			if needsDefaultWorkspace {
				if err := store.CreateDefaultWorkspace(ctx, userID); err != nil {
					return err
				}
			}
			return nil
		}
	}

	provisioned, err := store.UserProvisioned(ctx, userID)
	if err != nil {
		return err
	}
	if !provisioned {
		return errAccountNotProvisioned
	}
	// The profile refresh is best-effort for an existing account, but a pending
	// starter workspace is not. Its durable marker makes this a cheap no-op once
	// the one-time provision completed.
	return store.CreateDefaultWorkspace(ctx, userID)
}

func profileFromSession(ctx context.Context, userID string) (name, email, avatar string, err error) {
	u, err := user.Get(ctx, userID)
	if err != nil {
		return "", "", "", err
	}
	if u == nil {
		return "", "", "", errors.New("Clerk profile unavailable")
	}
	name = ProfileName(u.FirstName, u.LastName, u.Username)
	email = PrimaryVerifiedEmail(u.PrimaryEmailAddressID, u.EmailAddresses)
	if u.HasImage && u.ImageURL != nil {
		avatar = *u.ImageURL
	}
	return name, email, avatar, nil
}

// ProfileName is a Clerk profile's name for a new account, the same for the
// sign-in sync and the webhook: first and last name, else the username, else
// "" so the store names the account after its email's local part (human
// authorization, 2026-10-21).
func ProfileName(first, last, username *string) string {
	parts := []string{}
	for _, part := range []*string{first, last} {
		if part != nil {
			parts = append(parts, *part)
		}
	}
	name := strings.TrimSpace(strings.Join(parts, " "))
	if name == "" && username != nil {
		name = strings.TrimSpace(*username)
	}
	return name
}

// PrimaryVerifiedEmail is the account's primary address when Clerk has
// verified it, otherwise "" (human authorization, 2026-10-19 10a): an
// unconfirmed address, even one listed first, never becomes users.email.
func PrimaryVerifiedEmail(primaryID *string, addresses []*clerk.EmailAddress) string {
	if primaryID == nil {
		return ""
	}
	for _, address := range addresses {
		if address != nil && address.ID == *primaryID &&
			address.Verification != nil && address.Verification.Status == "verified" {
			return address.EmailAddress
		}
	}
	return ""
}

func writeUnauthorized(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusUnauthorized)
	_ = json.NewEncoder(w).Encode(map[string]string{"message": "unauthorized"})
}

func writeSessionUnavailable(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"code":    "account_state_unavailable",
		"message": "account state unavailable",
	})
}

// writeAccountForbidden reports a valid identity whose account may not hold a
// session. The code lets the frontend route to the matching screen instead of
// treating it as a generic auth failure and looping through sign-in.
func writeAccountForbidden(w http.ResponseWriter, code string) {
	if code == "" {
		code = "account_locked"
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusForbidden)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"code":    code,
		"message": "account unavailable",
	})
}
