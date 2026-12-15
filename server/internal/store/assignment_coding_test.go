package store

import (
	"testing"
	"time"
)

func TestCodingDraftWaitsForStaff(t *testing.T) {
	key := map[string]any{"type": "coding", "hidden": []any{map[string]any{"input": "i", "expected": "o"}}}
	part := map[string]any{"id": "p", "marks": 2.0, "answer": key}
	q := map[string]any{"id": "q", "parts": []any{part}}
	draft := map[string]any{"source": "def solve(x): return x"}
	graded, given := gradeAttempt([]map[string]any{q}, map[string]any{"p": draft})
	if _, _, marks, count := attemptTotals(graded); count != 1 || marks != 2 || given["p"] == nil {
		t.Fatal(graded, given)
	}
	// The member's submit waits for their browser; the server's own, for staff.
	waiting := graded[0]["parts"].([]any)[0].(map[string]any)
	if !codingWaits(waiting) {
		t.Fatal(waiting)
	}
	if staffOnlyCoding(graded); codingWaits(waiting) || waiting["pending"] != true {
		t.Fatal(waiting)
	}
	if _, err := applyPartMarks(graded[0], []AssignmentPartMark{{PartID: "p", Mark: new(1.0)}}, "teacher", time.Now()); err != nil {
		t.Fatal(err)
	}
	if score, _, _, count := attemptTotals(graded); count != 0 || score != 1 {
		t.Fatal(graded)
	}
}
