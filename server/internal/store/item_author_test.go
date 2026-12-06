package store

import (
	"context"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
)

// todo-mcp.md §8 and the phase 1 review recheck (R1): fetch names an item's
// author to the author and to the workspace's owner and members, never to a
// link reader who is no member, as the app hides it from them.
func TestItemAuthorOnlyForMembers(t *testing.T) {
	s := openAccessTestStore(t)
	_, author, material := createTestMaterial(t, s, PlanFree)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_author_owner")
	member := newBlobTestUser(t, s, "u_author_member")
	stranger := newBlobTestUser(t, s, "u_author_stranger")

	got := func(caller string) Author {
		t.Helper()
		a, err := s.ItemAuthor(ctx, agenttools.KindMaterial, material.ID, caller)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	if a := got(author); a.ID != author {
		t.Fatalf("the author on their standalone note = %+v", a)
	}
	if a := got(stranger); a.ID != "" {
		t.Fatalf("a stranger on a standalone note = %+v, want no author", a)
	}

	ws, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Authors", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE materials SET workspace_id=$2 WHERE id=$1`, material.ID, ws.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'viewer')`,
		ws.ID, member); err != nil {
		t.Fatal(err)
	}
	for _, caller := range []string{owner, member, author} {
		if a := got(caller); a.ID != author || a.Name == "" {
			t.Fatalf("%s in the workspace = %+v, want the author", caller, a)
		}
	}
	if a := got(stranger); a.ID != "" {
		t.Fatalf("a link reader who is no member = %+v, want no author", a)
	}
}
