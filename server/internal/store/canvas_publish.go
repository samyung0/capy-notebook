package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/questions"
)

// Publishing an assignment draws any canvas picture whose file is gone (Epo
// 2026-12-10, P7: a canvas picture always exists, with no pending state;
// todo-canvas-picture-renderer.md §7), a drawn sample answer's too (Epo
// 2026-12-11). The paths that freeze questions their owner holds first hand
// them to the drawer (boardpictures.Pictures, set at start), outside their
// transaction, with the owner whose rows it may read and write:
// PublishAssignment and RepublishAssignment the assignment's quiz,
// CopyQuizToGradedQuiz the source quiz, CreateQuizFromBank each picked bank
// question. It draws each such canvas in the request, its drawing capped at
// 60 s, and a picture it cannot draw again refuses the publish
// (CanvasPictureError, CanvasPictureFailed). Publishing a draft with
// CanvasQueueAt or more lost pictures queues them instead (Epo 2026-12-12,
// canvas_redraws.go): the draft is publishing while a worker draws them, and
// goes live when the last lands. A graded quiz made with new
// content (CreateMaterial, CreateMaterialDraft) draws nothing: a drawn canvas
// is its quiz's own assets, which a quiz has only once it exists, so nothing
// in new content is the new quiz's to draw.

// CanvasPictureDrawer draws the missing pictures of questions' canvases and
// drawn sample answers before they are frozen, reading and writing only the
// asset rows owns admits for question i (from 0) of qs. With queueAt above 0
// and at least that many lost, it draws none and answers them.
type CanvasPictureDrawer interface {
	DrawMissing(ctx context.Context, qs []map[string]any, owns func(i int, asset EditorAsset) bool, queueAt int) ([]LostCanvas, error)
}

// CanvasQueueAt is how many lost pictures queue a draft's publish rather than
// draw in its request (Epo 2026-12-12: under 5 in the request).
const CanvasQueueAt = 5

// LostCanvas is a canvas or drawn sample answer whose picture's file is gone:
// its board and picture assets, and the pictures on its board it may read
// (their id on the board to their asset).
type LostCanvas struct {
	// Question is the question's place, from 1.
	Question int
	Sample   bool
	Board    string
	Image    string
	Pictures map[string]string
}

// CanvasPictureError is a canvas or drawn sample answer (Sample) whose
// missing picture could not be drawn: its board holds something the renderer
// refuses (Reason, the renderer's words). The publish is refused naming it.
type CanvasPictureError struct {
	// Question is the question's place in the assignment, from 1.
	Question int
	Sample   bool
	Reason   string
}

func (e *CanvasPictureError) Error() string {
	return fmt.Sprintf("the picture of question %d's %s could not be drawn: %s", e.Question, drawnBoardName(e.Sample), e.Reason)
}

func drawnBoardName(sample bool) string {
	if sample {
		return "drawn sample answer"
	}
	return "canvas"
}

// The steps a lost picture's redraw fails at (CanvasPictureFailed.Step).
const (
	PictureStepCheck    = "its picture could not be checked"
	PictureStepBoard    = "its board could not be read"
	PictureStepPictures = "the pictures on its board could not be read"
	PictureStepDraw     = "the drawing failed"
	PictureStepStore    = "the new picture could not be stored"
)

// CanvasPictureFailed is a canvas or drawn sample answer (Sample) whose lost
// picture could not be drawn again in the request (Epo 2026-12-12, §13.6):
// a trip failed or ran past the budget, each tried once, or the renderer was
// busy or failed (Step). Its Error is built from fixed parts, with no error
// text: MCP agents get it (canvas_picture_failed), people the toast's generic
// words, and Sentry the Cause with the request's trace id.
type CanvasPictureFailed struct {
	// Question is the question's place in the assignment, from 1.
	Question int
	Sample   bool
	Step     string
	// Copying: the questions were being copied into a new graded quiz, so
	// nothing was made; else nothing was published.
	Copying bool
	Cause   error
}

func (e *CanvasPictureFailed) Error() string {
	outcome := "nothing was published"
	if e.Copying {
		outcome = "nothing was made"
	}
	return fmt.Sprintf("the picture of question %d's %s is lost and could not be drawn again: %s; %s",
		e.Question, drawnBoardName(e.Sample), e.Step, outcome)
}

func (e *CanvasPictureFailed) Unwrap() error { return e.Cause }

// ConfigureCanvasPictures sets the drawer publishing waits on (main.go).
func (s *Store) ConfigureCanvasPictures(d CanvasPictureDrawer) { s.canvasPictures.Store(&d) }

// drawMissingPictures hands qs to the drawer, with the owner of their rows,
// when any holds a drawn canvas or drawn sample answer; with none configured
// such a publish fails, never freezing a drawn board without its picture.
func (s *Store) drawMissingPictures(ctx context.Context, qs []map[string]any, owns func(i int, asset EditorAsset) bool) error {
	_, err := s.drawOrQueuePictures(ctx, qs, owns, 0)
	return err
}

// drawOrQueuePictures is drawMissingPictures answering the lost pictures
// instead when queueAt or more are (CanvasPictureDrawer).
func (s *Store) drawOrQueuePictures(ctx context.Context, qs []map[string]any, owns func(i int, asset EditorAsset) bool, queueAt int) ([]LostCanvas, error) {
	if !anyDrawn(qs) {
		return nil, nil
	}
	d := s.canvasPictures.Load()
	if d == nil {
		return nil, errors.New("store: no canvas picture drawer is configured")
	}
	return (*d).DrawMissing(ctx, qs, owns, queueAt)
}

// anyDrawn: some question of qs holds a drawn canvas or drawn sample answer.
func anyDrawn(qs []map[string]any) bool {
	for _, q := range qs {
		if len(questions.DrawnBoards(q)) > 0 {
			return true
		}
	}
	return false
}

// drawAssignmentPictures is drawOrQueuePictures for an assignment's quiz as
// it is now (qs): its rows are the quiz's.
func (s *Store) drawAssignmentPictures(ctx context.Context, id string, qs []map[string]any, queueAt int) ([]LostCanvas, error) {
	if !anyDrawn(qs) {
		return nil, nil
	}
	quizID, err := s.AssignmentSourceQuiz(ctx, id)
	if err != nil {
		return nil, err
	}
	return s.drawOrQueuePictures(ctx, qs, materialOwns(quizID), queueAt)
}

// drawCopiedPictures is drawOrQueuePictures for the questions a graded quiz
// published as it is made copies (CreateQuizFromBank, CopyQuizToGradedQuiz):
// a failure says nothing was made. With CanvasQueueAt or more lost it draws
// none and returns the entries to queue along with creation of the copy.
func (s *Store) drawCopiedPictures(ctx context.Context, qs []map[string]any, owns func(i int, asset EditorAsset) bool) ([]LostCanvas, error) {
	lost, err := s.drawOrQueuePictures(ctx, qs, owns, CanvasQueueAt)
	var failed *CanvasPictureFailed
	if errors.As(err, &failed) {
		failed.Copying = true
	}
	return lost, err
}

// materialOwns admits the rows of material id, none when id is "".
func materialOwns(id string) func(int, EditorAsset) bool {
	return func(_ int, asset EditorAsset) bool { return id != "" && asset.MaterialID == id }
}

// canvasPictureSlot holds the configured drawer.
type canvasPictureSlot = atomic.Pointer[CanvasPictureDrawer]

// EditorAssetBoards reads the boards of the board assets of ids, those that
// exist, by id, in one query.
func (s *Store) EditorAssetBoards(ctx context.Context, ids []string) (map[string]json.RawMessage, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, board FROM editor_assets
		WHERE id = ANY($1::text[]) AND purpose='board'`, ids)
	if err != nil {
		return nil, err
	}
	out := map[string]json.RawMessage{}
	var id string
	var board json.RawMessage
	_, err = pgx.ForEachRow(rows, []any{&id, &board}, func() error {
		out[id] = board
		return nil
	})
	return out, err
}

// EditorAssetsByID reads the asset rows of ids, those that exist, by id.
func (s *Store) EditorAssetsByID(ctx context.Context, ids []string) (map[string]EditorAsset, error) {
	return editorAssetsByID(ctx, s.pool, ids)
}

func editorAssetsByID(ctx context.Context, q rowsQueryer, ids []string) (map[string]EditorAsset, error) {
	out := map[string]EditorAsset{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := q.Query(ctx, `SELECT `+editorAssetCols+` FROM editor_assets WHERE id = ANY($1::text[])`, ids)
	if err != nil {
		return nil, err
	}
	found, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (EditorAsset, error) { return scanEditorAsset(row) })
	if err != nil {
		return nil, err
	}
	for _, asset := range found {
		out[asset.ID] = asset
	}
	return out, nil
}

// MarkPictureWebP records that the object at path is now a WebP: publishing
// put a drawn picture where a canvas's lost one was, which Done may have
// stored as a JPEG (Safari has no WebP encoder). Every image row over the
// path (the asset and its copies, which share it) takes the type the grader
// is sent; their charged sizes stay as they were.
func (s *Store) MarkPictureWebP(ctx context.Context, path string) error {
	_, err := s.pool.Exec(ctx, `UPDATE editor_assets SET content_type='image/webp'
		WHERE object_path=$1 AND purpose='image' AND content_type <> 'image/webp'`, path)
	return err
}
