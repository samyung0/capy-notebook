package mcpserver

import (
	"context"
	"crypto/sha256"
	"errors"
	"maps"
	"slices"
	"sync"
	"time"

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
	// One preview at a time per user, so one agent's burst never queues
	// ahead of everyone else's.
	users map[string]*previewTurn
}
type previewTurn struct {
	slot    chan struct{}
	holders int
}

// previewWait bounds how long a preview waits for its user's turn and a
// gateway slot before it is refused as busy.
var previewWait = 20 * time.Second

// enter waits for the user's turn, then a gateway slot. The returned leave
// frees both.
func (p *previewPool) enter(ctx context.Context, user string) (func(), error) {
	p.mu.Lock()
	if p.users == nil {
		p.users = map[string]*previewTurn{}
	}
	turn := p.users[user]
	if turn == nil {
		turn = &previewTurn{slot: make(chan struct{}, 1)}
		p.users[user] = turn
	}
	turn.holders++
	p.mu.Unlock()
	drop := func() {
		p.mu.Lock()
		if turn.holders--; turn.holders == 0 {
			delete(p.users, user)
		}
		p.mu.Unlock()
	}
	wait, cancel := context.WithTimeout(ctx, previewWait)
	defer cancel()
	select {
	case turn.slot <- struct{}{}:
	case <-wait.Done():
		drop()
		return nil, previewBusy(ctx)
	}
	select {
	case p.slots <- struct{}{}:
	case <-wait.Done():
		<-turn.slot
		drop()
		return nil, previewBusy(ctx)
	}
	return func() {
		<-p.slots
		<-turn.slot
		drop()
	}, nil
}

// A wait that ran out is the approved busy refusal; a cancelled call is
// just cancelled.
func previewBusy(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return refusal(store.CollaborationBusyText)
}

type previewKey struct {
	id, version string
	previewRequest
	board, images [sha256.Size]byte
}

// Hash fixed-size pairs so neither map order nor ambiguous file boundaries
// affect reuse. Keep only the digest, never the source pictures.
func previewImages(files map[string][]byte) [sha256.Size]byte {
	if len(files) == 0 {
		return [sha256.Size]byte{}
	}
	h := sha256.New()
	for _, id := range slices.Sorted(maps.Keys(files)) {
		key, data := sha256.Sum256([]byte(id)), sha256.Sum256(files[id])
		h.Write(key[:])
		h.Write(data[:])
	}
	return [sha256.Size]byte(h.Sum(nil))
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
	leave, err := t.previews.enter(ctx, c.userID)
	if err != nil {
		return fetchOut{}, err
	}
	defer leave()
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
	reuse := len(missing) == 0 && crop.Version != ""
	if reuse {
		key = previewKey{
			id: id, version: crop.Version, previewRequest: req,
			board: sha256.Sum256(crop.Board), images: previewImages(files),
		}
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
	case errors.As(err, &over) && over.Reason == boardcatalog.PictureOverTotal():
		// A smaller area holds fewer pictures, as for the count refusal.
		return refusal(over.Error() + "; move the area")
	case errors.As(err, &over):
		return refusal(over.Error())
	case errors.As(err, &edit):
		return refusal(edit.Message)
	default:
		return failed(err, "the canvas preview could not be drawn")
	}
}
