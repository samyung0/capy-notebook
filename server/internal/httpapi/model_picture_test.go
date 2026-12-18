package httpapi_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

const modelData = `{"data":"ATOM      1  N   GLY A   1       1.000   2.000   3.000  1.00 20.00           N","pose":[0,0,0,0,0,0,0,1]}`

func modelUpload(still []byte, payload string) []byte {
	raw := append(bytes.Clone(still), fmt.Sprintf("%-256s", payload)...)
	return append(binary.BigEndian.AppendUint32(raw, 256), "CAPY3D01"...)
}

func TestModelPictureUploadAndCopy(t *testing.T) {
	h, st, mem := openInternalHTTPWithBlob(t)
	ctx := context.Background()
	note, err := st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", WorkspaceID: "ws_e2e_private", Kind: "note", Title: "Models", Content: noteTestContent(t, "")})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, st, note.ID)
	still := testPNG(108)
	uploads := "/api/materials/" + note.ID + "/editor-assets/uploads"
	upload := func(model string) string {
		raw := modelUpload(still, model)
		rec, start := createUpload(t, h, uploads, "u_editor", map[string]any{"name": "structure.model.png", "purpose": "image", "sizeBytes": len(raw), "contentType": "image/png", "model3d": true})
		expectStatus(t, rec, 201, "model upload")
		putMemory(t, mem, start, "image/png", raw)
		pending, err := st.GetEditorAssetUpload(ctx, start.UploadID)
		if err != nil {
			t.Fatal(err)
		}
		rec = completeUpload(t, h, uploads, "u_editor", start.UploadID)
		expectStatus(t, rec, 201, "complete")
		if _, _, ok := mem.Object(pending.ObjectPath); ok {
			t.Fatal("the combined upload stayed in incoming/")
		}
		var asset struct{ AssetID string }
		if err := json.Unmarshal(rec.Body.Bytes(), &asset); err != nil {
			t.Fatal(err)
		}
		stored, err := st.GetEditorAsset(ctx, asset.AssetID)
		if err != nil || stored.SizeBytes != int64(len(raw)) || !strings.HasPrefix(asset.AssetID, "asset_model_") {
			t.Fatalf("stored %+v %v", stored, err)
		}
		known, err := st.KnownObjectPaths(ctx, []string{stored.ObjectPath + ".json"})
		if err != nil || !known[stored.ObjectPath+".json"] {
			t.Fatal("orphaned model", err)
		}
		if raster, _, ok := mem.Object(stored.ObjectPath); !ok || !bytes.Equal(raster, still) {
			t.Fatal("wrong raster")
		}
		if content, _, ok := mem.Object(stored.ObjectPath + ".json"); !ok || strings.TrimSpace(string(content)) != modelData {
			t.Fatal("wrong model")
		}
		path := "/api/editor-assets/" + asset.AssetID + "/resolve?model=1"
		expectStatus(t, doReq(t, h, http.MethodGet, path, "u_other", nil), 404, "unrelated account")
		resolved := doReq(t, h, http.MethodGet, path, "u_editor", nil)
		expectStatus(t, resolved, 200, "resolve")
		if !strings.Contains(resolved.Body.String(), "modelUrl") {
			t.Fatal(resolved.Body.String())
		}
		return asset.AssetID
	}
	id := upload(modelData)
	upload(fmt.Sprintf(`{"assetId":%q}`, id))
	rec, early := createUpload(t, h, uploads, "u_editor", map[string]any{"name": "structure.model.png", "purpose": "image", "sizeBytes": 400, "contentType": "image/png", "model3d": true})
	expectStatus(t, rec, 201, "model upload")
	expectStatus(t, completeUpload(t, h, uploads, "u_editor", early.UploadID), 409, "complete before the bytes")
}

func TestSubmittedModelPictureSurvivesAnotherDone(t *testing.T) {
	h, st, _, mem := openGradingAPIWithBlob(t, "full")
	attempt := startDrawingAttempt(t, h, drawingAssignment(t, h, "ai_approve"), "u_viewer")
	path := "/api/assignment-attempts/" + attempt + "/drawings/draw-a"
	still := testPNG(108)
	save := func(payload string) string {
		done := drawingDone(t)
		done["pictures"] = []map[string]any{{"sourceId": "hashA", "data": modelUpload(still, payload)}}
		rec := doReq(t, h, http.MethodPut, path, "u_viewer", done)
		expectStatus(t, rec, 200, "Done")
		var saved struct{ ID string }
		if err := json.Unmarshal(rec.Body.Bytes(), &saved); err != nil {
			t.Fatal(err)
		}
		read := doReq(t, h, http.MethodGet, "/api/drawings/"+saved.ID, "u_viewer", nil)
		expectStatus(t, read, 200, "read drawing")
		if !strings.Contains(read.Body.String(), "modelUrl") {
			t.Fatal(read.Body.String())
		}
		pics, err := st.DrawingPictures(context.Background(), saved.ID)
		if err != nil || len(pics) != 1 {
			t.Fatalf("pictures %v %v", pics, err)
		}
		key := pics[0].Object.Key
		if raster, _, ok := mem.Object(key); !ok || !bytes.Equal(raster, still) {
			t.Fatal("wrong raster")
		}
		if content, _, ok := mem.Object(key + ".json"); !ok || strings.TrimSpace(string(content)) != modelData {
			t.Fatal("wrong model")
		}
		return saved.ID
	}
	id := save(modelData)
	save(fmt.Sprintf(`{"drawingId":%q,"sourceId":"hashA"}`, id))
}

// A board points to its question canvas's pictures (Epo 2026-12-10). A 3D one
// pasted onto the board again is copied by reference, as the board's own are.
func TestADrawingCopiesItsQuestionsModelPicture(t *testing.T) {
	h, st, _, mem := openGradingAPIWithBlob(t, "full")
	ctx := context.Background()
	assignment := drawingAssignment(t, h, "ai_approve")
	attempt := startDrawingAttempt(t, h, assignment, "u_viewer")
	var material string
	if err := st.Pool().QueryRow(ctx, `SELECT id FROM materials WHERE assignment_id=$1`, assignment).Scan(&material); err != nil {
		t.Fatal(err)
	}
	still, model := testPNG(108), fmt.Sprintf("%-256s", modelData)
	key := "editor-assets/" + material + "/teacher.model.png"
	for k, body := range map[string][]byte{key: still, key + ".json": []byte(model)} {
		if _, err := mem.PutObjectOnce(ctx, k, bytes.NewReader(body), "application/octet-stream", ""); err != nil {
			t.Fatal(err)
		}
	}
	asset := "asset_model_teacher_" + attempt
	if _, err := st.Pool().Exec(ctx, `INSERT INTO editor_assets
		(id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ($1,$2,'u_owner','u_owner','picture','image',$3,'image/png',$4,'ready',now())`,
		asset, material, key, len(still)+len(model)+12); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Pool().Exec(ctx, `UPDATE assignments SET questions =
		jsonb_set(questions, '{0,parts,0,blocks,1,pictures}', jsonb_build_object('hashQ', $2::text)) WHERE id=$1`,
		assignment, asset); err != nil {
		t.Fatal(err)
	}
	path := "/api/assignment-attempts/" + attempt + "/drawings/draw-a"
	rec := doReq(t, h, http.MethodPut, path, "u_viewer", drawingDone(t))
	expectStatus(t, rec, 200, "Done")
	var saved struct{ ID string }
	if err := json.Unmarshal(rec.Body.Bytes(), &saved); err != nil {
		t.Fatal(err)
	}
	done := drawingDone(t)
	done["pictures"] = []map[string]any{{"sourceId": "hashB", "data": modelUpload(still, fmt.Sprintf(`{"drawingId":%q,"sourceId":"hashQ"}`, saved.ID))}}
	expectStatus(t, doReq(t, h, http.MethodPut, path, "u_viewer", done), 200, "Done with the question's picture pasted")
	stale := drawingDone(t)
	stale["pictures"] = []map[string]any{{"sourceId": "hashC", "data": modelUpload(still, fmt.Sprintf(`{"drawingId":%q,"sourceId":"gone"}`, saved.ID))}}
	expectStatus(t, doReq(t, h, http.MethodPut, path, "u_viewer", stale), 404, "Done with a picture its source no longer holds")
	pics, err := st.DrawingPictures(ctx, saved.ID)
	if err != nil || len(pics) != 1 {
		t.Fatalf("pictures %v %v", pics, err)
	}
	if content, _, ok := mem.Object(pics[0].Object.Key + ".json"); !ok || string(content) != model {
		t.Fatal("wrong model")
	}
}
