package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// Canvas thumbnails (Epo 2026-12-08, migration 0212): the board as a browser
// editing it draws it, stored at thumbs/{material id}/{sha256}.webp and
// charged to the canvas's payer, as a file's capture is.

// CanvasThumbnailKey is the canvas's current key, "" without one.
func (s *Store) CanvasThumbnailKey(ctx context.Context, materialID string) (string, error) {
	var key string
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(thumbnail_key, '') FROM materials
		WHERE id=$1 AND kind='canvas' AND trashed_at IS NULL`, materialID).Scan(&key)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	return key, err
}

// CanvasThumbnailNeeded: the canvas has no card, one from before it took
// charged captures, or one older than its last saved board (with the files'
// slack).
func (s *Store) CanvasThumbnailNeeded(ctx context.Context, materialID string) (bool, error) {
	var needed bool
	err := s.pool.QueryRow(ctx, `SELECT thumbnail_key IS NULL OR thumbnail_bytes = 0
		  OR thumbnail_captured_at IS NULL
		  OR updated_at > thumbnail_captured_at - make_interval(secs => $2)
		FROM materials WHERE id=$1 AND kind='canvas' AND trashed_at IS NULL`,
		materialID, ThumbnailStaleSlack.Seconds()).Scan(&needed)
	if isNoRows(err) {
		return false, ErrNotFound
	}
	return needed, err
}

// ClaimCanvasThumbnailCapture is ClaimThumbnailCapture for a canvas.
func (s *Store) ClaimCanvasThumbnailCapture(ctx context.Context, materialID string) error {
	tag, err := s.pool.Exec(ctx, `UPDATE materials SET thumbnail_captured_at=now()
		WHERE id=$1 AND kind='canvas' AND trashed_at IS NULL
		  AND (thumbnail_captured_at IS NULL
		       OR thumbnail_captured_at <= now() - make_interval(secs => $2))`,
		materialID, ThumbnailCaptureInterval.Seconds())
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 1 {
		return nil
	}
	if _, err := s.CanvasThumbnailKey(ctx, materialID); err != nil {
		return err
	}
	return ErrThumbnailTooSoon
}

// SetCanvasThumbnail points a live canvas at a captured key of size bytes,
// releasing the old key through the blob reference triggers. A canvas gone
// or trashed since takes nothing, and the key is queued for deletion at once,
// as it is when the update fails. It leaves updated_at alone: the card is not
// a change to the canvas.
func (s *Store) SetCanvasThumbnail(ctx context.Context, materialID, key string, bytes int) error {
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE materials SET thumbnail_key=$2, thumbnail_bytes=$3
			WHERE id=$1 AND kind='canvas' AND trashed_at IS NULL`, materialID, key, bytes)
		if err != nil || tag.RowsAffected() > 0 {
			return err
		}
		return s.EnqueueBlobDeletionTx(ctx, tx, 0, key)
	})
	if err != nil {
		if enqueueErr := s.EnqueueBlobDeletion(ctx, key); enqueueErr != nil {
			return errors.Join(err, enqueueErr)
		}
	}
	return err
}
