package store

import (
	"context"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// MCPLogDays is how long MCP activity is kept: the workspace read log, the
// write records and the MCP calls' receipts (Epo 2026-12-01, D18 and D21).
const MCPLogDays = 30

// mcpWriteRunMax is how long a write's row may stay running: far past the
// longest call (an upload's turn, body and bucket PUT, under 10 minutes), so
// an older running row was left by a process that ended, and the sweep marks
// it unknown.
const mcpWriteRunMax = time.Hour

// The kinds of item an MCP call names (mcp_activity.item_kind).
const (
	MCPItemFile      = "file"
	MCPItemMaterial  = "material"
	MCPItemChat      = "chat"
	MCPItemTopic     = "topic"
	MCPItemWorkspace = "workspace"
	// An image or audio clip uploaded into a note or quiz.
	MCPItemAsset = "asset"
	// An assignment, which also names a member's attempt at it.
	MCPItemAssignment = "assignment"
)

// MCPItem is the one item a call named or made; the zero value is none.
type MCPItem struct {
	Kind string
	ID   string
}

// MCPRead is one workspace an outside agent's read touched (todo-mcp.md §3,
// D21), and the item it named; Item is zero for a listing. Pages are the
// pages a page view showed, ascending.
type MCPRead struct {
	WorkspaceID string
	Item        MCPItem
	Pages       []int
}

// MCPCallRef names one tools/call: who made it, through which connection,
// its server-minted id (§4) and its tool.
type MCPCallRef struct {
	UserID       string
	ConnectionID string
	CallID       string
	Tool         string
}

// MCPWrite is what a write changed, or is to change: its operation
// (create_topic, trash...), the workspace ("" outside workspaces or not
// known) and the item it named or made.
type MCPWrite struct {
	Operation   string
	WorkspaceID string
	Item        MCPItem
}

// mcpItemIDMax is the longest item id an activity row holds (its CHECK).
const mcpItemIDMax = 200

// stored is the write as a row can hold it: an aim's item comes from the
// call's arguments, so an id no item can have names no item rather than
// failing the row.
func (w MCPWrite) stored() MCPWrite {
	if utf8.RuneCountInString(w.Item.ID) > mcpItemIDMax {
		w.Item = MCPItem{}
	}
	return w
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
	pages := make([]string, len(reads))
	for i, read := range reads {
		workspaces[i], kinds[i], items[i] = read.WorkspaceID, read.Item.Kind, read.Item.ID
		numbers := make([]string, len(read.Pages))
		for j, page := range read.Pages {
			numbers[j] = strconv.Itoa(page)
		}
		pages[i] = strings.Join(numbers, ",")
	}
	_, err := s.pool.Exec(ctx, `INSERT INTO mcp_activity
			(kind, workspace_id, user_id, connection_id, call_id, tool, item_kind, item_id, pages)
		SELECT 'read', w.id, $1, $2, $3, $4, NULLIF(r.kind, ''), NULLIF(r.item, ''),
			string_to_array(NULLIF(r.pages, ''), ',')::int[]
		FROM unnest($5::text[], $6::text[], $7::text[], $8::text[]) AS r(workspace, kind, item, pages)
			JOIN workspaces w ON w.id = r.workspace`,
		call.UserID, call.ConnectionID, call.CallID, call.Tool, workspaces, kinds, items, pages)
	return err
}

// mcpAimSQL is the workspace a write of user's aims at (both SQL
// expressions): the workspace when it is one of user's, so a write whose
// outcome stays unknown reaches its owner (D21), while a call refused in a
// workspace the user is not in leaves nothing there.
func mcpAimSQL(workspace, user string) string {
	return `(SELECT ws.id FROM workspaces ws WHERE ws.id=` + workspace + ` AND ws.id IN (` + memberWorkspacesSQL(user) + `))`
}

// BeginMCPWrite records a write before it runs, running, so no MCP write goes
// unrecorded (D18, D21): a write that cannot be recorded does not run. aim is
// where it is to write, as its arguments name it: its operation (the tool's
// name when empty), its workspace and its item, so a write whose outcome
// stays unknown still names them. It returns the row's id.
func (s *Store) BeginMCPWrite(ctx context.Context, call MCPCallRef, aim MCPWrite) (int64, error) {
	aim = aim.stored()
	var id int64
	err := s.pool.QueryRow(ctx, `INSERT INTO mcp_activity
			(kind, user_id, connection_id, call_id, tool, operation, outcome, workspace_id, item_kind, item_id)
		VALUES ('write', $1, $2, $3, $4, COALESCE(NULLIF($5, ''), $4), 'running', `+mcpAimSQL("$6", "$1")+`,
			NULLIF($7, ''), NULLIF($8, '')) RETURNING id`,
		call.UserID, call.ConnectionID, call.CallID, call.Tool, aim.Operation, aim.WorkspaceID, aim.Item.Kind, aim.Item.ID).Scan(&id)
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

// LeaveMCPWriteUnknown records that a begun write failed in a way that may
// have changed something: its outcome is unknown, and aim, when it names
// them, is the workspace and item it was to change (a pipeline write's, which
// the retrieval service names in its failure); otherwise the row keeps the
// aim it began with.
func (s *Store) LeaveMCPWriteUnknown(ctx context.Context, id int64, aim MCPWrite) error {
	aim = aim.stored()
	_, err := s.pool.Exec(ctx, `UPDATE mcp_activity a SET outcome='unknown',
			workspace_id=CASE WHEN $2='' THEN a.workspace_id ELSE `+mcpAimSQL("$2", "a.user_id")+` END,
			item_kind=COALESCE(NULLIF($3, ''), a.item_kind), item_id=CASE WHEN $3='' THEN a.item_id ELSE $4 END
		WHERE a.id=$1 AND a.kind='write' AND a.outcome='running'`, id, aim.WorkspaceID, aim.Item.Kind, aim.Item.ID)
	return err
}

// DropMCPWrite deletes a begun write that was refused before it changed
// anything.
func (s *Store) DropMCPWrite(ctx context.Context, id int64) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM mcp_activity WHERE id=$1 AND kind='write' AND outcome='running'`, id)
	return err
}

// MCPWriteRunning reports whether userID's call callID through connectionID
// is a write the gateway is running: the internal write routes admit an MCP
// actor only then, so a made-up call id, or a retry landing after the
// gateway answered, writes nothing.
func (s *Store) MCPWriteRunning(ctx context.Context, callID, connectionID, userID string) (bool, error) {
	var running bool
	err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM mcp_activity
		WHERE call_id=$1 AND outcome='running' AND kind='write' AND connection_id=$2 AND user_id=$3)`,
		callID, connectionID, userID).Scan(&running)
	return running, err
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
	Operation    *string   `json:"operation" doc:"A write's operation: create_workspace, update_workspace, create_topic, update_topic, delete_topic, update_item, trash, restore, copy_bank_questions, create_upload_link (a link made, nothing uploaded yet), upload (an upload link's upload), retry_processing, copy_item, or create_material and edit_document for the pipeline's writes; the tool's name while it runs or when its outcome is unknown, until it settles. Null for a read"`
	Outcome      string    `json:"outcome" enum:"running,succeeded,unknown" doc:"A write's: running while the call runs, succeeded once it changed something, unknown when it failed in a way that may have changed something. A read is succeeded"`
	WorkspaceID  *string   `json:"workspaceId" doc:"Null for a write outside workspaces, or a running pipeline write (its workspace is known once it answers)"`
	// WorkspaceName is the workspace's current name to the reader.
	WorkspaceName *string `json:"workspaceName" doc:"The workspace's current name; null when the reader is no longer in it"`
	ItemKind      *string `json:"itemKind" enum:"file,material,chat,topic,workspace,asset,assignment" doc:"The kind of item the call named or made (an assignment for a member's attempt at it too); null for a listing"`
	ItemID        *string `json:"itemId" doc:"The item the call named or made; null for a listing"`
	ItemName      *string `json:"itemName" doc:"The item's current name as the reader may see it in the app; null when it is gone or out of the reader's reach (another member's chat, an item hidden from the reader, one moved where the reader cannot open it)"`
	// MaterialKind follows itemName's reach, so a hidden item's kind stays
	// hidden too.
	MaterialKind *string `json:"materialKind" enum:"mindmap,diagram,quiz,flashcards,note,canvas" doc:"A material's kind when itemName is given; null for other items"`
	// AssignmentKind follows itemName's reach as MaterialKind does.
	AssignmentKind *string `json:"assignmentKind" enum:"marked,unmarked" doc:"An assignment's kind when itemName is given (marked: a graded quiz); null for other items"`
	Pages          []int32 `json:"pages" doc:"The pages a page view showed (view_pages, or get_assignment with pages), ascending; null for every other row"`
}

type MCPWorkspaceCallPage struct {
	Items      []MCPWorkspaceCall `json:"items" nullable:"false"`
	NextCursor string             `json:"nextCursor,omitempty" doc:"Absent on the last page"`
}

// MCPCallFilter narrows an activity list; empty fields keep everything.
type MCPCallFilter struct {
	// WorkspaceID picks a workspace's list (its owner's view).
	WorkspaceID string
	UserID      string
	// ClientID keeps the calls through that app's connections (of UserID's
	// when given): a user's list of one app spans every connection of theirs
	// to it, so the calls before a Reconnect stay listed.
	ClientID string
}

// mcpItemNameSQL is an activity row a's item's current name as reader may
// see it in the app (a scope CTE of reader's workspaces is in the query, and
// mat and asg, the row's material and assignment as the reader may see
// them): a file or material in a workspace of theirs, hidden ones only where
// they edit, or their own outside workspaces (trash included, which they may
// restore); their own chat; a topic or workspace of theirs; an asset of a
// material they may see; an assignment of a class of theirs they own or edit,
// or one given to them.
func mcpItemNameSQL(reader string) string {
	return `CASE a.item_kind
		WHEN 'file' THEN (SELECT f.name FROM files f LEFT JOIN scope s ON s.id=f.workspace_id
			WHERE f.id=a.item_id AND f.submission_position IS NULL
				AND CASE WHEN f.workspace_id IS NULL THEN f.user_id=` + reader + `
					ELSE s.id IS NOT NULL AND (NOT f.hidden OR s.can_edit) END)
		WHEN 'material' THEN mat.title
		WHEN 'asset' THEN (SELECT e.name FROM editor_assets e JOIN materials m ON m.id=e.material_id
			LEFT JOIN scope s ON s.id=m.workspace_id WHERE e.id=a.item_id AND ` + mcpMaterialSeenSQL(reader) + `)
		WHEN 'chat' THEN (SELECT cv.title FROM conversations cv WHERE cv.id=a.item_id AND cv.user_id=` + reader + `)
		WHEN 'topic' THEN (SELECT t.name FROM topics t JOIN scope s ON s.id=t.workspace_id WHERE t.id=a.item_id)
		WHEN 'workspace' THEN (SELECT s.name FROM scope s WHERE s.id=a.item_id)
		WHEN 'assignment' THEN asg.title
	END`
}

// mcpAssignmentSeenSQL is the LATERAL row of activity row a's assignment as
// reader may see it in the app: in a class of the scope CTE (its owner's
// account live) they own or are an editor member of, or given to them once
// published.
func mcpAssignmentSeenSQL(reader string) string {
	return `SELECT asg.title, asg.kind FROM assignments asg JOIN scope s ON s.id=asg.workspace_id
		JOIN workspaces w ON w.id=asg.workspace_id
		LEFT JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=` + reader + `
		WHERE a.item_kind='assignment' AND asg.id=a.item_id AND w.kind='class' AND (w.user_id=` + reader + ` OR wm.role='editor'
			OR (wm.role IS NOT NULL AND NOT asg.draft AND (asg.assign_all
				OR EXISTS (SELECT 1 FROM assignment_assignees aa WHERE aa.assignment_id=asg.id AND aa.user_id=` + reader + `))))`
}

// mcpMaterialSeenSQL holds when reader may see material m (s its workspace
// in the scope CTE): in a workspace of theirs, a hidden one only where they
// edit, or their own outside workspaces.
func mcpMaterialSeenSQL(reader string) string {
	return `CASE WHEN m.workspace_id IS NULL THEN m.owner_user_id=` + reader + `
		ELSE s.id IS NOT NULL AND (NOT ` + materialHiddenSQL + ` OR s.can_edit) END`
}

// ListMCPCalls pages MCP activity of the last MCPLogDays, newest first,
// reads and writes in one list, with names as reader may see them. The
// caller has checked reader's right to the list: a workspace's owner, or the
// user whose own calls it lists.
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
	if filter.UserID != "" {
		where += ` AND a.user_id=` + arg(filter.UserID)
	}
	if filter.ClientID != "" {
		connections := `SELECT id FROM mcp_connections WHERE client_id=` + arg(filter.ClientID)
		if filter.UserID != "" {
			connections += ` AND user_id=` + arg(filter.UserID)
		}
		where += ` AND a.connection_id IN (` + connections + `)`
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
			a.item_kind, a.item_id, `+mcpItemNameSQL("$1")+`, mat.kind, asg.kind, a.pages
		FROM mcp_activity a JOIN users u ON u.id = a.user_id JOIN mcp_connections c ON c.id = a.connection_id
			LEFT JOIN scope ws ON ws.id = a.workspace_id
			LEFT JOIN LATERAL (SELECT m.title, m.kind FROM materials m LEFT JOIN scope s ON s.id=m.workspace_id
				WHERE a.item_kind='material' AND m.id=a.item_id AND `+mcpMaterialSeenSQL("$1")+`) mat ON true
			LEFT JOIN LATERAL (`+mcpAssignmentSeenSQL("$1")+`) asg ON true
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
			&call.WorkspaceID, &call.WorkspaceName, &call.ItemKind, &call.ItemID, &call.ItemName,
			&call.MaterialKind, &call.AssignmentKind, &call.Pages); err != nil {
			return MCPWorkspaceCallPage{}, err
		}
		call.ID = strconv.FormatInt(lastID, 10)
		out.Items = append(out.Items, call)
	}
	return out, rows.Err()
}

// MCPCallFilters are the members and apps with activity in a workspace in
// the last MCPLogDays, for its list's Member and App choices.
type MCPCallFilters struct {
	Members []MCPCallMember `json:"members" nullable:"false" doc:"By name"`
	Apps    []MCPCallApp    `json:"apps" nullable:"false" doc:"By client id"`
}

type MCPCallMember struct {
	UserID   string `json:"userId"`
	UserName string `json:"userName"`
}

type MCPCallApp struct {
	ClientID   string  `json:"clientId" doc:"The OAuth client id, as the list's clientId filter takes it"`
	ClientName *string `json:"clientName" doc:"The client's own name from the newest of its connections; null until read"`
}

// ListMCPCallFilters reads a workspace's MCPCallFilters; the caller has
// checked the reader owns it.
func (s *Store) ListMCPCallFilters(ctx context.Context, workspaceID string) (MCPCallFilters, error) {
	out := MCPCallFilters{Members: []MCPCallMember{}, Apps: []MCPCallApp{}}
	rows, err := s.pool.Query(ctx, `SELECT a.user_id, COALESCE(min(u.name), '') FROM mcp_activity a JOIN users u ON u.id=a.user_id
		WHERE a.workspace_id=$1 AND a.created_at >= now() - make_interval(days => $2)
		GROUP BY a.user_id ORDER BY 2, 1`, workspaceID, MCPLogDays)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var member MCPCallMember
		if err := rows.Scan(&member.UserID, &member.UserName); err != nil {
			rows.Close()
			return out, err
		}
		out.Members = append(out.Members, member)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return out, err
	}
	rows, err = s.pool.Query(ctx, `SELECT c.client_id, (array_agg(c.client_name ORDER BY c.created_at DESC))[1]
		FROM mcp_activity a JOIN mcp_connections c ON c.id=a.connection_id
		WHERE a.workspace_id=$1 AND a.created_at >= now() - make_interval(days => $2)
		GROUP BY c.client_id ORDER BY 1`, workspaceID, MCPLogDays)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var app MCPCallApp
		if err := rows.Scan(&app.ClientID, &app.ClientName); err != nil {
			return out, err
		}
		out.Apps = append(out.Apps, app)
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
// receipts as old (D18), and marks unknown a write still running past
// mcpWriteRunMax, whose process ended before it settled.
func (s *Store) PruneMCPActivity(ctx context.Context) error {
	if _, err := s.pool.Exec(ctx, `DELETE FROM mcp_activity WHERE created_at < now() - make_interval(days => $1)`,
		MCPLogDays); err != nil {
		return err
	}
	if _, err := s.pool.Exec(ctx, `UPDATE mcp_activity SET outcome='unknown'
		WHERE outcome='running' AND created_at < now() - make_interval(secs => $1)`, mcpWriteRunMax.Seconds()); err != nil {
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

// MCPItemPlace reads where a file, material or assignment is now, trashed or
// not, for an MCP write's activity row and update_item's ordering. It admits
// nothing: the routes the write runs check the user's rights. An unknown item
// is ErrNotFound.
func (s *Store) MCPItemPlace(ctx context.Context, item MCPItem) (MCPPlace, error) {
	query := map[string]string{
		MCPItemFile:       `SELECT COALESCE(workspace_id, ''), COALESCE(topic_id, '') FROM files WHERE id=$1`,
		MCPItemMaterial:   `SELECT COALESCE(workspace_id, ''), COALESCE(topic_id, '') FROM materials WHERE id=$1`,
		MCPItemAssignment: `SELECT workspace_id, '' FROM assignments WHERE id=$1`,
	}[item.Kind]
	if query == "" {
		return MCPPlace{}, ErrNotFound
	}
	var place MCPPlace
	err := s.pool.QueryRow(ctx, query, item.ID).Scan(&place.WorkspaceID, &place.TopicID)
	if isNoRows(err) {
		return MCPPlace{}, ErrNotFound
	}
	return place, err
}

// MCPAttemptAssignment names the assignment of an assignment attempt, for an
// MCP call's activity row: a member's attempt is logged by its assignment.
// It admits nothing; an unknown attempt is ErrNotFound.
func (s *Store) MCPAttemptAssignment(ctx context.Context, attemptID string) (string, error) {
	var id string
	err := s.pool.QueryRow(ctx, `SELECT assignment_id FROM attempts WHERE id=$1 AND assignment_id IS NOT NULL`, attemptID).Scan(&id)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	return id, err
}
