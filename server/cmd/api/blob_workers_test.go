package main

import (
	"context"
	"slices"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/blob"
)

type modelBucket struct {
	blob.Store
	deleted []string
}

func (b *modelBucket) DeleteObjects(_ context.Context, keys []string) ([]string, error) {
	b.deleted = append(b.deleted, keys...)
	if slices.Contains(keys, "a.model.png.json") {
		return []string{"a.model.png.json"}, nil
	}
	return nil, nil
}

func TestReapModelPicture(t *testing.T) {
	b := &modelBucket{}
	failed, err := deleteClaimedObjects(context.Background(), b, []string{"a.model.png", "b.webp", "c.model.webp"})
	if err != nil || !slices.Equal(failed, []string{"a.model.png"}) || !slices.Equal(b.deleted, []string{"a.model.png.json", "c.model.webp.json", "a.model.png", "b.webp", "c.model.webp"}) {
		t.Fatalf("deleted %v, failed %v, err %v", b.deleted, failed, err)
	}
}

func TestBlobSweepCoversOfficePreviews(t *testing.T) {
	for _, prefix := range sweptPrefixes {
		if prefix == "previews/" {
			return
		}
	}
	t.Fatal("report-only blob sweep does not cover previews/")
}

func TestBlobSweepCoversDerivedTextCrashOrphans(t *testing.T) {
	for _, prefix := range sweptPrefixes {
		if prefix == "derived-text/" {
			return
		}
	}
	t.Fatal("report-only blob sweep does not cover derived-text/")
}

func TestBlobSweepCoversParseBundleCrashOrphans(t *testing.T) {
	for _, prefix := range sweptPrefixes {
		if prefix == "parse-bundles/" {
			return
		}
	}
	t.Fatal("report-only blob sweep does not cover parse-bundles/")
}

func TestBlobSweepCoversDrawingOrphans(t *testing.T) {
	for _, prefix := range sweptPrefixes {
		if prefix == "drawings/" {
			return
		}
	}
	t.Fatal("report-only blob sweep does not cover drawings/")
}
