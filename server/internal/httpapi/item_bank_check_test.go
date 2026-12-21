package httpapi

import (
	"strings"
	"testing"
)

// The item bank route holds a calculated part to its template's first
// example, as quiz writes do (Epo 2026-12-21, "Bank template check").
func TestBankQuestionHoldsACalculatedPartToItsExample(t *testing.T) {
	question := func(blocks ...string) map[string]any {
		texts := []any{}
		for _, text := range blocks {
			texts = append(texts, map[string]any{"type": "text", "text": text})
		}
		return map[string]any{"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters", "parts": []any{
			map[string]any{"id": "p1", "blocks": texts, "marks": 1.0, "solution": []any{},
				"answer":      map[string]any{"type": "short", "accepted": []any{"1"}},
				"calculation": `{"prompt":"Add {a}","variables":[{"name":"a","values":[1,2]}],"answers":[["a"]],"tolerance":0}`}}}
	}
	if _, err := checkBankQuestion(ItemBankQuestionReq{Question: question("Add 1")}); err != nil {
		t.Fatal(err)
	}
	_, err := checkBankQuestion(ItemBankQuestionReq{Question: question("Add 1", "See the figure")})
	if err == nil || !strings.Contains(err.Error(), "a calculated part's text and explanation come from its calculation") {
		t.Fatal(err)
	}
}
