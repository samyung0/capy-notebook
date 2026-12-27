package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

func (s *Store) MaterialRoom(ctx context.Context, materialID string) (string, error) {
	var schema int
	// A never-bootstrapped material lives at schema 1 + its restore count, so a
	// token minted before a trash cannot reconnect after the restore through
	// the implicit schema-1 room. The eviction trigger names rooms the same way.
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(
		(SELECT room_schema FROM material_yjs_documents WHERE material_id=$1), 1 + trash_restores)
		FROM materials WHERE id=$1 AND trashed_at IS NULL`, materialID).Scan(&schema)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("material:%s:schema:%d", materialID, schema), nil
}

// StoredYjsState is a material document's stored Yjs state: the room it is
// of, the stored version it is at, and its base followed by its log's rows.
type StoredYjsState struct {
	Room    string
	Version int64
	Updates [][]byte
}

// MaterialStoredState reads a live material's stored content document, or a
// quiz's keys document (todo-collab-memory.md decision 5 B): what a writer
// whose room the collaboration server refused for memory edits on until it
// loads. The base, the rows and the version are of one snapshot. A material
// whose room never loaded has no Yjs rows (its first load seeds them from
// its content): not found.
func (s *Store) MaterialStoredState(ctx context.Context, materialID string, keys bool) (StoredYjsState, error) {
	query := `SELECT d.room_schema, d.stored_version, d.state,
			ARRAY(SELECT u.update FROM material_yjs_updates u WHERE u.material_id=d.material_id ORDER BY u.seq)
		FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id
		WHERE d.material_id=$1 AND m.trashed_at IS NULL`
	if keys {
		query = `SELECT d.room_schema, d.stored_version, k.state,
			ARRAY(SELECT u.update FROM material_yjs_key_updates u WHERE u.material_id=k.material_id ORDER BY u.seq)
		FROM material_yjs_keys k JOIN material_yjs_documents d ON d.material_id=k.material_id
			JOIN materials m ON m.id=k.material_id
		WHERE k.material_id=$1 AND m.trashed_at IS NULL`
	}
	var schema int
	var state StoredYjsState
	var base []byte
	var rows [][]byte
	err := s.pool.QueryRow(ctx, query, materialID).Scan(&schema, &state.Version, &base, &rows)
	if isNoRows(err) {
		return StoredYjsState{}, ErrNotFound
	}
	if err != nil {
		return StoredYjsState{}, err
	}
	state.Room = fmt.Sprintf("material:%s:schema:%d", materialID, schema)
	if keys {
		state.Room = "keys:" + strings.TrimPrefix(state.Room, "material:")
	}
	state.Updates = append([][]byte{base}, rows...)
	return state, nil
}

// MaterialParentID is the note an embedded quiz or flashcard set belongs to,
// "" for any other material: its collaboration token names the note, inside
// whose channel its rooms join (Epo 2026-10-20).
func (s *Store) MaterialParentID(ctx context.Context, materialID string) (string, error) {
	var parent *string
	err := s.pool.QueryRow(ctx, `SELECT parent_material_id FROM materials WHERE id=$1`, materialID).Scan(&parent)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	if err != nil || parent == nil {
		return "", err
	}
	return *parent, nil
}

// ProjectedMaterial is a material row's numbers after a projection.
type ProjectedMaterial struct {
	ID        string
	Revision  int64
	SizeBytes int64
	NodeCount int
	MaxDepth  int
	UpdatedAt time.Time
}

// SetMaterialEditor records who made a material's last room edit, which a
// projection names (Epo 2026-12-08). An account deleted since leaves the
// row as it was.
func (s *Store) SetMaterialEditor(ctx context.Context, materialID, userID string) error {
	_, err := s.pool.Exec(ctx, `UPDATE materials SET updated_by=$2
		WHERE id=$1 AND updated_by IS DISTINCT FROM $2
		  AND EXISTS (SELECT 1 FROM users WHERE id=$2)`, materialID, userID)
	return err
}

// ProjectMaterialContent advances the validated JSON read model from a Y.Doc
// version that the collaboration service has already durably stored. The
// caller parsed the content once into the projection; everything here reads
// it, and nothing reads the stored content back. assetIDs are editor assets
// the live documents reference beyond the projection (a quiz's incomplete
// questions), which the asset prune keeps.
func (s *Store) ProjectMaterialContent(
	ctx context.Context,
	materialID string,
	projection materialdoc.Projection,
	yjsVersion int64,
	assetIDs []string,
) (ProjectedMaterial, error) {
	if yjsVersion < 1 {
		return ProjectedMaterial{}, fmt.Errorf("%w: invalid Yjs version", materialdoc.ErrInvalid)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ProjectedMaterial{}, err
	}
	defer tx.Rollback(ctx)

	// Serialize persistence, projection and folds for this material. The
	// collaboration service takes the same transaction-scoped advisory lock
	// before touching the Y.Doc, which also keeps our row-lock order aligned.
	if _, err := tx.Exec(ctx,
		`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, materialID); err != nil {
		return ProjectedMaterial{}, err
	}
	var workspaceID *string
	var payerID, kind string
	if err := tx.QueryRow(ctx, `SELECT workspace_id, owner_user_id, kind
		FROM materials WHERE id=$1 AND trashed_at IS NULL`, materialID).
		Scan(&workspaceID, &payerID, &kind); err != nil {
		if isNoRows(err) {
			return ProjectedMaterial{}, ErrNotFound
		}
		return ProjectedMaterial{}, err
	}
	ownerID := payerID
	if workspaceID != nil {
		ownerID, err = s.storageOwnerTx(ctx, tx, *workspaceID)
		if err != nil {
			return ProjectedMaterial{}, err
		}
	}
	// A projection is still a material write even though it is authenticated by
	// the collaboration service rather than a user session. Serialize its final
	// admission with suspension and account deletion so queued projections
	// cannot cross either boundary. The payer, charged by size_bytes, is
	// locked with the owner (uploader pays), as the collaboration server does.
	if err := s.lockAccountSessionsTx(ctx, tx, ownerID, payerID); err != nil {
		return ProjectedMaterial{}, err
	}

	var storedVersion, projectedVersion int64
	var projectedSHA256 []byte
	if err := tx.QueryRow(ctx, `SELECT stored_version, projected_version, projected_sha256
		FROM material_yjs_documents WHERE material_id=$1 FOR UPDATE`, materialID).
		Scan(&storedVersion, &projectedVersion, &projectedSHA256); err != nil {
		if isNoRows(err) {
			return ProjectedMaterial{}, ErrNotFound
		}
		return ProjectedMaterial{}, err
	}
	if yjsVersion > storedVersion {
		return ProjectedMaterial{}, ErrConflict
	}
	// A canvas's projection at the version already projected still replaces
	// the stored one when its content differs (Epo 2026-11-26): between folds
	// the room sends a superset of the board's images, and the projection
	// after a fold, at the same version when nothing was stored since, is the
	// exact list. The room sends one material's projections one at a time,
	// each read after the last one's answer, so the later is the newer.
	if yjsVersion < projectedVersion || (yjsVersion == projectedVersion && kind != "canvas") {
		return commitProjected(ctx, tx, materialID)
	}

	var lockedOwnerID string
	var revision int64
	if err := tx.QueryRow(ctx, `SELECT revision, owner_user_id
		FROM materials WHERE id=$1 AND trashed_at IS NULL FOR UPDATE`, materialID).
		Scan(&revision, &lockedOwnerID); err != nil {
		if isNoRows(err) {
			return ProjectedMaterial{}, ErrNotFound
		}
		return ProjectedMaterial{}, err
	}
	if lockedOwnerID != payerID {
		return ProjectedMaterial{}, ErrConflict
	}
	// Once a material has a Yjs document only this projection writes
	// materials.content (UpdateMaterial writes it only while there is none), so
	// the hash of what the last projection wrote or found stands for the stored
	// content. The row's first projection compares the jsonb instead.
	digest := sha256.Sum256([]byte(projection.Raw))
	unchanged := bytes.Equal(projectedSHA256, digest[:])
	if projectedSHA256 == nil {
		if err := tx.QueryRow(ctx, `SELECT content = $2::jsonb FROM materials WHERE id=$1`,
			materialID, projection.Raw).Scan(&unchanged); err != nil {
			return ProjectedMaterial{}, err
		}
	}
	// Retries and repeated stores of a settled document project identical JSON.
	// Advance the watermark without inventing a revision nobody authored.
	if unchanged {
		if _, err := tx.Exec(ctx, `UPDATE material_yjs_documents
			SET projected_version=$2, projected_sha256=$3, projection_error=NULL, projected_at=now()
			WHERE material_id=$1`, materialID, yjsVersion, digest[:]); err != nil {
			return ProjectedMaterial{}, err
		}
		return commitProjected(ctx, tx, materialID)
	}
	if err := projection.ValidateKind(kind); err != nil {
		_, _ = tx.Exec(ctx, `UPDATE material_yjs_documents
			SET projection_error=$2, updated_at=now() WHERE material_id=$1`,
			materialID, err.Error())
		return ProjectedMaterial{}, err
	}
	// The pictures on a quiz's canvases are its own and fit a board (P8): the
	// room checks their count and shape, not their rows. Refused as a shape
	// is: the stored content stays at the last projection that passed.
	if kind == "quiz" {
		if err := checkCanvasPicturesTx(ctx, tx, projection.CanvasPictureIDs(), func(asset EditorAsset) bool {
			return asset.MaterialID == materialID
		}); err != nil {
			_, _ = tx.Exec(ctx, `UPDATE material_yjs_documents
				SET projection_error=$2, updated_at=now() WHERE material_id=$1`,
				materialID, err.Error())
			return ProjectedMaterial{}, err
		}
	}
	// A quiz's two live documents count together against the limits in the
	// collaboration service (live-items REVIEW1 S3). The backstop: a quiz
	// projection over a limit is refused unless it shrank from the stored
	// content.
	if kind == "quiz" {
		if limitErr := projection.Metrics.LimitError(); limitErr != nil {
			var storedNodes, storedDepth, storedBytes int
			if err := tx.QueryRow(ctx, `SELECT node_count, max_depth, octet_length(content::text)
				FROM materials WHERE id=$1`, materialID).
				Scan(&storedNodes, &storedDepth, &storedBytes); err != nil {
				return ProjectedMaterial{}, err
			}
			m := projection.Metrics
			if m.NodeCount > storedNodes || m.MaxDepth > storedDepth || m.SizeBytes > storedBytes {
				_, _ = tx.Exec(ctx, `UPDATE material_yjs_documents
					SET projection_error=$2, updated_at=now() WHERE material_id=$1`,
					materialID, limitErr.Error())
				return ProjectedMaterial{}, limitErr
			}
		}
	}
	// Otherwise deliberately no metrics.LimitError() here. The collaboration service is
	// the write gate for room content and already refused every update that
	// grows an over-limit document; what reaches this projection is either
	// within the caps or a shrink that recovers towards them. Re-rejecting it
	// would strand materials.content behind the authoritative Y.Doc for exactly
	// the documents that are trying to get back under the limit.
	preview, err := projection.Preview(kind)
	if err != nil {
		return ProjectedMaterial{}, err
	}
	projected := ProjectedMaterial{
		ID:        materialID,
		Revision:  revision + 1,
		NodeCount: projection.Metrics.NodeCount,
		MaxDepth:  projection.Metrics.MaxDepth,
		UpdatedAt: time.Now().UTC(),
	}
	if err := tx.QueryRow(ctx, `UPDATE materials
		SET content=$2, node_count=$3, max_depth=$4, revision=$5, updated_at=$6, preview=$7, `+noteIndexDirtySQL+`
		WHERE id=$1 AND trashed_at IS NULL RETURNING size_bytes, updated_at`, materialID,
		json.RawMessage(projection.Raw), projected.NodeCount, projected.MaxDepth,
		projected.Revision, projected.UpdatedAt, preview).Scan(&projected.SizeBytes, &projected.UpdatedAt); err != nil {
		return ProjectedMaterial{}, err
	}
	if kind == "quiz" || kind == "flashcards" {
		if err := markParentNoteDirtyTx(ctx, tx, materialID); err != nil {
			return ProjectedMaterial{}, err
		}
	}
	if kind == "flashcards" {
		cards, err := materialdoc.ExtractFlashcards(projection.Raw)
		if err != nil {
			return ProjectedMaterial{}, err
		}
		cardIDs := make([]string, len(cards))
		for i, card := range cards {
			cardIDs[i] = card.ID
		}
		if err := syncFlashcardCardsTx(ctx, tx, materialID, cardIDs); err != nil {
			return ProjectedMaterial{}, err
		}
	}
	if kind == "note" {
		if err := reconcileEmbeddedTx(ctx, tx, materialID, projection.MaterialRefs(), ""); err != nil {
			return ProjectedMaterial{}, err
		}
	}
	if err := pruneMaterialAssetsTx(ctx, tx, materialID,
		append(projection.EditorAssetIDs(), assetIDs...)); err != nil {
		return ProjectedMaterial{}, err
	}
	if err := syncFilmLinksTx(ctx, tx, materialID, "", projection.FilmFileIDs()); err != nil {
		return ProjectedMaterial{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE material_yjs_documents
		SET projected_version=$2, projected_sha256=$3, projection_error=NULL, projected_at=$4
		WHERE material_id=$1`, materialID, yjsVersion, digest[:], projected.UpdatedAt); err != nil {
		return ProjectedMaterial{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ProjectedMaterial{}, err
	}
	return projected, nil
}

// commitProjected commits a projection that left the material row as it was
// and answers the row's numbers, without its content.
func commitProjected(ctx context.Context, tx pgx.Tx, materialID string) (ProjectedMaterial, error) {
	projected := ProjectedMaterial{ID: materialID}
	if err := tx.QueryRow(ctx, `SELECT revision, size_bytes, node_count, max_depth, updated_at
		FROM materials WHERE id=$1`, materialID).Scan(&projected.Revision, &projected.SizeBytes,
		&projected.NodeCount, &projected.MaxDepth, &projected.UpdatedAt); err != nil {
		return ProjectedMaterial{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ProjectedMaterial{}, err
	}
	return projected, nil
}
