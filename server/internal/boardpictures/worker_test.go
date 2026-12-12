package boardpictures

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// lostQuiz is a quiz of n drawn canvases whose pictures are all gone.
func lostQuiz(t *testing.T, n int) (*fakeStore, *bucket, []map[string]any) {
	t.Helper()
	st := &fakeStore{assets: map[string]store.EditorAsset{}, boards: map[string]json.RawMessage{}}
	var qs []map[string]any
	for i := range n {
		boardID, image := fmt.Sprintf("board%d", i), fmt.Sprintf("image%d", i)
		st.assets[boardID], st.assets[image] = board(boardID), asset(image, "image", "image/webp")
		st.boards[boardID] = json.RawMessage(fmt.Sprintf(`{"blocks":{"b%d":{}}}`, i))
		qs = append(qs, map[string]any{"stem": []any{canvas(boardID, image, nil)}})
	}
	return st, &bucket{Memory: blob.NewMemory()}, qs
}

// Five or more lost pictures are answered for the publish to queue, none
// drawn; fewer are drawn in the request.
func TestManyLostPicturesAreQueuedNotDrawn(t *testing.T) {
	st, b, qs := lostQuiz(t, store.CanvasQueueAt)
	lost, err := New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, store.CanvasQueueAt)
	if err != nil || len(lost) != store.CanvasQueueAt || st.draws() != 0 {
		t.Fatalf("queued %d, drew %d, err %v", len(lost), st.draws(), err)
	}
	if c := lost[2]; c.Question != 3 || c.Board != "board2" || c.Image != "image2" || len(c.Pictures) != 0 {
		t.Fatalf("lost[2] = %+v", lost[2])
	}
	st, b, qs = lostQuiz(t, store.CanvasQueueAt-1)
	lost, err = New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, store.CanvasQueueAt)
	if err != nil || lost != nil || st.draws() != store.CanvasQueueAt-1 {
		t.Fatalf("inline: queued %d, drew %d, err %v", len(lost), st.draws(), err)
	}
}

// A publish's draws in its request stop at DrawBudget in all (Epo
// 2026-12-12, 60 s): past it the publish is the busy refusal, and the
// pictures drawn by then stay stored, so trying again goes on from there.
func TestTheRequestsDrawsStopAtTheirBudget(t *testing.T) {
	if DrawBudget != time.Minute {
		t.Fatalf("draw budget %v", DrawBudget)
	}
	st, b, qs := lostQuiz(t, 3)
	st.drawFor = 60 * time.Millisecond
	p := New(st, b, cache{b})
	p.draws = 50 * time.Millisecond
	_, err := p.DrawMissing(context.Background(), qs, quizOwns, store.CanvasQueueAt)
	if !errors.Is(err, store.ErrCollaborationBusy) || b.puts != 1 {
		t.Fatalf("past the budget: %v, %d stored", err, b.puts)
	}
	if _, err := New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, store.CanvasQueueAt); err != nil || b.puts != 3 {
		t.Fatalf("again: %v, %d stored", err, b.puts)
	}
}

// queue holds the queued canvases a worker takes and what it said of each.
type queue struct {
	waiting   []*store.CanvasRedraw
	drawn     []int
	released  []bool
	finished  []string
	finishErr error
	stopped   map[string]*store.AssignmentPublishError
}

func (q *queue) ClaimCanvasRedraw(context.Context) (*store.CanvasRedraw, error) {
	if len(q.waiting) == 0 {
		return nil, nil
	}
	r := q.waiting[0]
	q.waiting = q.waiting[1:]
	return r, nil
}

func (q *queue) CanvasRedrawn(_ context.Context, r *store.CanvasRedraw) (bool, error) {
	q.drawn = append(q.drawn, r.Position)
	return len(q.waiting) == 0, nil
}

func (q *queue) ReleaseCanvasRedraw(_ context.Context, r *store.CanvasRedraw, failed bool) (bool, error) {
	q.released = append(q.released, failed)
	return false, nil
}

func (q *queue) NextCanvasFinish(context.Context) (string, string, error) { return "", "", nil }

func (q *queue) FinishCanvasPublish(_ context.Context, id, publishID string) error {
	q.finished = append(q.finished, id+"/"+publishID)
	return q.finishErr
}

func (q *queue) StopCanvasPublish(_ context.Context, id, _ string, publishErr *store.AssignmentPublishError) error {
	if q.stopped == nil {
		q.stopped = map[string]*store.AssignmentPublishError{}
	}
	q.stopped[id] = publishErr
	return nil
}

func redraws(n int) []*store.CanvasRedraw {
	var out []*store.CanvasRedraw
	for i := range n {
		out = append(out, &store.CanvasRedraw{AssignmentID: "as_1", PublishID: "publish_1", Position: i, LostCanvas: store.LostCanvas{
			Question: i + 1, Board: fmt.Sprintf("board%d", i), Image: fmt.Sprintf("image%d", i)}})
	}
	return out
}

// The worker draws each waiting canvas into its picture's place and says so;
// with nothing waiting it draws nothing.
func TestTheWorkerDrawsWhatWaits(t *testing.T) {
	st, b, _ := lostQuiz(t, 2)
	q := &queue{waiting: redraws(2)}
	w := NewWorker(New(st, b, cache{b}), q)
	for range 2 {
		if drew, err := w.Step(context.Background()); !drew || err != nil {
			t.Fatalf("step: %v, %v", drew, err)
		}
	}
	if drew, err := w.Step(context.Background()); drew || err != nil {
		t.Fatalf("idle step: %v, %v", drew, err)
	}
	if fmt.Sprint(q.drawn) != "[0 1]" || stored(t, b, "editor/image1") != `RIFF picture of {"blocks":{"b1":{}}}` {
		t.Fatalf("drawn %v", q.drawn)
	}
	if fmt.Sprint(q.finished) != "[as_1/publish_1]" {
		t.Fatalf("finished %v", q.finished)
	}
}

// Finishing with the renderer busy, or while stopping, leaves the publish to
// be finished later; a quiz gone since stops it as quiz_gone.
func TestAFinishWaitsOutABusyRendererAndStopsAGoneQuiz(t *testing.T) {
	st, b, _ := lostQuiz(t, 1)
	q := &queue{waiting: redraws(1), finishErr: store.ErrCollaborationBusy}
	if _, err := NewWorker(New(st, b, cache{b}), q).Step(context.Background()); err != nil || q.stopped != nil {
		t.Fatalf("busy finish: %v, stopped %v", err, q.stopped)
	}
	q = &queue{waiting: redraws(1), finishErr: store.ErrAssignmentQuizGone}
	if _, err := NewWorker(New(st, b, cache{b}), q).Step(context.Background()); err != nil || q.stopped["as_1"].Code != store.PublishQuizGone {
		t.Fatalf("gone quiz: %v, stopped %+v", err, q.stopped["as_1"])
	}
}

// A worker stopping mid-draw hands its canvas back to wait, uncounted.
func TestAStoppingWorkerHandsItsCanvasBack(t *testing.T) {
	st, b, _ := lostQuiz(t, 1)
	st.drawErr = context.Canceled
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	q := &queue{waiting: redraws(1)}
	if drew, err := NewWorker(New(st, b, cache{b}), q).Step(ctx); drew || err != nil || fmt.Sprint(q.released) != "[false]" {
		t.Fatalf("stopping: %v, %v, released %v", drew, err, q.released)
	}
}

// A board the renderer refuses stops its publish with the publish's error
// naming the question; a busy renderer hands the canvas back to wait.
func TestTheWorkerStopsARefusedPublishAndWaitsOutABusyRenderer(t *testing.T) {
	st, b, _ := lostQuiz(t, 1)
	st.refuse = "the canvas's picture took longer than 5 s to draw"
	q := &queue{waiting: redraws(1)}
	if _, err := NewWorker(New(st, b, cache{b}), q).Step(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := q.stopped["as_1"]; got == nil || got.Code != store.PublishPictureRefused || got.Question != 1 ||
		got.Detail != "the picture of question 1's canvas could not be drawn: the canvas's picture took longer than 5 s to draw" {
		t.Fatalf("stopped %+v", got)
	}

	st, b, _ = lostQuiz(t, 1)
	st.drawErr = store.ErrCollaborationBusy
	q = &queue{waiting: redraws(1)}
	if drew, err := NewWorker(New(st, b, cache{b}), q).Step(context.Background()); drew || err != nil || fmt.Sprint(q.released) != "[false]" {
		t.Fatalf("busy: %v, %v, released %v", drew, err, q.released)
	}
}
