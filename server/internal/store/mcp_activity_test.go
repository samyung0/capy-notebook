package store

import (
	"context"
	"strings"
	"testing"
)

// D18, D21: reads (one row per workspace, a page view with its pages) and
// writes (begun running, then settled, dropped or left unknown naming where
// they aimed) list in one page newest first, with the item's current name
// and a material's kind, narrowed by workspace, user and client; the
// workspace's members and apps are its filters; rows and MCP receipts go
// after MCPLogDays while a chat's receipt stays, and a write running past an
// hour turns unknown.
func TestMCPActivity(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_activity")
	ws, err := s.CreateWorkspace(ctx, user, WorkspaceCreate{Name: "Activity", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	file, err := s.createReadyFile(ctx, ws.ID, user, "notes.pdf", "pdf", nil, "", 1, "sources/"+uid("f"))
	if err != nil {
		t.Fatal(err)
	}
	conn, err := s.AdmitMCPConnection(ctx, user, "client_dcr_activity", []string{"capy:read", "capy:write"})
	if err != nil {
		t.Fatal(err)
	}
	other, err := s.AdmitMCPConnection(ctx, user, "client_dcr_other", []string{"capy:read"})
	if err != nil {
		t.Fatal(err)
	}
	call := func(conn, id, tool string) MCPCallRef {
		return MCPCallRef{UserID: user, ConnectionID: conn, CallID: "mcall_" + id, Tool: tool}
	}

	read := call(conn, "000000000000000000000001", "list_files")
	if err := s.RecordMCPReads(ctx, read, []MCPRead{{WorkspaceID: ws.ID}, {WorkspaceID: "ws_gone"}}); err != nil {
		t.Fatal(err)
	}
	refused, err := s.BeginMCPWrite(ctx, call(conn, "000000000000000000000002", "trash_item"), MCPWrite{WorkspaceID: ws.ID})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DropMCPWrite(ctx, refused); err != nil {
		t.Fatal(err)
	}
	wrote, err := s.BeginMCPWrite(ctx, call(conn, "000000000000000000000003", "update_item"), MCPWrite{})
	if err != nil {
		t.Fatal(err)
	}
	if running, err := s.MCPWriteRunning(ctx, "mcall_000000000000000000000003", conn, user); err != nil || !running {
		t.Fatalf("running = %v, %v", running, err)
	}
	item := MCPItem{Kind: MCPItemFile, ID: file.ID}
	if err := s.SettleMCPWrite(ctx, wrote, MCPWrite{WorkspaceID: ws.ID, Item: item}); err != nil {
		t.Fatal(err)
	}
	if running, err := s.MCPWriteRunning(ctx, "mcall_000000000000000000000003", conn, user); err != nil || running {
		t.Fatalf("settled still running = %v, %v", running, err)
	}
	if err := s.RecordMCPReads(ctx, call(other, "000000000000000000000004", "fetch"),
		[]MCPRead{{WorkspaceID: ws.ID, Item: MCPItem{Kind: MCPItemFile, ID: "f_gone"}}}); err != nil {
		t.Fatal(err)
	}

	page, err := s.ListMCPCalls(ctx, user, MCPCallFilter{WorkspaceID: ws.ID}, "", 2)
	if err != nil || len(page.Items) != 2 || page.NextCursor == "" {
		t.Fatalf("first page = %+v, %v", page, err)
	}
	fetch, update := page.Items[0], page.Items[1]
	if fetch.Tool != "fetch" || fetch.ItemName != nil || fetch.ClientID != "client_dcr_other" {
		t.Fatalf("newest = %+v", fetch)
	}
	if update.Kind != "write" || *update.Operation != "update_item" || update.Outcome != "succeeded" ||
		*update.ItemName != "notes.pdf" || *update.WorkspaceName != "Activity" {
		t.Fatalf("write = %+v", update)
	}
	page, err = s.ListMCPCalls(ctx, user, MCPCallFilter{WorkspaceID: ws.ID}, page.NextCursor, 2)
	if err != nil || len(page.Items) != 1 || page.Items[0].Tool != "list_files" || page.Items[0].Operation != nil ||
		page.NextCursor != "" {
		t.Fatalf("second page = %+v, %v", page, err)
	}
	for name, filter := range map[string]MCPCallFilter{
		"user's app": {UserID: user, ClientID: "client_dcr_other"},
		"client":     {WorkspaceID: ws.ID, ClientID: "client_dcr_other"},
	} {
		if page, err := s.ListMCPCalls(ctx, user, filter, "", 10); err != nil || len(page.Items) != 1 ||
			page.Items[0].Tool != "fetch" {
			t.Fatalf("%s filter = %+v, %v", name, page, err)
		}
	}
	if page, err := s.ListMCPCalls(ctx, user, MCPCallFilter{WorkspaceID: ws.ID, UserID: "u_someone"}, "", 10); err != nil ||
		len(page.Items) != 0 {
		t.Fatalf("user filter = %+v, %v", page, err)
	}
	filters, err := s.ListMCPCallFilters(ctx, ws.ID)
	if err != nil || len(filters.Members) != 1 || filters.Members[0].UserID != user || len(filters.Apps) != 2 ||
		filters.Apps[0].ClientID != "client_dcr_activity" || filters.Apps[1].ClientID != "client_dcr_other" {
		t.Fatalf("filters = %+v, %v", filters, err)
	}

	// A page view names its pages; a write left unknown keeps the aim it
	// began with (a note, whose kind the list names), and a pipeline
	// write's names the workspace when it fails; an aim at a workspace the
	// user is not in names none.
	note, err := s.CreateMaterial(ctx, Material{CreatedBy: user, WorkspaceID: ws.ID, Kind: "note", Title: "Cells",
		Content: materialTestContent(t, "# Cells")})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.RecordMCPReads(ctx, call(conn, "000000000000000000000007", "view_pages"),
		[]MCPRead{{WorkspaceID: ws.ID, Item: item, Pages: []int{3, 4}}}); err != nil {
		t.Fatal(err)
	}
	aimed, err := s.BeginMCPWrite(ctx, call(conn, "000000000000000000000008", "edit_document"),
		MCPWrite{WorkspaceID: ws.ID, Item: MCPItem{Kind: MCPItemMaterial, ID: note.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.LeaveMCPWriteUnknown(ctx, aimed, MCPWrite{}); err != nil {
		t.Fatal(err)
	}
	pipelined, err := s.BeginMCPWrite(ctx, call(conn, "000000000000000000000009", "create_note"), MCPWrite{})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.LeaveMCPWriteUnknown(ctx, pipelined, MCPWrite{WorkspaceID: ws.ID}); err != nil {
		t.Fatal(err)
	}
	foreign, err := s.CreateWorkspace(ctx, newBlobTestUser(t, s, "u_mcp_activity_other"), WorkspaceCreate{Name: "Theirs", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.BeginMCPWrite(ctx, call(conn, "00000000000000000000000a", "save_topic"), MCPWrite{WorkspaceID: foreign.ID}); err != nil {
		t.Fatal(err)
	}
	page, err = s.ListMCPCalls(ctx, user, MCPCallFilter{UserID: user, ClientID: "client_dcr_activity"}, "", 4)
	if err != nil || len(page.Items) != 4 {
		t.Fatalf("aims = %+v, %v", page, err)
	}
	running, created, edited, viewed := page.Items[0], page.Items[1], page.Items[2], page.Items[3]
	if running.Outcome != "running" || running.WorkspaceID != nil || *running.Operation != "save_topic" {
		t.Fatalf("running in another's workspace = %+v", running)
	}
	if created.Outcome != "unknown" || *created.WorkspaceID != ws.ID || created.ItemKind != nil {
		t.Fatalf("unknown pipeline write = %+v", created)
	}
	if edited.Outcome != "unknown" || *edited.WorkspaceID != ws.ID || *edited.ItemName != "Cells" ||
		edited.MaterialKind == nil || *edited.MaterialKind != string(MaterialNote) || *edited.Operation != "edit_document" {
		t.Fatalf("unknown edit = %+v", edited)
	}
	if viewed.Tool != "view_pages" || len(viewed.Pages) != 2 || viewed.Pages[0] != 3 || viewed.Pages[1] != 4 ||
		viewed.MaterialKind != nil {
		t.Fatalf("page view = %+v", viewed)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE mcp_activity SET created_at = now() - interval '61 minutes' WHERE call_id=$1`,
		"mcall_00000000000000000000000a"); err != nil {
		t.Fatal(err)
	}

	// The prune: rows past MCPLogDays, and the MCP calls' receipts as old,
	// but never a chat's receipt.
	if _, err := s.pool.Exec(ctx, `UPDATE mcp_activity SET created_at = now() - make_interval(days => $2 + 1)
		WHERE connection_id=$1`, other, MCPLogDays); err != nil {
		t.Fatal(err)
	}
	for _, receipt := range []struct{ id, call string }{
		{"op_mcp_internal", "mcall_000000000000000000000005"},
		{RequestOperationID(user, "mcall_000000000000000000000006"), ""},
		{"op_chat", "call_1"},
	} {
		if _, err := s.pool.Exec(ctx, `INSERT INTO agent_operations (id, kind, request_hash, actor_user_id, call_id, outcome, created_at)
			VALUES ($1, 'trash', 'h', $2, NULLIF($3, ''), 'succeeded', now() - make_interval(days => $4 + 1))`,
			receipt.id, user, receipt.call, MCPLogDays); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.PruneMCPActivity(ctx); err != nil {
		t.Fatal(err)
	}
	var rows, receipts int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM mcp_activity WHERE user_id=$1`, user).Scan(&rows); err != nil || rows != 6 {
		t.Fatalf("rows after the prune = %d, %v", rows, err)
	}
	if running, err := s.MCPWriteRunning(ctx, "mcall_00000000000000000000000a", conn, user); err != nil || running {
		t.Fatalf("an hour-old write still runs: %v, %v", running, err)
	}
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM agent_operations WHERE actor_user_id=$1`, user).Scan(&receipts); err != nil ||
		receipts != 1 {
		t.Fatalf("receipts after the prune = %d, %v", receipts, err)
	}
}

// An aim's item id comes from the call's arguments: one longer than any item
// id begins the row naming no item instead of failing it (review R1).
func TestMCPWriteAimWithOverlongID(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_overlong")
	conn, err := s.AdmitMCPConnection(ctx, user, "client_dcr_overlong", []string{"capy:write"})
	if err != nil {
		t.Fatal(err)
	}
	ref := MCPCallRef{UserID: user, ConnectionID: conn, CallID: "mcall_000000000000000000000001", Tool: "trash_item"}
	long := MCPItem{Kind: MCPItemMaterial, ID: strings.Repeat("m", mcpItemIDMax+1)}
	row, err := s.BeginMCPWrite(ctx, ref, MCPWrite{Item: long})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.LeaveMCPWriteUnknown(ctx, row, MCPWrite{WorkspaceID: "ws_x", Item: long}); err != nil {
		t.Fatal(err)
	}
	var itemID *string
	if err := s.pool.QueryRow(ctx, `SELECT item_id FROM mcp_activity WHERE id=$1`, row).Scan(&itemID); err != nil || itemID != nil {
		t.Fatalf("item_id = %v, %v; want none", itemID, err)
	}
}
