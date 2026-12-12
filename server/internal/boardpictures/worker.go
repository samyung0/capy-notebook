package boardpictures

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Queue is the store's side of a queued publish (store/canvas_redraws.go).
type Queue interface {
	ClaimCanvasRedraw(ctx context.Context) (*store.CanvasRedraw, error)
	CanvasRedrawn(ctx context.Context, r *store.CanvasRedraw) (bool, error)
	ReleaseCanvasRedraw(ctx context.Context, r *store.CanvasRedraw, failed bool) (bool, error)
	NextCanvasFinish(ctx context.Context) (id, publishID string, err error)
	FinishCanvasPublish(ctx context.Context, id, publishID string) error
	StopCanvasPublish(ctx context.Context, id, publishID string, publishErr *store.AssignmentPublishError) error
}

// WorkerSlots is how many queued canvases are drawn at once (Epo 2026-12-12,
// "two at a time"), collab's two draw slots.
const WorkerSlots = 2

// workerIdle is how long a slot waits when nothing waits or the renderer is
// busy.
const workerIdle = 2 * time.Second

// Worker draws the canvases of drafts publishing with many lost pictures
// (Epo 2026-12-12, store.CanvasQueueAt), WorkerSlots at a time, through the
// same redraw a publish's request makes, each draw under collab's own limits.
type Worker struct {
	pictures *Pictures
	queue    Queue
}

// NewWorker draws with p what q holds waiting.
func NewWorker(p *Pictures, q Queue) *Worker { return &Worker{pictures: p, queue: q} }

// Run draws waiting canvases until ctx ends, those a stopped API left waiting
// or drawing included (store.ClaimCanvasRedraw).
func (w *Worker) Run(ctx context.Context) {
	var group sync.WaitGroup
	for range WorkerSlots {
		group.Go(func() {
			for ctx.Err() == nil {
				drew, err := w.Step(ctx)
				if err != nil && ctx.Err() == nil {
					log.Printf("canvas redraw: %v", err)
				}
				if drew && err == nil {
					continue
				}
				select {
				case <-ctx.Done():
				case <-time.After(workerIdle):
				}
			}
		})
	}
	group.Wait()
}

// Step draws one waiting canvas: drawn, its publish goes on, finished after
// the last; refused, the publish stops with the refusal naming the question;
// busy, it waits again. A draw that fails goes to Sentry and waits again,
// stopping the publish after store's attempts. With nothing waiting it
// finishes a publish left unfinished (a restart, a busy renderer). It
// answers whether it drew, false when nothing waited or the renderer was
// busy. Stopping (ctx done) hands its canvas back, reporting nothing.
func (w *Worker) Step(ctx context.Context) (bool, error) {
	r, err := w.queue.ClaimCanvasRedraw(ctx)
	if err != nil {
		return false, err
	}
	if r == nil {
		id, publishID, err := w.queue.NextCanvasFinish(ctx)
		if err != nil || id == "" {
			return false, err
		}
		return false, w.finish(ctx, id, publishID)
	}
	err = w.draw(ctx, r)
	var refused *store.CanvasPictureError
	switch {
	case err == nil:
		last, err := w.queue.CanvasRedrawn(ctx, r)
		if err != nil || !last {
			return true, err
		}
		return true, w.finish(ctx, r.AssignmentID, r.PublishID)
	case ctx.Err() != nil:
		_, err := w.queue.ReleaseCanvasRedraw(context.WithoutCancel(ctx), r, false)
		return false, err
	case errors.As(err, &refused):
		return true, w.queue.StopCanvasPublish(ctx, r.AssignmentID, r.PublishID, store.PublishErrorOf(err))
	case errors.Is(err, store.ErrCollaborationBusy):
		_, err := w.queue.ReleaseCanvasRedraw(ctx, r, false)
		return false, err
	}
	obs.CaptureErr(ctx, err, map[string]string{"stage": "canvas_redraw", "assignment_id": r.AssignmentID})
	_, released := w.queue.ReleaseCanvasRedraw(ctx, r, true)
	return true, released
}

// finish publishes a publish whose canvases are all drawn. Busy or stopping,
// it stays publishing for a later Step; anything else stops it, a failure
// that is no refusal and no gone quiz reported to Sentry.
func (w *Worker) finish(ctx context.Context, id, publishID string) error {
	err := w.queue.FinishCanvasPublish(ctx, id, publishID)
	if err == nil || ctx.Err() != nil || errors.Is(err, store.ErrCollaborationBusy) {
		return nil
	}
	stop := store.PublishErrorOf(err)
	if stop.Code == store.PublishFailed {
		obs.CaptureErr(ctx, err, map[string]string{"stage": "canvas_publish", "assignment_id": id})
	}
	return w.queue.StopCanvasPublish(context.WithoutCancel(ctx), id, publishID, stop)
}

// draw redraws one queued canvas from its board as a publish's request does;
// one whose board or picture row is gone is left shown as missing.
func (w *Worker) draw(ctx context.Context, r *store.CanvasRedraw) error {
	p := w.pictures
	rows, err := p.store.EditorAssetsByID(ctx, []string{r.Image})
	if err != nil {
		return err
	}
	boards, err := p.store.EditorAssetBoards(ctx, []string{r.Board})
	if err != nil {
		return err
	}
	image, found := rows[r.Image]
	board, kept := boards[r.Board]
	if !found || !kept {
		return nil
	}
	if err := p.redraw(ctx, ctx, &budget{left: p.budget}, board, image, r.Pictures); err != nil {
		return canvasError(r.Question, r.Sample, err)
	}
	return nil
}
