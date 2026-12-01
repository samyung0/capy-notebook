package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	mcpauth "github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/modelcontextprotocol/go-sdk/oauthex"

	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// metadataPath is the RFC 9728 protected resource metadata. It is also served
// with the resource's path appended, where clients probe without a pointer.
const metadataPath = "/.well-known/oauth-protected-resource"

// Store is what the chain reads on every request.
type Store interface {
	MCPAccountAllowed(ctx context.Context, userID string) (allowed bool, code string, err error)
	AdmitMCPConnection(ctx context.Context, userID, clientID string, scopes []string) (string, error)
}

// Options builds the MCP handler.
type Options struct {
	Config Config
	Store  Store
	// App is the app router tools send their requests through.
	App http.Handler
	// Limiter charges each MCP message to the user's general allowance; nil
	// counts nothing.
	Limiter *ratelimit.Limiter
	// fetch replaces Clerk's key read in tests, and now the key cache's clock.
	fetch fetchKeys
	now   func() time.Time
}

// New serves an MCP host: POST /mcp and the protected resource metadata, and
// 404 for every other path. The chain is its own: the Origin check, the token
// check, then the account and connection checks, never the session middleware
// or the global limiter (todo-mcp.md §1).
func New(opts Options) http.Handler {
	fetch := opts.fetch
	if fetch == nil {
		fetch = clerkKeys
	}
	tokens := newVerifier(opts.Config, fetch)
	if opts.now != nil {
		tokens.now = opts.now
	}
	tools := &tools{app: opts.App}
	read, bare := newServer(), newServer()
	tools.addRead(read)
	streamable := mcp.NewStreamableHTTPHandler(func(r *http.Request) *mcp.Server {
		// tools/list follows the granted scopes (§2).
		if slices.Contains(mcpauth.TokenInfoFromContext(r.Context()).Scopes, ScopeRead) {
			return read
		}
		return bare
	}, &mcp.StreamableHTTPOptions{Stateless: true})

	mux := http.NewServeMux()
	mux.Handle("/mcp", http.NewCrossOriginProtection().Handler(tokens.available(
		mcpauth.RequireBearerToken(tokens.Verify, &mcpauth.RequireBearerTokenOptions{
			ResourceMetadataURL: opts.Config.metadataURL(),
			ClockSkew:           clockSkew,
		})(admit(opts.Store, opts.Limiter, requireToolScope(opts.Config.metadataURL(), streamable))),
	)))
	metadata := mcpauth.ProtectedResourceMetadataHandler(&oauthex.ProtectedResourceMetadata{
		Resource:               opts.Config.ResourceURL,
		AuthorizationServers:   []string{opts.Config.Issuer},
		ScopesSupported:        []string{ScopeRead, ScopeWrite},
		BearerMethodsSupported: []string{"header"},
		ResourceName:           "Capy Notebook",
	})
	mux.Handle(metadataPath, metadata)
	mux.Handle(metadataPath+"/mcp", metadata)
	return mux
}

func newServer() *mcp.Server {
	return mcp.NewServer(&mcp.Implementation{Name: "capy-notebook", Title: "Capy Notebook", Version: "0.1.0"}, nil)
}

// admit lets a verified token's message through only for an existing,
// unlocked account (D2: nothing is provisioned here) and a live connection
// (§3), then charges it once to the user's general allowance (user:base,
// shared with the app, §7) and names the connection on the token for the
// tools. The charge comes after the connection check: Clerk keeps refreshing
// a revoked client's tokens, and its refused calls must not spend the
// allowance the user's own app requests need.
func admit(st Store, limiter *ratelimit.Limiter, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		info := mcpauth.TokenInfoFromContext(r.Context())
		clientID, _ := info.Extra["client_id"].(string)
		ctx := capyauth.WithUserID(r.Context(), info.UserID)
		allowed, code, err := st.MCPAccountAllowed(ctx, info.UserID)
		if err != nil {
			writeJSON(w, http.StatusServiceUnavailable, "account_state_unavailable", "account state unavailable")
			return
		}
		if code == "account_not_found" {
			writeJSON(w, http.StatusForbidden, code, "No Capy account for this sign-in: open Capy once with it first.")
			return
		}
		if !allowed {
			writeJSON(w, http.StatusForbidden, code, "account unavailable")
			return
		}
		connectionID, err := st.AdmitMCPConnection(ctx, info.UserID, clientID, info.Scopes)
		switch {
		case errors.Is(err, store.ErrMCPConnectionRevoked):
			writeJSON(w, http.StatusForbidden, "connection_revoked",
				"This app's access to Capy was revoked. Reconnect it in Capy's settings.")
			return
		case errors.Is(err, store.ErrMCPConnectionLapsed):
			writeJSON(w, http.StatusForbidden, "connection_lapsed",
				"This app's access to Capy lapsed after 30 days unused. Reconnect it in Capy's settings.")
			return
		case err != nil:
			writeJSON(w, http.StatusServiceUnavailable, "connection_state_unavailable", "connection state unavailable")
			return
		}
		if retry := limiter.TakeBase(ctx, info.UserID); retry > 0 {
			seconds := max(int(math.Ceil(retry.Seconds())), 1)
			w.Header().Set("Retry-After", strconv.Itoa(seconds))
			writeJSON(w, http.StatusTooManyRequests, "rate_limited", "too many requests")
			return
		}
		info.Extra["connection_id"] = connectionID
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// requireToolScope answers a tools/call of a known tool the token lacks scope
// for with 403 insufficient_scope naming every scope the tool needs (§2,
// RFC 6750 §3.1), so the client can ask its user for them; tools/list already
// leaves such tools out. Anything else, an unknown tool included, goes on to
// the SDK with its body intact.
func requireToolScope(metadataURL string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			next.ServeHTTP(w, r)
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, mcp.DefaultMaxRequestBodyBytes))
		r.Body = struct {
			io.Reader
			io.Closer
		}{io.MultiReader(bytes.NewReader(body), r.Body), r.Body}
		var msg struct {
			Method string `json:"method"`
			Params struct {
				Name string `json:"name"`
			} `json:"params"`
		}
		if err == nil && json.Unmarshal(body, &msg) == nil && msg.Method == "tools/call" {
			need := toolScopes[msg.Params.Name]
			granted := mcpauth.TokenInfoFromContext(r.Context()).Scopes
			if slices.ContainsFunc(need, func(scope string) bool { return !slices.Contains(granted, scope) }) {
				w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer error="insufficient_scope", scope=%q, resource_metadata=%q`,
					strings.Join(need, " "), metadataURL))
				writeJSON(w, http.StatusForbidden, "insufficient_scope",
					msg.Params.Name+" needs "+strings.Join(need, " ")+", which this app was not granted.")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"code": code, "message": message})
}

// healthPath is the container healthcheck, answered by the app on every host:
// locally the MCP host is 127.0.0.1, the address the Docker healthcheck calls.
const healthPath = "/healthz"

// Gate routes by Host: an MCP host reaches mcp alone (and the healthcheck),
// and every other host reaches app, where the MCP paths answer 404 (D4; the
// gateway otherwise routes by path, so a separate host would separate
// nothing).
func Gate(cfg Config, mcpHandler, app http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cfg.isHost(r.Host) && r.URL.Path != healthPath {
			mcpHandler.ServeHTTP(w, r)
			return
		}
		if isMCPPath(r.URL.Path) {
			writeJSON(w, http.StatusNotFound, "not_found", "not found")
			return
		}
		app.ServeHTTP(w, r)
	})
}

// isMCPPath is a path only the MCP hosts serve: /mcp, the download and
// upload links (/dl/*, /ul/*, phases 1 and 2) and /.well-known/*.
func isMCPPath(path string) bool {
	return path == "/mcp" || strings.HasPrefix(path, "/mcp/") ||
		strings.HasPrefix(path, "/dl/") || strings.HasPrefix(path, "/ul/") ||
		strings.HasPrefix(path, "/.well-known/")
}
