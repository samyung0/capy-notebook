package ops

import (
	"context"
	"errors"
	"net/http"
	"strings"

	clerk "github.com/clerk/clerk-sdk-go/v2"
	clerkjwt "github.com/clerk/clerk-sdk-go/v2/jwt"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type CloudflareVerifier interface {
	Verify(context.Context, string) (AccessIdentity, error)
}

type ClerkVerifier interface {
	Verify(context.Context, string) (string, error)
}

type OperatorDirectory interface {
	Lookup(context.Context, string) (Principal, error)
	Touch(context.Context, string) error
}

// clerkVerifier accepts a session token minted by the Ops page itself: its
// azp is origin, or absent (Backend API), as the gateway allows (Epo
// 2026-10-21). An empty origin, allowed only in development, checks no azp.
// The token must be session-shaped, as on the gateway: an OAuth access token
// the same Clerk instance signs for an MCP client is refused (todo-mcp.md §2).
type clerkVerifier struct{ origin string }

func NewClerkVerifier(secretKey, origin string) (ClerkVerifier, error) {
	secretKey = strings.TrimSpace(secretKey)
	if secretKey == "" {
		return nil, errors.New("Clerk secret key is required")
	}
	clerk.SetKey(secretKey)
	return clerkVerifier{origin: strings.TrimSpace(origin)}, nil
}

func (v clerkVerifier) Verify(ctx context.Context, token string) (string, error) {
	claims, err := clerkjwt.Verify(ctx, &clerkjwt.VerifyParams{
		Token:                   token,
		CustomClaimsConstructor: auth.SessionMarkers,
		AuthorizedPartyHandler: func(azp string) bool {
			return azp == "" || v.origin == "" || azp == v.origin
		},
	})
	if err != nil {
		return "", err
	}
	if claims == nil || claims.Subject == "" {
		return "", errors.New("Clerk token has no subject")
	}
	if !auth.SessionToken(claims) {
		return "", errors.New("Clerk token is not a session token")
	}
	return claims.Subject, nil
}

type databaseOperators struct {
	read  *ReadStore
	touch *AuthStore
}

type AuthStore struct{ pool *pgxpool.Pool }

func NewAuthStore(pool *pgxpool.Pool) *AuthStore { return &AuthStore{pool: pool} }

func (s *AuthStore) Touch(ctx context.Context, userID string) error {
	_, err := s.pool.Exec(ctx, `SELECT touch_operator_seen($1)`, userID)
	return err
}

func NewOperatorDirectory(read *ReadStore, touch *AuthStore) OperatorDirectory {
	return &databaseOperators{read: read, touch: touch}
}

func (d *databaseOperators) Lookup(ctx context.Context, userID string) (Principal, error) {
	session, err := d.read.Operator(ctx, userID)
	if err != nil {
		if errors.Is(err, store.ErrForbidden) {
			return Principal{}, ErrForbidden
		}
		return Principal{}, err
	}
	permissions := session.Permissions
	if permissions == nil {
		permissions = []string{}
	}
	return Principal{
		UserID:      session.UserID,
		Role:        session.Role,
		Permissions: permissions,
	}, nil
}

func (d *databaseOperators) Touch(ctx context.Context, userID string) error {
	return d.touch.Touch(ctx, userID)
}

type Authenticator struct {
	Clerk        ClerkVerifier
	Operators    OperatorDirectory
	AuthDisabled bool
	DevUserID    string
	CaptureError func(context.Context, error, map[string]string)
}

type principalContextKey struct{}

func PrincipalFromContext(ctx context.Context) (Principal, bool) {
	principal, ok := ctx.Value(principalContextKey{}).(Principal)
	return principal, ok
}

func (a Authenticator) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/ops" && !strings.HasPrefix(r.URL.Path, "/api/ops/") {
			next.ServeHTTP(w, r)
			return
		}
		if a.Operators == nil ||
			(!a.AuthDisabled && a.Clerk == nil) ||
			(a.AuthDisabled && strings.TrimSpace(a.DevUserID) == "") {
			writeError(w, http.StatusServiceUnavailable, "auth_unavailable", "authentication unavailable")
			return
		}
		var userID string
		if a.AuthDisabled {
			userID = strings.TrimSpace(a.DevUserID)
		} else {
			bearer, ok := bearerToken(r.Header.Get("Authorization"))
			if !ok {
				writeError(w, http.StatusUnauthorized, "unauthorized", "Clerk bearer token required")
				return
			}
			verified, err := a.Clerk.Verify(r.Context(), bearer)
			if err != nil {
				writeError(w, http.StatusUnauthorized, "unauthorized", "Clerk bearer token rejected")
				return
			}
			userID = verified
		}
		principal, err := a.Operators.Lookup(r.Context(), userID)
		if errors.Is(err, ErrForbidden) {
			writeError(w, http.StatusForbidden, "not_operator", "operator membership required")
			return
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "operator_lookup_failed", "operator lookup failed")
			return
		}
		ctx := obs.WithUser(r.Context(), userID)
		if err := a.Operators.Touch(ctx, userID); err != nil {
			capture := a.CaptureError
			if capture == nil {
				capture = func(ctx context.Context, err error, tags map[string]string) { obs.CaptureErr(ctx, err, tags) }
			}
			capture(ctx, err, map[string]string{
				"component": "operator_last_seen",
				"operation": "touch_operator_seen",
			})
		}
		ctx = context.WithValue(ctx, principalContextKey{}, principal)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func bearerToken(value string) (string, bool) {
	parts := strings.Fields(value)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") || parts[1] == "" {
		return "", false
	}
	return parts[1], true
}
