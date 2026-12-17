// Build in a scratch module named github.com/samyung0/capy-notebook/server/trial
// replacing github.com/samyung0/capy-notebook/server with this checkout's server.
package main

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"os"
	"runtime"
	"sort"
	"syscall"
	"time"

	"golang.org/x/image/draw"

	"github.com/samyung0/capy-notebook/server/internal/assetthumb"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
)

func cpu() int64 {
	var r syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &r); err != nil {
		panic(err)
	}
	return r.Utime.Nano() + r.Stime.Nano()
}

func sample(label string, count int, f func() error) {
	times := make([]int64, count)
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	start := cpu()
	for i := range times {
		t := time.Now()
		if err := f(); err != nil {
			panic(err)
		}
		times[i] = time.Since(t).Nanoseconds()
	}
	cost := cpu() - start
	runtime.ReadMemStats(&after)
	sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
	fmt.Printf("%s n=%d median=%.3f p95=%.3f cpu=%.4f ms alloc=%.2f KiB/op\n", label, count, float64(times[count/2])/1e6, float64(times[(count*95-1)/100])/1e6, float64(cost)/float64(count)/1e6, float64(after.TotalAlloc-before.TotalAlloc)/float64(count)/1024)
}

// Experimental PNG variant with the production dimensions, white background
// and JPEG quality. Restrict to this study's landscape, unrotated fixtures.
func fast(data []byte) ([]byte, error) {
	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	b := src.Bounds()
	w := assetthumb.Width
	dst := image.NewRGBA(image.Rect(0, 0, w, (b.Dy()*w+b.Dx()/2)/b.Dx()))
	draw.Draw(dst, dst.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	draw.ApproxBiLinear.Scale(dst, dst.Bounds(), src, b, draw.Over, nil)
	var out bytes.Buffer
	err = jpeg.Encode(&out, dst, &jpeg.Options{Quality: 70})
	return out.Bytes(), err
}

// Exact block means for opaque PNGs at a multiple of the thumbnail size.
// This deliberately excludes alpha, orientation and odd dimensions.
func box(data []byte) ([]byte, error) {
	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	img, ok := src.(*image.RGBA)
	if nonPremul, isNRGBA := src.(*image.NRGBA); isNRGBA {
		// Channels agree for opaque pixels, checked below.
		img = &image.RGBA{Pix: nonPremul.Pix, Stride: nonPremul.Stride, Rect: nonPremul.Rect}
		ok = true
	}
	if !ok || !img.Opaque() {
		return nil, fmt.Errorf("expected opaque RGBA")
	}
	factor := img.Rect.Dx() / assetthumb.Width
	if factor < 1 || img.Rect.Dx()%assetthumb.Width != 0 || img.Rect.Dy()%factor != 0 {
		return nil, fmt.Errorf("expected integer scale")
	}
	dst := image.NewRGBA(image.Rect(0, 0, assetthumb.Width, img.Rect.Dy()/factor))
	n := factor * factor
	for y := range dst.Rect.Dy() {
		for x := range dst.Rect.Dx() {
			var r, g, b int
			for dy := range factor {
				pos := (y*factor+dy)*img.Stride + x*factor*4
				for range factor {
					r += int(img.Pix[pos])
					g += int(img.Pix[pos+1])
					b += int(img.Pix[pos+2])
					pos += 4
				}
			}
			dst.SetRGBA(x, y, color.RGBA{R: uint8((r + n/2) / n), G: uint8((g + n/2) / n), B: uint8((b + n/2) / n), A: 255})
		}
	}
	var out bytes.Buffer
	err = jpeg.Encode(&out, dst, &jpeg.Options{Quality: 70})
	return out.Bytes(), err
}

func main() {
	runtime.GOMAXPROCS(1)
	for _, name := range os.Args[1:] {
		data, err := os.ReadFile(name)
		if err != nil {
			panic(err)
		}
		check := func() error { return imagecheck.CheckEditorImage(bytes.NewReader(data)) }
		thumb := func() error { _, err := assetthumb.Make(data); return err }
		if err := check(); err != nil {
			panic(err)
		}
		if os.Getenv("SAVE_THUMBS") == "1" {
			for suffix, makeThumb := range map[string]func([]byte) ([]byte, error){"-normal.jpg": assetthumb.Make, "-approx.jpg": fast, "-box.jpg": box} {
				output, err := makeThumb(data)
				if err != nil {
					panic(err)
				}
				if err = os.WriteFile(name+suffix, output, 0600); err != nil {
					panic(err)
				}
			}
			continue
		}
		if err := thumb(); err != nil {
			panic(err)
		}
		fmt.Printf("%s %d bytes\n", name, len(data))
		sample("check", 5000, check)
		sample("thumbnail", 40, thumb)
		if _, err := box(data); err == nil {
			sample("box", 40, func() error { _, err := box(data); return err })
		}
		sample("approx", 40, func() error { _, err := fast(data); return err })
	}
}
