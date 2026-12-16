package boardpictures

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// fakeStore holds asset rows and their boards, and answers draws with a
// WebP of the board, after drawFor when one is set.
type fakeStore struct {
	mu      sync.Mutex
	assets  map[string]store.EditorAsset
	boards  map[string]json.RawMessage
	readErr error
	drawErr error
	drawFor time.Duration
	refuse  string
	// reads are the board ids each EditorAssetBoards call asked for, and
	// readDeadlines how long each had left.
	reads         [][]string
	readDeadlines []time.Duration
	drawn         []map[string][]byte
	webp          []string
	queued        []string
}

func (f *fakeStore) EditorAssetsByID(_ context.Context, ids []string) (map[string]store.EditorAsset, error) {
	out := map[string]store.EditorAsset{}
	for _, id := range ids {
		if asset, ok := f.assets[id]; ok {
			out[id] = asset
		}
	}
	return out, nil
}

func (f *fakeStore) EditorAssetBoards(ctx context.Context, ids []string) (map[string]json.RawMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reads = append(f.reads, ids)
	f.readDeadlines = append(f.readDeadlines, left(ctx))
	if f.readErr != nil {
		return nil, f.readErr
	}
	out := map[string]json.RawMessage{}
	for _, id := range ids {
		if board, ok := f.boards[id]; ok {
			out[id] = board
		}
	}
	return out, nil
}

func (f *fakeStore) DrawQuestionBoard(_ context.Context, board json.RawMessage, images map[string][]byte) ([]byte, error) {
	time.Sleep(f.drawFor)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.drawn = append(f.drawn, images)
	if f.drawErr != nil {
		return nil, f.drawErr
	}
	if f.refuse != "" {
		return nil, &store.EditRefusal{Code: store.PictureRefused, Message: f.refuse}
	}
	return append([]byte("RIFF picture of "), board...), nil
}

func (f *fakeStore) MarkPictureWebP(_ context.Context, path string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.webp = append(f.webp, path)
	return nil
}

func (f *fakeStore) EnqueueBlobDeletion(_ context.Context, path string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.queued = append(f.queued, path)
	return nil
}

func (f *fakeStore) draws() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.drawn)
}

// left is how long ctx has before its deadline; none is an hour.
func left(ctx context.Context) time.Duration {
	if deadline, ok := ctx.Deadline(); ok {
		return time.Until(deadline)
	}
	return time.Hour
}

// bucket is the memory bucket with its uploads counted, and failing or
// hanging when the test says.
type bucket struct {
	*blob.Memory
	mu        sync.Mutex
	puts      int
	deadlines []time.Duration
	putErr    error
	hang      bool
}

func (b *bucket) PutObjectOnce(ctx context.Context, key string, body io.ReadSeeker, contentType, cacheControl string) (string, error) {
	b.mu.Lock()
	b.puts++
	b.deadlines = append(b.deadlines, left(ctx))
	putErr, hang := b.putErr, b.hang
	b.mu.Unlock()
	if hang {
		<-ctx.Done()
		return "", ctx.Err()
	}
	if putErr != nil {
		return "", putErr
	}
	return b.Memory.PutObjectOnce(ctx, key, body, contentType, cacheControl)
}

// cache reads straight from the bucket, counting nothing.
type cache struct{ bucket *bucket }

func (c cache) Read(ctx context.Context, path string, _ int64, limit int64) ([]byte, error) {
	r, err := c.bucket.Open(ctx, path)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return io.ReadAll(io.LimitReader(r, limit+1))
}

func put(t *testing.T, b *bucket, path string, data []byte) {
	t.Helper()
	if _, err := b.Memory.PutObjectOnce(context.Background(), path, bytes.NewReader(data), "", ""); err != nil {
		t.Fatal(err)
	}
}

func stored(t *testing.T, b *bucket, path string) string {
	t.Helper()
	r, err := b.Open(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(r)
	return string(data)
}

// asset is a ready row of the quiz the tests publish (quizOwns).
func asset(id, purpose, contentType string) store.EditorAsset {
	return store.EditorAsset{ID: id, MaterialID: "mat_q", Purpose: purpose, Status: "ready", ObjectPath: "editor/" + id,
		ContentType: contentType, SizeBytes: 100}
}

// board is a board asset's row: no object (Epo 2026-12-12).
func board(id string) store.EditorAsset {
	a := asset(id, "board", "application/json")
	a.ObjectPath = ""
	return a
}

// quizOwns admits the rows of the quiz the tests publish, as the store
// admits an assignment's quiz's.
func quizOwns(_ int, a store.EditorAsset) bool { return a.MaterialID == "mat_q" }

func canvas(board, image string, pictures map[string]any) map[string]any {
	block := map[string]any{"type": "canvas", "board": board, "image": image}
	if pictures != nil {
		block["pictures"] = pictures
	}
	return block
}

// A quiz of two drawn canvases: q1's picture is in the bucket, q2's is gone
// (a Safari JPEG), its board holding a picture whose file is there and one
// whose asset is gone.
func setup(t *testing.T) (*fakeStore, *bucket, []map[string]any) {
	t.Helper()
	st := &fakeStore{
		assets: map[string]store.EditorAsset{
			"board1": board("board1"), "image1": asset("image1", "image", "image/webp"),
			"board2": board("board2"), "image2": asset("image2", "image", "image/jpeg"),
			"photo": asset("photo", "image", "image/png"),
		},
		boards: map[string]json.RawMessage{"board1": json.RawMessage(`{"blocks":{"one":{}}}`), "board2": json.RawMessage(`{"blocks":{"two":{}}}`)},
	}
	b := &bucket{Memory: blob.NewMemory()}
	put(t, b, "editor/image1", []byte("picture one"))
	put(t, b, "editor/photo", []byte("photo bytes"))
	qs := []map[string]any{
		{"stem": []any{canvas("board1", "image1", nil)}},
		{"stem": []any{}, "parts": []any{map[string]any{"blocks": []any{
			canvas("board2", "image2", map[string]any{"hash_photo": "photo", "hash_gone": "asset_gone"}),
		}}}},
	}
	return st, b, qs
}

// Publishing draws only the canvas whose picture's file is gone, in the
// request, from its board read from Postgres with the pictures on it (one
// gone, left out to be drawn as missing), puts the WebP where the file was
// and marks its rows WebP. Fails if a present picture is redrawn or the
// redraw lands elsewhere.
func TestPublishingDrawsTheMissingPictures(t *testing.T) {
	st, b, qs := setup(t)
	p := New(st, b, cache{b})
	if _, err := p.DrawMissing(context.Background(), qs, quizOwns, 0); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.drawn, []map[string][]byte{{"hash_photo": []byte("photo bytes")}}) {
		t.Fatalf("drew with %q", st.drawn)
	}
	if got := stored(t, b, "editor/image2"); got != `RIFF picture of {"blocks":{"two":{}}}` || !reflect.DeepEqual(st.webp, []string{"editor/image2"}) {
		t.Fatalf("stored %q, marked %v", got, st.webp)
	}
	// Its path is queued for the reaper, which deletes it only if its rows
	// went while it drew.
	if !reflect.DeepEqual(st.queued, []string{"editor/image2"}) {
		t.Fatalf("queued %v", st.queued)
	}
	// Publishing again finds it there and draws nothing.
	if _, err := p.DrawMissing(context.Background(), qs, quizOwns, 0); err != nil || st.draws() != 1 {
		t.Fatalf("again: %v after %d draws", err, st.draws())
	}
}

// Decision 2 (Epo 2026-12-12): the boards' read and each upload are tried
// once, and every trip runs within the 5 s they share. The read is one query
// for every lost picture. Fails on a retry, a second read, or a trip given
// more than IOBudget.
func TestTheReadAndTheUploadAreTriedOnceWithinFiveSeconds(t *testing.T) {
	st, b, qs := setup(t)
	qs[0] = map[string]any{"stem": []any{canvas("board1", "image_lost", nil)}}
	st.assets["image_lost"] = asset("image_lost", "image", "image/webp")
	if _, err := New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, 0); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.reads, [][]string{{"board1", "board2"}}) || b.puts != 2 {
		t.Fatalf("read %v, put %d times", st.reads, b.puts)
	}
	for _, d := range append(st.readDeadlines, b.deadlines...) {
		if d <= 0 || d > IOBudget {
			t.Fatalf("a trip had %v", d)
		}
	}

	// A failed upload is not tried again: the publish fails naming the
	// question and the step, its cause kept for Sentry.
	st, b, qs = setup(t)
	b.putErr = errors.New("bucket down")
	_, err := New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, 0)
	var failed *store.CanvasPictureFailed
	if !errors.As(err, &failed) || failed.Question != 2 || failed.Step != store.PictureStepStore ||
		!errors.Is(err, b.putErr) || b.puts != 1 {
		t.Fatalf("upload: %v after %d puts", err, b.puts)
	}
	if err.Error() != "the picture of question 2's canvas is lost and could not be drawn again: "+
		"the new picture could not be stored; nothing was published" {
		t.Fatalf("words: %q", err)
	}

	// Nor is a failed read, and nothing is drawn.
	st, b, qs = setup(t)
	st.readErr = errors.New("postgres down")
	_, err = New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, 0)
	if !errors.As(err, &failed) || failed.Step != store.PictureStepBoard || len(st.reads) != 1 || st.draws() != 0 {
		t.Fatalf("read: %v after %d reads", err, len(st.reads))
	}
}

// The trips share the budget and the draw runs beside it: a draw longer
// than the budget still stores its picture, and an upload that hangs is cut
// off when the budget is spent. Fails if the draw counts against the trips
// or a hanging upload holds the request.
func TestTheDrawRunsBesideTheBudget(t *testing.T) {
	st, b, qs := setup(t)
	st.drawFor = 80 * time.Millisecond
	p := New(st, b, cache{b})
	p.budget = 60 * time.Millisecond
	if _, err := p.DrawMissing(context.Background(), qs, quizOwns, 0); err != nil || b.puts != 1 {
		t.Fatalf("slow draw: %v, %d puts", err, b.puts)
	}

	st, b, qs = setup(t)
	b.hang = true
	p = New(st, b, cache{b})
	p.budget = 50 * time.Millisecond
	started := time.Now()
	_, err := p.DrawMissing(context.Background(), qs, quizOwns, 0)
	var failed *store.CanvasPictureFailed
	if !errors.As(err, &failed) || failed.Step != store.PictureStepStore || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("hanging upload: %v", err)
	}
	if spent := time.Since(started); spent > time.Second {
		t.Fatalf("held the request %v", spent)
	}
}

// A board the renderer refuses (what it cannot draw, a draw too slow or too
// big, a crashed draw: collab's picture_refused) fails the publish naming
// its question, never as a lost picture. A busy renderer (no slot within its
// wait, or collab's memory full) is collab's busy refusal as it is
// everywhere, nothing uploaded (Epo 2026-12-12). Fails if either reads as
// store.CanvasPictureFailed.
func TestARefusedOrBusyDrawFailsThePublish(t *testing.T) {
	for _, reason := range []string{
		"Capy can't draw a mind map on a canvas picture yet",
		"the canvas's picture took longer than 5 s to draw",
		"the canvas's picture needed more than 100 MiB to draw",
		"the canvas's picture could not be drawn: its drawing stopped",
	} {
		st, b, qs := setup(t)
		st.refuse = reason
		_, err := New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, 0)
		var refused *store.CanvasPictureError
		var lost *store.CanvasPictureFailed
		if !errors.As(err, &refused) || refused.Question != 2 || refused.Reason != reason || errors.As(err, &lost) ||
			err.Error() != "the picture of question 2's canvas could not be drawn: "+reason {
			t.Fatalf("refused: %v", err)
		}
	}

	st, b, qs := setup(t)
	st.drawErr = fmt.Errorf("draw: %w", store.ErrCollaborationBusy)
	_, err := New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, 0)
	var lost *store.CanvasPictureFailed
	if !errors.Is(err, store.ErrCollaborationBusy) || errors.As(err, &lost) || b.puts != 0 {
		t.Fatalf("busy: %v", err)
	}
}

// A drawn sample answer whose picture's file is gone is redrawn as a
// canvas's is (Epo 2026-12-11): from its own board, which holds the
// question's parts it was copied with, and with the pictures of the canvas
// its part answers in, its picture put where the lost file was. One the
// renderer refuses fails the publish naming the question's sample answer.
// Fails if a sample is left out.
func TestPublishingDrawsMissingSampleAnswers(t *testing.T) {
	st, b, _ := setup(t)
	st.assets["sample_board"] = board("sample_board")
	st.assets["sample_image"] = asset("sample_image", "image", "image/jpeg")
	st.boards["sample_board"] = json.RawMessage(`{"blocks":{"sample":{}}}`)
	qs := []map[string]any{{"stem": []any{}, "parts": []any{map[string]any{
		"blocks": []any{canvas("board1", "image1", map[string]any{"hash_photo": "photo"})},
		"answer": map[string]any{"type": "canvas", "sample": map[string]any{"board": "sample_board", "image": "sample_image"}},
	}}}}
	if _, err := New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, 0); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.drawn, []map[string][]byte{{"hash_photo": []byte("photo bytes")}}) {
		t.Fatalf("drew with %q", st.drawn)
	}
	if got := stored(t, b, "editor/sample_image"); got != `RIFF picture of {"blocks":{"sample":{}}}` ||
		!reflect.DeepEqual(st.webp, []string{"editor/sample_image"}) {
		t.Fatalf("stored %q, marked %v", got, st.webp)
	}

	st, b, _ = setup(t)
	st.assets["sample_board"] = board("sample_board")
	st.assets["sample_image"] = asset("sample_image", "image", "image/webp")
	st.boards["sample_board"] = json.RawMessage(`{"blocks":{"sample":{}}}`)
	st.refuse = "Capy can't draw ש on a canvas yet"
	_, err := New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, 0)
	var failed *store.CanvasPictureError
	if !errors.As(err, &failed) || failed.Question != 1 || !failed.Sample ||
		err.Error() != "the picture of question 1's drawn sample answer could not be drawn: "+st.refuse {
		t.Fatalf("refused: %v", err)
	}
}

// Publishing reads and writes only rows of the questions' owner, ready and
// untrashed: a canvas on another account's board, or whose picture is a
// pending upload's row (whose key its complete fills), is left as it is, and
// another account's picture on an owned board is drawn as missing. Fails if
// a foreign board or picture is read, or a pending upload's key written.
func TestPublishingDrawsOnlyTheOwnersReadyRows(t *testing.T) {
	st, b, _ := setup(t)
	theirs := func(a store.EditorAsset) store.EditorAsset { a.MaterialID = "mat_theirs"; return a }
	st.assets["board_theirs"] = theirs(board("board_theirs"))
	st.assets["photo_theirs"] = theirs(asset("photo_theirs", "image", "image/png"))
	st.boards["board_theirs"] = json.RawMessage(`{"blocks":{"theirs":{}}}`)
	pending := asset("image_pending", "image", "image/webp")
	pending.Status = "pending"
	st.assets["image_pending"] = pending
	st.assets["image_a"] = asset("image_a", "image", "image/webp")
	put(t, b, "editor/photo_theirs", []byte("their photo"))
	qs := []map[string]any{{"stem": []any{
		canvas("board_theirs", "image_a", nil),
		canvas("board2", "image_pending", nil),
		canvas("board2", "image2", map[string]any{"hash_photo": "photo", "hash_theirs": "photo_theirs"}),
	}}}
	if _, err := New(st, b, cache{b}).DrawMissing(context.Background(), qs, quizOwns, 0); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.drawn, []map[string][]byte{{"hash_photo": []byte("photo bytes")}}) ||
		!reflect.DeepEqual(st.reads, [][]string{{"board2"}}) {
		t.Fatalf("drew with %q, read %v", st.drawn, st.reads)
	}
	for _, path := range []string{"editor/image_a", "editor/image_pending"} {
		if _, err := b.Head(context.Background(), path); !errors.Is(err, blob.ErrNotFound) {
			t.Fatalf("%s written: %v", path, err)
		}
	}
}

// A board's pictures past the limits are refused naming the picture before
// any file is read; one whose row is gone is left out.
func TestFilesRefusePastTheLimits(t *testing.T) {
	st, b, _ := setup(t)
	p := New(st, b, cache{b})
	st.assets["big"] = store.EditorAsset{ID: "big", Purpose: "image", ObjectPath: "editor/big", SizeBytes: fieldlimits.BoardPictureBytes + 1}
	_, err := p.Files(context.Background(), map[string]string{"a": "photo", "b": "big"})
	var refused *Refusal
	if !errors.As(err, &refused) || *refused != (Refusal{Picture: "big", Reason: boardcatalog.PictureOver(fieldlimits.BoardPictureBytes + 1)}) {
		t.Fatalf("over a picture's bytes: %v", err)
	}
	many := map[string]string{}
	for i := range fieldlimits.BoardPictures + 1 {
		many[string(rune('a'+i))] = fmt.Sprintf("p_%02d", i)
	}
	// The seventeenth by its id on the board, in the server-drawn board's words.
	_, err = p.Files(context.Background(), many)
	if !errors.As(err, &refused) || *refused != (Refusal{Picture: "p_16", Reason: boardcatalog.PictureOneMore()}) {
		t.Fatalf("over the count: %v", err)
	}
	_, err = p.Files(context.Background(), map[string]string{"a": "board1"})
	if !errors.As(err, &refused) || *refused != (Refusal{Picture: "board1", Reason: boardcatalog.PictureNotImage()}) {
		t.Fatalf("no image: %v", err)
	}
	files, err := p.Files(context.Background(), map[string]string{"a": "photo", "b": "asset_gone"})
	if err != nil || !reflect.DeepEqual(files, map[string][]byte{"a": []byte("photo bytes")}) {
		t.Fatalf("files %q, %v", files, err)
	}
}

func TestPictureBudgetChecksRowsAndFiles(t *testing.T) {
	st, b, _ := setup(t)
	pics := map[string]string{}
	const size = 640 << 10
	for i := range 16 {
		id := fmt.Sprintf("pic_%02d", i)
		pics[id] = id
		st.assets[id] = store.EditorAsset{ID: id, Purpose: "image", ObjectPath: id, SizeBytes: size}
		put(t, b, id, make([]byte, size))
	}
	p := New(st, b, cache{b})
	if files, err := p.Files(t.Context(), pics); err != nil || len(files) != 16 {
		t.Fatalf("at both limits: %d, %v", len(files), err)
	}
	extra := st.assets["pic_15"]
	extra.SizeBytes++
	st.assets[extra.ID] = extra
	// Refused before touching the cache.
	var over *Refusal
	if _, err := New(st, b, nil).Files(t.Context(), pics); !errors.As(err, &over) || over.Picture != extra.ID {
		t.Fatalf("row: %v", err)
	}
	extra.SizeBytes--
	extra.ObjectPath = "unexpected"
	put(t, b, extra.ObjectPath, make([]byte, size+1))
	st.assets[extra.ID] = extra
	if _, err := p.Files(t.Context(), pics); !errors.As(err, &over) || over.Picture != extra.ID {
		t.Fatalf("actual: %v", err)
	}
}
