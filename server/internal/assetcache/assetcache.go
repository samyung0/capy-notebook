// Package assetcache keeps files the gateway reads from the bucket for the
// collaboration server's drawing on its own disk (Epo 2026-12-10, "a small
// cache on the disk around like 15-20GB for any board assets so we dont need
// to download from cloudflare r2 everytime"; todo-canvas-picture-renderer.md
// §2): a question canvas's pictures today, and later embeds the drawing
// takes, such as a film's first frame. Entries are keyed by object path and
// the least recently used go once the files pass a byte cap
// (BOARD_ASSET_CACHE_BYTES, no default). An object is never overwritten (a
// copy shares its source's path), so an entry never goes stale; the blob
// reaper drops one when it deletes its object (Drop).
//
// The folder outlives the process (a volume): Open takes the files it finds,
// oldest use first by their modification time, which every read refreshes.
package assetcache

import (
	"bytes"
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Source reads an object the cache does not hold: the bucket (blob.Store).
type Source interface {
	Open(ctx context.Context, path string) (io.ReadCloser, error)
}

// ErrTooLarge is an object over the size its caller reads at most.
var ErrTooLarge = errors.New("assetcache: object over the size read")

// Cache is a folder of files by object path, at most max bytes in all.
type Cache struct {
	dir    string
	max    int64
	source Source

	mu     sync.Mutex
	used   int64
	order  *list.List // of *entry, the most recently used first
	byName map[string]*list.Element
	fills  map[string]*fill // each Drop invalidates the active fill for its path
}

type fill struct {
	done     chan struct{}
	data     []byte
	err      error
	limit    int64
	canceled bool
}

type entry struct {
	name string
	size int64
}

// tempSuffix marks a file being written; Open removes any a stop left.
const tempSuffix = ".part"

// Open keeps up to maxBytes of objects from source in dir, taking the files
// already there (least recently used dropped first past the cap).
func Open(dir string, maxBytes int64, source Source) (*Cache, error) {
	if dir == "" || maxBytes <= 0 {
		return nil, errors.New("assetcache: a folder and a positive byte cap are required")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	c := &Cache{dir: dir, max: maxBytes, source: source, order: list.New(), byName: map[string]*list.Element{}, fills: map[string]*fill{}}
	files, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	type found struct {
		entry
		used time.Time
	}
	var kept []found
	for _, file := range files {
		if !file.Type().IsRegular() {
			continue
		}
		if strings.HasSuffix(file.Name(), tempSuffix) {
			_ = os.Remove(filepath.Join(dir, file.Name()))
			continue
		}
		info, err := file.Info()
		if err != nil {
			return nil, err
		}
		kept = append(kept, found{entry{file.Name(), info.Size()}, info.ModTime()})
	}
	// The most recently used first, as order keeps them.
	sort.Slice(kept, func(i, j int) bool { return kept[i].used.After(kept[j].used) })
	for _, f := range kept {
		c.byName[f.name] = c.order.PushBack(&entry{f.name, f.size})
		c.used += f.size
	}
	c.mu.Lock()
	c.evictLocked()
	c.mu.Unlock()
	return c, nil
}

// name is an object path's file in the folder.
func name(path string) string {
	sum := sha256.Sum256([]byte(path))
	return hex.EncodeToString(sum[:])
}

// Read answers an object's immutable bytes. Concurrent draws of the same
// path share one read. The row size is an allocation hint only: the file
// itself must still be at most limit bytes.
func (c *Cache) Read(ctx context.Context, path string, size, limit int64) ([]byte, error) {
	file := name(path)
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		c.mu.Lock()
		pending := c.fills[file]
		if pending == nil {
			pending = &fill{done: make(chan struct{}), limit: limit}
			c.fills[file] = pending
			c.mu.Unlock()
			pending.data, pending.err = c.read(ctx, path, file, pending, size)
			pending.canceled = pending.err != nil && ctx.Err() != nil
			c.mu.Lock()
			if c.fills[file] == pending {
				delete(c.fills, file)
			}
			close(pending.done)
			c.mu.Unlock()
			return pending.data, pending.err
		}
		c.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-pending.done:
			// Another draw's cancellation or smaller limit doesn't
			// settle this request. Take its own turn in those cases.
			if pending.canceled || (limit > pending.limit && errors.Is(pending.err, ErrTooLarge)) {
				continue
			}
			if int64(len(pending.data)) > limit {
				return nil, tooLarge(path, limit)
			}
			return pending.data, pending.err
		}
	}
}

func tooLarge(path string, limit int64) error {
	return fmt.Errorf("%w: %s is over %d bytes", ErrTooLarge, path, limit)
}

func (c *Cache) read(ctx context.Context, path, file string, pending *fill, size int64) ([]byte, error) {
	limit := pending.limit
	if data, ok := c.held(file, limit); ok {
		return data, nil
	}
	r, err := c.source.Open(ctx, path)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	// ReadFrom needs MinRead free bytes for its final EOF probe.
	buf := bytes.NewBuffer(make([]byte, 0, max(0, min(size, limit))+bytes.MinRead))
	if _, err := buf.ReadFrom(io.LimitReader(r, limit+1)); err != nil {
		return nil, err
	}
	data := buf.Bytes()
	if int64(len(data)) > limit {
		return nil, tooLarge(path, limit)
	}
	if err := c.keep(file, data, pending); err != nil {
		// The read stands; only the next one goes to the source again.
		log.Printf("assetcache: keep %s: %v", path, err)
	}
	return data, nil
}

// held reads a file the folder holds and marks it used; false when it holds
// none (or lost it to an eviction meanwhile) or it is over limit.
func (c *Cache) held(file string, limit int64) ([]byte, bool) {
	c.mu.Lock()
	element, ok := c.byName[file]
	if ok {
		c.order.MoveToFront(element)
	}
	c.mu.Unlock()
	if !ok {
		return nil, false
	}
	full := filepath.Join(c.dir, file)
	data, err := os.ReadFile(full)
	if err != nil || int64(len(data)) > limit {
		return nil, false
	}
	// The order a restart reads back.
	now := time.Now()
	_ = os.Chtimes(full, now, now)
	return data, true
}

// keep writes a fetched object to the folder and drops the least recently
// used past the cap. One larger than the whole cap is not kept.
func (c *Cache) keep(file string, data []byte, pending *fill) error {
	size := int64(len(data))
	if size > c.max {
		return nil
	}
	temp, err := os.CreateTemp(c.dir, file+"-*"+tempSuffix)
	if err != nil {
		return err
	}
	_, err = temp.Write(data)
	if closeErr := temp.Close(); err == nil {
		err = closeErr
	}
	// Installing the file and registering it are one operation with Drop.
	c.mu.Lock()
	defer c.mu.Unlock()
	if err != nil || c.fills[file] != pending {
		_ = os.Remove(temp.Name())
		return err
	}
	if err := os.Rename(temp.Name(), filepath.Join(c.dir, file)); err != nil {
		_ = os.Remove(temp.Name())
		return err
	}
	if element, ok := c.byName[file]; ok {
		// A file lost from disk but still in the index was restored.
		c.order.MoveToFront(element)
		return nil
	}
	c.byName[file] = c.order.PushFront(&entry{file, size})
	c.used += size
	c.evictLocked()
	return nil
}

// evictLocked removes the least recently used files until the rest fit.
func (c *Cache) evictLocked() {
	for c.used > c.max {
		oldest := c.order.Back()
		if oldest == nil {
			return
		}
		c.removeLocked(oldest)
	}
}

// removeLocked deletes an entry's file and forgets it.
func (c *Cache) removeLocked(element *list.Element) {
	e := element.Value.(*entry)
	if err := os.Remove(filepath.Join(c.dir, e.name)); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("assetcache: drop %s: %v", e.name, err)
	}
	c.order.Remove(element)
	delete(c.byName, e.name)
	c.used -= e.size
}

// Drop removes the files of objects the bucket no longer holds (the blob
// reaper's deletions), so a deleted picture leaves the disk with it.
func (c *Cache) Drop(paths ...string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, path := range paths {
		file := name(path)
		delete(c.fills, file)
		if element, ok := c.byName[file]; ok {
			c.removeLocked(element)
		}
	}
}

// Used is the bytes the folder holds now.
func (c *Cache) Used() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.used
}
