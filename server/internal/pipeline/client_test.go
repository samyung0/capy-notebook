package pipeline

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
)

func TestPostRawSuccess(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Errorf("method = %s, want POST", r.Method)
		}
		if ct := r.Header.Get("Content-Type"); ct != "application/json" {
			t.Errorf("content-type = %q, want application/json", ct)
		}
		if got := r.Header.Get(SecretHeader); got != "s3cret" {
			t.Errorf("secret = %q, want s3cret", got)
		}
		// Echo the body back so we can assert it was marshalled.
		body, _ := io.ReadAll(r.Body)
		var in map[string]any
		if err := json.Unmarshal(body, &in); err != nil {
			t.Errorf("server got invalid JSON: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	c := New(srv.URL+"/", "s3cret") // trailing slash should be trimmed
	raw, err := c.PostRaw(context.Background(), "/retrieve", map[string]any{"query": "atp", "k": 5})
	if err != nil {
		t.Fatalf("PostRaw: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("response not JSON: %v", err)
	}
	if out["ok"] != true {
		t.Errorf("unexpected response: %v", out)
	}
}

func TestErrorDecode(t *testing.T) {
	direct := &Error{Body: []byte(`{"code":"provider_busy","message":"nope"}`)}
	if got := direct.Decode(); got.Code != "provider_busy" || got.Message != "nope" {
		t.Fatalf("direct: %#v", got)
	}
	wrapped := &Error{Body: []byte(`{"detail":{"code":"context_too_large","message":"check"}}`)}
	if got := wrapped.Decode(); got.Code != "context_too_large" || got.Message != "check" {
		t.Fatalf("wrapped: %#v", got)
	}
}

func TestPostRawErrorStatus(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	defer srv.Close()

	c := New(srv.URL, "")
	if _, err := c.PostRaw(context.Background(), "/error", map[string]any{}); err == nil {
		t.Errorf("expected error on 500 response")
	}
}

func TestPostRawUnmarshalableBody(t *testing.T) {
	c := New("http://localhost:0", "")
	// channels can't be marshalled to JSON → error before any network call.
	if _, err := c.PostRaw(context.Background(), "/x", make(chan int)); err == nil {
		t.Errorf("expected marshal error")
	}
}

func TestPostRawConnRefused(t *testing.T) {
	// Nothing listening → transport error surfaces.
	c := New("http://127.0.0.1:1", "")
	if _, err := c.PostRaw(context.Background(), "/x", map[string]any{"a": 1}); err == nil {
		t.Errorf("expected connection error")
	}
}

// net/http keeps a request until its answer's body is closed: a stream that
// runs on for minutes keeps none of the JSON it was asked with.
func TestPostStreamLetsItsRequestGo(t *testing.T) {
	const size = 32 << 20
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if n, _ := io.Copy(io.Discard, r.Body); n != r.ContentLength || n < size {
			t.Errorf("read %d bytes of %d", n, r.ContentLength)
		}
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer srv.Close()
	held := func() int64 {
		var m runtime.MemStats
		// encoding/json pools its buffer, which goes on the second.
		runtime.GC()
		runtime.GC()
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc)
	}
	before := held()
	stream, err := New(srv.URL, "").PostStream(context.Background(), "/extract",
		map[string]string{"image": strings.Repeat("A", size)})
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	if grown := held() - before; grown > size/4 {
		t.Errorf("an open stream holds %d MiB", grown>>20)
	}
}
