package httpapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

// A review check grades a calculated question's first example on its own
// copy: the study cache keeps the template (Epo 2026-12-21, C-H2).
func TestReviewCheckOfACalculatedQuestion(t *testing.T) {
	h, st, _ := openGradingAPI(t, "full")
	const template = `{"prompt":"Square {x}","solution":"","variables":[{"name":"x","values":[2,3,4]}],"answers":[["x","2","^"]],"tolerance":0,"percent":false}`
	quiz := doReq(t, h, http.MethodPost, "/api/quizzes", "u_owner", map[string]any{
		"name": fmt.Sprintf("Calculated review %d", time.Now().UnixNano()), "workspaceId": "ws_e2e_private", "topics": []string{},
		"questions": []map[string]any{{
			"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters",
			"parts": []map[string]any{{
				"id": "p1", "blocks": []map[string]any{{"type": "text", "text": "Square 2"}}, "solution": []any{}, "marks": 1,
				"answer": map[string]any{"type": "short", "accepted": []string{"4"}}, "calculation": template,
			}},
		}},
	})
	if quiz.Code != http.StatusCreated {
		t.Fatalf("create quiz: status = %d body=%s", quiz.Code, quiz.Body.String())
	}
	var made struct{ ID string }
	_ = json.Unmarshal(quiz.Body.Bytes(), &made)
	t.Cleanup(func() { doReq(t, h, http.MethodDelete, "/api/quizzes/"+made.ID, "u_owner", nil) })
	for range 2 {
		rec := doReq(t, h, http.MethodPost, "/api/review/check", "u_owner", map[string]any{
			"materialId": made.ID, "itemId": "q1", "answers": map[string]any{"p1": "4"},
		})
		var graded struct{ Correct, Total float64 }
		_ = json.Unmarshal(rec.Body.Bytes(), &graded)
		if rec.Code != http.StatusOK || graded.Correct != 1 || strings.Contains(rec.Body.String(), `"calculation"`) {
			t.Fatalf("review check: status = %d body=%s", rec.Code, rec.Body.String())
		}
	}
	cached, _, err := st.ReviewQuestion(context.Background(), made.ID, "q1")
	if err != nil || cached["parts"].([]any)[0].(map[string]any)["calculation"] != template {
		t.Fatalf("the study cache's question = %v, err %v", cached, err)
	}
}
