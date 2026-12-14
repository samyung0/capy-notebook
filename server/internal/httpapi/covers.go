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

// iconLink is a custom workspace icon to sign: the icon's asset and the field
// its link goes to.
type iconLink struct {
	asset string
	url   *string
}

// signIcons signs custom workspace icons with any covers in one read. A read
// carrying a workspace's icon_id carries its icon_asset_id beside it, so every
// screen drawing the workspace icon draws the custom one (Epo 2026-12-14); an
// icon whose image is gone keeps no link and the catalog icon shows.
func (a *api) signIcons(ctx context.Context, icons []iconLink, covers ...*cover.Cover) error {
	art := make(map[int]*cover.Cover)
	for i, icon := range icons {
		if icon.asset != "" {
			art[i] = &cover.Cover{Style: cover.StyleImage, Asset: icon.asset}
			covers = append(covers, art[i])
		}
	}
	if err := a.signCovers(ctx, covers...); err != nil {
		return err
	}
	for i, c := range art {
		*icons[i].url = c.ImageURL
	}
	return nil
}

// bankOutput is a bank answered with its cover and its shares' icons signed.
func (a *api) bankOutput(ctx context.Context, bank store.ItemBank) (*itemBankOutput, error) {
	banks := []store.ItemBank{bank}
	if err := a.signBankCovers(ctx, banks); err != nil {
		return nil, err
	}
	return &itemBankOutput{Body: banks[0]}, nil
}

// signMaterialCovers signs a material list's covers.
func (a *api) signMaterialCovers(ctx context.Context, items []store.MaterialListItem) error {
	covers := make([]*cover.Cover, len(items))
	for i := range items {
		covers[i] = items[i].Cover
	}
	return a.signCovers(ctx, covers...)
}

// signBankCovers signs a bank list's covers and its shares' workspace icons.
func (a *api) signBankCovers(ctx context.Context, banks []store.ItemBank) error {
	covers := make([]*cover.Cover, len(banks))
	var icons []iconLink
	for i := range banks {
		covers[i] = banks[i].Cover
		for j := range banks[i].Shares {
			share := &banks[i].Shares[j]
			icons = append(icons, iconLink{share.IconAsset, &share.IconImageURL})
		}
	}
	return a.signIcons(ctx, icons, covers...)
}
