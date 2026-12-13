package httpapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

// A bank question's images go up through the bank's question-uploads route
// (Epo 2026-12-08) and its boards through its question-boards route, as
// board JSON (Epo 2026-12-12): each waits in the trash, its maker still opens
// it, and the question's Save makes it the question's own under the same id.
// A stranger opens none, and audio is refused.
func TestBankQuestionUploads(t *testing.T) {
	h, st, mem := openInternalHTTPWithBlob(t)
	ctx := context.Background()
	bank, err := st.CreateItemBank(ctx, "u_owner", fmt.Sprintf("Drawn bank %d", time.Now().UnixNano()), "", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM item_banks WHERE id=$1`, bank.ID) })
	base := "/api/item-banks/" + bank.ID + "/question-uploads"

	finish := func(name, contentType string, body []byte) string {
		t.Helper()
		meta := map[string]any{"name": name, "sizeBytes": len(body), "contentType": contentType, "purpose": "image"}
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
	const board = `{"blocks":{"page":{"sys:flavour":"affine:page"}}}`
	rec := doReq(t, h, http.MethodPost, "/api/item-banks/"+bank.ID+"/question-boards", "u_owner",
		map[string]any{"board": json.RawMessage(board)})
	var stored struct{ AssetID string }
	if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &stored) != nil {
		t.Fatalf("storing the board = %d %s", rec.Code, rec.Body.String())
	}
	boardID := stored.AssetID
	imageID := finish("canvas.png", "image/png", testPNG(200))
	checked := doReq(t, h, http.MethodPost, "/api/editor-assets/check", "u_owner",
		map[string]any{"ids": []string{boardID, imageID}})
	var batch struct {
		Assets []struct {
			Readable                bool
			Purpose, URL, ExpiresAt string
		}
	}
	if checked.Code != http.StatusOK || json.Unmarshal(checked.Body.Bytes(), &batch) != nil || len(batch.Assets) != 2 ||
		!batch.Assets[0].Readable || batch.Assets[0].Purpose != "board" || batch.Assets[0].URL != "" || batch.Assets[0].ExpiresAt != "" ||
		!batch.Assets[1].Readable || batch.Assets[1].URL == "" {
		t.Fatalf("board access and picture link = %d %s", checked.Code, checked.Body.String())
	}

	if rec := doReq(t, h, http.MethodGet, "/api/editor-assets/"+imageID+"/resolve", "u_owner", nil); rec.Code != http.StatusOK {
		t.Fatalf("the uploader resolves the picture before Save = %d %s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodGet, "/api/editor-assets/"+boardID+"/board", "u_owner", nil); rec.Code != http.StatusOK ||
		strings.TrimSpace(rec.Body.String()) != board {
		t.Fatalf("its maker reads the board before Save = %d %s", rec.Code, rec.Body.String())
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
	rec = doReq(t, h, http.MethodPost, "/api/item-banks/"+bank.ID+"/questions", "u_owner", map[string]any{"question": question, "tags": []string{}})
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
	if rec := doReq(t, h, http.MethodGet, "/api/editor-assets/"+boardID+"/board", "u_other", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("a stranger reads the board = %d %s", rec.Code, rec.Body.String())
	}
	audio := map[string]any{"name": "clip.mp3", "sizeBytes": 200, "contentType": "audio/mpeg", "purpose": "audio"}
	if rec, _ := createUpload(t, h, base, "u_owner", audio); rec.Code != http.StatusBadRequest {
		t.Fatalf("audio for a bank question = %d %s", rec.Code, rec.Body.String())
	}
}
