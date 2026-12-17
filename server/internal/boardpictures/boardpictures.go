// Package boardpictures serves the collaboration server's picture renderer
// (collaboration-rs/crates/picture, todo-canvas-picture-renderer.md): the
// files of the pictures a question canvas's board holds, sent with each draw
// since collab has no bucket client (§2, P8), and the draws publishing makes
// in its request for the pictures of canvases and drawn sample answers whose
// file is gone (§13.6, Epo 2026-12-12; samples Epo 2026-12-11).
//
// A board's pictures are read from their rows first: past the limits a board
// may hold (boardcatalog.PicturesMax, each at most PictureBytesMax) the
// draw is refused naming the picture before any file is read. Each file then
// comes through the disk cache (assetcache, BOARD_ASSET_CACHE_BYTES). A
// picture whose row or file is gone is left out and drawn as missing (Epo
// 2026-12-10: a board never fails on an asset it cannot resolve).
package boardpictures

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// IOBudget is the time a publish's trips for its lost pictures share (Epo
// 2026-12-12, "5 seconds should be enough for both reading + uploading
// attempted once"): the bucket checks of its canvas pictures, the boards'
// read from Postgres, the files of the pictures on them and each drawn
// picture's upload, each tried once. The draws run beside it, under collab's
// own limits (a 3 s wait for the renderer, 5 s a draw).
const IOBudget = 5 * time.Second

// DrawBudget caps a publish's draws in its request in total, their waits for
// the renderer included (Epo 2026-12-12, "cap 60s"): past it the publish is
// collab's busy refusal, the pictures already drawn kept, so trying again
// goes on from there.
const DrawBudget = 60 * time.Second

// headsAtOnce bounds the bucket checks one publish runs at once.
const headsAtOnce = 8

// Keep the same bucket fan-out even for boards with more placements.
const readsAtOnce = 10

// Store is what the pictures are read and drawn with (store.Store).
type Store interface {
	EditorAssetsByID(ctx context.Context, ids []string) (map[string]store.EditorAsset, error)
	EditorAssetBoards(ctx context.Context, ids []string) (map[string]json.RawMessage, error)
	DrawQuestionBoard(ctx context.Context, board json.RawMessage, images map[string][]byte) ([]byte, error)
	MarkPictureWebP(ctx context.Context, path string) error
	EnqueueBlobDeletion(ctx context.Context, path string) error
}

// Bucket holds the pictures (blob.Store).
type Bucket interface {
	Head(ctx context.Context, path string) (blob.ObjectInfo, error)
	PutObjectOnce(ctx context.Context, key string, body io.ReadSeeker, contentType, cacheControl string) (string, error)
}

// Cache reads an object through the disk cache (assetcache.Cache).
type Cache interface {
	Read(ctx context.Context, path string, size, limit int64) ([]byte, error)
}

// Pictures reads boards' pictures and draws missing canvas pictures.
type Pictures struct {
	store  Store
	bucket Bucket
	cache  Cache
	budget time.Duration
	draws  time.Duration
}

// New reads pictures from bucket through cache and draws with st.
func New(st Store, bucket Bucket, cache Cache) *Pictures {
	return &Pictures{store: st, bucket: bucket, cache: cache, budget: IOBudget, draws: DrawBudget}
}

// Refusal is a board's pictures past the limits a board may hold, naming
// the picture by its asset.
type Refusal struct {
	Picture string
	Reason  string
}

func (r *Refusal) Error() string { return "picture " + r.Picture + " " + r.Reason }

// Files reads the files of a board's pictures, each id on the board to its
// image asset, for a draw: by their id on the board, the ones whose row or
// file is gone left out (drawn as missing). Past the limits it is a
// *Refusal naming the picture, before any file is read.
func (p *Pictures) Files(ctx context.Context, pictures map[string]string) (map[string][]byte, error) {
	ids := slices.Sorted(maps.Keys(pictures))
	if len(ids) > boardcatalog.PicturesMax {
		return nil, &Refusal{Picture: pictures[ids[boardcatalog.PicturesMax]], Reason: boardcatalog.PictureOneMore()}
	}
	assets := make([]string, 0, len(ids))
	for _, id := range ids {
		assets = append(assets, pictures[id])
	}
	rows, err := p.store.EditorAssetsByID(ctx, assets)
	if err != nil {
		return nil, err
	}
	type source struct {
		id, path string
		size     int64
	}
	var total int64
	sources := make([]source, 0, len(ids))
	for _, id := range ids {
		asset, ok := rows[pictures[id]]
		switch {
		case !ok:
			continue
		case asset.Purpose != "image":
			return nil, &Refusal{Picture: asset.ID, Reason: boardcatalog.PictureNotImage()}
		case asset.SizeBytes > boardcatalog.PictureBytesMax:
			return nil, &Refusal{Picture: asset.ID, Reason: boardcatalog.PictureOver(asset.SizeBytes)}
		}
		total += asset.SizeBytes
		if total > boardcatalog.PicturesBytesMax {
			return nil, &Refusal{Picture: asset.ID, Reason: boardcatalog.PictureOverTotal()}
		}
		sources = append(sources, source{id, asset.ObjectPath, asset.SizeBytes})
	}
	type read struct {
		id   string
		data []byte
		err  error
	}
	reads := make(chan read, len(sources))
	slots := make(chan struct{}, readsAtOnce)
	for _, file := range sources {
		slots <- struct{}{}
		go func() {
			defer func() { <-slots }()
			data, err := p.cache.Read(ctx, file.path, file.size, boardcatalog.PictureBytesMax)
			reads <- read{file.id, data, err}
		}()
	}
	files := map[string][]byte{}
	var failed error
	for range sources {
		r := <-reads
		switch {
		case errors.Is(r.err, blob.ErrNotFound):
		case r.err != nil:
			failed = errors.Join(failed, fmt.Errorf("picture %s: %w", r.id, r.err))
		default:
			files[r.id] = r.data
		}
	}
	if failed != nil {
		return nil, failed
	}
	// The bucket or disk file may disagree with its row. Use source order
	// again so the refusal identifies the same file on every attempt.
	total = 0
	for _, file := range sources {
		total += int64(len(files[file.id]))
		if total > boardcatalog.PicturesBytesMax {
			return nil, &Refusal{Picture: pictures[file.id], Reason: boardcatalog.PictureOverTotal()}
		}
	}
	return files, nil
}

// DrawMissing draws, before qs are frozen and in the request, the picture of
// every drawn canvas and drawn sample answer whose picture's file is gone
// from the bucket (store.CanvasPictureDrawer). It reads and writes only the
// rows owns admits for their question (its quiz's, its bank question's),
// ready and untrashed, so a question naming anyone else's rows, or a pending
// upload's, makes it read or write nothing of theirs: a canvas whose board or
// picture is not admitted is left as it is, and a picture on its board that
// is not is drawn as missing. A sample answer's board holds its question's
// parts locked, which the renderer fades under the answer as Done does. One
// whose board is gone is left as it is, shown as missing.
//
// Its trips share IOBudget, each tried once, and the draws run one at a time
// beside it, DrawBudget in all. With queueAt above 0 and at least that many
// lost, it draws none and answers them, for the publish to queue (Epo
// 2026-12-12, store.CanvasQueueAt). A board the renderer refuses (too slow, too big, a crash, what it
// cannot draw) is a *store.CanvasPictureError naming its question; a busy
// renderer (no slot within its wait, or collab's memory full), or draws past
// DrawBudget, is collab's busy refusal as it is everywhere
// (store.ErrCollaborationBusy, Epo 2026-12-12: not a failure); a trip that fails or runs past the budget, or a
// draw that fails, is a *store.CanvasPictureFailed naming it and the step,
// with the cause for Sentry.
func (p *Pictures) DrawMissing(ctx context.Context, qs []map[string]any, owns func(i int, asset store.EditorAsset) bool, queueAt int) ([]store.LostCanvas, error) {
	type canvas struct {
		question int
		questions.DrawnBoard
	}
	var canvases []canvas
	var ids []string
	for i, q := range qs {
		for _, c := range questions.DrawnBoards(q) {
			canvases = append(canvases, canvas{i + 1, c})
			ids = append(ids, c.Board, c.Image)
			ids = append(ids, slices.Collect(maps.Values(c.Pictures))...)
		}
	}
	if len(canvases) == 0 {
		return nil, nil
	}
	rows, err := p.store.EditorAssetsByID(ctx, ids)
	if err != nil {
		return nil, err
	}
	// owned: id's row is question's owner's, ready and untrashed, of purpose.
	owned := func(question int, id, purpose string) bool {
		asset, ok := rows[id]
		return ok && asset.Purpose == purpose && asset.Status == "ready" && !asset.Trashed && owns(question-1, asset)
	}
	// A picture not admitted is drawn as missing (each canvas's map is its
	// own, from questions.CanvasPictures).
	for _, c := range canvases {
		maps.DeleteFunc(c.Pictures, func(_, asset string) bool { return !owned(c.question, asset, "image") })
	}
	budget := &budget{left: p.budget}
	failed := func(c canvas, step string, cause error) error {
		return &store.CanvasPictureFailed{Question: c.question, Sample: c.Sample, Step: step, Cause: cause}
	}
	// Every publish asks the bucket for each canvas's picture, a few at a
	// time, so one with many canvases does not wait on them in a row.
	missing := make([]bool, len(canvases))
	headErrs := make([]error, len(canvases))
	err = budget.spend(ctx, func(ctx context.Context) error {
		heads := make(chan struct{}, headsAtOnce)
		var group sync.WaitGroup
		for i, c := range canvases {
			if !owned(c.question, c.Image, "image") || !owned(c.question, c.Board, "board") {
				continue
			}
			image := rows[c.Image]
			group.Go(func() {
				heads <- struct{}{}
				defer func() { <-heads }()
				_, err := p.bucket.Head(ctx, image.ObjectPath)
				switch {
				case errors.Is(err, blob.ErrNotFound):
					missing[i] = true
				case err != nil:
					headErrs[i] = err
				}
			})
		}
		group.Wait()
		return nil
	})
	if err != nil {
		return nil, err
	}
	var lost []canvas
	var boardIDs []string
	for i, c := range canvases {
		if headErrs[i] != nil {
			return nil, failed(c, store.PictureStepCheck, headErrs[i])
		}
		if missing[i] {
			lost = append(lost, c)
			boardIDs = append(boardIDs, c.Board)
		}
	}
	if len(lost) == 0 {
		return nil, nil
	}
	if queueAt > 0 && len(lost) >= queueAt {
		queued := make([]store.LostCanvas, len(lost))
		for i, c := range lost {
			queued[i] = store.LostCanvas{Question: c.question, Sample: c.Sample, Board: c.Board, Image: c.Image, Pictures: c.Pictures}
		}
		return queued, nil
	}
	var boards map[string]json.RawMessage
	if err := budget.spend(ctx, func(ctx context.Context) (err error) {
		boards, err = p.store.EditorAssetBoards(ctx, boardIDs)
		return err
	}); err != nil {
		return nil, failed(lost[0], store.PictureStepBoard, err)
	}
	draws, cancel := context.WithTimeout(ctx, p.draws)
	defer cancel()
	for _, c := range lost {
		board, ok := boards[c.Board]
		if !ok {
			// Nothing to draw from: the canvas stays shown as missing.
			continue
		}
		if draws.Err() != nil {
			return nil, store.ErrCollaborationBusy
		}
		if err := p.redraw(ctx, draws, budget, board, rows[c.Image], c.Pictures); err != nil {
			return nil, canvasError(c.question, c.Sample, err)
		}
	}
	return nil, nil
}

// canvasError is a redraw's error as its publish's, naming the question: a
// refused board's CanvasPictureError, a step's CanvasPictureFailed, a busy
// renderer as it is.
func canvasError(question int, sample bool, err error) error {
	var step *stepError
	var refused *store.EditRefusal
	var over *Refusal
	switch {
	case errors.As(err, &refused) && refused.Code == store.PictureRefused:
		return &store.CanvasPictureError{Question: question, Sample: sample, Reason: refused.Message}
	case errors.As(err, &over):
		return &store.CanvasPictureError{Question: question, Sample: sample, Reason: over.Error()}
	case errors.As(err, &step):
		return &store.CanvasPictureFailed{Question: question, Sample: sample, Step: step.step, Cause: step.err}
	}
	return err
}

// budget is the time a publish's trips may still take (IOBudget).
type budget struct{ left time.Duration }

// spend runs one trip within what is left of the budget and takes its time
// off; one past it is cut off by its context.
func (b *budget) spend(ctx context.Context, trip func(context.Context) error) error {
	if b.left <= 0 {
		return context.DeadlineExceeded
	}
	ctx, cancel := context.WithTimeout(ctx, b.left)
	defer cancel()
	started := time.Now()
	err := trip(ctx)
	b.left -= time.Since(started)
	return err
}

// stepError is a redraw's failure at one step (store.PictureStep*).
type stepError struct {
	step string
	err  error
}

func (e *stepError) Error() string { return e.step + ": " + e.err.Error() }
func (e *stepError) Unwrap() error { return e.err }

// redraw draws a canvas's or sample answer's picture from its board and puts
// it where its lost file was (the asset and its copies share the path), as
// WebP: the pictures' files and the upload within the budget, the draw
// beside it within draws. The path is queued for the reaper too, which deletes it only
// while no row names it, in case the rows went while it drew (the quiz
// deleted).
func (p *Pictures) redraw(ctx, draws context.Context, budget *budget, board json.RawMessage, image store.EditorAsset, pictures map[string]string) error {
	var files map[string][]byte
	err := budget.spend(ctx, func(ctx context.Context) (err error) {
		files, err = p.Files(ctx, pictures)
		return err
	})
	var over *Refusal
	if errors.As(err, &over) {
		return err
	}
	if err != nil {
		return &stepError{store.PictureStepPictures, err}
	}
	picture, err := p.store.DrawQuestionBoard(draws, board, files)
	var refused *store.EditRefusal
	switch {
	case errors.As(err, &refused) && refused.Code == store.PictureRefused:
		return err
	case errors.Is(err, store.ErrCollaborationBusy):
		return err
	case err != nil && draws.Err() != nil && ctx.Err() == nil:
		// Past the publish's draws in all.
		return store.ErrCollaborationBusy
	case err != nil:
		return &stepError{store.PictureStepDraw, err}
	}
	err = budget.spend(ctx, func(ctx context.Context) error {
		if _, err := p.bucket.PutObjectOnce(ctx, image.ObjectPath, bytes.NewReader(picture), "image/webp", ""); err != nil {
			return err
		}
		if err := p.store.EnqueueBlobDeletion(ctx, image.ObjectPath); err != nil {
			return err
		}
		if image.ContentType != "image/webp" {
			return p.store.MarkPictureWebP(ctx, image.ObjectPath)
		}
		return nil
	})
	if err != nil {
		return &stepError{store.PictureStepStore, err}
	}
	return nil
}
