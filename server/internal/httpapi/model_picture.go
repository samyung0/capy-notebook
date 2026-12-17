package httpapi

import (
	"context"
	"errors"
	"io"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Reuse a model only through its original picture's read gate. No object
// paths or signed links supplied by a client are used to look up a model.
func (a *api) splitModelPicture(ctx context.Context, user string, data []byte) ([]byte, []byte, error) {
	still, model, ref, err := imagecheck.SplitPicture(data)
	if err != nil {
		return nil, nil, huma.Error400BadRequest(err.Error())
	}
	if ref == (imagecheck.ModelRef{}) {
		return still, model, nil
	}
	var key string
	if ref.AssetID != "" {
		checked, err := a.checkEditorAssets(ctx, user, []string{ref.AssetID})
		if err != nil {
			return nil, nil, err
		}
		key = checked[0].modelKey
	} else {
		d, err := a.s.ReadableDrawing(ctx, user, ref.DrawingID)
		if err != nil {
			return nil, nil, hErr(err)
		}
		pictures, err := a.s.DrawingPictures(ctx, d.ID)
		if err != nil {
			return nil, nil, err
		}
		// Then the question canvas's, as getDrawing lists them behind its own.
		question, err := a.s.DrawingQuestionPictures(ctx, d)
		if err != nil {
			return nil, nil, err
		}
		for _, pic := range append(pictures, question...) {
			if pic.SourceID == ref.SourceID {
				key = imagecheck.ModelKey(pic.Object.Key)
				break
			}
		}
	}
	if key == "" {
		return nil, nil, hErr(store.ErrNotFound)
	}
	body, err := a.blob.Open(ctx, key)
	if errors.Is(err, blob.ErrNotFound) {
		return nil, nil, hErr(store.ErrNotFound)
	}
	if err != nil {
		return nil, nil, err
	}
	defer body.Close()
	found, err := io.ReadAll(io.LimitReader(body, int64(len(model)+1)))
	if err != nil {
		return nil, nil, err
	}
	if len(found) != len(model) {
		return nil, nil, huma.Error400BadRequest("wrong model size")
	}
	return still, found, nil
}
