package mcpserver

import (
	"context"
	"errors"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/boardpictures"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The normal canvas read checks trash and membership. Collab checks this
// actor again before projecting the requested window from the live room.
func (t *tools) previewCanvas(ctx context.Context, c *call, id string, at [2]int64) (fetchOut, error) {
	crop, err := t.store.ReadCanvasPreview(ctx, c.userID, id, at)
	if err != nil {
		return fetchOut{}, previewError(err)
	}
	files := map[string][]byte{}
	if len(crop.Images) > 0 {
		rows, err := t.store.EditorAssetsByID(ctx, crop.Images)
		if err != nil {
			return fetchOut{}, err
		}
		// The room can name an arbitrary id. Only pass the canvas's own
		// ready images to the cache, as for a teacher's independent copy.
		// A workspace canvas takes pictures larger than the renderer's cap;
		// those are listed as missing rather than failing the preview.
		owned := map[string]string{}
		for _, key := range crop.Images {
			row, ok := rows[key]
			if ok && row.MaterialID == id && row.Status == "ready" && row.Purpose == "image" &&
				row.SizeBytes <= boardcatalog.PictureBytesMax {
				owned[key] = key
			}
		}
		if len(owned) > 0 {
			ioCtx, cancel := context.WithTimeout(ctx, boardpictures.IOBudget)
			defer cancel()
			files, err = t.pictures.Files(ioCtx, owned)
			if err != nil {
				return fetchOut{}, previewError(err)
			}
		}
	}
	missing := []string{}
	for _, key := range crop.Images {
		if len(files[key]) == 0 {
			missing = append(missing, key)
		}
	}
	meta := map[string]any{"version": crop.Version, "area": crop.Area, "image": true, "omitted": crop.Omitted, "missing_images": missing}
	// Leave room for the title, URLs and authorship fields. A truncated
	// omission list could make an incomplete diagram look complete.
	if len(compact(meta)) > pageRoom {
		return fetchOut{}, refusal("too many omissions for a canvas preview")
	}
	picture, err := t.store.DrawQuestionBoard(ctx, crop.Board, files)
	if err != nil {
		return fetchOut{}, previewError(err)
	}
	c.content = append(c.content, &mcp.ImageContent{Data: picture, MIMEType: "image/webp"})
	return fetchOut{Text: "Canvas preview. Check area, omitted records and missing images in metadata.", Metadata: meta}, nil
}

func previewError(err error) error {
	var edit *store.EditRefusal
	var over *boardpictures.Refusal
	switch {
	case errors.As(err, &over):
		return refusal(over.Error())
	case errors.As(err, &edit):
		return refusal(edit.Message)
	default:
		return failed(err, "the canvas preview could not be drawn")
	}
}
