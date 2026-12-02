package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

// billedBytes is what user pays for members' submitted work (migration 0202):
// a drawing's board and pictures, never its kept picture (migration 0207).
func billedBytes(t *testing.T, f assignmentFixture, user string) int64 {
	t.Helper()
	var n int64
	if err := f.s.pool.QueryRow(context.Background(), `SELECT
		COALESCE((SELECT sum(size_bytes) FROM files WHERE billed_to=$1), 0) +
		COALESCE((SELECT sum(board_bytes + picture_bytes) FROM drawings WHERE billed_to=$1), 0)`,
		user).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// TestGradedQuizBillsSubmittedCanvasAtClose (Epo 2026-12-01): members' canvas
// answers are free until the hand close bills the submitted ones as a whole to
// the maker; reopening keeps the bill and a later submission joins it; the
// maker leaving moves it to the class owner, and deleting the quiz gives it
// back. Members are never charged, and the meters agree with the recount.
func TestGradedQuizBillsSubmittedCanvasAtClose(t *testing.T) {
	f := newAssignmentFixture(t, "bill-canvas")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	used := func(user string) int64 { return storageUsed(t, f, user) }
	form := f.formBy(t, f.editor, now.Add(time.Hour))
	form.Questions = drawingFrozen(t)
	created, err := f.s.makeAssignment(ctx, f.editor, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	draw := func(user string, size int64) string {
		run, err := f.s.StartAssignment(ctx, user, created.ID, false, now)
		if err != nil {
			t.Fatal(err)
		}
		board := DrawingObject{Key: "drawings/" + run.ID + "/board.ydoc", Bytes: size, Type: "application/octet-stream"}
		if _, err := f.s.SaveAssignmentDrawing(ctx, user, run.ID, "p4", board, nil, nil, now); err != nil {
			t.Fatal(err)
		}
		return run.ID
	}
	submit := func(user, run string, at time.Time) {
		if _, err := f.s.SubmitAssignmentAttempt(ctx, user, run, map[string]any{}, at); err != nil {
			t.Fatal(err)
		}
	}
	viewerRun, otherRun := draw(f.viewer, 1000), draw(f.other, 700)
	submit(f.viewer, viewerRun, now.Add(time.Minute))
	maker, owner, viewer, other := used(f.editor), used(f.user), used(f.viewer), used(f.other)
	if billedBytes(t, f, f.editor) != 0 {
		t.Fatal("billed before the close")
	}

	if _, err := f.s.SetAssignmentClosed(ctx, f.editor, created.ID, true, now.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if used(f.editor) != maker+1000 || billedBytes(t, f, f.editor) != 1000 {
		t.Fatalf("after the close the maker's meter = %d, want %d", used(f.editor), maker+1000)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.editor, created.ID, false, now.Add(3*time.Minute)); err != nil {
		t.Fatal(err)
	}
	submit(f.other, otherRun, now.Add(4*time.Minute))
	if used(f.editor) != maker+1700 {
		t.Fatalf("after a late submission the maker's meter = %d, want %d", used(f.editor), maker+1700)
	}
	if used(f.viewer) != viewer || used(f.other) != other {
		t.Fatal("a member was charged for their answers")
	}

	if _, _, err := f.s.RemoveWorkspaceMemberWithResult(ctx, f.user, f.ws.ID, f.editor); err != nil {
		t.Fatal(err)
	}
	if billedBytes(t, f, f.editor) != 0 || billedBytes(t, f, f.user) != 1700 || used(f.user) < owner+1700 {
		t.Fatalf("after the maker left: maker billed %d, owner billed %d", billedBytes(t, f, f.editor), billedBytes(t, f, f.user))
	}
	used(f.editor)
	if err := f.s.DeleteAssignment(ctx, f.user, created.ID); err != nil {
		t.Fatal(err)
	}
	if billedBytes(t, f, f.user) != 0 || used(f.user) > owner {
		t.Fatalf("after deleting it the owner's meter = %d, want at most %d", used(f.user), owner)
	}
}

// TestAssignmentBillsAtItsDueDateAndClosesForGood (Epo 2026-12-01): the sweep
// bills an Assignment's handed-in files to its maker at the due date, later
// hand-ins as they come; a member's files never handed in stay free and go a
// day after the close; 30 days after the bill the sweep closes a reopened one
// for good and Reopen is refused.
func TestAssignmentBillsAtItsDueDateAndClosesForGood(t *testing.T) {
	f := newAssignmentFixture(t, "bill-handin")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	used := func(user string) int64 { return storageUsed(t, f, user) }
	late := newBlobTestUser(t, f.s, "bill-handin-late")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'viewer')`,
		f.ws.ID, late); err != nil {
		t.Fatal(err)
	}
	due := now.Add(time.Hour)
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, AssignmentForm{Kind: AssignmentUnmarked, Title: "Lab write-up",
		DueAt: &due, Attempts: 1, AssignAll: true, Marking: MarkingAIApprove, ShowAnswers: AnswersAfterClose,
		ShowGrades: GradesAutomatic, Files: []AssignmentFileRef{}, AllowUploads: true}, now)
	if err != nil {
		t.Fatal(err)
	}
	upload := func(user string, size int64) string {
		session, err := f.s.CreateUploadSession(ctx, NewUploadSession{
			ID: uid("up"), CreatedBy: user, ObjectPath: "sources/" + uid("blob"), FinalPath: "sources/" + uid("blob"),
			Name: "write-up.pdf", Kind: "pdf", ContentType: "application/pdf", DeclaredSize: size, ParseMode: "none",
			ExpiresAt: now.Add(time.Hour), HandInID: created.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		file, err := f.s.FinalizeUploadSession(ctx, user, session.ID, "etag", "", "")
		if err != nil {
			t.Fatal(err)
		}
		return file.ID
	}
	handIn := func(user string, at time.Time) {
		if err := f.s.SetAssignmentDone(ctx, user, created.ID, true, at); err != nil {
			t.Fatal(err)
		}
	}
	sweep := func(at time.Time) (int, int, int) {
		billed, closed, removed, err := f.s.SweepAssignmentBills(ctx, 100, at)
		if err != nil {
			t.Fatal(err)
		}
		return billed, closed, removed
	}
	upload(f.viewer, 2048)
	handIn(f.viewer, now.Add(time.Minute))
	upload(f.other, 1024)
	leftover := upload(late, 512)
	owner := used(f.user)

	if billed, _, _ := sweep(now.Add(30 * time.Minute)); billed != 0 || used(f.user) != owner {
		t.Fatal("billed before its due date")
	}
	billedAt := due.Add(time.Minute)
	if billed, _, _ := sweep(billedAt); billed != 1 || used(f.user) != owner+2048 {
		t.Fatalf("after its due date the maker's meter = %d, want %d", used(f.user), owner+2048)
	}
	handIn(f.other, due.Add(2*time.Minute))
	if used(f.user) != owner+3072 {
		t.Fatalf("after a late hand-in the maker's meter = %d, want %d", used(f.user), owner+3072)
	}
	if used(late) != 0 || used(f.viewer) != 0 {
		t.Fatal("a member was charged for a hand-in")
	}
	// Billed but still taking late work: nothing is removed.
	if _, _, removed := sweep(due.Add(25 * time.Hour)); removed != 0 {
		t.Fatal("removed a file from an open assignment")
	}

	closedAt := due.Add(time.Hour)
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, true, closedAt); err != nil {
		t.Fatal(err)
	}
	if _, _, removed := sweep(closedAt.Add(23 * time.Hour)); removed != 0 {
		t.Fatal("a file never handed in went within a day of the close")
	}
	if _, _, removed := sweep(closedAt.Add(25 * time.Hour)); removed != 1 {
		t.Fatalf("removed %d files a day after the close, want 1", removed)
	}
	var kept bool
	if err := f.s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM files WHERE id=$1)`, leftover).Scan(&kept); err != nil || kept {
		t.Fatalf("the file never handed in is kept: %v, err %v", kept, err)
	}
	if used(f.user) != owner+3072 {
		t.Fatal("the bill changed with the leftover gone")
	}

	reopened := closedAt.Add(25 * time.Hour)
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, false, reopened); err != nil {
		t.Fatal(err)
	}
	hard := billedAt.Add(assignmentHardClose)
	if _, closed, _ := sweep(hard.Add(-time.Minute)); closed != 0 {
		t.Fatal("closed for good before 30 days")
	}
	if _, closed, _ := sweep(hard.Add(time.Minute)); closed != 1 {
		t.Fatalf("closed %d for good, want 1", closed)
	}
	got, err := f.s.GetAssignment(ctx, f.user, created.ID, hard.Add(time.Minute))
	if err != nil || !got.Closed || !got.ClosedForGood || got.ClosedAt == nil || !got.ClosedAt.Equal(hard) {
		t.Fatalf("after the hard close = closed %v, for good %v, at %v, err %v", got.Closed, got.ClosedForGood, got.ClosedAt, err)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, false, hard.Add(time.Minute)); !errors.Is(err, ErrAssignmentClosedForGood) {
		t.Fatalf("reopened past the hard close: %v", err)
	}
}

// TestFullStorageRefusesNewAssignments (Epo 2026-12-01): a maker whose storage
// is full makes no Assignment or graded quiz, and their draft publishes for
// nobody; it bills its maker whoever publishes it.
func TestFullStorageRefusesNewAssignments(t *testing.T) {
	f := newAssignmentFixture(t, "bill-full")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	graded := f.formBy(t, f.editor, now.Add(time.Hour))
	drafted := f.formBy(t, f.editor, now.Add(time.Hour))
	drafted.Draft, drafted.Questions = true, nil
	draft, err := f.s.makeAssignment(ctx, f.editor, f.ws.ID, drafted, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE user_storage SET used_bytes=$2 WHERE user_id=$1`,
		f.editor, mustPlanLimits(t, f.s, PlanFree).StorageBytes); err != nil {
		t.Fatal(err)
	}
	var quota *QuotaExceededError
	if _, err := f.s.makeAssignment(ctx, f.editor, f.ws.ID, graded, now); !errors.As(err, &quota) {
		t.Fatalf("a graded quiz on full storage = %v", err)
	}
	if _, err := f.s.makeAssignment(ctx, f.editor, f.ws.ID, AssignmentForm{Kind: AssignmentUnmarked, Title: "Lab",
		Attempts: 1, AssignAll: true, Marking: MarkingAIApprove, ShowAnswers: AnswersAfterClose, ShowGrades: GradesAutomatic,
		Files: []AssignmentFileRef{}}, now); !errors.As(err, &quota) {
		t.Fatalf("an Assignment on full storage = %v", err)
	}
	if _, err := f.s.PublishAssignment(ctx, f.editor, draft.ID, frozenFixture(t), now); !errors.As(err, &quota) {
		t.Fatalf("publishing on full storage = %v", err)
	}
	// Its maker pays whoever publishes it (Epo 2026-12-01, "whoever do the
	// draft/maker, not publisher"), so the owner can't publish it either.
	if _, err := f.s.PublishAssignment(ctx, f.user, draft.ID, frozenFixture(t), now); !errors.As(err, &quota) || quota.UserID != f.editor {
		t.Fatalf("the owner publishing a full maker's draft = %v", err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE user_storage SET used_bytes=0 WHERE user_id=$1`, f.editor); err != nil {
		t.Fatal(err)
	}
	published, err := f.s.PublishAssignment(ctx, f.user, draft.ID, frozenFixture(t), now)
	if err != nil {
		t.Fatal(err)
	}
	var payer string
	if err := f.s.pool.QueryRow(ctx, `SELECT bill_to FROM assignments WHERE id=$1`, draft.ID).Scan(&payer); err != nil || payer != f.editor {
		t.Fatalf("the published draft bills %q, err %v", payer, err)
	}
	if published.Manage == nil || published.Manage.BilledToMe {
		t.Fatal("the publisher reads as its payer")
	}
	mine, err := f.s.GetAssignment(ctx, f.editor, draft.ID, now)
	if err != nil || mine.Manage == nil || !mine.Manage.BilledToMe {
		t.Fatalf("the maker does not read as its payer: %+v, err %v", mine.Manage, err)
	}
}

// billedCanvas makes a graded quiz by maker that viewer answered on a canvas of
// size bytes, submitted and closed by hand, so billed to maker.
func billedCanvas(t *testing.T, f assignmentFixture, maker string, size int64, now time.Time) (assignmentID, runID string) {
	t.Helper()
	ctx := context.Background()
	form := f.formBy(t, maker, now.Add(time.Hour))
	form.Questions = drawingFrozen(t)
	created, err := f.s.makeAssignment(ctx, maker, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	board := DrawingObject{Key: "drawings/" + run.ID + "/board.ydoc", Bytes: size, Type: "application/octet-stream"}
	if _, err := f.s.SaveAssignmentDrawing(ctx, f.viewer, run.ID, "p4", board, nil, nil, now); err != nil {
		t.Fatal(err)
	}
	return created.ID, run.ID
}

// TestPurgedMakerPaysNothing: purging the maker's account takes the bill off
// it; the class keeps the work, charged to nobody.
func TestPurgedMakerPaysNothing(t *testing.T) {
	f := newAssignmentFixture(t, "bill-purge")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	id, run := billedCanvas(t, f, f.editor, 900, now)
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run, map[string]any{}, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.editor, id, true, now.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if billedBytes(t, f, f.editor) != 900 {
		t.Fatal("not billed to the maker")
	}
	if _, err := f.s.RequestAccountDeletion(ctx, f.editor, true); err != nil {
		t.Fatal(err)
	}
	if err := f.s.PurgeUser(ctx, f.editor); err != nil {
		t.Fatal(err)
	}
	var payer *string
	var drawings int
	if err := f.s.pool.QueryRow(ctx, `SELECT a.bill_to, (SELECT count(*) FROM drawings WHERE attempt_id=$2)
		FROM assignments a WHERE a.id=$1`, id, run).Scan(&payer, &drawings); err != nil {
		t.Fatal(err)
	}
	if payer != nil || drawings != 1 || billedBytes(t, f, f.editor) != 0 {
		t.Fatalf("after the purge: payer %v, drawings %d, billed %d", payer, drawings, billedBytes(t, f, f.editor))
	}
}

// TestLateSubmitWaitsOnNoMakersCounter: a submission billed to the maker as
// it lands passes while another transaction holds the maker's counter row (a
// reconcile, a purge, a big delete), which then may reach the assignment the
// submit holds without a deadlock.
func TestLateSubmitWaitsOnNoMakersCounter(t *testing.T) {
	f := newAssignmentFixture(t, "bill-nowait")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	id, run := billedCanvas(t, f, f.editor, 600, now)
	if _, err := f.s.SetAssignmentClosed(ctx, f.editor, id, true, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.editor, id, false, now.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	holder, err := f.s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Rollback(ctx)
	if _, err := holder.Exec(ctx, `UPDATE user_storage SET updated_at=now() WHERE user_id=$1`, f.editor); err != nil {
		t.Fatal(err)
	}
	submitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if _, err := f.s.SubmitAssignmentAttempt(submitCtx, f.viewer, run, map[string]any{}, now.Add(3*time.Minute)); err != nil {
		t.Fatalf("a late submit waited on the maker's counter: %v", err)
	}
	if err := holder.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if billedBytes(t, f, f.editor) != 600 {
		t.Fatal("the late submission was not billed")
	}
}
