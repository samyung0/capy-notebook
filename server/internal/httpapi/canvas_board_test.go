package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/httpapi"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/store"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

// boardSidecar stands in for the collaboration server's /internal/boards
// routes (todo-canvas-mcp.md §6.4): it keeps each body it was sent and answers
// with answer's status and body.
type boardSidecar struct {
	mu     sync.Mutex
	sent   []map[string]any
	paths  []string
	status int
	answer any
	// read, when set, answers /internal/boards/read with 200 instead.
	read any
}

func (b *boardSidecar) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	b.mu.Lock()
	b.sent, b.paths = append(b.sent, body), append(b.paths, r.URL.Path)
	status, answer := b.status, b.answer
	if b.read != nil && r.URL.Path == "/internal/boards/read" {
		status, answer = http.StatusOK, b.read
	}
	b.mu.Unlock()
	if r.Header.Get("X-Collaboration-Secret") != "collab-test-secret" {
		status = http.StatusUnauthorized
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(answer)
}

func (b *boardSidecar) reply(status int, answer any) {
	b.mu.Lock()
	b.status, b.answer, b.sent, b.paths = status, answer, nil, nil
	b.mu.Unlock()
}

// answerReads has /internal/boards/read answer read with 200 (nil: as the
// rest).
func (b *boardSidecar) answerReads(read any) {
	b.mu.Lock()
	b.read = read
	b.mu.Unlock()
}

// mcpReq is doReq as MCP's tools send it: in process, as userID
// (auth.WithDispatchedUser), with no credentials of its own.
func mcpReq(t *testing.T, h http.Handler, method, path, userID string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rdr = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, rdr)
	req.Header.Set("Content-Type", "application/json")
	req = req.WithContext(auth.WithDispatchedUser(req.Context(), userID))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func openCanvasBoardHTTP(t *testing.T) (http.Handler, *store.Store, *boardSidecar) {
	t.Helper()
	st, err := store.New(context.Background(), testdb.URL(t))
	if err != nil {
		t.Fatalf("db: %v", err)
	}
	t.Cleanup(st.Close)
	board := &boardSidecar{status: http.StatusOK, answer: map[string]any{}}
	sidecar := httptest.NewServer(board)
	t.Cleanup(sidecar.Close)
	st.ConfigureCollaboration(sidecar.URL, "collab-test-secret")
	return httpapi.New(st, blob.NewServedMemory(), nil, nil, "docling", httpapi.Config{
		AuthDisabled: true, E2EAuth: true, E2ESecret: "e2e-test-secret",
		E2EUserIDs:          []string{"u_owner", "u_editor", "u_viewer", "u_other"},
		CollaborationSecret: "collab-test-secret",
	}), st, board
}

// A canvas's board reads as the canvas opens (§6.5), for MCP's tools alone: a
// browser's request is not found. Its creator reads a private one, and once
// it is shared a member does; anyone else is not found before the
// collaboration server is asked. The read names the actor and the canvas and
// passes the page (from, budget), the record or state asked for; a record
// the board lacks is collab's not_found, and a live room not answering its
// unavailable_target, both 409 with the code; a page past the end is a 422.
func TestCanvasRecordsReadAsTheCanvasOpens(t *testing.T) {
	h, st, board := openCanvasBoardHTTP(t)
	canvas := makeCanvas(t, h, st, "u_editor", "ws_e2e_private", false)
	path := "/api/canvases/" + canvas.ID + "/records"
	records := map[string]any{"version": "v1", "bounds": map[string]any{"x": 0, "y": 0, "w": 120, "h": 60}, "count": 3,
		"records": []any{map[string]any{"id": "e1", "type": "shape", "seen": "abc", "shapeType": "rect"}}, "next": 2}
	board.reply(http.StatusOK, records)

	expectStatus(t, doReq(t, h, http.MethodGet, path, "u_editor", nil), http.StatusNotFound, "the creator's browser")
	expectStatus(t, mcpReq(t, h, http.MethodGet, path, "u_viewer", nil), http.StatusNotFound, "a member reading a private canvas")
	if len(board.sent) != 0 {
		t.Fatalf("the collaboration server was asked: %v", board.sent)
	}
	rec := mcpReq(t, h, http.MethodGet, path+"?from=1&budget=36000", "u_editor", nil)
	var read store.CanvasBoard
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &read) != nil || read.Version != "v1" ||
		read.Count != 3 || len(read.Records) != 1 || read.Bounds == nil || read.Bounds.W != 120 || read.Next == nil || *read.Next != 2 {
		t.Fatalf("the creator's read → %d %s", rec.Code, rec.Body)
	}
	if len(board.paths) != 1 || board.paths[0] != "/internal/boards/read" || board.sent[0]["actor_user_id"] != "u_editor" ||
		board.sent[0]["material_id"] != canvas.ID || board.sent[0]["from"] != float64(1) ||
		board.sent[0]["budget"] != float64(36000) || board.sent[0]["state"] != nil || board.sent[0]["id"] != nil {
		t.Fatalf("sent %v %v", board.paths, board.sent)
	}
	board.reply(http.StatusConflict, map[string]any{"code": "not_found", "message": "no record e9 on the board",
		"details": map[string]any{"id": "e9"}})
	rec = mcpReq(t, h, http.MethodGet, path+"?record=e9", "u_editor", nil)
	expectCode(t, rec, http.StatusConflict, "not_found", "a record the board lacks")
	if board.sent[0]["id"] != "e9" {
		t.Fatalf("sent %v", board.sent)
	}
	board.reply(http.StatusConflict, map[string]any{"code": "unavailable_target", "message": "the canvas's live copy did not answer in time"})
	expectCode(t, mcpReq(t, h, http.MethodGet, path, "u_editor", nil), http.StatusConflict, "unavailable_target", "a live room not answering")
	board.reply(http.StatusBadRequest, map[string]any{"code": "invalid_input", "message": "from is past the board's 3 records"})
	expectStatus(t, mcpReq(t, h, http.MethodGet, path+"?from=9", "u_editor", nil), http.StatusUnprocessableEntity, "a page past the end")

	rec = doReq(t, h, http.MethodPatch, "/api/canvases/"+canvas.ID, "u_editor", map[string]any{"shared": true})
	expectStatus(t, rec, http.StatusOK, "sharing the canvas")
	board.reply(http.StatusOK, map[string]any{"version": "v1", "state": "AAA="})
	rec = mcpReq(t, h, http.MethodGet, path+"?state=true", "u_viewer", nil)
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &read) != nil || read.State != "AAA=" ||
		board.sent[0]["state"] != true || board.sent[0]["actor_user_id"] != "u_viewer" {
		t.Fatalf("a member's state read → %d %s, sent %v", rec.Code, rec.Body, board.sent)
	}
	expectStatus(t, mcpReq(t, h, http.MethodGet, path, "u_other", nil), http.StatusNotFound, "a stranger reading a shared canvas")
}

// An edit (§6.3, §6.5), from MCP's tools alone, reaches the collaboration
// server with the caller as actor and an operation keyed by the caller's
// request id and hashed over the ops as sent; a material card, added or
// replacing a record, is named after its quiz and its kind filled in.
func TestCanvasEditsCarryTheirOperationAndFillCards(t *testing.T) {
	h, st, board := openCanvasBoardHTTP(t)
	canvas := makeCanvas(t, h, st, "u_editor", "ws_e2e_private", true)
	quiz := makeCardQuiz(t, st, "u_owner", "ws_e2e_private", "Cells quiz")
	board.reply(http.StatusOK, map[string]any{"version": "v2",
		"records": []any{map[string]any{"id": "e1", "type": "material", "seen": "s1"}}, "removed": []any{}})
	path := "/api/canvases/" + canvas.ID + "/edit"

	ops := []map[string]any{{"op": "add", "record": map[string]any{
		"type": "material", "x": 0, "y": 0, "w": 200, "h": 120, "materialId": quiz.ID}},
		{"op": "replace", "id": "e2", "seen": "s2", "record": map[string]any{"type": "material", "materialId": quiz.ID}}}
	body := map[string]any{"requestId": "mcall_000000000000000000000001", "ops": ops}
	expectStatus(t, doReq(t, h, http.MethodPost, path, "u_owner", body), http.StatusNotFound, "an owner's browser")
	sentHash, err := store.RequestHash(ops)
	if err != nil {
		t.Fatal(err)
	}
	rec := mcpReq(t, h, http.MethodPost, path, "u_owner", body)
	var edit store.CanvasBoardEdit
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &edit) != nil || edit.Version != "v2" ||
		len(edit.Records) != 1 || edit.Records[0].Seen != "s1" {
		t.Fatalf("an owner's edit of a shared canvas → %d %s", rec.Code, rec.Body)
	}
	sent := board.sent[0]
	op, _ := sent["operation"].(map[string]any)
	added := sent["ops"].([]any)[0].(map[string]any)["record"].(map[string]any)
	replacing := sent["ops"].([]any)[1].(map[string]any)["record"].(map[string]any)
	if board.paths[0] != "/internal/boards/edit" || sent["actor_user_id"] != "u_owner" || sent["material_id"] != canvas.ID ||
		op["id"] != store.RequestOperationID("u_owner", "mcall_000000000000000000000001") || op["request_hash"] != sentHash ||
		added["kind"] != "quiz" || added["title"] != "Cells quiz" || replacing["kind"] != "quiz" || replacing["title"] != "Cells quiz" {
		t.Fatalf("sent %s %v", board.paths[0], sent)
	}
}

// Go refuses what the canvas's cards and images may not hold before the
// collaboration server sees it (§6.5): a viewer's edit, a card of a quiz out of
// the canvas's workspace or of nothing the caller opens, a kind changed apart
// from its material, and an image that is not the canvas's own. A stale seen
// comes back as collab's code with the records now.
func TestCanvasEditsRefuseWhatTheCanvasCannotHold(t *testing.T) {
	h, st, board := openCanvasBoardHTTP(t)
	ctx := context.Background()
	canvas := makeCanvas(t, h, st, "u_editor", "ws_e2e_private", true)
	elsewhere := makeCardQuiz(t, st, "u_editor", "", "My own quiz")
	if _, err := st.Pool().Exec(ctx, `INSERT INTO editor_assets
		(id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ('ea_canvas_own', $1, 'u_editor', 'u_editor', 'tri.png', 'image', 'editor-assets/ea_canvas_own',
		'image/png', 10, 'ready', now())`, canvas.ID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(ctx, `DELETE FROM editor_assets WHERE id='ea_canvas_own'`) })
	path := "/api/canvases/" + canvas.ID + "/edit"
	edit := func(user string, ops ...map[string]any) *httptest.ResponseRecorder {
		return mcpReq(t, h, http.MethodPost, path, user, map[string]any{"requestId": "r1", "ops": ops})
	}
	board.reply(http.StatusOK, map[string]any{"version": "v2", "records": []any{}, "removed": []any{}})

	expectCode(t, edit("u_viewer", map[string]any{"op": "remove", "id": "e1", "seen": "s"}), http.StatusForbidden,
		"permission_denied", "a viewer's edit")
	for name, op := range map[string]map[string]any{
		"a card of a quiz outside the canvas's workspace": {"op": "add", "record": map[string]any{
			"type": "material", "materialId": elsewhere.ID}},
		"a card of nothing the caller opens": {"op": "edit", "id": "e1", "seen": "s",
			"set": map[string]any{"materialId": "mat_nothing"}},
		"another canvas's image": {"op": "add", "record": map[string]any{"type": "image", "asset": "ea_elsewhere"}},
		"another image in a note card": {"op": "add", "record": map[string]any{"type": "note",
			"blocks": []any{map[string]any{"type": "image", "asset": "ea_elsewhere"}}}},
	} {
		expectCode(t, edit("u_editor", op), http.StatusUnprocessableEntity, "invalid_input", name)
	}
	if len(board.sent) != 0 {
		t.Fatalf("the collaboration server was asked: %v", board.sent)
	}
	rec := edit("u_editor", map[string]any{"op": "add", "record": map[string]any{"type": "note",
		"blocks": []any{map[string]any{"type": "image", "asset": "ea_canvas_own"}}}})
	expectStatus(t, rec, http.StatusOK, "the canvas's own image in a note card")

	// A material card's title and kind follow its material: the card is
	// known from an earlier op of the call, or read from the board.
	quiz := makeCardQuiz(t, st, "u_editor", "ws_e2e_private", "Cells quiz")
	board.reply(http.StatusOK, map[string]any{"version": "v2", "records": []any{}, "removed": []any{}})
	expectCode(t, edit("u_editor",
		map[string]any{"op": "add", "record": map[string]any{"id": "c2", "type": "material", "materialId": quiz.ID}},
		map[string]any{"op": "edit", "id": "c2", "seen": "s", "set": map[string]any{"kind": "flashcards"}}),
		http.StatusUnprocessableEntity, "invalid_input", "a new card's kind apart from its material")
	board.answerReads(map[string]any{"version": "v2", "records": []any{map[string]any{"id": "c1", "type": "material", "seen": "s"}}})
	expectCode(t, edit("u_editor", map[string]any{"op": "edit", "id": "c1", "seen": "s", "set": map[string]any{"title": "Mine"}}),
		http.StatusUnprocessableEntity, "invalid_input", "a card's title apart from its material")
	if len(board.paths) != 1 || board.paths[0] != "/internal/boards/read" || board.sent[0]["id"] != "c1" {
		t.Fatalf("sent %v %v", board.paths, board.sent)
	}
	board.answerReads(map[string]any{"version": "v2", "records": []any{map[string]any{"id": "g1", "type": "group", "seen": "s"}}})
	expectStatus(t, edit("u_editor", map[string]any{"op": "edit", "id": "g1", "seen": "s", "set": map[string]any{"title": "Parts"}}),
		http.StatusOK, "a group's title")
	board.answerReads(nil)

	board.reply(http.StatusConflict, map[string]any{"code": "stale", "message": "e1 changed since it was read",
		"details": map[string]any{"records": []any{map[string]any{"id": "e1", "type": "shape", "seen": "s2"}}}})
	rec = edit("u_editor", map[string]any{"op": "remove", "id": "e1", "seen": "s1"})
	var refused struct {
		Detail string `json:"detail"`
		Errors []struct {
			Message string `json:"message"`
			Value   struct {
				Records []map[string]any `json:"records"`
			} `json:"value"`
		} `json:"errors"`
	}
	if rec.Code != http.StatusConflict || json.Unmarshal(rec.Body.Bytes(), &refused) != nil || len(refused.Errors) != 1 ||
		refused.Errors[0].Message != "stale" || refused.Detail != "e1 changed since it was read" ||
		len(refused.Errors[0].Value.Records) != 1 || refused.Errors[0].Value.Records[0]["seen"] != "s2" {
		t.Fatalf("a stale edit → %d %s", rec.Code, rec.Body)
	}
}

// MCP's list_files lists canvases with everything else (§6.5): with canvases,
// the items list holds the caller's own canvases and, with scope all, the ones
// shared with its workspaces, never another member's private one; without it,
// as the Files page asks, none.
func TestItemsListCanvasesOnlyWhenAsked(t *testing.T) {
	h, st, _ := openCanvasBoardHTTP(t)
	mine := makeCanvas(t, h, st, "u_viewer", "", false)
	shared := makeCanvas(t, h, st, "u_editor", "ws_e2e_private", true)
	private := makeCanvas(t, h, st, "u_editor", "ws_e2e_private", false)
	listed := func(query string) map[string]string {
		t.Helper()
		rec := doReq(t, h, http.MethodGet, "/api/items?kind=canvas&limit=100"+query, "u_viewer", nil)
		var page store.ItemPage
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &page) != nil {
			t.Fatalf("items%s → %d %s", query, rec.Code, rec.Body)
		}
		out := map[string]string{}
		for _, item := range page.Items {
			if item.Material != nil {
				out[item.Material.ID] = string(item.Material.Kind) + "@" + item.Material.WorkspaceID
			}
		}
		return out
	}
	if got := listed(""); got[mine.ID] != "" || got[shared.ID] != "" {
		t.Fatalf("the Files page's list holds canvases: %v", got)
	}
	if got := listed("&canvases=true"); got[mine.ID] != "canvas@" || got[shared.ID] != "" || got[private.ID] != "" {
		t.Fatalf("owned canvases = %v", got)
	}
	got := listed("&canvases=true&scope=all")
	if got[mine.ID] != "canvas@" || got[shared.ID] != "canvas@ws_e2e_private" || got[private.ID] != "" {
		t.Fatalf("all canvases = %v", got)
	}
}

// makeCardQuiz makes a quiz of user's in workspaceID ("" for none).
func makeCardQuiz(t *testing.T, st *store.Store, user, workspaceID, title string) store.Material {
	t.Helper()
	content, err := materialdoc.QuizDocument(json.RawMessage(`[{"id":"q1","stem":[],"parts":[{"id":"q1:part:1",`+
		`"blocks":[{"type":"text","text":"Q?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],`+
		`"layout":"paper","labels":"letters"}]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := st.CreateMaterial(context.Background(), store.Material{
		CreatedBy: user, WorkspaceID: workspaceID, Kind: "quiz", Title: title, Content: content,
	})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, st, quiz.ID)
	return quiz
}

// expectCode checks a huma refusal's status and code.
func expectCode(t *testing.T, rec *httptest.ResponseRecorder, status int, code, what string) {
	t.Helper()
	var body struct {
		Errors []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	if rec.Code != status || json.Unmarshal(rec.Body.Bytes(), &body) != nil || len(body.Errors) == 0 || body.Errors[0].Message != code {
		t.Errorf("%s → %d %s, want %d %s", what, rec.Code, rec.Body, status, code)
	}
}

func TestCanvasCopyReadsLiveStateAndOnlyItsOwnPictures(t *testing.T) {
	h, st, board := openCanvasBoardHTTP(t)
	src := makeCanvas(t, h, st, "u_editor", "ws_e2e_private", true)
	other := makeCanvas(t, h, st, "u_editor", "ws_e2e_private", false)
	png := testPNG(108)
	meta := map[string]any{"name": "diagram.png", "purpose": "image", "sizeBytes": len(png), "contentType": "image/png"}
	for _, id := range []string{src.ID, other.ID} {
		rec := postUpload(t, h, "/api/materials/"+id+"/editor-assets/uploads", "u_editor", meta, "image/png", png)
		expectStatus(t, rec, http.StatusCreated, "adding an image")
	}
	path := "/api/canvases/" + src.ID + "/snapshot"
	board.reply(http.StatusOK, map[string]any{"version": "v5", "state": "AAA="})
	expectStatus(t, doReq(t, h, http.MethodGet, path, "u_other", nil), http.StatusNotFound, "a nonmember")
	expectStatus(t, doReq(t, h, http.MethodGet, "/api/canvases/"+other.ID+"/snapshot", "u_viewer", nil), http.StatusNotFound, "another member's private board")
	rec := doReq(t, h, http.MethodGet, path, "u_viewer", nil)
	var snapshot struct {
		State  string   `json:"state"`
		Images []string `json:"ownImageAssetIds"`
	}
	images, err := st.CanvasImageAssets(context.Background(), src.ID)
	if err != nil || len(images) != 1 || rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &snapshot) != nil ||
		snapshot.State != "AAA=" || len(snapshot.Images) != 1 || snapshot.Images[0] != images[0] {
		t.Fatalf("viewer snapshot %d %s, source pictures %v, err %v", rec.Code, rec.Body, images, err)
	}
	if len(board.sent) != 1 || board.paths[0] != "/internal/boards/read" || board.sent[0]["actor_user_id"] != "u_viewer" ||
		board.sent[0]["material_id"] != src.ID || board.sent[0]["state"] != true {
		t.Fatalf("sent %v %v", board.paths, board.sent)
	}
	board.reply(http.StatusConflict, map[string]any{"code": "not_found", "message": "access lost"})
	expectStatus(t, doReq(t, h, http.MethodGet, path, "u_viewer", nil), http.StatusNotFound, "access lost at the room")
	board.reply(http.StatusConflict, map[string]any{"code": "unavailable_target", "message": "room busy"})
	expectCode(t, doReq(t, h, http.MethodGet, path, "u_viewer", nil), http.StatusConflict, "unavailable_target", "a busy room")
	expectStatus(t, doReq(t, h, http.MethodDelete, "/api/materials/"+src.ID, "u_editor", nil), http.StatusNoContent, "trashing a canvas")
	expectStatus(t, doReq(t, h, http.MethodGet, path, "u_editor", nil), http.StatusNotFound, "a trashed source")
}

func TestCanvasCopyPagesAcrossReadableWorkspaces(t *testing.T) {
	h, st, _ := openCanvasBoardHTTP(t)
	mine := makeCanvas(t, h, st, "u_viewer", "", false)
	shared := makeCanvas(t, h, st, "u_editor", "ws_e2e_private", true)
	makeCanvas(t, h, st, "u_editor", "ws_e2e_private", false)
	page := func(user, cursor string) store.CanvasPage {
		t.Helper()
		rec := doReq(t, h, http.MethodGet, "/api/canvases?includeShared=true&limit=1&cursor="+cursor, user, nil)
		var out store.CanvasPage
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &out) != nil {
			t.Fatalf("picker %d %s", rec.Code, rec.Body)
		}
		return out
	}
	first := page("u_viewer", "")
	if len(first.Items) != 1 || first.Items[0].ID != mine.ID || first.NextCursor == "" {
		t.Fatalf("first page %+v", first)
	}
	second := page("u_viewer", first.NextCursor)
	if len(second.Items) != 1 || second.Items[0].ID != shared.ID || second.NextCursor != "" {
		t.Fatalf("second page %+v", second)
	}
	if other := page("u_other", ""); len(other.Items) != 0 {
		t.Fatalf("non-member page %+v", other)
	}
}

func TestNewCanvasChecksBeforeCreation(t *testing.T) {
	h, st, board := openCanvasBoardHTTP(t)
	board.reply(http.StatusOK, map[string]any{"valid": true})
	body := map[string]any{"ops": []any{map[string]any{"op": "add", "record": map[string]any{"type": "text", "text": "Figure 2"}}}}
	rec := mcpReq(t, h, http.MethodPost, "/api/canvases/check", "u_editor", body)
	expectStatus(t, rec, http.StatusOK, "valid initial records")
	if len(board.paths) != 1 || board.paths[0] != "/internal/boards/check" {
		t.Fatalf("unexpected preflight %v", board.paths)
	}
	board.reply(http.StatusConflict, map[string]any{"code": "invalid_input", "message": "data.key is empty"})
	rec = mcpReq(t, h, http.MethodPost, "/api/canvases/check", "u_editor", body)
	expectCode(t, rec, http.StatusConflict, "invalid_input", "invalid initial records")

	// Go's own gates answer before collab is asked: a workspace the caller is
	// not in, an op other than add, an image before the canvas exists and a
	// card of a quiz outside the canvas's workspace.
	board.paths = nil
	check := func(user, workspace string, op map[string]any) *httptest.ResponseRecorder {
		return mcpReq(t, h, http.MethodPost, "/api/canvases/check", user,
			map[string]any{"workspaceId": workspace, "ops": []any{op}})
	}
	text := map[string]any{"op": "add", "record": map[string]any{"type": "text", "text": "Figure 2"}}
	expectStatus(t, check("u_other", "ws_e2e_private", text), http.StatusNotFound, "a workspace the caller is not in")
	elsewhere := makeCardQuiz(t, st, "u_editor", "", "My own quiz")
	for name, op := range map[string]map[string]any{
		"an edit":      {"op": "edit", "id": "e1", "seen": "s", "set": map[string]any{"x": 1}},
		"an image":     {"op": "add", "record": map[string]any{"type": "image", "asset": "ea_canvas_own"}},
		"a note image": {"op": "add", "record": map[string]any{"type": "note", "blocks": []any{map[string]any{"type": "image", "asset": "ea_canvas_own"}}}},
		"a card of a quiz outside the workspace": {"op": "add", "record": map[string]any{
			"type": "material", "materialId": elsewhere.ID}},
	} {
		expectCode(t, check("u_editor", "ws_e2e_private", op), http.StatusUnprocessableEntity, "invalid_input", name)
	}
	if len(board.paths) != 0 {
		t.Fatalf("the collaboration server was asked: %v", board.paths)
	}
}
