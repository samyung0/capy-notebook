package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"slices"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
)

// TestDrawingBoardIsCappedOnItsJSON: a drawing's board is board JSON held
// to 525 KiB compact (Epo 2026-12-12), refused past it in the drawing's
// words, and charged its gzipped size.
func TestDrawingBoardIsCappedOnItsJSON(t *testing.T) {
	sized := func(size int) drawingUpload {
		head, tail := `{"blocks":{"b":{"k":"`, `"}}}`
		return drawingUpload{Board: json.RawMessage(head + strings.Repeat("a", size-len(head)-len(tail)) + tail)}
	}
	checked, _, err := checkedDrawing(sized(fieldlimits.DrawingBoardBytes))
	if err != nil || checked.board.Bytes <= 0 || checked.board.Bytes >= int64(len(checked.board.JSON)) {
		t.Fatalf("at the cap: %v, charged %d", err, checked.board.Bytes)
	}
	_, _, err = checkedDrawing(sized(fieldlimits.DrawingBoardBytes + 1))
	var model *huma.ErrorModel
	if !errors.As(err, &model) || model.Status != 422 || model.Detail != "this drawing is too big to save" {
		t.Fatalf("past the cap: %v", err)
	}
}

// A board whose text Postgres cannot keep (a lone surrogate, invalid UTF-8)
// is the board that can't be read, not a failure at the insert.
func TestABoardPostgresCannotKeepCantBeRead(t *testing.T) {
	for _, value := range []string{`\ud800`, "a\xff"} {
		_, _, err := checkedDrawing(drawingUpload{Board: json.RawMessage(`{"blocks":{"b":{"k":"` + value + `"}}}`)})
		var model *huma.ErrorModel
		if !errors.As(err, &model) || model.Status != 400 || model.Detail != "this board can't be read" {
			t.Fatalf("%q: %v", value, err)
		}
	}
}

// TestDrawingImageIsCappedAt1568: the server takes a marking image up to the
// 1,568 px the browser makes (Epo 2026-11-06) and refuses a bigger one.
func TestDrawingImageIsCappedAt1568(t *testing.T) {
	sized := func(width int) drawingUpload {
		var out bytes.Buffer
		if err := png.Encode(&out, image.NewGray(image.Rect(0, 0, width, 2))); err != nil {
			t.Fatal(err)
		}
		return drawingUpload{Board: json.RawMessage(`{"blocks":{}}`), Image: out.Bytes()}
	}
	if _, _, err := checkedDrawing(sized(1568)); err != nil {
		t.Fatalf("a 1,568 px image was refused: %v", err)
	}
	if _, _, err := checkedDrawing(sized(1569)); err == nil {
		t.Fatal("a 1,569 px image was taken")
	}
}

// TestDrawingPicturesHoldTheirPasses: a drawing's own image and the pictures
// pasted on it hold at most imagecheck.MaxPasses passes as JPEGs.
func TestDrawingPicturesHoldTheirPasses(t *testing.T) {
	var out bytes.Buffer
	if err := jpeg.Encode(&out, image.NewGray(image.Rect(0, 0, 40, 20)), nil); err != nil {
		t.Fatal(err)
	}
	plain := out.Bytes()
	start, end := bytes.Index(plain, []byte{0xff, 0xda}), len(plain)-2
	for passes, taken := range map[int]bool{imagecheck.MaxPasses: true, imagecheck.MaxPasses + 1: false} {
		data := slices.Concat(plain[:start], bytes.Repeat(plain[start:end], passes), plain[end:])
		if _, _, err := checkedDrawing(drawingUpload{Board: json.RawMessage(`{"blocks":{}}`), Image: data}); (err == nil) != taken {
			t.Errorf("an image of %d passes: %v", passes, err)
		}
		if _, err := checkedPictures([]drawingPicture{{SourceID: "a", Data: data}}); (err == nil) != taken {
			t.Errorf("a picture of %d passes: %v", passes, err)
		}
	}
}
