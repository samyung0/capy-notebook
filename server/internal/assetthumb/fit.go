package assetthumb

import (
	"bytes"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"

	"golang.org/x/image/draw"

	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
)

// Fit returns a PNG, JPEG, GIF (its first frame) or WebP image whole as a
// JPEG within edge pixels on its long side (a smaller one keeps its size),
// flattened on white and turned the way a JPEG's EXIF orientation says: a
// question's figure as the grader is sent it (Epo 2026-11-23).
func Fit(data []byte, edge, quality int) ([]byte, error) {
	dst, err := fit(data, edge, onWhite, draw.Over)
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
func FitIcon(data []byte, edge int) ([]byte, string, error) {
	transparent := func(w, h int) *image.RGBA { return image.NewRGBA(image.Rect(0, 0, w, h)) }
	dst, err := fit(data, edge, transparent, draw.Src)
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

// fit scales an image within the editors' limit to edge pixels on its long
// side onto canvas with op, then turns it upright.
func fit(data []byte, edge int, canvas func(w, h int) *image.RGBA, op draw.Op) (*image.RGBA, error) {
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	if config.Width < 1 || config.Height < 1 || config.Width > imagecheck.MaxSide || config.Height > imagecheck.MaxSide {
		return nil, fmt.Errorf("image is %dx%d", config.Width, config.Height)
	}
	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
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
