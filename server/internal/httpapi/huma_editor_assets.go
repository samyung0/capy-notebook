package httpapi

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The images and audio a caller pays for (M16) list on its Files page
// (listItems), where it may delete any. Uploads and resolve stay on raw chi
// (editor_assets.go). A quiz's or bank question's boards (a canvas block's
// or a drawn sample answer's) are board JSON kept in their asset rows (Epo
// 2026-12-12, todo-canvas-picture-renderer.md §13): posted and read here.

type editorAssetIDInput struct {
	AssetID string `path:"assetId"`
}

// boardMaxBody bounds a request carrying one board as JSON.
const boardMaxBody = fieldlimits.DrawingBoardBytes + 8<<10

type boardInput struct {
	ID   string `path:"id"`
	Body struct {
		Board json.RawMessage `json:"board" doc:"The board as board JSON (boardJson.ts), at most 525 KiB compact"`
	}
}

type boardCreatedOutput struct {
	Body struct {
		AssetID   string `json:"assetId" doc:"The board asset the question's canvas block or drawn sample answer names"`
		SizeBytes int64  `json:"sizeBytes" doc:"The board's stored size, as charged"`
	}
}

func (a *api) registerEditorAssets(api huma.API) {
	const tag = "Content"
	reg(api, http.MethodDelete, "/api/editor-assets/{assetId}", "deleteEditorAsset", tag, "Delete an image or audio clip the caller pays for in a note it can no longer open", http.StatusNoContent, a.deleteEditorAsset)
	regWithMaxBody(api, http.MethodPost, "/api/materials/{id}/boards", "createMaterialBoard", tag,
		"Store a quiz's board (a canvas block's or a drawn sample answer's) as an asset of the quiz", http.StatusCreated, boardMaxBody, a.createMaterialBoard)
	regWithMaxBody(api, http.MethodPost, "/api/item-banks/{id}/question-boards", "createBankQuestionBoard", tag,
		"Store a bank question's board, which waits for the question's save to name it", http.StatusCreated, boardMaxBody, a.createBankQuestionBoard)
	reg(api, http.MethodGet, "/api/editor-assets/{assetId}/board", "getEditorAssetBoard", tag,
		"A board asset's board, as board JSON, to whoever may open the asset", http.StatusOK, a.getEditorAssetBoard)
}

func (a *api) deleteEditorAsset(ctx context.Context, in *editorAssetIDInput) (*Empty, error) {
	if err := a.s.DeleteEditorAsset(ctx, userID(ctx), in.AssetID); err != nil {
		return nil, hErr(err)
	}
	return &Empty{}, nil
}

// createMaterialBoard stores a board for a quiz an editor edits, charged to
// them (the uploader pays, M16); the quiz's saves prune it once no question
// names it. A canvas takes none: its board lives in its room (Epo
// 2026-11-18).
func (a *api) createMaterialBoard(ctx context.Context, in *boardInput) (*boardCreatedOutput, error) {
	if err := a.s.AssertMaterialEditor(ctx, userID(ctx), in.ID); err != nil {
		return nil, hErr(err)
	}
	workspaceID, kind, _, err := a.s.EditorAssetMaterial(ctx, in.ID, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	if kind == store.MaterialCanvas {
		return nil, huma.Error400BadRequest("a canvas takes no board asset")
	}
	return a.createBoard(ctx, store.AssetScope{WorkspaceID: workspaceID, MaterialID: in.ID}, in.Body.Board)
}

// createBankQuestionBoard stores a board for a bank question its editors
// write (Epo 2026-12-08), charged to its maker, waiting in the trash for the
// question's save to take it (as its images' uploads do).
func (a *api) createBankQuestionBoard(ctx context.Context, in *boardInput) (*boardCreatedOutput, error) {
	bank, err := a.s.GetItemBank(ctx, userID(ctx), in.ID)
	if err == nil && bank.Role != store.BankOwner && bank.Role != store.BankEditor {
		err = store.ErrForbidden
	}
	if err != nil {
		return nil, bankError(err)
	}
	return a.createBoard(ctx, store.AssetScope{BankID: bank.ID}, in.Body.Board)
}

func (a *api) createBoard(ctx context.Context, scope store.AssetScope, raw json.RawMessage) (*boardCreatedOutput, error) {
	board, err := checkedBoard(raw, "this board is too big to save", boardcatalog.CanvasPicturesOver())
	if err != nil {
		return nil, err
	}
	asset, err := a.s.CreateBoardAsset(ctx, scope, userID(ctx), board)
	if scope.BankID != "" && err != nil {
		return nil, bankError(err)
	}
	if err != nil {
		return nil, hErr(err)
	}
	out := &boardCreatedOutput{}
	out.Body.AssetID, out.Body.SizeBytes = asset.ID, asset.SizeBytes
	return out, nil
}

// getEditorAssetBoard answers a board asset's board to whoever may open the
// asset, as resolve admits them. A board asset's board never changes (a new
// drawing is a new asset), so it is cached privately.
func (a *api) getEditorAssetBoard(ctx context.Context, in *editorAssetIDInput) (*cachedBoardOutput, error) {
	assets, err := a.checkEditorAssets(ctx, userID(ctx), []string{in.AssetID})
	if err != nil {
		return nil, hErr(err)
	}
	if !assets[0].Readable || assets[0].Purpose != "board" {
		return nil, hErr(store.ErrNotFound)
	}
	board, err := a.s.EditorAssetBoard(ctx, in.AssetID)
	if err != nil {
		return nil, hErr(err)
	}
	return &cachedBoardOutput{CacheControl: "private, max-age=3600", Body: board}, nil
}

// cachedBoardOutput answers a board that never changes under its id.
type cachedBoardOutput struct {
	CacheControl string          `header:"Cache-Control"`
	Body         json.RawMessage `doc:"The board as board JSON (boardJson.ts)"`
}
