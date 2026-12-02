package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/blob/blobtest"
	"github.com/samyung0/capy-notebook/server/internal/httpapi"
	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/store"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

// openUploadHarness serves uploads into bucket, with the rate limiter on rdb
// under rl when rdb is set.
func openUploadHarness(t *testing.T, bucket blob.Store, rdb *redis.Client, rl ratelimit.Config) thumbnailHarness {
	t.Helper()
	ctx := context.Background()
	st, err := store.New(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	reg, err := models.New(ctx, st.Pool())
	if err != nil {
		t.Fatal(err)
	}
	st.SetModelRegistry(reg)
	blobs, _ := bucket.(*blob.Memory)
	h := httpapi.New(st, bucket, nil, rdb, "docling", httpapi.Config{
		AuthDisabled:  true,
		E2EAuth:       true,
		E2ESecret:     "e2e-test-secret",
		E2EUserIDs:    []string{"u_owner", "u_editor", "u_viewer", "u_other"},
		ModelRegistry: reg,
		RateLimit:     rl,
	})
	return thumbnailHarness{h: h, st: st, blobs: blobs}
}

// uploadRedis is the suite's disposable Redis with keys cleared before and
// after the test.
func uploadRedis(t *testing.T, keys ...string) *redis.Client {
	t.Helper()
	address := os.Getenv("CAPY_GO_TEST_REDIS_URL")
	if address == "" {
		t.Skip("run with pnpm test:go for disposable Redis")
	}
	options, err := redis.ParseURL(address)
	if err != nil {
		t.Fatal(err)
	}
	rdb := redis.NewClient(options)
	t.Cleanup(func() { _ = rdb.Close() })
	rdb.Del(context.Background(), keys...)
	t.Cleanup(func() { rdb.Del(context.Background(), keys...) })
	return rdb
}

// batchCounts is a source batch's done and failed counts.
func batchCounts(t *testing.T, th thumbnailHarness, batch string) (done, failed int) {
	t.Helper()
	if err := th.st.Pool().QueryRow(context.Background(),
		`SELECT done, failed FROM source_batches WHERE id=$1`, batch).Scan(&done, &failed); err != nil {
		t.Fatal(err)
	}
	return done, failed
}

// openUploads is how many uploads user holds open: pending browser uploads,
// not drive imports.
func openUploads(t *testing.T, th thumbnailHarness, user string) int {
	t.Helper()
	var open int
	if err := th.st.Pool().QueryRow(context.Background(), `SELECT count(*) FROM upload_sessions s
		WHERE s.created_by=$1 AND s.status='pending' AND s.expires_at > now()
			AND NOT EXISTS (SELECT 1 FROM source_import_jobs j WHERE j.upload_session_id=s.id)`, user).Scan(&open); err != nil {
		t.Fatal(err)
	}
	return open
}

// notBefore is the time an upload_wait refusal names.
func notBefore(t *testing.T, body []byte) time.Time {
	t.Helper()
	var answer struct {
		Errors []struct {
			Value struct {
				NotBefore time.Time `json:"notBefore"`
			} `json:"value"`
		} `json:"errors"`
	}
	if err := json.Unmarshal(body, &answer); err != nil || len(answer.Errors) != 1 {
		t.Fatalf("refusal %s names no time (%v)", body, err)
	}
	return answer.Errors[0].Value.NotBefore
}

// reapDue deletes every queued object due now, as the API's reaper does,
// after moving the queue's grace to now.
func reapDue(t *testing.T, th thumbnailHarness, bucket blob.Store) {
	t.Helper()
	ctx := context.Background()
	if _, err := th.st.Pool().Exec(ctx, `UPDATE pending_blob_deletions SET not_before=now()`); err != nil {
		t.Fatal(err)
	}
	for {
		claims, err := th.st.ClaimBlobDeletions(ctx, blob.DeleteObjectsLimit)
		if err != nil {
			t.Fatal(err)
		}
		if len(claims) == 0 {
			return
		}
		paths := make([]string, len(claims))
		for i, claim := range claims {
			paths[i] = claim.ObjectPath
		}
		failed, err := bucket.DeleteObjects(ctx, paths)
		if err != nil || len(failed) != 0 {
			t.Fatalf("delete %v: failed %v (%v)", paths, failed, err)
		}
		if err := th.st.ResolveBlobDeletions(ctx, claims, claims, nil, ""); err != nil {
			t.Fatal(err)
		}
	}
}

// An upload past the uploader's upload class is told when to send (Q282,
// amended by Epo 2026-12-02: "wait until T"): its create answers 429
// upload_wait with notBefore and holds nothing, and its batch still waits for
// it.
func TestUploadPastItsClassWaitsUntilT(t *testing.T) {
	rdb := uploadRedis(t, "capy:rl:upload:user:u_owner")
	bucket := blob.NewServedMemory()
	th := openUploadHarness(t, bucket, rdb, ratelimit.Config{
		Upload: ratelimit.Rule{Limit: 1, Window: time.Hour, Burst: 1},
	})
	ws := uploadWorkspace(t, th)
	before := openUploads(t, th, "u_owner")
	rec, _ := createUpload(t, th.h, sourceUploads(ws), "u_owner", sourceMeta("one.pdf", "application/pdf", 8))
	expectStatus(t, rec, http.StatusCreated, "the first create")
	meta := sourceMeta("two.pdf", "application/pdf", 8)
	sent := time.Now()
	rec, _ = createUpload(t, th.h, sourceUploads(ws), "u_owner", meta)
	expectStatus(t, rec, http.StatusTooManyRequests, "a create past the class")
	if errorCode(t, rec) != "upload_wait" || notBefore(t, rec.Body.Bytes()).Before(sent.Add(time.Minute)) {
		t.Fatalf("create past the class: %s, want upload_wait with a notBefore about an hour away", rec.Body.String())
	}
	if open := openUploads(t, th, "u_owner"); open != before+1 {
		t.Fatalf("%d uploads open, want only the first beside %d", open, before)
	}
	if _, failed := batchCounts(t, th, meta["batchId"].(string)); failed != 0 {
		t.Fatalf("the waiting upload counted as failed in its batch")
	}
}

// An uploader holds at most 8 uploads open at once, sources and editor
// assets together (Epo 2026-12-02): the next create answers 429
// too_many_open_uploads and counts as failed in its batch; a cancel frees its
// place, releases its reservation, counts as failed and queues its keys.
func TestOpenUploadsStopAtEight(t *testing.T) {
	bucket := blob.NewServedMemory()
	th := openUploadHarness(t, bucket, nil, ratelimit.Config{})
	ws := uploadWorkspace(t, th)
	note := uploadNote(t, th, ws)
	assets := "/api/materials/" + note + "/editor-assets/uploads"
	png := testPNG(64)
	rec, _ := createUpload(t, th.h, assets, "u_owner",
		map[string]any{"name": "figure.png", "purpose": "image", "sizeBytes": len(png), "contentType": "image/png"})
	expectStatus(t, rec, http.StatusCreated, "an editor asset's create")
	var starts []uploadStartJSON
	var batches []string
	for open := openUploads(t, th, "u_owner"); open < store.OpenUploadsPerUser; open++ {
		meta := sourceMeta(fmt.Sprintf("notes-%d.pdf", open), "application/pdf", 8)
		rec, start := createUpload(t, th.h, sourceUploads(ws), "u_owner", meta)
		expectStatus(t, rec, http.StatusCreated, "an open upload's create")
		starts, batches = append(starts, start), append(batches, meta["batchId"].(string))
	}
	first, firstBatch := starts[0], batches[0]
	meta := sourceMeta("ninth.pdf", "application/pdf", 8)
	rec, _ = createUpload(t, th.h, sourceUploads(ws), "u_owner", meta)
	expectStatus(t, rec, http.StatusTooManyRequests, "the ninth create")
	if errorCode(t, rec) != "too_many_open_uploads" {
		t.Fatalf("the ninth create: %s", rec.Body.String())
	}
	if _, failed := batchCounts(t, th, meta["batchId"].(string)); failed != 1 {
		t.Fatalf("the refused create's batch counted %d failed, want 1", failed)
	}

	rec = sendJSON(t, th.h, http.MethodDelete, sourceUploads(ws)+"/"+first.UploadID, "u_owner", nil)
	expectStatus(t, rec, http.StatusNoContent, "a cancel")
	if _, failed := batchCounts(t, th, firstBatch); failed != 1 {
		t.Fatalf("the cancelled upload's batch counted %d failed, want 1", failed)
	}
	var status string
	var queued int
	if err := th.st.Pool().QueryRow(context.Background(), `SELECT u.status,
			(SELECT count(*) FROM pending_blob_deletions d WHERE d.object_path IN (u.object_path, u.final_path))
		FROM upload_sessions u WHERE u.id=$1`, first.UploadID).Scan(&status, &queued); err != nil {
		t.Fatal(err)
	}
	if status != "expired" || queued != 2 {
		t.Fatalf("the cancelled upload is %s with %d keys queued, want released with its pending and final keys", status, queued)
	}
	rec, _ = createUpload(t, th.h, sourceUploads(ws), "u_owner", sourceMeta("next.pdf", "application/pdf", 8))
	expectStatus(t, rec, http.StatusCreated, "a create after the cancel")

	// One the user removed from the transfer panel counts as removed.
	rec = sendJSON(t, th.h, http.MethodDelete, sourceUploads(ws)+"/"+starts[1].UploadID+"?reason=removed", "u_owner", nil)
	expectStatus(t, rec, http.StatusNoContent, "a cancel of a removed upload")
	var failed, removed int
	if err := th.st.Pool().QueryRow(context.Background(),
		`SELECT failed, removed FROM source_batches WHERE id=$1`, batches[1]).Scan(&failed, &removed); err != nil {
		t.Fatal(err)
	}
	if failed != 0 || removed != 1 {
		t.Fatalf("the removed upload's batch counted %d failed and %d removed, want 0 and 1", failed, removed)
	}
}

// A file added again after a lost answer finds its first upload by its client
// id (Epo 2026-12-02): while pending, the same upload with a fresh link; once
// complete, its file, counted in the batch it was added to again. The id
// named for another destination is refused, and a trashed file's id starts a
// new upload.
func TestReaddedFileFindsItsUpload(t *testing.T) {
	bucket := blob.NewServedMemory()
	th := openUploadHarness(t, bucket, nil, ratelimit.Config{})
	ws := uploadWorkspace(t, th)
	other := uploadWorkspace(t, th)
	body := []byte("%PDF-1.7")
	meta := func() map[string]any {
		m := sourceMeta("notes.pdf", "application/pdf", len(body))
		m["clientUploadId"] = "c_notes_pdf_8_1733097600000"
		return m
	}
	rec, start := createUpload(t, th.h, sourceUploads(ws), "u_owner", meta())
	expectStatus(t, rec, http.StatusCreated, "the first create")
	again := meta()
	rec, restart := createUpload(t, th.h, sourceUploads(ws), "u_owner", again)
	expectStatus(t, rec, http.StatusCreated, "the create again while pending")
	if restart.UploadID != start.UploadID || restart.URL == "" {
		t.Fatalf("the create again opened %q, want %q with a link", restart.UploadID, start.UploadID)
	}
	putUpload(t, th.h, restart, "application/pdf", body)
	rec = completeUpload(t, th.h, sourceUploads(ws), "u_owner", restart.UploadID)
	expectStatus(t, rec, http.StatusCreated, "the complete")
	var file struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &file); err != nil {
		t.Fatal(err)
	}

	third := meta()
	rec, reused := createUpload(t, th.h, sourceUploads(ws), "u_owner", third)
	expectStatus(t, rec, http.StatusOK, "the create again once complete")
	if reused.File == nil || reused.File.ID != file.ID || reused.UploadID != "" {
		t.Fatalf("the create again answered %s, want file %s", rec.Body.String(), file.ID)
	}
	var files int
	if err := th.st.Pool().QueryRow(context.Background(),
		`SELECT count(*) FROM files WHERE workspace_id=$1`, ws).Scan(&files); err != nil {
		t.Fatal(err)
	}
	if files != 1 {
		t.Fatalf("%d files, want one", files)
	}
	if _, failed := batchCounts(t, th, again["batchId"].(string)); failed != 0 {
		t.Fatalf("the completed batch counted %d failed", failed)
	}

	rec, _ = createUpload(t, th.h, sourceUploads(other), "u_owner", meta())
	expectStatus(t, rec, http.StatusConflict, "the id for another workspace")
	if errorCode(t, rec) != "upload_client_conflict" {
		t.Fatalf("the id for another workspace: %s", rec.Body.String())
	}

	rec = sendJSON(t, th.h, http.MethodDelete, "/api/files/"+file.ID, "u_owner", nil)
	expectStatus(t, rec, http.StatusNoContent, "trashing the file")
	rec, fresh := createUpload(t, th.h, sourceUploads(ws), "u_owner", meta())
	expectStatus(t, rec, http.StatusCreated, "the create again once trashed")
	if fresh.UploadID == "" || fresh.UploadID == start.UploadID || fresh.File != nil {
		t.Fatalf("the create again once trashed answered %s, want a new upload", rec.Body.String())
	}
}

// Nothing stays in the bucket that no row points at (Epo 2026-12-02): a
// refused complete, a cancel and an abandoned upload, source or editor asset,
// release their reservations and queue their keys, and the reaper deletes
// them once their grace passes; a completed file's object stays.
func TestRefusedAndAbandonedUploadsLeaveNothingInTheBucket(t *testing.T) {
	bucket := blob.NewServedMemory()
	th := openUploadHarness(t, bucket, nil, ratelimit.Config{})
	ws := uploadWorkspace(t, th)
	note := uploadNote(t, th, ws)
	ctx := context.Background()
	body := []byte("%PDF-1.7")
	open := func(path string, meta map[string]any, contentType string, data []byte) uploadStartJSON {
		rec, start := createUpload(t, th.h, path, "u_owner", meta)
		expectStatus(t, rec, http.StatusCreated, "a create")
		putUpload(t, th.h, start, contentType, data)
		return start
	}

	refused := open(sourceUploads(ws), sourceMeta("refused.pdf", "application/pdf", len(body)), "text/html", body)
	rec := completeUpload(t, th.h, sourceUploads(ws), "u_owner", refused.UploadID)
	expectStatus(t, rec, http.StatusBadRequest, "a complete of another type")
	cancelled := open(sourceUploads(ws), sourceMeta("cancelled.pdf", "application/pdf", len(body)), "application/pdf", body)
	rec = sendJSON(t, th.h, http.MethodDelete, sourceUploads(ws)+"/"+cancelled.UploadID, "u_owner", nil)
	expectStatus(t, rec, http.StatusNoContent, "a cancel")
	open(sourceUploads(ws), sourceMeta("abandoned.pdf", "application/pdf", len(body)), "application/pdf", body)
	png := testPNG(64)
	open("/api/materials/"+note+"/editor-assets/uploads",
		map[string]any{"name": "figure.png", "purpose": "image", "sizeBytes": len(png), "contentType": "image/png"},
		"image/png", png)
	kept := open(sourceUploads(ws), sourceMeta("kept.pdf", "application/pdf", len(body)), "application/pdf", body)
	rec = completeUpload(t, th.h, sourceUploads(ws), "u_owner", kept.UploadID)
	expectStatus(t, rec, http.StatusCreated, "the kept upload's complete")

	if _, err := th.st.Pool().Exec(ctx, `UPDATE upload_sessions SET expires_at=now() - interval '1 second'
		WHERE workspace_id=$1 AND status='pending'`, ws); err != nil {
		t.Fatal(err)
	}
	if _, err := th.st.SweepExpiredUploads(ctx, 100); err != nil {
		t.Fatal(err)
	}
	if held, keys := leftovers(t, th, bucket, ws); held != 1 || len(keys) != 0 {
		t.Fatalf("%d sessions still hold storage and %q are unqueued, want the kept file alone", held, keys)
	}
	reapDue(t, th, bucket)
	listing, err := bucket.ListObjects(ctx, "", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	var keyOfKept string
	if err := th.st.Pool().QueryRow(ctx, `SELECT blob_path FROM files WHERE workspace_id=$1`, ws).Scan(&keyOfKept); err != nil {
		t.Fatal(err)
	}
	if len(listing.Keys) != 1 || listing.Keys[0].Key != keyOfKept {
		t.Fatalf("the bucket holds %v, want only %s", listing.Keys, keyOfKept)
	}
}

// sendToBucket PUTs body to an upload's presigned link with the headers it
// names, the type overridden by contentType when set.
func sendToBucket(t *testing.T, start uploadStartJSON, contentType string, body []byte) int {
	t.Helper()
	req, err := http.NewRequest(start.Method, start.URL, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	for name, value := range start.Headers {
		req.Header.Set(name, value)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	return res.StatusCode
}

// Through the S3 API the B2 client speaks (blobtest): the presigned link
// takes only the declared type and size (Epo 2026-12-02), the complete reads
// back, promotes and opens the file, and a cancelled or abandoned upload
// leaves nothing in the bucket once reaped.
func TestDirectUploadThroughAnS3Bucket(t *testing.T) {
	s3 := blobtest.NewS3(t)
	bucket := s3.Store
	th := openUploadHarness(t, bucket, nil, ratelimit.Config{})
	ws := uploadWorkspace(t, th)
	ctx := context.Background()
	body := docxHolding(t, "word/media/image1.png", pngSized(10, 10))
	contentType := "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

	// The bucket refuses bytes of another type or size, and a complete that
	// finds none gives the upload up; the file is added again.
	rec, start := createUpload(t, th.h, sourceUploads(ws), "u_owner", sourceMeta("plan.docx", contentType, len(body)))
	expectStatus(t, rec, http.StatusCreated, "the create")
	if status := sendToBucket(t, start, "text/html", body); status != http.StatusForbidden {
		t.Fatalf("a PUT of another type: %d, want 403", status)
	}
	if status := sendToBucket(t, start, "", append(bytes.Clone(body), 'x')); status != http.StatusForbidden {
		t.Fatalf("a PUT of another size: %d, want 403", status)
	}
	rec = completeUpload(t, th.h, sourceUploads(ws), "u_owner", start.UploadID)
	expectStatus(t, rec, http.StatusConflict, "a complete with no bytes in the bucket")
	if errorCode(t, rec) != "upload_incomplete" {
		t.Fatalf("a complete with no bytes in the bucket: %s", rec.Body.String())
	}
	rec, start = createUpload(t, th.h, sourceUploads(ws), "u_owner", sourceMeta("plan.docx", contentType, len(body)))
	expectStatus(t, rec, http.StatusCreated, "the create again")
	if status := sendToBucket(t, start, "", body); status != http.StatusOK {
		t.Fatalf("the PUT: %d", status)
	}
	rec = completeUpload(t, th.h, sourceUploads(ws), "u_owner", start.UploadID)
	expectStatus(t, rec, http.StatusCreated, "the complete")
	var file struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &file); err != nil {
		t.Fatal(err)
	}
	if fileSourceSHA(t, th, file.ID) == "" {
		t.Fatal("the complete recorded no SHA-256 for a file it read back")
	}

	cancelled, abandoned := []byte("%PDF-1.7 a"), []byte("%PDF-1.7 b")
	rec, cancel := createUpload(t, th.h, sourceUploads(ws), "u_owner", sourceMeta("cancelled.pdf", "application/pdf", len(cancelled)))
	expectStatus(t, rec, http.StatusCreated, "a create to cancel")
	if status := sendToBucket(t, cancel, "", cancelled); status != http.StatusOK {
		t.Fatalf("the cancelled upload's PUT: %d", status)
	}
	rec = sendJSON(t, th.h, http.MethodDelete, sourceUploads(ws)+"/"+cancel.UploadID, "u_owner", nil)
	expectStatus(t, rec, http.StatusNoContent, "the cancel")
	rec, abandon := createUpload(t, th.h, sourceUploads(ws), "u_owner", sourceMeta("abandoned.pdf", "application/pdf", len(abandoned)))
	expectStatus(t, rec, http.StatusCreated, "a create to abandon")
	if status := sendToBucket(t, abandon, "", abandoned); status != http.StatusOK {
		t.Fatalf("the abandoned upload's PUT: %d", status)
	}
	if _, err := th.st.Pool().Exec(ctx, `UPDATE upload_sessions SET expires_at=now() - interval '1 second'
		WHERE workspace_id=$1 AND status='pending'`, ws); err != nil {
		t.Fatal(err)
	}
	if _, err := th.st.SweepExpiredUploads(ctx, 100); err != nil {
		t.Fatal(err)
	}
	reapDue(t, th, bucket)

	var kept string
	if err := th.st.Pool().QueryRow(ctx, `SELECT blob_path FROM files WHERE id=$1`, file.ID).Scan(&kept); err != nil {
		t.Fatal(err)
	}
	if keys := s3.Keys(); len(keys) != 1 || keys[0] != kept {
		t.Fatalf("the bucket holds %q, want only %s", keys, kept)
	}
}
