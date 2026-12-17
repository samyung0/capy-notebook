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
		rec = completeUpload(t, h, uploads, "u_editor", start.UploadID)
		expectStatus(t, rec, 201, "complete")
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
