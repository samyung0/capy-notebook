// Package boardpictures serves the collaboration server's picture renderer
// (collaboration-rs/crates/picture, todo-canvas-picture-renderer.md): the
// files of the pictures a question canvas's board holds, sent with each draw
// since collab has no bucket client (§2, P8), and the draws publishing waits
// on for the pictures of canvases and drawn sample answers whose file is
// gone (§7, P7; samples Epo 2026-12-11).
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
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// PublishWait is how long a publish waits on the canvas pictures it draws
// before it is refused (store.ErrCanvasPicturesDrawing) while they go on.
// Epo expects under 10 s with pictures (2026-12-10). Measured 2026-12-10 on
// the developer's Mac (8 GB, release build, `draw_times` in collab's
// board_agent/tests.rs: the question route's replay, records and picture),
// over the picture crate's 17 fixture boards, the pinned question board, and
// that board with 10 pictures (5.6 MB of PNG and JPEG up to 2400 px, a
// 270 KB WebP): with the Mac otherwise quiet the fixtures drew in 35-168 ms
// (median of 5; slowest 365 ms), the question board in 71 ms and the 10
// pictures in 292 ms (cold 405 ms); with the Mac loaded by Go tests and
// another session's builds the 10 pictures took 1.8-2.7 s. The rest is the
// bucket: the board, up to 10 pictures read at once through the cache, and
// the picture put back, each a round trip to R2. Draws take turns in collab
// (one whole board at a time), so each lost picture of an assignment adds
// its draw. 8 s holds a loaded 10-picture draw and its bucket trips with
// room, inside every browser's and Cloudflare's request time.
const PublishWait = 8 * time.Second

// drawTimeout bounds one background draw, which outlives the request that
// started it.
const drawTimeout = 2 * time.Minute

// headsAtOnce bounds the bucket checks one publish runs at once.
const headsAtOnce = 8

// Store is what the pictures are read and drawn with (store.Store).
type Store interface {
	EditorAssetsByID(ctx context.Context, ids []string) (map[string]store.EditorAsset, error)
	DrawQuestionBoard(ctx context.Context, board []byte, images map[string][]byte) ([]byte, error)
	MarkPictureWebP(ctx context.Context, path string) error
}

// Bucket holds the boards and pictures (blob.Store).
type Bucket interface {
	Head(ctx context.Context, path string) (blob.ObjectInfo, error)
	Open(ctx context.Context, path string) (io.ReadCloser, error)
	PutObjectOnce(ctx context.Context, key string, body io.ReadSeeker, contentType, cacheControl string) (string, error)
}

// Cache reads an object through the disk cache (assetcache.Cache).
type Cache interface {
	Read(ctx context.Context, path string, limit int64) ([]byte, error)
}

// Pictures reads boards' pictures and draws missing canvas pictures.
type Pictures struct {
	store  Store
	bucket Bucket
	cache  Cache
	wait   time.Duration

	mu sync.Mutex
	// drawing are the draws running, by the object path they write: a
	// second publish waits on the first's.
	drawing map[string]*draw
}

// draw is one background draw; done closes when err is set.
type draw struct {
	done chan struct{}
	err  error
}

// New reads pictures from bucket through cache and draws with st.
func New(st Store, bucket Bucket, cache Cache) *Pictures {
	return &Pictures{store: st, bucket: bucket, cache: cache, wait: PublishWait, drawing: map[string]*draw{}}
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
	paths := map[string]string{}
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
		paths[id] = asset.ObjectPath
	}
	type read struct {
		id   string
		data []byte
		err  error
	}
	reads := make(chan read, len(paths))
	for id, path := range paths {
		go func() {
			data, err := p.cache.Read(ctx, path, boardcatalog.PictureBytesMax)
			reads <- read{id, data, err}
		}()
	}
	files := map[string][]byte{}
	var failed error
	for range paths {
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
	return files, nil
}

// DrawMissing draws, before qs are frozen, the picture of every drawn canvas
// and drawn sample answer whose picture's file is gone from the bucket
// (store.CanvasPictureDrawer), each in the background, waiting until they
// finish or PublishWait passes (store.ErrCanvasPicturesDrawing, the draws
// going on). A sample answer's board holds its question's parts locked, which
// the renderer fades under the answer as Done does. One whose picture's row
// or board is gone is left as it is, shown as missing. A board the renderer
// refuses is a *store.CanvasPictureError naming its question.
func (p *Pictures) DrawMissing(ctx context.Context, qs []map[string]any) error {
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
		}
	}
	if len(canvases) == 0 {
		return nil
	}
	rows, err := p.store.EditorAssetsByID(ctx, ids)
	if err != nil {
		return err
	}
	// Every publish asks the bucket for each canvas's picture, a few at a
	// time, so one with many canvases does not wait on them in a row.
	missing := make([]bool, len(canvases))
	heads := make(chan struct{}, headsAtOnce)
	var group sync.WaitGroup
	var headErr error
	var headMu sync.Mutex
	for i, c := range canvases {
		image, okImage := rows[c.Image]
		board, okBoard := rows[c.Board]
		if !okImage || !okBoard || image.Purpose != "image" || board.Purpose != "board" {
			continue
		}
		group.Go(func() {
			heads <- struct{}{}
			defer func() { <-heads }()
			_, err := p.bucket.Head(ctx, image.ObjectPath)
			switch {
			case errors.Is(err, blob.ErrNotFound):
				missing[i] = true
			case err != nil:
				headMu.Lock()
				headErr = errors.Join(headErr, err)
				headMu.Unlock()
			}
		})
	}
	group.Wait()
	if headErr != nil {
		return headErr
	}
	type started struct {
		question int
		sample   bool
		*draw
	}
	var waits []started
	for i, c := range canvases {
		if missing[i] {
			waits = append(waits, started{c.question, c.Sample, p.start(ctx, rows[c.Board], rows[c.Image], c.Pictures)})
		}
	}
	timer := time.NewTimer(p.wait)
	defer timer.Stop()
	for _, w := range waits {
		select {
		case <-w.done:
		case <-timer.C:
			return store.ErrCanvasPicturesDrawing
		case <-ctx.Done():
			return ctx.Err()
		}
		var refused *store.EditRefusal
		var over *Refusal
		switch {
		// Collaboration's memory share is full: still drawing, as a slow
		// draw is, and publishing again retries (todo-collab-memory.md).
		case errors.Is(w.err, store.ErrCollaborationBusy):
			return store.ErrCanvasPicturesDrawing
		case errors.As(w.err, &refused) && refused.Code == store.PictureRefused:
			return &store.CanvasPictureError{Question: w.question, Sample: w.sample, Reason: refused.Message}
		case errors.As(w.err, &over):
			return &store.CanvasPictureError{Question: w.question, Sample: w.sample, Reason: over.Error()}
		case w.err != nil:
			return w.err
		}
	}
	return nil
}

// start draws image's picture of board in the background, or joins the
// draw of it already running.
func (p *Pictures) start(ctx context.Context, board, image store.EditorAsset, pictures map[string]string) *draw {
	p.mu.Lock()
	defer p.mu.Unlock()
	if d := p.drawing[image.ObjectPath]; d != nil {
		return d
	}
	d := &draw{done: make(chan struct{})}
	p.drawing[image.ObjectPath] = d
	go func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), drawTimeout)
		defer cancel()
		d.err = p.redraw(ctx, board, image, pictures)
		if d.err != nil {
			log.Printf("boardpictures: draw %s: %v", image.ID, d.err)
		}
		p.mu.Lock()
		delete(p.drawing, image.ObjectPath)
		p.mu.Unlock()
		close(d.done)
	}()
	return d
}

// redraw draws a canvas's or sample answer's picture from its stored board
// and puts it where its lost file was (the asset and its copies share the
// path), as WebP.
func (p *Pictures) redraw(ctx context.Context, board, image store.EditorAsset, pictures map[string]string) error {
	state, err := p.readBoard(ctx, board.ObjectPath)
	if errors.Is(err, blob.ErrNotFound) {
		// Nothing to draw from: the canvas stays shown as missing.
		log.Printf("boardpictures: canvas %s has lost its board too", image.ID)
		return nil
	}
	if err != nil {
		return err
	}
	files, err := p.Files(ctx, pictures)
	if err != nil {
		return err
	}
	picture, err := p.store.DrawQuestionBoard(ctx, state, files)
	if err != nil {
		return err
	}
	if _, err := p.bucket.PutObjectOnce(ctx, image.ObjectPath, bytes.NewReader(picture), "image/webp", ""); err != nil {
		return err
	}
	if image.ContentType != "image/webp" {
		return p.store.MarkPictureWebP(ctx, image.ObjectPath)
	}
	return nil
}

// readBoard reads and inflates a canvas's stored board (gzipped by the
// browser or the MCP draw), within a board's bounds.
func (p *Pictures) readBoard(ctx context.Context, path string) ([]byte, error) {
	stored, err := p.bucket.Open(ctx, path)
	if err != nil {
		return nil, fmt.Errorf("board %s: %w", path, err)
	}
	defer stored.Close()
	inflated, err := gzip.NewReader(io.LimitReader(stored, fieldlimits.DrawingBoardBytes+1))
	if err != nil {
		return nil, fmt.Errorf("board %s: %w", path, err)
	}
	state, err := io.ReadAll(io.LimitReader(inflated, 4*fieldlimits.DrawingBoardBytes))
	if err != nil {
		return nil, fmt.Errorf("board %s: %w", path, err)
	}
	return state, nil
}
