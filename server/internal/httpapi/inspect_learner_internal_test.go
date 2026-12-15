package httpapi

import (
	"encoding/json"
	"fmt"
	"slices"
	"testing"
)

// A learner's quiz read through the inspect route keeps one order per user
// and quiz, so a long question read a page at a time with fetch's block_id
// reads the same on every page (Epo 2026-12-15).
func TestLearnerInspectedQuestionsKeepOneOrder(t *testing.T) {
	items := []any{}
	for i := range 12 {
		items = append(items, fmt.Sprintf("step %d", i))
	}
	question, _ := json.Marshal(map[string]any{"id": "q1", "stem": []any{}, "parts": []any{map[string]any{
		"id": "q1:p1", "blocks": []any{}, "answer": map[string]any{"type": "ordering", "items": items},
	}}})
	child, _ := json.Marshal(map[string]any{"id": "q1", "type": "quiz_question", "text": string(question)})
	read := func(seed string) string {
		out, err := learnerInspectedQuestions([]json.RawMessage{child}, seed)
		if err != nil {
			t.Fatal(err)
		}
		return string(out[0])
	}
	first := read("u_viewer/qz_1")
	reads := []string{}
	for range 5 {
		reads = append(reads, read("u_viewer/qz_1"))
	}
	if slices.ContainsFunc(reads, func(r string) bool { return r != first }) {
		t.Fatal("the same learner read the question in two orders")
	}
}
