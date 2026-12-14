package httpapi_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

func TestNoteFontMetadata(t *testing.T) {
	h, st := openInternalHTTP(t)
	ctx := t.Context()
	note, err := st.CreateMaterial(ctx, store.Material{CreatedBy: "u_owner", Kind: store.MaterialNote, Title: "Reading font", Content: noteTestContent(t, "A note.")})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, st, note.ID)
	if _, err := st.UpdateStandaloneMaterialPrivacy(ctx, "u_owner", note.ID, "", store.PrivacyLink); err != nil {
		t.Fatal(err)
	}
	path := "/api/materials/" + note.ID
	patch := func(id, font string, status int) {
		t.Helper()
		rec := doAsUser(t, h, http.MethodPatch, "/api/materials/"+id+"/metadata", "u_owner", map[string]string{"noteFont": font})
		if rec.Code != status {
			t.Fatalf("patch %s = %d %s", font, rec.Code, rec.Body.String())
		}
	}
	read := func(url, user, font string) {
		t.Helper()
		rec := doReq(t, h, http.MethodGet, url, user, nil)
		var got struct {
			NoteFont string `json:"noteFont"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.NoteFont != font {
			t.Fatalf("want %q on %s, got %d %s", font, url, rec.Code, rec.Body.String())
		}
	}
	read(path, "u_owner", "")
	patch(note.ID, "unknown", http.StatusUnprocessableEntity)
	for _, font := range []string{"system", "fustat", "gsf"} {
		patch(note.ID, font, http.StatusOK)
		read(path+"?noContent=true", "u_owner", font)
		read("/api/public/notes/"+store.ShareToken(nil, note.ID), "", font)
	}
	stored, err := st.GetMaterial(ctx, note.ID)
	if err != nil || stored.Content != note.Content || stored.Revision != note.Revision {
		t.Fatalf("font edits changed the document: %+v %v", stored, err)
	}
	cards, err := st.CreateFlashcardSet(ctx, "u_owner", "Other material", "", "")
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, st, cards.ID)
	patch(cards.ID, "system", http.StatusBadRequest)
}
