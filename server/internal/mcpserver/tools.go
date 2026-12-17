package mcpserver

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"sort"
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
	ul    *uploadLinks
	pipe  Pipeline
	blob  Blob
	// pictures reads the files of a question canvas's pictures for its draw.
	pictures Pictures
	previews previewPool
	// appURL is the app's origin, where an item's link opens it.
	appURL string
	// attachedHost admits an attached file's download URL, which
	// attachedClient fetches (uploads.go).
	attachedHost   func(*url.URL) bool
	attachedClient *http.Client
	// bucketClient sends an upload's bytes to its presigned link.
	bucketClient *http.Client
	// background runs a call's activity insert off the response path.
	background func(context.Context, func())
}

// boundTool is a catalog tool with its handler, the scopes a call needs and
// its mcp rate class, heavy for a call giving heavyWith (classOf).
type boundTool struct {
	scopes    []string
	class     ratelimit.MCPClass
	heavyWith string
	add       func(*mcp.Server)
}

// classOf is the mcp class a call with these arguments takes: the tool's,
// or heavy when it gives heavyWith. The key is matched as encoding/json
// matches the handler's field (any case), so no spelling the handler reads
// escapes the charge.
func (b boundTool) classOf(arguments json.RawMessage) ratelimit.MCPClass {
	if b.heavyWith == "" {
		return b.class
	}
	var args map[string]json.RawMessage
	if json.Unmarshal(arguments, &args) != nil {
		return b.class
	}
	for key, value := range args {
		if strings.EqualFold(key, b.heavyWith) && string(value) != "null" {
			return ratelimit.MCPHeavy
		}
	}
	return b.class
}

// handlers binds each Go tool's MCP name to its handler, and fetch, whose
// content read is the pipeline's but whose Plate JSON, comments and
// annotations are the app's routes, and view_pages, whose submission files
// go through the app's submission routes.
func (t *tools) handlers() map[string]func(agenttools.MCPEntry) func(*mcp.Server) {
	return map[string]func(agenttools.MCPEntry) func(*mcp.Server){
		"list_workspaces":      bind(t, t.listWorkspaces),
		"list_files":           bind(t, t.listFiles),
		"download_file":        bind(t, t.downloadFile),
		"browse_bank":          bind(t, t.browseBank),
		"explore":              bind(t, t.explore),
		"save_bank":            bind(t, t.saveBank),
		"list_chats":           bind(t, t.listChats),
		"list_notifications":   bind(t, t.listNotifications),
		"get_account":          bind(t, t.getAccount),
		"send_feedback":        bind(t, t.sendFeedback),
		"get_guide":            bind(t, t.getGuide),
		"save_workspace":       bind(t, t.saveWorkspace),
		"save_topic":           bind(t, t.saveTopic),
		"update_item":          bind(t, t.updateItem),
		"trash_item":           bind(t, t.trashItem),
		"restore_item":         bind(t, t.restoreItem),
		"copy_bank_questions":  bind(t, t.copyBankQuestions),
		"create_upload_link":   bind(t, t.createUploadLink),
		"retry_processing":     bind(t, t.retryProcessing),
		"copy_item":            bind(t, t.copyItem),
		"list_assignments":     bind(t, t.listAssignments),
		"get_assignment":       bind(t, t.getAssignment),
		"save_assignment":      bind(t, t.saveAssignment),
		"set_assignment_state": bind(t, t.setAssignmentState),
		"delete_assignment":    bind(t, t.deleteAssignment),
		"set_marks":            bind(t, t.setMarks),
		"get_study":            bind(t, t.getStudy),
		"list_attempts":        bind(t, t.listAttempts),
		"edit_canvas":          bind(t, t.editCanvas),
		"create_canvas":        bind(t, t.createCanvas),
		"view_canvas":          bind(t, t.viewCanvas),
		"fetch": func(entry agenttools.MCPEntry) func(*mcp.Server) {
			return bind(t, t.fetch(entry))(entry)
		},
		"view_pages": func(entry agenttools.MCPEntry) func(*mcp.Server) {
			return bind(t, t.viewPages(entry))(entry)
		},
		"save_questions": func(entry agenttools.MCPEntry) func(*mcp.Server) {
			return bind(t, t.saveQuestions(entry))(entry)
		},
	}
}

// catalog binds every MCP tool of the shared catalog (todo-mcp.md §1, D2) by
// its MCP name: a Go tool to its handler, a pipeline tool to /tools/call
// unless it has one. A read needs capy:read and anything else capy:write
// (D5); the rate class is heavy, read or write (§7), and a call giving the
// entry's HeavyWith argument is heavy.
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
		tool := boundTool{scopes: []string{ScopeWrite}, class: ratelimit.MCPWrite, heavyWith: entry.HeavyWith, add: handler(entry)}
		if entry.ReadOnly {
			tool.scopes, tool.class = []string{ScopeRead}, ratelimit.MCPRead
		}
		if entry.Heavy {
			tool.class = ratelimit.MCPHeavy
		}
		// send_feedback has a bucket of its own (Epo 2026-12-03).
		if entry.Name == "send_feedback" {
			tool.class = ratelimit.MCPFeedback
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
	// callID is minted per call (§4); what the call creates derives from it.
	callID string
	tool   string
	// reads are the workspaces the call touched, for the read log (D21).
	reads []store.MCPRead
	// write is what a write changed, its activity row; aim, for a pipeline
	// write the retrieval service never saw land, is where it was to change
	// something, so an unknown outcome reaches the workspace's owner (D18,
	// D21).
	write *store.MCPWrite
	aim   *store.MCPWrite
	// content is what the result shows after its JSON: images.
	content []mcp.Content
	// viewer is an app-only tool's data for its page, sent in the result's
	// _meta under viewerKey.
	viewer any
}

func (c *call) ref() store.MCPCallRef {
	return store.MCPCallRef{UserID: c.userID, ConnectionID: c.connectionID, CallID: c.callID, Tool: c.tool}
}

// touch records that the call read workspaceID, naming item when it read one
// (zero for a listing) and the pages a page view showed; an empty workspace
// (an item outside workspaces) records nothing.
func (c *call) touch(workspaceID string, item store.MCPItem, pages ...int) {
	if workspaceID == "" {
		return
	}
	for _, seen := range c.reads {
		if seen.WorkspaceID == workspaceID && seen.Item == item && slices.Equal(seen.Pages, pages) {
			return
		}
	}
	c.reads = append(c.reads, store.MCPRead{WorkspaceID: workspaceID, Item: item, Pages: pages})
}

// wrote records that the call changed something: operation in workspaceID
// ("" outside workspaces) on item. A write tool calls it once a route it
// ran succeeded, so its row says so even when a later step fails.
func (c *call) wrote(operation, workspaceID string, item store.MCPItem) {
	c.write = &store.MCPWrite{Operation: operation, WorkspaceID: workspaceID, Item: item}
}

// handler is a Go tool's own work: its output, or an error the result
// reports.
type handler[In, Out any] func(ctx context.Context, c *call, in In) (Out, error)

// aimed is a write's input that names where it is to write: a write whose
// outcome is unknown names that workspace and item, read from its arguments
// once it failed, so it still reaches the workspace's owner (D21).
type aimed interface {
	aim(ctx context.Context, s Store) store.MCPWrite
}

// pipelineAim is a pipeline write's aim from its arguments, so a call the
// retrieval service never answers still names its target: the note, quiz or
// set it edits, else the workspace it creates in.
func pipelineAim(ctx context.Context, s Store, args map[string]any) store.MCPWrite {
	for _, key := range []string{"id", "quiz_id", "set_id"} {
		if id, _ := args[key].(string); id != "" {
			return aimAt(ctx, s, store.MCPItem{Kind: store.MCPItemMaterial, ID: id})
		}
	}
	if workspace, _ := args["workspace_id"].(string); workspace != "" && workspace != "none" {
		return store.MCPWrite{WorkspaceID: workspace}
	}
	return store.MCPWrite{}
}

// bind registers a handler under its catalog entry: the entry's name,
// description, input schema and annotations, an output schema inferred from
// Out, and around the handler the result budget (an app-only tool's data for
// its page goes in _meta, outside it), the read log and the telemetry every
// call shares (perCall answers rate refusals before it).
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
		tool.Meta = toolMeta(entry)
		run := func(ctx context.Context, req *mcp.CallToolRequest, in In) (*mcp.CallToolResult, Out, error) {
			var zero Out
			info := req.Extra.TokenInfo
			c := &call{userID: info.UserID, scopes: info.Scopes, callID: newCallID(), tool: entry.Name}
			c.connectionID, _ = info.Extra["connection_id"].(string)
			c.clientID, _ = info.Extra["client_id"].(string)
			start := time.Now()
			var out Out
			var err error
			if entry.AppOnly && !runsApps(req.ClientCapabilities()) {
				// Its client would hand the page's data to the model.
				err = refusal(entry.Name + " serves a viewer page, which this client does not show: fetch reads the item.")
			} else {
				out, err = h(ctx, c, in)
			}
			if err == nil && entry.ReadOnly {
				// A write that landed is never refused for its size: its
				// result is trimmed instead (trimWrite).
				err = fits(out, entry.InputSchema)
			}
			t.record(ctx, c, entry.ReadOnly, err, func(ctx context.Context) store.MCPWrite {
				switch a := any(in).(type) {
				case aimed:
					return a.aim(ctx, t.store)
				case map[string]any:
					return pipelineAim(ctx, t.store, a)
				}
				return store.MCPWrite{}
			})
			var limited *routeErr
			switch {
			case err == nil && c.viewer != nil:
				// The page's data (a board of up to 4 MiB as base64) goes in
				// _meta, which the spec keeps out of the model's context and
				// the result budget does not count; the content and
				// structuredContent are the tool's one-line answer.
				raw, _ := json.Marshal(out)
				report(ctx, c, start, outcomeSucceeded, nil)
				return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(raw)}},
					Meta: mcp.Meta{viewerKey: c.viewer}}, out, nil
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
			// log line and Sentry; the client gets the trace id to quote, and
			// what a bank write says landed before it failed (failedWrite),
			// or which lost canvas picture a publish could not draw again
			// (canvas_picture_failed, Epo 2026-12-12: words with no error text).
			report(ctx, c, start, outcomeFailed, err)
			text := c.tool + " failed;"
			if failure := (*failedWrite)(nil); errors.As(err, &failure) {
				text = c.tool + " failed: " + failure.said + "."
			}
			if lost := (*routeErr)(nil); errors.As(err, &lost) && lost.code == "canvas_picture_failed" {
				text = c.tool + " failed: " + lost.detail + "."
			}
			return nil, zero, fmt.Errorf("%s Capy's logs hold the detail (trace %s)", text, obs.TraceID(ctx))
		}
		return func(s *mcp.Server) { mcp.AddTool(s, tool, run) }
	}
}

// toolMeta is a tool's _meta: the arguments ChatGPT hands an attached file
// to, and for MCP Apps the page that shows its results and whether only that
// page calls it (todo-canvas-mcp.md §6.6). Hosts must keep a tool whose
// visibility leaves out "model" from the model.
func toolMeta(entry agenttools.MCPEntry) mcp.Meta {
	meta := mcp.Meta{}
	if len(entry.FileParams) > 0 {
		meta["openai/fileParams"] = entry.FileParams
	}
	ui := map[string]any{}
	if entry.Viewer != "" {
		ui["resourceUri"] = entry.Viewer
	}
	if entry.AppOnly {
		ui["visibility"] = []string{"app"}
	}
	if len(ui) > 0 {
		meta["ui"] = ui
	}
	if len(meta) == 0 {
		return nil
	}
	return meta
}

// viewerKey names an app-only tool's data for its page in the result's _meta.
// MCP Apps names no key there; it says only that _meta is "not intended for
// model context" (spec 2026-01-26, Data Passing, Best Practices).
const viewerKey = "capy/viewer"

// activityTimeout bounds a call's activity insert, which runs after the call.
const activityTimeout = 10 * time.Second

// record writes a finished call's activity off the response path, so the
// reply never waits on it (D18, D21; Epo 2026-12-02, "these activity logs are
// just for reference"): a call that succeeded logs the workspaces it read,
// and a write logs one row, succeeded with what it changed (its aim when it
// named nothing), nothing when it was refused before changing anything, or
// unknown after a failure that may have changed something, naming its target
// (aim reads it from the arguments). An insert that fails is logged; a row
// lost to a crash is accepted.
func (t *tools) record(ctx context.Context, c *call, readOnly bool, err error, aim func(context.Context) store.MCPWrite) {
	// A read-only call that recorded a write (send_feedback) logs it too.
	if readOnly && c.write == nil && (err != nil || len(c.reads) == 0) || !readOnly && c.write == nil && refused(err) {
		return
	}
	ctx, cancel := obs.Detach(ctx, activityTimeout)
	t.background(ctx, func() {
		defer cancel()
		fail := func(err error) {
			obs.Log(ctx).Error("mcp activity", "tool", c.tool, "error", err)
			obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceMCP, "tool": c.tool, "stage": "activity"})
		}
		if err == nil {
			if logErr := t.store.RecordMCPReads(ctx, c.ref(), c.reads); logErr != nil {
				fail(logErr)
			}
		}
		if readOnly && c.write == nil {
			return
		}
		w, outcome := c.write, store.MCPWriteSucceeded
		if w == nil {
			if err != nil {
				outcome = store.MCPWriteUnknown
			}
			if w = c.aim; w == nil {
				aimed := aim(ctx)
				w = &aimed
			}
		}
		if logErr := t.store.RecordMCPWrite(ctx, c.ref(), *w, outcome); logErr != nil {
			fail(logErr)
		}
	})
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
	// An error may name a link or a signed URL (an attached file's): the log
	// keeps it scrubbed, as Sentry's events are.
	obs.Log(ctx).Error("mcp_tool_call", append(attrs, "error", obs.ScrubText(err.Error()))...)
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
		return route.status < http.StatusInternalServerError || route.code == "collaboration_busy"
	}
	var r refusal
	return errors.As(err, &r)
}

// trimWrite holds a write's result to the budget: the write landed, so it is
// never refused for its size (D6). Its longest lists are cut, each marked
// with a <name>_cut flag, until it fits or no list is left to cut.
func trimWrite(result map[string]any) {
	for size(result) > resultBudget {
		key := ""
		for k, v := range result {
			if list, ok := v.([]any); ok && len(list) > 0 && (key == "" || size(list) > size(result[key])) {
				key = k
			}
		}
		if key == "" {
			return
		}
		list := result[key].([]any)
		result[key+"_cut"] = true
		keep := sort.Search(len(list), func(n int) bool {
			result[key] = list[:n+1]
			return size(result) > resultBudget
		})
		result[key] = list[:keep]
	}
}

// fits refuses a read's result over the budget, naming the argument that
// asks for less where the tool takes one.
func fits(out any, schema map[string]any) error {
	raw, err := json.Marshal(out)
	if err != nil {
		return err
	}
	if len(raw) <= resultBudget {
		return nil
	}
	properties, _ := schema["properties"].(map[string]any)
	if properties["limit"] != nil {
		return refusal("the result is over 16,000 tokens: ask for fewer with a smaller limit")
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
	return t.serve(ratelimit.WithBaseTaken(ctx), c.userID, http.MethodGet, path, query, nil, out)
}

// send runs method path?query with body as JSON through the app router as
// c's user, as get does, and decodes a JSON answer into out (nil ignores it).
func (t *tools) send(ctx context.Context, c *call, method, path string, query url.Values, body, out any) error {
	return t.serve(ratelimit.WithBaseTaken(ctx), c.userID, method, path, query, body, out)
}

// serve runs method path?query with body as JSON (nil sends none) through
// the app router as userID: the general allowance is charged unless ctx says
// it was taken.
func (t *tools) serve(ctx context.Context, userID, method, path string, query url.Values, body, out any) error {
	if len(query) > 0 {
		path += "?" + query.Encode()
	}
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, path, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := t.dispatch(ctx, userID, req)
	if rec.status >= http.StatusBadRequest {
		return newRouteErr(rec)
	}
	if out == nil || rec.body.Len() == 0 {
		return nil
	}
	return json.Unmarshal(rec.body.Bytes(), out)
}

// routeErr is a refused route as the tool reports it: 404 and 403 read "not
// found or not allowed" (§5), except a 403 whose code says why
// (refusalGuidance); others their status and the route's own message. code
// is the route's error code, detail its message and details the value a huma
// route sends with its code (a stale canvas edit's records now), retry its
// Retry-After. A 5xx keeps the Sentry event the app captured for it.
type routeErr struct {
	status  int
	code    string
	detail  string
	details json.RawMessage
	retry   time.Duration
	message string
	eventID string
}

func (e *routeErr) Error() string         { return e.message }
func (e *routeErr) SentryEventID() string { return e.eventID }

// refusalGuidance are the 403 codes the app's routes answer that say why a
// call was refused, as the chat passes them (the workspace-limit code, the
// plan's storage, file and credit limits, the account's states) and a
// canvas's edit route answers to a viewer (permission_denied): their code and
// message reach the agent with what to do next. retrieval/mcp.py's
// REFUSAL_GUIDANCE holds the same for the pipeline writes, where the internal
// routes answer permission_denied. Any other 403, and every 404, reads "not
// found or not allowed".
var refusalGuidance = map[string]string{
	"workspace_limit_exceeded": "The user already has as many workspaces as their plan allows, so none was made. Tell the user.",
	"storage_quota_exceeded":   "The user's storage is full. Tell the user: they can free space or upgrade.",
	"files_limit_exceeded":     "The workspace holds as many files as its plan allows. Tell the user.",
	"llm_credits_exhausted":    "The user's AI credits are used up. Tell the user: they can add credits in Capy or wait for the next period.",
	"permission_denied":        "The user can view this but not edit it. Do not retry; tell the user.",
	"account_over_quota":       "The user's account is over its storage plan, so it is read-only until they free space or upgrade. Tell the user.",
	"account_suspended":        "The user's account cannot make changes. Tell the user.",
	"account_deleted":          "The user's account cannot make changes. Tell the user.",
	"account_deletion_pending": "The user's account cannot make changes. Tell the user.",
	"account_locked":           "The user's account cannot make changes. Tell the user.",
}

// limitGuidance are the bank routes' 409 codes for a plan limit
// (todo-question-banks-mcp.md §5.3), passed on with what to do next whatever
// their 4xx status, beside refusalGuidance's 403 rule.
var limitGuidance = map[string]string{
	"item_bank_limit": "The user owns as many question banks as their plan allows, My bank included, so none was made. " +
		"Tell the user: they can delete a bank in Capy or upgrade; get_account shows the plan.",
	"bank_question_limit": "The bank would hold more questions than its owner's plan allows (for a duplicate, the user's own plan), " +
		"so nothing was added. Tell the user: copy fewer questions or into another bank, or the bank's owner can upgrade.",
}

func newRouteErr(rec *recorder) *routeErr {
	e := &routeErr{status: rec.status, eventID: rec.header.Get(obs.ErrorEventHeader)}
	if seconds, err := strconv.Atoi(rec.header.Get("Retry-After")); err == nil {
		e.retry = time.Duration(seconds) * time.Second
	}
	// A raw handler answers {code, message}; a huma route {detail, errors:
	// [{message: code}]}.
	var body struct {
		Code    string `json:"code"`
		Message string `json:"message"`
		Detail  string `json:"detail"`
		Errors  []struct {
			Message string          `json:"message"`
			Value   json.RawMessage `json:"value"`
		} `json:"errors"`
	}
	_ = json.Unmarshal(rec.body.Bytes(), &body)
	if body.Code == "" && len(body.Errors) > 0 {
		body.Code, e.details = body.Errors[0].Message, body.Errors[0].Value
	}
	e.code, e.detail = body.Code, cmp.Or(body.Message, body.Detail)
	// The collaboration server busy is a refusal the agent may retry, in its
	// own words (store.CollaborationBusyText, Epo 2026-12-11), as every
	// agent path reads it.
	if body.Code == "collaboration_busy" {
		e.message = store.CollaborationBusyText
		return e
	}
	if guidance, ok := refusalGuidance[body.Code]; ok && rec.status == http.StatusForbidden {
		e.message = body.Code + ": " + e.detail + "\n" + guidance
		return e
	}
	if guidance, ok := limitGuidance[body.Code]; ok && rec.status < http.StatusInternalServerError {
		e.message = body.Code + ": " + cmp.Or(body.Message, body.Detail) + "\n" + guidance
		return e
	}
	if rec.status == http.StatusNotFound || rec.status == http.StatusForbidden {
		e.message = "not found or not allowed"
		return e
	}
	parts := []string{fmt.Sprintf("status %d", rec.status)}
	for _, part := range []string{body.Code, body.Message, body.Detail} {
		if part != "" {
			parts = append(parts, appWording.Replace(part))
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
// dispatch runs req through the app router as userID and records the
// answer.
func (t *tools) dispatch(ctx context.Context, userID string, req *http.Request) *recorder {
	ctx = capyauth.WithDispatchedUser(ctx, userID)
	req = req.WithContext(ctx)
	obs.Inject(ctx, req)
	rec := &recorder{header: http.Header{}, status: http.StatusOK}
	t.app.ServeHTTP(rec, req)
	return rec
}

type recorder struct {
	header http.Header
	status int
	body   bytes.Buffer
	wrote  bool
}

// Unwrap is the recorder's connection, for a route that sets its read and
// write deadlines (http.ResponseController reaches it through Unwrap): a
// request the gateway makes itself has none.
func (r *recorder) Unwrap() http.ResponseWriter { return detached{} }

// detached is the connection of a request the gateway makes itself, with no
// client at its end: its deadlines are no-ops, and it writes nowhere.
type detached struct{}

func (detached) Header() http.Header              { return http.Header{} }
func (detached) Write(p []byte) (int, error)      { return len(p), nil }
func (detached) WriteHeader(int)                  {}
func (detached) SetReadDeadline(time.Time) error  { return nil }
func (detached) SetWriteDeadline(time.Time) error { return nil }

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
