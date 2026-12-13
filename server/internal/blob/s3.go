// The bucket is reached through its S3-compatible API: the user-file bucket on
// Cloudflare R2, the bank buckets on Backblaze B2. Stored paths are object
// keys, never local filesystem paths.
package blob

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/feature/s3/transfermanager"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	s3types "github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go/encoding/httpbinding"
)

// PresignTTL bounds an upload: the PUT and the reservation deadline that
// completion is checked against, so it must cover a slow full-size upload.
// LinkTTL bounds a read link, which the browser fetches as soon as it lands.
// StableLinkTTL bounds an hour-stable link from the hour it was signed in, so
// one minted late in the hour still has an hour to load.
const (
	defaultPresignTTL = 15 * time.Minute
	defaultLinkTTL    = 5 * time.Minute
	StableLinkTTL     = 2 * time.Hour
)

// B2Config contains the bucket's S3 endpoint and key pair. The B2_* names stay
// for the R2 user-file bucket (Q487).
type B2Config struct {
	Endpoint     string
	Region       string
	Bucket       string
	KeyID        string
	AppKey       string
	UsePathStyle bool          // B2 and R2 take virtual-hosted and path-style addressing.
	PresignTTL   time.Duration // 0 → defaultPresignTTL.
	LinkTTL      time.Duration // 0 → defaultLinkTTL.
}

type B2 struct {
	client     *s3.Client
	tm         *transfermanager.Client
	presign    *s3.PresignClient
	bucket     string
	presignTTL time.Duration
	linkTTL    time.Duration
	// Hour-stable links sign outside the SDK stack; see PresignStableGet.
	signer    *v4.Signer
	creds     aws.Credentials
	region    string
	endpoint  url.URL
	pathStyle bool
	now       func() time.Time
}

func NewB2(cfg B2Config) (*B2, error) {
	if cfg.Bucket == "" || cfg.KeyID == "" || cfg.AppKey == "" {
		return nil, errors.New("blob: B2 needs B2_BUCKET, B2_KEY_ID and B2_APP_KEY")
	}
	// The R2 endpoint is <account>.r2.cloudflarestorage.com, or
	// <account>.eu.r2.cloudflarestorage.com for an EU bucket.
	endpoint, err := url.Parse(cfg.Endpoint)
	if err != nil || endpoint.Scheme != "https" ||
		!strings.HasSuffix(endpoint.Hostname(), ".backblazeb2.com") && !strings.HasSuffix(endpoint.Hostname(), ".r2.cloudflarestorage.com") {
		return nil, errors.New("blob: B2_ENDPOINT must be an https://*.backblazeb2.com or https://*.r2.cloudflarestorage.com S3 endpoint")
	}
	// The R2 dashboard shows the S3 API URL with the bucket as its path. Pasted
	// into B2_ENDPOINT, the SDK would prefix every key with it, so only the bare
	// endpoint passes. The error never repeats the value, which may hold a key.
	if endpoint.User != nil || endpoint.RawQuery != "" || endpoint.ForceQuery || endpoint.Fragment != "" ||
		endpoint.Path != "" && endpoint.Path != "/" {
		return nil, errors.New("blob: B2_ENDPOINT must be the bare S3 endpoint, with no bucket path, query, fragment or credentials (the bucket goes in B2_BUCKET)")
	}
	// R2 takes the region auto.
	if cfg.Region == "" {
		return nil, errors.New("blob: B2 needs B2_REGION")
	}
	return newB2(cfg, endpoint)
}

// NewLocalS3 is NewB2 for an S3-compatible store on this machine (MinIO in
// the Go suite's Docker harness): only an http loopback endpoint passes, so
// it never reaches a deployed bucket.
func NewLocalS3(cfg B2Config) (*B2, error) {
	endpoint, err := url.Parse(cfg.Endpoint)
	if err != nil || endpoint.Scheme != "http" || endpoint.Hostname() != "127.0.0.1" {
		return nil, errors.New("blob: a local S3 endpoint must be http://127.0.0.1:<port>")
	}
	if cfg.Bucket == "" || cfg.KeyID == "" || cfg.AppKey == "" || cfg.Region == "" {
		return nil, errors.New("blob: a local S3 store needs its bucket, keys and region")
	}
	cfg.UsePathStyle = true
	return newB2(cfg, endpoint)
}

// newB2 builds the client for a checked endpoint.
func newB2(cfg B2Config, endpoint *url.URL) (*B2, error) {
	opts := s3.Options{
		Region:       cfg.Region,
		Credentials:  credentials.NewStaticCredentialsProvider(cfg.KeyID, cfg.AppKey, ""),
		UsePathStyle: cfg.UsePathStyle,
	}
	if cfg.Endpoint != "" {
		opts.BaseEndpoint = aws.String(cfg.Endpoint)
	}
	ttl := cfg.PresignTTL
	if ttl <= 0 {
		ttl = defaultPresignTTL
	}
	linkTTL := cfg.LinkTTL
	if linkTTL <= 0 {
		linkTTL = defaultLinkTTL
	}
	client := s3.New(opts)
	return &B2{
		client:     client,
		tm:         transfermanager.New(client),
		presign:    s3.NewPresignClient(client),
		bucket:     cfg.Bucket,
		presignTTL: ttl,
		linkTTL:    linkTTL,
		// The SDK's S3 signer settings: S3 keys are escaped once, not twice.
		signer:    v4.NewSigner(func(o *v4.SignerOptions) { o.DisableURIPathEscaping = true }),
		creds:     aws.Credentials{AccessKeyID: cfg.KeyID, SecretAccessKey: cfg.AppKey},
		region:    cfg.Region,
		endpoint:  url.URL{Scheme: endpoint.Scheme, Host: endpoint.Host},
		pathStyle: cfg.UsePathStyle,
		now:       time.Now,
	}, nil
}

// countingReader tracks bytes streamed to the uploader so Put can report size
// without buffering the whole object in memory.
type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

func (s *B2) Put(id string, r io.Reader) (string, int64, error) {
	cr := &countingReader{r: r}
	_, err := s.tm.UploadObject(context.Background(), &transfermanager.UploadObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(id),
		Body:   cr,
	})
	if err != nil {
		return "", 0, err
	}
	return id, cr.n, nil
}

// PutObject sets metadata when publishing immutable public assets.
func (s *B2) PutObject(ctx context.Context, key string, body io.Reader, contentType, cacheControl string) error {
	_, err := s.tm.UploadObject(ctx, &transfermanager.UploadObjectInput{
		Bucket: aws.String(s.bucket), Key: aws.String(key), Body: body,
		ContentType: aws.String(contentType), CacheControl: aws.String(cacheControl),
	})
	return err
}

// PutObjectOnce is one PutObject request: the client's retryer is limited to
// a single attempt for this call only (the shared client keeps its retries
// for everything else). The checksum is the CRC32 transfermanager sends.
func (s *B2) PutObjectOnce(ctx context.Context, key string, body io.ReadSeeker, contentType, cacheControl string) (string, error) {
	out, err := s.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket: aws.String(s.bucket), Key: aws.String(key), Body: body,
		ContentType: aws.String(contentType), CacheControl: aws.String(cacheControl),
		ChecksumAlgorithm: s3types.ChecksumAlgorithmCrc32,
	}, func(o *s3.Options) { o.RetryMaxAttempts = 1 })
	if err != nil {
		return "", err
	}
	return strings.Trim(aws.ToString(out.ETag), `"`), nil
}

// PresignGet mints a time-limited GET URL so the gateway can redirect the
// browser straight to the bucket instead of streaming bytes through itself.
func (s *B2) PresignGet(ctx context.Context, path string) (string, error) {
	req, err := s.PresignGetWithExpiry(ctx, path)
	return req.URL, err
}

// inlineTypes are the formats a read link opens in place, in the app's viewers
// or in a tab: PDF, raster images and audio. SVG is
// an image that can carry script, so it is not one of them.
var inlineTypes = map[string]string{
	".pdf": "application/pdf",
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
	".bmp": "image/bmp", ".ico": "image/x-icon", ".tif": "image/tiff",
	".tiff": "image/tiff", ".heic": "image/heic", ".heif": "image/heif",
	".jp2": "image/jp2",
	".mp3": "audio/mpeg", ".mpga": "audio/mpeg", ".mpeg": "audio/mpeg",
	".wav": "audio/wav", ".m4a": "audio/mp4", ".mp4": "audio/mp4",
	".aac": "audio/aac", ".ogg": "audio/ogg", ".opus": "audio/ogg",
	".flac": "audio/flac", ".webm": "audio/webm",
}

// ReadHeaders is the type and disposition the bucket answers a short-lived
// read link with, from the key's extension and never from the type the
// uploader declared: inline types open in place, everything else downloads.
// SVG keeps its type so <img> still draws it, and downloads when opened.
// Hour-stable thumbnail links carry none of this (PresignStableGet).
func ReadHeaders(key string) (contentType, disposition string) {
	ext := strings.ToLower(path.Ext(key))
	if t, ok := inlineTypes[ext]; ok {
		return t, "inline"
	}
	if ext == ".svg" {
		return "image/svg+xml", "attachment"
	}
	return "application/octet-stream", "attachment"
}

func (s *B2) PresignGetWithExpiry(ctx context.Context, key string) (PresignedGet, error) {
	contentType, disposition := ReadHeaders(key)
	req, err := s.presign.PresignGetObject(ctx, &s3.GetObjectInput{
		Bucket:                     aws.String(s.bucket),
		Key:                        aws.String(key),
		ResponseContentType:        aws.String(contentType),
		ResponseContentDisposition: aws.String(disposition),
	}, s3.WithPresignExpires(s.linkTTL))
	if err != nil {
		return PresignedGet{}, err
	}
	return PresignedGet{URL: req.URL, ExpiresAt: time.Now().UTC().Add(s.linkTTL)}, nil
}

// PresignStableGet signs with the v4 signer directly. The SDK's presign
// stack costs about 130 µs and 550 allocations per URL, and a list signs one
// per row; here the signer's cached signing key leaves one SHA-256 of the
// canonical request and one HMAC. The URL addresses the object the way the
// SDK resolves it (TestPresignStableGetAddressesTheSDKObject).
func (s *B2) PresignStableGet(ctx context.Context, path string) (string, error) {
	u := s.endpoint
	key := httpbinding.EscapePath(path, false)
	if s.pathStyle {
		u.Path = "/" + s.bucket + "/" + path
		u.RawPath = "/" + s.bucket + "/" + key
	} else {
		u.Host = s.bucket + "." + u.Host
		u.Path, u.RawPath = "/"+path, "/"+key
	}
	u.RawQuery = stableExpiresQuery
	req := &http.Request{Method: http.MethodGet, URL: &u, Host: u.Host, Header: http.Header{}}
	signed, _, err := s.signer.PresignHTTP(ctx, s.creds, req, "UNSIGNED-PAYLOAD", "s3",
		s.region, s.now().UTC().Truncate(time.Hour))
	return signed, err
}

// Keep a signed preview in the requesting browser for a signing interval.
// Sign the override too, so older objects with public metadata benefit.
const PreviewCacheControl = "private, max-age=3600"

var stableExpiresQuery = url.Values{
	"X-Amz-Expires":          {strconv.Itoa(int(StableLinkTTL / time.Second))},
	"response-cache-control": {PreviewCacheControl},
}.Encode()

func (s *B2) PresignPut(ctx context.Context, path, contentType string, size int64) (PresignedPut, error) {
	if size <= 0 {
		return PresignedPut{}, errors.New("blob: a browser upload's PUT needs a positive size")
	}
	return s.presignPut(ctx, path, contentType, aws.Int64(size))
}

func (s *B2) PresignOpenPut(ctx context.Context, path, contentType string) (PresignedPut, error) {
	return s.presignPut(ctx, path, contentType, nil)
}

func (s *B2) presignPut(ctx context.Context, path, contentType string, size *int64) (PresignedPut, error) {
	expiresAt := time.Now().UTC().Add(s.presignTTL)
	// The browser sets Content-Length from the body itself; it is only signed.
	in := &s3.PutObjectInput{
		Bucket:        aws.String(s.bucket),
		Key:           aws.String(path),
		ContentType:   aws.String(contentType),
		ContentLength: size,
	}
	req, err := s.presign.PresignPutObject(ctx, in, s3.WithPresignExpires(s.presignTTL))
	if err != nil {
		return PresignedPut{}, err
	}
	headers := map[string]string{"Content-Type": contentType}
	return PresignedPut{URL: req.URL, Headers: headers, ExpiresAt: expiresAt}, nil
}

func (s *B2) Head(ctx context.Context, path string) (ObjectInfo, error) {
	out, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(path),
	})
	var missing *s3types.NotFound
	if errors.As(err, &missing) {
		return ObjectInfo{}, ErrNotFound
	}
	if err != nil {
		return ObjectInfo{}, err
	}
	return ObjectInfo{
		Size:        aws.ToInt64(out.ContentLength),
		ContentType: aws.ToString(out.ContentType),
		ETag:        strings.Trim(aws.ToString(out.ETag), `"`),
	}, nil
}

func (s *B2) ReadPrefix(ctx context.Context, path string, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		return nil, errors.New("blob: prefix size must be positive")
	}
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(path),
		Range:  aws.String("bytes=0-" + strconv.FormatInt(maxBytes-1, 10)),
	})
	if err != nil {
		return nil, err
	}
	defer out.Body.Close()
	return io.ReadAll(io.LimitReader(out.Body, maxBytes))
}

func (s *B2) Open(ctx context.Context, path string) (io.ReadCloser, error) {
	out, err := s.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(path),
	})
	var missing *s3types.NoSuchKey
	if errors.As(err, &missing) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return out.Body, nil
}

// Promote copies an upload from the short-lived incoming prefix to its stable
// source key, then removes the incoming object. Copying is performed inside B2;
// no object bytes pass through the gateway.
func (s *B2) Promote(ctx context.Context, from, to string) error {
	if from == to {
		return nil
	}
	if err := s.Copy(ctx, from, to); err != nil {
		return err
	}
	return s.Delete(ctx, from)
}

// Copy is a server-side CopyObject; the copy keeps the source's metadata
// (content type, Cache-Control).
func (s *B2) Copy(ctx context.Context, from, to string) error {
	_, err := s.client.CopyObject(ctx, &s3.CopyObjectInput{
		Bucket:     aws.String(s.bucket),
		Key:        aws.String(to),
		CopySource: aws.String(url.PathEscape(s.bucket + "/" + from)),
	})
	return err
}

func (s *B2) Delete(ctx context.Context, path string) error {
	_, err := s.client.DeleteObject(ctx, &s3.DeleteObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(path),
	})
	return err
}

func (s *B2) DeleteObjects(ctx context.Context, paths []string) ([]string, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	if len(paths) > DeleteObjectsLimit {
		return nil, fmt.Errorf("blob: %d keys exceeds the batch limit of %d",
			len(paths), DeleteObjectsLimit)
	}
	ids := make([]s3types.ObjectIdentifier, 0, len(paths))
	for _, path := range paths {
		ids = append(ids, s3types.ObjectIdentifier{Key: aws.String(path)})
	}
	out, err := s.client.DeleteObjects(ctx, &s3.DeleteObjectsInput{
		Bucket: aws.String(s.bucket),
		// Quiet mode returns only the failures, which is all the reaper needs.
		Delete: &s3types.Delete{Objects: ids, Quiet: aws.Bool(true)},
	})
	if err != nil {
		return nil, err
	}
	var failed []string
	for _, e := range out.Errors {
		if e.Key != nil {
			failed = append(failed, *e.Key)
		}
	}
	return failed, nil
}

func (s *B2) ListObjects(
	ctx context.Context,
	prefix, token string,
	limit int32,
) (ObjectListing, error) {
	in := &s3.ListObjectsV2Input{Bucket: aws.String(s.bucket)}
	if prefix != "" {
		in.Prefix = aws.String(prefix)
	}
	if token != "" {
		in.ContinuationToken = aws.String(token)
	}
	if limit > 0 {
		in.MaxKeys = aws.Int32(limit)
	}
	out, err := s.client.ListObjectsV2(ctx, in)
	if err != nil {
		return ObjectListing{}, err
	}
	listing := ObjectListing{Keys: make([]ListedObject, 0, len(out.Contents))}
	for _, obj := range out.Contents {
		if obj.Key == nil {
			continue
		}
		item := ListedObject{Key: *obj.Key}
		if obj.Size != nil {
			item.Size = *obj.Size
		}
		if obj.LastModified != nil {
			item.LastModified = *obj.LastModified
		}
		listing.Keys = append(listing.Keys, item)
	}
	if aws.ToBool(out.IsTruncated) && out.NextContinuationToken != nil {
		listing.NextToken = *out.NextContinuationToken
	}
	return listing, nil
}

// HealthCheck verifies the bucket exists and the credentials can reach it.
func (s *B2) HealthCheck(ctx context.Context) error {
	_, err := s.client.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: aws.String(s.bucket)})
	return err
}
