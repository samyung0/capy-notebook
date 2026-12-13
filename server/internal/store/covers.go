package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/cover"
)

// Covers (Epo 2026-12-05, "Cards and banners"): workspaces, item banks,
// quizzes and flashcard sets take card art (package cover), set through each
// item's details patch by whoever edits its details. An image cover shows an
// uploaded image: an editor asset of purpose 'cover' owned by the item (a
// workspace's names the workspace alone, a material's the material, a bank's
// item_bank_id), uploaded through the item's cover-uploads route and charged
// to its uploader. A finished upload waits in the trash until a cover names
// it (PurgeTrashedEditorAssets takes one never used); a cover change deletes
// the image the old cover showed, which releases its blob reference and its
// payer's bytes. A copy of the item (a clone, a duplicate) gets its own row
// over the shared image, charged to whoever copies it. An image may go while
// its cover still names it (its payer deletes it from their Files page, or
// their account is purged): the cover keeps its style and colour, reads give
// it no link, and saving it again is allowed (syncCoverTx).

var (
	// ErrCoverImage refuses an image cover whose image is not a finished
	// cover upload of the item's own.
	ErrCoverImage = errors.New("an image cover names a finished cover upload of the same item")
	// ErrCoverKind refuses a cover on a material other than a note, a quiz or
	// a flashcard set.
	ErrCoverKind = errors.New("only a note, a quiz or a flashcard set takes a cover")
)

// TakesCover is whether a material of kind takes a cover: a note's shows as
// its page's banner (Epo 2026-12-08), a quiz's or set's on its card too.
func TakesCover(kind MaterialKind) bool {
	return kind == MaterialNote || kind == MaterialQuiz || kind == MaterialFlashcards
}

// coverOwner is the item a cover image belongs to: a bank, a material (and
// its workspace, which the material's other assets also name) or a workspace
// alone.
type coverOwner struct {
	workspaceID, materialID, bankID string
}

func (o coverOwner) id() string {
	switch {
	case o.bankID != "":
		return o.bankID
	case o.materialID != "":
		return o.materialID
	}
	return o.workspaceID
}

// where keeps the owner's own editor assets, the owner's id being arg.
func (o coverOwner) where(arg string) string {
	switch {
	case o.bankID != "":
		return `item_bank_id=` + arg
	case o.materialID != "":
		return `material_id=` + arg
	}
	return `workspace_id=` + arg + ` AND material_id IS NULL AND assignment_id IS NULL`
}

// A workspace may keep two independent artwork uploads. Never prune an
// uncommitted draft, which is still in the trash until its form saves.
func activateArtworkTx(ctx context.Context, tx pgx.Tx, o coverOwner, id string) error {
	tag, err := tx.Exec(ctx, `UPDATE editor_assets SET trashed_at=NULL
		WHERE id=$2 AND purpose='cover' AND status='ready' AND `+o.where("$1"), o.id(), id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrCoverImage
	}
	return nil
}

func pruneArtworkTx(ctx context.Context, tx pgx.Tx, o coverOwner, c *cover.Cover, icon string) error {
	banner := ""
	if c.IsImage() {
		banner = c.Asset
	}
	_, err := tx.Exec(ctx, `DELETE FROM editor_assets
		WHERE purpose='cover' AND status='ready' AND trashed_at IS NULL AND id NOT IN ($2,$3) AND `+o.where("$1"), o.id(), banner, icon)
	return err
}

// A metadata save can resend an unchanged image even after its payer deleted it.
func syncCoverTx(ctx context.Context, tx pgx.Tx, o coverOwner, stored, c *cover.Cover) error {
	if keepsImage(stored, c) {
		return nil
	}
	if c.IsImage() {
		if err := activateArtworkTx(ctx, tx, o, c.Asset); err != nil {
			return err
		}
	}
	return pruneArtworkTx(ctx, tx, o, c, "")
}

// keepsImage says whether c names the image of the stored cover.
func keepsImage(stored, c *cover.Cover) bool {
	return c.IsImage() && stored.IsImage() && c.Asset == stored.Asset
}

// copyCoverTx is a copy's cover (a clone's, a duplicate's) from the source's
// c: a style cover as it is, an image cover over a new row of the image owned
// by to and charged to payerID past the storage gate, as clones copy editor
// assets. An image cover whose image is gone, or is not from's, copies as
// none.
func (s *Store) copyCoverTx(ctx context.Context, tx pgx.Tx, c *cover.Cover, from, to coverOwner, payerID string) (*cover.Cover, error) {
	if !c.IsImage() {
		return c.Stored(), nil
	}
	var name, path, contentType, etag string
	var size int64
	// Share-locking the source holds off its deletion, so the copied path
	// still has a blob reference when the copy adds its own.
	err := tx.QueryRow(ctx, `SELECT name, object_path, content_type, COALESCE(etag,''), size_bytes
		FROM editor_assets WHERE id=$2 AND purpose='cover' AND status='ready' AND trashed_at IS NULL
			AND `+from.where("$1")+` FOR SHARE`, from.id(), c.Asset).
		Scan(&name, &path, &contentType, &etag, &size)
	if isNoRows(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if err := lockCloneBlobPathsTx(ctx, tx, []string{path}); err != nil {
		return nil, err
	}
	if err := s.gateStorageTx(ctx, tx, payerID, size); err != nil {
		return nil, err
	}
	id := uid("asset")
	if _, err := tx.Exec(ctx, `INSERT INTO editor_assets
		(id, workspace_id, material_id, item_bank_id, user_id, created_by, name, purpose, object_path,
		 content_type, size_bytes, status, etag, completed_at)
		VALUES ($1,$2,$3,$4,$5,$5,$6,'cover',$7,$8,$9,'ready',$10,now())`,
		id, nullStr(to.workspaceID), nullStr(to.materialID), nullStr(to.bankID), payerID, name, path,
		contentType, size, nullStr(etag)); err != nil {
		return nil, err
	}
	out := c.Stored()
	out.Asset = id
	return out, nil
}

// cloneMaterialCoverTx gives a material's copy, already inserted as to, the
// source's cover (copyCoverTx).
func (s *Store) cloneMaterialCoverTx(ctx context.Context, tx pgx.Tx, src Material, to coverOwner, payerID string) error {
	if src.Cover == nil {
		return nil
	}
	c, err := s.copyCoverTx(ctx, tx, src.Cover, coverOwner{materialID: src.ID}, to, payerID)
	if err != nil || c == nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE materials SET cover=$2 WHERE id=$1`, to.materialID, c)
	return err
}

// CoverImageKeys maps each of ids that names a live cover image to its
// object, for the read handlers to sign into ImageURL.
func (s *Store) CoverImageKeys(ctx context.Context, ids []string) (map[string]string, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, object_path FROM editor_assets
		WHERE id = ANY($1) AND purpose='cover' AND status='ready' AND trashed_at IS NULL`, ids)
	if err != nil {
		return nil, err
	}
	keys := map[string]string{}
	var id, key string
	_, err = pgx.ForEachRow(rows, []any{&id, &key}, func() error {
		keys[id] = key
		return nil
	})
	return keys, err
}
