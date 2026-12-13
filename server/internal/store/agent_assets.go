package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/boardjson"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

// AgentAsset is an editor asset made on the server, already stored at
// ObjectPath: a library figure the chat agent put in a note or quiz, a figure
// a Make a quiz run cropped from the paper (both purpose image), or a
// question canvas an MCP agent drew, its picture (DrawnAsset) and its board,
// kept in the row (DrawnBoard). It
// becomes a ready editor asset of the material or bank question, charged to
// the actor (the chatting user, the run's starter, the agent's user) like an
// upload (M16), and from then on follows every editor-asset rule (pruning,
// trash, clone).
type AgentAsset struct {
	ID          string
	Name        string
	Purpose     string
	ObjectPath  string
	ContentType string
	SizeBytes   int64
	// Board is a board asset's board JSON; it has no object.
	Board json.RawMessage
}

// EditorAssetObjectKey is where an editor asset's object is stored: under its
// id, with a random name so no later key overwrites it.
func EditorAssetObjectKey(assetID, ext string) string {
	return "editor-assets/" + assetID + "/" + ObjectKeyID("blob") + ext
}

// DrawnAsset is a new asset id and object key for one picture of a drawn
// question canvas, of size bytes.
func DrawnAsset(purpose, name, contentType, ext string, size int64) AgentAsset {
	id := uid("asset")
	return AgentAsset{
		ID: id, Name: name, Purpose: purpose, ObjectPath: EditorAssetObjectKey(id, ext),
		ContentType: contentType, SizeBytes: size,
	}
}

// DrawnBoard is a new board asset holding a drawn question canvas's checked
// board.
func DrawnBoard(board boardjson.Board) AgentAsset {
	return AgentAsset{
		ID: uid("asset"), Name: BoardAssetName, Purpose: "board", ContentType: BoardAssetType,
		SizeBytes: board.Bytes, Board: board.JSON,
	}
}

// boardParam is an asset's board as a query parameter: NULL for none.
func boardParam(board json.RawMessage) any {
	if len(board) == 0 {
		return nil
	}
	return string(board)
}

// drawnAssetsKey carries a bank question write's drawn canvases.
type drawnAssetsKey struct{}

// WithDrawnAssets carries the boards and pictures an MCP agent drew for the
// one bank question write ctx makes (save_questions' draw, through the bank
// question route in process): the write inserts them as the question's own
// assets before it maps the others it names (writeBankQuestionTx), so its
// question names them by their ids. Their objects are stored already.
func WithDrawnAssets(ctx context.Context, assets []AgentAsset) context.Context {
	return context.WithValue(ctx, drawnAssetsKey{}, assets)
}

// DrawnAssets are the drawn assets ctx carries (WithDrawnAssets).
func DrawnAssets(ctx context.Context) []AgentAsset {
	assets, _ := ctx.Value(drawnAssetsKey{}).([]AgentAsset)
	return assets
}

// insertDrawnBankAssetsTx inserts the drawn assets ctx carries as ready
// assets of bank question questionID, charged to the actor after the storage
// gate, as adoptBankAssetsTx charges the copies it makes.
func (s *Store) insertDrawnBankAssetsTx(ctx context.Context, tx pgx.Tx, actorID, questionID string) error {
	assets := DrawnAssets(ctx)
	if len(assets) == 0 {
		return nil
	}
	var total int64
	for _, asset := range assets {
		total += asset.SizeBytes
	}
	if err := s.gateStorageTx(ctx, tx, actorID, total); err != nil {
		return err
	}
	for _, asset := range assets {
		if _, err := tx.Exec(ctx, `INSERT INTO editor_assets
			(id, bank_question_id, user_id, created_by, name, purpose, object_path,
			 content_type, size_bytes, status, completed_at, board)
			VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,'ready',now(),$9)`,
			asset.ID, questionID, actorID, asset.Name, asset.Purpose, asset.ObjectPath,
			asset.ContentType, asset.SizeBytes, boardParam(asset.Board)); err != nil {
			return err
		}
	}
	return nil
}

// ChatAssetID is the deterministic editor asset id of one thing a chat tool
// call stores (a figure it placed), so a retried call finds its asset; a Make
// a quiz run's figures take the run id in place of the message's.
func ChatAssetID(assistantMessageID, key string) string {
	sum := sha256.Sum256([]byte(assistantMessageID + "\n" + key))
	return "asset_" + hex.EncodeToString(sum[:])[:16]
}

// insertAgentAssetsTx admits the assets' bytes against the payer's quota and
// inserts them as ready assets of the material. The caller holds the
// material's scope (workspace editor lock or the standalone owner's) and
// passes the actor as payerID.
func (s *Store) insertAgentAssetsTx(ctx context.Context, tx pgx.Tx, workspaceID, materialID, payerID, actorID string, assets []AgentAsset) error {
	var total int64
	for _, asset := range assets {
		total += asset.SizeBytes
	}
	if err := s.gateStorageTx(ctx, tx, payerID, total); err != nil {
		return err
	}
	for _, asset := range assets {
		if _, err := tx.Exec(ctx, `INSERT INTO editor_assets
			(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path,
			 content_type, size_bytes, status, completed_at, board)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ready',now(),$11)`,
			asset.ID, nullStr(workspaceID), materialID, payerID, actorID, asset.Name, asset.Purpose,
			asset.ObjectPath, asset.ContentType, asset.SizeBytes, boardParam(asset.Board)); err != nil {
			return err
		}
	}
	return nil
}

// EnsureAgentAssets adds assets to an existing note for an agent edit, before
// the edit that references them is sent, the order the editor uses for an
// upload. An asset the note already has (a retried edit) is left as it is,
// trashed or not: the save that references it restores it. Returns the ids
// it inserted; the caller deletes the objects of the others.
func (s *Store) EnsureAgentAssets(ctx context.Context, actorID, materialID string, assets []AgentAsset) ([]string, error) {
	var created []string
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		var workspaceID string
		err := tx.QueryRow(ctx, `SELECT COALESCE(workspace_id,'') FROM materials
			WHERE id=$1 AND trashed_at IS NULL`, materialID).Scan(&workspaceID)
		if isNoRows(err) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		payerID, err := s.lockEditorAssetScopeTx(ctx, tx, workspaceID, materialID, actorID)
		if err != nil {
			return err
		}
		ids := make([]string, len(assets))
		for i, asset := range assets {
			ids[i] = asset.ID
		}
		rows, err := tx.Query(ctx, `SELECT id FROM editor_assets WHERE id = ANY($1)`, ids)
		if err != nil {
			return err
		}
		existing, err := scanIDs(rows)
		if err != nil {
			return err
		}
		// The ids derive from the tool call, so an existing one is this note's.
		fresh := make([]AgentAsset, 0, len(assets))
		for _, asset := range assets {
			if !slices.Contains(existing, asset.ID) {
				fresh = append(fresh, asset)
				created = append(created, asset.ID)
			}
		}
		if len(fresh) == 0 {
			return nil
		}
		return s.insertAgentAssetsTx(ctx, tx, workspaceID, materialID, payerID, actorID, fresh)
	})
	if err != nil {
		return nil, err
	}
	return created, nil
}

// DropAgentAssets deletes at once the assets actorID added to the material
// for an agent write that was then refused (an MCP agent's drawn canvases,
// EnsureAgentAssets), so they stop being charged and listed; their objects
// go with their rows (blob refcounts). Trashing would keep them charged for
// a day.
func (s *Store) DropAgentAssets(ctx context.Context, actorID, materialID string, ids []string) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		if err := s.lockStorageRowTx(ctx, tx, actorID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM editor_assets
			WHERE material_id=$1 AND user_id=$2 AND id = ANY($3::text[])`, materialID, actorID, ids)
		return err
	})
}

// DiscardAgentAssets trashes the assets a refused agent edit added to the
// note at once, rather than at its next save. One the note's content already
// references (a retry of an edit that committed) is kept.
func (s *Store) DiscardAgentAssets(ctx context.Context, materialID string, ids []string) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		var content string
		if err := tx.QueryRow(ctx, `SELECT content FROM materials WHERE id=$1 FOR UPDATE`, materialID).Scan(&content); err != nil {
			return err
		}
		kept, err := materialdoc.EditorAssetIDs(content)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE editor_assets SET trashed_at=now()
			WHERE material_id=$1 AND trashed_at IS NULL AND id = ANY($2::text[]) AND id <> ALL($3::text[])`,
			materialID, ids, kept)
		return err
	})
}
