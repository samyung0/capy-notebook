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
	"net/url"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	mcpauth "github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/modelcontextprotocol/go-sdk/oauthex"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/planlimits"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// metadataPath is the RFC 9728 protected resource metadata. It is also served
// with the resource's path appended, where clients probe without a pointer.
const metadataPath = "/.well-known/oauth-protected-resource"

// Store is what the chain and the tools read and write.
type Store interface {
	MCPAccountAllowed(ctx context.Context, userID string) (allowed bool, code string, err error)
	AdmitMCPConnection(ctx context.Context, userID, clientID string, scopes []string) (id string, created bool, err error)
	// SetMCPConnectionClient saves a client's name, logo and official app on
	// the user's rows for it (clients.go).
	SetMCPConnectionClient(ctx context.Context, userID, clientID string, name, logoURL, app *string) error
	// AddMCPFeedback stores send_feedback's message (feedback.go).
	AddMCPFeedback(ctx context.Context, userID, connectionID, message string) error
	// MCPConnectionUser is a download link's connection check.
	MCPConnectionUser(ctx context.Context, connectionID string) (string, error)
	// RecordMCPReads writes the workspace read log (D21), and RecordMCPWrite
	// a finished write's row, succeeded or unknown (D18, D21).
	RecordMCPReads(ctx context.Context, call store.MCPCallRef, reads []store.MCPRead) error
	RecordMCPWrite(ctx context.Context, call store.MCPCallRef, w store.MCPWrite, outcome string) error
	// MCPItemPlace is where an item is now, for a write's activity row and
	// update_item's ordering; it admits nothing, a route does.
	MCPItemPlace(ctx context.Context, item store.MCPItem) (store.MCPPlace, error)
	MCPAssignmentsHolding(ctx context.Context, userID string, item store.MCPItem) ([]store.MCPAssignmentRef, error)
	FilmsShownIn(ctx context.Context, userID string, fileIDs []string, workspaceID string) (store.FilmUse, error)
	MCPGradedQuizOf(ctx context.Context, userID, materialID string) (string, error)
	// GetAgentOperation reads the receipt a trash or restore route wrote
	// under the call's id.
	GetAgentOperation(ctx context.Context, id string) (*store.AgentOperation, error)
	// AccountScope is the workspaces a pipeline tool reaches, as account
	// chat's (§1).
	AccountScope(ctx context.Context, userID string) ([]store.ScopeWorkspace, error)
	// BeginMCPSession and SettleCredits open and close a search's session
	// (§7, D10).
	BeginMCPSession(ctx context.Context, userID string) (string, error)
	SettleCredits(ctx context.Context, sessionID string) error
	// ItemAuthor names who wrote or uploaded an item fetch read (§8), to
	// the author and the workspace's owner and members only.
	ItemAuthor(ctx context.Context, kind agenttools.ResourceKind, id, callerID string) (store.Author, error)
	// MCPAttemptAssignment names an attempt's assignment, for a mark's
	// activity row.
	MCPAttemptAssignment(ctx context.Context, attemptID string) (string, error)
	// GetEditorAsset and AttemptDrawings read an attempt's figures and drawn
	// answers once the attempt route admitted the read (§5 row 23).
	GetEditorAsset(ctx context.Context, assetID string) (store.EditorAsset, error)
	AttemptDrawings(ctx context.Context, attemptID string) (map[string]store.Drawing, error)
	// MCPHeldIDs names the ids no tool reads for the user (heldBack): a
	// graded quiz live for them and what belongs to it, and their own
	// submitted work before it is released (Epo 2026-12-02).
	MCPHeldIDs(ctx context.Context, userID string, ids []string) (store.MCPHeld, error)
	// MCPReleased names the assignments whose members' marks show to their
	// agents: those that released their own work (Epo 2026-12-02).
	MCPReleased(ctx context.Context, ids []string) (map[string]bool, error)
	// MCPSubmissionFile names a paper's or hand-in's file once its link route
	// admitted the read, and MCPPaperFiles a member's own paper files on an
	// assignment.
	MCPSubmissionFile(ctx context.Context, fileID, ownerID string, paper bool) (store.MCPSubmissionFile, error)
	MCPPaperFiles(ctx context.Context, userID, assignmentID string) ([]store.MCPPaperFile, error)
	// EditQuestionBoard (which draws the board's picture too) and
	// ReadQuestionBoard work on a question canvas's board through collab,
	// EditorAssetsByID reads the images a drawing names, EnsureAgentAssets
	// stores a quiz's drawn canvases under the user's caps (PayerPlanLimits)
	// and DropAgentAssets deletes them when the write is refused (drawn.go).
	EditQuestionBoard(ctx context.Context, board json.RawMessage, ops []map[string]any, images map[string][]byte) (store.QuestionBoard, error)
	ReadCanvasPreview(ctx context.Context, actorID, materialID string, at [2]int64) (store.CanvasPreview, error)
	DrawCanvasPreview(ctx context.Context, board json.RawMessage, images map[string][]byte, small bool) ([]byte, error)
	ReadQuestionBoard(ctx context.Context, board json.RawMessage) (store.QuestionBoard, error)
	// QuestionCanvasImage names a question canvas's picture, ReadableDrawing a
	// drawn answer's stored objects, and EditorAssetBoard and DrawingBoard
	// read the boards, once a route admitted the read (fetchQuestionBoard,
	// fetchDrawing) or the drawing's question its own (keptBoard).
	QuestionCanvasImage(ctx context.Context, board store.EditorAsset) (string, error)
	ReadableDrawing(ctx context.Context, userID, drawingID string) (store.Drawing, error)
	EditorAssetBoard(ctx context.Context, assetID string) (json.RawMessage, error)
	DrawingBoard(ctx context.Context, drawingID string) (json.RawMessage, error)
	EditorAssetsByID(ctx context.Context, ids []string) (map[string]store.EditorAsset, error)
	EnsureAgentAssets(ctx context.Context, actorID, materialID string, assets []store.AgentAsset) ([]string, error)
	DropAgentAssets(ctx context.Context, actorID, materialID string, ids []string) error
	PayerPlanLimits(ctx context.Context, payerID string) (planlimits.Limits, error)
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
	// Blob reads an attempt's images and a question canvas's board from the
	// app's bucket and stores the canvases an agent draws; nil fails a call
	// that needs it.
	Blob Blob
	// Pictures reads the files of the pictures on a question canvas an agent
	// draws, sent with the draw (boardpictures.Pictures); nil fails a draw.
	Pictures Pictures
	// AppURL is the app's origin (APP_URL), where an item's link opens it.
	AppURL string
	// Limiter charges each MCP message to the user's general allowance and
	// each tool call to its mcp class; nil counts nothing.
	Limiter *ratelimit.Limiter
	// Background runs the activity inserts and a new connection's client
	// metadata read: a goroutine each when nil; a test that reads the rows a
	// call wrote runs them inline.
	Background func(context.Context, func())
	// ReadClient reads a new connection's client metadata; nil reads its CIMD
	// document or Clerk's registration of it (clients.go).
	ReadClient func(ctx context.Context, clientID string) (ClientMetadata, error)
	// fetch replaces Clerk's key read in tests, and now the clock of the key
	// cache and the download, upload and call links; attachedHost and
	// attachedClient replace OpenAI's file host for an attached file.
	fetch          fetchKeys
	now            func() time.Time
	attachedHost   func(*url.URL) bool
	attachedClient *http.Client
}

// New serves an MCP host: POST /mcp, GET /dl/{token}, PUT /ul/{token} and
// the protected resource metadata, and 404 for every other path. The chain is its own: the
// Origin check, the token check, one message per POST, the account and
// connection checks and the general allowance, then in the SDK each call's
// scope and mcp class (perCall); never the session middleware or the global
// limiter (todo-mcp.md §1).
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
	ul := &uploadLinks{links: map[string]*uploadLink{}, secret: opts.Config.LinkSecret, origin: opts.Config.origin(), now: now}
	t := &tools{previews: previewPool{slots: make(chan struct{}, 2)}, app: opts.App, store: opts.Store, links: links, ul: ul, pipe: opts.Pipeline, blob: opts.Blob, pictures: opts.Pictures, appURL: opts.AppURL,
		attachedHost: openAIFileHost, attachedClient: attachedClient, bucketClient: bucketClient, background: opts.Background}
	if opts.attachedHost != nil {
		t.attachedHost, t.attachedClient = opts.attachedHost, opts.attachedClient
	}
	if t.background == nil {
		t.background = background
	}
	fill := clientFill{store: opts.Store, read: opts.ReadClient, run: t.background}
	if fill.read == nil {
		fill.read = clientReader{docs: clientDocs}.read
	}
	catalog := t.catalog()
	// tools/list follows the granted scopes (§2): one server per scope set.
	servers := map[[2]bool]*mcp.Server{}
	for _, read := range []bool{false, true} {
		for _, write := range []bool{false, true} {
			s := newServer()
			s.AddReceivingMiddleware(perCall(opts.Config.metadataURL(), opts.Limiter, catalog), withoutApps)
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
		challengeScopes(mcpauth.RequireBearerToken(tokens.Verify, &mcpauth.RequireBearerTokenOptions{
			ResourceMetadataURL: opts.Config.metadataURL(),
			ClockSkew:           clockSkew,
		}), oneMessage(admit(opts.Store, opts.Limiter, fill, answering(streamable)))),
	)))
	mux.Handle("/dl/", &downloads{links: links, store: opts.Store, tools: t})
	mux.Handle("/ul/", &uploadRoute{links: ul, store: opts.Store, tools: t})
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

// background runs f, a call's activity insert, off the response path. Nothing
// above its goroutine catches a panic, which would stop the whole gateway, so
// one is logged and reported and the row is lost instead.
func background(ctx context.Context, f func()) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				err := fmt.Errorf("mcp activity panicked: %v\n%s", r, debug.Stack())
				obs.Log(ctx).Error("mcp activity", "error", err)
				obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceMCP, "stage": "activity"})
			}
		}()
		f()
	}()
}

func newServer() *mcp.Server {
	s := mcp.NewServer(&mcp.Implementation{Name: "capy-notebook", Title: "Capy Notebook", Version: "0.1.0"},
		&mcp.ServerOptions{Instructions: instructions, Capabilities: serverCapabilities()})
	addViewers(s)
	return s
}

// methodKey carries the method of a POST's one message, as the SDK decodes
// it, to admit.
type methodKey struct{}

func methodFrom(ctx context.Context) string {
	method, _ := ctx.Value(methodKey{}).(string)
	return method
}

// challengeScopes adds Capy's scopes to the token check's 401 challenge, as
// the 2026-07-28 spec's scope selection says a server should: the SDK's
// Scopes option would name them there only by requiring both of every token.
func challengeScopes(check func(http.Handler) http.Handler, next http.Handler) http.Handler {
	checked := check(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, ok := w.(scopedChallenge); ok {
			w = c.ResponseWriter
		}
		next.ServeHTTP(w, r)
	}))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		checked.ServeHTTP(scopedChallenge{w}, r)
	})
}

// scopedChallenge is the writer the token check answers through.
type scopedChallenge struct{ http.ResponseWriter }

func (c scopedChallenge) WriteHeader(status int) {
	if challenge := c.Header().Get("WWW-Authenticate"); status == http.StatusUnauthorized && challenge != "" {
		c.Header().Set("WWW-Authenticate", challenge+fmt.Sprintf(", scope=%q", ScopeRead+" "+ScopeWrite))
	}
	c.ResponseWriter.WriteHeader(status)
}

// oneMessage refuses a JSON-RPC batch: 2026-07-28 has none, and the SDK
// still serves one to an older revision, which would run every call in it
// for one general-allowance charge. So each POST is one message, charged
// once (§7). It reads that message's method with the SDK's own decoder
// (jsonrpc.DecodeMessage, what the SDK runs a single message through), for
// admit's choice between HTTP 429 and a tool's rate_limited result.
func oneMessage(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var method string
		if r.Method == http.MethodPost {
			body, err := io.ReadAll(io.LimitReader(r.Body, mcp.DefaultMaxRequestBodyBytes))
			r.Body = struct {
				io.Reader
				io.Closer
			}{io.MultiReader(bytes.NewReader(body), r.Body), r.Body}
			if trimmed := bytes.TrimLeft(body, " \t\r\n"); len(trimmed) > 0 && trimmed[0] == '[' {
				writeJSON(w, http.StatusBadRequest, "batch_not_supported",
					"JSON-RPC batches are not supported: send one message per request.")
				return
			}
			if err == nil {
				if msg, err := jsonrpc.DecodeMessage(body); err == nil {
					if req, ok := msg.(*jsonrpc.Request); ok {
						method = req.Method
					}
				}
			}
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), methodKey{}, method)))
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
// tools. A call that made the connection's row starts its client metadata
// read (fill), which it does not wait for. The charge comes after the
// connection check: Clerk keeps refreshing a revoked client's tokens, and its
// refused calls must not spend the allowance the user's own app requests
// need. Over the allowance a tools/call goes on to perCall, which answers
// rate_limited; any other message gets HTTP 429, having no tool result to
// carry it.
func admit(st Store, limiter *ratelimit.Limiter, fill clientFill, next http.Handler) http.Handler {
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
		connectionID, created, err := st.AdmitMCPConnection(ctx, info.UserID, clientID, info.Scopes)
		if refusedConnection(w, err) {
			return
		}
		if created {
			fill.start(ctx, info.UserID, clientID)
		}
		if retry := limiter.TakeBase(ctx, info.UserID); retry > 0 {
			if methodFrom(ctx) != "tools/call" {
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

// unavailableRetry is the wait a refusal names while Redis cannot count.
const unavailableRetry = 5 * time.Second

// perCall checks each tools/call's scope and charges it to its tool's mcp
// class from the call as the SDK parsed it, so the tool charged is the tool
// run (§2, §7, D11); a call giving the tool's heavyWith argument is heavy. A known tool the token lacks scope for answers 403
// insufficient_scope naming every scope it needs, so the client can ask its
// user for more; tools/list already leaves such tools out. A call the
// general allowance refused, or one over its class, gets a rate_limited
// result and takes nothing more; while Redis cannot count the class the call
// is refused with 503, as the AI class is. Anything else, an unknown tool
// included, goes on to the SDK.
func perCall(metadataURL string, limiter *ratelimit.Limiter, catalog map[string]boundTool) mcp.Middleware {
	return func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			params, _ := req.GetParams().(*mcp.CallToolParamsRaw)
			extra := req.GetExtra()
			if method != "tools/call" || params == nil || extra == nil || extra.TokenInfo == nil {
				return next(ctx, method, req)
			}
			tool, known := catalog[params.Name]
			if !known {
				return next(ctx, method, req)
			}
			info := extra.TokenInfo
			if slices.ContainsFunc(tool.scopes, func(scope string) bool { return !slices.Contains(info.Scopes, scope) }) {
				return answerHTTP(ctx, func(w http.ResponseWriter) {
					w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer error="insufficient_scope", scope=%q, resource_metadata=%q`,
						strings.Join(tool.scopes, " "), metadataURL))
					writeJSON(w, http.StatusForbidden, "insufficient_scope",
						params.Name+" needs "+strings.Join(tool.scopes, " ")+", which this app was not granted.")
				})
			}
			c := &call{tool: params.Name}
			c.clientID, _ = info.Extra["client_id"].(string)
			if retry := limitedFrom(ctx); retry > 0 {
				report(ctx, c, time.Now(), outcomeLimited, nil)
				return rateLimited(retry), nil
			}
			class := tool.classOf(params.Arguments)
			retry, err := limiter.TakeMCP(ctx, info.UserID, class)
			if err != nil {
				obs.Log(ctx).Warn("rate limiter unavailable", "bucket", "mcp-"+string(class), "error", err)
				return answerHTTP(ctx, func(w http.ResponseWriter) {
					writeRetry(w, unavailableRetry, "rate_limit_unavailable", "try again shortly")
				})
			}
			if retry > 0 {
				report(ctx, c, time.Now(), outcomeLimited, nil)
				return rateLimited(retry), nil
			}
			return next(ctx, method, req)
		}
	}
}

// errAnsweredOverHTTP is a call perCall answered at the HTTP level; the SDK's
// error response for it is never sent.
var errAnsweredOverHTTP = errors.New("answered over HTTP")

// answerHTTP has the POST answer with write in place of the SDK's response.
func answerHTTP(ctx context.Context, write func(http.ResponseWriter)) (mcp.Result, error) {
	if a, _ := ctx.Value(answerKey{}).(*httpAnswer); a != nil {
		a.set(write)
	}
	return nil, errAnsweredOverHTTP
}

type answerKey struct{}

// httpAnswer lets perCall answer what only HTTP can say (a missing scope's
// 403, a limiter's 503) from the SDK's parse of the call. A POST holds one
// message (oneMessage), so the answer replaces the SDK's response whole; the
// SDK writes nothing before the call's handler returns.
type httpAnswer struct {
	http.ResponseWriter
	mu    sync.Mutex
	write func(http.ResponseWriter)
	sent  bool
}

func (a *httpAnswer) set(write func(http.ResponseWriter)) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.write = write
}

// replaced sends the answer once, if there is one, and reports whether there
// is.
func (a *httpAnswer) replaced() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.write == nil {
		return false
	}
	if !a.sent {
		a.sent = true
		a.write(a.ResponseWriter)
	}
	return true
}

func (a *httpAnswer) WriteHeader(status int) {
	if !a.replaced() {
		a.ResponseWriter.WriteHeader(status)
	}
}

func (a *httpAnswer) Write(p []byte) (int, error) {
	if a.replaced() {
		return len(p), nil
	}
	return a.ResponseWriter.Write(p)
}

func (a *httpAnswer) Flush() {
	if !a.replaced() {
		_ = http.NewResponseController(a.ResponseWriter).Flush()
	}
}

func (a *httpAnswer) Unwrap() http.ResponseWriter { return a.ResponseWriter }

// answering gives the SDK a writer perCall can answer through.
func answering(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a := &httpAnswer{ResponseWriter: w}
		next.ServeHTTP(a, r.WithContext(context.WithValue(r.Context(), answerKey{}, a)))
		a.replaced()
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
// upload links (/dl/*, /ul/*) and /.well-known/*.
func isMCPPath(path string) bool {
	return path == "/mcp" || strings.HasPrefix(path, "/mcp/") ||
		strings.HasPrefix(path, "/dl/") || strings.HasPrefix(path, "/ul/") ||
		strings.HasPrefix(path, "/.well-known/")
}
