package store

import (
	"context"
	"strconv"
	"strings"
	"testing"
	"time"
)

const squareTemplate = `{"prompt":"Square {x}","solution":"","variables":[{"name":"x","values":[2,3,4,5,6,7,8,9]}],"answers":[["x","2","^"]],"tolerance":0,"percent":false}`

// calculatedAssignment publishes one calculated question, Square x, as the
// editor stores it: the template with its first example.
func calculatedAssignment(t *testing.T, f assignmentFixture, now time.Time, edit func(*AssignmentForm)) Assignment {
	t.Helper()
	form := f.form(t, now.Add(time.Hour))
	form.Questions = []map[string]any{{"id": "qc", "stem": []any{}, "layout": "paper", "labels": "letters", "parts": []any{map[string]any{
		"id": "pc", "blocks": []any{map[string]any{"type": "text", "text": "Square 2"}}, "solution": []any{}, "marks": 1.0,
		"answer": map[string]any{"type": "short", "accepted": []any{"4"}}, "calculation": squareTemplate}}}}
	if edit != nil {
		edit(&form)
	}
	created, err := f.s.makeAssignment(context.Background(), f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	return created
}

// shownSquare is the right answer to the member's own Square x.
func shownSquare(t *testing.T, questions []map[string]any) (string, string) {
	t.Helper()
	part := questions[0]["parts"].([]any)[0].(map[string]any)
	prompt := part["blocks"].([]any)[0].(map[string]any)["text"].(string)
	x, err := strconv.Atoi(strings.TrimPrefix(prompt, "Square "))
	if err != nil || part["calculation"] != nil {
		t.Fatalf("shown part = %v", part)
	}
	return prompt, strconv.Itoa(x * x)
}

// storedTemplate says whether the attempt's stored questions keep the template.
func storedTemplate(t *testing.T, f assignmentFixture, attemptID string) bool {
	t.Helper()
	var stored string
	if err := f.s.pool.QueryRow(context.Background(), `SELECT questions::text FROM attempts WHERE id=$1`, attemptID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	return strings.Contains(stored, `"calculation"`)
}

// A member's calculated question is read, submitted and marked with the
// numbers their attempt picked (Epo 2026-12-21).
func TestCalculatedAttemptMarksTheMembersNumbers(t *testing.T) {
	f := newAssignmentFixture(t, "calculated")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	created := calculatedAssignment(t, f, now, nil)
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	_, answer := shownSquare(t, run.Questions)
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{"pc": answer}, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	result, err := f.s.GetAssignmentAttempt(ctx, f.user, run.ID, now.Add(time.Minute))
	if err != nil || result.Correct != 1 || result.Total != 1 || storedTemplate(t, f, run.ID) {
		t.Fatalf("result %v of %v, err %v", result.Correct, result.Total, err)
	}
}

// A paper submission lists and reads the member's numbers, and its result holds
// no template (Epo 2026-12-21, C-H1).
func TestCalculatedPaperReadsTheMembersNumbers(t *testing.T) {
	f := newAssignmentFixture(t, "calculated-paper")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	created := calculatedAssignment(t, f, now, func(form *AssignmentForm) { form.AllowUploads = true })
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, true, now)
	if err != nil || run.Paper != PaperUpload {
		t.Fatalf("start = %+v, err %v", run.Paper, err)
	}
	prompt, answer := shownSquare(t, run.Questions)
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{}, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	paper, err := f.s.GetPaper(ctx, run.ID)
	if err != nil || !strings.Contains(paper.Parts[0].Listing, prompt) || storedTemplate(t, f, run.ID) {
		t.Fatalf("listing %+v, err %v", paper.Parts, err)
	}
	if err := f.s.SavePaperRead(ctx, run.ID, map[string]PaperFinding{"pc": {Pages: []int{1}, Answer: answer}}, now.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	read, err := f.s.GetAssignmentAttempt(ctx, f.user, run.ID, now.Add(2*time.Minute))
	if err != nil || read.Paper != PaperRead || read.Correct != 1 || storedTemplate(t, f, run.ID) {
		t.Fatalf("read = %s, correct %v, err %v", read.Paper, read.Correct, err)
	}
}
