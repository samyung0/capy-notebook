package httpapi

import (
	"testing"
	"time"
)

// SetUploadBucketBound shortens the bound on each bucket call of an upload's
// complete for one test.
func SetUploadBucketBound(t *testing.T, bound time.Duration) {
	previous := uploadBucketBound
	uploadBucketBound = bound
	t.Cleanup(func() { uploadBucketBound = previous })
}

// The by-id read's caps on ids (internal_documents.go).
const (
	OfficeIDsPerCall = officeIDsPerCall
	OfficeIDBytes    = officeIDBytes
)

// SetMarkingAttemptTimeout shortens the AI's time on one attempt for one test.
func SetMarkingAttemptTimeout(t *testing.T, d time.Duration) {
	previous := markingAttemptTimeout
	markingAttemptTimeout = d
	t.Cleanup(func() { markingAttemptTimeout = previous })
}
