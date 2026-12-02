package store

import (
	"context"
	"slices"
	"testing"
	"time"
)

// Epo 2026-12-02: a graded quiz is live for a member it went to while their
// attempt runs, or while it is open and they have submitted none; its own
// quiz, its attached files and their answer uploads go with it. Staff and an
// unmarked assignment are never held; a submission or the close ends it.
func TestMCPLiveQuizIDs(t *testing.T) {
	f := newAssignmentFixture(t, "mcp-live-quiz")
	ctx := context.Background()
	now := time.Now().UTC()
	graded, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	task := f.form(t, now.Add(time.Hour))
	task.Kind, task.Title, task.QuizID = "unmarked", "Read", ""
	unmarked, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, task, now)
	if err != nil {
		t.Fatal(err)
	}
	var quiz string
	if err := f.s.pool.QueryRow(ctx, `SELECT id FROM materials WHERE assignment_id=$1`, graded.ID).Scan(&quiz); err != nil {
		t.Fatal(err)
	}
	file := func(name string) string {
		made, err := f.s.createReadyFile(ctx, f.ws.ID, f.user, name, "pdf", nil, "", 1, "sources/"+uid("f"))
		if err != nil {
			t.Fatal(err)
		}
		return made.ID
	}
	paper, reading, answers := file("paper.pdf"), file("reading.pdf"), file("answers.pdf")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO assignment_files (assignment_id, file_id, position)
		VALUES ($1, $2, 0), ($3, $4, 0)`, graded.ID, paper, unmarked.ID, reading); err != nil {
		t.Fatal(err)
	}
	every := []string{graded.ID, quiz, paper, unmarked.ID, reading, answers}
	live := func(user string, ids ...string) []string {
		t.Helper()
		got, err := f.s.MCPLiveQuizIDs(ctx, user, ids)
		if err != nil {
			t.Fatal(err)
		}
		slices.Sort(got)
		return got
	}
	sorted := func(ids ...string) []string { slices.Sort(ids); return ids }

	// Open and not started: the quiz, its own quiz and its paper.
	if got := live(f.viewer, every...); !slices.Equal(got, sorted(graded.ID, quiz, paper)) {
		t.Fatalf("open, not started = %v", got)
	}
	for _, staff := range []string{f.user, f.editor} {
		if got := live(staff, every...); len(got) != 0 {
			t.Fatalf("staff %s held = %v", staff, got)
		}
	}
	// Running: their attempt and the paper they upload as answers too, never
	// another member's attempt.
	run, err := f.s.StartAssignment(ctx, f.viewer, graded.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE files SET attempt_id=$1, workspace_id=NULL, submission_position=0 WHERE id=$2`, run.ID, answers); err != nil {
		t.Fatal(err)
	}
	if got := live(f.viewer, run.ID, answers); !slices.Equal(got, sorted(run.ID, answers)) {
		t.Fatalf("running = %v", got)
	}
	if got := live(f.other, run.ID, answers, graded.ID); !slices.Equal(got, []string{graded.ID}) {
		t.Fatalf("another member = %v", got)
	}
	// Submitted: the app's release rules decide from here; the other member,
	// open and not submitted, is still held until it closes.
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{}, now); err != nil {
		t.Fatal(err)
	}
	if got := live(f.viewer, append(every, run.ID)...); len(got) != 0 {
		t.Fatalf("after submitting = %v", got)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, graded.ID, true, now); err != nil {
		t.Fatal(err)
	}
	if got := live(f.other, every...); len(got) != 0 {
		t.Fatalf("closed, never started = %v", got)
	}
}
