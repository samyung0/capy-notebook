package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
)

// tools are the Go tools: each runs the app's own routes as the caller.
type tools struct {
	app http.Handler
}

func boolPtr(v bool) *bool { return &v }

// toolScopes names every scope a call of each tool needs (§2): tools/list
// shows a tool only to a token holding them all, and a call without them
// answers 403 insufficient_scope (requireToolScope). Every tool is listed.
var toolScopes = map[string][]string{
	"list_workspaces": {ScopeRead},
}

// addRead adds the tools that need capy:read alone.
func (t *tools) addRead(s *mcp.Server) {
	mcp.AddTool(s, &mcp.Tool{
		Name:  "list_workspaces",
		Title: "List workspaces",
		Description: "List the user's Capy workspaces with each one's kind (class or personal), " +
			"the user's role and rights, and its topic and file counts. With workspace_id, " +
			"return only that workspace, with its topics in order.",
		Annotations: &mcp.ToolAnnotations{
			Title:           "List workspaces",
			ReadOnlyHint:    true,
			DestructiveHint: boolPtr(false),
			IdempotentHint:  true,
			OpenWorldHint:   boolPtr(false),
		},
	}, t.listWorkspaces)
}

type listWorkspacesIn struct {
	WorkspaceID string `json:"workspace_id,omitempty" jsonschema:"A workspace id from an earlier list: return that workspace and its topics"`
}

type listWorkspacesOut struct {
	Workspaces []workspace `json:"workspaces" jsonschema:"The user's workspaces; with workspace_id, only that one"`
	Topics     []topic     `json:"topics,omitempty" jsonschema:"With workspace_id: the workspace's topics in order"`
}

type workspace struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Kind        string   `json:"kind" jsonschema:"class or personal"`
	Role        string   `json:"role,omitempty" jsonschema:"The user's membership: owner, editor or viewer; absent when the user reaches the workspace through a link"`
	CanEdit     bool     `json:"can_edit" jsonschema:"The user may add and change content"`
	CanManage   bool     `json:"can_manage_members" jsonschema:"The user may manage members"`
	TopicCount  int      `json:"topic_count"`
	FileCount   int      `json:"file_count"`
	Tags        []string `json:"tags"`
}

type topic struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
}

func (t *tools) listWorkspaces(ctx context.Context, req *mcp.CallToolRequest, in listWorkspacesIn) (*mcp.CallToolResult, listWorkspacesOut, error) {
	userID := req.Extra.TokenInfo.UserID
	out := listWorkspacesOut{Workspaces: []workspace{}}
	if in.WorkspaceID == "" {
		var list []apimodel.Workspace
		if err := t.get(ctx, userID, "/api/workspaces", &list); err != nil {
			return nil, out, err
		}
		for _, w := range list {
			out.Workspaces = append(out.Workspaces, workspaceRow(w))
		}
		return nil, out, nil
	}
	path := "/api/workspaces/" + url.PathEscape(in.WorkspaceID)
	var one apimodel.Workspace
	if err := t.get(ctx, userID, path, &one); err != nil {
		return nil, out, err
	}
	var topics []apimodel.Topic
	if err := t.get(ctx, userID, path+"/topics", &topics); err != nil {
		return nil, out, err
	}
	out.Workspaces = append(out.Workspaces, workspaceRow(one))
	out.Topics = []topic{}
	for _, tp := range topics {
		out.Topics = append(out.Topics, topic{ID: tp.ID, Name: tp.Name, Description: tp.Description})
	}
	return nil, out, nil
}

func workspaceRow(w apimodel.Workspace) workspace {
	row := workspace{
		ID: w.ID, Name: w.Name, Description: w.Description, Kind: string(w.Kind),
		CanEdit: w.Capabilities.CanEdit, CanManage: w.Capabilities.CanManageMembers,
		TopicCount: w.TopicCount, FileCount: w.FileCount, Tags: []string{},
	}
	if w.Role != nil {
		row.Role = string(*w.Role)
	}
	for _, tag := range w.Tags {
		row.Tags = append(row.Tags, string(tag.Value))
	}
	return row
}

// get runs GET path through the app router as userID and decodes the JSON
// answer into out. The route's validation, body caps, per-operation
// middlewares, account gates and rate classes apply as for the app (§1); the
// general allowance does not, since the MCP message already took it (§7).
func (t *tools) get(ctx context.Context, userID, path string, out any) error {
	ctx = ratelimit.WithBaseTaken(capyauth.WithDispatchedUser(ctx, userID))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	obs.Inject(ctx, req)
	rec := &recorder{header: http.Header{}, status: http.StatusOK}
	t.app.ServeHTTP(rec, req)
	if rec.status >= http.StatusBadRequest {
		return routeError(rec)
	}
	return json.Unmarshal(rec.body.Bytes(), out)
}

// routeError is a refused route as the tool reports it: 404 and 403 read
// "not found or not allowed" (§5), others their status and the route's own
// message.
func routeError(rec *recorder) error {
	if rec.status == http.StatusNotFound || rec.status == http.StatusForbidden {
		return errors.New("not found or not allowed")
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
	if retry := rec.header.Get("Retry-After"); retry != "" {
		parts = append(parts, "retry after "+retry+" s")
	}
	return errors.New(strings.Join(parts, ": "))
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
