package store

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The per-request connection check (todo-mcp.md §3, phase 0 fallback): the
// first call makes one row even when calls race, and only that call reports
// it made it; a revoked or lapsed newest row refuses, and reconnecting makes a
// new row that admits again, with the old row's client name, logo and app.
func TestMCPConnectionLifecycle(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_conn")
	const client = "https://client.example.test/oauth/metadata.json"
	scopes := []string{"capy:read"}

	ids := make([]string, 4)
	var creators atomic.Int32
	var wg sync.WaitGroup
	for i := range ids {
		wg.Go(func() {
			id, created, err := s.AdmitMCPConnection(ctx, user, client, scopes)
			if err != nil {
				t.Error(err)
			}
			ids[i] = id
			if created {
				creators.Add(1)
			}
		})
	}
	wg.Wait()
	for _, id := range ids[1:] {
		if id != ids[0] {
			t.Fatalf("racing first calls made rows %v, want one", ids)
		}
	}
	if creators.Load() != 1 {
		t.Fatalf("%d racing first calls reported making the row, want one", creators.Load())
	}
	list, err := s.ListMCPConnections(ctx, user)
	if err != nil || len(list) != 1 || list[0].State != "live" || list[0].Registration != "cimd" {
		t.Fatalf("list = %+v, %v", list, err)
	}
	name, logo, app := "Claude", "https://client.example.test/logo.png", "claude"
	if err := s.SetMCPConnectionClient(ctx, user, client, &name, &logo, &app); err != nil {
		t.Fatal(err)
	}

	if _, err := s.RevokeMCPConnection(ctx, user, ids[0]); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.AdmitMCPConnection(ctx, user, client, scopes); !errors.Is(err, ErrMCPConnectionRevoked) {
		t.Fatalf("after revoke: %v", err)
	}
	reopened, err := s.ReconnectMCPConnection(ctx, user, ids[0])
	if err != nil || reopened.State != "live" || reopened.ID == ids[0] {
		t.Fatalf("reconnect = %+v, %v", reopened, err)
	}
	if reopened.ClientName == nil || *reopened.ClientName != name || reopened.ClientLogoURL == nil ||
		*reopened.ClientLogoURL != logo || reopened.ClientApp == nil || *reopened.ClientApp != app {
		t.Fatalf("reconnected row's client = %v %v %v", reopened.ClientName, reopened.ClientLogoURL, reopened.ClientApp)
	}
	if _, err := s.ReconnectMCPConnection(ctx, user, ids[0]); !errors.Is(err, ErrMCPConnectionNotReconnectable) {
		t.Fatalf("reconnecting the superseded row: %v", err)
	}
	if id, _, err := s.AdmitMCPConnection(ctx, user, client, scopes); err != nil || id != reopened.ID {
		t.Fatalf("after reconnect: %q, %v", id, err)
	}

	if _, err := s.pool.Exec(ctx, `UPDATE mcp_connections SET last_used_at = now() - interval '31 days'
		WHERE id=$1`, reopened.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.AdmitMCPConnection(ctx, user, client, scopes); !errors.Is(err, ErrMCPConnectionLapsed) {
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

// Review (client metadata, minor 2): a client's metadata lands on every one
// of the user's rows for it, so a Revoke and Reconnect made while it was read,
// which copied nothing, gets it too.
func TestMCPConnectionClientFillsEveryRow(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_fill")
	const client = "client_dcr_fill"
	first, _, err := s.AdmitMCPConnection(ctx, user, client, []string{"capy:read"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.RevokeMCPConnection(ctx, user, first); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReconnectMCPConnection(ctx, user, first); err != nil {
		t.Fatal(err)
	}
	name, app := "Cursor", "cursor"
	if err := s.SetMCPConnectionClient(ctx, user, client, &name, nil, &app); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListMCPConnections(ctx, user)
	if err != nil || len(list) != 2 {
		t.Fatalf("list = %+v, %v", list, err)
	}
	for _, c := range list {
		if c.ClientName == nil || *c.ClientName != name || c.ClientApp == nil || *c.ClientApp != app {
			t.Fatalf("%s (%s): client %v %v", c.ID, c.State, c.ClientName, c.ClientApp)
		}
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

// Review findings 2 and 5 (phase 0): an admitted call moves last_used_at only
// once it is over a minute old, and sets the row's scopes to the token's, so a
// grant widened by re-consent shows as granted and a reconnected row takes
// its scopes from its next call.
func TestMCPConnectionTouchAndScopes(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_touch")
	const client = "client_dcr_touch"
	read, both := []string{"capy:read"}, []string{"capy:read", "capy:write"}
	id, _, err := s.AdmitMCPConnection(ctx, user, client, read)
	if err != nil {
		t.Fatal(err)
	}
	state := func() (scopes []string, idle time.Duration) {
		t.Helper()
		var seconds float64
		if err := s.pool.QueryRow(ctx, `SELECT scopes, extract(epoch FROM now() - last_used_at)
			FROM mcp_connections WHERE id=(`+newestMCPConnection+`)`, user, client).Scan(&scopes, &seconds); err != nil {
			t.Fatal(err)
		}
		return scopes, time.Duration(seconds * float64(time.Second))
	}
	idleFor := func(d time.Duration) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, `UPDATE mcp_connections SET last_used_at = now() - make_interval(secs => $2)
			WHERE id=$1`, id, d.Seconds()); err != nil {
			t.Fatal(err)
		}
	}

	idleFor(30 * time.Second)
	if _, _, err := s.AdmitMCPConnection(ctx, user, client, read); err != nil {
		t.Fatal(err)
	}
	if _, idle := state(); idle < 25*time.Second {
		t.Fatalf("a call 30 s after the last moved last_used_at (idle %v)", idle)
	}
	if _, _, err := s.AdmitMCPConnection(ctx, user, client, both); err != nil {
		t.Fatal(err)
	}
	if scopes, _ := state(); !slices.Equal(scopes, both) {
		t.Fatalf("scopes after a wider grant = %v", scopes)
	}
	idleFor(2 * time.Minute)
	if _, _, err := s.AdmitMCPConnection(ctx, user, client, both); err != nil {
		t.Fatal(err)
	}
	if _, idle := state(); idle > 10*time.Second {
		t.Fatalf("a call 2 min after the last left last_used_at (idle %v)", idle)
	}

	if _, err := s.RevokeMCPConnection(ctx, user, id); err != nil {
		t.Fatal(err)
	}
	reopened, err := s.ReconnectMCPConnection(ctx, user, id)
	if err != nil || !slices.Equal(reopened.Scopes, both) {
		t.Fatalf("reconnect = %+v, %v", reopened, err)
	}
	if _, _, err := s.AdmitMCPConnection(ctx, user, client, read); err != nil {
		t.Fatal(err)
	}
	if scopes, _ := state(); !slices.Equal(scopes, read) {
		t.Fatalf("reconnected row's scopes after its next call = %v", scopes)
	}
}

// A download link's connection check: the user of a live connection, and
// refused once it is revoked or lapsed.
func TestMCPConnectionUser(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_link")
	conn, _, err := s.AdmitMCPConnection(ctx, user, "client_dcr_link", []string{"capy:read"})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := s.MCPConnectionUser(ctx, conn); got != user || err != nil {
		t.Fatalf("live = %q, %v", got, err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE mcp_connections SET last_used_at = now() - interval '31 days' WHERE id=$1`, conn); err != nil {
		t.Fatal(err)
	}
	if _, err := s.MCPConnectionUser(ctx, conn); !errors.Is(err, ErrMCPConnectionLapsed) {
		t.Fatalf("lapsed = %v", err)
	}
	if _, err := s.RevokeMCPConnection(ctx, user, conn); err != nil {
		t.Fatal(err)
	}
	if _, err := s.MCPConnectionUser(ctx, conn); !errors.Is(err, ErrMCPConnectionRevoked) {
		t.Fatalf("revoked = %v", err)
	}
	if _, err := s.MCPConnectionUser(ctx, "no_such_connection"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown = %v", err)
	}
}
