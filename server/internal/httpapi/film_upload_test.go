package httpapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// A film is stored as uploaded and ready at once, with no ingest job; one
// whose structure does not hold is refused before anything is stored.
func TestFilmUploadsAreCheckedAndStoredReady(t *testing.T) {
	bucket := blob.NewServedMemory()
	th := openThumbnailHarnessWith(t, bucket)
	ws := uploadWorkspace(t, th)
	film, err := os.ReadFile("../cmvfile/testdata/drawn.cmv")
	if err != nil {
		t.Fatal(err)
	}
	const octet = "application/octet-stream"

	cut := film[:len(film)-1]
	rec := postUpload(t, th.h, sourceUploads(ws), "u_owner", sourceMeta("cut.cmv", octet, len(cut)), octet, cut)
	expectStatus(t, rec, http.StatusBadRequest, "upload a cut film")
	if code := errorCode(t, rec); code != "invalid_film" {
		t.Fatalf("cut film refused as %q", code)
	}

	meta := sourceMeta("circle.cmv", octet, len(film))
	display := store.FilmDisplay{Transparent: true, HideControls: true}
	meta["filmDisplay"] = display
	rec = postUpload(t, th.h, sourceUploads(ws), "u_owner", meta, octet, film)
	expectStatus(t, rec, http.StatusCreated, "upload a film")
	var file store.File
	if err := json.Unmarshal(rec.Body.Bytes(), &file); err != nil {
		t.Fatal(err)
	}
	if file.Kind != "film" || file.Status != "ready" || file.FilmDisplay == nil || *file.FilmDisplay != display {
		t.Fatalf("film stored as %+v", file)
	}
	path := "/api/files/" + file.ID
	display.HideControls = false
	rec = sendJSON(t, th.h, http.MethodPatch, path, "u_owner", map[string]any{"filmDisplay": display})
	expectStatus(t, rec, http.StatusOK, "change film display")
	rec = sendJSON(t, th.h, http.MethodGet, path, "u_owner", nil)
	expectStatus(t, rec, http.StatusOK, "read film display")
	var read store.File
	if err := json.Unmarshal(rec.Body.Bytes(), &read); err != nil || read.FilmDisplay == nil || *read.FilmDisplay != display {
		t.Fatalf("film settings read: %s (%v)", rec.Body, err)
	}
}

func TestSharedNoteFilms(t *testing.T) {
	ctx := t.Context()
	th := openThumbnailHarnessWith(t, blob.NewServedMemory())
	film, err := os.ReadFile("../cmvfile/testdata/drawn.cmv")
	if err != nil {
		t.Fatal(err)
	}
	upload := func(user string) string {
		const octet = "application/octet-stream"
		meta := sourceMeta("circle.cmv", octet, len(film))
		meta["filmDisplay"] = store.FilmDisplay{Transparent: true}
		rec := postUpload(t, th.h, sourceUploads(userWorkspace(t, th, user)), user, meta, octet, film)
		expectStatus(t, rec, http.StatusCreated, "upload a film")
		var file store.File
		if err := json.Unmarshal(rec.Body.Bytes(), &file); err != nil {
			t.Fatal(err)
		}
		return file.ID
	}
	own, other := upload("u_owner"), upload("u_other")
	value := []map[string]any{}
	for _, id := range []string{own, other} {
		value = append(value, map[string]any{"id": "block_" + id, "type": "film", "fileId": id, "children": []any{map[string]any{"text": ""}}})
	}
	content, err := materialdoc.Marshal(materialdoc.Envelope{SchemaVersion: materialdoc.SchemaVersion, Value: value})
	if err != nil {
		t.Fatal(err)
	}
	note, err := th.st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", Kind: "note", Title: "Films", Content: content})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = th.st.Pool().Exec(context.Background(), "DELETE FROM materials WHERE id=$1", note.ID) })
	token := store.ShareToken(nil, note.ID)
	read := func(id string, status int) []byte {
		t.Helper()
		rec := doReq(t, th.h, http.MethodGet, "/api/public/notes/"+token+"/films/"+id, "", nil)
		expectStatus(t, rec, status, "read shared film")
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("film link could be cached")
		}
		return rec.Body.Bytes()
	}
	read(own, http.StatusNotFound)
	if _, err := th.st.UpdateStandaloneMaterialPrivacy(ctx, "u_owner", note.ID, "", store.PrivacyLink); err != nil {
		t.Fatal(err)
	}
	raw := read(own, http.StatusOK)
	var link struct {
		URL         string
		FilmDisplay store.FilmDisplay
	}
	if err := json.Unmarshal(raw, &link); err != nil || link.URL == "" || !link.FilmDisplay.Transparent {
		t.Fatalf("film link: %s (%v)", raw, err)
	}
	read(other, http.StatusNotFound)
	if _, err := th.st.Pool().Exec(ctx, "UPDATE files SET trashed_at=now(), trash_episode_id='test', purge_after=now()+interval '1 day' WHERE id=$1", own); err != nil {
		t.Fatal(err)
	}
	read(own, http.StatusNotFound)
	if _, err := th.st.Pool().Exec(ctx, "UPDATE files SET trashed_at=NULL, trash_episode_id=NULL, purge_after=NULL WHERE id=$1", own); err != nil {
		t.Fatal(err)
	}
	content = noteTestContent(t, "# No films")
	if _, err := th.st.UpdateMaterial(ctx, note.ID, store.MaterialPatch{Content: &content, UpdatedBy: "u_owner"}); err != nil {
		t.Fatal(err)
	}
	read(own, http.StatusNotFound)
}
