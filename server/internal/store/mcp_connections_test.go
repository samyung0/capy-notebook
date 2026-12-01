package store

import (
	"context"
	"errors"
	"sync"
	"testing"
)

// The per-request connection check (todo-mcp.md §3, phase 0 fallback): the
// first call makes one row even when calls race, a revoked or lapsed newest
// row refuses, and reconnecting makes a new row that admits again.
func TestMCPConnectionLifecycle(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_conn")
	const client = "https://client.example.test/oauth/metadata.json"
	scopes := []string{"capy:read"}

	ids := make([]string, 4)
	var wg sync.WaitGroup
	for i := range ids {
		wg.Go(func() {
			id, err := s.AdmitMCPConnection(ctx, user, client, scopes)
			if err != nil {
				t.Error(err)
			}
			ids[i] = id
		})
	}
	wg.Wait()
	for _, id := range ids[1:] {
		if id != ids[0] {
			t.Fatalf("racing first calls made rows %v, want one", ids)
		}
	}
	list, err := s.ListMCPConnections(ctx, user)
	if err != nil || len(list) != 1 || list[0].State != "live" || list[0].Registration != "cimd" {
		t.Fatalf("list = %+v, %v", list, err)
	}

	if _, err := s.RevokeMCPConnection(ctx, user, ids[0]); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AdmitMCPConnection(ctx, user, client, scopes); !errors.Is(err, ErrMCPConnectionRevoked) {
		t.Fatalf("after revoke: %v", err)
	}
	reopened, err := s.ReconnectMCPConnection(ctx, user, ids[0])
	if err != nil || reopened.State != "live" || reopened.ID == ids[0] {
		t.Fatalf("reconnect = %+v, %v", reopened, err)
	}
	if _, err := s.ReconnectMCPConnection(ctx, user, ids[0]); !errors.Is(err, ErrMCPConnectionNotReconnectable) {
		t.Fatalf("reconnecting the superseded row: %v", err)
	}
	if id, err := s.AdmitMCPConnection(ctx, user, client, scopes); err != nil || id != reopened.ID {
		t.Fatalf("after reconnect: %q, %v", id, err)
	}

	if _, err := s.pool.Exec(ctx, `UPDATE mcp_connections SET last_used_at = now() - interval '31 days'
		WHERE id=$1`, reopened.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AdmitMCPConnection(ctx, user, client, scopes); !errors.Is(err, ErrMCPConnectionLapsed) {
		t.Fatalf("after 31 idle days: %v", err)
	}
	list, err = s.ListMCPConnections(ctx, user)
	if err != nil || len(list) != 2 || list[0].State != "lapsed" || list[1].State != "revoked" {
		t.Fatalf("history = %+v, %v", list, err)
	}

	if _, err := s.RequestAccountDeletion(ctx, user, true); err != nil {
		t.Fatal(err)
	}
	if err := s.PurgeUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	if list, err := s.ListMCPConnections(ctx, user); err != nil || len(list) != 0 {
		t.Fatalf("after purge: %+v, %v", list, err)
	}
}

// D2: only an existing account is admitted; nothing is provisioned.
func TestMCPAccountAllowedNeedsAnAccount(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_account")
	if ok, code, err := s.MCPAccountAllowed(ctx, user); !ok || code != "" || err != nil {
		t.Fatalf("existing account: %v %q %v", ok, code, err)
	}
	if ok, code, err := s.MCPAccountAllowed(ctx, user+"_never"); ok || code != "account_not_found" || err != nil {
		t.Fatalf("unknown identity: %v %q %v", ok, code, err)
	}
}
