package blobtest

import (
	"bytes"
	"context"
	"net/http"
	"slices"
	"testing"
)

func put(t *testing.T, link string, contentType string, body []byte) int {
	t.Helper()
	req, err := http.NewRequest(http.MethodPut, link, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", contentType)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	return res.StatusCode
}

// A presigned PUT lands only the type and size it was signed for (Epo
// 2026-12-02), and the client's HEAD, copy, list and deletes reach it.
func TestPresignedPutLandsOnlyWhatItSigned(t *testing.T) {
	s := NewS3(t)
	ctx := context.Background()
	body := []byte("%PDF-1.7")
	signed, err := s.Store.PresignPut(ctx, "incoming/up_1/blob_1.pdf", "application/pdf", int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	if status := put(t, signed.URL, "text/html", body); status != http.StatusForbidden {
		t.Fatalf("a PUT of another type: %d", status)
	}
	if status := put(t, signed.URL, "application/pdf", append(bytes.Clone(body), 'x')); status != http.StatusForbidden {
		t.Fatalf("a PUT of another size: %d", status)
	}
	if status := put(t, signed.URL, "application/pdf", body); status != http.StatusOK {
		t.Fatalf("the PUT: %d", status)
	}
	info, err := s.Store.Head(ctx, "incoming/up_1/blob_1.pdf")
	if err != nil || info.Size != int64(len(body)) || info.ContentType != "application/pdf" {
		t.Fatalf("head = %+v, %v", info, err)
	}
	prefix, err := s.Store.ReadPrefix(ctx, "incoming/up_1/blob_1.pdf", 4)
	if err != nil || string(prefix) != "%PDF" {
		t.Fatalf("prefix = %q, %v", prefix, err)
	}
	if err := s.Store.Promote(ctx, "incoming/up_1/blob_1.pdf", "sources/blob_1.pdf"); err != nil {
		t.Fatal(err)
	}
	listing, err := s.Store.ListObjects(ctx, "sources/", "", 0)
	if err != nil || len(listing.Keys) != 1 || listing.Keys[0].Key != "sources/blob_1.pdf" {
		t.Fatalf("listing = %+v, %v", listing, err)
	}
	if failed, err := s.Store.DeleteObjects(ctx, []string{"sources/blob_1.pdf", "incoming/up_1/blob_1.pdf"}); err != nil || len(failed) != 0 {
		t.Fatalf("delete: %v %v", failed, err)
	}
	if keys := s.Keys(); !slices.Equal(keys, []string{}) {
		t.Fatalf("the bucket holds %q", keys)
	}
}
