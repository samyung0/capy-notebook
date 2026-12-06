package httpapi_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/httpapi"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// uploadWorkspace is a workspace of u_owner's own for the uploads a test
// lands, removed with its files after the test.
func uploadWorkspace(t *testing.T, th thumbnailHarness) string {
	t.Helper()
	return userWorkspace(t, th, "u_owner")
}

// userWorkspace is uploadWorkspace for user.
func userWorkspace(t *testing.T, th thumbnailHarness, user string) string {
	t.Helper()
	ctx := context.Background()
	ws, err := th.st.CreateWorkspace(ctx, user, store.WorkspaceCreate{Name: "Upload SHA", Tags: []store.TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		pool := th.st.Pool()
		_, _ = pool.Exec(ctx, `DELETE FROM files WHERE workspace_id=$1`, ws.ID)
		_, _ = pool.Exec(ctx, `DELETE FROM upload_sessions WHERE workspace_id=$1`, ws.ID)
		_, _ = pool.Exec(ctx, `DELETE FROM workspaces WHERE id=$1`, ws.ID)
	})
	return ws.ID
}

func sourceUploads(ws string) string { return "/api/workspaces/" + ws + "/sources/uploads" }

func fileSourceSHA(t *testing.T, th thumbnailHarness, fileID string) string {
	t.Helper()
	var sha *string
	if err := th.st.Pool().QueryRow(context.Background(),
		`SELECT source_sha256 FROM files WHERE id=$1`, fileID).Scan(&sha); err != nil {
		t.Fatal(err)
	}
	if sha == nil {
		return ""
	}
	return *sha
}

// leftovers is what refused uploads into ws left behind: sessions not
// released (still holding a reservation) and objects the reaper will not
// collect (not queued in pending_blob_deletions) and that no file or asset
// row holds.
func leftovers(t *testing.T, th thumbnailHarness, bucket blob.Store, ws string) (held int, keys []string) {
	t.Helper()
	ctx := context.Background()
	if err := th.st.Pool().QueryRow(ctx, `SELECT count(*) FROM upload_sessions
		WHERE workspace_id=$1 AND status<>'expired'`, ws).Scan(&held); err != nil {
		t.Fatal(err)
	}
	listing, err := bucket.ListObjects(ctx, "", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, object := range listing.Keys {
		var queued bool
		if err := th.st.Pool().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pending_blob_deletions
			WHERE object_path=$1) OR EXISTS (SELECT 1 FROM blobs WHERE object_path=$1)`, object.Key).Scan(&queued); err != nil {
			t.Fatal(err)
		}
		if !queued {
			keys = append(keys, object.Key)
		}
	}
	return held, keys
}

// sourceCap is the per-file cap of u_owner's plan, from the upload policy.
func sourceCap(t *testing.T, th thumbnailHarness) int {
	t.Helper()
	policy := doReq(t, th.h, http.MethodGet, "/api/source-upload-policy", "u_owner", nil)
	expectStatus(t, policy, http.StatusOK, "upload policy")
	var limits struct {
		MaxBytes int `json:"maxBytes"`
	}
	if err := json.Unmarshal(policy.Body.Bytes(), &limits); err != nil || limits.MaxBytes <= 0 {
		t.Fatalf("policy maxBytes %d: %v", limits.MaxBytes, err)
	}
	return limits.MaxBytes
}

// uploadNote is a note of u_owner's in ws, for editor-asset uploads.
func uploadNote(t *testing.T, th thumbnailHarness, ws string) string {
	t.Helper()
	note, err := th.st.CreateMaterial(context.Background(), store.Material{CreatedBy: "u_owner", WorkspaceID: ws,
		Kind: "note", Title: "Figures", Content: noteTestContent(t, "")})
	if err != nil {
		t.Fatal(err)
	}
	cleanupMaterial(t, th.st, note.ID)
	return note.ID
}

// A complete records the SHA-256 of what it reads back (Epo 2026-12-02): an
// Office file, a text file and an image, whose checks read their bytes; a
// PDF and a file of no known kind are not read, and ingest records theirs as
// for drive imports. Every upload lands under a 128-bit blob key that keeps
// only a plain extension, leaving nothing under incoming/; an Office file's
// first links answer names its SHA (Epo 2026-10-17).
func TestSourceUploadRecordsTheSHA256OfWhatCompleteReads(t *testing.T) {
	bucket := blob.NewServedMemory()
	th := openThumbnailHarnessWith(t, bucket)
	ws := uploadWorkspace(t, th)
	for _, tc := range []struct {
		name, ext, contentType string
		body                   []byte
		read                   bool
	}{
		{"plan.docx", ".docx", "application/octet-stream", docxHolding(t, "word/media/image1.png", pngSized(10, 10)), true},
		{"notes.md", ".md", "text/markdown", []byte("# Notes"), true},
		{"photo.png", ".png", "image/png", testPNG(64), true},
		{"Notes.PDF", ".pdf", "application/pdf", []byte("%PDF-1.7 stand-in"), false},
		{"odd.p df", "", "application/octet-stream", []byte("no plain extension"), false},
	} {
		rec := postUpload(t, th.h, sourceUploads(ws), "u_owner",
			sourceMeta(tc.name, tc.contentType, len(tc.body)), tc.contentType, tc.body)
		expectStatus(t, rec, http.StatusCreated, "upload "+tc.name)
		var file struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &file); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(tc.body)
		want := ""
		if tc.read {
			want = hex.EncodeToString(sum[:])
		}
		if got := fileSourceSHA(t, th, file.ID); got != want {
			t.Fatalf("%s source_sha256 = %q, want %q", tc.name, got, want)
		}
		var key string
		if err := th.st.Pool().QueryRow(context.Background(),
			`SELECT blob_path FROM files WHERE id=$1`, file.ID).Scan(&key); err != nil {
			t.Fatal(err)
		}
		if !regexp.MustCompile(`^sources/blob_[0-9a-f]{32}` + regexp.QuoteMeta(tc.ext) + `$`).MatchString(key) {
			t.Fatalf("%s key = %q, want a 128-bit blob id and extension %q", tc.name, key, tc.ext)
		}
		if got, contentType, ok := bucket.Object(key); !ok || !bytes.Equal(got, tc.body) || contentType != tc.contentType {
			t.Fatalf("%s object = %q %q %v", tc.name, got, contentType, ok)
		}
		if tc.ext != ".docx" {
			continue
		}
		read := doReq(t, th.h, http.MethodGet, "/api/files/"+file.ID+"/links", "u_owner", nil)
		expectStatus(t, read, http.StatusOK, "links")
		var links struct {
			SourceSHA256 string `json:"sourceSHA256"`
		}
		if err := json.Unmarshal(read.Body.Bytes(), &links); err != nil {
			t.Fatal(err)
		}
		if links.SourceSHA256 != want {
			t.Fatalf("first links name %q, want %q", links.SourceSHA256, want)
		}
	}
	pending, err := bucket.ListObjects(context.Background(), "incoming/", "", 0)
	if err != nil || len(pending.Keys) != 0 {
		t.Fatalf("completed uploads left %v under incoming/ (%v)", pending.Keys, err)
	}
}

// An object of another type than its metadata names, or of another size, is
// refused at the complete; a body declared past the uploader's per-file cap
// is refused at the create, before anything is reserved or signed. A refused
// complete releases the reservation and queues the object for the reaper,
// and nothing is held (security regression: human backend-storage-quota
// 2026-12-02 direct uploads).
func TestSourceUploadRefusesAnObjectItDidNotDeclare(t *testing.T) {
	bucket := blob.NewServedMemory()
	th := openThumbnailHarnessWith(t, bucket)
	ws := uploadWorkspace(t, th)
	body := []byte("%PDF-1.7")
	for what, put := range map[string]struct {
		contentType string
		body        []byte
	}{
		"another type":   {"text/html", body},
		"a longer body":  {"application/pdf", append(body, 'x')},
		"a shorter body": {"application/pdf", body[:4]},
	} {
		rec := postUpload(t, th.h, sourceUploads(ws), "u_owner",
			sourceMeta("notes.pdf", "application/pdf", len(body)), put.contentType, put.body)
		expectStatus(t, rec, http.StatusBadRequest, "an upload of "+what)
	}
	over := sourceCap(t, th) + 1
	rec, _ := createUpload(t, th.h, sourceUploads(ws), "u_owner", sourceMeta("big.pdf", "application/pdf", over))
	expectStatus(t, rec, http.StatusBadRequest, "an upload declared over the cap")
	if held, keys := leftovers(t, th, bucket, ws); held != 0 || len(keys) != 0 {
		t.Fatalf("refused uploads left %d held sessions and objects %q", held, keys)
	}
	var queued int
	if err := th.st.Pool().QueryRow(context.Background(), `SELECT count(*) FROM pending_blob_deletions
		WHERE object_path LIKE 'incoming/%' AND not_before > now() + interval '23 hours'`).Scan(&queued); err != nil {
		t.Fatal(err)
	}
	if queued < 3 {
		t.Fatalf("%d refused objects queued with the 24 h grace, want 3", queued)
	}
}

// stallingBucket lands what the browser PUTs, then holds a complete's HEAD
// until its context ends, as a bucket whose answer never comes does; past 5 s
// it answers, so a missing bound fails the test instead of hanging it.
type stallingBucket struct {
	*blob.Memory
	stall bool
}

func (b *stallingBucket) Head(ctx context.Context, key string) (blob.ObjectInfo, error) {
	if !b.stall {
		return b.Memory.Head(ctx, key)
	}
	select {
	case <-ctx.Done():
		return blob.ObjectInfo{}, ctx.Err()
	case <-time.After(5 * time.Second):
		return b.Memory.Head(ctx, key)
	}
}

// uploadThrough opens an upload on a handler whose store is not served,
// writes its bytes straight to mem and completes it.
func uploadThrough(t *testing.T, h http.Handler, mem *blob.Memory, path string, meta map[string]any, contentType string, body []byte) *httptest.ResponseRecorder {
	t.Helper()
	rec, start := createUpload(t, h, path, "u_owner", meta)
	if rec.Code != http.StatusCreated {
		return rec
	}
	putMemory(t, mem, start, contentType, body)
	return completeUpload(t, h, path, "u_owner", start.UploadID)
}

// A bucket call that stalls past its bound (Epo 2026-10-21) fails the complete
// within the bound with the generic 5xx: the reservation is released and the
// object queued for the reaper; the user's next upload goes through.
func TestSourceUploadStalledBucketLeavesNothing(t *testing.T) {
	httpapi.SetUploadBucketBound(t, 100*time.Millisecond)
	bucket := &stallingBucket{Memory: blob.NewMemory(), stall: true}
	th := openThumbnailHarnessWith(t, bucket)
	ws := uploadWorkspace(t, th)
	body := docxHolding(t, "word/media/image1.png", pngSized(10, 10))
	meta := sourceMeta("plan.docx", "application/octet-stream", len(body))
	start := time.Now()
	rec := uploadThrough(t, th.h, bucket.Memory, sourceUploads(ws), meta, "application/octet-stream", body)
	expectStatus(t, rec, http.StatusInternalServerError, "an upload whose bucket stalls")
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("the stalled upload answered after %v", took)
	}
	if held, keys := leftovers(t, th, bucket.Memory, ws); held != 0 || len(keys) != 0 {
		t.Fatalf("the stalled upload left %d held sessions and objects %q", held, keys)
	}
	bucket.stall = false
	rec = uploadThrough(t, th.h, bucket.Memory, sourceUploads(ws),
		sourceMeta("plan.docx", "application/octet-stream", len(body)), "application/octet-stream", body)
	expectStatus(t, rec, http.StatusCreated, "the next upload")
}

// Editor assets follow the same rules (Epo 2026-12-02): the payer's cap at
// the create, the object's type and its bytes' signature at the complete,
// and the bucket's bound; a refusal leaves no pending asset and no object the
// reaper will not collect.
func TestEditorAssetUploadFollowsTheUploadRules(t *testing.T) {
	httpapi.SetUploadBucketBound(t, 100*time.Millisecond)
	bucket := &stallingBucket{Memory: blob.NewMemory()}
	th := openThumbnailHarnessWith(t, bucket)
	ws := uploadWorkspace(t, th)
	ctx := context.Background()
	note := uploadNote(t, th, ws)
	material := doReq(t, th.h, http.MethodGet, "/api/materials/"+note, "u_owner", nil)
	expectStatus(t, material, http.StatusOK, "material")
	var limits struct {
		ImageMaxBytes int `json:"imageMaxBytes"`
	}
	if err := json.Unmarshal(material.Body.Bytes(), &limits); err != nil || limits.ImageMaxBytes <= 0 {
		t.Fatalf("material imageMaxBytes %d: %v", limits.ImageMaxBytes, err)
	}
	path := "/api/materials/" + note + "/editor-assets/uploads"
	meta := func(size int) map[string]any {
		return map[string]any{"name": "figure.png", "purpose": "image", "sizeBytes": size, "contentType": "image/png"}
	}
	png := testPNG(108)
	notPNG := bytes.Repeat([]byte{7}, len(png))
	for _, tc := range []struct {
		what     string
		size     int
		partType string
		body     []byte
		stall    bool
		status   int
	}{
		{"over the cap", limits.ImageMaxBytes + 1, "image/png", png, false, http.StatusBadRequest},
		{"an object of another type", len(png), "image/gif", png, false, http.StatusBadRequest},
		{"bytes of another type", len(notPNG), "image/png", notPNG, false, http.StatusBadRequest},
		{"a stalled bucket", len(png), "image/png", png, true, http.StatusInternalServerError},
	} {
		bucket.stall = tc.stall
		start := time.Now()
		rec := uploadThrough(t, th.h, bucket.Memory, path, meta(tc.size), tc.partType, tc.body)
		expectStatus(t, rec, tc.status, "an editor asset with "+tc.what)
		if took := time.Since(start); took > 2*time.Second {
			t.Fatalf("an editor asset with %s answered after %v", tc.what, took)
		}
	}
	var assets int
	if err := th.st.Pool().QueryRow(ctx, `SELECT count(*) FROM editor_assets WHERE material_id=$1`, note).
		Scan(&assets); err != nil {
		t.Fatal(err)
	}
	if _, keys := leftovers(t, th, bucket.Memory, ws); assets != 0 || len(keys) != 0 {
		t.Fatalf("refused editor assets left %d asset rows and objects %q", assets, keys)
	}
	bucket.stall = false
	rec := uploadThrough(t, th.h, bucket.Memory, path, meta(len(png)), "image/png", png)
	expectStatus(t, rec, http.StatusCreated, "the next editor asset")
}

// A create's body is metadata alone: one padded past its 64 KiB cap answers
// 413, read no further than the cap, and holds nothing.
func TestUploadCreateBodiesStopAtTheirCap(t *testing.T) {
	bucket := blob.NewServedMemory()
	th := openThumbnailHarnessWith(t, bucket)
	ws := uploadWorkspace(t, th)
	note := uploadNote(t, th, ws)
	for _, route := range []string{sourceUploads(ws), "/api/materials/" + note + "/editor-assets/uploads"} {
		padded := `{"name":"notes.pdf","pad":"` + strings.Repeat(" ", 1<<20) + `"}`
		body := &countedBody{r: strings.NewReader(padded)}
		req := httptest.NewRequest(http.MethodPost, route, body)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(auth.HeaderE2EUserID, "u_owner")
		req.Header.Set(auth.HeaderE2ESecret, "e2e-test-secret")
		rec := httptest.NewRecorder()
		th.h.ServeHTTP(deadlineRecorder{rec}, req)
		if rec.Code != http.StatusRequestEntityTooLarge || body.read > 128<<10 {
			t.Fatalf("%s: status %d, read %d bytes", route, rec.Code, body.read)
		}
	}
	var assets int
	if err := th.st.Pool().QueryRow(context.Background(),
		`SELECT count(*) FROM editor_assets WHERE material_id=$1`, note).Scan(&assets); err != nil {
		t.Fatal(err)
	}
	if held, keys := leftovers(t, th, bucket, ws); held != 0 || assets != 0 || len(keys) != 0 {
		t.Fatalf("refused bodies left %d held sessions, %d assets and objects %q", held, assets, keys)
	}
}

// A create's metadata keeps the bounds its JSON schema has: a batch id, a
// name or a client id out of them is refused and holds nothing.
func TestSourceUploadRefusesMetadataOutOfItsBounds(t *testing.T) {
	bucket := blob.NewServedMemory()
	th := openThumbnailHarnessWith(t, bucket)
	ws := uploadWorkspace(t, th)
	for what, change := range map[string]func(map[string]any){
		"a batch id out of its pattern":  func(m map[string]any) { m["batchId"] = "bad id" },
		"a name past its limit":          func(m map[string]any) { m["name"] = strings.Repeat("n", 121) + ".pdf" },
		"a client id out of its pattern": func(m map[string]any) { m["clientUploadId"] = "short" },
	} {
		m := sourceMeta("notes.pdf", "application/pdf", 8)
		change(m)
		rec, _ := createUpload(t, th.h, sourceUploads(ws), "u_owner", m)
		expectStatus(t, rec, http.StatusUnprocessableEntity, "a create with "+what)
	}
	if held, keys := leftovers(t, th, bucket, ws); held != 0 || len(keys) != 0 {
		t.Fatalf("malformed creates left %d held sessions and objects %q", held, keys)
	}
}

// A workspace viewer and a stranger are refused a create on both upload
// routes, and the complete and cancel of the owner's upload, which they leave
// as it was (security regression: human backend-storage-quota 2026-10-18
// only the reserving account completes).
func TestUploadsRefuseViewersAndStrangers(t *testing.T) {
	bucket := blob.NewServedMemory()
	th := openThumbnailHarnessWith(t, bucket)
	ctx := context.Background()
	// u_viewer views ws_e2e_private; u_other has no access.
	note := uploadNote(t, th, "ws_e2e_private")
	png := testPNG(33)
	routes := map[string]map[string]any{
		sourceUploads("ws_e2e_private"):                     sourceMeta("notes.pdf", "application/pdf", 8),
		"/api/materials/" + note + "/editor-assets/uploads": {"name": "figure.png", "purpose": "image", "sizeBytes": len(png), "contentType": "image/png"},
	}
	for route, meta := range routes {
		rec, start := createUpload(t, th.h, route, "u_owner", meta)
		expectStatus(t, rec, http.StatusCreated, "the owner's create on "+route)
		t.Cleanup(func() {
			_, _ = th.st.Pool().Exec(ctx, `DELETE FROM editor_assets WHERE material_id=$1`, note)
			_, _ = th.st.Pool().Exec(ctx, `DELETE FROM upload_sessions WHERE id=$1`, start.UploadID)
		})
		for _, user := range []string{"u_viewer", "u_other"} {
			if rec, _ := createUpload(t, th.h, route, user, meta); rec.Code != http.StatusForbidden && rec.Code != http.StatusNotFound {
				t.Fatalf("%s create on %s: status %d", user, route, rec.Code)
			}
			if rec := completeUpload(t, th.h, route, user, start.UploadID); rec.Code != http.StatusForbidden && rec.Code != http.StatusNotFound {
				t.Fatalf("%s complete on %s: status %d", user, route, rec.Code)
			}
			if rec := sendJSON(t, th.h, http.MethodDelete, route+"/"+start.UploadID, user, nil); rec.Code != http.StatusForbidden && rec.Code != http.StatusNotFound {
				t.Fatalf("%s cancel on %s: status %d", user, route, rec.Code)
			}
		}
		var status string
		if err := th.st.Pool().QueryRow(ctx, `SELECT status FROM upload_sessions WHERE id=$1`, start.UploadID).Scan(&status); err != nil || status != "pending" {
			t.Fatalf("the owner's upload on %s is %q (%v), want still pending", route, status, err)
		}
	}
	var sessions int
	if err := th.st.Pool().QueryRow(ctx, `SELECT count(*) FROM upload_sessions
		WHERE created_by IN ('u_viewer','u_other') AND created_at > now() - interval '1 minute'`).Scan(&sessions); err != nil {
		t.Fatal(err)
	}
	if sessions != 0 {
		t.Fatalf("refused creates left %d sessions", sessions)
	}
}
