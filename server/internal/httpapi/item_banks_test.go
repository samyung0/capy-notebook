package httpapi_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/pipeline"
)

// The quiz editor's From the bank (Epo 2026-11-15): an editor of the quiz who
// reads a bank shared with the class (Epo 2026-12-03) gets the picked
// questions back as copies with fresh ids; a viewer of the quiz is answered
// not found.
func TestCopyBankQuestionsToQuiz(t *testing.T) {
	h := openShareAPI(t, pipeline.New("http://127.0.0.1:1", ""))
	classForTest(t)
	made := doReq(t, h, http.MethodPost, "/api/item-banks", "u_owner", map[string]any{
		"name": fmt.Sprintf("Class bank %d", time.Now().UnixNano()), "description": "", "workspaceId": "ws_e2e_private",
	})
	if made.Code != http.StatusCreated {
		t.Fatalf("make a bank: status = %d body=%s", made.Code, made.Body.String())
	}
	var bank struct{ ID string }
	_ = json.Unmarshal(made.Body.Bytes(), &bank)
	t.Cleanup(func() { doReq(t, h, http.MethodDelete, "/api/item-banks/"+bank.ID, "u_owner", nil) })
	question := map[string]any{
		"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters",
		"parts": []map[string]any{{
			"id": "p1", "blocks": []map[string]any{{"type": "text", "text": "Name the process"}},
			"answer": map[string]any{"type": "short", "accepted": []string{"osmosis"}}, "marks": 1, "solution": []any{},
		}},
	}
	banked := doReq(t, h, http.MethodPost, "/api/item-banks/"+bank.ID+"/questions", "u_owner", map[string]any{
		"question": question, "tags": []string{},
	})
	if banked.Code != http.StatusCreated {
		t.Fatalf("bank a question: status = %d body=%s", banked.Code, banked.Body.String())
	}
	var item struct{ ID string }
	_ = json.Unmarshal(banked.Body.Bytes(), &item)
	quiz := doReq(t, h, http.MethodPost, "/api/quizzes", "u_owner", map[string]any{
		"name": fmt.Sprintf("Bank copy %d", time.Now().UnixNano()), "workspaceId": "ws_e2e_private", "topics": []string{},
		"questions": []map[string]any{question},
	})
	if quiz.Code != http.StatusCreated {
		t.Fatalf("create quiz: status = %d body=%s", quiz.Code, quiz.Body.String())
	}
	var paper struct{ ID string }
	_ = json.Unmarshal(quiz.Body.Bytes(), &paper)
	t.Cleanup(func() { doReq(t, h, http.MethodDelete, "/api/quizzes/"+paper.ID, "u_owner", nil) })

	path := "/api/quizzes/" + paper.ID + "/bank-questions"
	body := map[string]any{"bankId": bank.ID, "questionIds": []string{item.ID}}
	rec := doReq(t, h, http.MethodPost, path, "u_editor", body)
	var out struct {
		Questions []map[string]any `json:"questions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || rec.Code != http.StatusOK ||
		len(out.Questions) != 1 || out.Questions[0]["id"] == "q1" {
		t.Fatalf("an editor copies: status = %d body=%s", rec.Code, rec.Body.String())
	}
	if rec := doReq(t, h, http.MethodPost, path, "u_viewer", body); rec.Code != http.StatusNotFound {
		t.Fatalf("a viewer copies: status = %d body=%s", rec.Code, rec.Body.String())
	}
}

// The routes the MCP bank tools need (todo-question-banks-mcp.md §5): a
// write names the images it left out, ids reads questions in the order asked
// (at most 150), and a new quiz is filed in a topic of its workspace only.
func TestItemBankRoutesForAgents(t *testing.T) {
	h := openShareAPI(t, pipeline.New("http://127.0.0.1:1", ""))
	classForTest(t)
	made := doReq(t, h, http.MethodPost, "/api/item-banks", "u_owner", map[string]any{
		"name": fmt.Sprintf("Agent bank %d", time.Now().UnixNano()), "description": "", "workspaceId": "ws_e2e_private",
	})
	if made.Code != http.StatusCreated {
		t.Fatalf("make a bank: status = %d body=%s", made.Code, made.Body.String())
	}
	var bank struct{ ID string }
	_ = json.Unmarshal(made.Body.Bytes(), &bank)
	t.Cleanup(func() { doReq(t, h, http.MethodDelete, "/api/item-banks/"+bank.ID, "u_owner", nil) })
	question := func(text string, blocks ...map[string]any) map[string]any {
		return map[string]any{"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters",
			"parts": []map[string]any{{"id": "p1", "blocks": append([]map[string]any{{"type": "text", "text": text}}, blocks...),
				"answer": map[string]any{"type": "short", "accepted": []string{"osmosis"}}, "marks": 1, "solution": []any{}}}}
	}
	var ids []string
	for i, q := range []map[string]any{
		question("First"),
		question("Second", map[string]any{"type": "image", "image": map[string]any{"assetId": "asset_nowhere"},
			"width": 40, "height": 30, "description": "Gone"}),
		question("Third"),
	} {
		rec := doReq(t, h, http.MethodPost, "/api/item-banks/"+bank.ID+"/questions", "u_owner", map[string]any{"question": q, "tags": []string{}})
		var out struct {
			ID            string
			DroppedAssets []struct{ QuestionID, AssetID string }
		}
		if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &out) != nil || out.DroppedAssets == nil ||
			(i == 1) != (len(out.DroppedAssets) == 1) || (i == 1 && out.DroppedAssets[0] != struct{ QuestionID, AssetID string }{out.ID, "asset_nowhere"}) {
			t.Fatalf("question %d: status = %d body=%s", i, rec.Code, rec.Body.String())
		}
		ids = append(ids, out.ID)
	}

	rec := doReq(t, h, http.MethodGet, "/api/item-banks/"+bank.ID+"/questions?ids="+ids[2]+","+ids[0]+",bq_other", "u_editor", nil)
	var page struct {
		Items []struct{ ID string }
		Total int
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &page) != nil || page.Total != 2 ||
		len(page.Items) != 2 || page.Items[0].ID != ids[2] || page.Items[1].ID != ids[0] {
		t.Fatalf("ids: status = %d body=%s", rec.Code, rec.Body.String())
	}
	many := make([]string, 151)
	for i := range many {
		many[i] = fmt.Sprintf("bq_%d", i)
	}
	if rec := doReq(t, h, http.MethodGet, "/api/item-banks/"+bank.ID+"/questions?ids="+strings.Join(many, ","), "u_editor", nil); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("151 ids: status = %d body=%s", rec.Code, rec.Body.String())
	}

	quiz := func(topic string) *httptest.ResponseRecorder {
		return doReq(t, h, http.MethodPost, "/api/item-banks/"+bank.ID+"/quizzes", "u_owner", map[string]any{
			"workspaceId": "ws_e2e_private", "questionIds": ids[:1], "title": "Filed", "topicId": topic,
		})
	}
	rec = quiz("ch_e2e_private")
	var filed struct {
		ID            string
		TopicID       *string
		DroppedAssets []any
	}
	if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &filed) != nil || filed.TopicID == nil ||
		*filed.TopicID != "ch_e2e_private" || filed.DroppedAssets == nil {
		t.Fatalf("a quiz in a topic: status = %d body=%s", rec.Code, rec.Body.String())
	}
	t.Cleanup(func() { doReq(t, h, http.MethodDelete, "/api/quizzes/"+filed.ID, "u_owner", nil) })
	if rec := quiz("ch_nowhere"); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("a topic of no workspace: status = %d body=%s", rec.Code, rec.Body.String())
	}
}
