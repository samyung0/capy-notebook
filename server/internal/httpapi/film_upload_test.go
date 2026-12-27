package httpapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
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
	stemmed := uploadFilm(t, th, "u_owner")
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
	// And its embedded quiz a fourth from a question's stem.
	quiz, err := th.st.CreateEmbeddedMaterial(ctx, "u_owner", note.ID, store.EmbeddedDraft{Kind: "quiz",
		Questions: json.RawMessage(`[{"id":"q1","stem":[{"type":"film","fileId":"` + stemmed + `"}],"parts":[{"id":"q1:part:1",` +
			`"blocks":[{"type":"text","text":"True?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],` +
			`"layout":"paper","labels":"letters"}]`)})
	if err != nil {
		t.Fatal(err)
	}
	value := []map[string]any{materialdoc.MaterialRefNode(set.ID, "flashcards"), materialdoc.MaterialRefNode(quiz.ID, "quiz")}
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
	read(stemmed, http.StatusOK)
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
	read(stemmed, http.StatusNotFound)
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

// A signed-in reader who may view a shared note or set, with no access to its
// films' files, plays the films it links through the item, under the
// signed-out checks (Epo 2026-12-18).
func TestSignedInReaderPlaysSharedFilms(t *testing.T) {
	ctx := t.Context()
	th := openThumbnailHarnessWith(t, blob.NewServedMemory())
	own, carded, unlinked, other := uploadFilm(t, th, "u_owner"), uploadFilm(t, th, "u_owner"), uploadFilm(t, th, "u_owner"), uploadFilm(t, th, "u_other")
	note, embedded := filmNote(t, th, "", carded, own, other)
	setCards, err := materialdoc.FlashcardsDocument([]materialdoc.Card{{ID: "c", Front: "Wave", Film: &materialdoc.CardFilm{FileID: own}}})
	if err != nil {
		t.Fatal(err)
	}
	set, err := th.st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", Kind: "flashcards", Title: "Waves", Content: setCards})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = th.st.Pool().Exec(context.Background(), "DELETE FROM materials WHERE id=$1", set.ID) })
	for _, id := range []string{note, set.ID} {
		if _, err := th.st.UpdateStandaloneMaterialPrivacy(ctx, "u_owner", id, "", store.PrivacyLink); err != nil {
			t.Fatal(err)
		}
		if _, err := th.st.RedeemShareToken(ctx, "u_viewer", store.ShareToken(nil, id)); err != nil {
			t.Fatal(err)
		}
	}
	read := func(user, material, film string, status int) {
		t.Helper()
		rec := sendJSON(t, th.h, http.MethodGet, "/api/materials/"+material+"/films/"+film, user, nil)
		expectStatus(t, rec, status, "read "+film+" through "+material)
		var link httpapi.AnonymousFilm
		if status == http.StatusOK && (json.Unmarshal(rec.Body.Bytes(), &link) != nil || link.URL == "" || rec.Header().Get("Cache-Control") != "no-store") {
			t.Fatalf("film link: %s", rec.Body)
		}
	}
	expectStatus(t, sendJSON(t, th.h, http.MethodGet, "/api/files/"+own, "u_viewer", nil), http.StatusNotFound, "the reader's own read of the film")
	read("u_viewer", note, own, http.StatusOK)
	read("u_viewer", note, carded, http.StatusOK)
	read("u_viewer", embedded, carded, http.StatusOK)
	// Through the embedded set, only its own cards' films.
	read("u_viewer", embedded, own, http.StatusNotFound)
	read("u_viewer", set.ID, own, http.StatusOK)
	read("u_viewer", note, other, http.StatusNotFound)
	read("u_viewer", note, unlinked, http.StatusNotFound)
	read("u_viewer", set.ID, carded, http.StatusNotFound)
	read("u_editor", note, own, http.StatusNotFound)

	if _, err := th.st.Pool().Exec(ctx, "UPDATE files SET trashed_at=now(), trash_episode_id='test', purge_after=now()+interval '1 day' WHERE id=$1", own); err != nil {
		t.Fatal(err)
	}
	read("u_viewer", set.ID, own, http.StatusNotFound)
	if _, err := th.st.Pool().Exec(ctx, "UPDATE files SET trashed_at=NULL, trash_episode_id=NULL, purge_after=NULL WHERE id=$1", own); err != nil {
		t.Fatal(err)
	}
	if _, err := th.st.UpdateStandaloneMaterialPrivacy(ctx, "u_owner", note, "", store.PrivacyPrivate); err != nil {
		t.Fatal(err)
	}
	read("u_viewer", note, own, http.StatusNotFound)
	read("u_viewer", embedded, carded, http.StatusNotFound)

	// A member plays a film hidden from members in a workspace note they can
	// open, or a set embedded in it, and never opens the film's own page (Epo
	// 2026-12-24).
	var ws string
	if err := th.st.Pool().QueryRow(ctx, "UPDATE files SET hidden=true WHERE id=$1 RETURNING workspace_id", unlinked).Scan(&ws); err != nil {
		t.Fatal(err)
	}
	if _, err := th.st.Pool().Exec(ctx, "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, 'u_viewer', 'viewer')", ws); err != nil {
		t.Fatal(err)
	}
	wsNote, wsSet := filmNote(t, th, ws, unlinked)
	read("u_viewer", wsNote, unlinked, http.StatusOK)
	read("u_viewer", wsSet, unlinked, http.StatusOK)
	expectStatus(t, sendJSON(t, th.h, http.MethodGet, "/api/files/"+unlinked, "u_viewer", nil), http.StatusNotFound, "the member's read of the hidden film's page")
	if _, err := th.st.Pool().Exec(ctx, "UPDATE materials SET hidden=true WHERE id=$1", wsNote); err != nil {
		t.Fatal(err)
	}
	read("u_viewer", wsNote, unlinked, http.StatusNotFound)

	// An item's editor links a film they manage before its save names it.
	link := func(user, material string, status int) {
		t.Helper()
		rec := sendJSON(t, th.h, http.MethodPost, "/api/materials/"+material+"/films", user, map[string]any{"fileIds": []string{carded}})
		expectStatus(t, rec, status, user+" links a film in "+material)
	}
	link("u_owner", set.ID, http.StatusNoContent)
	read("u_viewer", set.ID, carded, http.StatusOK)
	link("u_viewer", set.ID, http.StatusNotFound)
}

// filmNote makes a note of u_owner's, in ws or standalone when ws is "", with
// a film block for each of blocks and an embedded set whose card's back links
// carded, and returns the note's and the set's ids.
func filmNote(t *testing.T, th thumbnailHarness, ws, carded string, blocks ...string) (string, string) {
	t.Helper()
	ctx := t.Context()
	note, err := th.st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", WorkspaceID: ws, Kind: "note", Title: "Films", Content: noteTestContent(t, "# Films")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = th.st.Pool().Exec(context.Background(), "DELETE FROM materials WHERE id=$1 OR parent_material_id=$1", note.ID)
	})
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
	for _, id := range blocks {
		value = append(value, map[string]any{"id": "block_" + id, "type": "film", "fileId": id, "children": []any{map[string]any{"text": ""}}})
	}
	content, err := materialdoc.Marshal(materialdoc.Envelope{SchemaVersion: materialdoc.SchemaVersion, Value: value})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := th.st.UpdateMaterial(ctx, note.ID, store.MaterialPatch{Content: &content, UpdatedBy: "u_owner"}); err != nil {
		t.Fatal(err)
	}
	return note.ID, set.ID
}

func TestSharedQuizFilms(t *testing.T) {
	ctx := t.Context()
	th := openThumbnailHarnessWith(t, blob.NewServedMemory())
	own, other, unlinked := uploadFilm(t, th, "u_owner"), uploadFilm(t, th, "u_other"), uploadFilm(t, th, "u_owner")
	if _, err := th.st.Pool().Exec(ctx, "UPDATE files SET thumbnail_key='thumbs/' || id || '/first.webp' WHERE id=$1", own); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]bool{own: true, other: false} {
		if ok, err := th.st.CanLinkFilms(ctx, "u_owner", "", []string{id}); err != nil || ok != want {
			t.Fatalf("CanLinkFilms %s: %t %v", id, ok, err)
		}
	}
	content, err := materialdoc.QuizDocument(json.RawMessage(`[{"id":"q1","stem":[{"type":"film","fileId":"`+own+`"}],"parts":[{"id":"q1:part:1","blocks":[{"type":"text","text":"True?"},{"type":"film","fileId":"`+other+`"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := th.st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", Kind: "quiz", Title: "Waves", Content: content, Privacy: store.PrivacyLink})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = th.st.Pool().Exec(context.Background(), "DELETE FROM materials WHERE id=$1", quiz.ID) })
	token := store.ShareToken(nil, quiz.ID)
	raw := readSharedFilm(t, th, "/api/public/quizzes/"+token+"/films/"+own, http.StatusOK)
	var link httpapi.AnonymousFilm
	if err := json.Unmarshal(raw, &link); err != nil || link.URL == "" || link.ThumbnailURL == nil || *link.ThumbnailURL == "" {
		t.Fatalf("film link: %s (%v)", raw, err)
	}
	readSharedFilm(t, th, "/api/public/quizzes/"+token+"/films/"+unlinked, http.StatusNotFound)
	readSharedFilm(t, th, "/api/public/quizzes/"+token+"/films/"+other, http.StatusNotFound)
}

// A slide's film link resolves for a reader of the deck (Epo 2026-12-22,
// "Resolve through the copy"), and is refused to anyone else as the deck's
// own read is. A copy hidden from members answers the deck's editor, while a
// viewer gets the link ("Skip hidden copies").
func TestSlideFilmResolveNeedsTheDecksRead(t *testing.T) {
	th := openThumbnailHarness(t)
	th.file(t, "f_slide_resolve_deck", "ws_e2e_private", "deck.pptx", "slides")
	th.file(t, "f_slide_resolve_film", "ws_e2e_private", "wave.cmv", "film")
	th.file(t, "f_slide_resolve_copy", "ws_e2e_private", "away.cmv", "film")
	if _, err := th.st.Pool().Exec(t.Context(), `UPDATE files SET hidden=true, copied_from=ARRAY['f_slide_resolve_away']
		WHERE id='f_slide_resolve_copy'`); err != nil {
		t.Fatal(err)
	}
	resolve := func(user, link, want string) {
		t.Helper()
		rec := sendJSON(t, th.h, http.MethodGet, "/api/files/f_slide_resolve_deck/films/"+link, user, nil)
		expectStatus(t, rec, http.StatusOK, user+" resolves a slide film")
		var target struct{ FileID string }
		if err := json.Unmarshal(rec.Body.Bytes(), &target); err != nil || target.FileID != want {
			t.Fatalf("%s resolved %s (%v), want %s", user, rec.Body, err, want)
		}
	}
	resolve("u_editor", "f_slide_resolve_film", "f_slide_resolve_film")
	resolve("u_editor", "f_slide_resolve_away", "f_slide_resolve_copy")
	resolve("u_viewer", "f_slide_resolve_away", "f_slide_resolve_away")
	expectStatus(t, sendJSON(t, th.h, http.MethodGet, "/api/files/f_slide_resolve_deck/films/f_slide_resolve_film", "u_other", nil),
		http.StatusNotFound, "a stranger resolves a slide film")
}

// Every copy names the film it leaves out as over the copier's file limit
// (Epo 2026-12-23): a shared note's copy, Insert of a quiz into a note, Add to
// bank and a graded quiz made of a quiz.
func TestCopiesNameTheFilmTheyLeaveOut(t *testing.T) {
	ctx := t.Context()
	th := openThumbnailHarnessWith(t, blob.NewServedMemory())
	film, small := uploadFilm(t, th, "u_owner"), uploadFilm(t, th, "u_owner")
	var workspace string
	if err := th.st.Pool().QueryRow(ctx, "SELECT workspace_id FROM files WHERE id=$1", film).Scan(&workspace); err != nil {
		t.Fatal(err)
	}
	question := `{"id":"q1","stem":[{"type":"film","fileId":"` + film + `"},{"type":"film","fileId":"` + small + `"}],"parts":[{"id":"q1:part:1","blocks":[{"type":"text","text":"True?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}`
	content, err := materialdoc.QuizDocument(json.RawMessage("["+question+"]"), nil)
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := th.st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", WorkspaceID: workspace, Kind: "quiz", Title: "Waves", Content: content})
	if err != nil {
		t.Fatal(err)
	}
	// Copied by a member, who can play the films and does not manage them.
	if _, err := th.st.Pool().Exec(ctx, "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, 'u_viewer', 'viewer')", workspace); err != nil {
		t.Fatal(err)
	}
	note, err := th.st.CreateMaterial(ctx, store.Material{CreatedBy: "u_viewer", Kind: "note", Title: "Waves note", Content: noteTestContent(t, "# Waves")})
	if err != nil {
		t.Fatal(err)
	}
	_, _, limits, err := th.st.EditorAssetMaterial(ctx, note.ID, "u_viewer")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := th.st.Pool().Exec(ctx, "UPDATE files SET size_bytes=$2 WHERE id=$1", film, limits.SourceFileBytes+1); err != nil {
		t.Fatal(err)
	}
	bank, err := th.st.CreateItemBank(ctx, "u_viewer", "Waves bank", "", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = th.st.Pool().Exec(context.Background(), "DELETE FROM item_banks WHERE id=$1", bank.ID)
		_, _ = th.st.Pool().Exec(context.Background(), "DELETE FROM materials WHERE created_by IN ('u_owner', 'u_viewer') AND (title LIKE 'Waves%' OR parent_material_id=$1)", note.ID)
	})
	for path, body := range map[string]map[string]any{
		"/api/materials/" + quiz.ID + "/clone":    {"title": "Waves copy"},
		"/api/materials/" + note.ID + "/embedded": {"kind": "quiz", "sourceId": quiz.ID},
		"/api/item-banks/" + bank.ID + "/questions?copied=true": {
			"question": json.RawMessage(question), "tags": []string{}},
	} {
		rec := sendJSON(t, th.h, http.MethodPost, path, "u_viewer", body)
		expectStatus(t, rec, http.StatusCreated, path)
		var out struct {
			ID            string               `json:"id"`
			DroppedAssets []store.DroppedAsset `json:"droppedAssets"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.ID == "" {
			t.Fatalf("%s: %s (%v)", path, rec.Body.Bytes(), err)
		}
		if len(out.DroppedAssets) != 1 || out.DroppedAssets[0].AssetID != film || out.DroppedAssets[0].Name != "circle.cmv" || out.DroppedAssets[0].LimitBytes == 0 {
			t.Errorf("%s dropped %+v, want the film over the limit by name", path, out.DroppedAssets)
		}
	}
	// Saved rather than copied, the same question is refused.
	rec := sendJSON(t, th.h, http.MethodPost, "/api/item-banks/"+bank.ID+"/questions", "u_viewer",
		map[string]any{"question": json.RawMessage(question), "tags": []string{}})
	if rec.Code < 400 {
		t.Errorf("a save of a question with a film over the limit answered %d", rec.Code)
	}
	// Insert into a note whose workspace has no file left says which limit it
	// hit, not that storage ran out.
	full := userWorkspace(t, th, "u_viewer")
	if _, err := th.st.Pool().Exec(ctx, `INSERT INTO files
		(id,workspace_id,user_id,created_by,name,kind,size_bytes,status,parse_mode)
		SELECT 'f_full_' || n || $1,$1,'u_viewer','u_viewer','full-' || n || '.txt','txt',0,'ready','none'
		FROM generate_series(1,$2::int) AS n`, full, limits.FilesPerWorkspace); err != nil {
		t.Fatal(err)
	}
	fullNote, err := th.st.CreateMaterial(ctx, store.Material{CreatedBy: "u_viewer", WorkspaceID: full, Kind: "note", Title: "Waves full", Content: noteTestContent(t, "# Waves")})
	if err != nil {
		t.Fatal(err)
	}
	rec = sendJSON(t, th.h, http.MethodPost, "/api/materials/"+fullNote.ID+"/embedded", "u_viewer", map[string]any{"kind": "quiz", "sourceId": quiz.ID})
	expectStatus(t, rec, http.StatusForbidden, "insert into a full workspace")
	if !strings.Contains(rec.Body.String(), "files_limit_exceeded") {
		t.Errorf("insert into a full workspace: %s", rec.Body)
	}
}
