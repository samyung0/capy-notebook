package boardcatalog_test

import (
	"os"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
)

// A board the server draws takes PNG, JPEG, GIF and WebP pictures, at most
// 16 of at most 1 MiB, and Go refuses past them in the words each place said
// before they were gathered (todo-canvas-picture-renderer.md §12), the count
// and size in Epo's words for every agent path (2026-12-11).
func TestServerDrawnPictureRules(t *testing.T) {
	if boardcatalog.PicturesMax != 16 || boardcatalog.PicturesBytesMax != 10<<20 || boardcatalog.PictureBytesMax != 1<<20 {
		t.Fatalf("limits %d, %d", boardcatalog.PicturesMax, boardcatalog.PictureBytesMax)
	}
	for _, kind := range []string{"image/png", "image/jpeg", "image/gif", "image/webp"} {
		if !boardcatalog.PictureType(kind) {
			t.Errorf("%s refused", kind)
		}
	}
	if boardcatalog.PictureType("image/svg+xml") {
		t.Error("an SVG is taken")
	}
	for got, want := range map[string]string{
		boardcatalog.CanvasPicturesOver():      "a question's canvas holds at most 16 pictures",
		boardcatalog.PictureOneMore():          "is one too many; a question's canvas holds at most 16 pictures",
		boardcatalog.PictureNotImage():         "is not an image",
		boardcatalog.PictureNotOwn():           "is not an image of this question",
		boardcatalog.PictureNotType():          "is not a PNG, JPEG, GIF or WebP",
		boardcatalog.PictureOver(2 << 20):      "is 2097152 bytes; a canvas picture is at most 1 MiB: upload a smaller one",
		boardcatalog.OpPictureOver("p", 2<<20): "picture p is 2097152 bytes; a canvas picture is at most 1 MiB: upload a smaller one",
		boardcatalog.OpPictureType("p"):        "picture p is not a PNG, JPEG, GIF or WebP",
	} {
		if got != want {
			t.Errorf("%q, want %q", got, want)
		}
	}
}

// The question check, the draw, the save and an MCP op say these refusals
// through drawn.go alone: none of them holds their words.
func TestCallersSayThemThroughDrawnGo(t *testing.T) {
	for _, file := range []string{
		"../questions/questions.go",
		"../boardpictures/boardpictures.go",
		"../store/canvas_pictures.go",
		"../mcpserver/drawn.go",
	} {
		source, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, words := range []string{
			"a question's canvas holds", "at most %d pictures", "MiB: upload", "over a canvas picture's",
			`GIF or WebP"`, `is not an image"`, "image of this question",
		} {
			if strings.Contains(string(source), words) {
				t.Errorf("%s says %q", file, words)
			}
		}
	}
}
