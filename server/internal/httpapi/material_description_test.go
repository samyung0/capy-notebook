package httpapi_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

func TestSharedMaterialDescription(t *testing.T) {
	h, st := openInternalHTTP(t)
	note, err := st.CreateMaterial(t.Context(), store.Material{CreatedBy: "u_owner", Kind: store.MaterialNote, Title: "Details", Content: noteTestContent(t, "A note.")})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, st, note.ID)
	if _, err := st.UpdateStandaloneMaterialPrivacy(t.Context(), "u_owner", note.ID, "", store.PrivacyLink); err != nil {
		t.Fatal(err)
	}
	path := "/api/materials/" + note.ID
	patch := func(description string, status int) {
		rec := doAsUser(t, h, http.MethodPatch, path+"/metadata", "u_owner", map[string]any{"description": description, "tags": []map[string]string{{"value": "Biology"}}})
		expectStatus(t, rec, status, "description")
	}
	patch(strings.Repeat("学", 501), 422)
	for _, description := range []string{strings.Repeat("学", 500), ""} {
		patch(description, 200)
		rec := doReq(t, h, http.MethodGet, "/api/public/notes/"+store.ShareToken(nil, note.ID), "", nil)
		var got store.AnonymousNote
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.Description != description || len(got.Tags) != 1 || got.Tags[0] != "Biology" {
			t.Fatalf("anonymous metadata: %d %s", rec.Code, rec.Body.String())
		}
		rec = doReq(t, h, http.MethodGet, path+"?noContent=true", "u_owner", nil)
		var own struct {
			Description string
			Revision    int64
		}
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &own) != nil || own.Description != description || own.Revision != note.Revision {
			t.Fatalf("owner metadata: %d %s", rec.Code, rec.Body.String())
		}
	}
}
