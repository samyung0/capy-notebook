package store

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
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
	// An assignment, which also names a member's attempt at it.
	MCPItemAssignment = "assignment"
	// A question bank, which belongs to no workspace.
	MCPItemBank = "item_bank"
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

// MCPWrite is what a write changed, or for an unknown outcome what it was to
// change: its operation (create_topic, trash...), the workspace ("" outside
// workspaces or not known) and the item it named or made.
type MCPWrite struct {
	Operation   string
	WorkspaceID string
	Item        MCPItem
}

// mcpItemIDMax is the longest item id an activity row holds (its CHECK).
const mcpItemIDMax = 200

// stored is the write as a row can hold it: an unknown write's item comes
// from the call's arguments, so an id no item can have names no item rather
// than failing the row.
func (w MCPWrite) stored() MCPWrite {
	if utf8.RuneCountInString(w.Item.ID) > mcpItemIDMax {
		w.Item = MCPItem{}
	}
	return w
}

// RecordMCPReads writes one row per workspace a read touched. A workspace
// deleted since the read takes no row, and so does one the user owns no part
// of: a visitor's read of a public or link workspace logs nothing there, as
// the app keeps no visitor log (Epo 2026-12-06, "Stop logging them").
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
			JOIN workspaces w ON w.id = r.workspace
		WHERE w.id IN (`+memberWorkspacesSQL("$1")+`)`,
		call.UserID, call.ConnectionID, call.CallID, call.Tool, workspaces, kinds, items, pages)
	return err
}

// The outcomes of a write's row.
const (
	MCPWriteSucceeded = "succeeded"
	// MCPWriteUnknown is a write that failed in a way that may have changed
	// something.
	MCPWriteUnknown = "unknown"
)

// RecordMCPWrite writes a finished write's one row (D18, D21; Epo
// 2026-12-02): succeeded with what it changed, or unknown with where it was
// to change something, its target as the call's arguments or the retrieval
// service named it. An empty operation is the tool's name. A succeeded
// write's workspace is kept while it exists; an unknown one's only when it is
// one of the user's, so a call that failed in a workspace the user is not in
// leaves nothing there.
func (s *Store) RecordMCPWrite(ctx context.Context, call MCPCallRef, w MCPWrite, outcome string) error {
	w = w.stored()
	workspace := `(SELECT ws.id FROM workspaces ws WHERE ws.id=$6)`
	if outcome == MCPWriteUnknown {
		workspace = `(SELECT ws.id FROM workspaces ws WHERE ws.id=$6 AND ws.id IN (` + memberWorkspacesSQL("$1") + `))`
	}
	_, err := s.pool.Exec(ctx, `INSERT INTO mcp_activity
			(kind, user_id, connection_id, call_id, tool, operation, outcome, workspace_id, item_kind, item_id)
		VALUES ('write', $1, $2, $3, $4, COALESCE(NULLIF($5, ''), $4), $9, `+workspace+`, NULLIF($7, ''), NULLIF($8, ''))`,
		call.UserID, call.ConnectionID, call.CallID, call.Tool, w.Operation, w.WorkspaceID, w.Item.Kind, w.Item.ID, outcome)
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
	ClientApp    *string   `json:"clientApp" enum:"claude,claude_code,chatgpt,codex,vscode,cursor,zed" doc:"The official app the client is, recognised from its CIMD client id or its DCR redirect URIs, never its name; null when it is none of them or its metadata was not read"`
	CallID       string    `json:"callId" doc:"The tool call's server-minted id: a read of several workspaces has a row in each, and an upload link's upload has a row of its own under the call that made the link"`
	Tool         string    `json:"tool" doc:"The MCP tool, such as fetch or save_topic"`
	Operation    *string   `json:"operation" doc:"A write's operation: create_workspace, update_workspace, create_topic, update_topic, delete_topic, update_item, trash, restore, copy_bank_questions, create_upload_link (a link made, nothing uploaded yet), upload (an upload link's upload), retry_processing, copy_item, create_material and edit_document for the pipeline's writes, send_feedback (feedback to Capy's developers, outside workspaces), or for question banks create_bank, update_bank, remove_bank_questions, save_bank_questions, copy_to_bank and duplicate_bank; the tool's name (upload for an upload link's) when its outcome is unknown. Null for a read"`
	Outcome      string    `json:"outcome" enum:"succeeded,unknown" doc:"A write's: succeeded once it changed something, unknown when it failed in a way that may have changed something. A read is succeeded"`
	WorkspaceID  *string   `json:"workspaceId" doc:"Null for a write outside workspaces, or an unknown one that named no workspace of the user's"`
	// WorkspaceName is the workspace's current name to the reader.
	WorkspaceName *string `json:"workspaceName" doc:"The workspace's current name; null when the reader is no longer in it"`
	ItemKind      *string `json:"itemKind" enum:"file,material,chat,topic,workspace,asset,assignment,item_bank" doc:"The kind of item the call named or made (an assignment for a member's attempt at it too; item_bank a question bank); null for a listing"`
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
// or one given to them; a question bank they reach, a default bank named as
// the app names it (My bank, or its owner's).
func mcpItemNameSQL(reader string) string {
	return `CASE a.item_kind
		WHEN 'file' THEN (SELECT f.name FROM files f LEFT JOIN scope s ON s.id=f.workspace_id
			WHERE f.id=a.item_id AND f.submission_position IS NULL AND f.bank_question_id IS NULL
				AND CASE WHEN f.workspace_id IS NULL THEN f.user_id=` + reader + `
					ELSE s.id IS NOT NULL AND (NOT f.hidden OR s.can_edit) END)
		WHEN 'material' THEN mat.title
		WHEN 'asset' THEN (SELECT e.name FROM editor_assets e JOIN materials m ON m.id=e.material_id
			LEFT JOIN scope s ON s.id=m.workspace_id WHERE e.id=a.item_id AND ` + mcpMaterialSeenSQL(reader) + `)
		WHEN 'chat' THEN (SELECT cv.title FROM conversations cv WHERE cv.id=a.item_id AND cv.user_id=` + reader + `)
		WHEN 'topic' THEN (SELECT t.name FROM topics t JOIN scope s ON s.id=t.workspace_id WHERE t.id=a.item_id)
		WHEN 'workspace' THEN (SELECT s.name FROM scope s WHERE s.id=a.item_id)
		WHEN 'assignment' THEN asg.title
		WHEN 'item_bank' THEN (SELECT CASE WHEN NOT b.is_default THEN b.name
				WHEN b.user_id=` + reader + ` THEN 'My bank' ELSE COALESCE(bo.name, '') || '’s bank' END
			FROM item_banks b JOIN users bo ON bo.id=b.user_id
			WHERE b.id=a.item_id AND ` + bankReadableSQL("b.id", reader) + `)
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
			c.client_name, c.client_app, a.call_id, a.tool, a.operation, a.outcome, a.workspace_id, ws.name,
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
			&call.ClientID, &call.ClientName, &call.ClientApp, &call.CallID, &call.Tool, &call.Operation, &call.Outcome,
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
	ClientName *string `json:"clientName" doc:"The client's own name from the newest of its connections that has one; null until read"`
	ClientApp  *string `json:"clientApp" enum:"claude,claude_code,chatgpt,codex,vscode,cursor,zed" doc:"The official app the client is, from the newest of its connections that names one, recognised from its CIMD client id or its DCR redirect URIs, never its name; null when it is none of them or its metadata was not read"`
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
	rows, err = s.pool.Query(ctx, `SELECT c.client_id,
			(array_agg(c.client_name ORDER BY c.created_at DESC) FILTER (WHERE c.client_name IS NOT NULL))[1],
			(array_agg(c.client_app ORDER BY c.created_at DESC) FILTER (WHERE c.client_app IS NOT NULL))[1]
		FROM mcp_activity a JOIN mcp_connections c ON c.id=a.connection_id
		WHERE a.workspace_id=$1 AND a.created_at >= now() - make_interval(days => $2)
		GROUP BY c.client_id ORDER BY 1`, workspaceID, MCPLogDays)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var app MCPCallApp
		if err := rows.Scan(&app.ClientID, &app.ClientName, &app.ClientApp); err != nil {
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
	// Kind is a material's kind (note, quiz, …); "" for a file or assignment.
	Kind string
}

// MCPItemPlace reads where a file, material or assignment is now, trashed or
// not, for an MCP write's activity row and update_item's ordering. It admits
// nothing: the routes the write runs check the user's rights. An unknown item
// is ErrNotFound.
func (s *Store) MCPItemPlace(ctx context.Context, item MCPItem) (MCPPlace, error) {
	query := map[string]string{
		MCPItemFile:       `SELECT COALESCE(workspace_id, ''), COALESCE(topic_id, ''), '' FROM files WHERE id=$1`,
		MCPItemMaterial:   `SELECT COALESCE(workspace_id, ''), COALESCE(topic_id, ''), kind FROM materials WHERE id=$1`,
		MCPItemAssignment: `SELECT workspace_id, '', '' FROM assignments WHERE id=$1`,
	}[item.Kind]
	if query == "" {
		return MCPPlace{}, ErrNotFound
	}
	var place MCPPlace
	err := s.pool.QueryRow(ctx, query, item.ID).Scan(&place.WorkspaceID, &place.TopicID, &place.Kind)
	if isNoRows(err) {
		return MCPPlace{}, ErrNotFound
	}
	return place, err
}

// MCPAssignmentRef names an assignment or graded quiz.
type MCPAssignmentRef struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// MCPAssignmentsHolding lists the assignments of classes userID owns or edits
// that list a file or material among their files, in the order posted. They leave it out while it is in
// the trash and show it again once restored (fillAssignmentFiles), so
// trash_item names them. It admits nothing: trash_item reads it once the
// route trashed the item for its editor.
func (s *Store) MCPAssignmentsHolding(ctx context.Context, userID string, item MCPItem) ([]MCPAssignmentRef, error) {
	column := map[string]string{MCPItemFile: "file_id", MCPItemMaterial: "material_id"}[item.Kind]
	if column == "" {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT a.id, a.title FROM assignment_files af
		JOIN assignments a ON a.id=af.assignment_id WHERE af.`+column+`=$1
			AND workspace_item_visible(true, a.workspace_id, $2)
		ORDER BY a.posted_at, a.id`, item.ID, userID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (MCPAssignmentRef, error) {
		var ref MCPAssignmentRef
		return ref, row.Scan(&ref.ID, &ref.Title)
	})
}

// MCPGradedQuizOf names the graded quiz whose own quiz materialID is, to its
// class's owner and editors, who read it as manage.quizId; "" to anyone else
// and for any other material. trash_item reads it when the route refused the
// quiz, which goes only with its graded quiz.
func (s *Store) MCPGradedQuizOf(ctx context.Context, userID, materialID string) (string, error) {
	var assignmentID, wsID string
	err := s.pool.QueryRow(ctx, `SELECT a.id, a.workspace_id FROM materials m
		JOIN assignments a ON a.id=m.assignment_id WHERE m.id=$1`, materialID).Scan(&assignmentID, &wsID)
	if isNoRows(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	staff, err := s.assignmentStaff(ctx, s.pool, userID, wsID)
	if errors.Is(err, ErrNotFound) || err == nil && !staff {
		return "", nil
	}
	return assignmentID, err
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
