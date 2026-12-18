package httpapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/httpapi"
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

// uploadFilm uploads the test film to a new workspace of user's and returns
// its file id.
func uploadFilm(t *testing.T, th thumbnailHarness, user string) string {
	t.Helper()
	film, err := os.ReadFile("../cmvfile/testdata/drawn.cmv")
	if err != nil {
		t.Fatal(err)
	}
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

// readSharedFilm reads a film through a share token's film route.
func readSharedFilm(t *testing.T, th thumbnailHarness, path string, status int) []byte {
	t.Helper()
	rec := doReq(t, th.h, http.MethodGet, path, "", nil)
	expectStatus(t, rec, status, "read shared film")
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("film link could be cached")
	}
	return rec.Body.Bytes()
}

func TestSharedNoteFilms(t *testing.T) {
	ctx := t.Context()
	th := openThumbnailHarnessWith(t, blob.NewServedMemory())
	own, other, carded := uploadFilm(t, th, "u_owner"), uploadFilm(t, th, "u_other"), uploadFilm(t, th, "u_owner")
	note, err := th.st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", Kind: "note", Title: "Films", Content: noteTestContent(t, "# Films")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = th.st.Pool().Exec(context.Background(), "DELETE FROM materials WHERE id=$1", note.ID) })
	// The note's embedded set links a third film from a card's back.
	set, err := th.st.CreateEmbeddedMaterial(ctx, "u_owner", note.ID, store.EmbeddedDraft{Kind: "flashcards", Cards: [][2]string{{"Wave", ""}}})
	if err != nil {
		t.Fatal(err)
	}
	cards, err := materialdoc.FlashcardsDocument([]materialdoc.Card{{ID: "c", Front: "Wave", BackFilm: &materialdoc.CardFilm{FileID: carded}}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := th.st.UpdateMaterial(ctx, set.ID, store.MaterialPatch{Content: &cards, UpdatedBy: "u_owner"}); err != nil {
		t.Fatal(err)
	}
	value := []map[string]any{materialdoc.MaterialRefNode(set.ID, "flashcards")}
	for _, id := range []string{own, other} {
		value = append(value, map[string]any{"id": "block_" + id, "type": "film", "fileId": id, "children": []any{map[string]any{"text": ""}}})
	}
	content, err := materialdoc.Marshal(materialdoc.Envelope{SchemaVersion: materialdoc.SchemaVersion, Value: value})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := th.st.UpdateMaterial(ctx, note.ID, store.MaterialPatch{Content: &content, UpdatedBy: "u_owner"}); err != nil {
		t.Fatal(err)
	}
	token := store.ShareToken(nil, note.ID)
	read := func(id string, status int) []byte {
		t.Helper()
		return readSharedFilm(t, th, "/api/public/notes/"+token+"/films/"+id, status)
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
	read(carded, http.StatusOK)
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
	read(carded, http.StatusNotFound)
}

// A shared set's visitor plays a film one of its cards links, owned by the
// set's owner, with the film's first frame for the card's still.
func TestSharedSetFilms(t *testing.T) {
	ctx := t.Context()
	th := openThumbnailHarnessWith(t, blob.NewServedMemory())
	own, other, unlinked := uploadFilm(t, th, "u_owner"), uploadFilm(t, th, "u_other"), uploadFilm(t, th, "u_owner")
	if _, err := th.st.Pool().Exec(ctx, "UPDATE files SET thumbnail_key='thumbs/' || id || '/first.webp' WHERE id=$1", own); err != nil {
		t.Fatal(err)
	}
	content, err := materialdoc.FlashcardsDocument([]materialdoc.Card{
		{ID: "c", Front: "Wave", Film: &materialdoc.CardFilm{FileID: own}},
		{ID: "d", BackFilm: &materialdoc.CardFilm{FileID: other}},
	})
	if err != nil {
		t.Fatal(err)
	}
	set, err := th.st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", Kind: "flashcards", Title: "Waves", Content: content, Privacy: store.PrivacyLink})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = th.st.Pool().Exec(context.Background(), "DELETE FROM materials WHERE id=$1", set.ID) })
	token := store.ShareToken(nil, set.ID)
	raw := readSharedFilm(t, th, "/api/public/flashcards/"+token+"/films/"+own, http.StatusOK)
	var link httpapi.AnonymousFilm
	if err := json.Unmarshal(raw, &link); err != nil || link.URL == "" || link.ThumbnailURL == nil || *link.ThumbnailURL == "" {
		t.Fatalf("film link: %s (%v)", raw, err)
	}
	readSharedFilm(t, th, "/api/public/flashcards/"+token+"/films/"+unlinked, http.StatusNotFound)
	readSharedFilm(t, th, "/api/public/flashcards/"+token+"/films/"+other, http.StatusNotFound)
}
