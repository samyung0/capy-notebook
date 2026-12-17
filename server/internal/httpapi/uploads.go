package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Object keys are built only through these helpers so every source object lands
// under one prefix. Three shapes used to coexist — `sources/blob_…` from the
// presign flow against bare `blob_…` from the legacy multipart and import paths —
// which made the incoming/ lifecycle rule and the orphan sweep unable to reason
// about a key from its name alone.
func sourceObjectKey(name string) string { return "sources/" + name }

// incomingObjectKey is where a browser upload or the import worker writes
// before promotion. The prefix carries a bucket lifecycle rule expiring
// objects after a day, so an upload that is never completed costs nothing even
// if the outbox never hears about it.
func incomingObjectKey(uploadID, name string) string {
	return "incoming/" + uploadID + "/" + name
}

// sourceObjectKeys names a source's incoming and final objects: a 128-bit blob
// id plus the filename's plain extension.
func sourceObjectKeys(uploadID, name string) (incoming, final string) {
	blob := store.ObjectKeyID("blob") + keyExtension(name)
	return incomingObjectKey(uploadID, blob), sourceObjectKey(blob)
}

// keyExtension is the filename's extension as an object key suffix, kept only
// when it is plain lowercase letters and digits: the name is user input, and
// control or space characters must not reach a bucket key.
func keyExtension(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if !keyExtensionPattern.MatchString(ext) {
		return ""
	}
	return ext
}

var keyExtensionPattern = regexp.MustCompile(`^\.[a-z0-9]{1,11}$`)

// Uploads go from the browser straight to the bucket (Epo 2026-12-02). A
// create call checks the upload's metadata, reserves the uploader's storage
// and answers a presigned PUT to the upload's pending key under incoming/; the
// browser PUTs the bytes and calls complete, which claims the upload, moves
// the object to its final key (which no link can write, while the PUT link
// can overwrite the pending key until it lapses), verifies it there, reads
// back what its checks need and opens the file (or asset) with its first job
// in the existing transaction. A refused, cancelled or abandoned upload
// releases its reservation and queues both keys for the reaper
// (store.MarkUploadExpired). The incoming/ lifecycle rule is required: it
// takes a pending key a link wrote again after its upload was done with.

// uploadMetadataMaxBytes bounds a create call's JSON body.
const uploadMetadataMaxBytes = 64 << 10

// uploadSessionTTL is how long an upload stays open after its create (Epo
// 2026-12-02: 1 h). Its PUT link lasts the bucket's presign TTL (15 min); the
// sweeper releases a session past this and queues its keys.
const uploadSessionTTL = time.Hour

// uploadBucketBound bounds each bucket call a complete makes (the HEAD, the
// read-back and the promotion; Epo 2026-10-21); tests shorten it.
var uploadBucketBound = 60 * time.Second

// uploadCompleteLease is how long a complete's claim on its upload lasts
// (store.ClaimUploadCompletion): past its bounded bucket steps, so a claim
// lapses only for a complete that died.
func uploadCompleteLease() time.Duration { return 5 * uploadBucketBound }

// uploadRequestReadBound is how long a create call has to send its JSON body.
var uploadRequestReadBound = 10 * time.Second

// uploadStart answers a create call: the presigned PUT to send the bytes
// with, or, for a source whose client id already made its file, that file. An
// empty file's upload has no PUT (openUploadLink).
type uploadStart struct {
	UploadID  string            `json:"uploadId,omitempty"`
	URL       string            `json:"url,omitempty"`
	Method    string            `json:"method,omitempty"`
	Headers   map[string]string `json:"headers,omitempty"`
	ExpiresAt *time.Time        `json:"expiresAt,omitempty"`
	File      *store.File       `json:"file,omitempty"`
}

// openUploadLink signs the PUT of an upload's pending key, with its type and
// size. SigV4 never signs a Content-Length of 0, so an empty file gets no
// link, which no size would bound: its empty object is written here, and the
// browser goes straight to complete.
func (a *api) openUploadLink(ctx context.Context, uploadID, key, contentType string, size int64) (uploadStart, error) {
	if size == 0 {
		_, err := a.blob.PutObjectOnce(ctx, key, bytes.NewReader(nil), contentType, "")
		return uploadStart{UploadID: uploadID}, err
	}
	signed, err := a.blob.PresignPut(ctx, key, contentType, size)
	if err != nil {
		return uploadStart{}, err
	}
	return uploadStart{
		UploadID: uploadID, URL: signed.URL, Method: http.MethodPut,
		Headers: signed.Headers, ExpiresAt: &signed.ExpiresAt,
	}, nil
}

// readUploadRequest decodes a create call's JSON body within
// uploadRequestReadBound, then lifts the deadline so it never cancels the
// checks that follow.
func readUploadRequest(w http.ResponseWriter, r *http.Request, v any) error {
	conn := http.NewResponseController(w)
	if err := conn.SetReadDeadline(time.Now().Add(uploadRequestReadBound)); err != nil {
		return err
	}
	r.Body = http.MaxBytesReader(w, r.Body, uploadMetadataMaxBytes)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		var tooLarge *http.MaxBytesError
		switch {
		case errors.As(err, &tooLarge):
			return huma.Error413RequestEntityTooLarge("the upload's metadata is too large")
		case errors.Is(err, os.ErrDeadlineExceeded):
			return huma.NewError(http.StatusRequestTimeout, "the upload request took too long to send")
		}
		return huma.Error400BadRequest("invalid upload metadata")
	}
	return conn.SetReadDeadline(time.Time{})
}

// takeUploadClass spends one request of the uploader's upload rate class. An
// upload past it is told when to send instead of refused (Q282, amended by
// Epo 2026-12-02: "wait until T"), and the browser sends then.
func (a *api) takeUploadClass(ctx context.Context, user string) error {
	retry, err := a.limiter.TakeUpload(ctx, user)
	if err != nil {
		return &huma.ErrorModel{
			Status: http.StatusServiceUnavailable, Title: http.StatusText(http.StatusServiceUnavailable),
			Detail: "try again shortly", Errors: []*huma.ErrorDetail{{Message: "rate_limit_unavailable"}},
		}
	}
	if retry > 0 {
		return uploadWait(retry)
	}
	return nil
}

// uploadWait tells the browser to send the upload again after wait, as a
// relative wait (waitMs, and Retry-After in whole seconds) since the browser's
// clock need not match the server's; it holds nothing on the server meanwhile.
func uploadWait(wait time.Duration) error {
	return huma.ErrorWithHeaders(&huma.ErrorModel{
		Status: http.StatusTooManyRequests,
		Title:  http.StatusText(http.StatusTooManyRequests),
		Detail: "send this upload again after waitMs",
		Errors: []*huma.ErrorDetail{{
			Message: "upload_wait",
			Value:   map[string]any{"waitMs": max(wait.Milliseconds(), 1)},
		}},
	}, http.Header{"Retry-After": {strconv.FormatInt(int64(math.Ceil(wait.Seconds())), 10)}})
}

// isUploadWait is whether err tells the browser to wait, which is no refusal.
func isUploadWait(err error) bool {
	var model *huma.ErrorModel
	return errors.As(err, &model) && len(model.Errors) == 1 && model.Errors[0].Message == "upload_wait"
}

// uploadIncomplete answers a complete whose bytes never reached the bucket.
func uploadIncomplete() error {
	return &huma.ErrorModel{
		Status: http.StatusConflict,
		Title:  http.StatusText(http.StatusConflict),
		Detail: "the upload's bytes are not in the bucket",
		Errors: []*huma.ErrorDetail{{Message: "upload_incomplete"}},
	}
}

// bucketStep runs one bucket call of an upload's completion within
// uploadBucketBound and logs its duration with the upload id (never keys or
// URLs). A call past the bound fails the completion with the generic 5xx;
// nothing retries it automatically.
func bucketStep(ctx context.Context, uploadID, step string, call func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(ctx, uploadBucketBound)
	defer cancel()
	start := time.Now()
	err := call(ctx)
	outcome := "ok"
	if err != nil {
		outcome = "error"
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			outcome = "timeout"
		}
	}
	obs.Log(ctx).Info("upload bucket "+step, "upload_id", uploadID,
		"duration_ms", time.Since(start).Milliseconds(), "outcome", outcome)
	return err
}

// uploadCompleting answers a complete of an upload another complete is
// finishing: the browser treats it as still finishing, not failed.
func uploadCompleting() error {
	return conflictError("upload_completing", "another complete is finishing this upload")
}

// storeUpload moves an upload's object from its pending key to its final key,
// unless an earlier complete of it already did, and heads it there. The
// checks, the ETag and the SHA-256 all describe the final object, which no
// link can write: the PUT link can overwrite the pending key until it lapses,
// so bytes checked there could differ from the bytes moved. An object of
// another size or type is refused; none is uploadIncomplete.
func storeUpload(ctx context.Context, objects blob.Store, uploadID, pending, final string, size int64, contentType string) (blob.ObjectInfo, error) {
	err := bucketStep(ctx, uploadID, "promote", func(ctx context.Context) error {
		if _, err := objects.Head(ctx, final); !errors.Is(err, blob.ErrNotFound) {
			return err
		}
		if _, err := objects.Head(ctx, pending); err != nil {
			return err
		}
		return objects.Promote(ctx, pending, final)
	})
	if errors.Is(err, blob.ErrNotFound) {
		return blob.ObjectInfo{}, uploadIncomplete()
	}
	if err != nil {
		return blob.ObjectInfo{}, err
	}
	return checkUploadHead(ctx, objects, uploadID, final, size, contentType)
}
func checkUploadHead(ctx context.Context, objects blob.Store, uploadID, final string, size int64, contentType string) (blob.ObjectInfo, error) {
	var info blob.ObjectInfo
	var err error
	err = bucketStep(ctx, uploadID, "head", func(ctx context.Context) error {
		info, err = objects.Head(ctx, final)
		return err
	})
	if errors.Is(err, blob.ErrNotFound) {
		return blob.ObjectInfo{}, uploadIncomplete()
	}
	if err != nil {
		return blob.ObjectInfo{}, err
	}
	if info.Size != size {
		return blob.ObjectInfo{}, huma.Error400BadRequest("uploaded size does not match the upload's metadata")
	}
	got, err := normalizeMediaType(info.ContentType)
	want, _ := normalizeMediaType(contentType)
	if err != nil || got != want {
		return blob.ObjectInfo{}, huma.Error400BadRequest("uploaded content type does not match the upload's metadata")
	}
	return info, nil
}

// uploadSpoolPattern names a read-back spool in the temp directory.
const uploadSpoolPattern = "upload-*"

// RemoveUploadSpools deletes the read-back spools in dir that a process left
// when it died mid-complete; the API calls it at startup, before it serves,
// since a restarted container keeps its temp directory.
func RemoveUploadSpools(dir string) {
	spools, err := filepath.Glob(filepath.Join(dir, uploadSpoolPattern))
	if err != nil {
		log.Printf("list upload spools: %v", err)
		return
	}
	for _, spool := range spools {
		if err := os.Remove(spool); err != nil {
			log.Printf("remove upload spool %s: %v", spool, err)
		}
	}
}

// readBackUpload reads an uploaded object's size bytes into a spool for the
// checks that need them, hashing them as they arrive (Epo 2026-12-02: the
// SHA-256 of what complete reads). The caller removes it with dropSpool.
func readBackUpload(ctx context.Context, objects blob.Store, uploadID, key string, size int64) (*os.File, string, error) {
	spool, err := os.CreateTemp("", uploadSpoolPattern)
	if err != nil {
		return nil, "", err
	}
	hash := sha256.New()
	err = bucketStep(ctx, uploadID, "read", func(ctx context.Context) error {
		body, err := objects.Open(ctx, key)
		if err != nil {
			return err
		}
		defer body.Close()
		n, err := io.Copy(io.MultiWriter(spool, hash), io.LimitReader(body, size+1))
		if err == nil && n != size {
			err = errStoredSourceChanged
		}
		return err
	})
	if err == nil {
		_, err = spool.Seek(0, io.SeekStart)
	}
	if err != nil {
		dropSpool(spool)
		return nil, "", err
	}
	return spool, hex.EncodeToString(hash.Sum(nil)), nil
}

func dropSpool(spool *os.File) {
	_ = spool.Close()
	_ = os.Remove(spool.Name())
}

// answerError answers err as the JSON operations answer errors
// (reportHandlerError), with the headers an error carries
// (huma.ErrorWithHeaders).
func answerError(w http.ResponseWriter, r *http.Request, err error) {
	var withHeaders huma.HeadersError
	if errors.As(err, &withHeaders) {
		for name, values := range withHeaders.GetHeaders() {
			w.Header()[name] = values
		}
		var model *huma.ErrorModel
		if errors.As(err, &model) {
			err = model
		}
	}
	var status huma.StatusError
	if !errors.As(err, &status) {
		err = hErr(err)
	}
	answer := reportHandlerError(r.Context(), err)
	errors.As(answer, &status)
	writeJSON(w, status.GetStatus(), answer)
}
