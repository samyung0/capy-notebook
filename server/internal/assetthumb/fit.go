package assetthumb

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"image/png"

	"golang.org/x/image/draw"
)

// Fit returns a PNG, JPEG, GIF (its first frame) or WebP image whole as a
// JPEG within edge pixels on its long side (a smaller one keeps its size),
// flattened on white and turned the way a JPEG's EXIF orientation says: a
// question's figure as the grader is sent it (Epo 2026-11-23).
func Fit(ctx context.Context, data []byte, edge, quality int) ([]byte, error) {
	dst, err := fit(ctx, data, edge, onWhite, draw.Over)
	if err != nil {
		return nil, err
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, dst, &jpeg.Options{Quality: quality}); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// iconQuality is the browser's first JPEG encode (QUALITY in fitImage.ts).
const iconQuality = 85

// FitIcon returns a PNG, JPEG, GIF (its first frame) or WebP image whole
// within edge pixels on its long side (a smaller one keeps its size), turned
// the way a JPEG's EXIF orientation says, and its content type: a JPEG when
// it is opaque, else a PNG keeping its transparency. An MCP workspace icon
// shrunk to the app's icon size (Epo 2026-12-14).
func FitIcon(ctx context.Context, data []byte, edge int) ([]byte, string, error) {
	transparent := func(w, h int) *image.RGBA { return image.NewRGBA(image.Rect(0, 0, w, h)) }
	dst, err := fit(ctx, data, edge, transparent, draw.Src)
	if err != nil {
		return nil, "", err
	}
	var out bytes.Buffer
	if dst.Opaque() {
		if err := jpeg.Encode(&out, dst, &jpeg.Options{Quality: iconQuality}); err != nil {
			return nil, "", err
		}
		return out.Bytes(), "image/jpeg", nil
	}
	if err := (&png.Encoder{CompressionLevel: png.BestCompression}).Encode(&out, dst); err != nil {
		return nil, "", err
	}
	return out.Bytes(), "image/png", nil
}

// fit scales an image to edge pixels on its long side onto canvas with op,
// then turns it upright, holding a slot (Open).
func fit(ctx context.Context, data []byte, edge int, canvas func(w, h int) *image.RGBA, op draw.Op) (*image.RGBA, error) {
	src, _, done, err := Open(ctx, data)
	if err != nil {
		return nil, err
	}
	defer done()
	b := src.Bounds()
	long := max(b.Dx(), b.Dy())
	w, h := b.Dx(), b.Dy()
	if long > edge {
		w, h = max(1, b.Dx()*edge/long), max(1, b.Dy()*edge/long)
	}
	dst := canvas(w, h)
	draw.CatmullRom.Scale(dst, dst.Bounds(), src, b, op, nil)
	if o := jpegOrientation(data); o > 1 {
		dst = orient(dst, o)
	}
	return dst, nil
}
