package httpapi_test

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/blob"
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
