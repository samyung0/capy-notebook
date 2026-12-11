package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

// drawer stands in for boardpictures.Pictures: it records what it is handed
// and answers err.
type drawer struct {
	handed [][]map[string]any
	err    error
}

func (d *drawer) DrawMissing(_ context.Context, qs []map[string]any) error {
	d.handed = append(d.handed, qs)
	return d.err
}

// Publishing hands the questions it freezes to the canvas picture drawer
// first (Epo 2026-12-10, P7), only when one holds a drawn canvas: past the
// drawer's wait the publish is refused and the assignment stays a draft; once
// the pictures are drawn it publishes.
func TestPublishingDrawsCanvasPicturesFirst(t *testing.T) {
	f := newAssignmentFixture(t, "canvas-publish")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	form := f.form(t, now.Add(time.Hour))
	form.Draft, form.Questions = true, nil
	draft, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	d := &drawer{err: ErrCanvasPicturesDrawing}
	f.s.ConfigureCanvasPictures(d)
	drawn := frozenFixture(t)
	stem, _ := drawn[0]["stem"].([]any)
	drawn[0]["stem"] = append(stem, map[string]any{"type": "canvas", "board": "asset_board", "image": "asset_image"})
	if _, err := f.s.PublishAssignment(ctx, f.user, draft.ID, drawn, now); !errors.Is(err, ErrCanvasPicturesDrawing) {
		t.Fatalf("still drawing: %v", err)
	}
	if got, err := f.s.GetAssignment(ctx, f.user, draft.ID, now); err != nil || !got.Draft || len(d.handed) != 1 {
		t.Fatalf("after the refusal %+v, err %v, handed %d", got, err, len(d.handed))
	}
	// Without a drawn canvas the drawer is not asked.
	d.err = nil
	if _, err := f.s.PublishAssignment(ctx, f.user, draft.ID, frozenFixture(t), now); err != nil || len(d.handed) != 1 {
		t.Fatalf("publish: %v, handed %d", err, len(d.handed))
	}
}
