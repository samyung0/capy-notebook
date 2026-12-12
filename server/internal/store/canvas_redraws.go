package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// A draft published with CanvasQueueAt or more lost canvas pictures is
// publishing (Epo 2026-12-12, todo-canvas-picture-renderer.md §13.6): its
// lost canvases wait in canvas_redraws (migration 0216) under the publish's
// id (assignments.publishing_id, a new one each time it is queued, so a
// worker still on an earlier publish changes nothing), and the API's worker
// (boardpictures.Worker) draws them two at a time, its quiz showing
// "Processing x of y canvases". Once all are drawn FinishCanvasPublish
// publishes it as its publisher did (publishing_by, with the questions it
// was asked with) in the same transaction that clears the queue, so a stop
// at any point leaves it publishing, to be finished again (NextCanvasFinish).
// A board the renderer refuses stops it with publish_error, shown until the
// next publish; Cancel drops the canvases still waiting, leaving it a draft.
// A worker that stops mid-draw leaves its canvas claimed for redrawClaim,
// after which any worker takes it again.

// redrawClaim is how long a canvas being drawn stays its worker's: past a
// draw's wait, run and trips (3 s, 5 s, 5 s), with room.
const redrawClaim = time.Minute

// redrawAttempts is how often a canvas whose draw failed (not a refusal or a
// busy renderer) is tried before the publish stops.
const redrawAttempts = 3

// CanvasPublishFailedText is a queued publish's error when a canvas's
// picture could not be drawn again after redrawAttempts, or the publish
// failed once its pictures were drawn (Epo 2026-12-12).
const CanvasPublishFailedText = "the graded quiz could not be published; try again"

// AssignmentPublishing is a draft's publish while its canvases are drawn.
type AssignmentPublishing struct {
	Done  int `json:"done"`
	Total int `json:"total"`
}

// Why a queued publish stopped (AssignmentPublishError.Code).
const (
	PublishPictureRefused = "picture_refused"
	PublishQuizGone       = "quiz_gone"
	PublishFailed         = "failed"
)

// AssignmentPublishError is what stopped a draft's queued publish, kept until
// it is published again: a board the renderer refused (its question, and
// whether its drawn sample answer), its quiz gone, or another failure. The
// app words it from Code; Detail is the store's English, which agents read.
type AssignmentPublishError struct {
	Code     string `json:"code" enum:"picture_refused,quiz_gone,failed"`
	Question int    `json:"question,omitempty"`
	Sample   bool   `json:"sample,omitempty"`
	Detail   string `json:"detail"`
}

// PublishErrorOf is the publish error err stops a queued publish with.
func PublishErrorOf(err error) *AssignmentPublishError {
	var refused *CanvasPictureError
	switch {
	case errors.As(err, &refused):
		return &AssignmentPublishError{Code: PublishPictureRefused, Question: refused.Question, Sample: refused.Sample,
			Detail: refused.Error()}
	case errors.Is(err, ErrAssignmentQuizGone):
		return &AssignmentPublishError{Code: PublishQuizGone, Detail: err.Error()}
	}
	return &AssignmentPublishError{Code: PublishFailed, Detail: CanvasPublishFailedText}
}

// CanvasRedraw is one waiting canvas, claimed by a worker for its publish.
type CanvasRedraw struct {
	AssignmentID string
	PublishID    string
	Position     int
	LostCanvas
	Attempts int
}

// canvasPublishing: the draft has a queued publish.
func (s *Store) canvasPublishing(ctx context.Context, id string) (bool, error) {
	var publishing bool
	err := s.pool.QueryRow(ctx, `SELECT publishing_id IS NOT NULL FROM assignments WHERE id=$1`, id).Scan(&publishing)
	if isNoRows(err) {
		return false, ErrNotFound
	}
	return publishing, err
}

// queueCanvasPublish marks a draft publishing, its lost canvases waiting, once
// the checks publishing makes pass; a publish being finished queued again
// replaces its rows under a new id.
func (s *Store) queueCanvasPublish(ctx context.Context, actorID, id string, qs []map[string]any, lost []LostCanvas, now time.Time) (Assignment, error) {
	wsID, err := assignmentWorkspace(ctx, s.pool, id)
	if err != nil {
		return Assignment{}, err
	}
	frozen, err := json.Marshal(qs)
	if err != nil {
		return Assignment{}, err
	}
	publishID := uid("publish")
	err = s.inTx(ctx, func(tx pgx.Tx) error {
		_, draft, _, err := s.publishChecksTx(ctx, tx, id, wsID, actorID, qs, now)
		if err != nil || !draft {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE assignments SET publishing_id=$2, publishing_by=$3, publishing_questions=$4,
			publish_error=NULL WHERE id=$1`, id, publishID, actorID, frozen); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM canvas_redraws WHERE assignment_id=$1`, id); err != nil {
			return err
		}
		for i, c := range lost {
			pictures, err := json.Marshal(c.Pictures)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO canvas_redraws
				(assignment_id, publish_id, position, question, sample, board_id, image_id, pictures) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
				id, publishID, i, c.Question, c.Sample, c.Board, c.Image, pictures); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Assignment{}, err
	}
	return s.GetAssignment(ctx, actorID, id, now)
}

// OnCanvasPublished sets what a queued publish going live tells (the
// members' To do).
func (s *Store) OnCanvasPublished(published func(ctx context.Context, assignmentID string)) {
	s.canvasPublished.Store(&published)
}

// ClaimCanvasRedraw takes the next waiting canvas for a worker, one whose
// worker stopped past redrawClaim included; none when nothing waits.
func (s *Store) ClaimCanvasRedraw(ctx context.Context) (*CanvasRedraw, error) {
	var r CanvasRedraw
	var pictures []byte
	err := s.pool.QueryRow(ctx, `UPDATE canvas_redraws c SET status='drawing', claimed_at=now()
		FROM (SELECT assignment_id, position FROM canvas_redraws
			WHERE status='waiting' OR (status='drawing' AND claimed_at < now() - $1::interval)
			ORDER BY claimed_at NULLS FIRST, assignment_id, position LIMIT 1 FOR UPDATE SKIP LOCKED) n
		WHERE c.assignment_id=n.assignment_id AND c.position=n.position
		RETURNING c.assignment_id, c.publish_id, c.position, c.question, c.sample, c.board_id, c.image_id, c.pictures, c.attempts`,
		redrawClaim.String()).Scan(&r.AssignmentID, &r.PublishID, &r.Position, &r.Question, &r.Sample, &r.Board, &r.Image,
		&pictures, &r.Attempts)
	if isNoRows(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &r, json.Unmarshal(pictures, &r.Pictures)
}

// CanvasRedrawn marks a claimed canvas drawn and answers whether its publish
// has every canvas drawn now (FinishCanvasPublish next). A canvas its
// publish no longer holds (cancelled, queued again) changes nothing.
func (s *Store) CanvasRedrawn(ctx context.Context, r *CanvasRedraw) (bool, error) {
	tag, err := s.pool.Exec(ctx, `UPDATE canvas_redraws SET status='drawn', claimed_at=NULL
		WHERE assignment_id=$1 AND publish_id=$2 AND position=$3 AND status='drawing'`, r.AssignmentID, r.PublishID, r.Position)
	if err != nil || tag.RowsAffected() == 0 {
		return false, err
	}
	var left int
	err = s.pool.QueryRow(ctx, `SELECT count(*) FROM canvas_redraws WHERE assignment_id=$1 AND publish_id=$2 AND status<>'drawn'`,
		r.AssignmentID, r.PublishID).Scan(&left)
	return left == 0, err
}

// NextCanvasFinish is a publish whose canvases are all drawn but which was
// not finished (the API stopped, or the renderer was busy); none when there
// is none.
func (s *Store) NextCanvasFinish(ctx context.Context) (id, publishID string, err error) {
	err = s.pool.QueryRow(ctx, `SELECT a.id, a.publishing_id FROM assignments a
		WHERE a.publishing_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM canvas_redraws c
			WHERE c.assignment_id=a.id AND c.publish_id=a.publishing_id AND c.status<>'drawn')
		ORDER BY a.id LIMIT 1`).Scan(&id, &publishID)
	if isNoRows(err) {
		return "", "", nil
	}
	return id, publishID, err
}

// FinishCanvasPublish publishes a draft whose queued canvases are all drawn,
// as its publisher asked, clearing its queue in the publish's transaction:
// until that commits it stays publishing. A picture lost again meanwhile is
// drawn, or queued again, as publishing does; a quiz gone since is
// ErrAssignmentQuizGone. Its errors leave it publishing: the caller stops it
// (StopCanvasPublish) or, the renderer busy, tries again.
func (s *Store) FinishCanvasPublish(ctx context.Context, id, publishID string) error {
	var actorID string
	var frozen []byte
	err := s.pool.QueryRow(ctx, `SELECT publishing_by, publishing_questions FROM assignments
		WHERE id=$1 AND publishing_id=$2`, id, publishID).Scan(&actorID, &frozen)
	if isNoRows(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var qs []map[string]any
	if err := json.Unmarshal(frozen, &qs); err != nil {
		return err
	}
	// A quiz deleted or trashed since gives nothing to publish.
	quizID, err := s.AssignmentSourceQuiz(ctx, id)
	if err != nil {
		return err
	}
	if quizID == "" {
		qs = nil
	}
	now := time.Now()
	lost, err := s.drawAssignmentPictures(ctx, id, qs, CanvasQueueAt)
	if err != nil {
		return err
	}
	if len(lost) > 0 {
		_, err := s.queueCanvasPublish(ctx, actorID, id, qs, lost, now)
		return err
	}
	wsID, err := assignmentWorkspace(ctx, s.pool, id)
	if err != nil {
		return err
	}
	published := false
	err = s.inTx(ctx, func(tx pgx.Tx) error {
		kind, draft, qs, err := s.publishChecksTx(ctx, tx, id, wsID, actorID, qs, now)
		if err != nil {
			return err
		}
		var current *string
		if err := tx.QueryRow(ctx, `SELECT publishing_id FROM assignments WHERE id=$1`, id).Scan(&current); err != nil {
			return err
		}
		if current == nil || *current != publishID {
			return nil
		}
		if draft {
			if err := s.publishAssignmentTx(ctx, tx, id, wsID, actorID, kind, qs, now); err != nil {
				return err
			}
			published = true
		}
		return clearCanvasPublishTx(ctx, tx, id, nil)
	})
	if err == nil && published {
		if hook := s.canvasPublished.Load(); hook != nil {
			(*hook)(ctx, id)
		}
	}
	return err
}

// clearCanvasPublishTx ends a draft's queued publish, keeping publishErr as
// what stopped it (none: cleared).
func clearCanvasPublishTx(ctx context.Context, tx pgx.Tx, id string, publishErr *AssignmentPublishError) error {
	if _, err := tx.Exec(ctx, `DELETE FROM canvas_redraws WHERE assignment_id=$1`, id); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE assignments SET publishing_id=NULL, publishing_by=NULL, publishing_questions=NULL,
		publish_error=$2 WHERE id=$1`, id, publishErr)
	return err
}

// ReleaseCanvasRedraw hands a claimed canvas back to wait: the renderer was
// busy or the worker stopping, or (failed) its draw failed, counted towards
// redrawAttempts, past which the publish stops. It answers whether it
// stopped.
func (s *Store) ReleaseCanvasRedraw(ctx context.Context, r *CanvasRedraw, failed bool) (bool, error) {
	if failed && r.Attempts+1 >= redrawAttempts {
		return true, s.StopCanvasPublish(ctx, r.AssignmentID, r.PublishID, &AssignmentPublishError{Code: PublishFailed,
			Detail: CanvasPublishFailedText})
	}
	add := 0
	if failed {
		add = 1
	}
	_, err := s.pool.Exec(ctx, `UPDATE canvas_redraws SET status='waiting', claimed_at=now(), attempts=attempts+$4
		WHERE assignment_id=$1 AND publish_id=$2 AND position=$3 AND status='drawing'`, r.AssignmentID, r.PublishID, r.Position, add)
	return false, err
}

// StopCanvasPublish ends publish publishID of a draft with publishErr, shown
// on it until it is published again: it stays a draft. A later publish
// (cancelled and published again) is left as it is.
func (s *Store) StopCanvasPublish(ctx context.Context, id, publishID string, publishErr *AssignmentPublishError) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		var current *string
		err := tx.QueryRow(ctx, `SELECT publishing_id FROM assignments WHERE id=$1 FOR UPDATE`, id).Scan(&current)
		if isNoRows(err) || err == nil && (current == nil || *current != publishID) {
			return nil
		}
		if err != nil {
			return err
		}
		return clearCanvasPublishTx(ctx, tx, id, publishErr)
	})
}

// CancelCanvasPublish drops a publishing draft's waiting canvases (Epo
// 2026-12-12): a draw running finishes and keeps its picture, and the draft
// stays one.
func (s *Store) CancelCanvasPublish(ctx context.Context, actorID, id string, now time.Time) (Assignment, error) {
	wsID, err := assignmentWorkspace(ctx, s.pool, id)
	if err != nil {
		return Assignment{}, err
	}
	err = s.inTx(ctx, func(tx pgx.Tx) error {
		if err := s.lockAssignmentStaffTx(ctx, tx, wsID, actorID); err != nil {
			return err
		}
		return clearCanvasPublishTx(ctx, tx, id, nil)
	})
	if err != nil {
		return Assignment{}, err
	}
	return s.GetAssignment(ctx, actorID, id, now)
}

// fillAssignmentPublishing reads managed drafts' publishes: how many of their
// canvases are drawn, and the error that stopped the last.
func (s *Store) fillAssignmentPublishing(ctx context.Context, ids []string, at map[string]int, list []Assignment) error {
	rows, err := s.pool.Query(ctx, `SELECT a.id, a.publish_error,
			(SELECT count(*) FILTER (WHERE c.status='drawn') FROM canvas_redraws c WHERE c.assignment_id=a.id AND c.publish_id=a.publishing_id),
			(SELECT count(*) FROM canvas_redraws c WHERE c.assignment_id=a.id AND c.publish_id=a.publishing_id)
		FROM assignments a WHERE a.id=ANY($1::text[]) AND a.draft AND (a.publishing_id IS NOT NULL OR a.publish_error IS NOT NULL)`, ids)
	if err != nil {
		return err
	}
	var id string
	var publishErr *AssignmentPublishError
	var done, total int
	_, err = pgx.ForEachRow(rows, []any{&id, &publishErr, &done, &total}, func() error {
		manage := list[at[id]].Manage
		if publishErr != nil {
			manage.PublishError, publishErr = publishErr, nil
		} else {
			manage.Publishing = &AssignmentPublishing{Done: done, Total: total}
		}
		return nil
	})
	return err
}
