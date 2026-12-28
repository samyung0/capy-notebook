package assetthumb

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"slices"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
)

func encodePNG(t *testing.T, img image.Image) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func decodeThumb(t *testing.T, data []byte) image.Image {
	t.Helper()
	thumb, err := Make(t.Context(), data)
	if err != nil {
		t.Fatal(err)
	}
	img, err := jpeg.Decode(bytes.NewReader(thumb))
	if err != nil {
		t.Fatalf("thumbnail is not a JPEG: %v", err)
	}
	return img
}

// 480 px wide, cut at 960 from the top, narrower images kept at their size,
// and transparency flattened on white.
func TestMakeScalesCutsAndFlattens(t *testing.T) {
	for _, tc := range []struct {
		name         string
		w, h         int
		wantW, wantH int
	}{
		{"landscape", 2400, 1350, 480, 270},
		{"tall", 600, 2400, 480, 960},
		{"narrow", 120, 80, 120, 80},
	} {
		t.Run(tc.name, func(t *testing.T) {
			img := decodeThumb(t, encodePNG(t, image.NewNRGBA(image.Rect(0, 0, tc.w, tc.h))))
			if got := img.Bounds().Size(); got != image.Pt(tc.wantW, tc.wantH) {
				t.Fatalf("size %v, want %dx%d", got, tc.wantW, tc.wantH)
			}
			// Fully transparent in, white out (JPEG keeps it near 255).
			if r, g, b, _ := img.At(tc.wantW/2, tc.wantH/2).RGBA(); r>>8 < 245 || g>>8 < 245 || b>>8 < 245 {
				t.Fatalf("transparent pixel is %d,%d,%d, want white", r>>8, g>>8, b>>8)
			}
		})
	}
}

// A single coloured source pixel can be part of a fine bond or small glyph.
// Move it through every position in a block and verify its full contribution.
func TestMakeAveragesOpaquePNGBlocks(t *testing.T) {
	for _, scale := range []int{2, 3} {
		src := onWhite(Width*scale, 10*scale)
		want := onWhite(Width, 10)
		n := scale * scale
		mean := func(channel int) uint8 { return uint8((255*(n-1) + channel + n/2) / n) }
		for y := range 10 {
			for x := range Width {
				if (x+y)%5 == 0 {
					continue
				}
				src.SetRGBA(x*scale+x%scale, y*scale+y%scale, color.RGBA{R: 12, G: 70, B: 210, A: 255})
				want.SetRGBA(x, y, color.RGBA{R: mean(12), G: mean(70), B: mean(210), A: 255})
			}
		}
		var jpegWant bytes.Buffer
		if err := jpeg.Encode(&jpegWant, want, &jpeg.Options{Quality: quality}); err != nil {
			t.Fatal(err)
		}
		got, err := Make(t.Context(), encodePNG(t, src))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, jpegWant.Bytes()) {
			t.Fatalf("%d× thumbnail differs from averaged pixels", scale)
		}
	}
}

func TestMakeAveragesLosslessWebP(t *testing.T) {
	// 1440 × 3 with a black pixel in each white 3 × 3 square.
	data, err := base64.StdEncoding.DecodeString("UklGRjAAAABXRUJQVlA4TCMAAAAvn4UAAA8w//M///MfeCCTtlFcezMzMXUwdkb0fw9CB8+XCQA=")
	if err != nil {
		t.Fatal(err)
	}
	img := decodeThumb(t, data)
	if img.Bounds() != image.Rect(0, 0, Width, 1) {
		t.Fatal(img.Bounds())
	}
	for x := range Width {
		if got := color.GrayModel.Convert(img.At(x, 0)).(color.Gray).Y; got != 227 {
			t.Fatalf("mean at %d = %d, want 227", x, got)
		}
	}
}

func TestAverageOpaqueEligibility(t *testing.T) {
	// Browser canvases can encode an alpha channel even on white.
	img := image.NewNRGBA(image.Rect(0, 0, 2*Width, 20))
	for i := 3; i < len(img.Pix); i += 4 {
		img.Pix[i] = 255
	}
	if averageOpaque(img) == nil {
		t.Fatal("opaque NRGBA should use block averaging")
	}
	img.Pix[len(img.Pix)-1] = 254
	for name, input := range map[string]image.Image{
		"alpha":          img,
		"partial row":    onWhite(2*Width, 21),
		"partial column": onWhite(2*Width+1, 20),
		"cropped":        onWhite(2*Width, 2*(MaxHeight+1)),
	} {
		if averageOpaque(input) != nil {
			t.Errorf("%s needs the general scaler", name)
		}
	}
}

// The cut keeps the top: a tall image black above and white below shows
// only black.
func TestMakeKeepsTheTop(t *testing.T) {
	src := image.NewRGBA(image.Rect(0, 0, 480, 2400))
	for y := 0; y < 2400; y++ {
		for x := 0; x < 480; x++ {
			c := color.RGBA{A: 255}
			if y >= 1200 {
				c = color.RGBA{255, 255, 255, 255}
			}
			src.Set(x, y, c)
		}
	}
	img := decodeThumb(t, encodePNG(t, src))
	if r, _, _, _ := img.At(240, 950).RGBA(); r>>8 > 30 {
		t.Fatalf("row 950 is %d, want black (the white half was cut)", r>>8)
	}
}

func TestMakeRefusesWhatItCannotRead(t *testing.T) {
	if _, err := Make(t.Context(), []byte("not an image")); err == nil {
		t.Fatal("garbage made a thumbnail")
	}
	if _, err := Make(t.Context(), encodePNG(t, image.NewNRGBA(image.Rect(0, 0, 2401, 10)))); err == nil {
		t.Fatal("an image over the editors' side limit made a thumbnail")
	}
	// Images stored before the upload check counted a JPEG's passes.
	if _, err := Make(t.Context(), withPasses(t, imagecheck.MaxPasses)); err != nil {
		t.Fatalf("%d passes: %v", imagecheck.MaxPasses, err)
	}
	if _, err := Make(t.Context(), withPasses(t, imagecheck.MaxPasses+1)); err == nil {
		t.Fatal("a JPEG over the pass limit made a thumbnail")
	}
}

// withPasses is a JPEG that holds its one pass n times.
func withPasses(t *testing.T, n int) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, image.NewGray(image.Rect(0, 0, 40, 20)), nil); err != nil {
		t.Fatal(err)
	}
	data := buf.Bytes()
	start, end := bytes.Index(data, []byte{0xff, 0xda}), len(data)-2
	return slices.Concat(data[:start], bytes.Repeat(data[start:end], n), data[end:])
}

// A third image waits until one of the two open ones is done, or until its
// caller stops waiting.
func TestOpenHoldsTwoImagesAtOnce(t *testing.T) {
	picture := encodePNG(t, image.NewGray(image.Rect(0, 0, 10, 10)))
	var release []func()
	for range openSlots {
		_, _, done, err := Open(t.Context(), picture)
		if err != nil {
			t.Fatal(err)
		}
		release = append(release, done)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Fit(ctx, picture, 10, 85); !errors.Is(err, context.Canceled) {
		t.Fatalf("a full room answered %v, want the caller's cancellation", err)
	}
	opened := make(chan error, 1)
	go func() {
		_, err := Fit(t.Context(), picture, 10, 85)
		opened <- err
	}()
	release[0]()
	if err := <-opened; err != nil {
		t.Fatal(err)
	}
	release[1]()
	// A file that does not decode gives its slot back.
	broken := picture[:len(picture)-30]
	for range openSlots + 1 {
		if _, _, _, err := Open(t.Context(), broken); err == nil {
			t.Fatal("a broken PNG opened")
		}
	}
	if len(slots) != 0 {
		t.Fatalf("%d slots still held", len(slots))
	}
}

// withOrientation puts an EXIF APP1 segment with orientation o right after
// the JPEG's SOI marker.
func withOrientation(jpg []byte, o byte) []byte {
	tiff := []byte{'M', 'M', 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0}
	payload := append([]byte("Exif\x00\x00"), tiff...)
	size := len(payload) + 2
	app1 := append([]byte{0xff, 0xe1, byte(size >> 8), byte(size)}, payload...)
	return append(append(append([]byte{}, jpg[:2]...), app1...), jpg[2:]...)
}

// A phone photo stored as taken and tagged to turn (orientation 6, a
// quarter turn clockwise) comes out the way up it is shown (review r1).
func TestMakeTurnsAPhotoByItsOrientation(t *testing.T) {
	// Stored 40x20: black left half, white right half.
	src := image.NewRGBA(image.Rect(0, 0, 40, 20))
	for y := range 20 {
		for x := range 40 {
			c := color.RGBA{A: 255}
			if x >= 20 {
				c = color.RGBA{255, 255, 255, 255}
			}
			src.Set(x, y, c)
		}
	}
	var jpg bytes.Buffer
	if err := jpeg.Encode(&jpg, src, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	img := decodeThumb(t, withOrientation(jpg.Bytes(), 6))
	if got := img.Bounds().Size(); got != image.Pt(20, 40) {
		t.Fatalf("size %v, want 20x40 (turned)", got)
	}
	// Turned clockwise, the stored left half is the shown top half.
	top, _, _, _ := img.At(10, 5).RGBA()
	bottom, _, _, _ := img.At(10, 35).RGBA()
	if top>>8 > 40 || bottom>>8 < 215 {
		t.Fatalf("top %d, bottom %d; want black above white", top>>8, bottom>>8)
	}
}

type failingPut struct{ *blob.Memory }

func (failingPut) PutObjectOnce(context.Context, string, io.ReadSeeker, string, string) (string, error) {
	return "", errors.New("put timed out")
}

type recorder struct {
	failSet bool
	set     string
	queued  []string
}

func (r *recorder) SetEditorAssetThumbnail(_ context.Context, _, key string, _ int) error {
	if r.failSet {
		return errors.New("record failed")
	}
	r.set = key
	return nil
}

func (r *recorder) EnqueueBlobDeletion(ctx context.Context, path string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	r.queued = append(r.queued, path)
	return nil
}

// A key no row takes is queued, whether the put failed (it may still have
// written the object) or the record did, and a cancelled caller does not
// stop that (review r1).
func TestStoreQueuesAKeyNoRowTakes(t *testing.T) {
	picture := encodePNG(t, image.NewNRGBA(image.Rect(0, 0, 50, 50)))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for _, tc := range []struct {
		name    string
		objects blob.Store
		rec     *recorder
	}{
		{"failed put", failingPut{blob.NewMemory()}, &recorder{}},
		{"failed record", blob.NewMemory(), &recorder{failSet: true}},
	} {
		if err := Store(ctx, tc.objects, tc.rec, "asset_x", picture); err == nil {
			t.Fatalf("%s: no error", tc.name)
		}
		if len(tc.rec.queued) != 1 || tc.rec.set != "" {
			t.Fatalf("%s: queued %q, recorded %q; want the key queued", tc.name, tc.rec.queued, tc.rec.set)
		}
	}
	rec := &recorder{}
	if err := Store(context.Background(), blob.NewMemory(), rec, "asset_x", picture); err != nil || rec.set == "" || len(rec.queued) != 0 {
		t.Fatalf("a stored thumbnail: %v, recorded %q, queued %q", err, rec.set, rec.queued)
	}
}
