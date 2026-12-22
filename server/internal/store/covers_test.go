package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/cover"
)

// coverItem is one kind of item that takes a cover, as its details patch
// sets it; rename is a details save that renames it and resends a cover.
type coverItem struct {
	name   string
	owner  coverOwner
	set    func(actorID string, c *cover.Cover, clear bool) error
	rename func(actorID, name string, c *cover.Cover) error
	get    func() *cover.Cover
}

// coverItems makes a workspace, a bank, a quiz and a flashcard set of
// userID's.
func coverItems(t *testing.T, s *Store, userID string) (Workspace, []coverItem) {
	t.Helper()
	ctx := context.Background()
	ws, err := s.CreateWorkspace(ctx, userID, WorkspaceCreate{Name: "Covers", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	bank, err := s.CreateItemBank(ctx, userID, "Cover bank "+uid("b"), "", "")
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := s.CreateMaterialDraft(ctx, MaterialDraft{
		ActorUserID: userID, WorkspaceID: ws.ID, WorkspaceName: ws.Name, Kind: MaterialQuiz, Title: "Cover quiz",
		Questions: []byte(assignmentQuestions),
	})
	if err != nil {
		t.Fatal(err)
	}
	set, err := s.CreateFlashcardSet(ctx, userID, "Cover cards", "", ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	fail := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	return ws, []coverItem{
		{"workspace", coverOwner{workspaceID: ws.ID},
			func(actor string, c *cover.Cover, clear bool) error {
				_, err := s.UpdateWorkspace(ctx, actor, ws.ID, WorkspacePatch{Cover: c, ClearCover: clear})
				return err
			},
			func(actor, name string, c *cover.Cover) error {
				_, err := s.UpdateWorkspace(ctx, actor, ws.ID, WorkspacePatch{Name: &name, Cover: c})
				return err
			},
			func() *cover.Cover { got, err := s.GetWorkspace(ctx, userID, ws.ID); fail(err); return got.Cover }},
		{"bank", coverOwner{bankID: bank.ID},
			func(actor string, c *cover.Cover, clear bool) error {
				_, err := s.UpdateItemBank(ctx, actor, bank.ID, ItemBankPatch{Cover: c, ClearCover: clear})
				return err
			},
			func(actor, name string, c *cover.Cover) error {
				_, err := s.UpdateItemBank(ctx, actor, bank.ID, ItemBankPatch{Name: &name, Cover: c})
				return err
			},
			func() *cover.Cover { got, err := s.GetItemBank(ctx, userID, bank.ID); fail(err); return got.Cover }},
		{"quiz", coverOwner{workspaceID: ws.ID, materialID: quiz.ID},
			func(actor string, c *cover.Cover, clear bool) error {
				_, err := s.UpdateQuizMetadata(ctx, quiz.ID, QuizMetadataPatch{Cover: c, ClearCover: clear, UpdatedBy: actor})
				return err
			},
			func(actor, name string, c *cover.Cover) error {
				_, err := s.UpdateQuizMetadata(ctx, quiz.ID, QuizMetadataPatch{Name: &name, Cover: c, UpdatedBy: actor})
				return err
			},
			func() *cover.Cover { got, err := s.GetQuiz(ctx, quiz.ID); fail(err); return got.Cover }},
		{"flashcards", coverOwner{workspaceID: ws.ID, materialID: set.ID},
			func(actor string, c *cover.Cover, clear bool) error {
				_, err := s.UpdateFlashcardSet(ctx, set.ID, FlashcardSetPatch{Cover: c, ClearCover: clear, UpdatedBy: actor})
				return err
			},
			func(actor, name string, c *cover.Cover) error {
				_, err := s.UpdateFlashcardSet(ctx, set.ID, FlashcardSetPatch{Name: &name, Cover: c, UpdatedBy: actor})
				return err
			},
			func() *cover.Cover { got, err := s.GetFlashcardSet(ctx, set.ID); fail(err); return got.Cover }},
	}
}

// uploadCover finishes a cover upload of size bytes for the item as the
// cover-uploads route does.
func uploadCover(t *testing.T, s *Store, actorID string, o coverOwner, size int64) (EditorAsset, error) {
	t.Helper()
	ctx := context.Background()
	assetID, uploadID := uid("asset"), uid("eau")
	_, upload, err := s.CreateEditorAssetReservation(ctx, NewEditorAssetReservation{
		AssetID: assetID, UploadID: uploadID, WorkspaceID: o.workspaceID, MaterialID: o.materialID, BankID: o.bankID,
		CreatedBy: actorID, Name: "cover.webp", Purpose: "cover", ObjectPath: "incoming/" + uploadID,
		FinalPath: "editor-assets/" + assetID + "/cover.webp", ContentType: "image/webp", DeclaredSize: size,
		ExpiresAt: time.Now().Add(time.Hour),
	})
	if err != nil {
		return EditorAsset{}, err
	}
	return s.FinalizeEditorAssetUpload(ctx, upload.ID, "etag")
}

func imageCover(assetID string) *cover.Cover {
	x, y := 0.5, 0.25
	return &cover.Cover{Style: cover.StyleImage, Color: "#2a78d6", Asset: assetID, X: &x, Y: &y}
}

var geoCover = &cover.Cover{Style: "geo", Color: "#1b9e6f", Pattern: "hexagons"}

// Each item takes a style cover and an image cover of its own upload; an
// upload waits in the trash until a cover names it, and replacing or removing
// the cover deletes the old image, which releases its bytes.
func TestCoverImagesFollowTheCover(t *testing.T) {
	s := openAccessTestStore(t)
	f := editorAssetFixture{t: t, s: s, ctx: context.Background()}
	userID := newBlobTestUser(t, s, "cover_owner")
	_, items := coverItems(t, s, userID)
	const size = 1000
	for _, item := range items {
		t.Run(item.name, func(t *testing.T) {
			if err := item.set(userID, geoCover, false); err != nil {
				t.Fatal(err)
			}
			if got := item.get(); got == nil || got.Style != "geo" || got.Pattern != "hexagons" {
				t.Fatalf("style cover = %+v", got)
			}
			base := f.used(userID)
			first, err := uploadCover(t, s, userID, item.owner, size)
			if err != nil {
				t.Fatal(err)
			}
			if !f.trashed(first.ID) || f.used(userID) != base+size {
				t.Fatalf("a finished upload: trashed %v, charged %d", f.trashed(first.ID), f.used(userID)-base)
			}
			if err := item.set(userID, imageCover(first.ID), false); err != nil {
				t.Fatal(err)
			}
			if got := item.get(); !got.IsImage() || got.Asset != first.ID || *got.Y != 0.25 || f.trashed(first.ID) {
				t.Fatalf("image cover = %+v, trashed %v", got, f.trashed(first.ID))
			}

			second, err := uploadCover(t, s, userID, item.owner, size)
			if err != nil {
				t.Fatal(err)
			}
			if err := item.set(userID, imageCover(second.ID), false); err != nil {
				t.Fatal(err)
			}
			if f.exists(first.ID) || f.used(userID) != base+size {
				t.Fatalf("a replaced image: kept %v, charged %d", f.exists(first.ID), f.used(userID)-base)
			}
			if err := item.set(userID, imageCover("asset_missing"), false); !errors.Is(err, ErrCoverImage) {
				t.Fatalf("an image that is not the item's = %v, want ErrCoverImage", err)
			}

			if err := item.set(userID, nil, true); err != nil {
				t.Fatal(err)
			}
			if item.get() != nil || f.exists(second.ID) || f.used(userID) != base {
				t.Fatalf("a removed cover: %+v, image kept %v, charged %d", item.get(), f.exists(second.ID), f.used(userID)-base)
			}
		})
	}
}

// An image cover names an upload of the same item: another item's is
// refused, even one of the same owner.
func TestCoverImageIsTheItemsOwn(t *testing.T) {
	s := openAccessTestStore(t)
	userID := newBlobTestUser(t, s, "cover_own")
	_, items := coverItems(t, s, userID)
	bankImage, err := uploadCover(t, s, userID, items[1].owner, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []coverItem{items[0], items[2], items[3]} {
		if err := item.set(userID, imageCover(bankImage.ID), false); !errors.Is(err, ErrCoverImage) {
			t.Fatalf("%s takes the bank's image: %v", item.name, err)
		}
	}
}

// A note takes a cover as a quiz or set does (Epo 2026-12-08), and a read
// carries it.
func TestNoteTakesCover(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newBlobTestUser(t, s, "cover_note")
	ws, _ := coverItems(t, s, userID)
	note, err := s.CreateMaterial(ctx, Material{CreatedBy: userID, WorkspaceID: ws.ID, Kind: "note", Title: "Note", Content: materialTestContent(t, "")})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateMaterial(ctx, note.ID, MaterialPatch{Cover: geoCover, UpdatedBy: userID}); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetMaterial(ctx, note.ID)
	if err != nil || got.Cover == nil || got.Cover.Pattern != geoCover.Pattern {
		t.Fatalf("the note's cover = %+v, %v", got.Cover, err)
	}
}

// A frozen account may remove a cover, a recovery action, but neither set
// one nor upload an image.
func TestFrozenAccountRemovesCoverOnly(t *testing.T) {
	s := openAccessTestStore(t)
	userID := newBlobTestUser(t, s, "cover_frozen")
	ws, items := coverItems(t, s, userID)
	for _, item := range items {
		if err := item.set(userID, geoCover, false); err != nil {
			t.Fatal(err)
		}
	}
	pushFrozen(t, s, userID, ws.ID)
	for _, item := range items {
		other := *geoCover
		other.Pattern = "xes"
		wantOverQuotaLock(t, item.name+" set", item.set(userID, &other, false))
		_, err := uploadCover(t, s, userID, item.owner, 1000)
		wantOverQuotaLock(t, item.name+" upload", err)
		if err := item.set(userID, nil, true); err != nil || item.get() != nil {
			t.Fatalf("%s remove = %v, cover %+v", item.name, err, item.get())
		}
	}
}

// A clone of a workspace or quiz and a bank's duplicate keep an image cover
// as their own image row over the same object, charged to who copies it; the
// workspace's quiz keeps its cover too. Explore and the Files list carry the
// covers.
func TestCopiesKeepTheCoverImage(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	author := newBlobTestUser(t, s, "cover_author")
	cloner := newBlobTestUser(t, s, "cover_cloner")
	ws, items := coverItems(t, s, author)
	paths := map[string]string{}
	for _, item := range items[:3] {
		image, err := uploadCover(t, s, author, item.owner, 1000)
		if err != nil {
			t.Fatal(err)
		}
		if err := item.set(author, imageCover(image.ID), false); err != nil {
			t.Fatal(err)
		}
		paths[item.name] = image.ObjectPath
	}
	// Public editors may clone a personal workspace and its quiz.
	public, editor, publicBank := PrivacyPublic, ShareEditor, BankPublic
	if _, err := s.UpdateWorkspaceSharing(ctx, author, ws.ID, &public, &editor); err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateItemBank(ctx, author, items[1].owner.bankID, ItemBankPatch{Privacy: &publicBank}); err != nil {
		t.Fatal(err)
	}

	// The public workspace's quiz and set are on Explore too; the set has no
	// cover.
	shown := explored(t, s, ExploreFilter{Kind: "all", Author: author, Limit: 10})
	if len(shown) != 4 {
		t.Fatalf("explore = %d items, want the workspace, its quiz and set, and the bank", len(shown))
	}
	for _, item := range shown {
		if item.Cover.IsImage() != (item.ID != items[3].owner.materialID) {
			t.Fatalf("explore %s %s has cover %+v", item.Kind, item.ID, item.Cover)
		}
	}
	listed, err := s.ListOwnedMaterials(ctx, author, MaterialListFilter{IDs: []string{items[2].owner.materialID}, Limit: 1})
	if err != nil || len(listed.Items) != 1 || !listed.Items[0].Cover.IsImage() {
		t.Fatalf("listed quiz = %+v, %v", listed.Items, err)
	}

	copied := func(what, wantPath string, c *cover.Cover) {
		t.Helper()
		if !c.IsImage() {
			t.Fatalf("%s's cover = %+v", what, c)
		}
		asset, err := s.GetEditorAsset(ctx, c.Asset)
		if err != nil || asset.UserID != cloner || asset.ObjectPath != wantPath || asset.Purpose != "cover" || asset.Trashed {
			t.Fatalf("%s's image = %+v, %v; want the cloner's row over %s", what, asset, err, wantPath)
		}
	}
	mine, err := s.CreateWorkspace(ctx, cloner, WorkspaceCreate{Name: "Mine", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	quiz, _, err := s.CloneMaterial(ctx, cloner, items[2].owner.materialID, CloneTarget{WorkspaceID: mine.ID, Name: "Copy"})
	if err != nil {
		t.Fatal(err)
	}
	copied("quiz clone", paths["quiz"], quiz.Cover)
	bank, err := s.DuplicateItemBank(ctx, cloner, items[1].owner.bankID, "")
	if err != nil {
		t.Fatal(err)
	}
	copied("bank duplicate", paths["bank"], bank.Cover)
	source := items[0].get()
	icon, err := uploadCover(t, s, author, items[0].owner, 512)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.UpdateWorkspace(ctx, author, ws.ID, WorkspacePatch{IconAsset: &icon.ID}); err != nil {
		t.Fatal(err)
	}
	clone, err := s.CloneWorkspace(ctx, cloner, ws.ID, WorkspaceCreate{Name: "Clone", Tags: []TagRef{}, Cover: source, IconAsset: icon.ID})
	if err != nil {
		t.Fatal(err)
	}
	copied("workspace clone", paths["workspace"], clone.Cover)
	copied("workspace icon", icon.ObjectPath, imageCover(clone.IconAsset))
	if _, err = s.UpdateWorkspace(ctx, cloner, clone.ID, WorkspacePatch{ClearCover: true}); err != nil {
		t.Fatal(err)
	}
	copied("icon after clearing banner", icon.ObjectPath, imageCover(clone.IconAsset))
	empty := ""
	if _, err = s.UpdateWorkspace(ctx, cloner, clone.ID, WorkspacePatch{IconAsset: &empty}); err != nil {
		t.Fatal(err)
	}
	if _, err = s.GetEditorAsset(ctx, clone.IconAsset); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cleared icon: %v", err)
	}
	var quizCover *cover.Cover
	if err := s.pool.QueryRow(ctx, `SELECT cover FROM materials WHERE workspace_id=$1 AND kind='quiz'`, clone.ID).Scan(&quizCover); err != nil {
		t.Fatal(err)
	}
	copied("workspace clone's quiz", paths["quiz"], quizCover)
}

// An image cover whose image is gone (its payer deleted it from their Files
// page) still saves: a details save resending it renames the item and keeps
// the cover as it was, without checking the image or touching an editor's
// upload not yet used. A clone or duplicate made then has no cover.
func TestCoverSavesAfterItsImageIsGone(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	f := editorAssetFixture{t: t, s: s, ctx: ctx}
	author := newBlobTestUser(t, s, "cover_gone")
	cloner := newBlobTestUser(t, s, "cover_gone_cloner")
	ws, items := coverItems(t, s, author)
	images := map[string]string{}
	for _, item := range items {
		image, err := uploadCover(t, s, author, item.owner, 1000)
		if err != nil {
			t.Fatal(err)
		}
		if err := item.set(author, imageCover(image.ID), false); err != nil {
			t.Fatal(err)
		}
		if err := s.DeleteEditorAsset(ctx, author, image.ID); err != nil {
			t.Fatal(err)
		}
		images[item.name] = image.ID
		unused, err := uploadCover(t, s, author, item.owner, 1000)
		if err != nil {
			t.Fatal(err)
		}
		moved := imageCover(image.ID)
		*moved.X = 0.1
		if err := item.rename(author, "Renamed", moved); err != nil {
			t.Fatalf("%s rename with its image gone = %v", item.name, err)
		}
		if got := item.get(); !got.IsImage() || got.Asset != image.ID || *got.X != 0.1 || !f.exists(unused.ID) {
			t.Fatalf("%s after the rename: cover %+v, unused upload kept %v", item.name, got, f.exists(unused.ID))
		}
	}

	public, editor, publicBank := PrivacyPublic, ShareEditor, BankPublic
	if _, err := s.UpdateWorkspaceSharing(ctx, author, ws.ID, &public, &editor); err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateItemBank(ctx, author, items[1].owner.bankID, ItemBankPatch{Privacy: &publicBank}); err != nil {
		t.Fatal(err)
	}
	clone, err := s.CloneWorkspace(ctx, cloner, ws.ID, WorkspaceCreate{Name: "Clone", Tags: []TagRef{}, Cover: items[0].get()})
	if err != nil || clone.Cover != nil {
		t.Fatalf("workspace clone = %+v, %v; want it made without a cover", clone.Cover, err)
	}
	other := imageCover("asset_not_the_sources")
	if _, err := s.CloneWorkspace(ctx, cloner, ws.ID, WorkspaceCreate{Name: "Clone", Tags: []TagRef{}, Cover: other}); !errors.Is(err, ErrCoverImage) {
		t.Fatalf("a clone naming another image = %v, want ErrCoverImage", err)
	}
	mine, err := s.CreateWorkspace(ctx, cloner, WorkspaceCreate{Name: "Mine", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	quiz, _, err := s.CloneMaterial(ctx, cloner, items[2].owner.materialID, CloneTarget{WorkspaceID: mine.ID, Name: "Copy"})
	if err != nil || quiz.Cover != nil {
		t.Fatalf("quiz clone = %+v, %v; want it made without a cover", quiz.Cover, err)
	}
	bank, err := s.DuplicateItemBank(ctx, cloner, items[1].owner.bankID, "")
	if err != nil || bank.Cover != nil {
		t.Fatalf("bank duplicate = %+v, %v; want it made without a cover", bank.Cover, err)
	}
}

// The cover images an account pays for are on its Files page, named after
// their item: an editor removed from a workspace after uploading its cover
// still sees that charge, as lost, and deletes it; the workspace keeps its
// cover without the image.
func TestCoverChargesOnTheFilesPage(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "cover_files_owner")
	editor := newBlobTestUser(t, s, "cover_files_editor")
	ws, items := coverItems(t, s, owner)
	addWorkspaceEditor(t, s, ws.ID, editor)
	wsImage, err := uploadCover(t, s, editor, items[0].owner, 1000)
	if err != nil {
		t.Fatal(err)
	}
	if err := items[0].set(editor, imageCover(wsImage.ID), false); err != nil {
		t.Fatal(err)
	}
	bankImage, err := uploadCover(t, s, owner, items[1].owner, 1000)
	if err != nil {
		t.Fatal(err)
	}
	quizImage, err := uploadCover(t, s, owner, items[2].owner, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []coverItem{items[1], items[2]} {
		image := map[string]string{"bank": bankImage.ID, "quiz": quizImage.ID}[item.name]
		if err := item.set(owner, imageCover(image), false); err != nil {
			t.Fatal(err)
		}
	}
	listed, err := s.ListEditorAssets(ctx, owner, EditorAssetFilter{IDs: []string{bankImage.ID, quizImage.ID}})
	if err != nil || len(listed.Items) != 2 {
		t.Fatalf("owner's covers = %+v, %v", listed.Items, err)
	}
	for _, row := range listed.Items {
		switch row.ID {
		case bankImage.ID:
			if row.Purpose != "cover" || row.CoverOf != "bank" || row.BankID != items[1].owner.bankID || row.MaterialTitle == "" {
				t.Fatalf("bank cover row = %+v", row)
			}
		case quizImage.ID:
			if row.CoverOf != "quiz" || row.MaterialID != items[2].owner.materialID || row.MaterialTitle != "Cover quiz" {
				t.Fatalf("quiz cover row = %+v", row)
			}
		}
	}

	if err := s.RemoveWorkspaceMember(ctx, owner, ws.ID, editor); err != nil {
		t.Fatal(err)
	}
	page, err := s.ListItems(ctx, editor, ItemListFilter{Sort: "added", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	var row *EditorAssetItem
	for _, item := range page.Items {
		if item.Embed != nil && item.Embed.ID == wsImage.ID {
			row = item.Embed
		}
	}
	if row == nil || row.CoverOf != "workspace" || !row.LostAccess || row.MaterialTitle != ws.Name || row.WorkspaceID != "" {
		t.Fatalf("the removed editor's cover row = %+v in %+v", row, page.Items)
	}
	if err := s.DeleteEditorAsset(ctx, editor, wsImage.ID); err != nil {
		t.Fatal(err)
	}
	if got := items[0].get(); !got.IsImage() || got.Asset != wsImage.ID {
		t.Fatalf("the workspace's cover after its image went = %+v", got)
	}
	if keys, err := s.CoverImageKeys(ctx, []string{wsImage.ID}); err != nil || len(keys) != 0 {
		t.Fatalf("the deleted image still resolves: %v, %v", keys, err)
	}
}

// A cover image is charged to its uploader alone: an editor uploads one for a
// quiz whose payer is at its storage limit, which refuses a content image.
func TestCoverUploadGatesOnTheUploaderOnly(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "cover_full_owner")
	editor := newBlobTestUser(t, s, "cover_full_editor")
	ws, items := coverItems(t, s, owner)
	addWorkspaceEditor(t, s, ws.ID, editor)
	if _, err := s.pool.Exec(ctx, `UPDATE user_storage SET used_bytes=$2 WHERE user_id=$1`,
		owner, mustPlanLimits(t, s, PlanFree).StorageBytes); err != nil {
		t.Fatal(err)
	}
	quiz := items[2].owner
	f := editorAssetFixture{t: t, s: s, ctx: ctx}
	if _, _, err := f.s.CreateEditorAssetReservation(ctx, NewEditorAssetReservation{
		AssetID: uid("asset"), UploadID: uid("eau"), WorkspaceID: quiz.workspaceID, MaterialID: quiz.materialID,
		CreatedBy: editor, Name: "figure.png", Purpose: "image", ObjectPath: "incoming/x", ContentType: "image/png",
		DeclaredSize: 100, ExpiresAt: time.Now().Add(time.Hour),
	}); err == nil {
		t.Fatal("a content image went into a full payer's quiz")
	}
	image, err := uploadCover(t, s, editor, quiz, 1000)
	if err != nil {
		t.Fatalf("the editor's cover upload = %v", err)
	}
	if err := items[2].set(editor, imageCover(image.ID), false); err != nil {
		t.Fatal(err)
	}
}
