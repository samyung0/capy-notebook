package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type mcpConnectionsOutput struct {
	Body []apimodel.MCPConnection `nullable:"false"`
}
type mcpConnectionOutput struct {
	Body apimodel.MCPConnection
}
type mcpConnectionIDInput struct {
	ID string `path:"id" maxLength:"64"`
}
type mcpCallsInput struct {
	ID     string `path:"id"`
	Limit  int    `query:"limit" minimum:"1" maximum:"100" default:"50"`
	Cursor string `query:"cursor" doc:"Opaque cursor from the previous page"`
}
type mcpCallsOutput struct {
	Body apimodel.MCPCallPage
}

// The caller's outside agents (todo-mcp.md §3): list, revoke, and reconnect a
// revoked or lapsed one. Settings → Connected apps comes later from mocks.
func (a *api) registerMCPConnections(api huma.API) {
	const tag = "MCP connections"
	reg(api, http.MethodGet, "/api/mcp-connections", "listMCPConnections", tag,
		"List the outside agents connected to the caller's account, history included", http.StatusOK, a.listMCPConnections)
	reg(api, http.MethodPost, "/api/mcp-connections/{id}/revoke", "revokeMCPConnection", tag,
		"Revoke a connection: the app's next MCP call is refused", http.StatusOK, a.revokeMCPConnection)
	reg(api, http.MethodPost, "/api/mcp-connections/{id}/reconnect", "reconnectMCPConnection", tag,
		"Reconnect a revoked or lapsed connection as a new one", http.StatusCreated, a.reconnectMCPConnection)
	reg(api, http.MethodGet, "/api/workspaces/{id}/mcp-calls", "listWorkspaceMCPCalls", tag,
		"The owner's log of every outside agent's MCP call in the workspace, newest first, kept 30 days",
		http.StatusOK, a.listWorkspaceMCPCalls)
}

// listWorkspaceMCPCalls is the read log of D21 for the workspace's owner
// alone; anyone else gets 404. Workspace settings shows it once mocked.
func (a *api) listWorkspaceMCPCalls(ctx context.Context, in *mcpCallsInput) (*mcpCallsOutput, error) {
	if err := a.s.AssertWorkspaceOwner(ctx, userID(ctx), in.ID); err != nil {
		return nil, hErr(err)
	}
	page, err := a.s.ListMCPWorkspaceCalls(ctx, in.ID, in.Cursor, in.Limit)
	if err != nil {
		return nil, hErr(err)
	}
	return &mcpCallsOutput{Body: page}, nil
}

func (a *api) listMCPConnections(ctx context.Context, _ *struct{}) (*mcpConnectionsOutput, error) {
	out, err := a.s.ListMCPConnections(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	return &mcpConnectionsOutput{Body: out}, nil
}

func (a *api) revokeMCPConnection(ctx context.Context, in *mcpConnectionIDInput) (*mcpConnectionOutput, error) {
	out, err := a.s.RevokeMCPConnection(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	return &mcpConnectionOutput{Body: out}, nil
}

func (a *api) reconnectMCPConnection(ctx context.Context, in *mcpConnectionIDInput) (*mcpConnectionOutput, error) {
	out, err := a.s.ReconnectMCPConnection(ctx, userID(ctx), in.ID)
	if errors.Is(err, store.ErrMCPConnectionNotReconnectable) {
		return nil, conflictError("connection_not_reconnectable",
			"only an app's newest connection, once revoked or lapsed, can be reconnected")
	}
	if err != nil {
		return nil, hErr(err)
	}
	return &mcpConnectionOutput{Body: out}, nil
}
