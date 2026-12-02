package httpapi_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// uploadSource lands a file the way a browser upload does: reserve an upload
// session, then finalize it (no ingest job unless the format needs one).
func uploadSource(ctx context.Context, st *store.Store, wsID, actorID, name string, size int64, blobPath string) (store.File, error) {
	id := fmt.Sprintf("up_%d", time.Now().UnixNano())
	if _, err := st.CreateUploadSession(ctx, store.NewUploadSession{
		ID: id, WorkspaceID: wsID, CreatedBy: actorID,
		ObjectPath: blobPath, FinalPath: blobPath,
		Name: name, Kind: sourceupload.KindFromName(name),
		ContentType: "application/octet-stream", DeclaredSize: size,
		ParseMode: sourceupload.ParseModeNone, ExpiresAt: time.Now().Add(time.Hour),
	}); err != nil {
		return store.File{}, err
	}
	return st.FinalizeUploadSession(ctx, actorID, id, "etag-"+id, "", "")
}

// countedBody is a request body that counts the bytes the handler read.
type countedBody struct {
	r    io.Reader
	read int64
}

func (c *countedBody) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.read += int64(n)
	return n, err
}

// uploadStartJSON is a create call's answer.
type uploadStartJSON struct {
	UploadID string            `json:"uploadId"`
	URL      string            `json:"url"`
	Method   string            `json:"method"`
	Headers  map[string]string `json:"headers"`
	File     *struct {
		ID string `json:"id"`
	} `json:"file"`
}

// sendJSON sends body as JSON to path as userID.
func sendJSON(t *testing.T, h http.Handler, method, path, userID string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader = http.NoBody
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(auth.HeaderE2EUserID, userID)
	req.Header.Set(auth.HeaderE2ESecret, "e2e-test-secret")
	rec := httptest.NewRecorder()
	h.ServeHTTP(deadlineRecorder{rec}, req)
	return rec
}

// deadlineRecorder takes the read deadline a create call sets on its body as
// the server's connection does.
type deadlineRecorder struct{ *httptest.ResponseRecorder }

func (deadlineRecorder) SetReadDeadline(time.Time) error { return nil }

func (deadlineRecorder) SetWriteDeadline(time.Time) error { return nil }

// createUpload opens an upload of meta on the create route at path.
func createUpload(t *testing.T, h http.Handler, path, userID string, meta map[string]any) (*httptest.ResponseRecorder, uploadStartJSON) {
	t.Helper()
	rec := sendJSON(t, h, http.MethodPost, path, userID, meta)
	var start uploadStartJSON
	if rec.Code == http.StatusCreated || rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &start); err != nil {
			t.Fatal(err)
		}
	}
	return rec, start
}

// putUpload sends body to an upload's presigned link with contentType, as
// the browser does: the served memory store takes it through h.
func putUpload(t *testing.T, h http.Handler, start uploadStartJSON, contentType string, body []byte) {
	t.Helper()
	if start.Method != http.MethodPut || !strings.HasPrefix(start.URL, blob.ServedPath) {
		t.Fatalf("upload link %s %q, want a PUT to the served store", start.Method, start.URL)
	}
	req := httptest.NewRequest(http.MethodPut, start.URL, bytes.NewReader(body))
	req.Header.Set("Content-Type", contentType)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT %s: %d %s", start.URL, rec.Code, rec.Body.String())
	}
}

// putMemory writes body to an upload's pending key in mem directly, for a
// handler whose store is not served (or is wrapped).
func putMemory(t *testing.T, mem *blob.Memory, start uploadStartJSON, contentType string, body []byte) {
	t.Helper()
	key := strings.TrimPrefix(strings.TrimPrefix(start.URL, "memory-put://"), blob.ServedPath)
	if key == start.URL || !strings.HasPrefix(key, "incoming/") {
		t.Fatalf("upload link %q names no pending key", start.URL)
	}
	if _, err := mem.PutObjectOnce(context.Background(), key, bytes.NewReader(body), contentType, ""); err != nil {
		t.Fatal(err)
	}
}

// completeUpload completes the upload uploadID opened on the create route at
// path.
func completeUpload(t *testing.T, h http.Handler, path, userID, uploadID string) *httptest.ResponseRecorder {
	t.Helper()
	return sendJSON(t, h, http.MethodPost, path+"/"+uploadID+"/complete", userID, nil)
}

// postUpload uploads body as the browser does: it opens the upload, whose
// refusal it returns, sends the bytes with partType to its link and returns
// the complete's answer. The handler's store must be a served memory store.
func postUpload(t *testing.T, h http.Handler, path, userID string, meta map[string]any, partType string, body []byte) *httptest.ResponseRecorder {
	t.Helper()
	rec, start := createUpload(t, h, path, userID, meta)
	if rec.Code != http.StatusCreated {
		return rec
	}
	putUpload(t, h, start, partType, body)
	return completeUpload(t, h, path, userID, start.UploadID)
}

// testPNG is a 1x1 PNG's signature and header padded to size bytes: what
// the gateway's header check reads (imagecheck), with no pixels behind it.
func testPNG(size int) []byte {
	png := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00")
	png = binary.BigEndian.AppendUint32(png, crc32.ChecksumIEEE(png[12:]))
	return append(png, make([]byte, max(0, size-len(png)))...)
}

// sourceMeta is a source upload's metadata in a batch of its own.
func sourceMeta(name, contentType string, size int) map[string]any {
	return map[string]any{
		"name": name, "parseMode": "none", "sizeBytes": size, "contentType": contentType,
		"batchId": fmt.Sprintf("sb_%d", time.Now().UnixNano()), "batchTotal": 1,
	}
}
