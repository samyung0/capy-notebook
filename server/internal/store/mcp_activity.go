package store

import (
	"context"
	"strconv"
	"time"
)

// MCPLogDays is how long MCP activity is kept: the workspace read log, the
// write records and the MCP calls' receipts (Epo 2026-12-01, D18 and D21).
const MCPLogDays = 30

// The kinds of item an MCP call names (mcp_activity.item_kind).
const (
	MCPItemFile      = "file"
	MCPItemMaterial  = "material"
	MCPItemChat      = "chat"
	MCPItemTopic     = "topic"
	MCPItemWorkspace = "workspace"
	// An image or audio clip uploaded into a note or quiz.
	MCPItemAsset = "asset"
)

// MCPItem is the one item a call named or made; the zero value is none.
type MCPItem struct {
	Kind string
	ID   string
}

// MCPRead is one workspace an outside agent's read touched (todo-mcp.md §3,
// D21), and the item it named; Item is zero for a listing.
type MCPRead struct {
	WorkspaceID string
	Item        MCPItem
}

// MCPCallRef names one tools/call: who made it, through which connection,
// its server-minted id (§4) and its tool.
type MCPCallRef struct {
	UserID       string
	ConnectionID string
	CallID       string
	Tool         string
}

// MCPWrite is what a write changed: its operation (create_topic, trash...),
// the workspace it changed ("" outside workspaces) and the item it named or
// made.
type MCPWrite struct {
	Operation   string
	WorkspaceID string
	Item        MCPItem
}

// RecordMCPReads writes one row per workspace a read touched. A workspace
// deleted since the read takes no row.
func (s *Store) RecordMCPReads(ctx context.Context, call MCPCallRef, reads []MCPRead) error {
	if len(reads) == 0 {
		return nil
	}
	workspaces := make([]string, len(reads))
	kinds := make([]string, len(reads))
	items := make([]string, len(reads))
	for i, read := range reads {
		workspaces[i], kinds[i], items[i] = read.WorkspaceID, read.Item.Kind, read.Item.ID
	}
	_, err := s.pool.Exec(ctx, `INSERT INTO mcp_activity
			(kind, workspace_id, user_id, connection_id, call_id, tool, item_kind, item_id)
		SELECT 'read', w.id, $1, $2, $3, $4, NULLIF(r.kind, ''), NULLIF(r.item, '')
		FROM unnest($5::text[], $6::text[], $7::text[]) AS r(workspace, kind, item) JOIN workspaces w ON w.id = r.workspace`,
		call.UserID, call.ConnectionID, call.CallID, call.Tool, workspaces, kinds, items)
	return err
}

// BeginMCPWrite records a write before it runs, its outcome unknown and its
// operation the tool's name, so no MCP write goes unrecorded (D18, D21): a
// write that cannot be recorded does not run. It returns the row's id.
func (s *Store) BeginMCPWrite(ctx context.Context, call MCPCallRef) (int64, error) {
	var id int64
	err := s.pool.QueryRow(ctx, `INSERT INTO mcp_activity (kind, user_id, connection_id, call_id, tool, operation, outcome)
		VALUES ('write', $1, $2, $3, $4, $4, 'unknown') RETURNING id`,
		call.UserID, call.ConnectionID, call.CallID, call.Tool).Scan(&id)
	return id, err
}

// SettleMCPWrite records that a begun write succeeded and what it changed;
// an empty operation keeps the tool's name. A workspace deleted since keeps
// the row outside workspaces.
func (s *Store) SettleMCPWrite(ctx context.Context, id int64, w MCPWrite) error {
	_, err := s.pool.Exec(ctx, `UPDATE mcp_activity SET outcome='succeeded',
			operation=COALESCE(NULLIF($2, ''), operation),
			workspace_id=(SELECT ws.id FROM workspaces ws WHERE ws.id=$3),
			item_kind=NULLIF($4, ''), item_id=NULLIF($5, '')
		WHERE id=$1 AND kind='write'`, id, w.Operation, w.WorkspaceID, w.Item.Kind, w.Item.ID)
	return err
}

// DropMCPWrite deletes a begun write that was refused before it changed
// anything.
func (s *Store) DropMCPWrite(ctx context.Context, id int64) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM mcp_activity WHERE id=$1 AND kind='write' AND outcome='unknown'`, id)
	return err
}

// MCPWorkspaceCall is one MCP call as an activity list shows it: a read in
// one workspace, or a write (todo-mcp.md §3, D21). Names are current, as the
// reader of the list may see them in the app.
type MCPWorkspaceCall struct {
	ID           string    `json:"id" doc:"The row's id, stable across pages"`
	Kind         string    `json:"kind" enum:"read,write" doc:"read: a read, one row per workspace it touched; write: a change an outside agent made"`
	At           time.Time `json:"at"`
	UserID       string    `json:"userId"`
	UserName     string    `json:"userName"`
	ConnectionID string    `json:"connectionId"`
	ClientID     string    `json:"clientId" doc:"The connection's OAuth client id: a metadata document URL (CIMD) or the id Clerk issued (DCR)"`
	ClientName   *string   `json:"clientName" doc:"The client's own name from its metadata; null until read"`
	CallID       string    `json:"callId" doc:"The tool call's server-minted id: a read of several workspaces has a row in each, and an upload link's upload has a row of its own under the call that made the link"`
	Tool         string    `json:"tool" doc:"The MCP tool, such as fetch or save_topic"`
	Operation    *string   `json:"operation" doc:"A write's operation: create_workspace, update_workspace, create_topic, update_topic, delete_topic, update_item, trash, restore, copy_bank_questions, create_upload_link (a link made, nothing uploaded yet), upload, retry_processing, copy_item, or create_material and edit_document for the pipeline's writes; the tool's name while the outcome is unknown. Null for a read"`
	Outcome      string    `json:"outcome" enum:"succeeded,unknown" doc:"unknown: a write that failed in a way that may have changed something, or is still running"`
	WorkspaceID  *string   `json:"workspaceId" doc:"Null for a write outside workspaces, or one whose outcome is unknown"`
	// WorkspaceName is the workspace's current name to the reader.
	WorkspaceName *string `json:"workspaceName" doc:"The workspace's current name; null when the reader is no longer in it"`
	ItemKind      *string `json:"itemKind" enum:"file,material,chat,topic,workspace,asset" doc:"The kind of item the call named or made; null for a listing"`
	ItemID        *string `json:"itemId" doc:"The item the call named or made; null for a listing"`
	ItemName      *string `json:"itemName" doc:"The item's current name as the reader may see it in the app; null when it is gone or out of the reader's reach (another member's chat, an item hidden from the reader, one moved where the reader cannot open it)"`
}

type MCPWorkspaceCallPage struct {
	Items      []MCPWorkspaceCall `json:"items" nullable:"false"`
	NextCursor string             `json:"nextCursor,omitempty" doc:"Absent on the last page"`
}

// MCPCallFilter narrows an activity list; empty fields keep everything.
type MCPCallFilter struct {
	// WorkspaceID or ConnectionID picks the list: a workspace's (its owner's
	// view) or one connection's (its user's own).
	WorkspaceID  string
	ConnectionID string
	UserID       string
	ClientID     string
}

// mcpItemNameSQL is an activity row a's item's current name as reader may
// see it in the app (a scope CTE of reader's workspaces is in the query): a
// file or material in a workspace of theirs, hidden ones only where they
// edit, or their own outside workspaces (trash included, which they may
// restore); their own chat; a topic or workspace of theirs; an asset of a
// material they may see.
func mcpItemNameSQL(reader string) string {
	materialSeen := `CASE WHEN m.workspace_id IS NULL THEN m.owner_user_id=` + reader + `
		ELSE s.id IS NOT NULL AND (NOT ` + materialHiddenSQL + ` OR s.can_edit) END`
	return `CASE a.item_kind
		WHEN 'file' THEN (SELECT f.name FROM files f LEFT JOIN scope s ON s.id=f.workspace_id
			WHERE f.id=a.item_id AND f.submission_position IS NULL
				AND CASE WHEN f.workspace_id IS NULL THEN f.user_id=` + reader + `
					ELSE s.id IS NOT NULL AND (NOT f.hidden OR s.can_edit) END)
		WHEN 'material' THEN (SELECT m.title FROM materials m LEFT JOIN scope s ON s.id=m.workspace_id
			WHERE m.id=a.item_id AND ` + materialSeen + `)
		WHEN 'asset' THEN (SELECT e.name FROM editor_assets e JOIN materials m ON m.id=e.material_id
			LEFT JOIN scope s ON s.id=m.workspace_id WHERE e.id=a.item_id AND ` + materialSeen + `)
		WHEN 'chat' THEN (SELECT cv.title FROM conversations cv WHERE cv.id=a.item_id AND cv.user_id=` + reader + `)
		WHEN 'topic' THEN (SELECT t.name FROM topics t JOIN scope s ON s.id=t.workspace_id WHERE t.id=a.item_id)
		WHEN 'workspace' THEN (SELECT s.name FROM scope s WHERE s.id=a.item_id)
	END`
}

// ListMCPCalls pages MCP activity of the last MCPLogDays, newest first,
// reads and writes in one list, with names as reader may see them. The
// caller has checked reader's right to the list: a workspace's owner, or a
// connection's user.
func (s *Store) ListMCPCalls(ctx context.Context, reader string, filter MCPCallFilter, cursor string, limit int) (MCPWorkspaceCallPage, error) {
	if limit <= 0 || limit > listPageMax {
		limit = listPageMax
	}
	args := []any{reader, MCPLogDays}
	arg := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	where := ""
	if filter.WorkspaceID != "" {
		where += ` AND a.workspace_id=` + arg(filter.WorkspaceID)
	}
	if filter.ConnectionID != "" {
		where += ` AND a.connection_id=` + arg(filter.ConnectionID)
	}
	if filter.UserID != "" {
		where += ` AND a.user_id=` + arg(filter.UserID)
	}
	if filter.ClientID != "" {
		where += ` AND c.client_id=` + arg(filter.ClientID)
	}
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
		where += ` AND (a.created_at, a.id) < (` + arg(at) + `, ` + arg(id) + `)`
	}
	rows, err := s.pool.Query(ctx, `WITH scope AS (`+accountScopeSQL("$1")+`)
		SELECT a.id, a.kind, a.created_at, a.user_id, COALESCE(u.name, ''), a.connection_id, c.client_id,
			c.client_name, a.call_id, a.tool, a.operation, a.outcome, a.workspace_id, ws.name,
			a.item_kind, a.item_id, `+mcpItemNameSQL("$1")+`
		FROM mcp_activity a JOIN users u ON u.id = a.user_id JOIN mcp_connections c ON c.id = a.connection_id
			LEFT JOIN scope ws ON ws.id = a.workspace_id
		WHERE a.created_at >= now() - make_interval(days => $2)`+where+`
		ORDER BY a.created_at DESC, a.id DESC LIMIT `+arg(limit+1), args...)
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
		var call MCPWorkspaceCall
		if err := rows.Scan(&lastID, &call.Kind, &call.At, &call.UserID, &call.UserName, &call.ConnectionID,
			&call.ClientID, &call.ClientName, &call.CallID, &call.Tool, &call.Operation, &call.Outcome,
			&call.WorkspaceID, &call.WorkspaceName, &call.ItemKind, &call.ItemID, &call.ItemName); err != nil {
			return MCPWorkspaceCallPage{}, err
		}
		call.ID = strconv.FormatInt(lastID, 10)
		out.Items = append(out.Items, call)
	}
	return out, rows.Err()
}

// mcpReceiptSQL holds for an MCP call's receipt (an agent_operations row),
// which has no conversation to cascade from: an internal write route's with
// an MCP actor carries the MCP call id, and a trash or restore route's is
// keyed by it as the request id (RequestOperationID). It is the predicate of
// the partial index agent_operations_mcp_created.
const mcpReceiptSQL = `conversation_id IS NULL AND (call_id LIKE 'mcall\_%' OR id LIKE 'req\_%:mcall\_%')`

// PruneMCPActivity deletes activity older than MCPLogDays, and the MCP calls'
// receipts as old (D18).
func (s *Store) PruneMCPActivity(ctx context.Context) error {
	if _, err := s.pool.Exec(ctx, `DELETE FROM mcp_activity WHERE created_at < now() - make_interval(days => $1)`,
		MCPLogDays); err != nil {
		return err
	}
	_, err := s.pool.Exec(ctx, `DELETE FROM agent_operations
		WHERE `+mcpReceiptSQL+` AND created_at < now() - make_interval(days => $1)`, MCPLogDays)
	return err
}

// MCPPlace is where a file or material is now: its workspace ("" outside
// workspaces) and topic ("" unfiled).
type MCPPlace struct {
	WorkspaceID string
	TopicID     string
}

// MCPItemPlace reads where a file or material is now, trashed or not, for an
// MCP write's activity row and update_item's ordering. It admits nothing: the
// routes the write runs check the user's rights. An unknown item is
// ErrNotFound.
func (s *Store) MCPItemPlace(ctx context.Context, item MCPItem) (MCPPlace, error) {
	table := map[string]string{MCPItemFile: "files", MCPItemMaterial: "materials"}[item.Kind]
	if table == "" {
		return MCPPlace{}, ErrNotFound
	}
	var place MCPPlace
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(workspace_id, ''), COALESCE(topic_id, '') FROM `+table+` WHERE id=$1`,
		item.ID).Scan(&place.WorkspaceID, &place.TopicID)
	if isNoRows(err) {
		return MCPPlace{}, ErrNotFound
	}
	return place, err
}
