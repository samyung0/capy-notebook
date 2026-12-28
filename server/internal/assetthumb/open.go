package assetthumb

import (
	"bytes"
	"context"
	"image"

	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
)

// openSlots is how many images the process decodes and scales at once,
// whoever asks: thumbnails, AI marking and MCP reads (Epo 2026-12-28). A
// large one takes a core and over 100 MB while it is open.
const openSlots = 2

var slots = make(chan struct{}, openSlots)

// Open decodes a PNG, JPEG, GIF (its first frame) or WebP image the editors'
// check passes, and returns it with its format. It waits for one of the
// process's openSlots, or for ctx to end; the caller holds the slot until it
// calls done, which it must once it has drawn from the image.
func Open(ctx context.Context, data []byte) (src image.Image, format string, done func(), err error) {
	if err := imagecheck.CheckEditorImage(bytes.NewReader(data)); err != nil {
		return nil, "", nil, err
	}
	select {
	case slots <- struct{}{}:
	case <-ctx.Done():
		return nil, "", nil, ctx.Err()
	}
	opened := false
	defer func() {
		// Also when a decoder panics.
		if !opened {
			<-slots
		}
	}()
	if src, format, err = image.Decode(bytes.NewReader(data)); err != nil {
		return nil, "", nil, err
	}
	opened = true
	return src, format, func() { <-slots }, nil
}
