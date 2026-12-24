package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/planlimits"
)

// A standalone material uploads editor assets into its own scope, charged to
// its owner, and an abandoned reservation releases its bytes through the
// asset-to-session cascade.
func TestStandaloneMaterialEditorAssetUpload(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	ownerID := newBlobTestUser(t, s, "u_asset_owner")
	otherID := newBlobTestUser(t, s, "u_asset_other")
	content, err := materialdoc.Marshal(materialdoc.Empty())
	if err != nil {
		t.Fatal(err)
	}
	material, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, Kind: "note", Title: "Standalone figures", Content: content,
	})
	if err != nil {
		t.Fatal(err)
	}
	workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Figures", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	workspaceMaterial, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, WorkspaceID: workspace.ID, WorkspaceName: workspace.Name,
		Kind: "note", Title: "Workspace figures", Content: content,
	})
	if err != nil {
		t.Fatal(err)
	}
	reserve := func(actorID, materialID string) (EditorAsset, EditorAssetUpload, error) {
		assetID, uploadID := uid("asset"), uid("eau")
		return s.CreateEditorAssetReservation(ctx, NewEditorAssetReservation{
			AssetID: assetID, UploadID: uploadID, MaterialID: materialID, CreatedBy: actorID,
			Name: "figure.png", Purpose: "image", ObjectPath: "editor-assets/incoming/" + uploadID,
			FinalPath: "editor-assets/" + assetID, ContentType: "image/png", DeclaredSize: 100,
			ExpiresAt: time.Now().Add(time.Hour),
		})
	}
	storage := func() (used, reserved int64) {
		if err := s.pool.QueryRow(ctx, `SELECT used_bytes, reserved_bytes
			FROM user_storage WHERE user_id=$1`, ownerID).Scan(&used, &reserved); err != nil {
			t.Fatal(err)
		}
		return used, reserved
	}

	if _, _, err := reserve(otherID, material.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("non-owner reservation err = %v, want not found", err)
	}
	if _, _, err := reserve(ownerID, workspaceMaterial.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("workspace material reservation err = %v, want the workspace route", err)
	}
	usedBefore, reservedBefore := storage()
	asset, upload, err := reserve(ownerID, material.ID)
	if err != nil {
		t.Fatal(err)
	}
	if asset.MaterialID != material.ID || asset.WorkspaceID != "" || upload.MaterialID != material.ID {
		t.Fatalf("asset scope = %+v / %+v", asset, upload)
	}
	if _, reserved := storage(); reserved != reservedBefore+100 {
		t.Fatalf("reserved = %d, want owner charged 100 bytes", reserved-reservedBefore)
	}
	if asset, err = s.FinalizeEditorAssetUpload(ctx, upload.ID, "etag"); err != nil || asset.Status != "ready" {
		t.Fatalf("finalize = %+v, %v", asset, err)
	}
	if used, reserved := storage(); used != usedBefore+100 || reserved != reservedBefore {
		t.Fatalf("after finalize used +%d reserved +%d, want 100 used and nothing reserved",
			used-usedBefore, reserved-reservedBefore)
	}

	abandoned, abandonedUpload, err := reserve(ownerID, material.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.MarkEditorAssetUploadExpired(ctx, abandonedUpload.ID); err != nil {
		t.Fatal(err)
	}
	var sessions int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM upload_sessions WHERE asset_id=$1`,
		abandoned.ID).Scan(&sessions); err != nil {
		t.Fatal(err)
	}
	if _, reserved := storage(); sessions != 0 || reserved != reservedBefore {
		t.Fatalf("abandoned upload left %d sessions and %d reserved bytes", sessions, reserved-reservedBefore)
	}
}

// editorAssetFixture uploads ready editor assets through materials and reads
// back their rows and the payer's storage.
type editorAssetFixture struct {
	t   *testing.T
	s   *Store
	ctx context.Context
}

func (f editorAssetFixture) reserve(actorID, workspaceID, materialID string) (EditorAsset, EditorAssetUpload) {
	f.t.Helper()
	assetID, uploadID := uid("asset"), uid("eau")
	asset, upload, err := f.s.CreateEditorAssetReservation(f.ctx, NewEditorAssetReservation{
		AssetID: assetID, UploadID: uploadID, WorkspaceID: workspaceID, MaterialID: materialID, CreatedBy: actorID,
		Name: "figure.png", Purpose: "image", ObjectPath: "editor-assets/incoming/" + uploadID,
		FinalPath: "editor-assets/" + assetID, ContentType: "image/png", DeclaredSize: 100,
		ExpiresAt: time.Now().Add(time.Hour),
	})
	if err != nil {
		f.t.Fatal(err)
	}
	return asset, upload
}

// ready uploads an asset completed two minutes ago, past the prune grace.
func (f editorAssetFixture) ready(actorID, workspaceID, materialID string) EditorAsset {
	f.t.Helper()
	asset := f.fresh(actorID, workspaceID, materialID)
	if _, err := f.s.pool.Exec(f.ctx, `UPDATE editor_assets
		SET completed_at=now()-interval '2 minutes' WHERE id=$1`, asset.ID); err != nil {
		f.t.Fatal(err)
	}
	return asset
}

func (f editorAssetFixture) fresh(actorID, workspaceID, materialID string) EditorAsset {
	f.t.Helper()
	_, upload := f.reserve(actorID, workspaceID, materialID)
	asset, err := f.s.FinalizeEditorAssetUpload(f.ctx, upload.ID, "etag")
	if err != nil {
		f.t.Fatal(err)
	}
	return asset
}

func (f editorAssetFixture) exists(assetID string) bool {
	f.t.Helper()
	var found bool
	if err := f.s.pool.QueryRow(f.ctx, `SELECT EXISTS(SELECT 1 FROM editor_assets WHERE id=$1)`,
		assetID).Scan(&found); err != nil {
		f.t.Fatal(err)
	}
	return found
}

func (f editorAssetFixture) trashed(assetID string) bool {
	f.t.Helper()
	var trashed bool
	if err := f.s.pool.QueryRow(f.ctx, `SELECT trashed_at IS NOT NULL FROM editor_assets WHERE id=$1`,
		assetID).Scan(&trashed); err != nil {
		f.t.Fatal(err)
	}
	return trashed
}

func (f editorAssetFixture) used(userID string) int64 {
	f.t.Helper()
	var used int64
	if err := f.s.pool.QueryRow(f.ctx, `SELECT used_bytes FROM user_storage WHERE user_id=$1`,
		userID).Scan(&used); err != nil {
		f.t.Fatal(err)
	}
	return used
}

func quizWithImages(t *testing.T, assetIDs ...string) string {
	t.Helper()
	stem := `{"type":"text","text":"Look."}`
	for _, id := range assetIDs {
		stem += `,{"type":"image","image":{"assetId":"` + id + `"},"width":10,"height":10,"description":"Figure"}`
	}
	content, err := materialdoc.QuizDocument(json.RawMessage(`[{"id":"q1","stem":[`+stem+`],
		"parts":[{"id":"q1-a","blocks":[{"type":"text","text":"Explain."}],"answer":{"type":"open","accepted":["Because."]},"marks":1,"markscheme":[{"text":"States why","marks":1}],"solution":[]}],
		"layout":"paper","labels":"letters"}]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	return content
}

func noteWithImages(t *testing.T, assetIDs ...string) string {
	t.Helper()
	value := []map[string]any{materialdoc.ParagraphNode("Look.")}
	for _, id := range assetIDs {
		value = append(value, map[string]any{
			"type": "img", "id": "img-" + id, "assetId": id,
			"children": []any{map[string]any{"text": ""}},
		})
	}
	content, err := materialdoc.Marshal(materialdoc.Envelope{SchemaVersion: materialdoc.SchemaVersion, Value: value})
	if err != nil {
		t.Fatal(err)
	}
	return content
}

// A workspace note's or quiz's assets name it: a save trashes the ready ones it
// no longer references once they are a minute old (pending and fresh ones
// stay; the charge stays), a save using one again restores it, the sweep
// deletes one trashed a day ago, trashing the material keeps them, a workspace
// clone carries them to the cloned material, and purging deletes them,
// releasing their bytes each time.
func TestWorkspaceEditorAssetsFollowTheirMaterial(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	f := editorAssetFixture{t: t, s: s, ctx: ctx}
	for kind, content := range map[MaterialKind]func(*testing.T, ...string) string{
		"note": noteWithImages, "quiz": quizWithImages,
	} {
		t.Run(string(kind), func(t *testing.T) {
			f.t = t
			ownerID := newBlobTestUser(t, s, "u_asset_owner")
			clonerID := newBlobTestUser(t, s, "u_asset_cloner")
			workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Figures", Tags: []TagRef{}})
			if err != nil {
				t.Fatal(err)
			}
			material, err := s.CreateMaterial(ctx, Material{
				CreatedBy: ownerID, WorkspaceID: workspace.ID, WorkspaceName: workspace.Name,
				Kind: kind, Title: "Figures", Content: content(t),
			})
			if err != nil {
				t.Fatal(err)
			}

			kept := f.ready(ownerID, workspace.ID, material.ID)
			if kept.WorkspaceID != workspace.ID || kept.MaterialID != material.ID {
				t.Fatalf("asset scope = %q/%q, want the workspace and the material", kept.WorkspaceID, kept.MaterialID)
			}
			dropped := f.ready(ownerID, workspace.ID, material.ID)
			fresh := f.fresh(ownerID, workspace.ID, material.ID)
			pending, _ := f.reserve(ownerID, workspace.ID, material.ID)
			usedBefore := f.used(ownerID)
			save := func(ids ...string) {
				t.Helper()
				next := content(t, ids...)
				updated, err := s.UpdateMaterial(ctx, material.ID, MaterialPatch{
					Content: &next, UpdatedBy: ownerID, ExpectedRevision: &material.Revision,
				})
				if err != nil {
					t.Fatal(err)
				}
				material = updated
			}
			save(kept.ID)
			if f.trashed(kept.ID) || !f.trashed(dropped.ID) || f.trashed(fresh.ID) || !f.exists(pending.ID) {
				t.Fatalf("after save kept=%v dropped=%v fresh=%v trashed, pending=%v, want only the old unreferenced one trashed",
					f.trashed(kept.ID), f.trashed(dropped.ID), f.trashed(fresh.ID), f.exists(pending.ID))
			}
			if used := f.used(ownerID); used != usedBefore {
				t.Fatalf("trashing released %d bytes, want none before the purge", usedBefore-used)
			}
			// Used again (undo, cut and paste): back out of the trash.
			save(kept.ID, dropped.ID)
			if f.trashed(dropped.ID) {
				t.Fatal("a save using the trashed asset again left it trashed")
			}
			// Dropped again and a day passes: the sweep deletes it.
			save(kept.ID)
			if _, err := s.pool.Exec(ctx, `UPDATE editor_assets SET trashed_at=now()-interval '25 hours' WHERE id=$1`, dropped.ID); err != nil {
				t.Fatal(err)
			}
			if n, err := s.PurgeTrashedEditorAssets(ctx, 100); err != nil || n < 1 || f.exists(dropped.ID) {
				t.Fatalf("sweep purged %d, %v; asset left %v", n, err, f.exists(dropped.ID))
			}
			if used := f.used(ownerID); used != usedBefore-100 {
				t.Fatalf("purge released %d bytes, want 100", usedBefore-used)
			}

			op, err := s.TrashMaterial(ctx, ownerID, material.ID, "", AgentOperation{})
			if err != nil {
				t.Fatal(err)
			}
			if !f.exists(kept.ID) {
				t.Fatal("trashing deleted the material's asset")
			}
			if _, err := s.RestoreTrashed(ctx, ownerID, agenttools.KindMaterial, material.ID, op.Effect.TrashEpisodeID, AgentOperation{}); err != nil {
				t.Fatal(err)
			}

			if _, err := s.pool.Exec(ctx, `UPDATE workspaces SET privacy='public', share_role='editor' WHERE id=$1`, workspace.ID); err != nil {
				t.Fatal(err)
			}
			clone, err := s.CloneWorkspace(ctx, clonerID, workspace.ID, WorkspaceCreate{Name: "Clone"})
			if err != nil {
				t.Fatal(err)
			}
			var clonedContent, clonedAssetID string
			if err := s.pool.QueryRow(ctx, `SELECT m.content::text, a.id FROM materials m
				JOIN editor_assets a ON a.material_id=m.id AND a.workspace_id=m.workspace_id
				WHERE m.workspace_id=$1 AND a.completed_at < now()-interval '1 minute'`, clone.ID).
				Scan(&clonedContent, &clonedAssetID); err != nil {
				t.Fatalf("cloned asset: %v", err)
			}
			if clonedAssetID == kept.ID || !strings.Contains(clonedContent, clonedAssetID) {
				t.Fatalf("cloned asset %q, content %s", clonedAssetID, clonedContent)
			}

			usedBefore = f.used(ownerID)
			if err := trashAndPurgeMaterial(ctx, s, ownerID, material.ID); err != nil {
				t.Fatal(err)
			}
			if f.exists(kept.ID) || f.exists(fresh.ID) || f.exists(pending.ID) || !f.exists(clonedAssetID) {
				t.Fatal("purge should delete every asset of the material and keep the clone's")
			}
			if used := f.used(ownerID); used != usedBefore-200 {
				t.Fatalf("purge released %d bytes, want 200", usedBefore-used)
			}
		})
	}
}

// A standalone clone of a note gives each image to the copy of the material
// that uses it: the note's to the cloned note, the embedded quiz's to the
// cloned quiz, so a save of the cloned note keeps the quiz's images.
func TestStandaloneNoteCloneKeepsImagesWithTheirMaterial(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	f := editorAssetFixture{t: t, s: s, ctx: ctx}
	ownerID := newBlobTestUser(t, s, "u_clone_asset_owner")
	note, err := s.CreateMaterial(ctx, Material{CreatedBy: ownerID, Kind: "note", Title: "Note", Content: noteWithImages(t)})
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := s.CreateEmbeddedMaterial(ctx, ownerID, note.ID, EmbeddedDraft{
		Kind: "quiz", Questions: json.RawMessage(`[{"id":"q1","stem":[],"parts":[{"id":"q1:part:1","blocks":[{"type":"text","text":"True?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}]`),
	})
	if err != nil {
		t.Fatal(err)
	}
	noteImage := f.ready(ownerID, "", note.ID)
	quizImage := f.ready(ownerID, "", quiz.ID)
	quizContent := quizWithImages(t, quizImage.ID)
	if _, err := s.UpdateMaterial(ctx, quiz.ID, MaterialPatch{Content: &quizContent, UpdatedBy: ownerID}); err != nil {
		t.Fatal(err)
	}
	noteContent := noteWithImages(t, noteImage.ID)
	refs := noteWithRefs(t, quiz)
	var value []map[string]any
	for _, raw := range []string{noteContent, refs} {
		doc, err := materialdoc.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		value = append(value, doc.Value...)
	}
	noteContent, err = materialdoc.Marshal(materialdoc.Envelope{SchemaVersion: materialdoc.SchemaVersion, Value: value})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateMaterial(ctx, note.ID, MaterialPatch{Content: &noteContent, UpdatedBy: ownerID}); err != nil {
		t.Fatal(err)
	}

	clone, _, err := s.CloneMaterial(ctx, ownerID, note.ID, CloneTarget{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	homes := map[string]string{}
	rows, err := s.pool.Query(ctx, `SELECT a.object_path, m.kind FROM editor_assets a
		JOIN materials m ON m.id=a.material_id WHERE m.id=$1 OR m.parent_material_id=$1`, clone.ID)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var path, kind string
		if err := rows.Scan(&path, &kind); err != nil {
			t.Fatal(err)
		}
		homes[path] = kind
	}
	rows.Close()
	if homes[noteImage.ObjectPath] != "note" || homes[quizImage.ObjectPath] != "quiz" {
		t.Fatalf("cloned asset homes = %v, want the note's image on the note and the quiz's on the quiz", homes)
	}
}

// Adopting gives the target material its own copy of a readable ready asset
// (same stored object, charged to the target's payer), returns the target's
// own asset unchanged, leaves out what cannot be adopted, and refuses
// non-editors and copies over quota.
func TestAdoptEditorAssets(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	f := editorAssetFixture{t: t, s: s, ctx: ctx}
	ownerID := newBlobTestUser(t, s, "u_adopt_owner")
	strangerID := newBlobTestUser(t, s, "u_adopt_stranger")
	viewerID := newBlobTestUser(t, s, "u_adopt_viewer")
	workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Adopt", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id,user_id,role)
		VALUES ($1,$2,'viewer')`, workspace.ID, viewerID); err != nil {
		t.Fatal(err)
	}
	newNote := func(title string) Material {
		note, err := s.CreateMaterial(ctx, Material{
			CreatedBy: ownerID, WorkspaceID: workspace.ID, WorkspaceName: workspace.Name,
			Kind: "note", Title: title, Content: noteWithImages(t),
		})
		if err != nil {
			t.Fatal(err)
		}
		return note
	}
	source, target := newNote("Source"), newNote("Target")
	foreignNote, err := s.CreateMaterial(ctx, Material{CreatedBy: strangerID, Kind: "note", Title: "Foreign", Content: noteWithImages(t)})
	if err != nil {
		t.Fatal(err)
	}
	own := f.ready(ownerID, workspace.ID, target.ID)
	readable := f.ready(ownerID, workspace.ID, source.ID)
	pending, _ := f.reserve(ownerID, workspace.ID, source.ID)
	deleted := f.ready(ownerID, workspace.ID, source.ID)
	if _, err := s.pool.Exec(ctx, `DELETE FROM editor_assets WHERE id=$1`, deleted.ID); err != nil {
		t.Fatal(err)
	}
	foreign := f.ready(strangerID, "", foreignNote.ID)
	// The note's own trashed asset comes back; another note's trashed one is
	// still copied.
	if _, err := s.pool.Exec(ctx, `UPDATE editor_assets SET trashed_at=now() WHERE id = ANY($1)`, []string{own.ID, readable.ID}); err != nil {
		t.Fatal(err)
	}

	roomy := planlimits.Limits{ImageBytes: 2 << 20, SourceFileBytes: 10 << 20}
	usedBefore := f.used(ownerID)
	adopted, out, err := s.AdoptEditorAssets(ctx, ownerID, workspace.ID, target.ID,
		[]string{own.ID, readable.ID, pending.ID, deleted.ID, foreign.ID, "asset_unknown"}, roomy)
	// What can't be copied is told of, not only left out (Epo 2026-12-23).
	if err != nil || out.Refused != nil || !slices.Equal(out.Dropped, []DroppedAsset{
		{AssetID: pending.ID}, {AssetID: deleted.ID}, {AssetID: foreign.ID}, {AssetID: "asset_unknown"}}) {
		t.Fatal(err, out)
	}
	if len(adopted) != 2 || adopted[own.ID] != own.ID || adopted[readable.ID] == "" || adopted[readable.ID] == readable.ID {
		t.Fatalf("adopted = %v, want the own asset unchanged and one copy", adopted)
	}
	if restored, err := s.GetEditorAsset(ctx, own.ID); err != nil || restored.Trashed {
		t.Fatalf("own asset after adopt: trashed %v, %v", restored.Trashed, err)
	}
	copied, err := s.GetEditorAsset(ctx, adopted[readable.ID])
	if err != nil {
		t.Fatal(err)
	}
	if copied.WorkspaceID != workspace.ID || copied.MaterialID != target.ID || copied.Status != "ready" ||
		copied.ObjectPath != readable.ObjectPath || copied.UserID != ownerID {
		t.Fatalf("copy = %+v", copied)
	}
	if refs := blobRefCount(t, s, readable.ObjectPath); refs != 2 {
		t.Fatalf("blob refs = %d, want the copy sharing the source object", refs)
	}
	if used := f.used(ownerID); used != usedBefore+100 {
		t.Fatalf("adopt charged %d bytes, want 100", used-usedBefore)
	}

	// A link-shared standalone note's images become readable, so adoptable.
	if _, err := s.pool.Exec(ctx, `UPDATE materials SET privacy='link' WHERE id=$1`, foreignNote.ID); err != nil {
		t.Fatal(err)
	}
	redeemLink(t, s, ownerID, foreignNote.ID)
	if adopted, _, err := s.AdoptEditorAssets(ctx, ownerID, workspace.ID, target.ID, []string{foreign.ID}, roomy); err != nil || adopted[foreign.ID] == "" {
		t.Fatalf("adopt shared foreign asset = %v, %v", adopted, err)
	}

	// The payer's plan cap for the purpose leaves out a larger asset: the
	// image cap for an image, the per-file cap for audio.
	if adopted, out, err := s.AdoptEditorAssets(ctx, ownerID, workspace.ID, target.ID, []string{readable.ID},
		planlimits.Limits{ImageBytes: 50, SourceFileBytes: 10 << 20}); err != nil || adopted[readable.ID] != "" ||
		!slices.Equal(out.Dropped, []DroppedAsset{{AssetID: readable.ID, LimitBytes: 50, Name: readable.Name}}) {
		t.Fatalf("adopt over the image cap = %v, %v; want it left out", adopted, err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE editor_assets SET purpose='audio' WHERE id=$1`, readable.ID); err != nil {
		t.Fatal(err)
	}
	if adopted, _, err := s.AdoptEditorAssets(ctx, ownerID, workspace.ID, target.ID, []string{readable.ID},
		planlimits.Limits{ImageBytes: 2 << 20, SourceFileBytes: 50}); err != nil || adopted[readable.ID] != "" {
		t.Fatalf("adopt over the audio cap = %v, %v; want it left out", adopted, err)
	}
	if adopted, _, err := s.AdoptEditorAssets(ctx, ownerID, workspace.ID, target.ID, []string{readable.ID},
		planlimits.Limits{ImageBytes: 50, SourceFileBytes: 100}); err != nil || adopted[readable.ID] == "" {
		t.Fatalf("adopt audio at its cap = %v, %v; want a copy", adopted, err)
	}

	if _, _, err := s.AdoptEditorAssets(ctx, viewerID, workspace.ID, target.ID, []string{readable.ID}, roomy); err == nil {
		t.Fatal("a viewer adopted into the note")
	}
	limit := mustPlanLimits(t, s, PlanFree).StorageBytes
	if _, err := s.pool.Exec(ctx, `UPDATE user_storage SET used_bytes=$2 WHERE user_id=$1`, ownerID, limit); err != nil {
		t.Fatal(err)
	}
	// Over the quota no copy is made and the call says so; the own asset
	// still answers.
	if adopted, out, err := s.AdoptEditorAssets(ctx, ownerID, workspace.ID, target.ID, []string{own.ID, readable.ID}, roomy); err != nil || out.Refused == nil ||
		adopted[readable.ID] != "" || adopted[own.ID] != own.ID {
		t.Fatalf("adopt over quota = %v refused %v, %v", adopted, out.Refused, err)
	}
}

// Every asset takes its uploader's plan caps, whatever the material's payer
// has (M16): images the image cap (human/backend-storage-quota.md
// 2026-10-09), 2 MiB on every plan since 2026-10-24, and audio the per-file cap
// (human/frontend/plate-editor.md 2026-10-15), 10 MiB Free and 30 MiB Pro.
func TestEditorAssetMaterialTakesTheUploadersCaps(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	ownerID := newBlobTestUser(t, s, "u_asset_cap_owner")
	editorID := newBlobTestUser(t, s, "u_asset_cap_editor")
	workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Caps", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	addWorkspaceEditor(t, s, workspace.ID, editorID)
	note, err := materialdoc.Marshal(materialdoc.Empty())
	if err != nil {
		t.Fatal(err)
	}
	material, err := s.CreateMaterial(ctx, Material{CreatedBy: ownerID, WorkspaceID: workspace.ID, WorkspaceName: workspace.Name, Kind: "note", Title: "note", Content: note})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE users SET plan_tier='pro' WHERE id=$1`, ownerID); err != nil {
		t.Fatal(err)
	}
	caps := func() (image, audio int64) {
		t.Helper()
		_, _, limits, err := s.EditorAssetMaterial(ctx, material.ID, editorID)
		if err != nil {
			t.Fatal(err)
		}
		return limits.EditorAssetBytes("image"), limits.EditorAssetBytes("audio")
	}
	if image, audio := caps(); image != 2<<20 || audio != 10<<20 {
		t.Fatalf("free caps = %d image, %d audio; want 2 and 10 MiB", image, audio)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE users SET plan_tier='pro' WHERE id=$1`, editorID); err != nil {
		t.Fatal(err)
	}
	if image, audio := caps(); image != 2<<20 || audio != 30<<20 {
		t.Fatalf("pro caps = %d image, %d audio; want 2 and 30 MiB", image, audio)
	}
}

// An image's thumbnail is a counted reference that follows its asset row
// (Sam 2026-10-29): kept while the image's node is gone and back on undo,
// shared by a clone's copy as object_path is, and released when the last row
// holding it is purged. A row gone before its thumbnail lands queues the key.
func TestEditorAssetThumbnailFollowsItsAsset(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	f := editorAssetFixture{t: t, s: s, ctx: ctx}
	ownerID := newBlobTestUser(t, s, "u_thumb_owner")
	clonerID := newBlobTestUser(t, s, "u_thumb_cloner")
	workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Figures", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	material, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, WorkspaceID: workspace.ID, WorkspaceName: workspace.Name,
		Kind: "note", Title: "Figures", Content: noteWithImages(t),
	})
	if err != nil {
		t.Fatal(err)
	}
	asset := f.ready(ownerID, workspace.ID, material.ID)
	save := func(ids ...string) {
		t.Helper()
		next := noteWithImages(t, ids...)
		updated, err := s.UpdateMaterial(ctx, material.ID, MaterialPatch{
			Content: &next, UpdatedBy: ownerID, ExpectedRevision: &material.Revision,
		})
		if err != nil {
			t.Fatal(err)
		}
		material = updated
	}
	save(asset.ID)
	key := "thumbs/" + asset.ID + "/" + uid("sha") + ".jpg"
	if err := s.SetEditorAssetThumbnail(ctx, asset.ID, key, 10); err != nil {
		t.Fatal(err)
	}
	if got := blobRefCount(t, s, key); got != 1 {
		t.Fatalf("thumbnail refs = %d, want 1", got)
	}
	page, err := s.ListEditorAssets(ctx, ownerID, EditorAssetFilter{Limit: 10})
	if err != nil || len(page.Items) != 1 || page.Items[0].ThumbnailKey != key {
		t.Fatalf("listed %+v, %v; want the asset with its thumbnail key", page.Items, err)
	}

	// The node leaves and comes back (undo): the thumbnail stays.
	save()
	save(asset.ID)
	if f.trashed(asset.ID) || blobRefCount(t, s, key) != 1 {
		t.Fatalf("after undo trashed=%v refs=%d, want the asset back with its thumbnail",
			f.trashed(asset.ID), blobRefCount(t, s, key))
	}

	if _, err := s.pool.Exec(ctx, `UPDATE workspaces SET privacy='public', share_role='editor' WHERE id=$1`, workspace.ID); err != nil {
		t.Fatal(err)
	}
	clone, err := s.CloneWorkspace(ctx, clonerID, workspace.ID, WorkspaceCreate{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	var cloned string
	if err := s.pool.QueryRow(ctx, `SELECT COALESCE(thumbnail_key,'') FROM editor_assets WHERE workspace_id=$1`,
		clone.ID).Scan(&cloned); err != nil {
		t.Fatal(err)
	}
	if cloned != key || blobRefCount(t, s, key) != 2 {
		t.Fatalf("clone's thumbnail %q with %d refs, want the shared key twice", cloned, blobRefCount(t, s, key))
	}

	// Dropped for a day and purged: the clone still holds it.
	save()
	if _, err := s.pool.Exec(ctx, `UPDATE editor_assets SET trashed_at=now()-interval '25 hours' WHERE id=$1`, asset.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.PurgeTrashedEditorAssets(ctx, 100); err != nil || f.exists(asset.ID) {
		t.Fatalf("purge: %v, asset left %v", err, f.exists(asset.ID))
	}
	if blobRefCount(t, s, key) != 1 || blobQueued(t, s, key) {
		t.Fatalf("after the purge refs=%d queued=%v, want the clone's", blobRefCount(t, s, key), blobQueued(t, s, key))
	}
	if err := s.DeleteWorkspace(ctx, clonerID, clone.ID); err != nil {
		t.Fatal(err)
	}
	if blobRefCount(t, s, key) != 0 || !blobQueued(t, s, key) {
		t.Fatalf("after the clone's delete refs=%d queued=%v, want released", blobRefCount(t, s, key), blobQueued(t, s, key))
	}

	late := "thumbs/" + asset.ID + "/" + uid("sha") + ".jpg"
	if err := s.SetEditorAssetThumbnail(ctx, asset.ID, late, 10); err != nil || !blobQueued(t, s, late) {
		t.Fatalf("a thumbnail for a purged asset: %v, queued=%v, want queued", err, blobQueued(t, s, late))
	}
}

// A pasted image and a material clone's image take the source's thumbnail
// with its object (review r1): the key gains a holder per copy.
func TestEditorAssetThumbnailCopies(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	f := editorAssetFixture{t: t, s: s, ctx: ctx}
	ownerID := newBlobTestUser(t, s, "u_thumb_copies")
	workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Figures", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	note := func(title string, ids ...string) Material {
		t.Helper()
		m, err := s.CreateMaterial(ctx, Material{
			CreatedBy: ownerID, WorkspaceID: workspace.ID, WorkspaceName: workspace.Name,
			Kind: "note", Title: title, Content: noteWithImages(t, ids...),
		})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	source, target := note("Source"), note("Target")
	asset := f.ready(ownerID, workspace.ID, source.ID)
	next := noteWithImages(t, asset.ID)
	if _, err := s.UpdateMaterial(ctx, source.ID, MaterialPatch{
		Content: &next, UpdatedBy: ownerID, ExpectedRevision: &source.Revision,
	}); err != nil {
		t.Fatal(err)
	}
	key := "thumbs/" + asset.ID + "/" + uid("sha") + ".jpg"
	if err := s.SetEditorAssetThumbnail(ctx, asset.ID, key, 10); err != nil {
		t.Fatal(err)
	}
	thumbOf := func(id string) string {
		t.Helper()
		var got string
		if err := s.pool.QueryRow(ctx, `SELECT COALESCE(thumbnail_key,'') FROM editor_assets WHERE id=$1`, id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		return got
	}

	roomy := planlimits.Limits{ImageBytes: 2 << 20, SourceFileBytes: 10 << 20}
	adopted, _, err := s.AdoptEditorAssets(ctx, ownerID, workspace.ID, target.ID, []string{asset.ID}, roomy)
	if err != nil || adopted[asset.ID] == "" || adopted[asset.ID] == asset.ID {
		t.Fatalf("adopt = %v, %v; want a copy", adopted, err)
	}
	if thumbOf(adopted[asset.ID]) != key {
		t.Fatal("a pasted copy did not take the thumbnail")
	}

	clone, _, err := s.CloneMaterial(ctx, ownerID, source.ID, CloneTarget{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	var cloned string
	if err := s.pool.QueryRow(ctx, `SELECT id FROM editor_assets WHERE material_id=$1`, clone.ID).Scan(&cloned); err != nil {
		t.Fatalf("cloned asset: %v", err)
	}
	if thumbOf(cloned) != key || blobRefCount(t, s, key) != 3 {
		t.Fatalf("clone's thumbnail %q, refs %d; want the key held three times", thumbOf(cloned), blobRefCount(t, s, key))
	}
}

// An MCP agent placing a trashed image races its purge: a purge that deleted
// it first leaves it missing and restores nothing of the edit's other images;
// a restore that came first keeps it through the purge.
func TestPlaceMaterialMediaAssetsAgainstThePurge(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	f := editorAssetFixture{t: t, s: s, ctx: ctx}
	ownerID := newBlobTestUser(t, s, "u_place_owner")
	workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Placed", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	note, err := s.CreateMaterial(ctx, Material{CreatedBy: ownerID, WorkspaceID: workspace.ID,
		WorkspaceName: workspace.Name, Kind: "note", Title: "Placed", Content: noteWithImages(t)})
	if err != nil {
		t.Fatal(err)
	}
	purged, kept := f.ready(ownerID, workspace.ID, note.ID), f.ready(ownerID, workspace.ID, note.ID)
	if _, err := s.pool.Exec(ctx, `UPDATE editor_assets SET trashed_at=now()-interval '25 hours' WHERE id = ANY($1)`,
		[]string{purged.ID, kept.ID}); err != nil {
		t.Fatal(err)
	}

	// The purge deletes one and has not committed when the agent places both.
	purge, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = purge.Rollback(ctx) }()
	if _, err := purge.Exec(ctx, `DELETE FROM editor_assets WHERE id=$1`, purged.ID); err != nil {
		t.Fatal(err)
	}
	type placed struct {
		assets map[string]EditorAsset
		err    error
	}
	done := make(chan placed, 1)
	go func() {
		assets, err := s.PlaceMaterialMediaAssets(ctx, note.ID, []string{purged.ID, kept.ID})
		done <- placed{assets, err}
	}()
	for deadline := time.Now().Add(5 * time.Second); ; {
		var waiting bool
		if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity
			WHERE wait_event_type='Lock' AND query LIKE '%FOR UPDATE%' AND query LIKE '%editor_assets%')`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the placement never waited on the purge's lock")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := purge.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	got := <-done
	if _, ok := got.assets[purged.ID]; got.err != nil || ok || !f.trashed(kept.ID) {
		t.Fatalf("placed after the purge = %v, %v; the other image trashed %v", got.assets, got.err, f.trashed(kept.ID))
	}

	// Placed first, the restored image outlives the purge.
	if assets, err := s.PlaceMaterialMediaAssets(ctx, note.ID, []string{kept.ID}); err != nil || len(assets) != 1 || f.trashed(kept.ID) {
		t.Fatalf("placed = %v, %v; trashed %v", assets, err, f.trashed(kept.ID))
	}
	if _, err := s.PurgeTrashedEditorAssets(ctx, 100); err != nil || !f.exists(kept.ID) {
		t.Fatalf("purge: %v; restored image left %v", err, f.exists(kept.ID))
	}
}
