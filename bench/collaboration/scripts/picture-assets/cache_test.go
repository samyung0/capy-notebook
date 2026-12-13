// Loaded into server/internal/assetcache by run.sh, without editing the server.
package assetcache

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type delayedBucket struct {
	reads atomic.Int64
	file  []byte
}

func (b *delayedBucket) Open(context.Context, string) (io.ReadCloser, error) {
	b.reads.Add(1)
	time.Sleep(40 * time.Millisecond)
	return io.NopCloser(bytes.NewReader(b.file)), nil
}

// Each board reads its files in parallel, as Pictures.Files does. Two
// simultaneous draws use the same pictures (e.g. question + sample).
func BenchmarkBoardFiles(b *testing.B) {
	for _, size := range []int{128 << 10, 1 << 20} {
		for _, count := range []int{10, 16, 20} {
			for _, draws := range []int{1, 2} {
				for _, warm := range []bool{false, true} {
					b.Run(fmt.Sprintf("%dKiB/%d/%ddraws/warm=%t", size>>10, count, draws, warm), func(b *testing.B) {
						benchmarkFiles(b, size, count, draws, warm)
					})
				}
			}
		}
	}
}

func benchmarkFiles(b *testing.B, size, count, draws int, warm bool) {
	bucket := &delayedBucket{file: make([]byte, size)}
	cache, err := Open(b.TempDir(), int64(count*size), bucket)
	if err != nil {
		b.Fatal(err)
	}
	read := func(path string) {
		data, err := cache.Read(b.Context(), path, int64(size), 1<<20)
		if err != nil || len(data) != size {
			b.Errorf("got %d bytes, error %v", len(data), err)
		}
	}
	if warm {
		for i := range count {
			read(fmt.Sprint(i))
		}
	}
	bucket.reads.Store(0)
	b.ResetTimer()
	for n := range b.N {
		var wg sync.WaitGroup
		for i := range count {
			path := fmt.Sprint(i)
			if !warm {
				path = fmt.Sprintf("%d/%d", n, i)
			}
			for range draws {
				wg.Go(func() { read(path) })
			}
		}
		wg.Wait()
	}
	b.ReportMetric(float64(bucket.reads.Load())/float64(b.N), "GETs/op")
}
