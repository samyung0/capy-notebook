package store

import (
	"context"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

// A browser capture lands on a live file only: a file trashed after the
// bucket write takes nothing, and the new key goes to the deletion outbox at
// once instead of waiting for the orphan sweep.
func TestSetFileThumbnailQueuesAKeyNoFileTakes(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	ownerID := newBlobTestUser(t, s, "u_capture")
	ws, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Captures", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	file, err := s.createReadyFile(ctx, ws.ID, ownerID, "deck.pptx", "slides", nil, "", 100,
		"sources/"+uid("blob"))
	if err != nil {
		t.Fatal(err)
	}
	live := "thumbs/" + file.ID + "/" + uid("sha") + ".webp"
	if err := s.SetFileThumbnail(ctx, file.ID, live, 10); err != nil {
		t.Fatal(err)
	}
	if got := blobRefCount(t, s, live); got != 1 {
		t.Fatalf("live capture refs = %d, want 1", got)
	}
	if _, err := s.TrashFile(ctx, ownerID, file.ID, AgentOperation{}); err != nil {
		t.Fatal(err)
	}
	late := "thumbs/" + file.ID + "/" + uid("sha") + ".webp"
	if err := s.SetFileThumbnail(ctx, file.ID, late, 10); err != nil {
		t.Fatal(err)
	}
	if !blobQueued(t, s, late) {
		t.Fatal("a capture of a trashed file was not queued for deletion")
	}
	if blobQueued(t, s, live) {
		t.Fatal("the trashed file's own thumbnail was queued")
	}
}

// Open lists pick a capture up through the workspace tree event on
// thumbnail_key (migration 0073); claiming the capture interval stays silent.
func TestThumbnailCaptureRaisesOneTreeEvent(t *testing.T) {
	s := openAccessTestStore(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ownerID := newBlobTestUser(t, s, "u_capture_event")
	ws, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Capture events", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	file, err := s.createReadyFile(ctx, ws.ID, ownerID, "sheet.xlsx", "sheet", nil, "", 100,
		"sources/"+uid("blob"))
	if err != nil {
		t.Fatal(err)
	}
	events := make(chan string, 8)
	listening := make(chan struct{})
	failed := make(chan error, 1)
	go func() {
		failed <- s.ListenWorkspaceTree(ctx, func() { close(listening) }, func(workspaceID, kind string) {
			if workspaceID == ws.ID {
				events <- kind
			}
		})
	}()
	select {
	case <-listening:
	case err := <-failed:
		t.Fatal(err)
	}
	if err := s.ClaimThumbnailCapture(ctx, file.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.SetFileThumbnail(ctx, file.ID, "thumbs/"+file.ID+"/"+uid("sha")+".webp", 10); err != nil {
		t.Fatal(err)
	}
	select {
	case kind := <-events:
		if kind != "files" {
			t.Fatalf("tree event kind = %q", kind)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no tree event for the capture")
	}
	select {
	case kind := <-events:
		t.Fatalf("a second tree event (%q): the interval claim is not silent", kind)
	case <-time.After(300 * time.Millisecond):
	}
}

// An Office file's card is stale once a saved change is newer than its last
// accepted capture, less ThumbnailStaleSlack (a capture claimed just after a
// change may not hold it); with no capture yet (ingest's render of the
// upload), once any change is saved. An open session without a saved change
// is not.
func TestThumbnailStaleFollowsTheLastSavedChange(t *testing.T) {
	testdb.SkipWhileFilesViewOnly(t)
	s := openAccessTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "stale_owner")
	_, file := sourceTestFile(t, s, owner, "plan.docx", "doc")
	stale := func(want bool, what string) {
		t.Helper()
		if got, err := s.ThumbnailStale(ctx, file.ID); err != nil || got != want {
			t.Fatalf("%s: stale = %v %v, want %v", what, got, err, want)
		}
	}
	stale(false, "never opened")
	doc := sourceTestSeed(t, s, owner, file.ID)
	stale(false, "opened, nothing saved")
	save := func() {
		t.Helper()
		if _, err := s.SaveSourceCheckpoint(ctx, file.ID, sourceTestSave(doc, owner, "state-"+uid("s"))); err != nil {
			t.Fatal(err)
		}
		var err error
		if doc, err = s.SourceSession(ctx, owner, file.ID); err != nil {
			t.Fatal(err)
		}
	}
	save()
	stale(true, "no capture, a saved change")
	// A capture claimed now, `after` the last saved change.
	captured := func(after time.Duration) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, `UPDATE files SET thumbnail_captured_at = now() WHERE id = $1`, file.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := s.pool.Exec(ctx, `UPDATE source_documents SET last_edited_at = now() - make_interval(secs => $2)
			WHERE file_id = $1`, file.ID, after.Seconds()); err != nil {
			t.Fatal(err)
		}
	}
	captured(ThumbnailStaleSlack - time.Second)
	stale(true, "captured within the slack after the last change")
	captured(ThumbnailStaleSlack + time.Second)
	stale(false, "captured past the slack after the last change")
	save()
	stale(true, "a change saved after the capture")
}

// Thumbnails are charged to their item's payer (Epo 2026-12-08, migration
// 0212): a file's capture and a canvas's drawing add their bytes, a new one
// replaces the old one's, a trashed file keeps its charge and the purge gives
// it back; reconciliation recounts what the triggers booked.
func TestThumbnailsAreChargedToTheirPayer(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	ownerID := newBlobTestUser(t, s, "u_thumb_bill")
	ws, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Billed thumbnails", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	base := chargeTestCharged(t, s, ownerID)
	file, err := s.createReadyFile(ctx, ws.ID, ownerID, "deck.pptx", "slides", nil, "", 100,
		"sources/"+uid("blob"))
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetFileThumbnail(ctx, file.ID, "thumbs/"+file.ID+"/"+uid("sha")+".webp", 3000); err != nil {
		t.Fatal(err)
	}
	if got := chargeTestCharged(t, s, ownerID) - base; got != 100+3000 {
		t.Fatalf("file with thumbnail charged %d, want 3100", got)
	}
	if err := s.SetFileThumbnail(ctx, file.ID, "thumbs/"+file.ID+"/"+uid("sha")+".webp", 5000); err != nil {
		t.Fatal(err)
	}
	if got := chargeTestCharged(t, s, ownerID) - base; got != 100+5000 {
		t.Fatalf("after a new capture charged %d, want 5100", got)
	}

	canvas, err := s.CreateCanvas(ctx, ownerID, "Board", ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	withCanvas := chargeTestCharged(t, s, ownerID)
	if needed, err := s.CanvasThumbnailNeeded(ctx, canvas.ID); err != nil || !needed {
		t.Fatalf("a new canvas needs a card: %v %v", needed, err)
	}
	// Its board last saved a minute ago: past the slack, so this drawing is
	// newer than it.
	if _, err := s.pool.Exec(ctx, `UPDATE materials SET updated_at=now() - interval '1 minute' WHERE id=$1`,
		canvas.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.ClaimCanvasThumbnailCapture(ctx, canvas.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.ClaimCanvasThumbnailCapture(ctx, canvas.ID); err != ErrThumbnailTooSoon {
		t.Fatalf("a second claim within the interval: %v", err)
	}
	key := "thumbs/" + canvas.ID + "/" + uid("sha") + ".webp"
	if err := s.SetCanvasThumbnail(ctx, canvas.ID, key, 4000); err != nil {
		t.Fatal(err)
	}
	if got := chargeTestCharged(t, s, ownerID) - withCanvas; got != 4000 {
		t.Fatalf("canvas drawing charged %d, want 4000", got)
	}
	if got := blobRefCount(t, s, key); got != 1 {
		t.Fatalf("canvas thumbnail refs = %d, want 1", got)
	}
	if needed, err := s.CanvasThumbnailNeeded(ctx, canvas.ID); err != nil || needed {
		t.Fatalf("a freshly drawn canvas needs no card: %v %v", needed, err)
	}
}

// An editor opening a file draws its card when it has none or one from
// before charged captures (thumbnail_bytes 0), not when it has a current one.
func TestThumbnailNeededForMissingAndOldCards(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	ownerID := newBlobTestUser(t, s, "u_thumb_needed")
	ws, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Needed thumbnails", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	file, err := s.createReadyFile(ctx, ws.ID, ownerID, "notes.pdf", "pdf", nil, "", 100,
		"sources/"+uid("blob"))
	if err != nil {
		t.Fatal(err)
	}
	needed := func() bool {
		t.Helper()
		got, err := s.ThumbnailNeeded(ctx, file.ID)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if !needed() {
		t.Fatal("a file without a card does not need one")
	}
	if _, err := s.pool.Exec(ctx, `UPDATE files SET thumbnail_key=$2 WHERE id=$1`,
		file.ID, "thumbs/"+file.ID+"/"+uid("sha")+".webp"); err != nil {
		t.Fatal(err)
	}
	if !needed() {
		t.Fatal("a 200 px card from before migration 0212 does not need redrawing")
	}
	if err := s.SetFileThumbnail(ctx, file.ID, "thumbs/"+file.ID+"/"+uid("sha")+".webp", 2000); err != nil {
		t.Fatal(err)
	}
	if needed() {
		t.Fatal("a current card still needs drawing")
	}
}
