package store

import (
	"context"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/planlimits"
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
	got, name, _, err := s.MaterialMeta(ctx, note.ID)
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
	if _, name, _, err := s.MaterialMeta(ctx, note.ID); err != nil || name == nil || *name != "Kate Malone" {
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
	snapshot, err := s.snapshotWorkspaceForClone(ctx, tx, ws.ID, owner, planlimits.Limits{ImageBytes: 2 << 20, SourceFileBytes: 10 << 20})
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.bytes != 140 {
		t.Fatalf("the clone's gated bytes = %d, want the file's 100 and its card's 40", snapshot.bytes)
	}
}

func TestFilesSettingsTags(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_settings")
	quiz, err := s.CreateMaterialDraft(ctx, MaterialDraft{
		ActorUserID: owner, Kind: MaterialQuiz, Title: "Cells", Questions: []byte(assignmentQuestions),
	})
	if err != nil {
		t.Fatal(err)
	}
	tags := []TagRef{{Value: "revision"}, {Value: "cell biology"}}
	if _, err := s.UpdateMaterial(ctx, quiz.ID, MaterialPatch{Tags: &tags, UpdatedBy: owner}); err != nil {
		t.Fatal(err)
	}
	workspaceOwner := newBlobTestUser(t, s, "u_settings_workspace")
	ws, err := s.CreateWorkspace(ctx, workspaceOwner, WorkspaceCreate{Name: "Shared"})
	if err != nil {
		t.Fatal(err)
	}
	addWorkspaceEditor(t, s, ws.ID, owner)
	set, err := s.CreateFlashcardSet(ctx, owner, "Cards", "", ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	page, err := s.ListItems(ctx, owner, ItemListFilter{Kinds: []string{"quiz", "flashcards"}})
	if err != nil {
		t.Fatal(err)
	}
	got := map[string][]MaterialListTag{}
	for _, row := range page.Items {
		if row.Material != nil && row.Material.SettingsTags != nil {
			got[row.Material.ID] = *row.Material.SettingsTags
		}
	}
	if list := got[quiz.ID]; len(list) != 2 || list[0].ID == "" || list[0].Value != "cell biology" || list[1].Value != "revision" {
		t.Fatalf("quiz settings tags = %+v", list)
	}
	if list := got[set.ID]; list == nil || len(list) != 0 {
		t.Fatalf("untagged set settings = %#v, want an empty list", list)
	}

	// Paying for a set doesn't grant edit rights after a role change.
	if _, err := s.pool.Exec(ctx, `UPDATE workspace_members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2`, ws.ID, owner); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListOwnedMaterials(ctx, owner, MaterialListFilter{IDs: []string{set.ID}})
	if err != nil || len(list.Items) != 1 || list.Items[0].SettingsTags != nil {
		t.Fatalf("viewer list = %+v, %v", list.Items, err)
	}
}
