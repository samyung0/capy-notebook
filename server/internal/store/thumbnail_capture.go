package store

import (
	"context"
	"errors"
	"time"
)

// ThumbnailCaptureInterval is the least time between two accepted browser
// captures of one file (openwiki/thumbnails.md, phase 2a).
const ThumbnailCaptureInterval = 60 * time.Second

// ErrThumbnailTooSoon refuses a capture within ThumbnailCaptureInterval of the
// file's last accepted one.
var ErrThumbnailTooSoon = errors.New("thumbnail captured too recently")

// ThumbnailTarget is what a browser capture reads of its live file.
type ThumbnailTarget struct {
	Name string
	Kind string
	// Key is the current thumbnail_key, "" without one.
	Key string
	// PayerID pays for the file and so for its thumbnail, as the files
	// trigger charges it: the uploader, or a submission's billed_to ("" while
	// a submission is charged to no one).
	PayerID string
}

func (s *Store) ThumbnailTarget(ctx context.Context, fileID string) (ThumbnailTarget, error) {
	var t ThumbnailTarget
	err := s.pool.QueryRow(ctx, `SELECT name, kind, COALESCE(thumbnail_key, ''),
		CASE WHEN submission_position IS NULL THEN user_id ELSE COALESCE(billed_to, '') END
		FROM files WHERE id=$1 AND trashed_at IS NULL`, fileID).Scan(&t.Name, &t.Kind, &t.Key, &t.PayerID)
	if isNoRows(err) {
		return t, ErrNotFound
	}
	return t, err
}

// ThumbnailStaleSlack: a capture claimed this soon after the last saved
// change may have been drawn before that change reached its browser (an
// agent's update still on its way), so it does not count as newer.
const ThumbnailStaleSlack = 5 * time.Second

// ThumbnailStale reports whether an Office file's card is older than its
// saved document: a saved change (a stored state or rows: an editor's, an
// agent's or an Undo's) newer than ThumbnailStaleSlack before the last
// accepted capture, or any saved change while the card is still ingest's
// render of the upload (no capture yet). An editor opening the file then
// captures it (Epo 2026-10-14).
func (s *Store) ThumbnailStale(ctx context.Context, fileID string) (bool, error) {
	var stale bool
	err := s.pool.QueryRow(ctx, `SELECT (d.state IS NOT NULL OR d.log_rows > 0)
		  AND (f.thumbnail_captured_at IS NULL
		       OR d.last_edited_at > f.thumbnail_captured_at - make_interval(secs => $2))
		FROM files f JOIN source_documents d ON d.file_id = f.id
		WHERE f.id=$1`, fileID, ThumbnailStaleSlack.Seconds()).Scan(&stale)
	if isNoRows(err) {
		return false, nil
	}
	return stale, err
}

// ThumbnailNeeded reports whether an editor opening the file should draw its
// card (Epo 2026-12-08): it has none, its thumbnail is from before migration
// 0212 (200 px, thumbnail_bytes 0), or, for an Office file, its card is
// older than its saved document (ThumbnailStale).
func (s *Store) ThumbnailNeeded(ctx context.Context, fileID string) (bool, error) {
	var needed bool
	err := s.pool.QueryRow(ctx, `SELECT f.thumbnail_key IS NULL OR f.thumbnail_bytes = 0
		  OR COALESCE((d.state IS NOT NULL OR d.log_rows > 0)
		    AND (f.thumbnail_captured_at IS NULL
		         OR d.last_edited_at > f.thumbnail_captured_at - make_interval(secs => $2)), false)
		FROM files f LEFT JOIN source_documents d ON d.file_id = f.id
		WHERE f.id=$1 AND f.trashed_at IS NULL`, fileID, ThumbnailStaleSlack.Seconds()).Scan(&needed)
	if isNoRows(err) {
		return false, ErrNotFound
	}
	return needed, err
}

// ClaimThumbnailCapture records a capture of the file as accepted now, or
// refuses it with ErrThumbnailTooSoon. The claim is one conditional update,
// so two captures racing each other cannot both pass.
func (s *Store) ClaimThumbnailCapture(ctx context.Context, fileID string) error {
	tag, err := s.pool.Exec(ctx, `UPDATE files SET thumbnail_captured_at=now()
		WHERE id=$1 AND trashed_at IS NULL
		  AND (thumbnail_captured_at IS NULL
		       OR thumbnail_captured_at <= now() - make_interval(secs => $2))`,
		fileID, ThumbnailCaptureInterval.Seconds())
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 1 {
		return nil
	}
	if _, err := s.ThumbnailTarget(ctx, fileID); err != nil {
		return err
	}
	return ErrThumbnailTooSoon
}

// SetFileThumbnail points a live file at a captured key of size bytes,
// charged to the file's payer, which releases the old one through the blob
// reference triggers. A file trashed or deleted
// since takes nothing and the new key is queued for deletion at once; so is
// the key when the update fails.
func (s *Store) SetFileThumbnail(ctx context.Context, fileID, key string, bytes int) error {
	err := s.setFileThumbnail(ctx, fileID, key, bytes)
	if err == nil {
		return nil
	}
	if enqueueErr := s.EnqueueBlobDeletion(ctx, key); enqueueErr != nil {
		return errors.Join(err, enqueueErr)
	}
	return err
}

// EnqueueBlobDeletion queues an object the bucket may hold with no row naming
// it, for the reaper, now; a path still referenced is skipped. It runs past
// the caller's cancellation (a request that ended), so the object is not left
// to the monthly orphan sweep.
func (s *Store) EnqueueBlobDeletion(ctx context.Context, path string) error {
	_, err := s.pool.Exec(context.WithoutCancel(ctx),
		`SELECT blob_enqueue_deletion($1, make_interval(secs => 0))`, path)
	return err
}

func (s *Store) setFileThumbnail(ctx context.Context, fileID, key string, bytes int) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `UPDATE files SET thumbnail_key=$2, thumbnail_bytes=$3
		WHERE id=$1 AND trashed_at IS NULL`, fileID, key, bytes)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		if err := s.EnqueueBlobDeletionTx(ctx, tx, 0, key); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
