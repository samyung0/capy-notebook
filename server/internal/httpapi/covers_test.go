package httpapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

// coverJSON is the cover a read answers.
type coverJSON struct {
	Cover *struct {
		Style    string `json:"style"`
		Asset    string `json:"asset"`
		ImageURL string `json:"imageUrl"`
	} `json:"cover"`
}

// signedCover reads a response's cover and says whether it is the image
// cover of assetID with a link.
func signedCover(t *testing.T, body []byte, assetID string) bool {
	t.Helper()
	var got coverJSON
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	return got.Cover != nil && got.Cover.Style == "image" && got.Cover.Asset == assetID && got.Cover.ImageURL != ""
}

// An image cover goes up through the item's cover-uploads route and is set
// through its details patch, for a workspace, a bank, a quiz and a flashcard
// set; every read of the item answers it with a link. Who may not edit the
// item's details may neither upload nor set one; a note takes one as its banner.
func TestCoverUploadsAndReads(t *testing.T) {
	h, st, mem := openInternalHTTPWithBlob(t)
	ctx := context.Background()
	suffix := fmt.Sprint(time.Now().UnixNano())
	ws, err := st.CreateWorkspace(ctx, "u_owner", store.WorkspaceCreate{Name: "Covers " + suffix, Tags: []store.TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM workspaces WHERE id=$1`, ws.ID) })
	if _, err := st.Pool().Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,'u_editor','editor'), ($1,'u_viewer','viewer')`, ws.ID); err != nil {
		t.Fatal(err)
	}
	bank, err := st.CreateItemBank(ctx, "u_owner", "Cover bank "+suffix, "", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM item_banks WHERE id=$1`, bank.ID) })
	quiz, err := st.CreateMaterialDraft(ctx, store.MaterialDraft{
		ActorUserID: "u_owner", WorkspaceID: ws.ID, WorkspaceName: ws.Name, Kind: store.MaterialQuiz, Title: "Cover quiz " + suffix,
		Questions: json.RawMessage(`[{"id":"q1","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p1","blocks":[{"type":"text","text":"Pick"}],"answer":{"type":"mcq","options":["a","b"],"correct":[1]},"marks":1,"solution":[]}]}]`),
	})
	if err != nil {
		t.Fatal(err)
	}
	cards, err := st.CreateFlashcardSet(ctx, "u_owner", "Cover cards", "", ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	note, err := st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", WorkspaceID: ws.ID, Kind: "note", Title: "Note", Content: noteTestContent(t, "")})
	if err != nil {
		t.Fatal(err)
	}

	base := "/api/workspaces/" + ws.ID + "/cover-uploads"
	for _, tc := range []struct{ size, want int }{{1 << 20, http.StatusCreated}, {1<<20 + 1, http.StatusBadRequest}} {
		rec, _ := createUpload(t, h, base, "u_owner", map[string]any{"name": "art.webp", "sizeBytes": tc.size, "contentType": "image/webp"})
		expectStatus(t, rec, tc.want, "cover size limit")
	}
	image := testPNG(200)
	meta := map[string]any{"name": "cover.png", "sizeBytes": len(image), "contentType": "image/png"}
	upload := func(base, user string) string {
		t.Helper()
		rec, start := createUpload(t, h, base, user, meta)
		expectStatus(t, rec, http.StatusCreated, user+" opening a cover upload at "+base)
		putMemory(t, mem, start, "image/png", image)
		rec = completeUpload(t, h, base, user, start.UploadID)
		expectStatus(t, rec, http.StatusCreated, user+" finishing a cover upload at "+base)
		var asset struct{ AssetID string }
		if err := json.Unmarshal(rec.Body.Bytes(), &asset); err != nil || asset.AssetID == "" {
			t.Fatalf("cover upload answered %s", rec.Body.String())
		}
		return asset.AssetID
	}
	imageCover := func(assetID string) map[string]any {
		return map[string]any{"cover": map[string]any{"style": "image", "color": "#2a78d6", "asset": assetID, "x": 0.5, "y": 0.5}}
	}

	for _, item := range []struct {
		name, uploads, patch, read, editor string
	}{
		{"workspace", "/api/workspaces/" + ws.ID + "/cover-uploads", "/api/workspaces/" + ws.ID, "/api/workspaces/" + ws.ID, "u_editor"},
		{"bank", "/api/item-banks/" + bank.ID + "/cover-uploads", "/api/item-banks/" + bank.ID, "/api/item-banks/" + bank.ID, "u_owner"},
		{"quiz", "/api/materials/" + quiz.ID + "/cover-uploads", "/api/quizzes/" + quiz.ID + "/metadata", "/api/quizzes/" + quiz.ID, "u_editor"},
		{"flashcards", "/api/materials/" + cards.ID + "/cover-uploads", "/api/flashcards/" + cards.ID + "/metadata", "/api/flashcards/" + cards.ID, "u_editor"},
	} {
		t.Run(item.name, func(t *testing.T) {
			assetID := upload(item.uploads, item.editor)
			rec := doReq(t, h, http.MethodPatch, item.patch, item.editor, imageCover(assetID))
			if rec.Code != http.StatusOK || !signedCover(t, rec.Body.Bytes(), assetID) {
				t.Fatalf("set the image cover = %d %s", rec.Code, rec.Body.String())
			}
			rec = doReq(t, h, http.MethodGet, item.read, "u_owner", nil)
			if rec.Code != http.StatusOK || !signedCover(t, rec.Body.Bytes(), assetID) {
				t.Fatalf("read = %d %s", rec.Code, rec.Body.String())
			}

			// A viewer member (a stranger, for the bank) neither uploads nor
			// sets a cover.
			outsider := "u_viewer"
			if item.name == "bank" {
				outsider = "u_other"
			}
			if rec, _ := createUpload(t, h, item.uploads, outsider, meta); rec.Code != http.StatusNotFound && rec.Code != http.StatusForbidden {
				t.Fatalf("%s uploads = %d %s", outsider, rec.Code, rec.Body.String())
			}
			rec = doReq(t, h, http.MethodPatch, item.patch, outsider, map[string]any{"clearCover": true})
			if rec.Code != http.StatusNotFound && rec.Code != http.StatusForbidden {
				t.Fatalf("%s removes the cover = %d %s", outsider, rec.Code, rec.Body.String())
			}
		})
	}

	path := "/api/workspaces/" + ws.ID
	icon := upload(path+"/cover-uploads", "u_owner")
	iconRec := doReq(t, h, http.MethodPatch, path, "u_owner", map[string]any{"iconAsset": icon})
	var artwork struct{ IconAsset, IconImageURL string }
	if iconRec.Code != http.StatusOK || json.Unmarshal(iconRec.Body.Bytes(), &artwork) != nil || artwork.IconAsset != icon || artwork.IconImageURL == "" {
		t.Fatalf("icon: %d %s", iconRec.Code, iconRec.Body.String())
	}
	// The reads drawing the workspace icon elsewhere carry the custom one
	// (Epo 2026-12-14): search, a bank's shares and the public summary.
	var results []struct{ ID, IconImageURL string }
	if rec := doReq(t, h, http.MethodGet, "/api/search?q="+url.QueryEscape(ws.Name), "u_owner", nil); rec.Code != http.StatusOK ||
		json.Unmarshal(rec.Body.Bytes(), &results) != nil || len(results) == 0 || results[0].ID != ws.ID || results[0].IconImageURL != artwork.IconImageURL {
		t.Fatalf("search: %d %s", rec.Code, rec.Body.String())
	}
	var shared struct {
		Shares []struct{ IconImageURL string }
	}
	if rec := doReq(t, h, http.MethodPut, "/api/item-banks/"+bank.ID+"/shares/"+ws.ID, "u_owner", map[string]any{"role": "viewer"}); rec.Code != http.StatusOK ||
		json.Unmarshal(rec.Body.Bytes(), &shared) != nil || len(shared.Shares) != 1 || shared.Shares[0].IconImageURL != artwork.IconImageURL {
		t.Fatalf("bank share: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := st.Pool().Exec(ctx, `UPDATE workspaces SET privacy='link' WHERE id=$1`, ws.ID); err != nil {
		t.Fatal(err)
	}
	var summary store.WorkspaceSummary
	if rec := doReq(t, h, http.MethodGet, "/api/public/workspaces/"+store.ShareToken(nil, ws.ID)+"/summary", "", nil); rec.Code != http.StatusOK ||
		json.Unmarshal(rec.Body.Bytes(), &summary) != nil || summary.IconImageURL != artwork.IconImageURL ||
		summary.Cover == nil || summary.Cover.ImageURL == "" || summary.Cover.Asset != "" {
		t.Fatalf("public summary: %d %s", rec.Code, rec.Body.String())
	}
	coverPath := "/api/public/workspaces/" + store.ShareToken(nil, ws.ID) + "/images/cover"
	var banner struct{ URL, ContentType string }
	if rec := doReq(t, h, http.MethodGet, coverPath, "", nil); rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &banner) != nil || banner.URL == "" || banner.ContentType != "image/png" {
		t.Fatalf("shared banner: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := st.Pool().Exec(ctx, `UPDATE workspaces SET privacy='private' WHERE id=$1`, ws.ID); err != nil {
		t.Fatal(err)
	}
	expectStatus(t, doReq(t, h, http.MethodGet, coverPath, "", nil), http.StatusNotFound, "private banner")
	// The editor who uploaded the workspace's cover, once removed, still sees
	// that charge on their Files page and deletes it; the owner's settings
	// save then resends the cover and still saves, the cover left without a
	// link.
	wsCover := mustCoverAsset(t, h, "/api/workspaces/"+ws.ID)
	if _, err := st.Pool().Exec(ctx, `DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id='u_editor'`, ws.ID); err != nil {
		t.Fatal(err)
	}
	rec := doReq(t, h, http.MethodGet, "/api/items?q="+url.QueryEscape(ws.Name), "u_editor", nil)
	var charges struct {
		Items []struct {
			Embed *struct {
				AssetID, Purpose, CoverOf, MaterialTitle string
				LostAccess                               bool
			}
		}
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &charges) != nil || len(charges.Items) != 1 ||
		charges.Items[0].Embed == nil || charges.Items[0].Embed.AssetID != wsCover || charges.Items[0].Embed.Purpose != "cover" ||
		charges.Items[0].Embed.CoverOf != "workspace" || charges.Items[0].Embed.MaterialTitle != ws.Name || !charges.Items[0].Embed.LostAccess {
		t.Fatalf("the removed editor's Files page = %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodDelete, "/api/editor-assets/"+wsCover, "u_editor", nil); rec.Code != http.StatusNoContent && rec.Code != http.StatusOK {
		t.Fatalf("the removed editor deletes the cover = %d %s", rec.Code, rec.Body.String())
	}
	save := imageCover(wsCover)
	save["name"] = "Renamed " + suffix
	rec = doReq(t, h, http.MethodPatch, "/api/workspaces/"+ws.ID, "u_owner", save)
	var saved coverJSON
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &saved) != nil || saved.Cover == nil ||
		saved.Cover.Asset != wsCover || saved.Cover.ImageURL != "" {
		t.Fatalf("the settings save after the image went = %d %s", rec.Code, rec.Body.String())
	}

	// The items list carries a quiz's cover.
	rec = doReq(t, h, http.MethodGet, "/api/items?kind=quiz&q="+url.QueryEscape(quiz.Title), "u_owner", nil)
	var items struct {
		Items []struct {
			Material json.RawMessage `json:"material"`
		} `json:"items"`
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &items) != nil || len(items.Items) != 1 ||
		!signedCover(t, items.Items[0].Material, mustCoverAsset(t, h, "/api/quizzes/"+quiz.ID)) {
		t.Fatalf("items list = %d %s", rec.Code, rec.Body.String())
	}

	// A stranger reads a public bank's cover image.
	if rec := doReq(t, h, http.MethodPatch, "/api/item-banks/"+bank.ID, "u_owner", map[string]any{"privacy": "public"}); rec.Code != http.StatusOK {
		t.Fatalf("make public = %d %s", rec.Code, rec.Body.String())
	}
	bankAsset := mustCoverAsset(t, h, "/api/item-banks/"+bank.ID)
	if rec := doReq(t, h, http.MethodGet, "/api/item-banks/"+bank.ID, "u_other", nil); rec.Code != http.StatusOK || !signedCover(t, rec.Body.Bytes(), bankAsset) {
		t.Fatalf("a stranger reads the public bank = %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodGet, "/api/explore?kind=bank&author=u_owner&sort=newest&limit=50", "u_other", nil)
	var page struct{ Items []json.RawMessage }
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &page) != nil {
		t.Fatalf("explore = %d %s", rec.Code, rec.Body.String())
	}
	found := false
	for _, raw := range page.Items {
		var head struct{ ID string }
		_ = json.Unmarshal(raw, &head)
		found = found || (head.ID == bank.ID && signedCover(t, raw, bankAsset))
	}
	if !found {
		t.Fatalf("explore lacks the bank's signed cover: %s", rec.Body.String())
	}

	// A note takes a cover as its banner (Epo 2026-12-08); each route takes
	// its own purpose alone.
	if rec, _ := createUpload(t, h, "/api/materials/"+note.ID+"/cover-uploads", "u_owner", meta); rec.Code != http.StatusCreated {
		t.Fatalf("a note's cover upload = %d %s", rec.Code, rec.Body.String())
	}
	if rec, _ := createUpload(t, h, "/api/materials/"+quiz.ID+"/editor-assets/uploads", "u_owner",
		map[string]any{"name": "cover.png", "purpose": "cover", "sizeBytes": len(image), "contentType": "image/png"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("a cover through the editor-assets route = %d %s", rec.Code, rec.Body.String())
	}
	if rec, _ := createUpload(t, h, "/api/materials/"+quiz.ID+"/cover-uploads", "u_owner",
		map[string]any{"name": "cover.png", "purpose": "image", "sizeBytes": len(image), "contentType": "image/png"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("an editor image through the cover route = %d %s", rec.Code, rec.Body.String())
	}
}

// mustCoverAsset is the image cover's asset an item's read answers.
func mustCoverAsset(t *testing.T, h http.Handler, path string) string {
	t.Helper()
	rec := doReq(t, h, http.MethodGet, path, "u_owner", nil)
	var got coverJSON
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.Cover == nil || got.Cover.Asset == "" {
		t.Fatalf("%s = %d %s", path, rec.Code, rec.Body.String())
	}
	return got.Cover.Asset
}
