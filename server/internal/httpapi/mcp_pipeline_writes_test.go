package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The pipeline writes' creates (todo-mcp.md §5 rows 12 and 13) as the
// retrieval service sends them: account scope with the MCP actor. A set
// outside workspaces and a quiz in a workspace the editor edits land with ids
// from the call id and a receipt carrying the call id and no conversation; the
// quiz starts hidden; a workspace the actor only views is refused.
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
		body["mcp"] = map[string]string{"connectionId": connectionID, "callId": callID, "tool": tool}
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
}
