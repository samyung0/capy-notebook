// Package pipeline is a thin HTTP client for the Python retrieval/generate
// service. The gateway calls it synchronously for chat and generate. A failed
// handshake is returned to the caller; it must not invent a local answer.
package pipeline

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/obs"
)

const SecretHeader = "X-Pipeline-Secret"

// SyncTimeout bounds a PostRaw call: a model call's 60 s wait in its model's
// line (Epo 2026-11-04), so that its provider_busy answer arrives, plus the
// 30 s this budget was before.
const SyncTimeout = 90 * time.Second

type Client struct {
	base   string
	secret string
	hc     *http.Client
}

func New(base, secret string) *Client {
	return &Client{
		base:   strings.TrimRight(base, "/"),
		secret: secret,
		hc:     &http.Client{Timeout: SyncTimeout},
	}
}

// Error is a non-2xx pipeline response. Body is the raw JSON, if any.
type Error struct {
	Path    string
	Status  int
	Body    []byte
	EventID string
}

func (e *Error) SentryEventID() string { return e.EventID }

func (e *Error) Error() string {
	if e == nil {
		return "pipeline error"
	}
	return fmt.Sprintf("pipeline %s: %s", e.Path, http.StatusText(e.Status))
}

type ErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	// RetryAfterSeconds accompanies provider_busy: how long the pipeline's
	// own retry budget wants the caller to wait before trying again.
	RetryAfterSeconds int `json:"retryAfterSeconds"`
}

func (e *Error) Decode() ErrorBody {
	if e == nil || len(e.Body) == 0 {
		return ErrorBody{}
	}
	var raw map[string]any
	if json.Unmarshal(e.Body, &raw) != nil {
		return ErrorBody{}
	}
	if body := errorBodyFrom(raw); body.Code != "" {
		return body
	}
	if detail, ok := raw["detail"].(map[string]any); ok {
		return errorBodyFrom(detail)
	}
	return ErrorBody{}
}

func errorBodyFrom(raw map[string]any) ErrorBody {
	code, _ := raw["code"].(string)
	message, _ := raw["message"].(string)
	seconds, _ := raw["retryAfterSeconds"].(float64)
	return ErrorBody{Code: code, Message: message, RetryAfterSeconds: int(seconds)}
}

func (c *Client) applyHeaders(req *http.Request) {
	req.Header.Set("Content-Type", "application/json")
	c.applySecret(req)
}

func (c *Client) applySecret(req *http.Request) {
	if c.secret != "" {
		req.Header.Set(SecretHeader, c.secret)
	}
}

// PostStream posts body as JSON and returns the live response body for the
// caller to stream. The caller MUST Close the returned ReadCloser. Unlike
// PostRaw this uses a client without a read timeout so long token streams aren't
// cut off; cancellation is driven by ctx. The request's JSON, tens of MB for a
// Make a quiz run, is let go once the answer starts.
func (c *Client) PostStream(ctx context.Context, path string, body any) (io.ReadCloser, error) {
	buf, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	sent := &sentBody{buf: buf}
	defer sent.release()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+path, sent.reader())
	if err != nil {
		return nil, err
	}
	req.ContentLength = int64(len(buf))
	req.GetBody = func() (io.ReadCloser, error) { return sent.reader(), nil }
	c.applyHeaders(req)
	req.Header.Set("Accept", "text/event-stream")
	obs.Inject(ctx, req)
	res, err := c.streamHC().Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 300 {
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		return nil, &Error{Path: path, Status: res.StatusCode, Body: body, EventID: obs.ValidEventID(res.Header.Get(obs.ErrorEventHeader))}
	}
	return res.Body, nil
}

// sentBody is a request's bytes. net/http holds the request until its answer's
// body is closed, so a reader finds its bytes here, where release drops them.
type sentBody struct {
	mu  sync.Mutex
	buf []byte
}

func (b *sentBody) release() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf = nil
}

func (b *sentBody) reader() io.ReadCloser { return &sentBodyReader{body: b} }

type sentBodyReader struct {
	body *sentBody
	at   int
}

func (r *sentBodyReader) Read(p []byte) (int, error) {
	r.body.mu.Lock()
	defer r.body.mu.Unlock()
	if r.at >= len(r.body.buf) {
		return 0, io.EOF
	}
	n := copy(p, r.body.buf[r.at:])
	r.at += n
	return n, nil
}

func (r *sentBodyReader) Close() error { return nil }

// streamHC returns a client with no overall timeout (streaming responses can run
// far longer than the 90s sync budget); the request context governs its life.
func (c *Client) streamHC() *http.Client { return &http.Client{} }

// PostRaw posts body as JSON and returns the raw JSON response.
func (c *Client) PostRaw(ctx context.Context, path string, body any) (json.RawMessage, error) {
	return c.postRaw(ctx, c.hc, path, body)
}

// PostRawUntil is PostRaw for a call that outlasts the client's timeout: ctx's
// deadline alone bounds it.
func (c *Client) PostRawUntil(ctx context.Context, path string, body any) (json.RawMessage, error) {
	return c.postRaw(ctx, c.streamHC(), path, body)
}

func (c *Client) postRaw(ctx context.Context, hc *http.Client, path string, body any) (json.RawMessage, error) {
	buf, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+path, bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	c.applyHeaders(req)
	obs.Inject(ctx, req)
	res, err := hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 300 {
		return nil, &Error{Path: path, Status: res.StatusCode, Body: data, EventID: obs.ValidEventID(res.Header.Get(obs.ErrorEventHeader))}
	}
	return data, nil
}
