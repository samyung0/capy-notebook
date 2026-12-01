package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// tools are the Go tools, each running the app's own routes as the caller,
// and the pipeline tools, which the retrieval service runs (pipeline.go).
type tools struct {
	app   http.Handler
	store Store
	links *linkSigner
	pipe  Pipeline
	// appURL is the app's origin, where an item's link opens it.
	appURL string
}

// boundTool is a catalog tool with its handler, the scopes a call needs and
// its mcp rate class.
type boundTool struct {
	scopes []string
	class  ratelimit.MCPClass
	add    func(*mcp.Server)
}

// handlers binds each Go tool's MCP name to its handler, and fetch, whose
// content read is the pipeline's but whose Plate JSON, comments and
// annotations are the app's routes.
func (t *tools) handlers() map[string]func(agenttools.MCPEntry) func(*mcp.Server) {
	return map[string]func(agenttools.MCPEntry) func(*mcp.Server){
		"list_workspaces":    bind(t, t.listWorkspaces),
		"list_files":         bind(t, t.listFiles),
		"download_file":      bind(t, t.downloadFile),
		"browse_bank":        bind(t, t.browseBank),
		"list_chats":         bind(t, t.listChats),
		"list_notifications": bind(t, t.listNotifications),
		"get_account":        bind(t, t.getAccount),
		"fetch": func(entry agenttools.MCPEntry) func(*mcp.Server) {
			return bind(t, t.fetch(entry))(entry)
		},
	}
}

// catalog binds every MCP tool of the shared catalog (todo-mcp.md §1, D2) by
// its MCP name: a Go tool to its handler, a pipeline tool to /tools/call
// unless it has one. A read needs capy:read and anything else capy:write
// (D5); the rate class is heavy, read or write (§7).
func (t *tools) catalog() map[string]boundTool {
	handlers := t.handlers()
	out := map[string]boundTool{}
	for _, entry := range agenttools.MCPTools() {
		handler := handlers[entry.Name]
		if handler == nil && entry.Pipeline {
			handler = func(entry agenttools.MCPEntry) func(*mcp.Server) {
				return bind(t, t.pipelineTool(entry))(entry)
			}
		}
		if handler == nil {
			panic("mcpserver: no handler for MCP tool " + entry.Name)
		}
		tool := boundTool{scopes: []string{ScopeWrite}, class: ratelimit.MCPWrite, add: handler(entry)}
		if entry.ReadOnly {
			tool.scopes, tool.class = []string{ScopeRead}, ratelimit.MCPRead
		}
		if entry.Heavy {
			tool.class = ratelimit.MCPHeavy
		}
		out[entry.Name] = tool
	}
	return out
}

func boolPtr(v bool) *bool { return &v }

// call is one tools/call as its handler sees it.
type call struct {
	userID       string
	connectionID string
	clientID     string
	scopes       []string
	// callID is minted per call (§4).
	callID string
	tool   string
	// reads are the workspaces the call touched, for the read log (D21).
	reads []store.MCPRead
	// content is what the result shows after its JSON: images.
	content []mcp.Content
}

// touch records that the call read workspaceID, naming itemID when it read
// one item; an empty workspace (an item outside workspaces) records nothing.
func (c *call) touch(workspaceID, itemID string) {
	if workspaceID == "" {
		return
	}
	read := store.MCPRead{WorkspaceID: workspaceID, ItemID: itemID}
	for _, seen := range c.reads {
		if seen == read {
			return
		}
	}
	c.reads = append(c.reads, read)
}

// handler is a Go tool's own work: its output, or an error the result
// reports.
type handler[In, Out any] func(ctx context.Context, c *call, in In) (Out, error)

// bind registers a handler under its catalog entry: the entry's name,
// description, input schema and annotations, an output schema inferred from
// Out, and around the handler the result budget, the read log and the
// telemetry every call shares (perCall answers rate refusals before it).
func bind[In, Out any](t *tools, h handler[In, Out]) func(agenttools.MCPEntry) func(*mcp.Server) {
	return func(entry agenttools.MCPEntry) func(*mcp.Server) {
		tool := &mcp.Tool{
			Name: entry.Name, Title: entry.Title, Description: entry.Description, InputSchema: entry.InputSchema,
			Annotations: &mcp.ToolAnnotations{
				Title:           entry.Title,
				ReadOnlyHint:    entry.ReadOnly,
				DestructiveHint: boolPtr(entry.Destructive),
				IdempotentHint:  entry.Idempotent,
				OpenWorldHint:   boolPtr(false),
			},
		}
		run := func(ctx context.Context, req *mcp.CallToolRequest, in In) (*mcp.CallToolResult, Out, error) {
			var zero Out
			info := req.Extra.TokenInfo
			c := &call{userID: info.UserID, scopes: info.Scopes, callID: newCallID(), tool: entry.Name}
			c.connectionID, _ = info.Extra["connection_id"].(string)
			c.clientID, _ = info.Extra["client_id"].(string)
			start := time.Now()
			out, err := h(ctx, c, in)
			if err == nil {
				err = fits(out, entry.InputSchema)
			}
			if err == nil {
				// Every read a result returns is in the owner's log first.
				if logErr := t.store.RecordMCPReads(ctx, c.userID, c.connectionID, c.tool, c.reads); logErr != nil {
					err = fmt.Errorf("read log: %w", logErr)
				}
			}
			var limited *routeErr
			switch {
			case err == nil && len(c.content) > 0:
				// The JSON first, as the SDK writes it alone, then the images.
				raw, _ := json.Marshal(out)
				report(ctx, c, start, outcomeSucceeded, nil)
				return &mcp.CallToolResult{Content: append([]mcp.Content{&mcp.TextContent{Text: string(raw)}}, c.content...)}, out, nil
			case err == nil:
				report(ctx, c, start, outcomeSucceeded, nil)
				return nil, out, nil
			case errors.As(err, &limited) && limited.status == http.StatusTooManyRequests:
				report(ctx, c, start, outcomeLimited, nil)
				return rateLimited(limited.retry), zero, nil
			case refused(err):
				report(ctx, c, start, outcomeRefused, nil)
				return nil, zero, err
			}
			// The detail (a database error, an internal host) stays in the
			// log line and Sentry; the client gets the trace id to quote.
			report(ctx, c, start, outcomeFailed, err)
			return nil, zero, fmt.Errorf("%s failed; Capy's logs hold the detail (trace %s)", c.tool, obs.TraceID(ctx))
		}
		return func(s *mcp.Server) { mcp.AddTool(s, tool, run) }
	}
}

// The outcomes a call's telemetry names.
const (
	outcomeSucceeded = "succeeded"
	outcomeRefused   = "refused"
	outcomeLimited   = "rate_limited"
	outcomeFailed    = "failed"
)

// report is a call's telemetry (§7, openwiki/observability-metering.md): one
// structured mcp_tool_call line with the tool, the client, the latency and
// the outcome, carrying the trace id like every log line, and for a failure
// its error and a Sentry event; a route's own 5xx keeps the event the app
// already captured.
func report(ctx context.Context, c *call, start time.Time, outcome string, err error) {
	attrs := []any{"tool", c.tool, "client", c.clientID, "latency_ms", time.Since(start).Milliseconds(), "outcome", outcome}
	if err == nil {
		obs.Log(ctx).Info("mcp_tool_call", attrs...)
		return
	}
	obs.Log(ctx).Error("mcp_tool_call", append(attrs, "error", err)...)
	obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceMCP, "tool": c.tool})
}

// rateLimited is a limited call's result (§7): an isError result whose text is
// {code: rate_limited, retry_after_seconds}. It carries no structured content,
// which a client would check against the tool's output schema.
func rateLimited(retry time.Duration) *mcp.CallToolResult {
	raw, _ := json.Marshal(map[string]any{"code": "rate_limited", "retry_after_seconds": retrySeconds(retry)})
	return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: string(raw)}}}
}

// resultBudget bounds a result's JSON: about 16,000 tokens at three bytes a
// token (D6). Lists past it page with cursors and a row too large alone is
// cut; a result still over it is refused, asking for less.
const resultBudget = 48_000

// refusal is a call the tool or a route refused: the caller can change the
// call, and nothing failed.
type refusal string

func (r refusal) Error() string { return string(r) }

func refused(err error) bool {
	var route *routeErr
	if errors.As(err, &route) {
		return route.status < http.StatusInternalServerError
	}
	var r refusal
	return errors.As(err, &r)
}

// fits refuses a result over the budget, naming the argument that asks for
// less where the tool takes one.
func fits(out any, schema map[string]any) error {
	raw, err := json.Marshal(out)
	if err != nil {
		return err
	}
	if len(raw) <= resultBudget {
		return nil
	}
	properties, _ := schema["properties"].(map[string]any)
	switch {
	case properties["limit"] != nil:
		return refusal("the result is over 16,000 tokens: ask for fewer with a smaller limit")
	case properties["question_ids"] != nil:
		return refusal("the result is over 16,000 tokens: name fewer question_ids")
	}
	return refusal("the result is over 16,000 tokens")
}

// size is the length of v's JSON.
func size(v any) int {
	raw, _ := json.Marshal(v)
	return len(raw)
}

// textSize is the length of v's JSON inside a result's text, a JSON string:
// quotes and backslashes escaped again, and <, > and & as \u003c, as the
// retrieval service's _cost counts them.
func textSize(v any) int {
	raw, _ := json.Marshal(v)
	quoted, _ := json.Marshal(string(raw))
	return len(quoted) - 2
}

// pageRows pages rows the route returns whole: from the offset cursor names,
// the rows whose cost fits in room bytes, and the cursor of the rest (empty
// at the end). The first row is always taken, so callers cut a row that
// alone overflows (fitNode, fitThread, a chat message). The offsets are
// positions in the list as it is now: a list that changes between pages can
// skip or repeat a row (accepted for v1).
func pageRows[T any](rows []T, cursor string, room int, cost func(any) int) ([]T, string, error) {
	start := 0
	if cursor != "" {
		n, err := strconv.Atoi(cursor)
		if err != nil || n < 0 || n > len(rows) {
			return nil, "", refusal("the cursor is not one this list gave")
		}
		start = n
	}
	out := []T{}
	used := 0
	for i := start; i < len(rows); i++ {
		n := cost(rows[i]) + 1
		if len(out) > 0 && used+n > room {
			return out, strconv.Itoa(i), nil
		}
		used += n
		out = append(out, rows[i])
	}
	return out, "", nil
}

// get runs GET path?query through the app router as c's user and decodes the
// JSON answer into out. The route's validation, body caps, per-operation
// middlewares, account gates and rate classes apply as for the app (§1); the
// general allowance does not, since the MCP message already took it (§7).
func (t *tools) get(ctx context.Context, c *call, path string, query url.Values, out any) error {
	return t.serve(ratelimit.WithBaseTaken(ctx), c.userID, path, query, out)
}

// serve runs GET path?query through the app router as userID: the general
// allowance is charged unless ctx says it was taken.
func (t *tools) serve(ctx context.Context, userID, path string, query url.Values, out any) error {
	ctx = capyauth.WithDispatchedUser(ctx, userID)
	if len(query) > 0 {
		path += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	obs.Inject(ctx, req)
	rec := &recorder{header: http.Header{}, status: http.StatusOK}
	t.app.ServeHTTP(rec, req)
	if rec.status >= http.StatusBadRequest {
		return newRouteErr(rec)
	}
	return json.Unmarshal(rec.body.Bytes(), out)
}

// routeErr is a refused route as the tool reports it: 404 and 403 read "not
// found or not allowed" (§5), others their status and the route's own
// message. A 5xx keeps the Sentry event the app captured for it.
type routeErr struct {
	status  int
	retry   time.Duration
	message string
	eventID string
}

func (e *routeErr) Error() string         { return e.message }
func (e *routeErr) SentryEventID() string { return e.eventID }

func newRouteErr(rec *recorder) *routeErr {
	e := &routeErr{status: rec.status, eventID: rec.header.Get(obs.ErrorEventHeader)}
	if seconds, err := strconv.Atoi(rec.header.Get("Retry-After")); err == nil {
		e.retry = time.Duration(seconds) * time.Second
	}
	if rec.status == http.StatusNotFound || rec.status == http.StatusForbidden {
		e.message = "not found or not allowed"
		return e
	}
	var body struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		Detail  string `json:"detail"`
	}
	_ = json.Unmarshal(rec.body.Bytes(), &body)
	parts := []string{fmt.Sprintf("status %d", rec.status)}
	for _, part := range []string{body.Code, body.Message, body.Detail} {
		if part != "" {
			parts = append(parts, part)
		}
	}
	if e.retry > 0 {
		parts = append(parts, fmt.Sprintf("retry after %d s", int(e.retry.Seconds())))
	}
	e.message = strings.Join(parts, ": ")
	return e
}

// forbidden reports a route that answered 403: the reader may open the
// resource but not this view of it.
func forbidden(err error) bool {
	var route *routeErr
	return errors.As(err, &route) && route.status == http.StatusForbidden
}

// recorder holds an in-process route's answer.
type recorder struct {
	header http.Header
	status int
	body   bytes.Buffer
	wrote  bool
}

func (r *recorder) Header() http.Header { return r.header }

func (r *recorder) WriteHeader(status int) {
	if !r.wrote {
		r.status, r.wrote = status, true
	}
}

func (r *recorder) Write(p []byte) (int, error) {
	r.wrote = true
	return r.body.Write(p)
}

// pathOf joins escaped segments under /api.
func pathOf(segments ...string) string {
	for i, segment := range segments {
		segments[i] = url.PathEscape(segment)
	}
	return "/api/" + strings.Join(segments, "/")
}
