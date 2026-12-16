package boardcatalog

import (
	"fmt"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
)

// The rules of a board the server may draw, as Go checks them (Epo
// 2026-12-11, todo-canvas-picture-renderer.md §12): a question's canvas or a
// drawn sample answer, both teachers', never a student's answer or a
// workspace canvas. Go reads no board, so it checks only the pictures a
// question names (their count, bytes and types); the kinds, characters,
// formulas, notes' blocks and list numbers are the browser's
// (`serverDrawn.ts`) and collab's (`notes::server_drawn`'s table,
// `picture::bounds`). The numbers every canvas holds are the catalog's Ranges,
// as the editor makes them, and every other within its NUMBER_MAX, the
// overflow guard (Epo 2026-12-12). Each refusal below is said where it was
// said before this file gathered them; the count and size read as Epo worded
// them for every agent path (2026-12-11), the rest in their old words.

// PicturesMax is the most pictures such a board holds together,
// each a file the server resolves when it draws (Epo 2026-12-10, P8); Go
// counts the files a canvas block names, the browser and collab the board's
// blocks (Epo 2026-12-11).
const PicturesMax = fieldlimits.BoardPictures

// PictureBytesMax is the most a picture on it may be, a whole number of MiB
// (the size refusal says it so; TestServerDrawnPictureRules holds it).
const PictureBytesMax = fieldlimits.BoardPictureBytes

// PicturesBytesMax limits the files sent together, once per source id.
const PicturesBytesMax = fieldlimits.BoardPicturesBytes

func PicturesTooLarge() string {
	return fmt.Sprintf("pictures on a drawing can total at most %d MiB", PicturesBytesMax/mib)
}

const mib = 1 << 20

// pictureTypes are the pictures a board takes, by content type.
var pictureTypes = map[string]bool{
	"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true,
}

// PictureType is whether a picture of contentType goes on a board.
func PictureType(contentType string) bool { return pictureTypes[contentType] }

// CanvasPicturesOver is a question's canvas block naming more than
// PicturesMax pictures (questions.canvas).
func CanvasPicturesOver() string {
	return fmt.Sprintf("a question's canvas holds at most %d pictures", PicturesMax)
}

// PictureOverTotal follows the source that first exceeds the board budget.
func PictureOverTotal() string {
	return fmt.Sprintf("would put this drawing over its %d MiB picture limit", PicturesBytesMax/mib)
}

// PictureOneMore follows the first picture of a draw past PicturesMax
// (boardpictures.Files).
func PictureOneMore() string {
	return "is one too many; " + CanvasPicturesOver()
}

// PictureNotImage follows a draw's picture whose asset is no image
// (boardpictures.Files).
func PictureNotImage() string { return "is not an image" }

// PictureNotOwn follows a saved question's picture whose asset is no image of
// its own (store.checkCanvasPicturesTx).
func PictureNotOwn() string { return "is not an image of this question" }

// PictureNotType follows a saved question's picture of a type no board takes
// (store.checkCanvasPicturesTx).
func PictureNotType() string { return "is not a PNG, JPEG, GIF or WebP" }

// PictureOver follows a picture of size bytes past PictureBytesMax, in a draw
// (boardpictures.Files) or a saved question (store.checkCanvasPicturesTx).
func PictureOver(size int64) string {
	return fmt.Sprintf("is %d bytes; a canvas picture is at most %d MiB: upload a smaller one", size, PictureBytesMax/mib)
}

// OpPictureOver is an agent's drawing op naming picture id of size bytes past
// PictureBytesMax (mcpserver's `draw`), as a draw and a save name it.
func OpPictureOver(id string, size int64) string {
	return fmt.Sprintf("picture %s %s", id, PictureOver(size))
}

// OpPictureType is an agent's drawing op naming picture id of a type no
// board takes (mcpserver's `draw`).
func OpPictureType(id string) string {
	return fmt.Sprintf("picture %s %s", id, PictureNotType())
}
