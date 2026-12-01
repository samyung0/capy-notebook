package store

import (
	"context"
	"strconv"
	"time"
)

// MCPLogDays is how long a workspace keeps its MCP read log, the same as the
// MCP write receipts (Epo 2026-12-01, D18 and D21).
const MCPLogDays = 30

// MCPRead is one workspace an outside agent's read touched (todo-mcp.md §3,
// D21), and the item it named; ItemID is empty for a listing.
type MCPRead struct {
	WorkspaceID string
	ItemID      string
}

// RecordMCPReads writes one read-log row per workspace a call through
// connectionID touched. A workspace deleted since the read takes no row.
func (s *Store) RecordMCPReads(ctx context.Context, userID, connectionID, tool string, reads []MCPRead) error {
	if len(reads) == 0 {
		return nil
	}
	workspaces := make([]string, len(reads))
	items := make([]string, len(reads))
	for i, read := range reads {
		workspaces[i], items[i] = read.WorkspaceID, read.ItemID
	}
	_, err := s.pool.Exec(ctx, `INSERT INTO mcp_read_log (workspace_id, user_id, connection_id, tool, item_id)
		SELECT w.id, $1, $2, $3, NULLIF(r.item, '')
		FROM unnest($4::text[], $5::text[]) AS r(workspace, item) JOIN workspaces w ON w.id = r.workspace`,
		userID, connectionID, tool, workspaces, items)
	return err
}

// MCPWorkspaceCall is one MCP call in a workspace as its owner's log shows it
// (D21).
type MCPWorkspaceCall struct {
	Kind         string    `json:"kind" enum:"read" doc:"read: a read an outside agent made; the write receipts join in phase 2 of todo-mcp.md"`
	At           time.Time `json:"at"`
	UserID       string    `json:"userId"`
	UserName     string    `json:"userName"`
	ConnectionID string    `json:"connectionId"`
	ClientID     string    `json:"clientId" doc:"The connection's OAuth client id: a metadata document URL (CIMD) or the id Clerk issued (DCR)"`
	ClientName   *string   `json:"clientName" doc:"The client's own name from its metadata; null until read"`
	Tool         string    `json:"tool"`
	ItemID       *string   `json:"itemId" doc:"The file or chat the call named; null for a listing"`
}

type MCPWorkspaceCallPage struct {
	Items      []MCPWorkspaceCall `json:"items" nullable:"false"`
	NextCursor string             `json:"nextCursor,omitempty" doc:"Absent on the last page"`
}

// ListMCPWorkspaceCalls pages a workspace's MCP calls of the last MCPLogDays,
// newest first. The caller has checked the reader owns the workspace.
//
// Phase 2 seam: the write receipts (agent_operations rows with a connection
// id) join here as a second branch on the same columns with kind "write", and
// the cursor's key then names its table as ListItems' does.
func (s *Store) ListMCPWorkspaceCalls(ctx context.Context, workspaceID, cursor string, limit int) (MCPWorkspaceCallPage, error) {
	if limit <= 0 || limit > listPageMax {
		limit = listPageMax
	}
	args := []any{workspaceID, MCPLogDays}
	after := ""
	if primary, key, ok, err := decodeListCursor(cursor); err != nil {
		return MCPWorkspaceCallPage{}, err
	} else if ok {
		at, err := time.Parse(time.RFC3339Nano, primary)
		if err != nil {
			return MCPWorkspaceCallPage{}, ErrInvalidCursor
		}
		id, err := strconv.ParseInt(key, 10, 64)
		if err != nil {
			return MCPWorkspaceCallPage{}, ErrInvalidCursor
		}
		args = append(args, at, id)
		after = ` AND (l.created_at, l.id) < ($3, $4)`
	}
	args = append(args, limit+1)
	rows, err := s.pool.Query(ctx, `SELECT l.id, l.created_at, l.user_id, COALESCE(u.name, ''), l.connection_id,
			c.client_id, c.client_name, l.tool, l.item_id
		FROM mcp_read_log l JOIN users u ON u.id = l.user_id JOIN mcp_connections c ON c.id = l.connection_id
		WHERE l.workspace_id = $1 AND l.created_at >= now() - make_interval(days => $2)`+after+`
		ORDER BY l.created_at DESC, l.id DESC LIMIT $`+strconv.Itoa(len(args)), args...)
	if err != nil {
		return MCPWorkspaceCallPage{}, err
	}
	defer rows.Close()
	out := MCPWorkspaceCallPage{Items: []MCPWorkspaceCall{}}
	var lastID int64
	for rows.Next() {
		if len(out.Items) == limit {
			last := out.Items[limit-1]
			out.NextCursor = encodeListCursor(last.At.UTC().Format(time.RFC3339Nano), strconv.FormatInt(lastID, 10))
			break
		}
		call := MCPWorkspaceCall{Kind: "read"}
		if err := rows.Scan(&lastID, &call.At, &call.UserID, &call.UserName, &call.ConnectionID,
			&call.ClientID, &call.ClientName, &call.Tool, &call.ItemID); err != nil {
			return MCPWorkspaceCallPage{}, err
		}
		out.Items = append(out.Items, call)
	}
	return out, rows.Err()
}

// PruneMCPReadLog deletes read-log rows older than MCPLogDays.
func (s *Store) PruneMCPReadLog(ctx context.Context) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM mcp_read_log WHERE created_at < now() - make_interval(days => $1)`,
		MCPLogDays)
	return err
}
