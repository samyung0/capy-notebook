package httpapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/getsentry/sentry-go"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

func TestInternalEditAppendsProvenance(t *testing.T) {
	h, st := openInternalHTTP(t)
	var sent struct {
		Provenance *store.Provenance `json:"provenance"`
	}
	authority := httptest.NewServer(withConverter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&sent); err != nil {
			t.Error(err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"operationId":"op","outcome":"succeeded","kind":"edit_document"}`))
	})))
	t.Cleanup(authority.Close)
	st.ConfigureCollaboration(authority.URL, "collab-test-secret")

	msgID := seedAssistantMessage(t, st, "u_editor", "ws_e2e_private")
	create := noteBody(msgID, "call_edit_prov_create", "Appended attribution", "# Regression\n\nA fitted line.")
	create["provenance"] = map[string]any{
		"books": []map[string]any{{
			"id": "ahss", "title": "Advanced High School Statistics",
			"license": "CC BY-SA 3.0", "excerptIds": []string{"e_1"}, "version": 2,
		}},
	}
	rec := doInternal(t, h, http.MethodPost, "/api/internal/materials", pipeSecret, create)
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	materialID := decodeReceipt(t, rec).Effect.Resource.ID
	cleanupMaterial(t, st, materialID)

	edit := map[string]any{
		"workspaceId": "ws_e2e_private", "userId": "u_editor",
		"assistantMessageId": msgID, "toolCallId": "call_edit_prov",
		"target":   map[string]any{"kind": "material", "id": materialID},
		"commands": []map[string]any{{"type": "insert_markdown", "after_block_id": nil, "markdown": "A second section."}},
		"provenance": map[string]any{"books": []map[string]any{{
			"id": "osp", "title": "OpenStax Prealgebra",
			"license": "CC BY-SA 4.0", "excerptIds": []string{"e_9"}, "version": 1,
		}}},
	}
	rec = doInternal(t, h, http.MethodPost, "/api/internal/documents/edit", pipeSecret, edit)
	if rec.Code != http.StatusOK {
		t.Fatalf("edit status = %d body=%s", rec.Code, rec.Body.String())
	}
	if sent.Provenance == nil || len(sent.Provenance.Books) != 2 ||
		sent.Provenance.Books[0].ID != "ahss" || sent.Provenance.Books[1].ID != "osp" {
		t.Fatalf("authority provenance = %+v, want both books credited", sent.Provenance)
	}
	if sent.Provenance.License != "CC BY-SA 4.0" {
		t.Fatalf("license = %q, want the newest version of the family", sent.Provenance.License)
	}

	// A second copyleft family refuses the edit; nothing reaches the authority.
	sent.Provenance = nil
	edit["toolCallId"] = "call_edit_prov_conflict"
	edit["provenance"] = map[string]any{"books": []map[string]any{{
		"id": "wiki", "title": "Wikibooks Statistics",
		"license": "GFDL 1.3", "excerptIds": []string{"e_5"}, "version": 1,
	}}}
	rec = doInternal(t, h, http.MethodPost, "/api/internal/documents/edit", pipeSecret, edit)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("conflicting family status = %d body=%s", rec.Code, rec.Body.String())
	}
	if sent.Provenance != nil {
		t.Fatalf("a refused edit reached the authority: %+v", sent.Provenance)
	}
}

// Epo 2026-12-11: all of an edit's markdown converts in one request to the
// collaboration service (one child, one slot wait, one deadline), 20 commands
// (the edit tool's most) as one; a refused source fails the edit with its
// own message.
func TestInternalEditConvertsAllItsMarkdownAtOnce(t *testing.T) {
	h, st := openInternalHTTP(t)
	var conversions atomic.Int64
	converter := withConverter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"operationId":"op","outcome":"succeeded","kind":"edit_document"}`))
	}))
	authority := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/markdown/convert" {
			conversions.Add(1)
		}
		converter.ServeHTTP(w, r)
	}))
	t.Cleanup(authority.Close)
	st.ConfigureCollaboration(authority.URL, "collab-test-secret")

	msgID := seedAssistantMessage(t, st, "u_editor", "ws_e2e_private")
	rec := doInternal(t, h, http.MethodPost, "/api/internal/materials", pipeSecret,
		noteBody(msgID, "call_edit_batch_create", "Twenty sections", "# Sections"))
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	materialID := decodeReceipt(t, rec).Effect.Resource.ID
	cleanupMaterial(t, st, materialID)

	commands := make([]map[string]any, 20)
	for i := range commands {
		commands[i] = map[string]any{"type": "insert_markdown", "after_block_id": nil, "markdown": "Section."}
	}
	edit := map[string]any{
		"workspaceId": "ws_e2e_private", "userId": "u_editor",
		"assistantMessageId": msgID, "toolCallId": "call_edit_batch",
		"target":   map[string]any{"kind": "material", "id": materialID},
		"commands": commands,
	}
	conversions.Store(0)
	rec = doInternal(t, h, http.MethodPost, "/api/internal/documents/edit", pipeSecret, edit)
	if rec.Code != http.StatusOK || conversions.Load() != 1 {
		t.Fatalf("edit status = %d, conversions = %d, body=%s", rec.Code, conversions.Load(), rec.Body.String())
	}

	commands[7]["markdown"] = "```quiz\nnot json\n```"
	edit["toolCallId"] = "call_edit_batch_refused"
	conversions.Store(0)
	rec = doInternal(t, h, http.MethodPost, "/api/internal/documents/edit", pipeSecret, edit)
	if rec.Code != http.StatusConflict || conversions.Load() != 1 ||
		!strings.Contains(rec.Body.String(), `"message":"fence is not YAML"`) {
		t.Fatalf("refused edit status = %d, conversions = %d, body=%s", rec.Code, conversions.Load(), rec.Body.String())
	}
}

// Provenance is the server's record: the user-facing material routes cannot
// add, change or clear it.
func TestMaterialUpdateCannotTouchProvenance(t *testing.T) {
	h, st := openInternalHTTP(t)
	msgID := seedAssistantMessage(t, st, "u_editor", "ws_e2e_private")
	body := noteBody(msgID, "call_prov_patch", "Guarded attribution", "# Regression\n\nA fitted line.")
	body["provenance"] = map[string]any{
		"books": []map[string]any{{
			"id": "ahss", "title": "Advanced High School Statistics",
			"license": "CC BY-SA 4.0", "excerptIds": []string{"e_1"}, "version": 2,
		}},
	}
	rec := doInternal(t, h, http.MethodPost, "/api/internal/materials", pipeSecret, body)
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	materialID := decodeReceipt(t, rec).Effect.Resource.ID
	cleanupMaterial(t, st, materialID)

	// The update contract has no provenance field, so a forged one is refused
	// outright rather than quietly dropped.
	forged := doAsUser(t, h, http.MethodPatch, "/api/materials/"+materialID+"/metadata", "u_editor",
		map[string]any{"title": "Forged", "provenance": map[string]any{"books": []map[string]any{{
			"id": "forged", "title": "Forged", "excerptIds": []string{"e_x"}, "version": 1,
		}}}})
	if forged.Code != http.StatusUnprocessableEntity ||
		!strings.Contains(forged.Body.String(), "body.provenance") {
		t.Fatalf("forged patch status = %d body=%s", forged.Code, forged.Body.String())
	}
	patch := doAsUser(t, h, http.MethodPatch, "/api/materials/"+materialID+"/metadata", "u_editor",
		map[string]any{"title": "Renamed"})
	if patch.Code != http.StatusOK {
		t.Fatalf("patch status = %d body=%s", patch.Code, patch.Body.String())
	}
	stored, err := st.GetMaterial(t.Context(), materialID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Provenance == nil || len(stored.Provenance.Books) != 1 ||
		stored.Provenance.Books[0].ID != "ahss" {
		t.Fatalf("provenance = %+v, want the stored record untouched", stored.Provenance)
	}
}

// An embedded quiz is reachable by the id its parent note's inspection shows:
// the internal inspect and edit routes take the child id like any material.
func TestInternalDocumentsReachEmbeddedMaterials(t *testing.T) {
	h, st := openInternalHTTP(t)
	var targets []string
	authority := httptest.NewServer(withConverter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Target struct {
				ID string `json:"id"`
			} `json:"target"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		targets = append(targets, body.Target.ID)
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/internal/documents/inspect" {
			_, _ = w.Write([]byte(`{"roomSchema":1,"blocks":[{"id":"q1","type":"quiz","text":""}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"operationId":"op","outcome":"succeeded","kind":"edit_document"}`))
	})))
	t.Cleanup(authority.Close)
	st.ConfigureCollaboration(authority.URL, "collab-test-secret")

	msgID := seedAssistantMessage(t, st, "u_editor", "ws_e2e_private")
	rec := doInternal(t, h, http.MethodPost, "/api/internal/materials", pipeSecret,
		noteBody(msgID, "call_embed_note", "Lecture", "# Lecture\n\nBody."))
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	noteID := decodeReceipt(t, rec).Effect.Resource.ID
	cleanupMaterial(t, st, noteID)
	quiz, err := st.CreateEmbeddedMaterial(context.Background(), "u_editor", noteID, store.EmbeddedDraft{
		Kind:      "quiz",
		Questions: json.RawMessage(`[{"id":"q1","stem":[],"parts":[{"id":"q1:part:1","blocks":[{"type":"text","text":"True?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}]`),
	})
	if err != nil {
		t.Fatal(err)
	}

	rec = doInternal(t, h, http.MethodPost, "/api/internal/documents/inspect", pipeSecret, map[string]any{
		"workspaceId": "ws_e2e_private", "userId": "u_editor",
		"target": map[string]any{"kind": "material", "id": quiz.ID},
	})
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"materialKind":"quiz"`) {
		t.Fatalf("inspect status = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = doInternal(t, h, http.MethodPost, "/api/internal/documents/edit", pipeSecret, map[string]any{
		"workspaceId": "ws_e2e_private", "userId": "u_editor",
		"assistantMessageId": msgID, "toolCallId": "call_embed_edit",
		"target":   map[string]any{"kind": "material", "id": quiz.ID},
		"commands": []map[string]any{{"type": "remove_question", "question_id": "q1"}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("edit status = %d body=%s", rec.Code, rec.Body.String())
	}
	if len(targets) != 2 || targets[0] != quiz.ID || targets[1] != quiz.ID {
		t.Fatalf("authority targets = %v, want the embedded quiz twice", targets)
	}
}

// insert_markdown converts through the collaboration service; a quiz fence
// becomes a row under the note before the reference block is inserted, a
// retried edit finds that row instead of creating another, and an edit the
// authority refuses leaves the row discarded rather than hidden in the note.
func TestInsertMarkdownCreatesItsMiniCheckFirst(t *testing.T) {
	h, st := openInternalHTTP(t)
	var sent []struct {
		Commands []struct {
			Type   string           `json:"type"`
			Blocks []map[string]any `json:"blocks"`
		} `json:"commands"`
	}
	authority := httptest.NewServer(withConverter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Commands []struct {
				Type   string           `json:"type"`
				Blocks []map[string]any `json:"blocks"`
			} `json:"commands"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		sent = append(sent, body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"code":"stale_target","message":"retry"}`))
	})))
	t.Cleanup(authority.Close)
	st.ConfigureCollaboration(authority.URL, "collab-test-secret")

	msgID := seedAssistantMessage(t, st, "u_editor", "ws_e2e_private")
	rec := doInternal(t, h, http.MethodPost, "/api/internal/materials", pipeSecret,
		noteBody(msgID, "call_insert_note", "Insert "+msgID, "# Lecture"))
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	noteID := store.ChatMaterialID(msgID, "call_insert_note")
	cleanupMaterial(t, st, noteID)
	question := `{"id":"q1","stem":[],"parts":[{"id":"q1:part:1","blocks":[{"type":"text","text":"True?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}`
	edit := map[string]any{
		"workspaceId": "ws_e2e_private", "userId": "u_editor",
		"assistantMessageId": msgID, "toolCallId": "call_insert",
		"target": map[string]any{"kind": "material", "id": noteID},
		"commands": []map[string]any{{"type": "insert_markdown", "after_block_id": nil,
			"markdown": "Check yourself.\n\n```quiz\n{\"questions\":[" + question + "]}\n```"}},
	}
	for range 2 { // the authority refuses, so the second call is a retry
		doInternal(t, h, http.MethodPost, "/api/internal/documents/edit", pipeSecret, edit)
	}
	var embedded []string
	rows, err := st.Pool().Query(t.Context(), `SELECT id, trashed_at IS NOT NULL FROM materials WHERE parent_material_id=$1`, noteID)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var id string
		var trashed bool
		_ = rows.Scan(&id, &trashed)
		if !trashed {
			t.Fatalf("embedded row %s outlived the refused edit", id)
		}
		embedded = append(embedded, id)
	}
	rows.Close()
	if len(embedded) != 1 {
		t.Fatalf("embedded rows = %v, want one across the retry", embedded)
	}
	if len(sent) != 2 || len(sent[0].Commands) != 1 || sent[0].Commands[0].Type != "insert_block" {
		t.Fatalf("authority commands = %+v", sent)
	}
	blocks := sent[0].Commands[0].Blocks
	if len(blocks) != 2 || blocks[1]["type"] != "material_ref" || blocks[1]["materialId"] != embedded[0] || blocks[1]["pending"] != nil {
		t.Fatalf("inserted blocks = %+v", blocks)
	}
}

// A refused edit's details (the target as it reads now) reach the pipeline
// unchanged beside the code and message.
func TestEditRefusalDetailsReachThePipeline(t *testing.T) {
	h, st := openInternalHTTP(t)
	details := `{"block":{"id":"b1","text":"Alpha beta.","type":"p"}}`
	authority := httptest.NewServer(withConverter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"code":"stale_target","message":"expected text was not found in the target","details":` + details + `}`))
	})))
	t.Cleanup(authority.Close)
	st.ConfigureCollaboration(authority.URL, "collab-test-secret")

	msgID := seedAssistantMessage(t, st, "u_editor", "ws_e2e_private")
	rec := doInternal(t, h, http.MethodPost, "/api/internal/materials", pipeSecret,
		noteBody(msgID, "call_details_note", "Details "+msgID, "# Lecture\n\nAlpha beta."))
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	noteID := decodeReceipt(t, rec).Effect.Resource.ID
	cleanupMaterial(t, st, noteID)
	rec = doInternal(t, h, http.MethodPost, "/api/internal/documents/edit", pipeSecret, map[string]any{
		"workspaceId": "ws_e2e_private", "userId": "u_editor",
		"assistantMessageId": msgID, "toolCallId": "call_details_edit",
		"target":   map[string]any{"kind": "material", "id": noteID},
		"commands": []map[string]any{{"type": "replace_text", "target_id": "b1", "expected_text": "gamma", "text": "delta"}},
	})
	var body struct {
		Code    string          `json:"code"`
		Details json.RawMessage `json:"details"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusConflict || body.Code != "stale_target" || string(body.Details) != details {
		t.Fatalf("edit status = %d body=%s", rec.Code, rec.Body.String())
	}
}

// An insert whose anchor block was gone lands elsewhere, and the authority's
// receipt saying where reaches the pipeline.
func TestEditReceiptKeepsRelocatedInserts(t *testing.T) {
	h, st := openInternalHTTP(t)
	authority := httptest.NewServer(withConverter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"operationId":"op","outcome":"succeeded","kind":"edit_document","effect":{"operation":"edited",` +
			`"resource":{"kind":"material","id":"m"},"relocated":[{"anchor":"b2","after":"b9","end":true}]}}`))
	})))
	t.Cleanup(authority.Close)
	st.ConfigureCollaboration(authority.URL, "collab-test-secret")

	msgID := seedAssistantMessage(t, st, "u_editor", "ws_e2e_private")
	rec := doInternal(t, h, http.MethodPost, "/api/internal/materials", pipeSecret,
		noteBody(msgID, "call_relocated_note", "Relocated "+msgID, "# Lecture\n\nBody."))
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	noteID := decodeReceipt(t, rec).Effect.Resource.ID
	cleanupMaterial(t, st, noteID)
	rec = doInternal(t, h, http.MethodPost, "/api/internal/documents/edit", pipeSecret, map[string]any{
		"workspaceId": "ws_e2e_private", "userId": "u_editor",
		"assistantMessageId": msgID, "toolCallId": "call_relocated_edit",
		"target":   map[string]any{"kind": "material", "id": noteID},
		"commands": []map[string]any{{"type": "insert_markdown", "after_block_id": "b2", "markdown": "More."}},
	})
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"relocated":[{"anchor":"b2","after":"b9","end":true}]`) {
		t.Fatalf("edit status = %d body=%s", rec.Code, rec.Body.String())
	}
}

// sentryEvents counts the Sentry events a test's requests send.
type sentryEvents struct {
	mu     sync.Mutex
	events int
}

func (t *sentryEvents) Configure(sentry.ClientOptions) {}
func (t *sentryEvents) SendEvent(*sentry.Event) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.events++
}
func (t *sentryEvents) Flush(time.Duration) bool              { return true }
func (t *sentryEvents) FlushWithContext(context.Context) bool { return true }
func (t *sentryEvents) Close()                                {}
func (t *sentryEvents) take() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	n := t.events
	t.events = 0
	return n
}

// A room being reset refuses an agent edit before anything
// applies (the authority's 503 unavailable_target): an expected outcome, so
// the pipeline gets the unavailable authority's usual answer and Sentry gets
// nothing, while any other authority 503 is still reported.
func TestRoomUnavailableEditIsNotReported(t *testing.T) {
	previous := sentry.CurrentHub().Client()
	defer sentry.CurrentHub().BindClient(previous)
	events := &sentryEvents{}
	if err := sentry.Init(sentry.ClientOptions{Dsn: "https://test@example.invalid/1", Transport: events}); err != nil {
		t.Fatal(err)
	}
	h, st := openInternalHTTP(t)
	msgID := seedAssistantMessage(t, st, "u_editor", "ws_e2e_private")
	rec := doInternal(t, h, http.MethodPost, "/api/internal/materials", pipeSecret,
		noteBody(msgID, "call_unavailable_note", "Unavailable "+msgID, "# Lecture\n\nAlpha beta."))
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	noteID := decodeReceipt(t, rec).Effect.Resource.ID
	cleanupMaterial(t, st, noteID)
	var answer atomic.Value
	authority := httptest.NewServer(withConverter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(answer.Load().(string)))
	})))
	t.Cleanup(authority.Close)
	st.ConfigureCollaboration(authority.URL, "collab-test-secret")

	for i, tc := range []struct {
		answer string
		events int
	}{
		{`{"code":"unavailable_target","message":"collaboration room is being reset"}`, 0},
		{`{"code":"outcome_unknown","message":"document edit failed"}`, 1},
	} {
		answer.Store(tc.answer)
		events.take()
		rec = doInternal(t, h, http.MethodPost, "/api/internal/documents/edit", pipeSecret, map[string]any{
			"workspaceId": "ws_e2e_private", "userId": "u_editor",
			"assistantMessageId": msgID, "toolCallId": "call_unavailable_edit_" + string(rune('a'+i)),
			"target":   map[string]any{"kind": "material", "id": noteID},
			"commands": []map[string]any{{"type": "replace_text", "target_id": "b1", "expected_text": "Alpha", "text": "Gamma"}},
		})
		var body struct {
			Code string `json:"code"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		if rec.Code != http.StatusServiceUnavailable || body.Code != "outcome_unknown" {
			t.Fatalf("%s: status = %d body=%s", tc.answer, rec.Code, rec.Body.String())
		}
		if got := events.take(); got != tc.events {
			t.Fatalf("%s: %d Sentry events, want %d", tc.answer, got, tc.events)
		}
	}
}

// MCP's fetch of a note (assets) reads each image block's asset, name and
// caption from the note, which the inspection leaves out, so fetch shows the
// markdown that places it (Epo 2026-12-02), and the images inside columns,
// a callout and a table; the chat's inspect, without assets, reads as before.
func TestInspectNamesImageAssetsForMCP(t *testing.T) {
	h, st := openInternalHTTP(t)
	authority := httptest.NewServer(withConverter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/documents/inspect" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"roomSchema":1,"blocks":[{"id":"img1","type":"img","text":"","properties":{"media":"true"}},` +
			`{"id":"p1","type":"p","text":"Body"},{"id":"cols","type":"column_group","text":"Left"},` +
			`{"id":"call","type":"callout","text":"Note"},{"id":"tbl","type":"table","text":""}]}`))
	})))
	t.Cleanup(authority.Close)
	st.ConfigureCollaboration(authority.URL, "collab-test-secret")
	msgID := seedAssistantMessage(t, st, "u_editor", "ws_e2e_private")
	rec := doInternal(t, h, http.MethodPost, "/api/internal/materials", pipeSecret,
		noteBody(msgID, "call_image_note", "Images", "Body"))
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	noteID := decodeReceipt(t, rec).Effect.Resource.ID
	cleanupMaterial(t, st, noteID)
	if _, err := st.Pool().Exec(context.Background(), `UPDATE materials SET content=$2 WHERE id=$1`, noteID,
		`{"schemaVersion":1,"value":[{"type":"img","id":"img1","assetId":"ea_cell","name":"cell.png","contentType":"image/png",`+
			`"sizeBytes":10,"caption":[{"text":"A cell"}],"children":[{"text":""}]},{"type":"p","id":"p1","children":[{"text":"Body"}]},`+
			`{"type":"column_group","id":"cols","children":[{"type":"column","id":"c1","children":[{"type":"p","id":"c1p",`+
			`"children":[{"text":"Left"}]},{"type":"img","id":"img2","assetId":"ea_left","name":"left.png","children":[{"text":""}]}]},`+
			`{"type":"column","id":"c2","children":[{"type":"img","id":"img3","assetId":"ea_right","name":"right.png",`+
			`"caption":[{"text":"Right"}],"children":[{"text":""}]}]}]},`+
			`{"type":"callout","id":"call","children":[{"type":"p","id":"callp","children":[{"text":"Note"}]},`+
			`{"type":"img","id":"img4","assetId":"ea_callout","name":"callout.png","caption":[{"text":"Inside"}],"children":[{"text":""}]}]},`+
			`{"type":"table","id":"tbl","children":[{"type":"tr","id":"tr1","children":[{"type":"td","id":"td1","children":[`+
			`{"type":"img","id":"img5","assetId":"ea_cell2","name":"cell2.png","children":[{"text":""}]}]}]}]}]}`); err != nil {
		t.Fatal(err)
	}
	type block struct {
		Properties map[string]string      `json:"properties"`
		Images     []store.InspectedImage `json:"images"`
	}
	inspect := func(assets bool) []block {
		t.Helper()
		rec := doInternal(t, h, http.MethodPost, "/api/internal/documents/inspect", pipeSecret, map[string]any{
			"workspaceId": "ws_e2e_private", "userId": "u_editor", "assets": assets,
			"target": map[string]any{"kind": "material", "id": noteID},
		})
		var out struct {
			Blocks []block `json:"blocks"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || rec.Code != http.StatusOK || len(out.Blocks) != 5 {
			t.Fatalf("inspect = %d %s", rec.Code, rec.Body.String())
		}
		return out.Blocks
	}
	mcp := inspect(true)
	if props := mcp[0].Properties; props["assetId"] != "ea_cell" || props["name"] != "cell.png" || props["caption"] != "A cell" ||
		props["media"] != "true" {
		t.Fatalf("MCP's image block = %v", props)
	}
	if want := []store.InspectedImage{{ID: "img2", Type: "img", AssetID: "ea_left", Name: "left.png"},
		{ID: "img3", Type: "img", AssetID: "ea_right", Name: "right.png", Caption: "Right"}}; !slices.Equal(mcp[2].Images, want) {
		t.Fatalf("MCP's column images = %+v", mcp[2].Images)
	}
	if want := []store.InspectedImage{{ID: "img4", Type: "img", AssetID: "ea_callout", Name: "callout.png", Caption: "Inside"}}; !slices.Equal(mcp[3].Images, want) {
		t.Fatalf("MCP's callout images = %+v", mcp[3].Images)
	}
	if want := []store.InspectedImage{{ID: "img5", Type: "img", AssetID: "ea_cell2", Name: "cell2.png"}}; !slices.Equal(mcp[4].Images, want) {
		t.Fatalf("MCP's table images = %+v", mcp[4].Images)
	}
	chat := inspect(false)
	if props := chat[0].Properties; len(props) != 1 || props["media"] != "true" || chat[2].Images != nil {
		t.Fatalf("the chat's blocks = %+v", chat)
	}
}
