// Package blobtest serves a small S3 API on loopback for tests that need the
// B2 client's wire calls: presigned PUTs, whose signature it checks so a body
// of another type or size is refused as the bucket refuses it, HEAD, ranged
// GET, server-side copy, deletes and ListObjectsV2. It stands in for a bucket
// where pulling an S3 server image is not possible; it is not R2 or B2, whose
// own refusals are checked by hand (human backend-storage-quota 2026-12-02).
package blobtest

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"

	"github.com/samyung0/capy-notebook/server/internal/blob"
)

const (
	bucket = "capy-test"
	region = "us-east-1"
	keyID  = "blobtest"
	secret = "blobtest-secret"
)

// S3 is the served store and the B2 client that reaches it.
type S3 struct {
	Store   *blob.B2
	mu      sync.Mutex
	objects map[string]object
}

type object struct {
	data        []byte
	contentType string
	etag        string
	modified    time.Time
}

// NewS3 serves an empty bucket until the test ends.
func NewS3(t testing.TB) *S3 {
	t.Helper()
	s := &S3{objects: map[string]object{}}
	server := httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(server.Close)
	store, err := blob.NewLocalS3(blob.B2Config{
		Endpoint: server.URL, Region: region, Bucket: bucket, KeyID: keyID, AppKey: secret,
	})
	if err != nil {
		t.Fatal(err)
	}
	s.Store = store
	return s
}

// Keys lists the bucket's keys in order.
func (s *S3) Keys() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	keys := make([]string, 0, len(s.objects))
	for key := range s.objects {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

func (s *S3) serve(w http.ResponseWriter, r *http.Request) {
	key, ok := strings.CutPrefix(r.URL.Path, "/"+bucket)
	if !ok {
		s3Error(w, http.StatusNotFound, "NoSuchBucket")
		return
	}
	key = strings.TrimPrefix(key, "/")
	query := r.URL.Query()
	switch {
	case key == "" && r.Method == http.MethodGet && query.Get("list-type") == "2":
		s.list(w, query.Get("prefix"))
	case key == "" && r.Method == http.MethodPost && query.Has("delete"):
		s.deleteMany(w, r)
	case r.Method == http.MethodPut && r.Header.Get("X-Amz-Copy-Source") != "":
		s.copy(w, r, key)
	case r.Method == http.MethodPut:
		s.put(w, r, key)
	case r.Method == http.MethodGet || r.Method == http.MethodHead:
		s.get(w, r, key)
	case r.Method == http.MethodDelete:
		s.mu.Lock()
		delete(s.objects, key)
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	default:
		s3Error(w, http.StatusNotImplemented, "NotImplemented")
	}
}

func (s *S3) put(w http.ResponseWriter, r *http.Request, key string) {
	// A presigned PUT is checked against its signature; the client's own
	// header-signed requests are trusted.
	if r.URL.Query().Has("X-Amz-Signature") {
		if err := verifyPresigned(r); err != nil {
			s3Error(w, http.StatusForbidden, "SignatureDoesNotMatch")
			return
		}
	}
	data, err := io.ReadAll(r.Body)
	if err != nil {
		s3Error(w, http.StatusBadRequest, "IncompleteBody")
		return
	}
	if strings.Contains(r.Header.Get("Content-Encoding"), "aws-chunked") ||
		strings.HasPrefix(r.Header.Get("X-Amz-Content-Sha256"), "STREAMING-") {
		if data, err = decodeChunked(data); err != nil {
			s3Error(w, http.StatusBadRequest, "IncompleteBody")
			return
		}
	}
	etag := s.store(key, data, r.Header.Get("Content-Type"))
	w.Header().Set("ETag", etag)
	w.WriteHeader(http.StatusOK)
}

func (s *S3) store(key string, data []byte, contentType string) string {
	sum := md5.Sum(data)
	etag := `"` + hex.EncodeToString(sum[:]) + `"`
	s.mu.Lock()
	s.objects[key] = object{data: data, contentType: contentType, etag: etag, modified: time.Now().UTC()}
	s.mu.Unlock()
	return etag
}

func (s *S3) get(w http.ResponseWriter, r *http.Request, key string) {
	s.mu.Lock()
	obj, ok := s.objects[key]
	s.mu.Unlock()
	if !ok {
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		s3Error(w, http.StatusNotFound, "NoSuchKey")
		return
	}
	data, status := obj.data, http.StatusOK
	if from, to, ok := byteRange(r.Header.Get("Range"), len(data)); ok {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", from, to, len(data)))
		data, status = data[from:to+1], http.StatusPartialContent
	}
	w.Header().Set("Content-Type", obj.contentType)
	w.Header().Set("ETag", obj.etag)
	w.Header().Set("Last-Modified", obj.modified.Format(http.TimeFormat))
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(status)
	if r.Method == http.MethodGet {
		_, _ = w.Write(data)
	}
}

func (s *S3) copy(w http.ResponseWriter, r *http.Request, key string) {
	source, err := url.PathUnescape(r.Header.Get("X-Amz-Copy-Source"))
	from, ok := strings.CutPrefix(strings.TrimPrefix(source, "/"), bucket+"/")
	s.mu.Lock()
	obj, found := s.objects[from]
	s.mu.Unlock()
	if err != nil || !ok || !found {
		s3Error(w, http.StatusNotFound, "NoSuchKey")
		return
	}
	etag := s.store(key, obj.data, obj.contentType)
	writeXML(w, struct {
		XMLName      xml.Name `xml:"CopyObjectResult"`
		ETag         string
		LastModified string
	}{ETag: etag, LastModified: time.Now().UTC().Format(time.RFC3339)})
}

func (s *S3) deleteMany(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Objects []struct {
			Key string
		} `xml:"Object"`
	}
	if err := xml.NewDecoder(r.Body).Decode(&request); err != nil {
		s3Error(w, http.StatusBadRequest, "MalformedXML")
		return
	}
	s.mu.Lock()
	for _, obj := range request.Objects {
		delete(s.objects, obj.Key)
	}
	s.mu.Unlock()
	writeXML(w, struct {
		XMLName xml.Name `xml:"DeleteResult"`
	}{})
}

func (s *S3) list(w http.ResponseWriter, prefix string) {
	type content struct {
		Key          string
		LastModified string
		ETag         string
		Size         int
	}
	var contents []content
	s.mu.Lock()
	for key, obj := range s.objects {
		if strings.HasPrefix(key, prefix) {
			contents = append(contents, content{key, obj.modified.Format(time.RFC3339), obj.etag, len(obj.data)})
		}
	}
	s.mu.Unlock()
	slices.SortFunc(contents, func(a, b content) int { return strings.Compare(a.Key, b.Key) })
	writeXML(w, struct {
		XMLName     xml.Name `xml:"ListBucketResult"`
		Name        string
		Prefix      string
		KeyCount    int
		IsTruncated bool
		Contents    []content
	}{Name: bucket, Prefix: prefix, KeyCount: len(contents), Contents: contents})
}

// verifyPresigned signs the request again as its client would have, from its
// method, URL, signed headers and length, and compares the signatures.
func verifyPresigned(r *http.Request) error {
	query := r.URL.Query()
	signedAt, err := time.Parse("20060102T150405Z", query.Get("X-Amz-Date"))
	if err != nil {
		return err
	}
	expires, err := strconv.Atoi(query.Get("X-Amz-Expires"))
	if err != nil || time.Now().After(signedAt.Add(time.Duration(expires)*time.Second)) {
		return errors.New("blobtest: presigned link expired")
	}
	unsigned := url.Values{}
	for name, values := range query {
		switch name {
		case "X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Date", "X-Amz-SignedHeaders", "X-Amz-Signature":
		default:
			unsigned[name] = values
		}
	}
	target := url.URL{Scheme: "http", Host: r.Host, Path: r.URL.Path, RawQuery: unsigned.Encode()}
	again, err := http.NewRequest(r.Method, target.String(), nil)
	if err != nil {
		return err
	}
	again.ContentLength = r.ContentLength
	for name := range strings.SplitSeq(query.Get("X-Amz-SignedHeaders"), ";") {
		if name != "host" && name != "content-length" {
			again.Header.Set(name, r.Header.Get(name))
		}
	}
	signer := v4.NewSigner(func(o *v4.SignerOptions) { o.DisableURIPathEscaping = true })
	signed, _, err := signer.PresignHTTP(context.Background(), aws.Credentials{AccessKeyID: keyID, SecretAccessKey: secret},
		again, "UNSIGNED-PAYLOAD", "s3", region, signedAt)
	if err != nil {
		return err
	}
	resigned, err := url.Parse(signed)
	if err != nil {
		return err
	}
	if resigned.Query().Get("X-Amz-Signature") != query.Get("X-Amz-Signature") {
		return errors.New("blobtest: signature does not match")
	}
	return nil
}

// byteRange reads a "bytes=from-[to]" Range header.
func byteRange(header string, size int) (from, to int, ok bool) {
	spec, found := strings.CutPrefix(header, "bytes=")
	if !found {
		return 0, 0, false
	}
	first, last, _ := strings.Cut(spec, "-")
	from, err := strconv.Atoi(first)
	if err != nil || from >= size {
		return 0, 0, false
	}
	to = size - 1
	if last != "" {
		if end, err := strconv.Atoi(last); err == nil && end < to {
			to = end
		}
	}
	return from, to, true
}

// decodeChunked reads an aws-chunked body: "<hex>[;ext]\r\n<data>\r\n"
// chunks up to a zero-length one.
func decodeChunked(raw []byte) ([]byte, error) {
	var out bytes.Buffer
	for {
		line, rest, ok := bytes.Cut(raw, []byte("\r\n"))
		if !ok {
			return nil, errors.New("blobtest: truncated chunk")
		}
		sizeText, _, _ := bytes.Cut(line, []byte(";"))
		size, err := strconv.ParseInt(string(sizeText), 16, 64)
		if err != nil || int64(len(rest)) < size {
			return nil, errors.New("blobtest: bad chunk")
		}
		if size == 0 {
			return out.Bytes(), nil
		}
		out.Write(rest[:size])
		raw = bytes.TrimPrefix(rest[size:], []byte("\r\n"))
	}
}

func writeXML(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/xml")
	_, _ = io.WriteString(w, xml.Header)
	_ = xml.NewEncoder(w).Encode(body)
}

func s3Error(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, "%s<Error><Code>%s</Code></Error>", xml.Header, code)
}
