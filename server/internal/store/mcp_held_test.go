package store

import (
	"context"
	"slices"
	"testing"
	"time"
)

// Epo 2026-12-02: a graded quiz is live for a member it went to while their
// attempt runs, or while it is open and they have submitted none; its own
// quiz, its question paper and their answer uploads go with it. Staff and an
// unmarked assignment are never held live; a submission or the close ends it.
func TestMCPHeldIDsLiveQuiz(t *testing.T) {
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
	// Its questions show a hidden film and one members see in Files.
	hidden, shown := filmCopyFilm(t, f.s, f.ws.ID, f.user, "exam.cmv", 1, true), filmCopyFilm(t, f.s, f.ws.ID, f.user, "class.cmv", 1, false)
	other := filmCopyFilm(t, f.s, f.ws.ID, f.user, "other.cmv", 1, false)
	if _, err := f.s.pool.Exec(ctx, `UPDATE assignments SET questions=jsonb_set(questions, '{0,stem}', jsonb_build_array(
		jsonb_build_object('type','film','fileId',$2::text), jsonb_build_object('type','film','fileId',$3::text))) WHERE id=$1`,
		graded.ID, hidden, shown); err != nil {
		t.Fatal(err)
	}
	every := []string{graded.ID, quiz, paper, hidden, shown, unmarked.ID, reading, other, answers}
	held := func(user string, ids ...string) MCPHeld {
		t.Helper()
		got, err := f.s.MCPHeldIDs(ctx, user, ids)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	sorted := func(ids ...string) []string { slices.Sort(ids); return ids }

	// Open and not started: the quiz, its own quiz, its paper and its films
	// (Epo 2026-12-23, "Every film in the quiz").
	if got := held(f.viewer, every...); !slices.Equal(got.Live, sorted(graded.ID, quiz, paper, hidden, shown)) || got.Unreleased != nil {
		t.Fatalf("open, not started = %+v", got)
	}
	for _, staff := range []string{f.user, f.editor} {
		if got := held(staff, every...); got.Any() {
			t.Fatalf("staff %s held = %+v", staff, got)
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
	if got := held(f.viewer, run.ID, answers); !slices.Equal(got.Live, sorted(run.ID, answers)) || got.Unreleased != nil {
		t.Fatalf("running = %+v", got)
	}
	if got := held(f.other, run.ID, answers, graded.ID); !slices.Equal(got.Live, []string{graded.ID}) || got.Unreleased != nil {
		t.Fatalf("another member = %+v", got)
	}
	// Submitted: no longer live, though their own work waits for its
	// release; the other member, open and not submitted, is still held
	// until it closes.
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{}, now); err != nil {
		t.Fatal(err)
	}
	if got := held(f.viewer, append(every, run.ID)...); got.Live != nil || !slices.Equal(got.Unreleased, sorted(run.ID, answers)) {
		t.Fatalf("after submitting = %+v", got)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, graded.ID, true, now); err != nil {
		t.Fatal(err)
	}
	if got := held(f.other, every...); got.Any() {
		t.Fatalf("closed, never started = %+v", got)
	}
}

// Epo 2026-12-02 ("yea sure on the rule"): a member's own submitted work (an
// attempt and its paper's files, a hand-in's files) is held until its
// assignment has closed, its grades show (automatic, or manual and released)
// and, for a graded quiz, Show answers is not Never. Staff are never held.
func TestMCPHeldIDsUnreleasedWork(t *testing.T) {
	f := newAssignmentFixture(t, "mcp-unreleased")
	ctx := context.Background()
	now := time.Now().UTC()
	form := f.form(t, now.Add(time.Hour))
	form.AllowUploads = true
	graded, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	handIn := unmarkedHandIn(t, f, now)
	run, err := f.s.StartAssignment(ctx, f.viewer, graded.ID, true, now)
	if err != nil {
		t.Fatal(err)
	}
	paper := addPaperFile(t, f, run.ID, "answers.pdf", "pdf", now).ID
	report := addHandInFile(t, f, handIn.ID, f.viewer, now).ID
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{}, now); err != nil {
		t.Fatal(err)
	}
	set := func(id, columns string) {
		t.Helper()
		if _, err := f.s.pool.Exec(ctx, `UPDATE assignments SET `+columns+` WHERE id=$1`, id); err != nil {
			t.Fatal(err)
		}
	}
	own := []string{run.ID, paper, report}
	unreleased := func(user string) []string {
		t.Helper()
		got, err := f.s.MCPHeldIDs(ctx, user, own)
		if err != nil {
			t.Fatal(err)
		}
		if got.Live != nil {
			t.Fatalf("live = %v", got.Live)
		}
		return got.Unreleased
	}
	sorted := func(ids ...string) []string { slices.Sort(ids); return ids }
	for _, step := range []struct {
		name               string
		quizSet, handInSet string
		want               []string
	}{
		{"before the close", "", "", sorted(run.ID, paper, report)},
		{"closed", "closed_at=now()", "closed_at=now()", nil},
		{"closed, grades held for release", "grades_shown='manual'", "grades_shown='manual'", sorted(run.ID, paper, report)},
		{"grades released", "grades_released_at=now()", "grades_released_at=now()", nil},
		// Show answers is a graded quiz's alone.
		{"Show answers never", "answers_shown='never'", "answers_shown='never'", sorted(run.ID, paper)},
		{"Show answers on close", "answers_shown='closed'", "", nil},
		{"closed at the due date under No late", "closed_at=NULL, no_late=true, due_at=now() - interval '1 minute'",
			"closed_at=NULL, no_late=true, due_at=now() - interval '1 minute'", nil},
	} {
		if step.quizSet != "" {
			set(graded.ID, step.quizSet)
		}
		if step.handInSet != "" {
			set(handIn.ID, step.handInSet)
		}
		if got := unreleased(f.viewer); !slices.Equal(got, step.want) {
			t.Fatalf("%s: held %v, want %v", step.name, got, step.want)
		}
	}
	// Staff, and another member (whose ids these are not), are never held.
	set(graded.ID, "closed_at=NULL, no_late=false")
	set(handIn.ID, "closed_at=NULL, no_late=false")
	if got := unreleased(f.viewer); len(got) != 3 {
		t.Fatalf("reopened = %v", got)
	}
	for _, user := range []string{f.user, f.editor, f.other} {
		if got := unreleased(user); got != nil {
			t.Fatalf("%s held = %v", user, got)
		}
	}
	// The member's paper files name their attempt.
	files, err := f.s.MCPPaperFiles(ctx, f.viewer, graded.ID)
	if err != nil || len(files) != 1 || files[0].AttemptID != run.ID || files[0].ID != paper || files[0].Name != "answers.pdf" {
		t.Fatalf("paper files = %+v, %v", files, err)
	}
	named, err := f.s.MCPSubmissionFile(ctx, report, handIn.ID, false)
	if err != nil || named.Name != "write-up.pdf" || named.WorkspaceID != f.ws.ID {
		t.Fatalf("hand-in file = %+v, %v", named, err)
	}
	if _, err := f.s.MCPSubmissionFile(ctx, report, run.ID, true); err != ErrNotFound {
		t.Fatalf("a hand-in's file as a paper's = %v", err)
	}
}
