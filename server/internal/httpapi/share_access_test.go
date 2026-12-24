package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/httpapi"
	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
	"github.com/samyung0/capy-notebook/server/internal/store"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

func openShareHTTP(t *testing.T) http.Handler {
	return openShareAPI(t, nil)
}

func openShareAPI(t *testing.T, pipe *pipeline.Client) http.Handler {
	t.Helper()
	dsn := testdb.URL(t)
	ctx := context.Background()
	st, err := store.New(ctx, dsn)
	if err != nil {
		t.Fatalf("db: %v", err)
	}
	t.Cleanup(st.Close)
	reg, err := models.New(ctx, st.Pool())
	if err != nil {
		t.Fatalf("registry: %v", err)
	}
	st.SetModelRegistry(reg)
	return httpapi.New(st, blob.NewMemory(), pipe, nil, "docling", httpapi.Config{
		AuthDisabled:  true,
		E2EAuth:       true,
		E2ESecret:     "e2e-test-secret",
		E2EUserIDs:    []string{"u_owner", "u_editor", "u_viewer", "u_other"},
		ModelRegistry: reg,
	})
}

func generateBody(title string) map[string]any {
	return map[string]any{
		"count":  1,
		"levels": []string{"recall"},
		"title":  title,
	}
}

func stubRetrieval(t *testing.T) *pipeline.Client {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"questions":[{"id":"q1","stem":[],"parts":[{"id":"q1:part:1","blocks":[{"type":"text","text":"Q?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}]}`))
	}))
	t.Cleanup(srv.Close)
	return pipeline.New(srv.URL, "")
}

func doReq(t *testing.T, h http.Handler, method, path, userID string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rdr = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, rdr)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if userID != "" {
		req.Header.Set(auth.HeaderE2EUserID, userID)
		req.Header.Set(auth.HeaderE2ESecret, "e2e-test-secret")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestShareHTTPReads(t *testing.T) {
	h := openShareHTTP(t)

	cases := []struct {
		name   string
		user   string
		path   string
		status int
	}{
		{"owner private ws", "u_owner", "/api/workspaces/ws_e2e_private", 200},
		{"editor private ws", "u_editor", "/api/workspaces/ws_e2e_private", 200},
		{"other private ws", "u_other", "/api/workspaces/ws_e2e_private", 404},
		{"anon private ws", "", "/api/workspaces/ws_e2e_private", 401},
		{"anon link ws", "", "/api/workspaces/ws_e2e_link", 401},
		{"anon public ws", "", "/api/workspaces/ws_e2e_public", 401},
		{"anon private quiz", "", "/api/quizzes/qz_e2e_private", 401},
		{"anon link quiz", "", "/api/quizzes/qz_e2e_link", 401},
		{"anon public quiz", "", "/api/quizzes/qz_e2e_public", 401},
		{"anon private flashcards", "", "/api/flashcards/dk_e2e_private", 401},
		{"anon link flashcards", "", "/api/flashcards/dk_e2e_link", 401},
		{"anon public flashcards", "", "/api/flashcards/dk_e2e_public", 401},
		{"anon link cards", "", "/api/flashcards/dk_e2e_link/cards", 401},
		{"anon link topics", "", "/api/workspaces/ws_e2e_link/topics", 401},
		{"anon link files", "", "/api/workspaces/ws_e2e_link/files", 401},
		{"anon link materials", "", "/api/workspaces/ws_e2e_link/materials", 401},
		{"anon file", "", "/api/files/f_missing", 401},
		{"anon links", "", "/api/files/f_missing/links", 401},
		{"anon asset resolve", "", "/api/editor-assets/a_missing/resolve", 401},
		{"anon material", "", "/api/materials/note_e2e_private", 401},
		{"anon explore", "", "/api/explore?kind=all", 401},
		{"signed-in link ws", "u_other", "/api/workspaces/ws_e2e_link", 200},
		{"signed-in link quiz", "u_other", "/api/quizzes/qz_e2e_link", 200},
		{"signed-in link flashcards", "u_other", "/api/flashcards/dk_e2e_link", 200},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := doReq(t, h, http.MethodGet, tc.path, tc.user, nil)
			if rec.Code != tc.status {
				t.Fatalf("%s %s → %d body=%s", tc.user, tc.path, rec.Code, rec.Body.String())
			}
		})
	}
}

func TestShareHTTPCapabilities(t *testing.T) {
	h := openShareHTTP(t)

	rec := doReq(t, h, http.MethodGet, "/api/workspaces/ws_e2e_link", "u_other", nil)
	if rec.Code != 200 {
		t.Fatal(rec.Body.String())
	}
	var visitor map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &visitor)
	caps := visitor["capabilities"].(map[string]any)
	if caps["canView"] != true || caps["canEdit"] != false || caps["canManageMembers"] != false {
		t.Fatalf("visitor caps = %#v", caps)
	}

	rec = doReq(t, h, http.MethodGet, "/api/workspaces/ws_e2e_private", "u_editor", nil)
	var editor map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &editor)
	caps = editor["capabilities"].(map[string]any)
	if caps["canEdit"] != true || caps["canManageMembers"] != false {
		t.Fatalf("editor caps = %#v", caps)
	}

	rec = doReq(t, h, http.MethodGet, "/api/workspaces/ws_e2e_private", "u_owner", nil)
	var owner map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &owner)
	caps = owner["capabilities"].(map[string]any)
	if caps["canManageMembers"] != true {
		t.Fatalf("owner caps = %#v", caps)
	}
}

func TestCloudImportAuthorization(t *testing.T) {
	h := openShareHTTP(t)

	cases := []struct {
		name   string
		user   string
		body   map[string]any
		status int
	}{
		{"owner reaches request validation", "u_owner", map[string]any{}, http.StatusUnprocessableEntity},
		{"editor reaches request validation", "u_editor", map[string]any{}, http.StatusUnprocessableEntity},
		{"viewer is rejected", "u_viewer", map[string]any{"provider": "google", "fileIds": []string{"drive-file"}, "batchId": "b1", "batchTotal": 1}, http.StatusNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := doReq(
				t,
				h,
				http.MethodPost,
				"/api/workspaces/ws_e2e_private/sources/import",
				tc.user,
				tc.body,
			)
			if rec.Code != tc.status {
				t.Fatalf("cloud import by %s = %d body=%s", tc.user, rec.Code, rec.Body.String())
			}
		})
	}

	for _, endpoint := range []string{
		"/api/workspaces/ws_e2e_private/sources/import-inspect",
	} {
		for _, user := range []string{"u_viewer"} {
			rec := doReq(t, h, http.MethodPost, endpoint, user, map[string]any{
				"provider": "google",
				"fileIds":  []string{"drive-file"},
			})
			if rec.Code != http.StatusNotFound {
				t.Fatalf("cloud inspect by %s = %d body=%s", user, rec.Code, rec.Body.String())
			}
		}
	}
	for _, user := range []string{"u_viewer"} {
		rec := doReq(
			t,
			h,
			http.MethodGet,
			"/api/workspaces/ws_e2e_private/sources/import-content?provider=google&fileId=drive-file",
			user,
			nil,
		)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("cloud content by %s = %d body=%s", user, rec.Code, rec.Body.String())
		}
	}
}

func TestShareHTTPWritesAndClone(t *testing.T) {
	h := openShareHTTP(t)

	rec := doReq(t, h, http.MethodPost, "/api/workspaces", "u_owner", map[string]any{
		"name":    "Private-by-default workspace",
		"privacy": "public",
	})
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("workspace create with unsupported privacy = %d %s", rec.Code, rec.Body.String())
	}

	rec = doReq(t, h, http.MethodPost, "/api/workspaces", "u_owner", map[string]any{
		"name": "Private-by-default workspace",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("workspace create = %d %s", rec.Code, rec.Body.String())
	}
	var createdWorkspace map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &createdWorkspace)
	if createdWorkspace["privacy"] != "private" {
		t.Fatalf("created workspace privacy = %q, want private", createdWorkspace["privacy"])
	}
	if id, _ := createdWorkspace["id"].(string); id != "" {
		t.Cleanup(func() {
			_ = doReq(t, h, http.MethodDelete, "/api/workspaces/"+id, "u_owner", nil)
		})
	}

	rec = doReq(t, h, http.MethodPost, "/api/workspaces/ws_e2e_link/clone", "", map[string]any{"name": "Clone"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("anon clone = %d", rec.Code)
	}

	rec = doReq(t, h, http.MethodPost, "/api/workspaces/ws_e2e_private/clone", "u_other", map[string]any{"name": "Clone"})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("private clone by other = %d %s", rec.Code, rec.Body.String())
	}

	// Signed-out callers clone nothing, and a link set takes no metadata
	// change from a visitor or a stranger.
	for _, tc := range []struct {
		method, path, user string
		body               any
		status             int
	}{
		{http.MethodPost, "/api/materials/qz_e2e_link/clone", "", map[string]any{"title": "Clone"}, http.StatusUnauthorized},
		{http.MethodPost, "/api/files/f_e2e_link/clone", "", map[string]any{"workspaceId": "ws_e2e_private", "name": "Clone"}, http.StatusUnauthorized},
		{http.MethodPatch, "/api/flashcards/dk_e2e_link/metadata", "", map[string]any{"name": "Hacked"}, http.StatusUnauthorized},
		{http.MethodPatch, "/api/flashcards/dk_e2e_link/metadata", "u_other", map[string]any{"name": "Hacked"}, http.StatusNotFound},
	} {
		rec = doReq(t, h, tc.method, tc.path, tc.user, tc.body)
		if rec.Code != tc.status {
			t.Fatalf("%s %s as %q = %d body=%s, want %d", tc.method, tc.path, tc.user, rec.Code, rec.Body.String(), tc.status)
		}
	}

	rec = doReq(t, h, http.MethodPost, "/api/materials/qz_e2e_link/clone", "u_other", map[string]any{"title": "Clone"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("link quiz clone = %d %s", rec.Code, rec.Body.String())
	}
	var quiz map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &quiz)
	if quiz["privacy"] != "private" || quiz["isOwner"] != true {
		t.Fatalf("cloned quiz = %#v", quiz)
	}
	if id, _ := quiz["id"].(string); id != "" {
		_ = doReq(t, h, http.MethodDelete, "/api/quizzes/"+id, "u_other", nil)
	}

	rec = doReq(t, h, http.MethodPatch, "/api/workspaces/ws_e2e_mutate/sharing", "u_other", map[string]any{
		"privacy": "link",
	})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("non-owner privacy patch = %d", rec.Code)
	}

	rec = doReq(t, h, http.MethodPatch, "/api/workspaces/ws_e2e_mutate/sharing", "u_owner", map[string]any{
		"privacy": "link",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("owner privacy patch = %d %s", rec.Code, rec.Body.String())
	}
	// Restore private so other tests stay stable.
	_ = doReq(t, h, http.MethodPatch, "/api/workspaces/ws_e2e_mutate/sharing", "u_owner", map[string]any{
		"privacy": "private",
	})
}

func TestShareHTTPExploreAndAttempts(t *testing.T) {
	h := openShareHTTP(t)

	rec := doReq(t, h, http.MethodGet, "/api/explore?kind=workspace&author=u_owner", "u_other", nil)
	if rec.Code != 200 {
		t.Fatal(rec.Body.String())
	}
	var page struct{ Items []map[string]any }
	_ = json.Unmarshal(rec.Body.Bytes(), &page)
	names := map[string]map[string]any{}
	for _, ws := range page.Items {
		if n, ok := ws["name"].(string); ok {
			names[n] = ws
		}
	}
	if _, ok := names["E2E Public Workspace"]; !ok {
		t.Fatalf("public workspace missing from explore: %#v", names)
	}
	if _, ok := names["E2E Link Workspace"]; ok {
		t.Fatal("link workspace must not appear on explore")
	}

	rec = doReq(t, h, http.MethodPost, "/api/quizzes/qz_e2e_link/check", "", map[string]any{
		"questionId": "q_link_1", "answers": map[string]any{"q_link_1:part:1": true},
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("anon attempt = %d", rec.Code)
	}

	rec = doReq(t, h, http.MethodPost, "/api/quizzes/qz_e2e_private/check", "u_other", map[string]any{
		"questionId": "q_priv_1", "answers": map[string]any{},
	})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("private attempt by other = %d %s", rec.Code, rec.Body.String())
	}

	rec = doReq(t, h, http.MethodPost, "/api/quizzes/qz_e2e_link/check", "u_other", map[string]any{
		"questionId": "q_link_1", "answers": map[string]any{"q_link_1:part:1": true},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("link attempt = %d %s", rec.Code, rec.Body.String())
	}

	// Flashcard material IDs must not accept quiz attempts.
	rec = doReq(t, h, http.MethodPost, "/api/quizzes/dk_e2e_link/check", "u_other", map[string]any{
		"questionId": "q_link_1", "answers": map[string]any{"q_link_1:part:1": true},
	})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("non-quiz attempt = %d %s", rec.Code, rec.Body.String())
	}
}

func TestQuizAndFlashcardCapabilitiesSeparateEditorsFromOwners(t *testing.T) {
	h := openShareHTTP(t)
	for _, tc := range []struct {
		path    string
		userID  string
		canEdit bool
		isOwner bool
	}{
		{path: "/api/quizzes/qz_e2e_private", userID: "u_owner", canEdit: true, isOwner: true},
		{path: "/api/quizzes/qz_e2e_private", userID: "u_editor", canEdit: true},
		{path: "/api/quizzes/qz_e2e_private", userID: "u_viewer"},
		{path: "/api/flashcards/dk_e2e_private", userID: "u_editor", canEdit: true},
		{path: "/api/flashcards/dk_e2e_private", userID: "u_viewer"},
		{path: "/api/flashcards/dk_e2e_link", userID: "u_other"},
	} {
		rec := doReq(t, h, http.MethodGet, tc.path, tc.userID, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s as %q = %d body=%s", tc.path, tc.userID, rec.Code, rec.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body["canEdit"] != tc.canEdit || body["isOwner"] != tc.isOwner {
			t.Errorf("GET %s as %q capabilities=%#v, want canEdit=%v isOwner=%v",
				tc.path, tc.userID, body, tc.canEdit, tc.isOwner)
		}
	}
}

func TestStudyToolMutationPathsSeparateMetadataAndSharing(t *testing.T) {
	h := openShareHTTP(t)

	rec := doReq(t, h, http.MethodPatch, "/api/quizzes/qz_e2e_private/sharing", "u_owner", map[string]any{
		"privacy": "public",
	})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("workspace quiz sharing update = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodPatch, "/api/quizzes/qz_e2e_mutate/sharing", "u_owner", map[string]any{
		"privacy": "link",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("standalone quiz sharing update = %d body=%s", rec.Code, rec.Body.String())
	}
	t.Cleanup(func() {
		_ = doReq(t, h, http.MethodPatch, "/api/quizzes/qz_e2e_mutate/sharing", "u_owner", map[string]any{
			"privacy": "private",
		})
	})

	rec = doReq(t, h, http.MethodPatch, "/api/flashcards/dk_e2e_private/metadata", "u_editor", map[string]any{
		"name": "Updated workspace flashcards", "privacy": "public",
	})
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("privacy on flashcard metadata path = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodPatch, "/api/flashcards/dk_e2e_private/sharing", "u_owner", map[string]any{
		"privacy": "public",
	})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("workspace flashcard sharing update = %d body=%s", rec.Code, rec.Body.String())
	}
}

// Review ratings need read access only: a workspace viewer and a link visitor
// record their own progress.
func TestShareHTTPReadersRecordReviewRatings(t *testing.T) {
	h := openShareHTTP(t)
	for _, tc := range []struct{ set, card, user string }{
		{"dk_e2e_private", "c_e2e_priv_1", "u_viewer"},
		{"dk_e2e_link", "c_e2e_link_1", "u_other"},
	} {
		rec := doReq(t, h, http.MethodPost, "/api/review/ratings", tc.user, map[string]any{
			"materialId": tc.set, "itemId": tc.card, "rating": 3,
		})
		if rec.Code != http.StatusNoContent {
			t.Fatalf("rate %s as %s = %d body=%s", tc.set, tc.user, rec.Code, rec.Body.String())
		}
	}
	rec := doReq(t, h, http.MethodPost, "/api/review/ratings", "u_other", map[string]any{
		"materialId": "dk_e2e_private", "itemId": "c_e2e_priv_1", "rating": 3,
	})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("rate without access = %d", rec.Code)
	}
}

// Editor assets upload through the material: a link viewer of a standalone
// quiz cannot open an upload, let alone reserve bytes on its owner's quota.
func TestShareHTTPMaterialEditorAssetUploads(t *testing.T) {
	h := openShareHTTP(t)
	body := map[string]any{"name": "figure.png", "purpose": "image", "sizeBytes": 10, "contentType": "image/png"}
	for _, tc := range []struct {
		user   string
		status int
	}{{"", 401}, {"u_other", 403}} {
		rec := doReq(t, h, http.MethodPost, "/api/materials/qz_e2e_link/editor-assets/uploads", tc.user, body)
		if rec.Code != tc.status {
			t.Fatalf("%q upload → %d body=%s, want %d", tc.user, rec.Code, rec.Body.String(), tc.status)
		}
	}
}

// An editor who does not pay for a note uploads an image into it and pays for
// the image itself (M16).
func TestEditorPaysForTheImageItUploadsIntoAnotherPayersNote(t *testing.T) {
	h, st, mem := openInternalHTTPWithBlob(t)
	ctx := context.Background()
	note, err := st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", WorkspaceID: "ws_e2e_private",
		Kind: "note", Title: "Payer's note", Content: noteTestContent(t, "")})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, st, note.ID)
	usage := func(user string) int64 {
		t.Helper()
		u, err := st.StorageUsage(ctx, user)
		if err != nil {
			t.Fatal(err)
		}
		return u.UsedBytes
	}
	ownerBefore, editorBefore := usage("u_owner"), usage("u_editor")

	image := testPNG(108)
	uploads := "/api/materials/" + note.ID + "/editor-assets/uploads"
	rec, start := createUpload(t, h, uploads, "u_editor", map[string]any{
		"name": "figure.png", "purpose": "image", "sizeBytes": len(image), "contentType": "image/png",
	})
	expectStatus(t, rec, http.StatusCreated, "editor opening an upload into the note")
	putMemory(t, mem, start, "image/png", image)
	rec = completeUpload(t, h, uploads, "u_editor", start.UploadID)
	if rec.Code != http.StatusCreated {
		t.Fatalf("editor uploading into the note = %d %s, want 201", rec.Code, rec.Body.String())
	}
	var asset struct{ AssetID string }
	if err := json.Unmarshal(rec.Body.Bytes(), &asset); err != nil {
		t.Fatal(err)
	}
	stored, err := st.GetEditorAsset(ctx, asset.AssetID)
	if err != nil {
		t.Fatal(err)
	}
	if got, _, ok := mem.Object(stored.ObjectPath); !ok || !bytes.Equal(got, image) {
		t.Fatalf("stored object at %q holds %d bytes", stored.ObjectPath, len(got))
	}
	if owner, editor := usage("u_owner")-ownerBefore, usage("u_editor")-editorBefore; owner != 0 || editor != int64(len(image)) {
		t.Fatalf("charged owner %d editor %d, want the image's %d bytes on the editor", owner, editor, len(image))
	}
}

// An image resolves for who may read what it belongs to, not every reader of the
// workspace (security regression): a hidden quiz's for its owner and editor, an
// assigned quiz's for no viewer member, and a frozen copy's for staff and who it
// went to, until a personal workspace hides it from all. Fails if resolve goes
// back to workspace access.
func TestResolveEditorAssetFollowsWhatItBelongsTo(t *testing.T) {
	h, st, mem := openInternalHTTPWithBlob(t)
	ctx := context.Background()
	const questions = `[{"id":"q1","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p1","blocks":[{"type":"text","text":"Pick"}],"answer":{"type":"mcq","options":["a","b"],"correct":[1]},"marks":1,"solution":[]}]}]`
	ws, err := st.CreateWorkspace(ctx, "u_owner", store.WorkspaceCreate{Name: "Assets", Tags: []store.TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM workspaces WHERE id=$1`, ws.ID) })
	if _, err := st.Pool().Exec(ctx, `UPDATE workspaces SET kind='class' WHERE id=$1`, ws.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Pool().Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,'u_editor','editor'), ($1,'u_viewer','viewer'), ($1,'u_other','viewer')`, ws.ID); err != nil {
		t.Fatal(err)
	}
	quiz := func(title string, hidden bool) store.Material {
		t.Helper()
		made, err := st.CreateMaterialDraft(ctx, store.MaterialDraft{
			ActorUserID: "u_owner", WorkspaceID: ws.ID, WorkspaceName: ws.Name, Kind: store.MaterialQuiz, Title: title, Hidden: hidden,
			Questions: json.RawMessage(questions),
		})
		if err != nil {
			t.Fatal(err)
		}
		cleanupMaterial(t, st, made.ID)
		return made
	}
	image := func(id, materialID string) {
		t.Helper()
		path := "editor-assets/" + id + "/blob.png"
		if _, _, err := mem.Put(path, bytes.NewReader(testPNG(10))); err != nil {
			t.Fatal(err)
		}
		if _, err := st.Pool().Exec(ctx, `INSERT INTO editor_assets
			(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
			VALUES ($1,$2,$3,'u_owner','u_owner','figure.png','image',$4,'image/png',10,'ready',now())`,
			id, ws.ID, materialID, path); err != nil {
			t.Fatal(err)
		}
	}
	resolves := func(what, assetID string, want map[string]int) {
		t.Helper()
		for user, status := range want {
			expectStatus(t, doReq(t, h, http.MethodGet, "/api/editor-assets/"+assetID+"/resolve", user, nil), status, what+" for "+user)
		}
	}
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	hiddenAsset, assignedAsset := "asset_hidden_"+suffix, "asset_assigned_"+suffix
	image(hiddenAsset, quiz("Hidden", true).ID)
	assigned := quiz("Assigned", false)
	image(assignedAsset, assigned.ID)
	resolves("a hidden quiz's image", hiddenAsset, map[string]int{"u_owner": 200, "u_editor": 200, "u_viewer": 404, "u_other": 404})
	resolves("a visible quiz's image", assignedAsset, map[string]int{"u_owner": 200, "u_viewer": 200, "u_other": 200})

	var frozen []map[string]any
	if err := json.Unmarshal([]byte(questions), &frozen); err != nil {
		t.Fatal(err)
	}
	frozen[0]["stem"] = []any{map[string]any{"type": "image", "image": map[string]any{"assetId": assignedAsset}, "width": 10, "height": 10, "description": "Figure"}}
	due := time.Now().Add(time.Hour)
	// A graded quiz made from a copy of it owns the copy and its image.
	made, _, err := st.CopyQuizToGradedQuiz(ctx, store.QuizCopy{
		ActorID: "u_owner", WorkspaceID: ws.ID, WorkspaceName: ws.Name, SourceID: assigned.ID, Questions: frozen, Title: "Paper " + suffix,
		Form: store.AssignmentForm{Kind: store.AssignmentMarked, Title: "Paper", DueAt: &due, Attempts: 1,
			Assignees: []string{"u_viewer"}, Marking: store.MarkingAIApprove, ShowAnswers: store.AnswersAfterSubmit, ShowGrades: store.GradesAutomatic, Files: []store.AssignmentFileRef{}},
	}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	var ownedAsset, frozenAsset string
	if err := st.Pool().QueryRow(ctx, `SELECT e.id FROM editor_assets e JOIN materials m ON m.id=e.material_id
		WHERE m.assignment_id=$1`, made.ID).Scan(&ownedAsset); err != nil {
		t.Fatal(err)
	}
	if err := st.Pool().QueryRow(ctx, `SELECT id FROM editor_assets WHERE assignment_id=$1`, made.ID).Scan(&frozenAsset); err != nil {
		t.Fatal(err)
	}
	// Open, its quiz is held from every viewer member, assigned it or not.
	resolves("an assigned quiz's image", ownedAsset, map[string]int{"u_owner": 200, "u_editor": 200, "u_viewer": 404, "u_other": 404})
	resolves("a frozen copy's image", frozenAsset, map[string]int{"u_owner": 200, "u_editor": 200, "u_viewer": 200, "u_other": 404})
	if _, err := st.Pool().Exec(ctx, `UPDATE workspaces SET kind='personal' WHERE id=$1`, ws.ID); err != nil {
		t.Fatal(err)
	}
	resolves("a frozen copy's image in a personal workspace", frozenAsset, map[string]int{"u_owner": 404, "u_viewer": 404})
}

// A quiz's editors still resolve its trashed assets until they are purged (Epo
// 2026-11-24), so a canvas their tab kept comes back after a reload; its other
// readers don't.
func TestResolveTrashedQuizAssetForItsEditors(t *testing.T) {
	h, st, mem := openInternalHTTPWithBlob(t)
	ctx := context.Background()
	ws, err := st.CreateWorkspace(ctx, "u_owner", store.WorkspaceCreate{Name: "Trashed assets", Tags: []store.TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM workspaces WHERE id=$1`, ws.ID) })
	if _, err := st.Pool().Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,'u_editor','editor'), ($1,'u_viewer','viewer')`, ws.ID); err != nil {
		t.Fatal(err)
	}
	quiz, err := st.CreateMaterialDraft(ctx, store.MaterialDraft{
		ActorUserID: "u_owner", WorkspaceID: ws.ID, WorkspaceName: ws.Name, Kind: store.MaterialQuiz, Title: "Canvas quiz",
		Questions: json.RawMessage(`[{"id":"q1","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p1","blocks":[{"type":"text","text":"Pick"}],"answer":{"type":"mcq","options":["a","b"],"correct":[1]},"marks":1,"solution":[]}]}]`),
	})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, st, quiz.ID)
	assetID := "asset_trashed_" + strconv.FormatInt(time.Now().UnixNano(), 36)
	path := "editor-assets/" + assetID + "/blob.png"
	if _, _, err := mem.Put(path, bytes.NewReader(testPNG(10))); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Pool().Exec(ctx, `INSERT INTO editor_assets
		(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at, trashed_at)
		VALUES ($1,$2,$3,'u_owner','u_owner','canvas.png','image',$4,'image/png',10,'ready',now(),now())`,
		assetID, ws.ID, quiz.ID, path); err != nil {
		t.Fatal(err)
	}
	for user, status := range map[string]int{"u_owner": 200, "u_editor": 200, "u_viewer": 404, "u_other": 404} {
		expectStatus(t, doReq(t, h, http.MethodGet, "/api/editor-assets/"+assetID+"/resolve", user, nil), status, "a trashed quiz asset for "+user)
	}
}

// checkAssets posts ids to the batched check as user and answers its entries.
func checkAssets(t *testing.T, h http.Handler, user string, ids []string) []map[string]any {
	t.Helper()
	rec := doReq(t, h, http.MethodPost, "/api/editor-assets/check", user, map[string]any{"ids": ids})
	expectStatus(t, rec, http.StatusOK, "check as "+user)
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("check Cache-Control = %q", got)
	}
	var body struct {
		Assets []map[string]any `json:"assets"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body.Assets
}

// The batched check answers each asset by resolve's rule, whatever it belongs
// to: a material, a trashed asset for its quiz's editors, an assignment's
// frozen copy, a bank question, a bank's cover, a workspace alone, and a
// trashed material for its trash readers. Resolve answers one id as the check
// does: the same fields, or 404 for what the check calls unreadable.
func TestCheckEditorAssetsAnswersAsResolve(t *testing.T) {
	h, st, mem := openInternalHTTPWithBlob(t)
	ctx := context.Background()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	const questions = `[{"id":"q1","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p1","blocks":[{"type":"text","text":"Pick"}],"answer":{"type":"mcq","options":["a","b"],"correct":[1]},"marks":1,"solution":[]}]}]`
	ws, err := st.CreateWorkspace(ctx, "u_owner", store.WorkspaceCreate{Name: "Checked assets", Tags: []store.TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM workspaces WHERE id=$1`, ws.ID) })
	// A class, for the graded quiz.
	if _, err := st.Pool().Exec(ctx, `UPDATE workspaces SET kind='class' WHERE id=$1`, ws.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Pool().Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,'u_editor','editor'), ($1,'u_viewer','viewer')`, ws.ID); err != nil {
		t.Fatal(err)
	}
	quiz, err := st.CreateMaterialDraft(ctx, store.MaterialDraft{
		ActorUserID: "u_owner", WorkspaceID: ws.ID, WorkspaceName: ws.Name, Kind: store.MaterialQuiz, Title: "Quiz " + suffix,
		Questions: json.RawMessage(questions),
	})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, st, quiz.ID)
	note, err := st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", WorkspaceID: ws.ID, WorkspaceName: ws.Name,
		Kind: "note", Title: "Note " + suffix, Content: noteTestContent(t, "")})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, st, note.ID)
	bank, err := st.CreateItemBank(ctx, "u_owner", "Checked bank "+suffix, "", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM item_banks WHERE id=$1`, bank.ID) })
	var question map[string]any
	if err := json.Unmarshal([]byte(keyedQuestion), &question); err != nil {
		t.Fatal(err)
	}
	banked, err := st.CreateItemBankQuestion(ctx, "u_owner", bank.ID, question, []string{})
	if err != nil {
		t.Fatal(err)
	}

	// row is what an asset belongs to, and its purpose.
	type row struct {
		workspace, material, bankQuestion, bank, purpose string
		trashed                                          bool
	}
	asset := func(name string, r row) string {
		t.Helper()
		id := "asset_" + name + "_" + suffix
		path := "editor-assets/" + id + "/blob.png"
		if _, _, err := mem.Put(path, bytes.NewReader(testPNG(10))); err != nil {
			t.Fatal(err)
		}
		if _, err := st.Pool().Exec(ctx, `INSERT INTO editor_assets
			(id, workspace_id, material_id, bank_question_id, item_bank_id, user_id, created_by, name, purpose,
			 object_path, content_type, size_bytes, status, completed_at, trashed_at)
			VALUES ($1, NULLIF($2,''), NULLIF($3,''), NULLIF($4,''), NULLIF($5,''), 'u_owner', 'u_owner', $6, $7,
			 $8, 'image/png', 10, 'ready', now(), CASE WHEN $9::boolean THEN now() END)`,
			id, r.workspace, r.material, r.bankQuestion, r.bank, name+".png", r.purpose, path, r.trashed); err != nil {
			t.Fatal(err)
		}
		return id
	}
	material := asset("material", row{workspace: ws.ID, material: quiz.ID, purpose: "image"})
	trashed := asset("trashed", row{workspace: ws.ID, material: quiz.ID, purpose: "image", trashed: true})
	bankQuestion := asset("bank_question", row{bankQuestion: banked.ID, purpose: "image"})
	bankCover := asset("bank_cover", row{bank: bank.ID, purpose: "cover"})
	workspaceCover := asset("workspace", row{workspace: ws.ID, purpose: "cover"})
	inTrash := asset("in_trash", row{workspace: ws.ID, material: note.ID, purpose: "image"})
	if _, err := st.TrashMaterial(ctx, "u_owner", note.ID, "", store.AgentOperation{}); err != nil {
		t.Fatal(err)
	}
	// A graded quiz made from the quiz freezes a copy of its image for the
	// assignment.
	var frozen []map[string]any
	if err := json.Unmarshal([]byte(questions), &frozen); err != nil {
		t.Fatal(err)
	}
	frozen[0]["stem"] = []any{map[string]any{"type": "image", "image": map[string]any{"assetId": material}, "width": 10, "height": 10, "description": "Figure"}}
	due := time.Now().Add(time.Hour)
	made, _, err := st.CopyQuizToGradedQuiz(ctx, store.QuizCopy{
		ActorID: "u_owner", WorkspaceID: ws.ID, WorkspaceName: ws.Name, SourceID: quiz.ID, Questions: frozen, Title: "Paper " + suffix,
		Form: store.AssignmentForm{Kind: store.AssignmentMarked, Title: "Paper", DueAt: &due, Attempts: 1,
			Assignees: []string{"u_viewer"}, Marking: store.MarkingAIApprove, ShowAnswers: store.AnswersAfterSubmit, ShowGrades: store.GradesAutomatic, Files: []store.AssignmentFileRef{}},
	}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	var copied string
	if err := st.Pool().QueryRow(ctx, `SELECT id FROM editor_assets WHERE assignment_id=$1`, made.ID).Scan(&copied); err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		what, id string
		readable map[string]bool
	}{
		{"a material's", material, map[string]bool{"u_owner": true, "u_viewer": true, "u_other": false}},
		{"a trashed quiz asset", trashed, map[string]bool{"u_editor": true, "u_viewer": false}},
		{"an assignment's copy", copied, map[string]bool{"u_owner": true, "u_viewer": true, "u_other": false}},
		{"a bank question's", bankQuestion, map[string]bool{"u_owner": true, "u_viewer": false}},
		{"a bank's cover", bankCover, map[string]bool{"u_owner": true, "u_viewer": false}},
		{"a workspace's", workspaceCover, map[string]bool{"u_viewer": true, "u_other": false}},
		{"a trashed note's", inTrash, map[string]bool{"u_owner": true, "u_editor": false}},
	} {
		for user, want := range c.readable {
			what := c.what + " for " + user
			got := checkAssets(t, h, user, []string{c.id})
			if len(got) != 1 || got[0]["assetId"] != c.id || got[0]["readable"] != want {
				t.Fatalf("%s: check = %v, want readable %v", what, got, want)
			}
			rec := doReq(t, h, http.MethodGet, "/api/editor-assets/"+c.id+"/resolve", user, nil)
			if !want {
				expectStatus(t, rec, http.StatusNotFound, what)
				if len(got[0]) != 2 {
					t.Fatalf("%s: an unreadable entry = %v", what, got[0])
				}
				continue
			}
			expectStatus(t, rec, http.StatusOK, what)
			var resolved map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &resolved); err != nil {
				t.Fatal(err)
			}
			entry := got[0]
			if entry["url"] == "" || entry["expiresAt"] == nil || resolved["expiresAt"] == nil {
				t.Fatalf("%s: check %v, resolve %v", what, entry, resolved)
			}
			// The same answer, its link's expiry signed afresh.
			delete(entry, "readable")
			delete(entry, "expiresAt")
			delete(resolved, "expiresAt")
			if !maps.Equal(entry, resolved) {
				t.Fatalf("%s: check %v, resolve %v", what, entry, resolved)
			}
		}
	}

	// A mixed batch keeps the request's order and answers each id once.
	missing := "asset_missing_" + suffix
	got := checkAssets(t, h, "u_viewer", []string{bankCover, material, missing, copied, material, trashed, workspaceCover, bankCover})
	var ids []string
	var readable []bool
	for _, entry := range got {
		ids = append(ids, entry["assetId"].(string))
		readable = append(readable, entry["readable"].(bool))
	}
	if !slices.Equal(ids, []string{bankCover, material, missing, copied, trashed, workspaceCover}) ||
		!slices.Equal(readable, []bool{false, true, false, true, false, true}) {
		t.Fatalf("mixed batch = %v", got)
	}

	// 1 to 200 distinct ids, counted after duplicates go.
	many := make([]string, 0, 200)
	for i := range 200 {
		many = append(many, fmt.Sprintf("asset_none_%d", i))
	}
	if got := checkAssets(t, h, "u_owner", append(many, many[0])); len(got) != 200 {
		t.Fatalf("200 distinct ids answered %d", len(got))
	}
	for _, ids := range [][]string{{}, append(many, "asset_none_200")} {
		rec := doReq(t, h, http.MethodPost, "/api/editor-assets/check", "u_owner", map[string]any{"ids": ids})
		expectStatus(t, rec, http.StatusBadRequest, fmt.Sprintf("a check of %d ids", len(ids)))
	}
}

// Signed-out visitors read a standalone link quiz through its signed token; a
// forged token or a private quiz is indistinguishable from a missing one.
func TestShareHTTPAnonymousMaterials(t *testing.T) {
	h := openShareHTTP(t)
	link := store.ShareToken(nil, "qz_e2e_link")
	for _, tc := range []struct {
		path   string
		status int
	}{
		{"/api/public/quizzes/" + link, 200},
		{"/api/public/quizzes/" + store.ShareToken(nil, "qz_e2e_private"), 404},
		{"/api/public/quizzes/" + link[:len(link)-1] + "x", 404},
		{"/api/public/quizzes/qz_e2e_link", 404},
		{"/api/public/flashcards/" + link, 404},
		{"/api/public/flashcards/" + store.ShareToken(nil, "dk_e2e_link"), 200},
	} {
		rec := doReq(t, h, http.MethodGet, tc.path, "", nil)
		if rec.Code != tc.status {
			t.Fatalf("%s → %d body=%s, want %d", tc.path, rec.Code, rec.Body.String(), tc.status)
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s Cache-Control = %q", tc.path, rec.Header().Get("Cache-Control"))
		}
	}
}
