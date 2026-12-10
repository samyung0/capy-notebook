package httpapi_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// A bank question's images and boards go up through the bank's
// question-uploads route (Epo 2026-12-08): a finished upload waits in the
// trash, its uploader still resolves it, and the question's Save makes it
// the question's own under the same id. A stranger opens none, and audio is
// refused.
func TestBankQuestionUploads(t *testing.T) {
	h, st, mem := openInternalHTTPWithBlob(t)
	ctx := context.Background()
	// A bank question's picture is checked with the canvas renderer's
	// decoders (collab's /internal/pictures/check), which draws this one.
	collab := &boardSidecar{status: http.StatusOK, answer: map[string]any{}}
	sidecar := httptest.NewServer(collab)
	t.Cleanup(sidecar.Close)
	st.ConfigureCollaboration(sidecar.URL, "collab-test-secret")
	bank, err := st.CreateItemBank(ctx, "u_owner", fmt.Sprintf("Drawn bank %d", time.Now().UnixNano()), "", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM item_banks WHERE id=$1`, bank.ID) })
	base := "/api/item-banks/" + bank.ID + "/question-uploads"

	finish := func(name, contentType string, body []byte) string {
		t.Helper()
		meta := map[string]any{"name": name, "sizeBytes": len(body), "contentType": contentType, "purpose": map[string]string{
			"application/gzip": "board", "image/png": "image",
		}[contentType]}
		rec, start := createUpload(t, h, base, "u_owner", meta)
		expectStatus(t, rec, http.StatusCreated, "opening "+name)
		putMemory(t, mem, start, contentType, body)
		rec = completeUpload(t, h, base, "u_owner", start.UploadID)
		expectStatus(t, rec, http.StatusCreated, "finishing "+name)
		var asset struct{ AssetID string }
		if err := json.Unmarshal(rec.Body.Bytes(), &asset); err != nil || asset.AssetID == "" {
			t.Fatalf("%s answered %s", name, rec.Body.String())
		}
		return asset.AssetID
	}
	var packed bytes.Buffer
	zw := gzip.NewWriter(&packed)
	_, _ = zw.Write([]byte("a board"))
	_ = zw.Close()
	boardID := finish("canvas.ydoc.gz", "application/gzip", packed.Bytes())
	imageID := finish("canvas.png", "image/png", testPNG(200))

	if rec := doReq(t, h, http.MethodGet, "/api/editor-assets/"+imageID+"/resolve", "u_owner", nil); rec.Code != http.StatusOK {
		t.Fatalf("the uploader resolves the picture before Save = %d %s", rec.Code, rec.Body.String())
	}

	question := map[string]any{
		"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters",
		"parts": []map[string]any{{
			"id": "p1",
			"blocks": []map[string]any{
				{"type": "text", "text": "Complete the Punnett square."},
				{"type": "canvas", "board": boardID, "image": imageID},
			},
			"answer": map[string]any{"type": "canvas"}, "marks": 1, "solution": []any{},
			"markscheme": []map[string]any{{"marks": 1, "text": "The four boxes filled in."}},
		}},
	}
	rec := doReq(t, h, http.MethodPost, "/api/item-banks/"+bank.ID+"/questions", "u_owner", map[string]any{"question": question, "tags": []string{}})
	if rec.Code != http.StatusCreated {
		t.Fatalf("save the question = %d %s", rec.Code, rec.Body.String())
	}
	var saved struct {
		ID       string
		Question struct {
			Parts []struct {
				Blocks []map[string]any `json:"blocks"`
			} `json:"parts"`
		} `json:"question"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &saved); err != nil || len(saved.Question.Parts) != 1 {
		t.Fatalf("saved %s", rec.Body.String())
	}
	if canvas := saved.Question.Parts[0].Blocks[1]; canvas["board"] != boardID || canvas["image"] != imageID {
		t.Fatalf("the canvas names %v, not the uploads %s and %s", canvas, boardID, imageID)
	}
	var owned int
	if err := st.Pool().QueryRow(ctx, `SELECT count(*) FROM editor_assets
		WHERE id = ANY($1) AND bank_question_id=$2 AND trashed_at IS NULL`,
		[]string{boardID, imageID}, saved.ID).Scan(&owned); err != nil || owned != 2 {
		t.Fatalf("the question owns %d of its uploads (err %v)", owned, err)
	}

	meta := map[string]any{"name": "canvas.png", "sizeBytes": 200, "contentType": "image/png", "purpose": "image"}
	if rec, _ := createUpload(t, h, base, "u_other", meta); rec.Code != http.StatusNotFound && rec.Code != http.StatusForbidden {
		t.Fatalf("a stranger uploads = %d %s", rec.Code, rec.Body.String())
	}
	audio := map[string]any{"name": "clip.mp3", "sizeBytes": 200, "contentType": "audio/mpeg", "purpose": "audio"}
	if rec, _ := createUpload(t, h, base, "u_owner", audio); rec.Code != http.StatusBadRequest {
		t.Fatalf("audio for a bank question = %d %s", rec.Code, rec.Body.String())
	}
}
