package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// queuedDraft is a draft whose quiz holds a drawn canvas, published while
// the drawer answers five lost canvases (CanvasQueueAt): it is publishing.
func queuedDraft(t *testing.T, name string) (assignmentFixture, *drawer, Assignment) {
	t.Helper()
	f := newAssignmentFixture(t, name)
	ctx := context.Background()
	now := time.Now().UTC()
	form := f.form(t, now.Add(time.Hour))
	form.Draft, form.Questions = true, nil
	draft, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	d := &drawer{}
	for i := range CanvasQueueAt {
		d.lost = append(d.lost, LostCanvas{Question: i + 1, Board: "asset_board", Image: "asset_image",
			Pictures: map[string]string{"hash": "asset_photo"}})
	}
	f.s.ConfigureCanvasPictures(d)
	got, err := f.s.PublishAssignment(ctx, f.user, draft.ID, frozenWithCanvas(t), now)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Draft || got.Manage.Publishing == nil || *got.Manage.Publishing != (AssignmentPublishing{Total: CanvasQueueAt}) {
		t.Fatalf("queued: draft %v, publishing %+v", got.Draft, got.Manage.Publishing)
	}
	return f, d, got
}

// frozenWithCanvas is the fixture's questions, the first holding a drawn
// canvas.
func frozenWithCanvas(t *testing.T) []map[string]any {
	qs := frozenFixture(t)
	stem, _ := qs[0]["stem"].([]any)
	qs[0]["stem"] = append(stem, map[string]any{"type": "canvas", "board": "asset_board", "image": "asset_image"})
	return qs
}

// Publishing with five or more lost canvas pictures queues them (Epo
// 2026-12-12): the draft shows its count while they are drawn, publishing
// again changes nothing, and the last one drawn publishes it as asked.
func TestAQueuedPublishGoesLiveWithItsLastPicture(t *testing.T) {
	f, d, draft := queuedDraft(t, "canvas-queue-live")
	ctx := context.Background()
	again, err := f.s.PublishAssignment(ctx, f.user, draft.ID, nil, time.Now())
	if err != nil || !again.Draft || len(d.handed) != 1 {
		t.Fatalf("publish again: %v, draft %v, handed %d", err, again.Draft, len(d.handed))
	}
	for i := range CanvasQueueAt {
		r, err := f.s.ClaimCanvasRedraw(ctx)
		if err != nil || r == nil || r.AssignmentID != draft.ID || r.Question != i+1 || r.Pictures["hash"] != "asset_photo" {
			t.Fatalf("claim %d: %+v, err %v", i, r, err)
		}
		last, err := f.s.CanvasRedrawn(ctx, r)
		if err != nil || last != (i == CanvasQueueAt-1) {
			t.Fatalf("drawn %d: last %v, err %v", i, last, err)
		}
		if last {
			// Its pictures are there now: the publish draws nothing more.
			d.lost = nil
			if err := f.s.FinishCanvasPublish(ctx, r.AssignmentID, r.PublishID); err != nil {
				t.Fatal(err)
			}
		}
		got, err := f.s.GetAssignment(ctx, f.user, draft.ID, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if i < CanvasQueueAt-1 && (!got.Draft || got.Manage.Publishing.Done != i+1) {
			t.Fatalf("after %d: draft %v, publishing %+v", i+1, got.Draft, got.Manage.Publishing)
		}
		if i == CanvasQueueAt-1 && (got.Draft || got.Manage.Publishing != nil) {
			t.Fatalf("after the last: draft %v, publishing %+v", got.Draft, got.Manage.Publishing)
		}
	}
	if r, err := f.s.ClaimCanvasRedraw(ctx); r != nil || err != nil {
		t.Fatalf("left waiting: %+v, %v", r, err)
	}
}

// Cancel drops what waits and leaves a draft (Epo 2026-12-12): the draw
// running finishes, changing nothing.
func TestCancellingAQueuedPublishLeavesADraft(t *testing.T) {
	f, _, draft := queuedDraft(t, "canvas-queue-cancel")
	ctx := context.Background()
	running, err := f.s.ClaimCanvasRedraw(ctx)
	if err != nil || running == nil {
		t.Fatalf("claim: %+v, %v", running, err)
	}
	got, err := f.s.CancelCanvasPublish(ctx, f.user, draft.ID, time.Now())
	if err != nil || !got.Draft || got.Manage.Publishing != nil {
		t.Fatalf("cancel: %v, draft %v, publishing %+v", err, got.Draft, got.Manage.Publishing)
	}
	if last, err := f.s.CanvasRedrawn(ctx, running); err != nil || last {
		t.Fatalf("drawn after cancel: last %v, err %v", last, err)
	}
	if r, err := f.s.ClaimCanvasRedraw(ctx); r != nil || err != nil {
		t.Fatalf("left waiting: %+v, %v", r, err)
	}
	if got, err := f.s.GetAssignment(ctx, f.user, draft.ID, time.Now()); err != nil || !got.Draft || got.Manage.Publishing != nil {
		t.Fatalf("after the draw: %v, %+v", err, got)
	}
}

// A worker that stopped mid-draw (the API restarted) leaves its canvas
// claimed; past redrawClaim another takes it again, and what waited is taken
// as before.
func TestAStoppedWorkersCanvasIsTakenAgain(t *testing.T) {
	f, _, draft := queuedDraft(t, "canvas-queue-restart")
	ctx := context.Background()
	lost, err := f.s.ClaimCanvasRedraw(ctx)
	if err != nil || lost == nil {
		t.Fatalf("claim: %+v, %v", lost, err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE canvas_redraws SET claimed_at=now()-interval '2 minutes'
		WHERE assignment_id=$1 AND position=$2`, draft.ID, lost.Position); err != nil {
		t.Fatal(err)
	}
	seen := map[int]bool{}
	for {
		r, err := f.s.ClaimCanvasRedraw(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if r == nil {
			break
		}
		seen[r.Position] = true
	}
	if len(seen) != CanvasQueueAt || !seen[lost.Position] {
		t.Fatalf("taken again: %v", seen)
	}
}

// A board the renderer refuses stops the publish with its error naming the
// question, shown on the draft until it is published again; a worker still
// on a publish cancelled and queued again stops nothing.
func TestARefusedBoardStopsAQueuedPublish(t *testing.T) {
	f, _, draft := queuedDraft(t, "canvas-queue-refused")
	ctx := context.Background()
	stale, err := f.s.ClaimCanvasRedraw(ctx)
	if err != nil || stale == nil {
		t.Fatalf("claim: %+v, %v", stale, err)
	}
	if _, err := f.s.CancelCanvasPublish(ctx, f.user, draft.ID, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.PublishAssignment(ctx, f.user, draft.ID, frozenWithCanvas(t), time.Now()); err != nil {
		t.Fatal(err)
	}
	refused := PublishErrorOf(&CanvasPictureError{Question: 3, Reason: "it took longer than 5 s to draw"})
	if err := f.s.StopCanvasPublish(ctx, draft.ID, stale.PublishID, refused); err != nil {
		t.Fatal(err)
	}
	if got, err := f.s.GetAssignment(ctx, f.user, draft.ID, time.Now()); err != nil || got.Manage.Publishing == nil {
		t.Fatalf("stale stop: %v, %+v", err, got.Manage)
	}
	current, err := f.s.ClaimCanvasRedraw(ctx)
	if err != nil || current == nil || current.PublishID == stale.PublishID {
		t.Fatalf("claim again: %+v, %v", current, err)
	}
	if err := f.s.StopCanvasPublish(ctx, draft.ID, current.PublishID, refused); err != nil {
		t.Fatal(err)
	}
	got, err := f.s.GetAssignment(ctx, f.user, draft.ID, time.Now())
	if err != nil || !got.Draft || got.Manage.Publishing != nil || got.Manage.PublishError == nil ||
		*got.Manage.PublishError != (AssignmentPublishError{Code: PublishPictureRefused, Question: 3,
			Detail: "the picture of question 3's canvas could not be drawn: it took longer than 5 s to draw"}) {
		t.Fatalf("stopped: %v, draft %v, %+v", err, got.Draft, got.Manage.PublishError)
	}
	if r, err := f.s.ClaimCanvasRedraw(ctx); r != nil || err != nil {
		t.Fatalf("left waiting: %+v, %v", r, err)
	}
}

// A publish whose canvases were all drawn but not finished (the API stopped
// between them, or the renderer was busy at the finish) stays publishing and
// is found again and finished.
func TestADrawnPublishLeftUnfinishedIsFinishedAgain(t *testing.T) {
	f, d, draft := queuedDraft(t, "canvas-queue-finish")
	ctx := context.Background()
	var r *CanvasRedraw
	for {
		next, err := f.s.ClaimCanvasRedraw(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if next == nil {
			break
		}
		r = next
		if _, err := f.s.CanvasRedrawn(ctx, next); err != nil {
			t.Fatal(err)
		}
	}
	d.lost, d.err = nil, ErrCollaborationBusy
	if err := f.s.FinishCanvasPublish(ctx, draft.ID, r.PublishID); !errors.Is(err, ErrCollaborationBusy) {
		t.Fatalf("busy finish: %v", err)
	}
	id, publishID, err := f.s.NextCanvasFinish(ctx)
	if err != nil || id != draft.ID || publishID != r.PublishID {
		t.Fatalf("found again: %q %q %v", id, publishID, err)
	}
	d.err = nil
	if err := f.s.FinishCanvasPublish(ctx, id, publishID); err != nil {
		t.Fatal(err)
	}
	got, err := f.s.GetAssignment(ctx, f.user, draft.ID, time.Now())
	if err != nil || got.Draft || got.Manage.Publishing != nil {
		t.Fatalf("finished: %v, draft %v, %+v", err, got.Draft, got.Manage.Publishing)
	}
	if id, _, err := f.s.NextCanvasFinish(ctx); id != "" || err != nil {
		t.Fatalf("left to finish: %q, %v", id, err)
	}
}

// A quiz trashed while its canvases are drawn stops the publish as gone.
func TestAQuizGoneMidQueueStopsItsPublish(t *testing.T) {
	f, d, draft := queuedDraft(t, "canvas-queue-gone")
	ctx := context.Background()
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET trashed_at=now(), trash_episode_id=$2,
		purge_after=now() + interval '1 day' WHERE id=$1`, f.quiz.ID, uid("trash")); err != nil {
		t.Fatal(err)
	}
	var publishID string
	if err := f.s.pool.QueryRow(ctx, `SELECT publishing_id FROM assignments WHERE id=$1`, draft.ID).Scan(&publishID); err != nil {
		t.Fatal(err)
	}
	d.lost = nil
	err := f.s.FinishCanvasPublish(ctx, draft.ID, publishID)
	if !errors.Is(err, ErrAssignmentQuizGone) || PublishErrorOf(err).Code != PublishQuizGone {
		t.Fatalf("gone quiz: %v", err)
	}
}

// A graded quiz made published with five or more lost pictures (save_assignment,
// the app's dialog) is made a draft publishing, as Publish would leave it.
func TestAGradedQuizMadeWithManyLostPicturesIsPublishing(t *testing.T) {
	f := newAssignmentFixture(t, "canvas-queue-copy")
	ctx := context.Background()
	now := time.Now().UTC()
	d := &drawer{}
	for i := range CanvasQueueAt {
		d.lost = append(d.lost, LostCanvas{Question: i + 1, Board: "asset_board", Image: "asset_image"})
	}
	f.s.ConfigureCanvasPictures(d)
	drawn := bankQuestion(t, "q1", "Draw it", map[string]any{"type": "canvas", "board": "asset_board", "image": "asset_image"})
	got, err := f.s.CopyQuizToGradedQuiz(ctx, QuizCopy{ActorID: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		SourceID: f.quiz.ID, Questions: []map[string]any{drawn}, Title: "Copied", Form: *gradedForm(now.Add(time.Hour))}, now)
	if err != nil || !got.Draft || got.Manage.Publishing == nil || got.Manage.Publishing.Total != CanvasQueueAt {
		t.Fatalf("copied: %v, draft %v, publishing %+v", err, got.Draft, got.Manage)
	}
}

// A republish freezes each canvas with its own board (recheck 3): boards have
// no file to match by, so an earlier publish's copy of one board is never
// reused for another.
func TestARepublishKeepsEachCanvasItsOwnBoard(t *testing.T) {
	f := newAssignmentFixture(t, "canvas-republish-boards")
	ctx := context.Background()
	now := time.Now().UTC()
	form := f.form(t, now.Add(time.Hour))
	form.Draft, form.Questions = true, nil
	draft, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	var boards []string
	for i := range 3 {
		id := readyAsset(t, f.s, f.quiz.ID, f.user, "board")
		if _, err := f.s.pool.Exec(ctx, `UPDATE editor_assets SET board=$2::json, workspace_id=$3 WHERE id=$1`, id,
			`{"blocks":{"b`+string(rune('0'+i))+`":{}}}`, f.ws.ID); err != nil {
			t.Fatal(err)
		}
		boards = append(boards, id)
	}
	freeze := func() map[string]string {
		var idMap map[string]string
		if err := f.s.inTx(ctx, func(tx pgx.Tx) error {
			idMap, err = f.s.copyFrozenAssetsTx(ctx, tx, draft.ID, f.ws.ID, f.user, boards, now)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return idMap
	}
	freeze()
	again := freeze()
	for i, id := range boards {
		var board string
		if err := f.s.pool.QueryRow(ctx, `SELECT board::text FROM editor_assets WHERE id=$1`, again[id]).Scan(&board); err != nil {
			t.Fatal(err)
		}
		if want := `{"blocks":{"b` + string(rune('0'+i)) + `":{}}}`; board != want {
			t.Fatalf("board %d republished as %s", i, board)
		}
	}
}
