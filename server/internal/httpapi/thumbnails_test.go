package httpapi_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/httpapi"
	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/store"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

// thumbnailURLs collects id -> thumbnailUrl from every object in a JSON body.
func thumbnailURLs(t *testing.T, body []byte) map[string]string {
	t.Helper()
	var value any
	if err := json.Unmarshal(body, &value); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	out := map[string]string{}
	var walk func(any)
	walk = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			if url, ok := v["thumbnailUrl"].(string); ok {
				id, _ := v["id"].(string)
				out[id] = url
			}
			for _, child := range v {
				walk(child)
			}
		case []any:
			for _, child := range v {
				walk(child)
			}
		}
	}
	walk(value)
	return out
}

// TestListThumbnailsFollowReadAccess is the thumbnail access rule (security
// regression: human authorization-permissions-lifecycles 2026-10-11, a
// thumbnail's presigned URL follows the item's read access). Lists sign only
// rows their access-scoped queries return, so no list hands a caller a link to
// a file it cannot read, and shared and public listings sign shared files only.
func TestListThumbnailsFollowReadAccess(t *testing.T) {
	h := openShareHTTP(t)
	ctx := context.Background()
	st, err := store.New(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	pool := st.Pool()

	type seeded struct{ id, key string }
	seed := func(ws string, trashed bool) seeded {
		t.Helper()
		id := "f_thumb_" + strings.TrimPrefix(ws, "ws_e2e_")
		if trashed {
			id += "_trashed"
		}
		row := seeded{id: id, key: "thumbs/" + id + "/0123abcd.webp"}
		_, err := pool.Exec(ctx, `INSERT INTO files
			(id, workspace_id, user_id, name, kind, size_bytes, status, thumbnail_key,
			 trashed_at, trash_episode_id, purge_after)
			VALUES ($1,$2,'u_owner',$1 || '.pdf','pdf',1,'ready',$3,
			 CASE WHEN $4 THEN now() END, CASE WHEN $4 THEN 'ep_' || $1 END,
			 CASE WHEN $4 THEN now() + interval '30 days' END)`,
			row.id, ws, row.key, trashed)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_, _ = pool.Exec(context.Background(), `DELETE FROM files WHERE id=$1`, row.id)
		})
		return row
	}
	private := seed("ws_e2e_private", false)
	link := seed("ws_e2e_link", false)
	public := seed("ws_e2e_public", false)
	trashed := seed("ws_e2e_private", true)

	get := func(user, path string, status int) map[string]string {
		t.Helper()
		rec := doReq(t, h, http.MethodGet, path, user, nil)
		if rec.Code != status {
			t.Fatalf("%s %s = %d %s", user, path, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), private.key) && user == "u_other" {
			t.Fatalf("%s %s leaked the private thumbnail key", user, path)
		}
		if status != http.StatusOK {
			return nil
		}
		return thumbnailURLs(t, rec.Body.Bytes())
	}
	want := func(urls map[string]string, rows ...seeded) {
		t.Helper()
		for _, row := range rows {
			if urls[row.id] != "memory://"+row.key {
				t.Errorf("%s thumbnailUrl = %q, want its signed key", row.id, urls[row.id])
			}
		}
	}
	none := func(urls map[string]string, rows ...seeded) {
		t.Helper()
		for _, row := range rows {
			if url, ok := urls[row.id]; ok {
				t.Errorf("%s got thumbnailUrl %q without read access", row.id, url)
			}
		}
	}

	// A signed-in stranger reads the link and public workspaces only.
	// The empty viewer's recent grid follows the same workspace read rule.
	for _, list := range []string{"files", "recent"} {
		get("u_other", "/api/workspaces/ws_e2e_private/"+list, http.StatusNotFound)
		want(get("u_other", "/api/workspaces/ws_e2e_link/"+list, http.StatusOK), link)
		want(get("u_other", "/api/workspaces/ws_e2e_public/"+list, http.StatusOK), public)
	}
	none(get("u_owner", "/api/workspaces/ws_e2e_private/recent", http.StatusOK), trashed)
	// Opening a shared workspace adds nothing to the caller's own lists.
	for _, path := range []string{"/api/files", "/api/files?scope=member", "/api/trash"} {
		none(get("u_other", path, http.StatusOK), private, link, public, trashed)
	}

	// A member viewer reads the private workspace; trash stays the owner's.
	want(get("u_viewer", "/api/workspaces/ws_e2e_private/files", http.StatusOK), private)
	want(get("u_viewer", "/api/workspaces/ws_e2e_private/recent", http.StatusOK), private)
	want(get("u_viewer", "/api/files?scope=member", http.StatusOK), private)
	none(get("u_viewer", "/api/trash", http.StatusOK), trashed)

	want(get("u_owner", "/api/files?limit=100", http.StatusOK), private, link, public)
	want(get("u_owner", "/api/trash", http.StatusOK), trashed)

	// The upload panel's ingest poll names its files: only those, and only
	// those the caller's lists hold.
	byID := "/api/files?scope=all&id=" + private.id + "," + link.id
	polled := get("u_owner", byID, http.StatusOK)
	want(polled, private, link)
	none(polled, public)
	// Only films also supply the still on a live, single-file read.
	path := "/api/files/" + private.id
	none(get("u_viewer", path, http.StatusOK), private)
	if _, err := pool.Exec(ctx, `UPDATE files SET kind='film', name='drawing.cmv' WHERE id=$1`, private.id); err != nil {
		t.Fatal(err)
	}
	want(get("u_viewer", path, http.StatusOK), private)
	get("u_other", path, http.StatusNotFound)
	none(get("u_other", byID, http.StatusOK), private, link)
}

// TestCloneCopiesThumbnails (security regression: review 1 S1): a thumbnail
// key names its file, and the file id leads to the file's workspace, so no
// clone shares the source key, the owner's own included (a link workspace
// cloned into a public one). Each gets a copy under its own file id after the
// clone commits, or nothing when the copy fails.
func TestCloneCopiesThumbnails(t *testing.T) {
	ctx := context.Background()
	st, err := store.New(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	reg, err := models.New(ctx, st.Pool())
	if err != nil {
		t.Fatal(err)
	}
	st.SetModelRegistry(reg)
	bucket := blob.NewMemory()
	h := httpapi.New(st, bucket, nil, nil, "docling", httpapi.Config{
		AuthDisabled: true, E2EAuth: true, E2ESecret: "e2e-test-secret",
		E2EUserIDs:    []string{"u_owner", "u_editor", "u_viewer", "u_other"},
		ModelRegistry: reg,
	})
	pool := st.Pool()
	source, err := st.CreateWorkspace(ctx, "u_owner", store.WorkspaceCreate{Name: "Thumbnail clone source", Tags: []store.TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DELETE FROM workspaces WHERE id=$1`, source.ID) })
	if _, err := pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1, 'u_editor', 'editor')`, source.ID); err != nil {
		t.Fatal(err)
	}
	seed := func(id string, stored bool) string {
		t.Helper()
		key := "thumbs/" + id + "/0123abcd.webp"
		if _, err := pool.Exec(ctx, `INSERT INTO files
			(id, workspace_id, user_id, name, kind, size_bytes, status, thumbnail_key)
			VALUES ($1,$2,'u_owner',$1 || '.pdf','pdf',1,'ready',$3)`, id, source.ID, key); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DELETE FROM files WHERE id=$1`, id) })
		if stored {
			if _, _, err := bucket.Put(key, strings.NewReader("webp")); err != nil {
				t.Fatal(err)
			}
		}
		return key
	}
	sourceKey := seed("f_thumb_clone_src", true)
	seed("f_thumb_clone_gone", false)

	clone := func(user string) string {
		t.Helper()
		rec := doReq(t, h, http.MethodPost, "/api/workspaces/"+source.ID+"/clone", user, map[string]any{"name": "Clone"})
		if rec.Code != http.StatusCreated {
			t.Fatalf("%s clone = %d %s", user, rec.Code, rec.Body.String())
		}
		var body struct {
			Workspace struct{ ID string } `json:"workspace"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_, _ = pool.Exec(context.Background(), `DELETE FROM workspaces WHERE id=$1`, body.Workspace.ID)
		})
		return body.Workspace.ID
	}
	keyOf := func(workspaceID, name string) string {
		t.Helper()
		var key string
		if err := pool.QueryRow(ctx, `SELECT COALESCE(thumbnail_key, '') FROM files
			WHERE workspace_id=$1 AND name=$2`, workspaceID, name).Scan(&key); err != nil {
			t.Fatal(err)
		}
		return key
	}

	for _, user := range []string{"u_editor", "u_owner"} {
		cloned := clone(user)
		copied := keyOf(cloned, "f_thumb_clone_src.pdf")
		if copied == "" || copied == sourceKey || strings.Contains(copied, "f_thumb_clone_src") ||
			!strings.HasSuffix(copied, "/0123abcd.webp") {
			t.Fatalf("%s clone key = %q, want a copy under the clone's own file id", user, copied)
		}
		if _, err := bucket.Head(ctx, copied); err != nil {
			t.Fatalf("%s copied object %s: %v", user, copied, err)
		}
		if gone := keyOf(cloned, "f_thumb_clone_gone.pdf"); gone != "" {
			t.Fatalf("%s: a failed copy left key %q", user, gone)
		}
	}
}

// A bank question's film (Epo 2026-12-22) opens by its own file id for whoever
// reads the bank and for nobody else, showing a thumbnail copied under that id;
// an edit that keeps the film keeps its file.
func TestBankQuestionFilmRoutes(t *testing.T) {
	ctx := context.Background()
	st, err := store.New(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	reg, err := models.New(ctx, st.Pool())
	if err != nil {
		t.Fatal(err)
	}
	st.SetModelRegistry(reg)
	bucket := blob.NewMemory()
	h := httpapi.New(st, bucket, nil, nil, "docling", httpapi.Config{
		AuthDisabled: true, E2EAuth: true, E2ESecret: "e2e-test-secret",
		E2EUserIDs:    []string{"u_owner", "u_other"},
		ModelRegistry: reg,
	})
	const film = "f_bank_film_src"
	for _, key := range []string{"films/" + film, "thumbs/" + film + "/0123abcd.webp"} {
		if _, _, err := bucket.Put(key, strings.NewReader("film")); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.Pool().Exec(ctx, `INSERT INTO files
		(id, user_id, name, kind, size_bytes, status, blob_path, thumbnail_key)
		VALUES ($1,'u_owner','wave.cmv','film',4,'ready','films/'||$1,'thumbs/'||$1||'/0123abcd.webp')`, film); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM files WHERE id=$1`, film) })
	call := func(method, path, user string, body any, want int, out any) {
		t.Helper()
		rec := doReq(t, h, method, path, user, body)
		if rec.Code != want {
			t.Fatalf("%s %s as %s = %d %s", method, path, user, rec.Code, rec.Body.String())
		}
		if out != nil {
			if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
				t.Fatal(err)
			}
		}
	}
	var bank struct{ ID string }
	call(http.MethodPost, "/api/item-banks", "u_owner", map[string]any{"name": "Films " + rand.Text(), "description": ""}, http.StatusCreated, &bank)
	t.Cleanup(func() { doReq(t, h, http.MethodDelete, "/api/item-banks/"+bank.ID, "u_owner", nil) })
	type written struct {
		ID       string
		Question struct{ Stem []struct{ FileID string } }
	}
	question := func(id string) map[string]any {
		return map[string]any{"tags": []string{}, "question": map[string]any{
			"id": "q1", "stem": []any{map[string]any{"type": "film", "fileId": id}}, "layout": "paper", "labels": "letters",
			"parts": []map[string]any{{"id": "p1", "blocks": []map[string]any{{"type": "text", "text": "What moves?"}},
				"answer": map[string]any{"type": "short", "accepted": []string{"the wave"}}, "marks": 1, "solution": []any{}}},
		}}
	}
	var made, kept written
	call(http.MethodPost, "/api/item-banks/"+bank.ID+"/questions", "u_owner", question(film), http.StatusCreated, &made)
	own := made.Question.Stem[0].FileID
	var file struct{ ThumbnailURL string }
	call(http.MethodGet, "/api/files/"+own, "u_owner", nil, http.StatusOK, &file)
	if own == film || !strings.Contains(file.ThumbnailURL, "thumbs/"+own+"/0123abcd.webp") {
		t.Fatalf("film %s shows %q", own, file.ThumbnailURL)
	}
	call(http.MethodGet, "/api/files/"+own+"/links", "u_owner", nil, http.StatusOK, nil)
	for _, path := range []string{"", "/links"} {
		call(http.MethodGet, "/api/files/"+own+path, "u_other", nil, http.StatusNotFound, nil)
	}
	call(http.MethodPut, "/api/item-banks/"+bank.ID+"/questions/"+made.ID, "u_owner", question(own), http.StatusOK, &kept)
	if kept.Question.Stem[0].FileID != own {
		t.Fatalf("the edit moved the film to %s", kept.Question.Stem[0].FileID)
	}
	// The bank's editors draw its still, readers do not (Epo 2026-12-23).
	capture := func(user string, want int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/api/files/"+own+"/thumbnail", bytes.NewReader(webpCapture))
		req.Header.Set("Content-Type", "image/webp")
		req.Header.Set(auth.HeaderE2EUserID, user)
		req.Header.Set(auth.HeaderE2ESecret, "e2e-test-secret")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		expectStatus(t, rec, want, user+"'s still")
	}
	capture("u_other", http.StatusNotFound)
	capture("u_owner", http.StatusNoContent)
	call(http.MethodGet, "/api/files/"+own, "u_owner", nil, http.StatusOK, &file)
	if strings.Contains(file.ThumbnailURL, "0123abcd") {
		t.Fatalf("the still stays %q", file.ThumbnailURL)
	}
	// Nobody manages it as a file, its payer included, who deletes it from
	// their Files page as a bank's picture (Epo 2026-12-23).
	call(http.MethodDelete, "/api/files/"+own, "u_owner", nil, http.StatusNotFound, nil)
	call(http.MethodDelete, "/api/editor-assets/"+own, "u_other", nil, http.StatusNotFound, nil)
	call(http.MethodDelete, "/api/editor-assets/"+own, "u_owner", nil, http.StatusNoContent, nil)
	call(http.MethodGet, "/api/files/"+own, "u_owner", nil, http.StatusNotFound, nil)
}
