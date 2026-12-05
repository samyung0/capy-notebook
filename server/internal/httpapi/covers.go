package httpapi

import (
	"context"

	"github.com/samyung0/capy-notebook/server/internal/cover"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// signCovers fills each image cover's ImageURL with an hour-stable link to its
// image (openwiki/thumbnails.md): one read for the page's images, then local
// signing. Callers pass the covers of items the caller already reads, so the
// link follows the item's read rule; a cover whose image is gone keeps no
// link.
func (a *api) signCovers(ctx context.Context, covers ...*cover.Cover) error {
	var ids []string
	for _, c := range covers {
		if c.IsImage() {
			ids = append(ids, c.Asset)
		}
	}
	if len(ids) == 0 || a.blob == nil {
		return nil
	}
	keys, err := a.s.CoverImageKeys(ctx, ids)
	if err != nil {
		return err
	}
	for _, c := range covers {
		key, ok := "", false
		if c.IsImage() {
			key, ok = keys[c.Asset]
		}
		if !ok {
			continue
		}
		if c.ImageURL, err = a.blob.PresignStableGet(ctx, key); err != nil {
			return err
		}
	}
	return nil
}

// bankOutput is a bank answered with its cover signed.
func (a *api) bankOutput(ctx context.Context, bank store.ItemBank) (*itemBankOutput, error) {
	if err := a.signCovers(ctx, bank.Cover); err != nil {
		return nil, err
	}
	return &itemBankOutput{Body: bank}, nil
}

// signMaterialCovers signs a material list's covers.
func (a *api) signMaterialCovers(ctx context.Context, items []store.MaterialListItem) error {
	covers := make([]*cover.Cover, len(items))
	for i := range items {
		covers[i] = items[i].Cover
	}
	return a.signCovers(ctx, covers...)
}

// signBankCovers signs a bank list's covers.
func (a *api) signBankCovers(ctx context.Context, banks []store.ItemBank) error {
	covers := make([]*cover.Cover, len(banks))
	for i := range banks {
		covers[i] = banks[i].Cover
	}
	return a.signCovers(ctx, covers...)
}
