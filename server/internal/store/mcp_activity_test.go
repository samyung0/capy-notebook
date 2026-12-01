package store

import (
	"context"
	"testing"
)

// D18, D21: reads (one row per workspace) and writes (begun, then settled
// or dropped) list in one page newest first, with the item's current name,
// narrowed by connection, user and client; rows and MCP receipts go after
// MCPLogDays while a chat's receipt stays.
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
	refused, err := s.BeginMCPWrite(ctx, call(conn, "000000000000000000000002", "trash_item"))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DropMCPWrite(ctx, refused); err != nil {
		t.Fatal(err)
	}
	wrote, err := s.BeginMCPWrite(ctx, call(conn, "000000000000000000000003", "update_item"))
	if err != nil {
		t.Fatal(err)
	}
	item := MCPItem{Kind: MCPItemFile, ID: file.ID}
	if err := s.SettleMCPWrite(ctx, wrote, MCPWrite{WorkspaceID: ws.ID, Item: item}); err != nil {
		t.Fatal(err)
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
		"connection": {ConnectionID: other},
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
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM mcp_activity WHERE user_id=$1`, user).Scan(&rows); err != nil || rows != 2 {
		t.Fatalf("rows after the prune = %d, %v", rows, err)
	}
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM agent_operations WHERE actor_user_id=$1`, user).Scan(&receipts); err != nil ||
		receipts != 1 {
		t.Fatalf("receipts after the prune = %d, %v", receipts, err)
	}
}
