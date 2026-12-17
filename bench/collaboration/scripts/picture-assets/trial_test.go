//go:build linux

// Overlay into internal/mcpserver with trial.sh. Only run in a disposable
// container on UAT. No database or live collaboration endpoint is used.
package mcpserver

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/samyung0/capy-notebook/server/internal/assetcache"
	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/boardpictures"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

func trialBucket(t *testing.T) *blob.B2 {
	env := os.Getenv
	if env("TRIAL") != "uat-pictures" || !strings.Contains(env("B2_BUCKET"), "uat") || !strings.Contains(env("B2_ENDPOINT"), ".r2.cloudflarestorage.com") {
		t.Fatal("UAT R2 only")
	}
	b, e := blob.NewB2(blob.B2Config{Endpoint: env("B2_ENDPOINT"), Bucket: env("B2_BUCKET"), Region: env("B2_REGION"), KeyID: env("B2_KEY_ID"), AppKey: env("B2_APP_KEY"), UsePathStyle: env("B2_FORCE_PATH_STYLE") == "true"})
	if e != nil {
		t.Fatal("bucket config")
	}
	return b
}

func trialInput(name string) []byte {
	data, e := os.ReadFile(name)
	if e != nil {
		panic(e)
	}
	return data
}

// ru_maxrss can include the parent's pre-exec footprint. VmHWM is for
// this executable alone. Sample the child until its address space exits.
func trialPeak(pid int) float64 {
	data, _ := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	for line := range strings.SplitSeq(string(data), "\n") {
		if strings.HasPrefix(line, "VmHWM:") {
			kb, _ := strconv.Atoi(strings.Fields(line)[1])
			return float64(kb) / 1024
		}
	}
	return 0
}

func trialWait(cmd *exec.Cmd) (float64, error) {
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	ticks := time.NewTicker(10 * time.Millisecond)
	defer ticks.Stop()
	var peak float64
	for {
		select {
		case err := <-done:
			return peak, err
		case <-ticks.C:
			peak = max(peak, trialPeak(cmd.Process.Pid))
		}
	}
}

// This loopback bridge lives outside the measured gateway. Substitute
// the matching fixture update for Rust's JSON-to-Yjs conversion.
func trialDraw(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Images map[string][]byte
		Small  bool
		Board  json.RawMessage
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil {
		http.Error(w, "payload", 400)
		return
	}
	n := strconv.Itoa(len(req.Images))
	if !bytes.Equal(req.Board, trialInput(n+".json")) {
		http.Error(w, "fixture", 400)
		return
	}
	var in bytes.Buffer
	put := func(p []byte) { binary.Write(&in, binary.LittleEndian, uint32(len(p))); in.Write(p) }
	put(trialInput(n + ".bin"))
	binary.Write(&in, binary.LittleEndian, uint32(len(req.Images)))
	for id, p := range req.Images {
		put([]byte(id))
		put(p)
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/local/bin/capy-collaboration", "picture")
	small := "0"
	if req.Small {
		small = "1"
	}
	cmd.Env = []string{"CAPY_PICTURE_FONTS=/usr/local/share/capy/fonts", "CAPY_PICTURE_MEMORY_LIMIT=104857600", "CAPY_PICTURE_SMALL=" + small}
	cmd.Stdin = &in
	start := time.Now()
	var buf bytes.Buffer
	cmd.Stdout = &buf
	rss, e := trialWait(cmd)
	out := buf.Bytes()
	elapsed := time.Since(start)
	if e != nil || rss == 0 || len(out) < 21 || out[0] != 'P' || string(out[17:21]) != "WEBP" {
		fmt.Printf("failure,%s,%s,%v,%v,%.90q\n", n, small, e, ctx.Err(), out)
		http.Error(w, "child", 500)
		return
	}
	cpu := cmd.ProcessState.UserTime() + cmd.ProcessState.SystemTime()

	fmt.Printf("draw,%s,%s,%.2f,%.2f,%.2f,%x\n", n, small, elapsed.Seconds()*1000, cpu.Seconds()*1000, rss, sha256.Sum256(out[9:]))
	json.NewEncoder(w).Encode(store.QuestionBoard{Picture: out[9:]})
}

func TestPictureTrial(t *testing.T) {
	b := trialBucket(t)
	prefix := "bench/picture-trial/" + rand.Text() + "/"
	fmt.Println("temporary", prefix)
	var keys []string
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		// Individual deletion is also supported on R2 installations without multi-delete.
		for _, key := range keys {
			if b.Delete(ctx, key) != nil {
				t.Error("cleanup", key)
			}
		}
		for _, key := range keys {
			if _, e := b.Head(ctx, key); e != blob.ErrNotFound {
				t.Error("verify deletion", key)
			}
		}
		fmt.Println("cleanup checked", len(keys))
	}()
	bridge := httptest.NewServer(http.HandlerFunc(trialDraw))
	defer bridge.Close()
	for _, n := range []string{"10", "16"} {
		png := trialInput(n + ".png")
		count, _ := strconv.Atoi(n)
		for i := 0; i < 2*count; i++ {
			key := fmt.Sprintf("%s%s/%d/p%d", prefix, n, i/count, i%count)
			keys = append(keys, key)
			if _, e := b.PutObjectOnce(t.Context(), key, bytes.NewReader(png), "image/png", "no-store"); e != nil {
				t.Fatal("fixture PUT failed")
			}
		}
		for _, workers := range []string{"1", "2"} {
			fmt.Printf("run,%s,%s\n", n, workers)
			cmd := exec.Command(os.Args[0], "-test.run=^TestPictureGateway$", "-test.v")
			cmd.Env = append(os.Environ(), "COUNT="+n, "USERS="+workers, "PREFIX="+prefix+n+"/", "BRIDGE="+bridge.URL)
			cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
			if e := cmd.Run(); e != nil {
				t.Error(e)
			}
		}
	}
}

type trialUser int
type trialStore struct {
	*store.Store
	preview store.CanvasPreview
	assets  [2]map[string]store.EditorAsset
	draws   atomic.Int32
}

func (s *trialStore) ReadCanvasPreview(context.Context, string, string, [2]int64) (store.CanvasPreview, error) {
	return s.preview, nil
}
func (s *trialStore) EditorAssetsByID(ctx context.Context, ids []string) (map[string]store.EditorAsset, error) {
	return s.assets[ctx.Value(trialUser(0)).(int)], nil
}
func (s *trialStore) DrawCanvasPreview(ctx context.Context, board json.RawMessage, files map[string][]byte, small bool) ([]byte, error) {
	s.draws.Add(1)
	return s.Store.DrawCanvasPreview(ctx, board, files, small)
}

type trialSource struct {
	*blob.B2
	gets atomic.Int32
}

func (s *trialSource) Open(ctx context.Context, path string) (io.ReadCloser, error) {
	s.gets.Add(1)
	return s.B2.Open(ctx, path)
}

type trialPictures struct {
	*boardpictures.Pictures
	read [2]time.Duration
}

func (p *trialPictures) Files(ctx context.Context, ids map[string]string) (map[string][]byte, error) {
	start := time.Now()
	files, err := p.Pictures.Files(ctx, ids)
	p.read[ctx.Value(trialUser(0)).(int)] = time.Since(start)
	return files, err
}

func TestPictureGateway(t *testing.T) {
	src := &trialSource{B2: trialBucket(t)}
	n, users := os.Getenv("COUNT"), os.Getenv("USERS")
	count, _ := strconv.Atoi(n)
	workers, _ := strconv.Atoi(users)
	s := &trialStore{Store: store.NewWithPool(nil), preview: store.CanvasPreview{Board: trialInput(n + ".json"), Version: "v"}}
	s.ConfigureCollaboration(os.Getenv("BRIDGE"), "trial")
	size := int64(len(trialInput(n + ".png")))
	var keys []string
	for u := range workers {
		s.assets[u] = map[string]store.EditorAsset{}
		for i := range count {
			id := "p" + strconv.Itoa(i)
			path := os.Getenv("PREFIX") + strconv.Itoa(u) + "/" + id
			keys = append(keys, path)
			s.assets[u][id] = store.EditorAsset{ID: id, MaterialID: strconv.Itoa(u), ObjectPath: path, Purpose: "image", Status: "ready", SizeBytes: size}
			if u == 0 {
				s.preview.Images = append(s.preview.Images, id)
			}
		}
	}
	disk, e := assetcache.Open(t.TempDir(), 64<<20, src)
	if e != nil {
		t.Fatal(e)
	}
	pics := &trialPictures{Pictures: boardpictures.New(s, src, disk)}
	gateway := tools{store: s, pictures: pics, previews: previewPool{slots: make(chan struct{}, 2)}}
	var first [2][32]byte
	for round := range 3 {
		disk.Drop(keys...)
		small := round == 1
		for _, stage := range []string{"cold", "disk", "hit", "hit", "hit"} {
			if stage != "hit" {
				gateway.previews.recent = nil
			}

			var a, b runtime.MemStats
			runtime.ReadMemStats(&a)
			var wg sync.WaitGroup
			for u := range workers {
				wg.Go(func() {
					ctx := context.WithValue(t.Context(), trialUser(0), u)
					c := &call{userID: strconv.Itoa(u)}
					start := time.Now()
					_, err := gateway.previewCanvas(ctx, c, c.userID, previewRequest{small: small})
					elapsed := time.Since(start)
					if err != nil || len(c.content) != 1 {
						t.Error("preview failed", n, users, round, stage, u)
						return
					}
					hash := sha256.Sum256(c.content[0].(*mcp.ImageContent).Data)
					if stage == "cold" {
						first[u] = hash
					} else if hash != first[u] {
						t.Error("different WebP")
					}
					fmt.Printf("request,%s,%s,%d,%s,%d,%.2f,%.2f\n", n, users, round, stage, u, pics.read[u].Seconds()*1000, elapsed.Seconds()*1000)
				})
			}
			wg.Wait()
			runtime.ReadMemStats(&b)

			gets, draws := int(src.gets.Swap(0)), int(s.draws.Swap(0))
			fmt.Printf("group,%s,%s,%d,%s,%d,%d,%.2f,%.2f\n", n, users, round, stage, gets, draws, float64(b.TotalAlloc-a.TotalAlloc)/(1<<20), trialPeak(os.Getpid()))
			if (stage == "cold" && gets != count*workers) || (stage != "cold" && gets != 0) || (stage == "hit" && draws != 0) || (stage != "hit" && draws != workers) {
				t.Error("unexpected GET or draw count")
			}
		}
	}
}
