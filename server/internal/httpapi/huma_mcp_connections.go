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
	Body apimodel.MCPConnectionList
}
type mcpConnectionOutput struct {
	Body apimodel.MCPConnection
}
type mcpConnectionIDInput struct {
	ID string `path:"id" maxLength:"64"`
}
type mcpWorkspaceIDInput struct {
	ID string `path:"id"`
}
type mcpCallsInput struct {
	ID       string `path:"id"`
	Limit    int    `query:"limit" minimum:"1" maximum:"100" default:"50"`
	Cursor   string `query:"cursor" doc:"Opaque cursor from the previous page"`
	UserID   string `query:"userId" maxLength:"64" doc:"Only this member's calls"`
	ClientID string `query:"clientId" maxLength:"2048" doc:"Only calls through this app's connections (its OAuth client id)"`
}
type mcpConnectionCallsInput struct {
	ID     string `path:"id" maxLength:"64"`
	Limit  int    `query:"limit" minimum:"1" maximum:"100" default:"50"`
	Cursor string `query:"cursor" doc:"Opaque cursor from the previous page"`
}
type mcpCallsOutput struct {
	Body apimodel.MCPCallPage
}
type mcpCallFiltersOutput struct {
	Body apimodel.MCPCallFilters
}

// The caller's outside agents (todo-mcp.md §3): list, revoke, and reconnect a
// revoked or lapsed one, for Settings → Connected apps.
func (a *api) registerMCPConnections(api huma.API) {
	const tag = "MCP connections"
	reg(api, http.MethodGet, "/api/mcp-connections", "listMCPConnections", tag,
		"The address to add in an agent app, and the outside agents connected to the caller's account, history included", http.StatusOK, a.listMCPConnections)
	reg(api, http.MethodPost, "/api/mcp-connections/{id}/revoke", "revokeMCPConnection", tag,
		"Revoke a connection: the app's next MCP call is refused", http.StatusOK, a.revokeMCPConnection)
	reg(api, http.MethodPost, "/api/mcp-connections/{id}/reconnect", "reconnectMCPConnection", tag,
		"Reconnect a revoked or lapsed connection as a new one", http.StatusCreated, a.reconnectMCPConnection)
	reg(api, http.MethodGet, "/api/mcp-connections/{id}/calls", "listMCPConnectionCalls", tag,
		"The caller's own MCP calls through the app of one of their connections (every connection of theirs to "+
			"its client id), reads and writes, newest first, kept 30 days",
		http.StatusOK, a.listMCPConnectionCalls)
	reg(api, http.MethodGet, "/api/workspaces/{id}/mcp-calls", "listWorkspaceMCPCalls", tag,
		"The owner's log of every outside agent's MCP call in the workspace, reads and writes, newest first, kept 30 days",
		http.StatusOK, a.listWorkspaceMCPCalls)
	reg(api, http.MethodGet, "/api/workspaces/{id}/mcp-calls/filters", "listWorkspaceMCPCallFilters", tag,
		"The members and apps with MCP calls in the workspace in the last 30 days, for its log's Member and App choices",
		http.StatusOK, a.listWorkspaceMCPCallFilters)
}

// listWorkspaceMCPCalls is the activity of D21 for the workspace's owner
// alone, workspace settings' Agent activity; anyone else gets 404.
func (a *api) listWorkspaceMCPCalls(ctx context.Context, in *mcpCallsInput) (*mcpCallsOutput, error) {
	if err := a.s.AssertWorkspaceOwner(ctx, userID(ctx), in.ID); err != nil {
		return nil, hErr(err)
	}
	page, err := a.s.ListMCPCalls(ctx, userID(ctx), store.MCPCallFilter{
		WorkspaceID: in.ID, UserID: in.UserID, ClientID: in.ClientID,
	}, in.Cursor, in.Limit)
	if err != nil {
		return nil, hErr(err)
	}
	return &mcpCallsOutput{Body: page}, nil
}

// listWorkspaceMCPCallFilters is the Member and App choices of the
// workspace's activity, for its owner alone; anyone else gets 404.
func (a *api) listWorkspaceMCPCallFilters(ctx context.Context, in *mcpWorkspaceIDInput) (*mcpCallFiltersOutput, error) {
	if err := a.s.AssertWorkspaceOwner(ctx, userID(ctx), in.ID); err != nil {
		return nil, hErr(err)
	}
	filters, err := a.s.ListMCPCallFilters(ctx, in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	return &mcpCallFiltersOutput{Body: filters}, nil
}

// listMCPConnectionCalls is an app's Recent activity in Settings →
// Connected apps: the caller's own calls through every connection of theirs
// to the app of connection {id}, in any workspace or none, so the calls
// before a Reconnect stay listed. Another account's connection answers 404.
func (a *api) listMCPConnectionCalls(ctx context.Context, in *mcpConnectionCallsInput) (*mcpCallsOutput, error) {
	client, err := a.s.MCPConnectionClient(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	page, err := a.s.ListMCPCalls(ctx, userID(ctx), store.MCPCallFilter{
		UserID: userID(ctx), ClientID: client,
	}, in.Cursor, in.Limit)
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
	// The address only where this deployment serves MCP.
	var url string
	if a.cfg.MCP.Enabled() {
		url = a.cfg.MCP.ResourceURL
	}
	return &mcpConnectionsOutput{Body: apimodel.MCPConnectionList{URL: url, Connections: out}}, nil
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
