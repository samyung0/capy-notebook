package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/boardjson"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/planlimits"
)

var (
	ErrEditorAssetUploadExpired = errors.New("editor asset upload expired")
	ErrEditorAssetUploadState   = errors.New("editor asset upload is not pending")
)

type EditorAsset struct {
	ID          string `json:"assetId"`
	WorkspaceID string `json:"workspaceId"`
	MaterialID  string `json:"materialId,omitempty"`
	// AssignmentID names the assignment a frozen copy's image belongs to.
	AssignmentID string `json:"-"`
	// BankQuestionID names the item bank question an image belongs to.
	BankQuestionID string `json:"-"`
	// ItemBankID names the item bank of a cover image (covers.go) or of a
	// bank question's upload: unsaved while BankQuestionID is empty.
	ItemBankID  string     `json:"-"`
	UserID      string     `json:"-"`
	CreatedBy   *string    `json:"-"`
	Name        string     `json:"name"`
	Purpose     string     `json:"purpose"`
	ObjectPath  string     `json:"-"`
	ContentType string     `json:"contentType"`
	SizeBytes   int64      `json:"sizeBytes"`
	Status      string     `json:"status"`
	ETag        string     `json:"-"`
	CreatedAt   time.Time  `json:"createdAt"`
	CompletedAt *time.Time `json:"completedAt,omitempty"`
	// Trashed: its material's save stopped using it; it is restored when the
	// material uses it again and purged a day after (PurgeTrashedEditorAssets).
	Trashed bool `json:"-"`
}

// EditorAssetUpload is an upload_sessions row with target='editor_asset'. The
// two upload flows share the table (and therefore one reservation trigger and
// one sweeper) while their destinations stay separate.
type EditorAssetUpload struct {
	ID          string
	AssetID     string
	WorkspaceID string
	MaterialID  string
	// ItemBankID is the bank of a cover's or a bank question's upload.
	ItemBankID string
	// UserID is charged for the reservation: its uploader (M16), who is also
	// CreatedBy, the only account that completes it.
	UserID       string
	CreatedBy    string
	ObjectPath   string
	FinalPath    string
	ContentType  string
	DeclaredSize int64
	Status       string
	ExpiresAt    time.Time
}

// NewEditorAssetReservation names the material that uploads it, and its
// workspace when it has one; a cover image (Purpose "cover") names its item
// instead, a workspace alone or a bank (AssetScope). The uploader pays (Epo
// 2026-10-24, M16). The material's saves and purge delete it.
type NewEditorAssetReservation struct {
	AssetID      string
	UploadID     string
	WorkspaceID  string
	MaterialID   string
	BankID       string
	CreatedBy    string
	Name         string
	Purpose      string
	ObjectPath   string
	FinalPath    string
	ContentType  string
	DeclaredSize int64
	ExpiresAt    time.Time
}

func (s *Store) CreateEditorAssetReservation(ctx context.Context, in NewEditorAssetReservation) (EditorAsset, EditorAssetUpload, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return EditorAsset{}, EditorAssetUpload{}, err
	}
	defer tx.Rollback(ctx)

	scope := AssetScope{WorkspaceID: in.WorkspaceID, MaterialID: in.MaterialID, BankID: in.BankID, Cover: in.Purpose == "cover"}
	ownerID, err := s.lockAssetScopeTx(ctx, tx, scope, in.CreatedBy)
	if err != nil {
		return EditorAsset{}, EditorAssetUpload{}, err
	}
	if err := s.assertMaterialNotFullTx(ctx, tx, scope); err != nil {
		return EditorAsset{}, EditorAssetUpload{}, err
	}
	if err := s.reserveStorageTx(ctx, tx, ownerID, in.DeclaredSize); err != nil {
		return EditorAsset{}, EditorAssetUpload{}, err
	}
	if err := s.gateOpenUploadsTx(ctx, tx, in.CreatedBy); err != nil {
		return EditorAsset{}, EditorAssetUpload{}, err
	}
	finalPath := in.FinalPath
	if finalPath == "" {
		finalPath = in.ObjectPath
	}
	if _, err := tx.Exec(ctx, `INSERT INTO editor_assets
		(id, workspace_id, material_id, item_bank_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending')`,
		in.AssetID, nullStr(in.WorkspaceID), nullStr(in.MaterialID), nullStr(in.BankID), ownerID, in.CreatedBy, in.Name, in.Purpose,
		finalPath, in.ContentType, in.DeclaredSize); err != nil {
		return EditorAsset{}, EditorAssetUpload{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO upload_sessions
		(id, target, asset_id, workspace_id, material_id, item_bank_id, user_id, created_by, object_path, final_path,
		 content_type, declared_size, reserved_size, expires_at)
		VALUES ($1,'editor_asset',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12)`,
		in.UploadID, in.AssetID, nullStr(in.WorkspaceID), nullStr(in.MaterialID), nullStr(in.BankID), ownerID, nullStr(in.CreatedBy),
		in.ObjectPath, finalPath, in.ContentType, in.DeclaredSize, in.ExpiresAt); err != nil {
		return EditorAsset{}, EditorAssetUpload{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return EditorAsset{}, EditorAssetUpload{}, err
	}
	asset, err := s.GetEditorAsset(ctx, in.AssetID)
	if err != nil {
		return EditorAsset{}, EditorAssetUpload{}, err
	}
	upload, err := s.GetEditorAssetUpload(ctx, in.UploadID)
	return asset, upload, err
}

// BoardAssetName and BoardAssetType name every board asset: board JSON kept
// in its row (Epo 2026-12-12, migration 0215), with no object.
const (
	BoardAssetName = "board.json"
	BoardAssetType = "application/json"
)

// CreateBoardAsset stores a checked board as a ready editor asset of the
// scope's material or bank (a canvas block's or a drawn sample answer's
// board), charged to its maker, as an upload's complete would: a material's
// is the material's until its saves prune it, a bank question's waits in the
// trash for the question's save (adoptBankAssetsTx).
func (s *Store) CreateBoardAsset(ctx context.Context, scope AssetScope, actorID string, board boardjson.Board) (EditorAsset, error) {
	var asset EditorAsset
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		payerID, err := s.lockAssetScopeTx(ctx, tx, scope, actorID)
		if err != nil {
			return err
		}
		if err := s.assertMaterialNotFullTx(ctx, tx, scope); err != nil {
			return err
		}
		if err := s.gateStorageTx(ctx, tx, payerID, board.Bytes); err != nil {
			return err
		}
		asset, err = scanEditorAsset(tx.QueryRow(ctx, `INSERT INTO editor_assets
			(id, workspace_id, material_id, item_bank_id, user_id, created_by, name, purpose, object_path,
			 board, content_type, size_bytes, status, completed_at, trashed_at)
			VALUES ($1,$2,$3,$4,$5,$5,$6,'board','',$7,$8,$9,'ready',now(), CASE WHEN $4::text IS NOT NULL THEN now() END)
			RETURNING `+editorAssetCols,
			uid("asset"), nullStr(scope.WorkspaceID), nullStr(scope.MaterialID), nullStr(scope.BankID), payerID,
			BoardAssetName, string(board.JSON), BoardAssetType, board.Bytes))
		return err
	})
	return asset, err
}

// EditorAssetBoard is a board asset's board JSON.
func (s *Store) EditorAssetBoard(ctx context.Context, assetID string) (json.RawMessage, error) {
	var board json.RawMessage
	err := s.pool.QueryRow(ctx, `SELECT board FROM editor_assets
		WHERE id=$1 AND purpose='board' AND status='ready'`, assetID).Scan(&board)
	if isNoRows(err) {
		return nil, ErrNotFound
	}
	return board, err
}

// AssertEditorAssetRoom runs an editor-asset upload's reservation gates (the
// scope's locks and the payer's storage) and rolls back, for the upload's
// create before it waits for the upload class. The reservation still gates.
func (s *Store) AssertEditorAssetRoom(ctx context.Context, scope AssetScope, actorID string, size int64) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	payerID, err := s.lockAssetScopeTx(ctx, tx, scope, actorID)
	if err != nil {
		return err
	}
	if err := s.assertMaterialNotFullTx(ctx, tx, scope); err != nil {
		return err
	}
	return s.gateStorageTx(ctx, tx, payerID, size)
}

// AssetScope is what an editor-asset upload belongs to: a material (and its
// workspace), or for a cover image its item, a workspace alone or a bank.
type AssetScope struct {
	WorkspaceID, MaterialID, BankID string
	// Cover: the upload is the item's cover image (covers.go).
	Cover bool
}

// lockAssetScopeTx admits an editor-asset write for the actor and returns its
// payer, the actor. A material's assets, cover included, take its editors
// (lockEditorAssetScopeTx). A workspace's or bank's cover image takes who
// edits the item's details: a workspace's owner and editor members
// (UpdateWorkspace), a bank's owner (UpdateItemBank); both on an editable
// account, as is the workspace's owner's. A bank question's image or board
// takes the bank's editors, who write its questions.
func (s *Store) lockAssetScopeTx(ctx context.Context, tx pgx.Tx, scope AssetScope, actorID string) (string, error) {
	switch {
	case scope.BankID != "":
		least := BankEditor
		if scope.Cover {
			least = BankOwner
		}
		if _, err := s.lockItemBankTx(ctx, tx, actorID, scope.BankID, least, true); err != nil {
			return "", err
		}
		return actorID, nil
	case scope.Cover && scope.MaterialID == "":
		ownerID, err := s.lockWorkspaceMemberEditorTx(ctx, tx, scope.WorkspaceID, actorID)
		if err != nil {
			return "", err
		}
		if err := s.assertEditableTx(ctx, tx, ownerID, actorID); err != nil {
			return "", HideOtherAccountLock(err, actorID)
		}
		return actorID, nil
	}
	return s.lockEditorAssetScopeTx(ctx, tx, scope.WorkspaceID, scope.MaterialID, actorID)
}

// assertMaterialNotFullTx refuses a new image or audio clip for a material
// that is view-only because its own payer is at its storage limit: its
// content could not save the node, so nobody is charged for it (M16). The
// scope lock refuses a frozen payer. A cover image is no node of the content
// and its uploader pays for it, so only the uploader's storage gates it.
func (s *Store) assertMaterialNotFullTx(ctx context.Context, tx pgx.Tx, scope AssetScope) error {
	if scope.MaterialID == "" || scope.Cover {
		return nil
	}
	var payerID string
	err := tx.QueryRow(ctx, `SELECT owner_user_id FROM materials WHERE id=$1`, scope.MaterialID).Scan(&payerID)
	if isNoRows(err) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	return s.storageFullErr(ctx, tx, payerID)
}

const editorAssetCols = `id, COALESCE(workspace_id,''), COALESCE(material_id,''), COALESCE(assignment_id,''), COALESCE(bank_question_id,''),
	COALESCE(item_bank_id,''), user_id, created_by, name, purpose, object_path,
	content_type, size_bytes, status, COALESCE(etag,''), created_at, completed_at, trashed_at IS NOT NULL`

func scanEditorAsset(row interface{ Scan(...any) error }) (EditorAsset, error) {
	var asset EditorAsset
	err := row.Scan(&asset.ID, &asset.WorkspaceID, &asset.MaterialID, &asset.AssignmentID, &asset.BankQuestionID, &asset.ItemBankID, &asset.UserID, &asset.CreatedBy, &asset.Name,
		&asset.Purpose, &asset.ObjectPath, &asset.ContentType, &asset.SizeBytes, &asset.Status,
		&asset.ETag, &asset.CreatedAt, &asset.CompletedAt, &asset.Trashed)
	return asset, err
}

func (s *Store) GetEditorAsset(ctx context.Context, assetID string) (EditorAsset, error) {
	asset, err := scanEditorAsset(s.pool.QueryRow(ctx,
		`SELECT `+editorAssetCols+` FROM editor_assets WHERE id=$1`, assetID))
	if isNoRows(err) {
		return asset, ErrNotFound
	}
	return asset, err
}

// GetEditorAssets reads the named assets in one query, keyed by id; an id
// with no row is left out.
func (s *Store) GetEditorAssets(ctx context.Context, assetIDs []string) (map[string]EditorAsset, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+editorAssetCols+` FROM editor_assets WHERE id = ANY($1::text[])`, assetIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	assets := make(map[string]EditorAsset, len(assetIDs))
	for rows.Next() {
		asset, err := scanEditorAsset(rows)
		if err != nil {
			return nil, err
		}
		assets[asset.ID] = asset
	}
	return assets, rows.Err()
}

const editorAssetUploadCols = `id, asset_id, COALESCE(workspace_id,''), COALESCE(material_id,''), COALESCE(item_bank_id,''), user_id,
	COALESCE(created_by,''), object_path, final_path, content_type, declared_size, status, expires_at`

func scanEditorAssetUpload(row interface{ Scan(...any) error }) (EditorAssetUpload, error) {
	var upload EditorAssetUpload
	err := row.Scan(&upload.ID, &upload.AssetID, &upload.WorkspaceID, &upload.MaterialID, &upload.ItemBankID, &upload.UserID,
		&upload.CreatedBy, &upload.ObjectPath, &upload.FinalPath, &upload.ContentType, &upload.DeclaredSize,
		&upload.Status, &upload.ExpiresAt)
	return upload, err
}

// editorAssetUploadFrom restricts the shared table to the editor-asset flow, so
// a source upload id can never be driven through the asset completion path.
const editorAssetUploadFrom = ` FROM upload_sessions WHERE target='editor_asset' AND `

func (s *Store) GetEditorAssetUpload(ctx context.Context, uploadID string) (EditorAssetUpload, error) {
	upload, err := scanEditorAssetUpload(s.pool.QueryRow(ctx,
		`SELECT `+editorAssetUploadCols+editorAssetUploadFrom+`id=$1`, uploadID))
	if isNoRows(err) {
		return upload, ErrNotFound
	}
	return upload, err
}

// FinalizeEditorAssetUpload marks both records ready exactly once. Object
// verification happens before this transaction; repeated complete calls return
// the same stable asset.
func (s *Store) FinalizeEditorAssetUpload(ctx context.Context, uploadID, etag string) (EditorAsset, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return EditorAsset{}, err
	}
	defer tx.Rollback(ctx)

	var scope AssetScope
	var storedOwnerID string
	var createdBy *string
	if err := tx.QueryRow(ctx, `SELECT COALESCE(workspace_id,''), COALESCE(material_id,''), COALESCE(item_bank_id,''),
			EXISTS (SELECT 1 FROM editor_assets a WHERE a.id=asset_id AND a.purpose='cover'), user_id, created_by`+
		editorAssetUploadFrom+`id=$1`, uploadID).
		Scan(&scope.WorkspaceID, &scope.MaterialID, &scope.BankID, &scope.Cover, &storedOwnerID, &createdBy); err != nil {
		if isNoRows(err) {
			return EditorAsset{}, ErrNotFound
		}
		return EditorAsset{}, err
	}
	actorID := ""
	if createdBy != nil {
		actorID = *createdBy
	}
	ownerID, err := s.lockAssetScopeTx(ctx, tx, scope, actorID)
	if err != nil {
		return EditorAsset{}, err
	}
	// The reservation is charged to its uploader.
	if storedOwnerID != ownerID {
		return EditorAsset{}, ErrEditorAssetUploadState
	}
	if err := s.lockStorageRowTx(ctx, tx, ownerID); err != nil {
		return EditorAsset{}, err
	}
	upload, err := scanEditorAssetUpload(tx.QueryRow(ctx,
		`SELECT `+editorAssetUploadCols+editorAssetUploadFrom+`id=$1 FOR UPDATE`, uploadID))
	if isNoRows(err) {
		return EditorAsset{}, ErrNotFound
	}
	if err != nil {
		return EditorAsset{}, err
	}
	if upload.Status == "completed" {
		asset, err := scanEditorAsset(tx.QueryRow(ctx,
			`SELECT `+editorAssetCols+` FROM editor_assets WHERE id=$1`, upload.AssetID))
		return asset, err
	}
	if upload.Status != "pending" {
		return EditorAsset{}, ErrEditorAssetUploadState
	}
	if time.Now().UTC().After(upload.ExpiresAt) {
		return EditorAsset{}, ErrEditorAssetUploadExpired
	}

	// A cover image waits in the trash until a cover or icon names it
	// (activateArtworkTx), and a bank question's upload until the question's
	// save does (adoptBankAssetsTx).
	if _, err := tx.Exec(ctx, `UPDATE editor_assets
		SET status='ready', etag=$2, completed_at=now(),
			trashed_at=CASE WHEN purpose='cover' OR item_bank_id IS NOT NULL THEN now() END
		WHERE id=$1 AND status='pending'`,
		upload.AssetID, etag); err != nil {
		return EditorAsset{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE upload_sessions
		SET status='completed', completed_at=now() WHERE id=$1`, uploadID); err != nil {
		return EditorAsset{}, err
	}
	asset, err := scanEditorAsset(tx.QueryRow(ctx,
		`SELECT `+editorAssetCols+` FROM editor_assets WHERE id=$1`, upload.AssetID))
	if err != nil {
		return EditorAsset{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return EditorAsset{}, err
	}
	return asset, nil
}

// MarkEditorAssetUploadExpired discards an abandoned or rejected editor upload.
//
// It deletes the pending editor_assets row rather than flagging it, and lets the
// cascade do the rest: the upload_sessions row goes with it, which releases the
// reservation through the accounting trigger and queues both object paths
// through the blob-deletion trigger. Flagging instead would keep the asset row
// holding a blob reference, so its object could never be collected — and making
// the refcount conditional on a status column is exactly the kind of special
// case that makes trigger-based accounting untrustworthy.
//
// Unlike a source upload, the destination row here exists before any bytes
// arrive, so a destination that never received bytes is not an audit record.
// An upload a complete holds is ErrUploadCompleting (ClaimUploadCompletion).
func (s *Store) MarkEditorAssetUploadExpired(ctx context.Context, uploadID string) error {
	return s.expireEditorAssetUpload(ctx, uploadID, "")
}

// ReleaseFailedEditorAssetUpload discards an upload as
// MarkEditorAssetUploadExpired does after the complete holding claim failed,
// unless another complete took the claim over (ClaimUploadCompletion).
func (s *Store) ReleaseFailedEditorAssetUpload(ctx context.Context, uploadID, claim string) error {
	return s.expireEditorAssetUpload(ctx, uploadID, claim)
}

func (s *Store) expireEditorAssetUpload(ctx context.Context, uploadID, claim string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var assetID, userID string
	err = tx.QueryRow(ctx, `SELECT asset_id, user_id`+
		editorAssetUploadFrom+`id=$1 AND status='pending'`, uploadID).
		Scan(&assetID, &userID)
	if isNoRows(err) {
		return nil
	}
	if err != nil {
		return err
	}
	// Lock order: the payer's storage row, then the upload row, as
	// FinalizeEditorAssetUpload takes them.
	if err := s.lockStorageRowTx(ctx, tx, userID); err != nil {
		return err
	}
	if mine, err := claimHeldTx(ctx, tx, uploadID, claim); err != nil || !mine {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM editor_assets
		WHERE id=$1 AND status='pending'`, assetID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// EditorAssetMaterial returns the live material's workspace (empty when
// standalone) and the plan limits of the uploader, who pays for the images and
// audio it adds (Epo 2026-10-24, M16).
func (s *Store) EditorAssetMaterial(ctx context.Context, id, uploaderID string) (workspaceID string, kind MaterialKind, limits planlimits.Limits, err error) {
	err = s.pool.QueryRow(ctx, `SELECT COALESCE(workspace_id,''), kind
		FROM materials WHERE id=$1 AND trashed_at IS NULL`, id).Scan(&workspaceID, &kind)
	if isNoRows(err) {
		return "", "", planlimits.Limits{}, ErrNotFound
	}
	if err != nil {
		return "", "", planlimits.Limits{}, err
	}
	limits, err = s.PayerPlanLimits(ctx, uploaderID)
	return workspaceID, kind, limits, err
}

// pruneMaterialAssetsTx trashes the material's own ready editor assets that its
// new content no longer references and restores trashed ones it references
// again (undo, cut and paste, a replayed draft). A trashed asset stays charged
// and is purged a day later (PurgeTrashedEditorAssets). Pending reservations
// are left to the upload expiry. Every content write calls it with
// materialdoc's EditorAssetIDs of the new content, the one definition of a
// reference.
//
// An asset completed in the last 60 seconds is kept. In a shared note the
// image node's assetId reaches the server a moment after the upload completes
// (or after a pasted copy is made), and a collaborator's save in that window
// must not trash it. An image removed within that minute is trashed by a
// later save. Quizzes follow the same rule.
//
// A quiz's or set's cover image is no node of its content: it follows the
// cover (syncCoverTx), never the content.
func pruneMaterialAssetsTx(ctx context.Context, tx pgx.Tx, materialID string, kept []string) error {
	kept = append([]string{}, kept...)
	if _, err := tx.Exec(ctx, `UPDATE editor_assets SET trashed_at=NULL
		WHERE material_id=$1 AND purpose<>'cover' AND trashed_at IS NOT NULL AND id = ANY($2::text[])`,
		materialID, kept); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE editor_assets SET trashed_at=now()
		WHERE material_id=$1 AND purpose<>'cover' AND status='ready' AND trashed_at IS NULL AND id <> ALL($2::text[])
		  AND completed_at < now() - interval '60 seconds'`,
		materialID, kept)
	return err
}

// PurgeTrashedEditorAssets deletes editor assets trashed more than a day ago,
// one per transaction under the payer's storage lock like any asset delete:
// the row triggers release the charge and queue the object for the reaper.
// Returns the number purged.
func (s *Store) PurgeTrashedEditorAssets(ctx context.Context, limit int) (int, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, user_id FROM editor_assets
		WHERE trashed_at <= now() - interval '1 day' ORDER BY trashed_at LIMIT $1`, limit)
	if err != nil {
		return 0, err
	}
	type due struct{ id, userID string }
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (due, error) {
		var d due
		return d, row.Scan(&d.id, &d.userID)
	})
	if err != nil {
		return 0, err
	}
	purged := 0
	for _, d := range items {
		err := s.inTx(ctx, func(tx pgx.Tx) error {
			if err := s.lockStorageRowTx(ctx, tx, d.userID); err != nil {
				return err
			}
			// Restored meanwhile: the condition keeps it.
			tag, err := tx.Exec(ctx, `DELETE FROM editor_assets
				WHERE id=$1 AND trashed_at <= now() - interval '1 day'`, d.id)
			purged += int(tag.RowsAffected())
			return err
		})
		if err != nil {
			return purged, err
		}
	}
	return purged, nil
}

// SetEditorAssetThumbnail points a ready asset at its thumbnail (assetthumb)
// of size bytes, charged to the asset's payer with it (migration 0212).
// A trashed asset takes it too, since undo may bring it back; an asset gone
// meanwhile takes nothing and the key is queued for deletion at once.
func (s *Store) SetEditorAssetThumbnail(ctx context.Context, assetID, key string, bytes int) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE editor_assets SET thumbnail_key=$2, thumbnail_bytes=$3
			WHERE id=$1 AND status='ready'`, assetID, key, bytes)
		if err != nil || tag.RowsAffected() > 0 {
			return err
		}
		return s.EnqueueBlobDeletionTx(ctx, tx, 0, key)
	})
}

// EditorImageToThumbnail is a ready image without a thumbnail, or with one
// from before migration 0212 (200 px, uncharged), for the backfill
// (cmd/assetthumbbackfill).
type EditorImageToThumbnail struct{ ID, ObjectPath string }

// EditorImagesWithoutThumbnails pages through ready images that have no
// thumbnail or an old one, by id after the cursor.
func (s *Store) EditorImagesWithoutThumbnails(ctx context.Context, after string, limit int) ([]EditorImageToThumbnail, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, object_path FROM editor_assets
		WHERE purpose='image' AND status='ready' AND (thumbnail_key IS NULL OR thumbnail_bytes = 0) AND id > $1
		ORDER BY id LIMIT $2`, after, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (EditorImageToThumbnail, error) {
		var img EditorImageToThumbnail
		return img, row.Scan(&img.ID, &img.ObjectPath)
	})
}

// AdoptEditorAssets gives the target material its own copy of each source
// asset, for an image pasted from another note or quiz. It returns the target's
// asset id per adoptable source: the same id when the asset is already the
// target's (restored when trashed), else a new ready row sharing the stored
// object under blob refcounting and charged to the actor, who pasted it (M16);
// a trashed source is copied too. A source that is unknown (purged), not
// ready, a frozen copy's image, or unreadable by the actor (the resolve rule) is
// left out, as is one over the actor's plan cap for its purpose
// (limits.EditorAssetBytes); the outcome names each.
// When the copies do not fit the actor's quota none is made and the outcome is
// Refused; restores still land.
func (s *Store) AdoptEditorAssets(
	ctx context.Context,
	actorID, workspaceID, materialID string,
	sourceIDs []string,
	limits planlimits.Limits,
) (adopted map[string]string, out PasteOutcome, err error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, PasteOutcome{}, err
	}
	defer tx.Rollback(ctx)

	ownerID, err := s.lockEditorAssetScopeTx(ctx, tx, workspaceID, materialID, actorID)
	if err != nil {
		return nil, PasteOutcome{}, err
	}
	// Share-locking the sources holds off their deletion, so each copied path
	// still has a blob reference when the copies add theirs.
	rows, err := tx.Query(ctx, `SELECT `+editorAssetCols+` FROM editor_assets
		WHERE id=ANY($1::text[]) ORDER BY id FOR SHARE`, sourceIDs)
	if err != nil {
		return nil, PasteOutcome{}, err
	}
	var sources []EditorAsset
	for rows.Next() {
		asset, err := scanEditorAsset(rows)
		if err != nil {
			rows.Close()
			return nil, PasteOutcome{}, err
		}
		sources = append(sources, asset)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, PasteOutcome{}, err
	}

	adopted = make(map[string]string, len(sources))
	var copies []EditorAsset
	var paths []string
	var bytes int64
	for _, asset := range sources {
		// A frozen copy's image stays its assignment's; a cover image is no
		// node of any content; a bank question's unsaved upload is its
		// uploader's draft.
		if asset.AssignmentID != "" || asset.Purpose == "cover" ||
			(asset.ItemBankID != "" && asset.BankQuestionID == "") {
			continue
		}
		if asset.MaterialID == materialID {
			// Its node came back (undo, cut and paste): back out of the trash at
			// once, so the node resolves it.
			if asset.Trashed {
				if _, err := tx.Exec(ctx, `UPDATE editor_assets SET trashed_at=NULL WHERE id=$1`, asset.ID); err != nil {
					return nil, PasteOutcome{}, err
				}
			}
			adopted[asset.ID] = asset.ID
			continue
		}
		if asset.Status != "ready" {
			continue
		}
		readable, err := s.editorAssetReadable(ctx, tx, actorID, asset)
		if err != nil {
			return nil, PasteOutcome{}, err
		}
		if !readable {
			continue
		}
		if limit := limits.EditorAssetBytes(asset.Purpose); asset.SizeBytes > limit {
			out.Dropped = append(out.Dropped, DroppedAsset{AssetID: asset.ID, LimitBytes: limit, Name: asset.Name})
			continue
		}
		copies = append(copies, asset)
		paths = append(paths, asset.ObjectPath)
		bytes += asset.SizeBytes
	}
	// The rest are gone, or not the actor's to open.
	for _, id := range sourceIDs {
		if adopted[id] == "" && !slices.ContainsFunc(copies, func(a EditorAsset) bool { return a.ID == id }) &&
			!slices.ContainsFunc(out.Dropped, func(d DroppedAsset) bool { return d.AssetID == id }) {
			out.Dropped = append(out.Dropped, DroppedAsset{AssetID: id})
		}
	}
	if len(copies) == 0 {
		return adopted, out, tx.Commit(ctx)
	}
	if err := lockCloneBlobPathsTx(ctx, tx, paths); err != nil {
		return nil, PasteOutcome{}, err
	}
	var quota *QuotaExceededError
	if err := s.gateStorageTx(ctx, tx, ownerID, bytes); errors.As(err, &quota) {
		out.Refused = err
		return adopted, out, tx.Commit(ctx)
	} else if err != nil {
		return nil, PasteOutcome{}, err
	}
	for _, asset := range copies {
		newID := copiedAssetID(asset.ID)
		if _, err := tx.Exec(ctx, `INSERT INTO editor_assets
			(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path,
			 content_type, size_bytes, status, etag, completed_at, thumbnail_key, thumbnail_bytes, board)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ready',$11,now(),
			 (SELECT thumbnail_key FROM editor_assets WHERE id=$12),
			 (SELECT COALESCE(sum(thumbnail_bytes), 0) FROM editor_assets WHERE id=$12),
			 (SELECT board FROM editor_assets WHERE id=$12))`,
			newID, nullStr(workspaceID), materialID, ownerID, actorID, asset.Name, asset.Purpose,
			asset.ObjectPath, asset.ContentType, asset.SizeBytes, nullStr(asset.ETag), asset.ID); err != nil {
			return nil, PasteOutcome{}, err
		}
		adopted[asset.ID] = newID
	}
	return adopted, out, tx.Commit(ctx)
}

// EditorAssetReadable is resolve's read rule; adopting a pasted image uses it too,
// after leaving out a frozen copy's images.
func (s *Store) EditorAssetReadable(ctx context.Context, actorID string, asset EditorAsset) (bool, error) {
	return s.editorAssetReadable(ctx, s.pool, actorID, asset)
}

// SeesTrashedAsset says whether actorID still resolves the trashed asset until
// it is purged: the editors of the live quiz it belongs to (Epo 2026-11-24),
// so a canvas their tab kept comes back after a reload, and the uploader of a
// bank question's image or board that no save has taken yet, which their open
// question shows (Epo 2026-12-08).
func (s *Store) SeesTrashedAsset(ctx context.Context, actorID string, asset EditorAsset) (bool, error) {
	if asset.ItemBankID != "" && asset.Purpose != "cover" {
		return asset.CreatedBy != nil && *asset.CreatedBy == actorID, nil
	}
	if asset.MaterialID == "" {
		return false, nil
	}
	var quiz bool
	err := s.pool.QueryRow(ctx, `SELECT kind=$2 FROM materials WHERE id=$1 AND trashed_at IS NULL`,
		asset.MaterialID, MaterialQuiz).Scan(&quiz)
	if isNoRows(err) {
		return false, nil
	}
	if err != nil || !quiz {
		return false, err
	}
	err = s.AssertMaterialEditor(ctx, actorID, asset.MaterialID)
	if errors.Is(err, ErrForbidden) || errors.Is(err, ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}

// editorAssetReadable admits the readers of what the asset belongs to: its
// material, so a hidden item's and an assigned quiz's rules hold for its images;
// a frozen copy's assignment; an item bank question's bank; a bank cover's
// bank; or for a row with none of them, its workspace.
func (s *Store) editorAssetReadable(ctx context.Context, q rowQueryer, actorID string, asset EditorAsset) (bool, error) {
	var err error
	readable := true
	switch {
	case asset.MaterialID != "":
		_, err = materialEffectiveAccess(ctx, q, actorID, asset.MaterialID)
	case asset.AssignmentID != "":
		readable, err = s.frozenAssetReadable(ctx, q, actorID, asset)
	case asset.BankQuestionID != "":
		readable, err = s.bankAssetReadable(ctx, q, actorID, asset)
	case asset.ItemBankID != "":
		_, err = s.itemBankRole(ctx, q, actorID, asset.ItemBankID, BankViewer, bankNoLock)
	case asset.WorkspaceID != "":
		var effective WorkspaceRole
		_, effective, err = workspaceRoles(ctx, q, actorID, asset.WorkspaceID)
		readable = effective != ""
	default:
		return false, nil
	}
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	return readable && err == nil, err
}

// frozenAssetReadable admits who may read the assignment's questions: its staff,
// who it went to, and anyone holding an attempt at it (GetAssignmentAttempt), as
// after being taken off a named list. A personal workspace hides it from all.
func (s *Store) frozenAssetReadable(ctx context.Context, q rowQueryer, actorID string, asset EditorAsset) (bool, error) {
	wsID, err := assignmentWorkspace(ctx, q, asset.AssignmentID)
	if err != nil {
		return false, err
	}
	staff, err := s.assignmentStaff(ctx, q, actorID, wsID)
	if err != nil || staff {
		return staff, err
	}
	var readable bool
	err = q.QueryRow(ctx, `WITH e AS (`+assigneesSQL+`)
		SELECT EXISTS (SELECT 1 FROM e WHERE e.user_id=$2)
			OR EXISTS (SELECT 1 FROM attempts t WHERE t.assignment_id=$3 AND t.user_id=$2)`,
		[]string{asset.AssignmentID}, actorID, asset.AssignmentID).Scan(&readable)
	return readable, err
}

// lockEditorAssetScopeTx admits an editor-asset write for the actor and returns
// the payer: the actor, who pays for the images and audio it adds, as for a
// file (Epo 2026-10-24, M16). A workspace asset needs workspace edit access; a
// standalone material is edited only by its owner, but for a canvas shared
// with its workspace, which also takes the images of the members who edit it
// (materialAccessRow.canvasRole, Epo 2026-11-18). Nobody adds to a material
// whose own payer is frozen: its view-only state follows that payer alone.
// Accounts lock before the material row, matching material saves.
func (s *Store) lockEditorAssetScopeTx(ctx context.Context, tx pgx.Tx, workspaceID, materialID, actorID string) (string, error) {
	if workspaceID != "" {
		materialPayerID := ""
		if materialID != "" {
			// Set once at insert, so the unlocked read is stable.
			err := tx.QueryRow(ctx, `SELECT owner_user_id FROM materials
				WHERE id=$1 AND workspace_id=$2 AND trashed_at IS NULL`, materialID, workspaceID).Scan(&materialPayerID)
			if isNoRows(err) {
				return "", ErrNotFound
			}
			if err != nil {
				return "", err
			}
		}
		if _, err := s.lockWorkspaceEditorMutationTx(ctx, tx, workspaceID, actorID, materialPayerID); err != nil {
			return "", err
		}
		if err := s.assertEditableTx(ctx, tx, materialPayerID); err != nil {
			return "", HideOtherAccountLock(err, actorID)
		}
		if materialID == "" {
			return actorID, nil
		}
		// The asset also names the material, which must be live there.
		var live bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM materials
			WHERE id=$1 AND workspace_id=$2 AND trashed_at IS NULL)`, materialID, workspaceID).Scan(&live); err != nil {
			return "", err
		}
		if !live {
			return "", ErrNotFound
		}
		return actorID, nil
	}
	var ownerID string
	var kind MaterialKind
	err := tx.QueryRow(ctx, `SELECT owner_user_id, kind FROM materials
		WHERE id=$1 AND workspace_id IS NULL AND trashed_at IS NULL`, materialID).Scan(&ownerID, &kind)
	if isNoRows(err) || (err == nil && ownerID != actorID && kind != MaterialCanvas) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if err := s.lockAccountSessionsTx(ctx, tx, ownerID, actorID); err != nil {
		return "", HideOtherAccountLock(err, actorID)
	}
	var lockedOwnerID string
	err = tx.QueryRow(ctx, `SELECT owner_user_id FROM materials
		WHERE id=$1 AND workspace_id IS NULL AND trashed_at IS NULL FOR UPDATE`, materialID).Scan(&lockedOwnerID)
	if isNoRows(err) || (err == nil && lockedOwnerID != ownerID) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	// Someone else's canvas: read under its row lock, so an unshare has
	// landed or waits.
	if ownerID != actorID {
		role, err := materialEffectiveAccess(ctx, tx, actorID, materialID)
		if err != nil {
			return "", err
		}
		if !RoleCanEdit(role) {
			return "", ErrForbidden
		}
	}
	if err := s.assertEditableTx(ctx, tx, ownerID, actorID); err != nil {
		return "", HideOtherAccountLock(err, actorID)
	}
	return actorID, nil
}

// EditorAssetItem is an image or audio clip the caller pays for, wherever it
// sits (M16). The Files page's Embeds tab lists it under its note's title:
// one the caller can open opens that note, one it cannot is deleted there.
type EditorAssetItem struct {
	ID      string `json:"assetId"`
	Name    string `json:"name"`
	Purpose string `json:"purpose" enum:"image,audio,cover,film"`
	// CoverOf is a cover image's item kind (covers.go): a quiz's or set's sits
	// in it as MaterialID; a workspace's names WorkspaceID, a bank's BankID,
	// and MaterialTitle is that item's name.
	CoverOf string `json:"coverOf,omitempty" enum:"workspace,bank,quiz,flashcards" doc:"A cover image's item: workspace, bank, quiz or flashcards; materialTitle is its name"`
	// BankID is a bank cover's bank, to open; empty when LostAccess.
	BankID    string    `json:"bankId,omitempty"`
	SizeBytes int64     `json:"sizeBytes"`
	CreatedAt time.Time `json:"createdAt"`
	// MaterialID is the note, quiz or set it sits in (an embedded quiz's or
	// set's note), to open; empty when LostAccess.
	MaterialID string `json:"materialId,omitempty"`
	// MaterialKind is that note's, quiz's or set's kind, for its icon.
	MaterialKind MaterialKind `json:"materialKind"`
	// MaterialTitle and WorkspaceName are blank once that workspace's owner is
	// no longer live.
	MaterialTitle string `json:"materialTitle"`
	WorkspaceName string `json:"workspaceName"`
	// WorkspaceID is that note's workspace, for its icon; empty for a
	// standalone note and when LostAccess.
	WorkspaceID string `json:"workspaceId,omitempty"`
	// LostAccess: the caller can no longer open its note or workspace
	// (lostAccessSQL), or no longer reads its item bank (bankReadableSQL).
	LostAccess bool `json:"lostAccess"`
	// Bank: it sits in an item bank question (Epo 2026-11-14), with no
	// material or workspace to open.
	Bank bool `json:"bank,omitempty"`
	// ThumbnailKey is the image's card thumbnail, signed by the handler into
	// ThumbnailURL (openwiki/thumbnails.md).
	ThumbnailKey string  `json:"-"`
	ThumbnailURL *string `json:"thumbnailUrl,omitempty" doc:"An image's 200 px card thumbnail, an hour-stable link; absent for audio and for images without one"`
}

type EditorAssetPage struct {
	Items      []EditorAssetItem `json:"items" nullable:"false"`
	NextCursor string            `json:"nextCursor,omitempty"`
}

// EditorAssetAccess narrows ListEditorAssets to media in notes the caller
// cannot open; empty lists everything.
type EditorAssetAccess string

const EditorAssetsLost EditorAssetAccess = "lost"

// EditorAssetFilter narrows ListEditorAssets; IDs keeps only those rows.
type EditorAssetFilter struct {
	Access EditorAssetAccess
	IDs    []string
	Limit  int
	Cursor string
}

var editorAssetSort = listSort{column: "a.created_at", kind: "time"}

// ListEditorAssets pages, newest first, through the images and audio the user
// pays for (editor_assets_payer_idx), in materials and in item bank questions,
// and the cover images it uploaded for workspaces, banks, quizzes and sets. A
// bank question's films are files rows, listed as its images are (Epo
// 2026-12-23, "List in Files, as pictures").
// Media in a trashed note or set it can still open are left out: they go with
// that material's trash and purge.
func (s *Store) ListEditorAssets(ctx context.Context, userID string, f EditorAssetFilter) (EditorAssetPage, error) {
	limit := f.Limit
	if limit <= 0 || limit > listPageMax {
		limit = listPageMax
	}
	filter := `(l.lost OR (m.trashed_at IS NULL AND top.trashed_at IS NULL))`
	if f.Access == EditorAssetsLost {
		filter = `l.lost`
	}
	args := []any{userID}
	if len(f.IDs) > 0 {
		args = append(args, f.IDs)
		filter += fmt.Sprintf(` AND a.id = ANY($%d)`, len(args))
	}
	clause, cursorArgs, err := cursorClause(editorAssetSort, "a.id", false, f.Cursor, len(args)+1)
	if err != nil {
		return EditorAssetPage{}, err
	}
	args = append(args, cursorArgs...)
	args = append(args, limit+1)
	rows, err := s.pool.Query(ctx, `SELECT a.id, a.name, a.purpose, a.size_bytes, a.created_at,
			CASE WHEN l.lost THEN '' ELSE COALESCE(top.id, '') END, COALESCE(top.kind, 'quiz'),
			CASE WHEN vw.id IS NOT NULL THEN `+workspaceNameSQL("vw.id", "vw.name")+`
				ELSE COALESCE(vb.name, `+embedHomeTitleSQL("top", "$1")+`, '') END,
			-- A canvas's image is filed under the workspace it is the Canvas tab of.
			CASE WHEN vw.id IS NOT NULL THEN `+workspaceNameSQL("vw.id", "vw.name")+`
				ELSE `+workspaceNameSQL("COALESCE(top.workspace_id, top.canvas_workspace_id)",
		"COALESCE((SELECT cw.name FROM workspaces cw WHERE cw.id=top.canvas_workspace_id), top.workspace_name, '')")+` END,
			CASE WHEN l.lost THEN '' ELSE COALESCE(top.workspace_id, top.canvas_workspace_id, vw.id, '') END, l.lost,
			COALESCE(a.thumbnail_key,''), q.id IS NOT NULL,
			CASE WHEN a.purpose<>'cover' THEN '' WHEN vw.id IS NOT NULL THEN 'workspace' WHEN vb.id IS NOT NULL THEN 'bank'
				ELSE COALESCE(m.kind::text, '') END,
			CASE WHEN l.lost THEN '' ELSE COALESCE(vb.id, '') END
		FROM (SELECT id, name, purpose::text, size_bytes, created_at, thumbnail_key, material_id, bank_question_id, workspace_id, item_bank_id
				-- A drawn sample answer's board goes with its quiz, never alone.
				FROM editor_assets WHERE user_id=$1 AND status='ready' AND trashed_at IS NULL AND purpose IN ('image','audio','cover')
			UNION ALL
			SELECT id, name, 'film', size_bytes, added_at, thumbnail_key, NULL, bank_question_id, NULL, NULL
				FROM files WHERE user_id=$1 AND bank_question_id IS NOT NULL) a
		LEFT JOIN materials m ON m.id=a.material_id
		LEFT JOIN materials top ON top.id=COALESCE(m.parent_material_id, m.id)
		LEFT JOIN item_bank_questions q ON q.id=a.bank_question_id
		-- A workspace's or bank's cover image (covers.go).
		LEFT JOIN workspaces vw ON vw.id=a.workspace_id AND a.purpose='cover' AND a.material_id IS NULL
		LEFT JOIN item_banks vb ON vb.id=a.item_bank_id
		-- A bank's image is lost once its payer no longer reads the bank, a
		-- workspace's cover once they no longer open the workspace.
		CROSS JOIN LATERAL (SELECT CASE
			WHEN q.id IS NOT NULL THEN NOT `+bankReadableSQL("q.bank_id", "$1")+`
			WHEN vb.id IS NOT NULL THEN NOT `+bankReadableSQL("vb.id", "$1")+`
			WHEN vw.id IS NOT NULL THEN `+lostAccessSQL("vw.id", "$1")+`
			ELSE `+embedHomeLostSQL("top", "$1")+` END AS lost) l
		WHERE (m.id IS NOT NULL OR q.id IS NOT NULL OR vw.id IS NOT NULL OR vb.id IS NOT NULL)
			AND `+filter+clause+
		orderClause(editorAssetSort, "a.id", false)+fmt.Sprintf(` LIMIT $%d`, len(args)), args...)
	if err != nil {
		return EditorAssetPage{}, err
	}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (EditorAssetItem, error) {
		var item EditorAssetItem
		err := row.Scan(&item.ID, &item.Name, &item.Purpose, &item.SizeBytes, &item.CreatedAt,
			&item.MaterialID, &item.MaterialKind, &item.MaterialTitle, &item.WorkspaceName, &item.WorkspaceID, &item.LostAccess,
			&item.ThumbnailKey, &item.Bank, &item.CoverOf, &item.BankID)
		return item, err
	})
	if err != nil {
		return EditorAssetPage{}, err
	}
	page := EditorAssetPage{Items: items}
	if len(items) > limit {
		last := items[limit-1]
		page.Items = items[:limit]
		page.NextCursor = encodeListCursor(cursorPrimary(editorAssetSort, last.CreatedAt, "", 0), last.ID)
	}
	return page, nil
}

// DeleteEditorAsset deletes an image or audio clip its payer added, wherever
// it sits and whatever the payer may still do there (Q273): the material
// keeps the node, which then reads as removed by its uploader
// (MissingEditorAssetIDs), instead of the delete editing its content. It goes
// at once: a trashed asset would come back with the material's next save. A
// bank question's film goes the same way, its question then showing that it
// can't be shown (Epo 2026-12-23).
func (s *Store) DeleteEditorAsset(ctx context.Context, payerID, assetID string) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		var workspaceID string
		err := tx.QueryRow(ctx, `SELECT COALESCE(workspace_id,'') FROM editor_assets
			WHERE id=$1 AND user_id=$2 AND status='ready'
			UNION ALL SELECT '' FROM files WHERE id=$1 AND user_id=$2 AND bank_question_id IS NOT NULL`, assetID, payerID).Scan(&workspaceID)
		if isNoRows(err) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		// Only the payer's account must be live, frozen or not, as for its
		// files there.
		if workspaceID != "" {
			_, err = s.lockWorkspacePayerTx(ctx, tx, workspaceID, payerID)
		} else {
			err = s.lockAccountSessionsTx(ctx, tx, payerID)
		}
		if err != nil {
			return err
		}
		if err := s.lockStorageRowTx(ctx, tx, payerID); err != nil {
			return err
		}
		var deleted int
		err = tx.QueryRow(ctx, `WITH asset AS (DELETE FROM editor_assets WHERE id=$1 RETURNING 1),
			film AS (DELETE FROM files WHERE id=$1 AND user_id=$2 AND bank_question_id IS NOT NULL RETURNING 1)
			SELECT (SELECT count(*) FROM asset) + (SELECT count(*) FROM film)`, assetID, payerID).Scan(&deleted)
		if err == nil && deleted == 0 {
			err = ErrNotFound
		}
		return err
	})
}

// PlaceMaterialMediaAssets are the ones of ids that are images or audio clips
// uploaded to material and ready: what an MCP agent may place in it by
// `asset:<id>` (materialdoc.AssetRefPrefix; audio since Epo 2026-12-05, "Place it in notes"). One a save trashed for going unused 60 s
// (pruneMaterialAssetsTx) but not purged yet counts, and when every id is
// one it is restored, as the save that uses it again would restore it from
// the editor; a purged one is gone. The rows are locked while they are read
// and restored, so PurgeTrashedEditorAssets either deleted one first (it is
// missing, and nothing is restored) or finds it restored and keeps it.
func (s *Store) PlaceMaterialMediaAssets(ctx context.Context, materialID string, ids []string) (map[string]EditorAsset, error) {
	assets := map[string]EditorAsset{}
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT `+editorAssetCols+` FROM editor_assets
			WHERE material_id=$1 AND id = ANY($2) AND purpose IN ('image', 'audio') AND status='ready'
			FOR UPDATE`, materialID, ids)
		if err != nil {
			return err
		}
		found, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (EditorAsset, error) {
			return scanEditorAsset(row)
		})
		if err != nil {
			return err
		}
		var trashed []string
		for _, asset := range found {
			if asset.Trashed {
				trashed = append(trashed, asset.ID)
			}
			assets[asset.ID] = asset
		}
		for _, id := range ids {
			if _, ok := assets[id]; !ok {
				return nil
			}
		}
		if len(trashed) == 0 {
			return nil
		}
		_, err = tx.Exec(ctx, `UPDATE editor_assets SET trashed_at=NULL WHERE id = ANY($1)`, trashed)
		return err
	})
	if err != nil {
		return nil, err
	}
	return assets, nil
}

// MaterialRemovedAssetIDs is MissingEditorAssetIDs for the images and audio a
// material's stored content references.
func (s *Store) MaterialRemovedAssetIDs(ctx context.Context, materialID string) ([]string, error) {
	var content string
	err := s.pool.QueryRow(ctx, `SELECT content FROM materials WHERE id=$1`, materialID).Scan(&content)
	if isNoRows(err) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	ids, err := materialdoc.EditorAssetIDs(content)
	if err != nil {
		return nil, err
	}
	return s.MissingEditorAssetIDs(ctx, ids)
}

// MissingEditorAssetIDs returns the ids, of those a material's content
// references, that name no editor asset any more: images and audio their
// uploader deleted, or that went with the uploader's account (M16).
func (s *Store) MissingEditorAssetIDs(ctx context.Context, ids []string) ([]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT ref.id FROM unnest($1::text[]) AS ref(id)
		WHERE NOT EXISTS (SELECT 1 FROM editor_assets a WHERE a.id=ref.id) ORDER BY ref.id`, ids)
	if err != nil {
		return nil, err
	}
	return scanIDs(rows)
}

func copiedAssetID(id string) string {
	if strings.HasPrefix(id, "asset_model_") {
		return uid("asset_model")
	}
	return uid("asset")
}
