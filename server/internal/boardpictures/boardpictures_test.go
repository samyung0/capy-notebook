package boardpictures

import (
	"bytes"
	"compress/gzip"
	"context"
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

// fakeStore holds asset rows and answers draws with a WebP, after release
// closes when one is set.
type fakeStore struct {
	mu      sync.Mutex
	assets  map[string]store.EditorAsset
	release chan struct{}
	refuse  string
	drawn   []map[string][]byte
	webp    []string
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

func (f *fakeStore) DrawQuestionBoard(_ context.Context, board []byte, images map[string][]byte) ([]byte, error) {
	if f.release != nil {
		<-f.release
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.drawn = append(f.drawn, images)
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

func (f *fakeStore) draws() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.drawn)
}

// cache reads straight from the bucket, counting nothing.
type cache struct{ bucket *blob.Memory }

func (c cache) Read(ctx context.Context, path string, limit int64) ([]byte, error) {
	r, err := c.bucket.Open(ctx, path)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return io.ReadAll(io.LimitReader(r, limit+1))
}

func gzipped(t *testing.T, data string) []byte {
	t.Helper()
	var out bytes.Buffer
	w := gzip.NewWriter(&out)
	if _, err := w.Write([]byte(data)); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func put(t *testing.T, bucket *blob.Memory, path string, data []byte) {
	t.Helper()
	if _, err := bucket.PutObjectOnce(context.Background(), path, bytes.NewReader(data), "", ""); err != nil {
		t.Fatal(err)
	}
}

func asset(id, purpose, contentType string) store.EditorAsset {
	return store.EditorAsset{ID: id, Purpose: purpose, ObjectPath: "editor/" + id, ContentType: contentType, SizeBytes: 100}
}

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
func setup(t *testing.T) (*fakeStore, *blob.Memory, []map[string]any) {
	t.Helper()
	st := &fakeStore{assets: map[string]store.EditorAsset{
		"board1": asset("board1", "board", "application/gzip"), "image1": asset("image1", "image", "image/webp"),
		"board2": asset("board2", "board", "application/gzip"), "image2": asset("image2", "image", "image/jpeg"),
		"photo": asset("photo", "image", "image/png"),
	}}
	bucket := blob.NewMemory()
	put(t, bucket, "editor/board1", gzipped(t, "board one"))
	put(t, bucket, "editor/image1", []byte("picture one"))
	put(t, bucket, "editor/board2", gzipped(t, "board two"))
	put(t, bucket, "editor/photo", []byte("photo bytes"))
	qs := []map[string]any{
		{"stem": []any{canvas("board1", "image1", nil)}},
		{"stem": []any{}, "parts": []any{map[string]any{"blocks": []any{
			canvas("board2", "image2", map[string]any{"hash_photo": "photo", "hash_gone": "asset_gone"}),
		}}}},
	}
	return st, bucket, qs
}

// Publishing draws only the canvas whose picture's file is gone, from its
// stored board with the pictures on it (one gone, left out to be drawn as
// missing), puts the WebP where the file was and marks its rows WebP. Fails
// if a present picture is redrawn or the redraw lands elsewhere.
func TestPublishingDrawsTheMissingPictures(t *testing.T) {
	st, bucket, qs := setup(t)
	p := New(st, bucket, cache{bucket})
	if err := p.DrawMissing(context.Background(), qs); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.drawn, []map[string][]byte{{"hash_photo": []byte("photo bytes")}}) {
		t.Fatalf("drew with %q", st.drawn)
	}
	r, err := bucket.Open(context.Background(), "editor/image2")
	if err != nil {
		t.Fatal(err)
	}
	stored, _ := io.ReadAll(r)
	if string(stored) != "RIFF picture of board two" || !reflect.DeepEqual(st.webp, []string{"editor/image2"}) {
		t.Fatalf("stored %q, marked %v", stored, st.webp)
	}
	// Publishing again finds it there and draws nothing.
	if err := p.DrawMissing(context.Background(), qs); err != nil || st.draws() != 1 {
		t.Fatalf("again: %v after %d draws", err, st.draws())
	}
}

// Past the wait the publish is refused while the draw goes on; publishing
// again joins the draw running (one draw) and, once it ends, passes. A board
// the renderer refuses fails the publish naming its question.
func TestThePublishWaitsUpToItsLimit(t *testing.T) {
	st, bucket, qs := setup(t)
	st.release = make(chan struct{})
	p := New(st, bucket, cache{bucket})
	p.wait = 20 * time.Millisecond
	if err := p.DrawMissing(context.Background(), qs); !errors.Is(err, store.ErrCanvasPicturesDrawing) {
		t.Fatalf("past the wait: %v", err)
	}
	p.wait = time.Minute
	done := make(chan error)
	go func() { done <- p.DrawMissing(context.Background(), qs) }()
	time.Sleep(20 * time.Millisecond)
	close(st.release)
	if err := <-done; err != nil || st.draws() != 1 {
		t.Fatalf("joined: %v after %d draws", err, st.draws())
	}

	st, bucket, qs = setup(t)
	st.refuse = "Capy can't draw a mind map on a canvas picture yet"
	err := New(st, bucket, cache{bucket}).DrawMissing(context.Background(), qs)
	var failed *store.CanvasPictureError
	if !errors.As(err, &failed) || failed.Question != 2 || failed.Reason != st.refuse {
		t.Fatalf("refused: %v", err)
	}
}

// A drawn sample answer whose picture's file is gone is redrawn as a
// canvas's is (Epo 2026-12-11): from its own board, which holds the
// question's parts it was copied with, and with the pictures of the canvas
// its part answers in, its picture put where the lost file was. It counts in
// the same wait and refusal: one the renderer refuses fails the publish
// naming the question's sample answer. Fails if a sample is left out.
func TestPublishingDrawsMissingSampleAnswers(t *testing.T) {
	st, bucket, _ := setup(t)
	st.assets["sample_board"] = asset("sample_board", "board", "application/gzip")
	st.assets["sample_image"] = asset("sample_image", "image", "image/jpeg")
	put(t, bucket, "editor/sample_board", gzipped(t, "the sample"))
	qs := []map[string]any{{"stem": []any{}, "parts": []any{map[string]any{
		"blocks": []any{canvas("board1", "image1", map[string]any{"hash_photo": "photo"})},
		"answer": map[string]any{"type": "canvas", "sample": map[string]any{"board": "sample_board", "image": "sample_image"}},
	}}}}
	p := New(st, bucket, cache{bucket})
	if err := p.DrawMissing(context.Background(), qs); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(st.drawn, []map[string][]byte{{"hash_photo": []byte("photo bytes")}}) {
		t.Fatalf("drew with %q", st.drawn)
	}
	r, err := bucket.Open(context.Background(), "editor/sample_image")
	if err != nil {
		t.Fatal(err)
	}
	stored, _ := io.ReadAll(r)
	if string(stored) != "RIFF picture of the sample" || !reflect.DeepEqual(st.webp, []string{"editor/sample_image"}) {
		t.Fatalf("stored %q, marked %v", stored, st.webp)
	}

	st, bucket, _ = setup(t)
	st.assets["sample_board"] = asset("sample_board", "board", "application/gzip")
	st.assets["sample_image"] = asset("sample_image", "image", "image/webp")
	put(t, bucket, "editor/sample_board", gzipped(t, "the sample"))
	st.refuse = "Capy can't draw ש on a canvas yet"
	err = New(st, bucket, cache{bucket}).DrawMissing(context.Background(), qs)
	var failed *store.CanvasPictureError
	if !errors.As(err, &failed) || failed.Question != 1 || !failed.Sample ||
		err.Error() != "the picture of question 1's drawn sample answer could not be drawn: "+st.refuse {
		t.Fatalf("refused: %v", err)
	}
}

// A board's pictures past the limits are refused naming the picture before
// any file is read; one whose row is gone is left out.
func TestFilesRefusePastTheLimits(t *testing.T) {
	st, bucket, _ := setup(t)
	p := New(st, bucket, cache{bucket})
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
	// The eleventh by its id on the board, in the server-drawn board's words.
	_, err = p.Files(context.Background(), many)
	if !errors.As(err, &refused) || *refused != (Refusal{Picture: "p_10", Reason: boardcatalog.PictureOneMore()}) {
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
