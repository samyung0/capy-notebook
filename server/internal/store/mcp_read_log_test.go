package store

import (
	"context"
	"testing"
)

// D21: each workspace a call read is one row in that workspace's log, listed
// newest first a page at a time; a workspace that is gone takes none, and
// rows go after MCPLogDays.
func TestMCPReadLog(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_log")
	ws, err := s.CreateWorkspace(ctx, user, WorkspaceCreate{Name: "Read log", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	conn, err := s.AdmitMCPConnection(ctx, user, "client_dcr_log", []string{"capy:read"})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.RecordMCPReads(ctx, user, conn, "list_files", []MCPRead{{WorkspaceID: ws.ID}, {WorkspaceID: "ws_gone"}}); err != nil {
		t.Fatal(err)
	}
	if err := s.RecordMCPReads(ctx, user, conn, "download_file", []MCPRead{{WorkspaceID: ws.ID, ItemID: "f_1"}}); err != nil {
		t.Fatal(err)
	}
	page, err := s.ListMCPWorkspaceCalls(ctx, ws.ID, "", 1)
	if err != nil || len(page.Items) != 1 || page.Items[0].Tool != "download_file" || page.Items[0].ItemID == nil ||
		*page.Items[0].ItemID != "f_1" || page.Items[0].ClientID != "client_dcr_log" || page.NextCursor == "" {
		t.Fatalf("first page = %+v, %v", page, err)
	}
	page, err = s.ListMCPWorkspaceCalls(ctx, ws.ID, page.NextCursor, 1)
	if err != nil || len(page.Items) != 1 || page.Items[0].Tool != "list_files" || page.Items[0].ItemID != nil ||
		page.NextCursor != "" {
		t.Fatalf("second page = %+v, %v", page, err)
	}

	if _, err := s.pool.Exec(ctx, `UPDATE mcp_read_log SET created_at = now() - make_interval(days => $2 + 1)
		WHERE workspace_id=$1 AND tool='list_files'`, ws.ID, MCPLogDays); err != nil {
		t.Fatal(err)
	}
	if page, err := s.ListMCPWorkspaceCalls(ctx, ws.ID, "", 10); err != nil || len(page.Items) != 1 {
		t.Fatalf("past %d days = %+v, %v", MCPLogDays, page, err)
	}
	if err := s.PruneMCPReadLog(ctx); err != nil {
		t.Fatal(err)
	}
	var rows int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM mcp_read_log WHERE workspace_id=$1`, ws.ID).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("rows after the prune = %d, %v", rows, err)
	}
}
