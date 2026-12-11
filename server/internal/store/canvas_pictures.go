package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
)

// A question canvas's pictures (Epo 2026-12-10, P8): the image assets a drawn
// canvas block's `pictures` names (questions.CanvasPictures), under the answer
// board's rule, kept with the question as its board is. Every save of a
// question reads each one's row, never its file, and refuses the save naming
// the first that does not fit: an image of the question's own, at most
// fieldlimits.BoardPictureBytes, a PNG, JPEG, GIF or WebP. The count is the
// question format's (questions.Validate). A row that is gone (purged a day
// after its canvas dropped it, then named again by an undo) is shown as
// missing, as an image block's asset is.

// ErrCanvasPicture refuses a question whose canvas names a picture that does
// not fit; the error names it.
var ErrCanvasPicture = errors.New("a picture on a question's canvas does not fit")

// canvasPictureTypes are the pictures a board takes, as the browser's
// compressor hands them over (httpapi drawingPictureTypes).
var canvasPictureTypes = map[string]bool{
	"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true,
}

// checkCanvasPicturesTx checks the rows of the picture assets ids, which owns
// says belong to the question being saved.
func checkCanvasPicturesTx(ctx context.Context, q rowsQueryer, ids []string, owns func(EditorAsset) bool) error {
	if len(ids) == 0 {
		return nil
	}
	rows, err := q.Query(ctx, `SELECT `+editorAssetCols+` FROM editor_assets
		WHERE id = ANY($1::text[]) ORDER BY id`, ids)
	if err != nil {
		return err
	}
	found, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (EditorAsset, error) { return scanEditorAsset(row) })
	if err != nil {
		return err
	}
	for _, asset := range found {
		reason := ""
		switch {
		case asset.Purpose != "image" || !owns(asset):
			reason = "is not an image of this question"
		case asset.SizeBytes > fieldlimits.BoardPictureBytes:
			reason = fmt.Sprintf("is %d bytes, over a canvas picture's %d", asset.SizeBytes, fieldlimits.BoardPictureBytes)
		case !canvasPictureTypes[asset.ContentType]:
			reason = "is not a PNG, JPEG, GIF or WebP"
		}
		if reason != "" {
			return fmt.Errorf("%w: picture %s %s", ErrCanvasPicture, asset.ID, reason)
		}
	}
	return nil
}
