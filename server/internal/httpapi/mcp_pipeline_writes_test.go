package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The pipeline writes' creates (todo-mcp.md §5 rows 12 and 13) as the
// retrieval service sends them: account scope with the MCP actor. A set
// outside workspaces and a quiz in a workspace the editor edits land with ids
// from the call id and a receipt carrying the call id and no conversation; the
// quiz starts hidden; a workspace the actor only views is refused, and one
// outside their scope is not found.
func TestMCPPipelineCreatesInAccountScope(t *testing.T) {
	f, _ := newMCPPipelineFixture(t, nil)
	ctx := context.Background()
	connection := func(user string) string {
		t.Helper()
		callMCPTool(t, f.session(t, user), "list_files", map[string]any{"workspace_id": f.ws.ID}, nil)
		connections, err := f.st.ListMCPConnections(ctx, user)
		if err != nil || len(connections) != 1 {
			t.Fatalf("connections = %+v, %v", connections, err)
		}
		return connections[0].ID
	}
	create := func(user, connectionID, callID, tool string, body map[string]any) (int, map[string]any) {
		t.Helper()
		body["scope"], body["userId"], body["sources"] = "account", user, []string{}
		body["mcp"] = mcpActor(user, connectionID, callID, tool)
		raw, _ := json.Marshal(body)
		rec := f.send("api.example.test", http.MethodPost, "/api/internal/materials", "", string(raw),
			map[string]string{"X-Pipeline-Secret": mcpPipeSecret})
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	question := map[string]any{"id": "q_0123456789", "stem": []any{}, "layout": "paper", "labels": "letters",
		"parts": []any{map[string]any{"id": "q_0123456789:part:1", "blocks": []any{map[string]any{"type": "text", "text": "Cells divide?"}},
			"answer": map[string]any{"type": "boolean", "correct": true}, "marks": 1, "solution": []any{}}}}
	editor := connection(f.editor)

	const setCall = "mcall_0123456789abcdef0123456a"
	if status, out := create(f.editor, editor, setCall, "save_flashcards", map[string]any{"kind": "flashcards",
		"title": "Terms", "topicId": "", "cards": []any{map[string]any{"front": "Osmosis", "back": "Water moves"}}}); status != http.StatusOK {
		t.Fatalf("set = %d %v", status, out)
	}
	set, err := f.st.GetMaterial(ctx, store.ChatMaterialID("", setCall))
	if err != nil || set.WorkspaceID != "" || set.Title != "Terms" {
		t.Fatalf("set = %+v, %v", set, err)
	}

	const quizCall = "mcall_0123456789abcdef0123456b"
	if status, out := create(f.editor, editor, quizCall, "save_questions", map[string]any{"kind": "quiz",
		"workspaceId": f.ws.ID, "topicId": f.topic.ID, "title": "Cells quiz", "questions": []any{question}}); status != http.StatusOK {
		t.Fatalf("quiz = %d %v", status, out)
	}
	receipt, err := f.st.GetAgentOperation(ctx, store.ChatOperationID("", quizCall))
	if err != nil || receipt.ConversationID != "" || receipt.CallID != quizCall || receipt.Effect == nil ||
		receipt.Effect.Resource.ID != store.ChatMaterialID("", quizCall) {
		t.Fatalf("quiz receipt = %+v, %v", receipt, err)
	}
	quiz, err := f.st.GetMaterial(ctx, receipt.Effect.Resource.ID)
	if err != nil || quiz.WorkspaceID != f.ws.ID || !quiz.Hidden {
		t.Fatalf("quiz = %+v, %v", quiz, err)
	}

	viewer := connection(f.viewer)
	status, out := create(f.viewer, viewer, "mcall_0123456789abcdef0123456c", "save_questions", map[string]any{
		"kind": "quiz", "workspaceId": f.ws.ID, "topicId": "", "title": "Not mine", "questions": []any{question}})
	if status != http.StatusForbidden || out["code"] != "permission_denied" {
		t.Fatalf("viewer = %d %v", status, out)
	}
	// One outside their scope, not a member's or no workspace at all, is not
	// found (review round 4, F8).
	stranger := connection(f.stranger)
	for i, ws := range []string{f.ws.ID, "ws_missing"} {
		status, out := create(f.stranger, stranger, fmt.Sprintf("mcall_0123456789abcdef012345%02x", 0xd0+i), "save_questions",
			map[string]any{"kind": "quiz", "workspaceId": ws, "topicId": "", "title": "Not mine", "questions": []any{question}})
		if status != http.StatusNotFound {
			t.Fatalf("a create in %s outside the scope = %d %v", ws, status, out)
		}
	}
}

// editAuthority is the collaboration server as the internal edit route
// reaches it: it keeps each edit it was sent and commits the edit's receipt,
// which the real one does through Go's checkpoint route (written here
// directly).
type editAuthority struct {
	st    *store.Store
	mu    sync.Mutex
	edits []struct {
		Operation store.DocumentOperation `json:"operation"`
		Commands  []map[string]any        `json:"commands"`
	}
}

func (a *editAuthority) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/internal/documents/edit" {
		http.NotFound(w, r)
		return
	}
	var edit struct {
		Operation   store.DocumentOperation `json:"operation"`
		ActorUserID string                  `json:"actorUserId"`
		Commands    []map[string]any        `json:"commands"`
	}
	if err := json.NewDecoder(r.Body).Decode(&edit); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	a.mu.Lock()
	a.edits = append(a.edits, struct {
		Operation store.DocumentOperation `json:"operation"`
		Commands  []map[string]any        `json:"commands"`
	}{edit.Operation, edit.Commands})
	a.mu.Unlock()
	op := edit.Operation
	ctx := context.Background()
	if _, err := a.st.Pool().Exec(ctx, `INSERT INTO agent_operations
		(id, kind, request_hash, actor_user_id, message_id, call_id, outcome)
		VALUES ($1, 'edit_document', $2, $3, NULLIF($4, ''), $5, 'succeeded')`,
		op.ID, op.RequestHash, edit.ActorUserID, op.MessageID, op.CallID); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	receipt, err := a.st.GetAgentOperation(ctx, op.ID)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(receipt)
}

// The pipeline writes' edits (§5 rows 12–14) through the real internal edit
// route with the MCP actor, as the retrieval service sends them: save_questions'
// replace and add, save_flashcards' add (keeping its card id) and replace
// (with its expectations), edit_document's block removal. Each reaches the
// authority once, as the call's receipt with no conversation; the same call
// sent again replays that receipt and writes nothing more.
func TestMCPPipelineEditsThroughTheInternalRoute(t *testing.T) {
	f, _ := newMCPPipelineFixture(t, nil)
	ctx := context.Background()
	authority := &editAuthority{st: f.st}
	server := httptest.NewServer(authority)
	t.Cleanup(server.Close)
	f.st.ConfigureCollaboration(server.URL, "collab-test-secret")
	quiz := f.makeQuiz(t)
	cards, err := materialdoc.FlashcardsDocument([]materialdoc.Card{{ID: "c_0000000001", Front: "Osmosis", Back: "Water moves"}})
	if err != nil {
		t.Fatal(err)
	}
	set, err := f.st.CreateMaterial(ctx, store.Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, Kind: "flashcards", Title: "Terms", Content: cards})
	if err != nil {
		t.Fatal(err)
	}
	callMCPTool(t, f.writeSession(t, f.editor), "list_files", map[string]any{"workspace_id": f.ws.ID}, nil)
	connections, err := f.st.ListMCPConnections(ctx, f.editor)
	if err != nil || len(connections) != 1 {
		t.Fatalf("connections = %+v, %v", connections, err)
	}
	connection := connections[0].ID
	edit := func(callID, tool, target string, commands ...map[string]any) (int, map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(map[string]any{"scope": "account", "userId": f.editor,
			"mcp":    mcpActor(f.editor, connection, callID, tool),
			"target": map[string]string{"kind": "material", "id": target}, "commands": commands})
		rec := f.send("api.example.test", http.MethodPost, "/api/internal/documents/edit", "", string(raw),
			map[string]string{"X-Pipeline-Secret": mcpPipeSecret})
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	question := func(id, text string) map[string]any {
		return map[string]any{"id": id, "stem": []any{}, "layout": "paper", "labels": "letters",
			"parts": []any{map[string]any{"id": id + ":part:1", "blocks": []any{map[string]any{"type": "text", "text": text}},
				"answer": map[string]any{"type": "boolean", "correct": true}, "marks": 1, "solution": []any{}}}}
	}

	const questionsCall = "mcall_00000000000000000000e001"
	commands := []map[string]any{
		{"type": "replace_question", "question_id": "q_mcp_1", "question": question("q_mcp_1", "Do cells divide?")},
		{"type": "add_question", "question": question("q_0123456789", "Do cells grow?"), "after_question_id": "q_mcp_1"},
	}
	status, first := edit(questionsCall, "save_questions", quiz.ID, commands...)
	if status != http.StatusOK || first["callId"] != questionsCall || first["conversationId"] != nil {
		t.Fatalf("save_questions edit = %d %v", status, first)
	}
	sent := authority.edits[0]
	if sent.Operation.ID != store.ChatOperationID("", questionsCall) || sent.Operation.CallID != questionsCall ||
		sent.Operation.MessageID != "" || sent.Operation.ConversationID != "" || len(sent.Commands) != 2 ||
		sent.Commands[0]["type"] != "replace_child" || sent.Commands[0]["nodeId"] != "q_mcp_1" ||
		sent.Commands[1]["type"] != "insert_child" || sent.Commands[1]["afterNodeId"] != "q_mcp_1" {
		t.Fatalf("authority got %+v", sent)
	}
	// The retrieval service's retry of the same call: the receipt again.
	if status, again := edit(questionsCall, "save_questions", quiz.ID, commands...); status != http.StatusOK ||
		again["operationId"] != first["operationId"] || len(authority.edits) != 1 {
		t.Fatalf("replay = %d %v, authority edits %d", status, again, len(authority.edits))
	}

	const cardsCall = "mcall_00000000000000000000e002"
	if status, out := edit(cardsCall, "save_flashcards", set.ID,
		map[string]any{"type": "replace_card", "card_id": "c_0000000001", "front": "Osmosis", "back": "Water crosses",
			"expected_front": "Osmosis", "expected_back": "Water moves"},
		map[string]any{"type": "add_card", "card_id": "c_00000000aa", "front": "Diffusion", "back": "Particles spread",
			"after_card_id": "c_0000000001"}); status != http.StatusOK {
		t.Fatalf("save_flashcards edit = %d %v", status, out)
	}
	sent = authority.edits[1]
	node, _ := sent.Commands[1]["node"].(map[string]any)
	if sent.Commands[0]["type"] != "replace_card" || sent.Commands[0]["expectedBack"] != "Water moves" ||
		sent.Commands[1]["type"] != "insert_child" || node["id"] != "c_00000000aa" {
		t.Fatalf("authority got %+v", sent.Commands)
	}

	const noteCall = "mcall_00000000000000000000e003"
	if status, out := edit(noteCall, "edit_document", f.note.ID,
		map[string]any{"type": "remove_block", "block_id": "b1", "expected_text": "body"}); status != http.StatusOK {
		t.Fatalf("edit_document = %d %v", status, out)
	}
	if sent = authority.edits[2]; sent.Commands[0]["type"] != "remove_block" || sent.Commands[0]["expectedText"] != "body" {
		t.Fatalf("authority got %+v", sent.Commands)
	}
}

// §9's matrix for the pipeline writes through the real internal routes: a
// viewer may not create in the workspace or edit its quiz, a frozen editor
// may not create (its edits the collaboration authority refuses, which the
// fake here does not), a suspended account is refused, and a revoked or
// lapsed connection is refused; none reaches the authority.
func TestMCPPipelineWritesMatrix(t *testing.T) {
	f, _ := newMCPPipelineFixture(t, nil)
	ctx := context.Background()
	authority := &editAuthority{st: f.st}
	server := httptest.NewServer(authority)
	t.Cleanup(server.Close)
	f.st.ConfigureCollaboration(server.URL, "collab-test-secret")
	quiz := f.makeQuiz(t)
	frozen := f.frozenEditor(t)
	suspended, revoked, lapsed := f.user+"_suspended", f.user+"_revoked", f.user+"_lapsed"
	connections := map[string]string{}
	for _, user := range []string{f.viewer, frozen, suspended, revoked, lapsed} {
		if user == suspended || user == revoked || user == lapsed {
			f.addUser(t, user)
			f.member(t, user, "editor")
		}
		id, _, err := f.st.AdmitMCPConnection(ctx, user, mcpTestClient, []string{"capy:read", "capy:write"})
		if err != nil {
			t.Fatal(err)
		}
		connections[user] = id
	}
	if _, err := f.st.Pool().Exec(ctx, `UPDATE users SET suspended_at=now(), suspended_reason='test' WHERE id=$1`, suspended); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.RevokeMCPConnection(ctx, revoked, connections[revoked]); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `UPDATE mcp_connections SET last_used_at=now() - interval '31 days' WHERE id=$1`,
		connections[lapsed]); err != nil {
		t.Fatal(err)
	}
	post := func(user, callID, path string, body map[string]any) (int, string) {
		t.Helper()
		body["scope"], body["userId"] = "account", user
		body["mcp"] = mcpActor(user, connections[user], callID, "save_questions")
		raw, _ := json.Marshal(body)
		rec := f.send("api.example.test", http.MethodPost, path, "", string(raw), map[string]string{"X-Pipeline-Secret": mcpPipeSecret})
		var out struct {
			Code string `json:"code"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out.Code
	}
	create := map[string]any{"kind": "flashcards", "workspaceId": f.ws.ID, "topicId": "", "title": "Terms", "sources": []string{},
		"cards": []any{map[string]any{"front": "Osmosis", "back": "Water moves"}}}
	removal := map[string]any{"target": map[string]string{"kind": "material", "id": quiz.ID},
		"commands": []any{map[string]any{"type": "remove_question", "question_id": "q_mcp_1"}}}
	n := 0
	for _, tc := range []struct {
		name, user string
		status     int
		code       string
	}{
		{"viewer", f.viewer, http.StatusForbidden, "permission_denied"},
		{"frozen editor", frozen, http.StatusForbidden, "account_over_quota"},
		{"suspended", suspended, http.StatusForbidden, "account_suspended"},
		{"revoked", revoked, http.StatusForbidden, "connection_revoked"},
		{"lapsed", lapsed, http.StatusForbidden, "connection_lapsed"},
	} {
		for path, body := range map[string]map[string]any{"/api/internal/materials": create, "/api/internal/documents/edit": removal} {
			if tc.user == frozen && path == "/api/internal/documents/edit" {
				continue
			}
			n++
			copied := map[string]any{}
			for k, v := range body {
				copied[k] = v
			}
			if status, code := post(tc.user, fmt.Sprintf("mcall_%024x", 0xf000+n), path, copied); status != tc.status || code != tc.code {
				t.Errorf("%s %s = %d %s, want %d %s", tc.name, path, status, code, tc.status, tc.code)
			}
		}
	}
	if len(authority.edits) != 0 {
		t.Fatalf("refused edits reached the authority: %+v", authority.edits)
	}
	var made int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM materials WHERE title='Terms' AND workspace_id=$1`, f.ws.ID).Scan(&made); err != nil || made != 0 {
		t.Fatalf("refused creates made %d sets, %v", made, err)
	}
}

// mcpMarkdown stands in for the collaboration service's markdown converter
// on the MCP write tests: each blank-line-separated block becomes a
// paragraph, `![caption](asset:<id>)` an image whose assetId is the reference,
// an ```html-embed fence an html_embed block and a ```table-view fence the
// code block the real converter keeps when it is no table view, the shapes
// the real converter returns.
func mcpMarkdown(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Markdown []string `json:"markdown"`
	}
	_ = json.NewDecoder(r.Body).Decode(&in)
	answers := make([]map[string]any, len(in.Markdown))
	for i, source := range in.Markdown {
		answers[i] = mcpConvert(source)
	}
	writeJSON(w, http.StatusOK, answers)
}

// mcpConvert is one source's answer from mcpMarkdown.
func mcpConvert(markdown string) map[string]any {
	value := []map[string]any{}
	for i, block := range strings.Split(markdown, "\n\n") {
		id := fmt.Sprintf("block_md%d", i)
		node := map[string]any{"type": "p", "id": id, "children": []any{map[string]any{"text": block}}}
		if caption, ref, ok := strings.Cut(strings.TrimPrefix(block, "!["), "](asset:"); ok && strings.HasPrefix(block, "![") {
			node = map[string]any{"type": "img", "id": id, "assetId": "asset:" + strings.TrimSuffix(ref, ")"),
				"caption": []any{map[string]any{"text": caption}}, "children": []any{map[string]any{"text": ""}}}
		} else if html, ok := strings.CutPrefix(block, "```html-embed\n"); ok {
			node = map[string]any{"type": "html_embed", "id": id, "html": strings.TrimPrefix(strings.TrimSuffix(html, "\n```"), "html: |-\n  "),
				"children": []any{map[string]any{"text": ""}}}
		} else if body, ok := strings.CutPrefix(block, "```table-view\n"); ok {
			line := map[string]any{"type": "code_line", "id": id + "_line",
				"children": []any{map[string]any{"text": strings.TrimSuffix(body, "\n```")}}}
			node = map[string]any{"type": "code_block", "id": id, "lang": "table-view", "children": []any{line}}
		}
		value = append(value, node)
	}
	return map[string]any{"document": map[string]any{"schemaVersion": 1, "value": value}, "embedded": []any{}}
}

// An MCP edit places an image already uploaded to the note by `asset:<id>`, which
// reaches the authority as the note's image with its name, type and size; an
// image of another note, a purged one or one not uploaded is refused naming
// it, as is a table-view fence that is no table view
// (saying why, Epo 2026-12-05), and a new note has no images to place. One
// a save trashed for going unused (an agent that uploads, then waits) is
// restored as it is placed, as the editor's save restores it.
func TestMCPNoteImagesByAssetID(t *testing.T) {
	f, _ := newMCPPipelineFixture(t, nil)
	ctx := context.Background()
	authority := &editAuthority{st: f.st}
	mux := http.NewServeMux()
	mux.HandleFunc("/internal/markdown/convert", mcpMarkdown)
	mux.Handle("/", authority)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	f.st.ConfigureCollaboration(server.URL, "collab-test-secret")
	f.st.ConfigureMarkdownConverter(server.URL, "collab-test-secret")
	other := f.makeNote(t, "Other note", nil)
	// ea_mcp_waited was uploaded two minutes ago and never placed.
	for id, place := range map[string]struct {
		material string
		age      string
	}{"ea_mcp_cell": {f.note.ID, "0"}, "ea_mcp_waited": {f.note.ID, "2 minutes"}, "ea_mcp_other": {other.ID, "0"}} {
		if _, err := f.st.Pool().Exec(ctx, `INSERT INTO editor_assets
			(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status,
			 completed_at)
			VALUES ($1, $2, $3, $4, $4, 'cell.png', 'image', 'editor-assets/' || $1, 'image/png', 10, 'ready',
			 now() - $5::interval)`, id, f.ws.ID, place.material, f.user, place.age); err != nil {
			t.Fatal(err)
		}
	}
	// An audio clip of the note, placed as an audio block (Epo 2026-12-05).
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO editor_assets
		(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status,
		 completed_at)
		VALUES ('ea_mcp_clip', $1, $2, $3, $3, 'heart.mp3', 'audio', 'editor-assets/ea_mcp_clip', 'audio/mpeg', 20,
		 'ready', now())`, f.ws.ID, f.note.ID, f.user); err != nil {
		t.Fatal(err)
	}
	// A save of the note that does not use it trashes it, as any save past
	// its first 60 s does (pruneMaterialAssetsTx).
	if _, err := f.st.Pool().Exec(ctx, `UPDATE editor_assets SET trashed_at=now()
		WHERE material_id=$1 AND trashed_at IS NULL AND completed_at < now() - interval '60 seconds'`, f.note.ID); err != nil {
		t.Fatal(err)
	}
	trashed := func(id string) bool {
		t.Helper()
		var gone bool
		if err := f.st.Pool().QueryRow(ctx, `SELECT trashed_at IS NOT NULL FROM editor_assets WHERE id=$1`, id).Scan(&gone); err != nil {
			t.Fatal(err)
		}
		return gone
	}
	if !trashed("ea_mcp_waited") || trashed("ea_mcp_cell") {
		t.Fatal("the save left the waiting image untrashed, or trashed the new one")
	}
	post := mcpNoteWriter(t, f)
	edit := func(markdown string) (int, map[string]any) {
		return post("/api/internal/documents/edit", "edit_document", map[string]any{
			"target":   map[string]string{"kind": "material", "id": f.note.ID},
			"commands": []any{map[string]any{"type": "insert_markdown", "after_block_id": nil, "markdown": markdown}}})
	}

	if status, out := edit("![A cell](asset:ea_mcp_cell)"); status != http.StatusOK {
		t.Fatalf("placed = %d %v", status, out)
	}
	blocks, _ := authority.edits[0].Commands[0]["blocks"].([]any)
	image, _ := blocks[0].(map[string]any)
	caption, _ := image["caption"].([]any)
	if len(blocks) != 1 || image["type"] != "img" || image["assetId"] != "ea_mcp_cell" || image["name"] != "cell.png" ||
		image["contentType"] != "image/png" || image["sizeBytes"] != float64(10) || len(caption) != 1 {
		t.Fatalf("the authority got %+v", blocks)
	}
	// Refused with another image that is no image of the note, the trashed
	// one stays trashed.
	if status, out := edit("![x](asset:ea_mcp_waited)\n\n![y](asset:ea_none)"); status != http.StatusConflict ||
		!strings.Contains(fmt.Sprint(out["message"]), "ea_none: not an image or audio clip uploaded to this note") || !trashed("ea_mcp_waited") {
		t.Fatalf("placed beside a made-up id = %d %v", status, out)
	}
	// Placed, the waiting image is restored.
	if status, out := edit("![Waited](asset:ea_mcp_waited)"); status != http.StatusOK || trashed("ea_mcp_waited") {
		t.Fatalf("the waiting image = %d %v", status, out)
	}
	blocks, _ = authority.edits[1].Commands[0]["blocks"].([]any)
	if image, _ := blocks[0].(map[string]any); image["assetId"] != "ea_mcp_waited" {
		t.Fatalf("the authority got %+v", blocks)
	}
	// An audio clip is placed as the editor places one: an audio block.
	if status, out := edit("![Heartbeat](asset:ea_mcp_clip)"); status != http.StatusOK {
		t.Fatalf("the clip = %d %v", status, out)
	}
	blocks, _ = authority.edits[2].Commands[0]["blocks"].([]any)
	if clip, _ := blocks[0].(map[string]any); clip["type"] != "audio" || clip["assetId"] != "ea_mcp_clip" ||
		clip["contentType"] != "audio/mpeg" || clip["width"] != nil {
		t.Fatalf("the authority got %+v", blocks)
	}
	// Purged, it is gone.
	if _, err := f.st.Pool().Exec(ctx, `DELETE FROM editor_assets WHERE id='ea_mcp_waited'`); err != nil {
		t.Fatal(err)
	}
	for markdown, want := range map[string]string{
		"![x](asset:ea_mcp_other)":  "ea_mcp_other: not an image or audio clip uploaded to this note",
		"![x](asset:ea_mcp_waited)": "ea_mcp_waited: not an image or audio clip uploaded to this note",
		"![x](asset:ea_none)":       "ea_none: not an image or audio clip uploaded to this note",
		"```table-view\n" + `{"title": "T", "columns": [{"id": "a", "name": "A", "kind": "text"}], "rows": [], "views": []}` +
			"\n```": "the ```table-view fence is not a table view: table view needs exactly one title column",
	} {
		// The edit route answers an edit's refusal 409 with its code.
		if status, out := edit(markdown); status != http.StatusConflict || out["code"] != "invalid_input" ||
			!strings.Contains(fmt.Sprint(out["message"]), want) {
			t.Errorf("%s = %d %v", markdown, status, out)
		}
	}
	if status, out := post("/api/internal/materials", "create_note", map[string]any{"kind": "note", "workspaceId": f.ws.ID,
		"topicId": "", "title": "Cells", "sources": []string{}, "content": "![A cell](asset:ea_mcp_cell)"}); status != http.StatusBadRequest ||
		!strings.Contains(fmt.Sprint(out["message"]), "a new note has no images yet") {
		t.Fatalf("a new note's image = %d %v", status, out)
	}
	if len(authority.edits) != 3 {
		t.Fatalf("refused edits reached the authority: %d", len(authority.edits))
	}
}

func mcpNoteWriter(t *testing.T, f *mcpFixture) func(string, string, map[string]any) (int, map[string]any) {
	t.Helper()
	ctx := t.Context()
	connection, _, err := f.st.AdmitMCPConnection(ctx, f.editor, mcpTestClient, []string{"capy:read", "capy:write"})
	if err != nil {
		t.Fatal(err)
	}
	return func(path, tool string, body map[string]any) (int, map[string]any) {
		t.Helper()
		var call [12]byte
		rand.Read(call[:])
		body["scope"], body["userId"] = "account", f.editor
		body["mcp"] = mcpActor(f.editor, connection, fmt.Sprintf("mcall_%x", call), tool)
		raw, _ := json.Marshal(body)
		rec := f.send("api.example.test", http.MethodPost, path, "", string(raw), map[string]string{"X-Pipeline-Secret": mcpPipeSecret})
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
}

func TestMCPHTMLEmbed(t *testing.T) {
	f, _ := newMCPPipelineFixture(t, nil)
	authority := &editAuthority{st: f.st}
	mux := http.NewServeMux()
	mux.HandleFunc("/internal/markdown/convert", mcpMarkdown)
	mux.Handle("/", authority)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	f.st.ConfigureMarkdownConverter(server.URL, "collab-test-secret")
	post := mcpNoteWriter(t, f)
	source := "<p>" + strings.Repeat("学&", 6000) + "</p>"
	fence := func(html string) string { return "```html-embed\nhtml: |-\n  " + html + "\n```" }
	status, result := post("/api/internal/materials", "create_note", map[string]any{
		"kind": "note", "workspaceId": f.ws.ID, "topicId": "", "title": "Interactive", "sources": []string{}, "content": fence(source),
	})
	if status != http.StatusOK {
		t.Fatalf("create_note = %d %v", status, result)
	}
	effect := result["effect"].(map[string]any)
	id := effect["resource"].(map[string]any)["id"].(string)
	block := effect["blockIds"].([]any)[0].(string)
	args := map[string]any{"id": id, "block_id": block, "format": "html"}
	if text, failed := callMCPTool(t, f.session(t, f.stranger), "fetch", args, nil); !failed || text != "not found or not allowed" {
		t.Fatalf("stranger fetch = %.150s", text)
	}
	viewer := f.session(t, f.viewer)
	var joined strings.Builder
	for {
		var page struct {
			Text     string         `json:"text"`
			Next     string         `json:"next_cursor"`
			Metadata map[string]any `json:"metadata"`
		}
		if text, failed := callMCPTool(t, viewer, "fetch", args, &page); failed || page.Metadata["format"] != "html" ||
			page.Metadata["block_id"] != block || page.Metadata["by_you"] != false || page.Text == "" {
			t.Fatalf("fetch html = %.200s", text)
		}
		joined.WriteString(page.Text)
		if joined.Len() > len(source) {
			t.Fatal("HTML read exceeded the source length")
		}
		if page.Next == "" {
			break
		}
		args["cursor"] = page.Next
	}
	if args["cursor"] == nil || joined.String() != source {
		t.Fatalf("read %d bytes of HTML, want %d over multiple pages", joined.Len(), len(source))
	}

	f.st.ConfigureCollaboration(server.URL, "collab-test-secret")
	const replacement = "<button>Check</button>"
	for i, command := range []map[string]any{
		{"type": "insert_markdown", "after_block_id": nil, "markdown": fence(replacement)},
		{"type": "replace_block", "block_id": block, "expected_text": "", "markdown": fence(replacement)},
	} {
		status, out := post("/api/internal/documents/edit", "edit_document", map[string]any{
			"target": map[string]string{"kind": "material", "id": id}, "commands": []any{command},
		})
		if status != http.StatusOK {
			t.Fatalf("%s = %d %v", command["type"], status, out)
		}
		blocks := authority.edits[i].Commands[0]["blocks"].([]any)
		got := blocks[0].(map[string]any)
		if got["type"] != "html_embed" || got["html"] != replacement {
			t.Fatalf("authority got %v", got)
		}
	}
}

// The agent film check on the pipeline writes' routes (films review F-L4;
// Epo 2026-12-24, "Agents link like people"): a set created with a ready film
// the user manages in another workspace keeps it and plays it, and an edit
// linking one they do not is refused before the authority sees it, the card as
// it was.
func TestMCPPipelineLinksFilmsTheUserManages(t *testing.T) {
	f, _ := newMCPPipelineFixture(t, nil)
	ctx := context.Background()
	authority := &editAuthority{st: f.st}
	server := httptest.NewServer(authority)
	t.Cleanup(server.Close)
	f.st.ConfigureCollaboration(server.URL, "collab-test-secret")
	elsewhere, err := f.st.CreateWorkspace(ctx, f.editor, store.WorkspaceCreate{Name: "Elsewhere", Tags: []store.TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	film := func(id, ws, user string) string {
		t.Helper()
		if _, err := f.st.Pool().Exec(ctx, `INSERT INTO files (id, workspace_id, user_id, created_by, name, kind, size_bytes, status, blob_path)
			VALUES ($1, NULLIF($2, ''), $3, $3, 'wave.cmv', 'film', 10, 'ready', 'films/' || $1)`, id, ws, user); err != nil {
			t.Fatal(err)
		}
		return id
	}
	own, other := film("f_mcp_own", elsewhere.ID, f.editor), film("f_mcp_other", "", f.stranger)
	callMCPTool(t, f.writeSession(t, f.editor), "list_files", map[string]any{"workspace_id": f.ws.ID}, nil)
	connections, err := f.st.ListMCPConnections(ctx, f.editor)
	if err != nil || len(connections) != 1 {
		t.Fatalf("connections = %+v, %v", connections, err)
	}
	connection := connections[0].ID
	send := func(path, callID, tool string, body map[string]any) (int, map[string]any) {
		t.Helper()
		body["scope"], body["userId"] = "account", f.editor
		body["mcp"] = mcpActor(f.editor, connection, callID, tool)
		raw, _ := json.Marshal(body)
		rec := f.send("api.example.test", http.MethodPost, path, "", string(raw), map[string]string{"X-Pipeline-Secret": mcpPipeSecret})
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	cards := func(id string) []materialdoc.Card {
		t.Helper()
		set, err := f.st.GetMaterial(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		cards, err := materialdoc.ExtractFlashcards(set.Content)
		if err != nil {
			t.Fatal(err)
		}
		return cards
	}

	const setCall = "mcall_00000000000000000000f001"
	if status, out := send("/api/internal/materials", setCall, "save_flashcards", map[string]any{"kind": "flashcards",
		"workspaceId": f.ws.ID, "topicId": "", "title": "Waves", "sources": []string{},
		"cards": []any{map[string]any{"front": "What moves?", "back": "The wave.", "film": own}}}); status != http.StatusOK {
		t.Fatalf("set = %d %v", status, out)
	}
	set := store.ChatMaterialID("", setCall)
	before := cards(set)
	if len(before) != 1 || before[0].Film == nil || before[0].Film.FileID != own {
		t.Fatalf("created cards = %+v", before)
	}
	if _, err := f.st.MaterialFilm(ctx, set, own); err != nil {
		t.Fatalf("the set's film = %v", err)
	}

	status, out := send("/api/internal/documents/edit", "mcall_00000000000000000000f002", "save_flashcards", map[string]any{
		"target":   map[string]string{"kind": "material", "id": set},
		"commands": []map[string]any{{"type": "replace_card", "card_id": before[0].ID, "film": other}}})
	if status != http.StatusConflict || out["code"] != "invalid_input" {
		t.Fatalf("a film of someone else's = %d %v", status, out)
	}
	if after := cards(set); len(authority.edits) != 0 || after[0].Film == nil || after[0].Film.FileID != own {
		t.Fatalf("edits %d, cards %+v", len(authority.edits), after)
	}
}
