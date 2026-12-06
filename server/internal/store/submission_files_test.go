package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
)

// TestSubmissionFilesTab (Epo 2026-12-02, S1): a class's submissions with
// uploaded files list by assignment for its staff and, their own, for each
// member; staff alone delete a whole submission's files, once its paper is
// read, which leaves Grading, its links and every trash, and stops counting
// on its maker's bill until support restores it.
func TestSubmissionFilesTab(t *testing.T) {
	f := newAssignmentFixture(t, "subfiles")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	due := now.Add(time.Hour)
	upload := func(user, name, kind string, size int64, handInID, attemptID string) string {
		session, err := f.s.CreateUploadSession(ctx, NewUploadSession{
			ID: uid("up"), CreatedBy: user, ObjectPath: "sources/" + uid("blob"), FinalPath: "sources/" + uid("blob"),
			Name: name, Kind: kind, ContentType: "application/pdf", DeclaredSize: size, ParseMode: "none",
			ExpiresAt: now.Add(time.Hour), HandInID: handInID, AttemptID: attemptID,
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
	list := func(user string, filter SubmissionFilter) SubmissionPage {
		t.Helper()
		page, err := f.s.ListSubmissions(ctx, user, f.ws.ID, filter)
		if err != nil {
			t.Fatal(err)
		}
		return page
	}

	handIn, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, AssignmentForm{Kind: AssignmentUnmarked, Title: "Lab write-up",
		DueAt: &due, Attempts: 1, AssignAll: true, Marking: MarkingAIApprove, ShowAnswers: AnswersAfterClose,
		ShowGrades: GradesAutomatic, Files: []AssignmentFileRef{}, AllowUploads: true}, now)
	if err != nil {
		t.Fatal(err)
	}
	written := upload(f.viewer, "write-up.pdf", "pdf", 2048, handIn.ID, "")
	if err := f.s.SetAssignmentDone(ctx, f.viewer, handIn.ID, true, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	upload(f.other, "draft.pdf", "pdf", 1024, handIn.ID, "")

	form := f.form(t, due)
	form.Title = "Mock exam"
	form.AllowUploads = true
	exam, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, exam.ID, true, now)
	if err != nil || run.Paper != PaperUpload {
		t.Fatalf("start = %+v, err %v", run.Paper, err)
	}
	page := upload(f.viewer, "page 1.pdf", "pdf", 4096, "", run.ID)
	page2 := upload(f.viewer, "page 2.pdf", "pdf", 1000, "", run.ID)
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{}, now.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}

	// Staff read every member's submissions, newest assignment first, each
	// with its files in order and its assignment's size; unsubmitted work
	// stays off.
	staff := list(f.user, SubmissionFilter{})
	if len(staff.Items) != 2 {
		t.Fatalf("staff's list = %+v", staff.Items)
	}
	paper, lab := staff.Items[0], staff.Items[1]
	if paper.AttemptID != run.ID || !paper.Graded || paper.SizeBytes != 5096 || paper.AssignmentBytes != 5096 ||
		len(paper.Files) != 2 || paper.Files[0].ID != page || paper.Files[1].ID != page2 {
		t.Fatalf("the paper answer = %+v", paper)
	}
	if lab.AttemptID != "" || lab.Graded || lab.MemberID != f.viewer || lab.AssignmentTitle != "Lab write-up" ||
		lab.AssignmentBytes != 2048 || len(lab.Files) != 1 || lab.Files[0].ID != written {
		t.Fatalf("the hand-in = %+v", lab)
	}
	if len(staff.Assignments) != 2 || len(staff.Members) != 1 || staff.Members[0].ID != f.viewer {
		t.Fatalf("staff's filters = %+v, %+v", staff.Assignments, staff.Members)
	}
	if got := list(f.editor, SubmissionFilter{AssignmentIDs: []string{handIn.ID}}); len(got.Items) != 1 || got.Items[0].AssignmentID != handIn.ID {
		t.Fatalf("filtered by assignment = %+v", got.Items)
	}
	first := list(f.user, SubmissionFilter{Limit: 1})
	if len(first.Items) != 1 || first.Items[0].AssignmentID != exam.ID || first.NextCursor == "" {
		t.Fatalf("first page = %+v, cursor %q", first.Items, first.NextCursor)
	}
	next := list(f.user, SubmissionFilter{Limit: 1, Cursor: first.NextCursor})
	if len(next.Items) != 1 || next.Items[0].AssignmentID != handIn.ID || next.NextCursor != "" || next.Assignments != nil {
		t.Fatalf("next page = %+v", next)
	}
	if mine := list(f.viewer, SubmissionFilter{}); len(mine.Items) != 2 || mine.Members != nil {
		t.Fatalf("a member's list = %+v, members %+v", mine.Items, mine.Members)
	}
	if theirs := list(f.other, SubmissionFilter{}); len(theirs.Items) != 0 {
		t.Fatalf("another member read %+v", theirs.Items)
	}

	// Staff alone delete, only submitted work, and a paper once it is read.
	if err := f.s.TrashSubmission(ctx, f.viewer, f.ws.ID, handIn.ID, f.viewer); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a member deleted their submission: %v", err)
	}
	if err := f.s.TrashSubmission(ctx, f.editor, f.ws.ID, handIn.ID, f.other); !errors.Is(err, ErrNotFound) {
		t.Fatalf("staff deleted work not submitted: %v", err)
	}
	if err := f.s.TrashSubmission(ctx, f.editor, f.ws.ID, exam.ID, f.viewer); !errors.Is(err, ErrPaperReading) {
		t.Fatalf("staff deleted a paper being read: %v", err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE attempts SET paper='read' WHERE id=$1`, run.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.s.TrashSubmission(ctx, f.editor, f.ws.ID, exam.ID, f.viewer); err != nil {
		t.Fatal(err)
	}
	if got, err := f.s.GetPaper(ctx, run.ID); err != nil || len(got.Files) != 0 {
		t.Fatalf("the read paper still holds %+v, err %v", got.Files, err)
	}
	if got, err := f.s.GetAssignmentAttempt(ctx, f.user, run.ID, now); err != nil || !got.FilesDeleted {
		t.Fatalf("Grading's paper = files deleted %v, err %v", got.FilesDeleted, err)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, handIn.ID, true, now.Add(3*time.Minute)); err != nil {
		t.Fatal(err)
	}
	owner := storageUsed(t, f, f.user)
	if err := f.s.TrashSubmission(ctx, f.editor, f.ws.ID, handIn.ID, f.viewer); err != nil {
		t.Fatal(err)
	}
	if got := storageUsed(t, f, f.user); got != owner-2048 {
		t.Fatalf("after the delete the maker's meter = %d, want %d", got, owner-2048)
	}
	if got := list(f.user, SubmissionFilter{}); len(got.Items) != 0 {
		t.Fatalf("after the deletes = %+v", got.Items)
	}
	if _, err := f.s.HandInFileBlob(ctx, f.user, handIn.ID, written); !errors.Is(err, ErrNotFound) {
		t.Fatalf("staff still read the deleted file: %v", err)
	}
	if _, err := f.s.HandInFileBlob(ctx, f.viewer, handIn.ID, written); !errors.Is(err, ErrNotFound) {
		t.Fatalf("its member still read the deleted file: %v", err)
	}
	report, err := f.s.GetAssignmentReport(ctx, f.user, handIn.ID, now)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range report.Members {
		if row.UserID == f.viewer && (len(row.Files) != 0 || !row.FilesDeleted) {
			t.Fatalf("Grading's row = %+v", row)
		}
	}
	trash, err := f.s.ListTrash(ctx, f.viewer, "", ListFilter{}, 50, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range trash.Items {
		if item.ID == written {
			t.Fatal("the deleted submission is in its member's trash")
		}
	}
	var episode string
	if err := f.s.pool.QueryRow(ctx, `SELECT trash_episode_id FROM files WHERE id=$1`, written).Scan(&episode); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.RestoreTrashed(ctx, f.viewer, agenttools.KindSourceFile, written, episode, AgentOperation{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("its member restored it: %v", err)
	}
	if _, _, err := f.s.TrashedFile(ctx, f.viewer, written); !errors.Is(err, ErrNotFound) {
		t.Fatalf("its member read it from the trash: %v", err)
	}

	// Support's restore bills it again.
	if _, err := f.s.pool.Exec(ctx, `UPDATE files SET trashed_at=NULL, trashed_by=NULL, trash_episode_id=NULL,
		purge_after=NULL WHERE id=$1`, written); err != nil {
		t.Fatal(err)
	}
	if got := storageUsed(t, f, f.user); got != owner {
		t.Fatalf("after the restore the maker's meter = %d, want %d", got, owner)
	}
}
