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
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// metadataPath is the RFC 9728 protected resource metadata. It is also served
// with the resource's path appended, where clients probe without a pointer.
const metadataPath = "/.well-known/oauth-protected-resource"

// Store is what the chain and the tools read and write.
type Store interface {
	MCPAccountAllowed(ctx context.Context, userID string) (allowed bool, code string, err error)
	AdmitMCPConnection(ctx context.Context, userID, clientID string, scopes []string) (string, error)
	// MCPConnectionUser is a download link's connection check.
	MCPConnectionUser(ctx context.Context, connectionID string) (string, error)
	// RecordMCPReads writes the workspace read log (D21).
	RecordMCPReads(ctx context.Context, userID, connectionID, tool string, reads []store.MCPRead) error
	// AccountScope is the workspaces a pipeline tool reaches, as account
	// chat's (§1).
	AccountScope(ctx context.Context, userID string) ([]store.ScopeWorkspace, error)
	// BeginMCPSession and SettleCredits open and close a search's session
	// (§7, D10).
	BeginMCPSession(ctx context.Context, userID string) (string, error)
	SettleCredits(ctx context.Context, sessionID string) error
}

// Options builds the MCP handler.
type Options struct {
	Config Config
	Store  Store
	// App is the app router tools send their requests through.
	App http.Handler
	// Pipeline runs the pipeline tools; nil fails them, as chat fails
	// without it.
	Pipeline Pipeline
	// AppURL is the app's origin (APP_URL), where an item's link opens it.
	AppURL string
	// Limiter charges each MCP message to the user's general allowance and
	// each tool call to its mcp class; nil counts nothing.
	Limiter *ratelimit.Limiter
	// fetch replaces Clerk's key read in tests, and now the clock of the key
	// cache and the download links.
	fetch fetchKeys
	now   func() time.Time
}

// New serves an MCP host: POST /mcp, GET /dl/{token} and the protected
// resource metadata, and 404 for every other path. The chain is its own: the
// Origin check, the token check, then the account and connection checks and
// the rate buckets, never the session middleware or the global limiter
// (todo-mcp.md §1).
func New(opts Options) http.Handler {
	if len(opts.Config.LinkSecret) == 0 {
		panic("mcpserver: Config.LinkSecret signs download links and is unset")
	}
	fetch := opts.fetch
	if fetch == nil {
		fetch = clerkKeys
	}
	now := opts.now
	if now == nil {
		now = time.Now
	}
	tokens := newVerifier(opts.Config, fetch)
	tokens.now = now
	links := &linkSigner{secret: opts.Config.LinkSecret, origin: opts.Config.origin(), now: now}
	t := &tools{app: opts.App, store: opts.Store, links: links, pipe: opts.Pipeline, appURL: opts.AppURL}
	catalog := t.catalog()
	// tools/list follows the granted scopes (§2): one server per scope set.
	servers := map[[2]bool]*mcp.Server{}
	for _, read := range []bool{false, true} {
		for _, write := range []bool{false, true} {
			s := newServer()
			for _, tool := range catalog {
				if (!slices.Contains(tool.scopes, ScopeRead) || read) && (!slices.Contains(tool.scopes, ScopeWrite) || write) {
					tool.add(s)
				}
			}
			servers[[2]bool{read, write}] = s
		}
	}
	streamable := mcp.NewStreamableHTTPHandler(func(r *http.Request) *mcp.Server {
		scopes := mcpauth.TokenInfoFromContext(r.Context()).Scopes
		return servers[[2]bool{slices.Contains(scopes, ScopeRead), slices.Contains(scopes, ScopeWrite)}]
	}, &mcp.StreamableHTTPOptions{Stateless: true})

	mux := http.NewServeMux()
	mux.Handle("/mcp", http.NewCrossOriginProtection().Handler(tokens.available(
		mcpauth.RequireBearerToken(tokens.Verify, &mcpauth.RequireBearerTokenOptions{
			ResourceMetadataURL: opts.Config.metadataURL(),
			ClockSkew:           clockSkew,
		})(peek(admit(opts.Store, opts.Limiter,
			requireToolScope(opts.Config.metadataURL(), catalog,
				chargeClass(opts.Limiter, catalog, streamable))))),
	)))
	mux.Handle("/dl/", &downloads{links: links, store: opts.Store, tools: t})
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

// message is the JSON-RPC method of an MCP POST and, for tools/call, the
// tool's name, which the chain reads before the SDK does.
type message struct {
	method string
	tool   string
}

type messageKey struct{}

func messageFrom(ctx context.Context) message {
	msg, _ := ctx.Value(messageKey{}).(message)
	return msg
}

func (m message) toolCall() bool { return m.method == "tools/call" }

// peek reads the message's method and tool name, leaving the body intact for
// the SDK.
func peek(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var msg message
		if r.Method == http.MethodPost {
			body, err := io.ReadAll(io.LimitReader(r.Body, mcp.DefaultMaxRequestBodyBytes))
			r.Body = struct {
				io.Reader
				io.Closer
			}{io.MultiReader(bytes.NewReader(body), r.Body), r.Body}
			var raw struct {
				Method string `json:"method"`
				Params struct {
					Name string `json:"name"`
				} `json:"params"`
			}
			if err == nil && json.Unmarshal(body, &raw) == nil {
				msg = message{method: raw.Method, tool: raw.Params.Name}
			}
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), messageKey{}, msg)))
	})
}

// limitedKey carries a tool call's rate refusal to the tool, which answers it
// as an isError result rather than an HTTP error (§7).
type limitedKey struct{}

func withLimited(ctx context.Context, retry time.Duration) context.Context {
	return context.WithValue(ctx, limitedKey{}, retry)
}

func limitedFrom(ctx context.Context) time.Duration {
	retry, _ := ctx.Value(limitedKey{}).(time.Duration)
	return retry
}

// admit lets a verified token's message through only for an existing,
// unlocked account (D2: nothing is provisioned here) and a live connection
// (§3), then charges it once to the user's general allowance (user:base,
// shared with the app, §7) and names the connection on the token for the
// tools. The charge comes after the connection check: Clerk keeps refreshing
// a revoked client's tokens, and its refused calls must not spend the
// allowance the user's own app requests need. Over the allowance a tools/call
// goes on to its tool, which answers rate_limited; any other message gets
// HTTP 429, having no tool result to carry it.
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
		if refusedConnection(w, err) {
			return
		}
		if retry := limiter.TakeBase(ctx, info.UserID); retry > 0 {
			if !messageFrom(ctx).toolCall() {
				writeRetry(w, retry, "rate_limited", "too many requests")
				return
			}
			ctx = withLimited(ctx, retry)
		}
		info.Extra["connection_id"] = connectionID
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// refusedConnection answers a connection that is revoked, lapsed or
// unreadable, and reports whether it did.
func refusedConnection(w http.ResponseWriter, err error) bool {
	switch {
	case err == nil:
		return false
	case errors.Is(err, store.ErrMCPConnectionRevoked):
		writeJSON(w, http.StatusForbidden, "connection_revoked",
			"This app's access to Capy was revoked. Reconnect it in Capy's settings.")
	case errors.Is(err, store.ErrMCPConnectionLapsed):
		writeJSON(w, http.StatusForbidden, "connection_lapsed",
			"This app's access to Capy lapsed after 30 days unused. Reconnect it in Capy's settings.")
	default:
		writeJSON(w, http.StatusServiceUnavailable, "connection_state_unavailable", "connection state unavailable")
	}
	return true
}

// requireToolScope answers a tools/call of a known tool the token lacks scope
// for with 403 insufficient_scope naming every scope the tool needs (§2,
// RFC 6750 §3.1), so the client can ask its user for them; tools/list already
// leaves such tools out. Anything else, an unknown tool included, goes on to
// the SDK.
func requireToolScope(metadataURL string, catalog map[string]boundTool, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		msg := messageFrom(r.Context())
		if tool, known := catalog[msg.tool]; msg.toolCall() && known {
			granted := mcpauth.TokenInfoFromContext(r.Context()).Scopes
			if slices.ContainsFunc(tool.scopes, func(scope string) bool { return !slices.Contains(granted, scope) }) {
				w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer error="insufficient_scope", scope=%q, resource_metadata=%q`,
					strings.Join(tool.scopes, " "), metadataURL))
				writeJSON(w, http.StatusForbidden, "insufficient_scope",
					msg.tool+" needs "+strings.Join(tool.scopes, " ")+", which this app was not granted.")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// unavailableRetry is the wait a refusal names while Redis cannot count.
const unavailableRetry = 5 * time.Second

// chargeClass takes a tools/call from its tool's mcp class bucket, on top of
// the general allowance (§7, D11). Over it the tool answers rate_limited; a
// call the general allowance already refused takes nothing more. While Redis
// cannot count the class the call is refused with 503, as the AI class is.
func chargeClass(limiter *ratelimit.Limiter, catalog map[string]boundTool, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		msg := messageFrom(ctx)
		tool, known := catalog[msg.tool]
		if !msg.toolCall() || !known || limitedFrom(ctx) > 0 {
			next.ServeHTTP(w, r)
			return
		}
		retry, err := limiter.TakeMCP(ctx, mcpauth.TokenInfoFromContext(ctx).UserID, tool.class)
		if err != nil {
			obs.Log(ctx).Warn("rate limiter unavailable", "bucket", "mcp-"+string(tool.class), "error", err)
			writeRetry(w, unavailableRetry, "rate_limit_unavailable", "try again shortly")
			return
		}
		if retry > 0 {
			ctx = withLimited(ctx, retry)
		}
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// retrySeconds rounds a wait up, so a client that waits exactly this long is
// let through.
func retrySeconds(retry time.Duration) int {
	return max(int(math.Ceil(retry.Seconds())), 1)
}

func writeRetry(w http.ResponseWriter, retry time.Duration, code, message string) {
	status := http.StatusTooManyRequests
	if code == "rate_limit_unavailable" {
		status = http.StatusServiceUnavailable
	}
	w.Header().Set("Retry-After", strconv.Itoa(retrySeconds(retry)))
	writeJSON(w, status, code, message)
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
// upload links (/dl/*, and /ul/* in phase 2) and /.well-known/*.
func isMCPPath(path string) bool {
	return path == "/mcp" || strings.HasPrefix(path, "/mcp/") ||
		strings.HasPrefix(path, "/dl/") || strings.HasPrefix(path, "/ul/") ||
		strings.HasPrefix(path, "/.well-known/")
}
