package httpapi

import (
	"context"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Study leaves out a question its learner view refuses and shows the rest, as
// it leaves out a refused quiz (Epo 2026-12-21, "Study leaves it out").
func TestStudyLeavesOutAQuestionItCannotShow(t *testing.T) {
	part := func(calculation string) map[string]any {
		return map[string]any{"id": "p1", "blocks": []any{map[string]any{"type": "text", "text": "Add 1"}},
			"marks": 1.0, "solution": []any{}, "answer": map[string]any{"type": "short", "accepted": []any{"1"}},
			"calculation": calculation}
	}
	question := func(calculation string) map[string]any {
		return map[string]any{"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters", "parts": []any{part(calculation)}}
	}
	good := `{"prompt":"Add {a}","variables":[{"name":"a","values":[1,2]}],"answers":[["a"]],"tolerance":0}`
	bad := strings.Replace(good, `"answers"`, `"x"`, 1)
	items := learnerItems(context.Background(), []store.ReviewItem{
		{ItemID: "good", Question: question(good)}, {ItemID: "card"}, {ItemID: "bad", Question: question(bad)},
	}, reviewQuestion)
	if len(items) != 2 || items[0].ItemID != "good" || items[1].ItemID != "card" {
		t.Fatalf("items = %+v", items)
	}
	answer := items[0].Question["parts"].([]any)[0].(map[string]any)["answer"].(map[string]any)
	if _, keyed := answer["accepted"]; keyed {
		t.Fatalf("question = %v, want it answer-free", items[0].Question)
	}
}
