package store

import (
	"context"
	"testing"
)

// A material's own tags are set by a metadata patch and read back with the
// name of whoever edited it last; a collaboration projection names its editor.
func TestMaterialTagsAndLastEditor(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_meta_owner")
	editor := newBlobTestUser(t, s, "u_meta_editor")
	if _, err := s.pool.Exec(ctx, `UPDATE users SET name='Kate Malone' WHERE id=$1`, editor); err != nil {
		t.Fatal(err)
	}
	note, err := s.CreateMaterial(ctx, Material{CreatedBy: owner, Kind: "note", Title: "Cells", Content: materialTestContent(t, "kept")})
	if err != nil {
		t.Fatal(err)
	}

	tags := []TagRef{{Value: "revision"}, {Value: "cell biology"}}
	if _, err := s.UpdateMaterial(ctx, note.ID, MaterialPatch{Tags: &tags, UpdatedBy: owner}); err != nil {
		t.Fatal(err)
	}
	got, name, err := s.MaterialMeta(ctx, note.ID)
	if err != nil || len(got) != 2 || got[0].Value != "cell biology" || got[1].Value != "revision" || name == nil || *name != "Blob Test" {
		t.Fatalf("after the owner tags it: %+v, %v, %v", got, name, err)
	}
	catalog, err := s.ListTags(ctx, owner, "material")
	if err != nil || len(catalog) != 2 {
		t.Fatalf("the owner's material catalog = %+v, %v", catalog, err)
	}

	if err := s.SetMaterialEditor(ctx, note.ID, editor); err != nil {
		t.Fatal(err)
	}
	if _, name, err := s.MaterialMeta(ctx, note.ID); err != nil || name == nil || *name != "Kate Malone" {
		t.Fatalf("after a projection by the editor: %v, %v", name, err)
	}
}

// A workspace clone's storage gate counts the cards its copies bring along
// (charged beside their bytes, migration 0212).
func TestWorkspaceCloneSnapshotCountsCardBytes(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_clone_cards")
	ws, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Cards", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	fileID := uid("f")
	if _, err := s.pool.Exec(ctx, `INSERT INTO files (id, workspace_id, user_id, name, kind, size_bytes, status, thumbnail_key, thumbnail_bytes)
		VALUES ($1,$2,$3,'deck.pptx','slides',100,'ready','thumbs/'||$1||'/a.webp',40)`, fileID, ws.ID, owner); err != nil {
		t.Fatal(err)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	snapshot, err := s.snapshotWorkspaceForClone(ctx, tx, ws.ID, owner)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.bytes != 140 {
		t.Fatalf("the clone's gated bytes = %d, want the file's 100 and its card's 40", snapshot.bytes)
	}
}
