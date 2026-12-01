package mcpserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"

	mcpauth "github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/modelcontextprotocol/go-sdk/oauthex"

	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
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
	// fetch replaces Clerk's key read in tests.
	fetch fetchKeys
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
	mux.Handle("/mcp", http.NewCrossOriginProtection().Handler(
		mcpauth.RequireBearerToken(tokens.Verify, &mcpauth.RequireBearerTokenOptions{
			ResourceMetadataURL: opts.Config.metadataURL(),
			ClockSkew:           clockSkew,
		})(admit(opts.Store, streamable)),
	))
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

// admit lets a verified token through only for an existing, unlocked account
// (D2: nothing is provisioned here) and a live connection (§3), and names the
// connection on the token for the tools.
func admit(st Store, next http.Handler) http.Handler {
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
		info.Extra["connection_id"] = connectionID
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func writeJSON(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"code": code, "message": message})
}

// Gate routes by Host: an MCP host reaches mcp alone, and every other host
// reaches app, where the MCP paths answer 404 (D4; the gateway otherwise
// routes by path, so a separate host would separate nothing).
func Gate(cfg Config, mcpHandler, app http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cfg.isHost(r.Host) {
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
