package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/questions"
)

// Publishing an assignment draws any canvas picture whose file is gone (Epo
// 2026-12-10, P7: a canvas picture always exists, with no pending state;
// todo-canvas-picture-renderer.md §7), a drawn sample answer's too (Epo
// 2026-12-11). Every path to publishAssignmentTx
// (PublishAssignment, RepublishAssignment and the makeGradedQuizTx creators:
// CreateMaterial, CreateMaterialDraft, CopyQuizToGradedQuiz,
// CreateQuizFromBank) first hands the questions it freezes to the drawer
// (boardpictures.Pictures, set at start), outside its transaction: it starts
// a draw for each such canvas and holds the request until they finish or its
// wait passes, refusing the publish with ErrCanvasPicturesDrawing while they
// go on.

// CanvasPictureDrawer draws the missing pictures of questions' canvases and
// drawn sample answers before they are frozen.
type CanvasPictureDrawer interface {
	DrawMissing(ctx context.Context, qs []map[string]any) error
}

// ErrCanvasPicturesDrawing refuses a publish whose canvas pictures are still
// being drawn past the wait; the draws carry on, so publishing again finds
// them done.
var ErrCanvasPicturesDrawing = errors.New("Capy is still drawing this assignment's canvas pictures; publish again in a moment")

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
	board := "canvas"
	if e.Sample {
		board = "drawn sample answer"
	}
	return fmt.Sprintf("the picture of question %d's %s could not be drawn: %s", e.Question, board, e.Reason)
}

// ConfigureCanvasPictures sets the drawer publishing waits on (main.go).
func (s *Store) ConfigureCanvasPictures(d CanvasPictureDrawer) { s.canvasPictures.Store(&d) }

// drawMissingPictures hands qs to the drawer when any holds a drawn canvas
// or drawn sample answer; with none configured such a publish fails, never
// freezing a drawn board without its picture.
func (s *Store) drawMissingPictures(ctx context.Context, qs []map[string]any) error {
	drawn := false
	for _, q := range qs {
		drawn = drawn || len(questions.DrawnBoards(q)) > 0
	}
	if !drawn {
		return nil
	}
	d := s.canvasPictures.Load()
	if d == nil {
		return errors.New("store: no canvas picture drawer is configured")
	}
	return (*d).DrawMissing(ctx, qs)
}

// drawGradedQuizPictures is drawMissingPictures for a quiz a graded quiz is
// made with (makeGradedQuizTx): its questions as written, when it publishes.
func (s *Store) drawGradedQuizPictures(ctx context.Context, mt Material) error {
	if mt.GradedQuiz == nil || mt.GradedQuiz.Draft || mt.Kind != MaterialQuiz {
		return nil
	}
	raw, _, err := materialdoc.ExtractQuiz(mt.Content)
	if err != nil || len(raw) == 0 {
		// makeGradedQuizTx refuses what does not read.
		return nil
	}
	var qs []map[string]any
	if err := json.Unmarshal(raw, &qs); err != nil {
		return nil
	}
	return s.drawMissingPictures(ctx, qs)
}

// canvasPictureSlot holds the configured drawer.
type canvasPictureSlot = atomic.Pointer[CanvasPictureDrawer]

// EditorAssetsByID reads the asset rows of ids, those that exist, by id.
func (s *Store) EditorAssetsByID(ctx context.Context, ids []string) (map[string]EditorAsset, error) {
	out := map[string]EditorAsset{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT `+editorAssetCols+` FROM editor_assets WHERE id = ANY($1::text[])`, ids)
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
