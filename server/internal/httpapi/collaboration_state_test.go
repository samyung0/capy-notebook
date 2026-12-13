package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/httpapi"
	"github.com/samyung0/capy-notebook/server/internal/store"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

// todo-collab-memory.md decision 5 B: a writer whose quiz or set room the
// collaboration server refused for memory reads its stored Yjs state, the
// base then the log's rows, with the room and version they are of, to edit
// on until the room loads; a quiz's keys too. Security regression: a viewer
// gets neither (the keys go to writers alone, as their token does), and a
// note, a set's keys or a quiz whose room never loaded has none.
func TestWritersReadAnItemsStoredState(t *testing.T) {
	ctx := context.Background()
	st, err := store.New(ctx, testdb.URL(t))
	if err != nil {
		t.Fatalf("db: %v", err)
	}
	t.Cleanup(st.Close)
	h := httpapi.New(st, blob.NewMemory(), nil, nil, "docling", httpapi.Config{
		AuthDisabled:        true,
		E2EAuth:             true,
		E2ESecret:           "e2e-test-secret",
		E2EUserIDs:          []string{"u_owner", "u_editor", "u_viewer", "u_other"},
		CollaborationSecret: "collab-test-secret",
	})
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := st.Pool().Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	read := func(user, path string) (int, string, int64, [][]byte) {
		t.Helper()
		rec := doReq(t, h, http.MethodGet, path, user, nil)
		var out struct {
			Room    string   `json:"room"`
			Version int64    `json:"version"`
			Updates [][]byte `json:"updates"`
		}
		if rec.Code == http.StatusOK {
			if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
				t.Fatalf("%s %s: %v", user, path, err)
			}
		}
		return rec.Code, out.Room, out.Version, out.Updates
	}
	const quiz = "/api/materials/qz_e2e_private/collaboration-state"

	if code, _, _, _ := read("u_editor", quiz); code != http.StatusNotFound {
		t.Fatalf("a quiz whose room never loaded = %d, want 404", code)
	}
	exec(`INSERT INTO material_yjs_documents (material_id, room_schema, state, stored_version) VALUES ('qz_e2e_private', 3, $1, 5)`, []byte("content base"))
	exec(`INSERT INTO material_yjs_updates (material_id, seq, update) VALUES ('qz_e2e_private', 4, $1), ('qz_e2e_private', 5, $2)`, []byte("row 4"), []byte("row 5"))
	exec(`INSERT INTO material_yjs_keys (material_id, state) VALUES ('qz_e2e_private', $1)`, []byte("keys base"))
	exec(`INSERT INTO material_yjs_key_updates (material_id, seq, update) VALUES ('qz_e2e_private', 5, $1)`, []byte("keys row 5"))
	t.Cleanup(func() {
		_, _ = st.Pool().Exec(context.Background(), `DELETE FROM material_yjs_documents WHERE material_id='qz_e2e_private'`)
	})

	code, room, version, updates := read("u_editor", quiz)
	if code != http.StatusOK || room != "material:qz_e2e_private:schema:3" || version != 5 ||
		!bytes.Equal(bytes.Join(updates, []byte("|")), []byte("content base|row 4|row 5")) {
		t.Fatalf("content = %d %q %d %q", code, room, version, updates)
	}
	code, room, version, updates = read("u_owner", quiz+"?document=keys")
	if code != http.StatusOK || room != "keys:qz_e2e_private:schema:3" || version != 5 ||
		!bytes.Equal(bytes.Join(updates, []byte("|")), []byte("keys base|keys row 5")) {
		t.Fatalf("keys = %d %q %d %q", code, room, version, updates)
	}
	for _, c := range []struct {
		user, path string
		status     int
	}{
		{"u_viewer", quiz, http.StatusForbidden},
		{"u_viewer", quiz + "?document=keys", http.StatusForbidden},
		{"u_other", quiz, http.StatusNotFound},
		{"u_editor", "/api/materials/note_e2e_private/collaboration-state", http.StatusNotFound},
		{"u_editor", "/api/materials/dk_e2e_private/collaboration-state?document=keys", http.StatusNotFound},
	} {
		if code, _, _, _ := read(c.user, c.path); code != c.status {
			t.Fatalf("%s %s = %d, want %d", c.user, c.path, code, c.status)
		}
	}
	// An editor narrowed to read (the owner's storage full) reads nothing.
	exec(`INSERT INTO user_storage_deltas (user_id, delta_bytes) VALUES ('u_owner', 1000000000000000)`)
	code, _, _, _ = read("u_editor", quiz)
	exec(`DELETE FROM user_storage_deltas WHERE user_id='u_owner' AND delta_bytes=1000000000000000`)
	if code != http.StatusForbidden {
		t.Fatalf("an editor of a full owner's quiz = %d, want 403", code)
	}
}
