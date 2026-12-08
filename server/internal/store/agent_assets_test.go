package store

import (
	"regexp"
	"strings"
	"testing"
)

func TestEditorAssetObjectKeyDoesNotUseOriginalName(t *testing.T) {
	assetID := uid("asset")
	key := EditorAssetObjectKey(assetID, ".png")
	if strings.Contains(key, "private-photo") ||
		!regexp.MustCompile(`^editor-assets/asset_[0-9a-f]{10}/blob_[0-9a-f]{32}\.png$`).MatchString(key) {
		t.Fatalf("unexpected editor asset key %q, want a 128-bit blob id", key)
	}
	if !strings.HasSuffix(key, ".png") {
		t.Fatalf("object key lost validated extension: %q", key)
	}
}
