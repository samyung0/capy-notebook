package assetcache

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// bucket is a source that counts its reads.
type bucket struct {
	objects map[string][]byte
	reads   map[string]int
}

func (b *bucket) Open(_ context.Context, path string) (io.ReadCloser, error) {
	data, ok := b.objects[path]
	if !ok {
		return nil, errors.New("missing")
	}
	b.reads[path]++
	return io.NopCloser(bytes.NewReader(data)), nil
}

func newBucket(sizes map[string]int) *bucket {
	b := &bucket{objects: map[string][]byte{}, reads: map[string]int{}}
	for path, size := range sizes {
		b.objects[path] = bytes.Repeat([]byte(path[:1]), size)
	}
	return b
}

func read(t *testing.T, c *Cache, path string) {
	t.Helper()
	if _, err := c.Read(context.Background(), path, 0, 1<<20); err != nil {
		t.Errorf("read %s: %v", path, err)
	}
}

// A hit is read from the folder, not the source; past the byte cap the least
// recently used goes first, a hit counting as a use. Fails if hits reach the
// bucket, the cap is passed, or eviction ignores the order of use.
func TestTheLeastRecentlyUsedGoPastTheCap(t *testing.T) {
	b := newBucket(map[string]int{"a/1": 40, "b/2": 40, "c/3": 40})
	c, err := Open(t.TempDir(), 100, b)
	if err != nil {
		t.Fatal(err)
	}
	read(t, c, "a/1")
	read(t, c, "b/2")
	read(t, c, "a/1") // a hit: a/1 is now the most recent
	if b.reads["a/1"] != 1 {
		t.Fatalf("a hit read the bucket: %v", b.reads)
	}
	read(t, c, "c/3") // 120 bytes: b/2, the least recent, goes
	if c.Used() != 80 {
		t.Fatalf("used %d, want 80", c.Used())
	}
	read(t, c, "a/1")
	read(t, c, "b/2")
	if b.reads["a/1"] != 1 || b.reads["b/2"] != 2 {
		t.Fatalf("reads %v: want b/2 dropped and a/1 kept", b.reads)
	}
}

// An object over the caller's limit is refused; one over the whole cap is
// read but not kept.
func TestLimitsAndObjectsOverTheCap(t *testing.T) {
	b := newBucket(map[string]int{"big": 300, "fits": 10})
	c, err := Open(t.TempDir(), 100, b)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Read(context.Background(), "fits", 4, 5); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("over the limit: %v", err)
	}
	data, err := c.Read(context.Background(), "big", 300, 1000)
	if err != nil || len(data) != 300 || c.Used() != 0 {
		t.Fatalf("over the cap: %d bytes, %v, used %d", len(data), err, c.Used())
	}
}

// A cache opened again on its folder keeps its files and their order of use
// (file times), dropping the oldest past a smaller cap, and removes a file a
// stop left half written.
func TestAReopenedCacheKeepsItsFilesInOrder(t *testing.T) {
	dir := t.TempDir()
	b := newBucket(map[string]int{"a": 40, "b": 40})
	c, err := Open(dir, 100, b)
	if err != nil {
		t.Fatal(err)
	}
	read(t, c, "a")
	read(t, c, "b")
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(filepath.Join(dir, name("a")), old, old); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "x"+tempSuffix), []byte("half"), 0o600); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(dir, 50, b)
	if err != nil {
		t.Fatal(err)
	}
	read(t, reopened, "b")
	read(t, reopened, "a")
	if b.reads["b"] != 1 || b.reads["a"] != 2 {
		t.Fatalf("reads %v: want b kept and a, the older, dropped", b.reads)
	}
	if _, err := os.Stat(filepath.Join(dir, "x"+tempSuffix)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a half-written file stayed: %v", err)
	}
}

// Drop removes a deleted object's file and its bytes, so it leaves the disk
// with the bucket's copy; dropping one the cache does not hold is nothing.
func TestDropRemovesADeletedObjectsFile(t *testing.T) {
	dir := t.TempDir()
	b := newBucket(map[string]int{"a/1": 40, "b/2": 40})
	c, err := Open(dir, 100, b)
	if err != nil {
		t.Fatal(err)
	}
	read(t, c, "a/1")
	read(t, c, "b/2")
	c.Drop("a/1", "never/read")
	if _, err := os.Stat(filepath.Join(dir, name("a/1"))); !errors.Is(err, os.ErrNotExist) || c.Used() != 40 {
		t.Fatalf("after the drop: stat %v, used %d", err, c.Used())
	}
	read(t, c, "b/2")
	if b.reads["b/2"] != 1 {
		t.Fatalf("reads %v: want b/2 still held", b.reads)
	}
}

// The cache needs its folder and a positive cap: there is no default.
func TestOpenNeedsAFolderAndACap(t *testing.T) {
	if _, err := Open("", 10, newBucket(nil)); err == nil {
		t.Fatal("no folder opened")
	}
	if _, err := Open(t.TempDir(), 0, newBucket(nil)); err == nil {
		t.Fatal("no cap opened")
	}
}

type droppingBucket struct {
	*bucket
	drop func(string)
}

func (b droppingBucket) Open(ctx context.Context, path string) (io.ReadCloser, error) {
	r, err := b.bucket.Open(ctx, path)
	b.drop(path)
	return r, err
}

func TestDropInvalidatesAReadInProgress(t *testing.T) {
	dir := t.TempDir()
	b := &droppingBucket{bucket: newBucket(map[string]int{"a": 50})}
	c, err := Open(dir, 100, b)
	if err != nil {
		t.Fatal(err)
	}
	b.drop = func(path string) { c.Drop(path) }
	read(t, c, "a")
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 0 || c.Used() != 0 || len(c.fills) != 0 {
		t.Fatalf("after a drop mid-read: files %v, used %d, pending %d, err %v", files, c.Used(), len(c.fills), err)
	}
}

type pausedBucket struct {
	reads atomic.Int32
	ready chan struct{}
}

func (b *pausedBucket) Open(ctx context.Context, _ string) (io.ReadCloser, error) {
	b.reads.Add(1)
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-b.ready:
		return io.NopCloser(bytes.NewReader([]byte("image"))), nil
	}
}

func TestConcurrentDrawsShareTheRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := &pausedBucket{ready: make(chan struct{})}
		c, err := Open(t.TempDir(), 100, b)
		if err != nil {
			t.Fatal(err)
		}
		first := make(chan []byte, 1)
		go func() {
			data, err := c.Read(t.Context(), "a", 5, 10)
			if err != nil {
				t.Error(err)
			}
			first <- data
		}()
		synctest.Wait()
		go read(t, c, "a")
		go func() {
			if _, err := c.Read(t.Context(), "a", 1, 4); !errors.Is(err, ErrTooLarge) {
				t.Errorf("smaller limit: %v", err)
			}
		}()
		synctest.Wait()
		close(b.ready)
		synctest.Wait()
		if data := <-first; string(data) != "image" || b.reads.Load() != 1 || c.Used() != 5 {
			t.Fatalf("got %q, %d reads, %d bytes cached", data, b.reads.Load(), c.Used())
		}
	})
}

func TestCancelingADrawLeavesTheOthersRunning(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := &pausedBucket{ready: make(chan struct{})}
		c, err := Open(t.TempDir(), 100, b)
		if err != nil {
			t.Fatal(err)
		}
		start := func() context.CancelFunc {
			ctx, cancel := context.WithCancel(t.Context())
			go func() {
				if _, err := c.Read(ctx, "a", 5, 10); !errors.Is(err, context.Canceled) {
					t.Errorf("canceled: %v", err)
				}
			}()
			synctest.Wait()
			return cancel
		}
		owner := start()
		waiter := start()
		go read(t, c, "a")
		synctest.Wait()
		waiter()
		synctest.Wait()
		if b.reads.Load() != 1 {
			t.Fatalf("reads with the first draw active: %d", b.reads.Load())
		}
		owner()
		synctest.Wait()
		close(b.ready)
		synctest.Wait()
		if b.reads.Load() != 2 || c.Used() != 5 {
			t.Fatalf("got %d reads and %d bytes cached", b.reads.Load(), c.Used())
		}
	})
}
