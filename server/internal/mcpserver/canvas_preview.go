package mcpserver

import (
	"context"
	"crypto/sha256"
	"errors"
	"sync"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/boardpictures"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type previewRequest struct {
	at    [2]int64
	small bool
}

// One pool per gateway, shared across users and connections. Keep the last
// few diagrams in RAM only. Asset-backed crops always recheck file state.
type previewPool struct {
	slots  chan struct{}
	mu     sync.Mutex
	recent []savedPreview
}
type previewKey struct {
	id, version string
	previewRequest
	board [32]byte
}
type savedPreview struct {
	key  previewKey
	data []byte
}

func (p *previewPool) get(key previewKey) []byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, entry := range p.recent {
		if entry.key == key {
			return entry.data
		}
	}
	return nil
}

func (p *previewPool) remember(key previewKey, data []byte) {
	const maxBytes = 4 << 20
	if len(data) == 0 || len(data) > maxBytes {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	kept := []savedPreview{{key, data}}
	used := len(data)
	for _, entry := range p.recent {
		if entry.key == key {
			continue
		}
		if len(kept) == 32 || used+len(entry.data) > maxBytes {
			break
		}
		kept = append(kept, entry)
		used += len(entry.data)
	}
	p.recent = kept
}

// The normal canvas read checks trash and membership. Collab checks this
// actor again before projecting the requested window from the live room.
func (t *tools) previewCanvas(ctx context.Context, c *call, id string, req previewRequest) (fetchOut, error) {
	// Bound Go's live crops, downloads and base64 bodies before the two
	// drawing slots in collab can exert backpressure.
	select {
	case t.previews.slots <- struct{}{}:
		defer func() { <-t.previews.slots }()
	case <-ctx.Done():
		return fetchOut{}, ctx.Err()
	}
	crop, err := t.store.ReadCanvasPreview(ctx, c.userID, id, req.at)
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
	var picture []byte
	var key previewKey
	reuse := len(crop.Images) == 0 && crop.Version != ""
	if reuse {
		key = previewKey{id, crop.Version, req, sha256.Sum256(crop.Board)}
		picture = t.previews.get(key)
	}
	if picture == nil {
		picture, err = t.store.DrawCanvasPreview(ctx, crop.Board, files, req.small)
		if err != nil {
			return fetchOut{}, previewError(err)
		}
		if reuse {
			t.previews.remember(key, picture)
		}
	}
	if req.small {
		meta["small"] = true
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
