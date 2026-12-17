package bank

import (
	"context"
	"encoding/binary"
	"hash/crc32"
	"io"
	"strings"
	"testing"
)

type assetCapture struct {
	key, mime, cache string
	modelKey         string
	bytes            []byte
}

func (a *assetCapture) PutObject(_ context.Context, key string, r io.Reader, mime, cache string) error {
	if mime == "application/json" {
		a.modelKey = key
	}
	a.key, a.mime, a.cache = key, mime, cache
	a.bytes, _ = io.ReadAll(r)
	return nil
}

// png is a PNG header of the given size, enough for the checks.
func png(width, height uint32) []byte {
	ihdr := binary.BigEndian.AppendUint32(binary.BigEndian.AppendUint32(nil, width), height)
	chunk := append([]byte("IHDR"), append(ihdr, 8, 2, 0, 0, 0)...)
	out := binary.BigEndian.AppendUint32([]byte("\x89PNG\r\n\x1a\n"), 13)
	return binary.BigEndian.AppendUint32(append(out, chunk...), crc32.ChecksumIEEE(chunk))
}

func TestPublicAssetIsContentAddressed(t *testing.T) {
	figure := png(10, 10)
	capture := &assetCapture{}
	link, err := UploadAsset(context.Background(), capture, "https://figures.example/bank", figure)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(link, "https://figures.example/bank/") || !strings.HasSuffix(link, ".png") || len(capture.key) != 68 || capture.mime != "image/png" || capture.cache != ImmutableCache {
		t.Fatalf("unexpected upload: %s %#v", link, capture)
	}
	again, err := UploadAsset(context.Background(), capture, "https://figures.example/bank/", figure)
	if err != nil || again != link {
		t.Fatalf("content address changed: %s %v", again, err)
	}
	if _, _, err := ValidateAsset([]byte(strings.Repeat("x", AssetMaxBytes+1))); err == nil {
		t.Fatal("accepted oversized asset")
	}
}

// Security regression (Q348, review N2): a raster figure keeps the editors'
// 2,400 px limit on each side, read from its header.
func TestRasterFiguresKeepThePixelLimit(t *testing.T) {
	if _, ext, err := ValidateAsset(png(2400, 100)); err != nil || ext != ".png" {
		t.Fatalf("a 2400 px figure: %s %v", ext, err)
	}
	for _, data := range [][]byte{png(2401, 100), png(100, 2401)} {
		if _, _, err := ValidateAsset(data); err == nil {
			t.Fatal("accepted a figure past 2,400 px")
		}
	}
}

func TestModelPicturePublicAsset(t *testing.T) {
	still := png(10, 10)
	model := `{"data":"ATOM      1  N   GLY A   1       1.000   2.000   3.000  1.00 20.00           N","pose":[0,0,0,0,0,0,0,1]}`
	data := append(binary.BigEndian.AppendUint32(append(still, model...), uint32(len(model))), "CAPY3D01"...)
	capture := &assetCapture{}
	link, err := UploadAsset(context.Background(), capture, "https://figures.example/bank", data)
	if err != nil || !strings.HasSuffix(link, ".model.png") || capture.modelKey != capture.key+".json" || string(capture.bytes) != string(still) {
		t.Fatalf("public figure %+v %v", capture, err)
	}
}
