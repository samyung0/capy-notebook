package mcpserver

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The pipeline tools (todo-mcp.md §1, §5 rows 3–6 and 11–14) run in the
// retrieval service: POST /tools/call with the pipeline secret, never the
// client's token, naming the actor (the connection's user, no conversation),
// the actor's account scope and the operations the token grants. The
// retrieval service checks each item through the gateway's internal routes as
// account chat does, so every read is what the user can open in the app and
// every write what the app lets them write (D9).

// Pipeline is the retrieval service's client.
type Pipeline interface {
	PostRaw(ctx context.Context, path string, body any) (json.RawMessage, error)
}

// toolsCallAnswer is /tools/call's answer: the result, the images it shows
// (view_pages, inspect_office_document's pictures), the workspaces it read
// for the read log (with the pages a page view showed), and for a write what
// it changed, for its activity row.
type toolsCallAnswer struct {
	Result map[string]any `json:"result"`
	Images []struct {
		Data     string `json:"data"`
		MIMEType string `json:"mimeType"`
	} `json:"images"`
	Reads []struct {
		WorkspaceID string `json:"workspaceId"`
		ItemKind    string `json:"itemKind"`
		ItemID      string `json:"itemId"`
		Pages       []int  `json:"pages"`
	} `json:"reads"`
	Wrote *pipelineWrote `json:"wrote"`
}

// pipelineWrote is what a pipeline write changed, or, in its failure's
// answer (code write_unknown), what it was to change.
type pipelineWrote struct {
	Operation   string `json:"operation"`
	WorkspaceID string `json:"workspaceId"`
	ItemKind    string `json:"itemKind"`
	ItemID      string `json:"itemId"`
}

func (w pipelineWrote) write() store.MCPWrite {
	return store.MCPWrite{Operation: w.Operation, WorkspaceID: w.WorkspaceID, Item: store.MCPItem{Kind: w.ItemKind, ID: w.ItemID}}
}

// operations are what an MCP call may do (agenttools operations): with
// capy:read, read whatever its user can open; with capy:write, create and
// edit materials. Each item is still checked by the app's routes.
func operations(scopes []string) []agenttools.Operation {
	ops := []agenttools.Operation{}
	if slices.Contains(scopes, ScopeRead) {
		ops = append(ops, agenttools.OpSourceRead, agenttools.OpMaterialRead)
	}
	if slices.Contains(scopes, ScopeWrite) {
		ops = append(ops, agenttools.OpMaterialCreate, agenttools.OpDocumentEdit)
	}
	return ops
}

// pipelineTool runs entry in the retrieval service. A read naming a graded
// quiz live for the user, or what belongs to it, is refused (heldBack), and
// a search leaves out its passages.
func (t *tools) pipelineTool(entry agenttools.MCPEntry) handler[map[string]any, any] {
	return func(ctx context.Context, c *call, args map[string]any) (any, error) {
		if !entry.ReadOnly {
			return t.callPipeline(ctx, c, entry, args)
		}
		ids, _ := args["file_ids"].([]any)
		for _, key := range []string{"id", "file_id"} {
			ids = append(ids, args[key])
		}
		named := []string{}
		for _, id := range ids {
			if s, ok := id.(string); ok {
				named = append(named, s)
			}
		}
		if err := t.heldBack(ctx, c, named...); err != nil {
			return nil, err
		}
		result, err := t.callPipeline(ctx, c, entry, args)
		if err != nil || entry.Name != "search" {
			return result, err
		}
		return t.withoutLiveHits(ctx, c, result.(map[string]any))
	}
}

// withoutLiveHits drops a search's passages of items that belong to a graded
// quiz live for the user.
func (t *tools) withoutLiveHits(ctx context.Context, c *call, result map[string]any) (map[string]any, error) {
	hits, _ := result["results"].([]any)
	ids := []string{}
	for _, raw := range hits {
		if hit, ok := raw.(map[string]any); ok {
			id, _ := hit["id"].(string)
			ids = append(ids, id)
		}
	}
	live, err := t.store.MCPLiveQuizIDs(ctx, c.userID, slices.Compact(slices.Sorted(slices.Values(ids))))
	if err != nil || len(live) == 0 {
		return result, err
	}
	kept := []any{}
	for _, raw := range hits {
		hit, _ := raw.(map[string]any)
		if id, _ := hit["id"].(string); !slices.Contains(live, id) {
			kept = append(kept, raw)
		}
	}
	result["results"] = kept
	return result, nil
}

// callPipeline posts one call to /tools/call. A search first opens the
// session its query embedding settles on, charged to the user as a chat's
// is and refused at zero credits (§7, D10), and closes it after.
func (t *tools) callPipeline(ctx context.Context, c *call, entry agenttools.MCPEntry, args map[string]any) (any, error) {
	if t.pipe == nil {
		return nil, errors.New("the retrieval service is not configured")
	}
	workspaces, err := t.store.AccountScope(ctx, c.userID)
	if err != nil {
		return nil, err
	}
	if workspaces == nil {
		// A user in no workspace still has their files outside workspaces.
		workspaces = []store.ScopeWorkspace{}
	}
	if args == nil {
		args = map[string]any{}
	}
	body := map[string]any{
		"actor": map[string]string{"userId": c.userID, "connectionId": c.connectionID, "callId": c.callID,
			// What admits the call's writes at Go's internal routes.
			"callToken": CallToken(t.links.secret, c.callID, c.connectionID, c.userID, t.links.now().Add(callLifetime))},
		"scope":           map[string]any{"workspaces": workspaces},
		"operations":      operations(c.scopes),
		"tool":            entry.Name,
		"args":            args,
		"contractVersion": agenttools.ContractVersion,
		"appUrl":          t.appURL,
	}
	if entry.UsesEmbedding {
		session, err := t.store.BeginMCPSession(ctx, c.userID)
		var exhausted *store.CreditsExhaustedError
		if errors.As(err, &exhausted) {
			return nil, refusal("The user's AI credits are used up, and a search spends them on its query. " +
				"They can add credits in Capy, or wait for the next period.")
		}
		if err != nil {
			return nil, err
		}
		defer t.settle(ctx, session)
		body["spendSessionId"] = session
	}
	raw, err := t.pipe.PostRaw(ctx, "/tools/call", body)
	if err != nil {
		var pe *pipeline.Error
		var failed struct {
			Wrote *pipelineWrote `json:"wrote"`
		}
		if errors.As(err, &pe) && json.Unmarshal(pe.Body, &failed) == nil && failed.Wrote != nil {
			// A write whose outcome is unknown names its target, so its row
			// reaches the workspace's owner (D21).
			aim := failed.Wrote.write()
			c.aim = &aim
		}
		return nil, pipelineErr(err)
	}
	var answer toolsCallAnswer
	if err := json.Unmarshal(raw, &answer); err != nil || answer.Result == nil {
		return nil, fmt.Errorf("tools/call answered %d bytes with no result", len(raw))
	}
	for _, read := range answer.Reads {
		c.touch(read.WorkspaceID, store.MCPItem{Kind: read.ItemKind, ID: read.ItemID}, read.Pages...)
	}
	if w := answer.Wrote; w != nil {
		c.wrote(w.Operation, w.WorkspaceID, store.MCPItem{Kind: w.ItemKind, ID: w.ItemID})
	}
	if !entry.ReadOnly {
		trimWrite(answer.Result)
	}
	for _, image := range answer.Images {
		data, err := base64.StdEncoding.DecodeString(image.Data)
		if err != nil {
			return nil, fmt.Errorf("tools/call image: %w", err)
		}
		c.content = append(c.content, &mcp.ImageContent{Data: data, MIMEType: image.MIMEType})
	}
	return answer.Result, nil
}

// settleTimeout bounds closing a search's session, after the call.
const settleTimeout = 10 * time.Second

// settle closes a search's session: its calls are recorded already, and a
// failed close leaves it to expire, which under-charges rather than over.
func (t *tools) settle(ctx context.Context, session string) {
	settleCtx, cancel := obs.Detach(ctx, settleTimeout)
	defer cancel()
	if err := t.store.SettleCredits(settleCtx, session); err != nil {
		obs.CaptureErr(settleCtx, err, map[string]string{"surface": store.SurfaceMCP, "stage": "credit_settle"})
	}
}

// pipelineErr is a refused or failed /tools/call as the tool reports it: the
// service's 4xx are refusals with its message (404 not found or not
// allowed), a busy model is rate_limited with its wait, anything else fails
// with the service's Sentry event.
func pipelineErr(err error) error {
	var pe *pipeline.Error
	if !errors.As(err, &pe) {
		return err
	}
	body := pe.Decode()
	switch {
	case body.Code == "provider_busy":
		return &routeErr{status: http.StatusTooManyRequests, retry: time.Duration(max(body.RetryAfterSeconds, 1)) * time.Second,
			message: body.Message}
	case pe.Status == http.StatusNotFound:
		return refusal("not found or not allowed")
	case pe.Status == http.StatusForbidden && body.Code != "" && body.Message != "":
		// A write's refusal that says why, as a route's reads (refusalGuidance).
		return refusal(body.Code + ": " + body.Message)
	case (pe.Status == http.StatusForbidden || pe.Status == http.StatusUnprocessableEntity) && body.Message != "":
		return refusal(body.Message)
	}
	return err
}

// newCallID is a call's server-minted id (§4): JSON-RPC ids repeat across
// stateless requests.
func newCallID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return "mcall_" + hex.EncodeToString(b)
}
