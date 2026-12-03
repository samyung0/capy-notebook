package httpapi_test

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/httpapi"
	"github.com/samyung0/capy-notebook/server/internal/store"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

// shortTimeouts serves h with the API server's settings, its read and write
// timeouts cut to 300 ms so a test can outlast them.
func shortTimeouts(t *testing.T, h http.Handler) *httptest.Server {
	t.Helper()
	server := httptest.NewUnstartedServer(h)
	configured := httpapi.NewServer("", h)
	if configured.ReadTimeout <= 0 || configured.WriteTimeout <= 0 || configured.IdleTimeout <= 0 {
		t.Fatalf("API server timeouts read %v write %v idle %v, want all set",
			configured.ReadTimeout, configured.WriteTimeout, configured.IdleTimeout)
	}
	server.Config.ReadTimeout, server.Config.WriteTimeout = 300*time.Millisecond, 300*time.Millisecond
	server.Start()
	t.Cleanup(server.Close)
	return server
}

// TestEventStreamOutlivesServerTimeouts (security regression: rate-limit
// audit L3). The API server has read and write timeouts, and /api/stream
// extends its own deadlines: an event published after both have passed still
// arrives.
func TestEventStreamOutlivesServerTimeouts(t *testing.T) {
	redisURL := os.Getenv("CAPY_GO_TEST_REDIS_URL")
	if redisURL == "" {
		t.Skip("no disposable Redis; run `pnpm test:go` from the repository root")
	}
	opt, err := redis.ParseURL(redisURL)
	if err != nil {
		t.Fatal(err)
	}
	rdb := redis.NewClient(opt)
	t.Cleanup(func() { _ = rdb.Close() })
	ctx := context.Background()
	st, err := store.New(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	const userID = "u_long_stream"
	if _, err := st.Pool().Exec(ctx, `INSERT INTO users (id, name, email) VALUES ($1, 'Long', 'long-stream@example.test')
		ON CONFLICT (id) DO NOTHING`, userID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM users WHERE id=$1`, userID) })
	server := shortTimeouts(t, httpapi.New(st, blob.NewMemory(), nil, rdb, "docling",
		httpapi.Config{AuthDisabled: true, DevUserID: userID}))
	res, err := http.Get(server.URL + "/api/stream")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = res.Body.Close() })
	lines := make(chan string, 64)
	go func() {
		scanner := bufio.NewScanner(res.Body)
		for scanner.Scan() {
			lines <- scanner.Text()
		}
		close(lines)
	}()
	expect := func(want string) {
		t.Helper()
		deadline := time.After(5 * time.Second)
		for {
			select {
			case line, ok := <-lines:
				if !ok {
					t.Fatalf("stream ended before %q", want)
				}
				if strings.Contains(line, want) {
					return
				}
			case <-deadline:
				t.Fatalf("no line containing %q", want)
			}
		}
	}
	expect(": connected")
	time.Sleep(900 * time.Millisecond)
	rdb.Publish(ctx, "notif:"+userID, `{"type":"created"}`)
	expect(`data: {"type":"created"}`)
}
