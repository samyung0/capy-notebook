package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// A canvas's board as agents read and write it (todo-canvas-mcp.md §6.5): MCP's
// fetch, edit_canvas, create_canvas and view_canvas run these routes as the
// user, so the canvas's own rules apply (private to its creator until shared,
// the caller's role, its creator's account and storage). The collaboration
// server reads and writes the board through its room (store.ReadCanvasBoard,
// EditCanvasBoard). The routes are MCP's alone: any other request is not
// found, so MCP's rate classes are their only limits, and they stay out of
// the OpenAPI document.

func (a *api) registerCanvasBoard(api huma.API) {
	const tag = "materials"
	hidden := func(o *huma.Operation) { o.Hidden = true }
	regWithMaxBody(api, http.MethodGet, "/api/canvases/{id}/records", "getCanvasRecords", tag,
		"MCP only: the board of a canvas the caller holds as records, a page or one record, read through its room; with state, its whole Yjs state instead",
		http.StatusOK, 0, a.getCanvasRecords, hidden)
	regWithMaxBody(api, http.MethodPost, "/api/canvases/check", "checkNewCanvas", tag,
		"MCP only: validate initial records on an empty workspace canvas", http.StatusOK,
		materialRequestMaxBytes, a.checkNewCanvas, hidden)
	regWithMaxBody(api, http.MethodPost, "/api/canvases/{id}/edit", "editCanvas", tag,
		"MCP only: apply agent ops to a canvas the caller edits, all or none, through its room", http.StatusOK,
		materialRequestMaxBytes, a.editCanvas, hidden)
}

// mcpOnly refuses a request that is not one of MCP's tools' (auth.Dispatched).
func mcpOnly(ctx context.Context) error {
	if !auth.Dispatched(ctx) {
		return huma.Error404NotFound("not found")
	}
	return nil
}

type canvasRecordsInput struct {
	ID     string `path:"id" maxLength:"64" doc:"Canvas material id"`
	State  bool   `query:"state" doc:"The board's whole Yjs state instead of its records"`
	From   int    `query:"from" minimum:"0" doc:"The page's first record, by its place in z-order"`
	Budget int    `query:"budget" minimum:"0" doc:"The most bytes of record JSON a page holds, a comma each beside; 0 for the rest of the board"`
	Record string `query:"record" maxLength:"64" doc:"One record, whole, instead of a page"`
}

type canvasRecordsOutput struct {
	Body store.CanvasBoard
}

func (a *api) getCanvasRecords(ctx context.Context, in *canvasRecordsInput) (*canvasRecordsOutput, error) {
	if err := mcpOnly(ctx); err != nil {
		return nil, err
	}
	if _, err := a.s.GetCanvas(ctx, userID(ctx), in.ID); err != nil {
		return nil, hErr(err)
	}
	board, err := a.s.ReadCanvasBoard(ctx, userID(ctx), in.ID, store.CanvasRead{
		State: in.State, From: in.From, Budget: in.Budget, ID: in.Record,
	})
	var refusal *store.EditRefusal
	switch {
	case errors.As(err, &refusal) && refusal.Code == agenttools.ErrInvalidInput:
		// From past the board's end, or state with a page or a record.
		return nil, huma.Error422UnprocessableEntity(refusal.Message)
	case errors.As(err, &refusal) && refusal.Code == "not_found" && in.Record != "",
		errors.As(err, &refusal) && refusal.Code == agenttools.ErrUnavailableTarget:
		// A record the board lacks; the canvas's live room not answering
		// (try again shortly).
		return nil, boardRefusal(refusal)
	case errors.As(err, &refusal):
		// Gone or out of reach since the canvas was read.
		return nil, huma.Error404NotFound("not found")
	case err != nil:
		return nil, hErr(err)
	}
	return &canvasRecordsOutput{Body: board}, nil
}

// boardRefusal is the collaboration server's refusal as the agent reads it:
// 409 with its code, message and what it missed as it is now (details), as a
// document edit's refusal carries them.
func boardRefusal(refusal *store.EditRefusal) error {
	return &huma.ErrorModel{
		Status: http.StatusConflict, Title: http.StatusText(http.StatusConflict), Detail: refusal.Message,
		Errors: []*huma.ErrorDetail{{Message: string(refusal.Code), Value: refusal.Details}},
	}
}

type checkCanvasInput struct {
	Body struct {
		WorkspaceID string           `json:"workspaceId,omitempty" maxLength:"64"`
		Ops         []map[string]any `json:"ops" minItems:"1" maxItems:"50" nullable:"false"`
	}
}
type checkCanvasOutput struct {
	Body struct {
		Valid bool `json:"valid"`
	}
}

// Repeat authorization and validation on the write. A successful check never grants access.
func (a *api) checkNewCanvas(ctx context.Context, in *checkCanvasInput) (*checkCanvasOutput, error) {
	if err := mcpOnly(ctx); err != nil {
		return nil, err
	}
	var canvas store.Canvas
	canvas.CanvasWorkspaceID = in.Body.WorkspaceID
	if canvas.CanvasWorkspaceID != "" {
		if err := a.requireWorkspaceMember(ctx, canvas.CanvasWorkspaceID); err != nil {
			return nil, err
		}
	}
	for i, op := range in.Body.Ops {
		if op["op"] != "add" {
			return nil, canvasOpRefusal(i+1, "a new canvas takes add operations only")
		}
		if len(assetsIn(op)) > 0 {
			return nil, canvasOpRefusal(i+1, "create the canvas first, upload its images, then add them with edit_canvas")
		}
	}
	if err := a.checkCanvasOps(ctx, canvas, in.Body.Ops); err != nil {
		return nil, err
	}
	if err := a.s.CheckNewCanvas(ctx, in.Body.Ops); err != nil {
		var refusal *store.EditRefusal
		if errors.As(err, &refusal) {
			return nil, boardRefusal(refusal)
		}
		return nil, hErr(err)
	}
	var out checkCanvasOutput
	out.Body.Valid = true
	return &out, nil
}

type editCanvasInput struct {
	ID   string `path:"id" maxLength:"64" doc:"Canvas material id"`
	Body struct {
		RequestID string `json:"requestId" minLength:"1" maxLength:"64" doc:"The caller's key for this edit: the same key with the same ops answers the first edit again"`
		// At most agenttools.MCPCanvasOpsMax.
		Ops []map[string]any `json:"ops" minItems:"1" maxItems:"50" nullable:"false" doc:"The ops, applied in order, all or none: add, edit, replace or remove (todo-canvas-mcp.md §6.3)"`
	}
}

type editCanvasOutput struct {
	Body store.CanvasBoardEdit
}

// editCanvas applies agent ops to a canvas its caller edits, while its creator,
// who pays for it, may still add to it. Before collab sees them, every material
// card is checked against what the canvas's own cards may show and named after
// its material, and every image must be one uploaded to this canvas.
func (a *api) editCanvas(ctx context.Context, in *editCanvasInput) (*editCanvasOutput, error) {
	if err := mcpOnly(ctx); err != nil {
		return nil, err
	}
	canvas, err := a.s.GetCanvas(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	if !store.RoleCanEdit(canvas.Role) {
		// The caller sees the canvas, so the refusal says why.
		return nil, &huma.ErrorModel{
			Status: http.StatusForbidden, Title: http.StatusText(http.StatusForbidden),
			Detail: "the user views this canvas but does not edit it",
			Errors: []*huma.ErrorDetail{{Message: "permission_denied"}},
		}
	}
	if err := a.editErr(ctx, canvas.OwnerUserID); err != nil {
		return nil, hErr(err)
	}
	if err := a.s.StorageFullErr(ctx, canvas.OwnerUserID); err != nil {
		return nil, hErr(err)
	}
	if len(in.Body.Ops) > agenttools.MCPCanvasOpsMax {
		return nil, huma.Error422UnprocessableEntity(fmt.Sprintf("at most %d ops a call", agenttools.MCPCanvasOpsMax))
	}
	// Over the ops as the caller sent them, before their cards are filled
	// in: the same call again, after a card's material was renamed, is the
	// same edit.
	hash, err := store.RequestHash(in.Body.Ops)
	if err != nil {
		return nil, hErr(err)
	}
	if err := a.checkCanvasOps(ctx, canvas, in.Body.Ops); err != nil {
		return nil, err
	}
	// Uncancelled, as a document edit: a lost answer may still commit, and the
	// same request id then answers it again.
	edit, err := a.s.EditCanvasBoard(context.WithoutCancel(ctx), userID(ctx), canvas.ID, store.CanvasOperation{
		ID: store.RequestOperationID(userID(ctx), in.Body.RequestID), RequestHash: hash,
	}, in.Body.Ops)
	var refusal *store.EditRefusal
	if errors.As(err, &refusal) {
		// A stale seen, a missing id, a locked element, a record the key
		// table refuses.
		return nil, boardRefusal(refusal)
	}
	if err != nil {
		return nil, hErr(err)
	}
	return &editCanvasOutput{Body: edit}, nil
}

// canvasOpRefusal is an op Go refuses before collab sees it.
func canvasOpRefusal(n int, format string, args ...any) error {
	return &huma.ErrorModel{
		Status: http.StatusUnprocessableEntity, Title: http.StatusText(http.StatusUnprocessableEntity),
		Detail: fmt.Sprintf("op %d: ", n) + fmt.Sprintf(format, args...),
		Errors: []*huma.ErrorDetail{{Message: "invalid_input"}},
	}
}

// checkCanvasOps checks the cards and images ops write (§6.5); collab checks
// everything else. An added or replacing record of type material, and an
// edit's set naming materialId, get the material's kind and title; an edit
// of a material card cannot set its title or kind apart from its material.
// Every asset an op names, an image's or a note card's image block's, must be
// one of the canvas's own image assets.
func (a *api) checkCanvasOps(ctx context.Context, canvas store.Canvas, ops []map[string]any) error {
	var own []string
	loaded := false
	// The type of each record an earlier op of the call added or replaced.
	types := map[string]string{}
	for i, op := range ops {
		n := i + 1
		switch op["op"] {
		case "add", "replace":
			record, _ := op["record"].(map[string]any)
			if record == nil {
				break
			}
			id, _ := record["id"].(string)
			if op["op"] == "replace" {
				id, _ = op["id"].(string)
			}
			kind, _ := record["type"].(string)
			if id != "" {
				types[id] = kind
			}
			if kind != "material" {
				break
			}
			if err := a.fillCard(ctx, canvas, n, record); err != nil {
				return err
			}
		case "edit":
			set, _ := op["set"].(map[string]any)
			if _, named := set["materialId"]; named {
				if err := a.fillCard(ctx, canvas, n, set); err != nil {
					return err
				}
				break
			}
			_, title := set["title"]
			_, kind := set["kind"]
			if !title && !kind {
				break
			}
			// A group's title and a chart's kind are theirs to set.
			id, _ := op["id"].(string)
			typ, known := types[id]
			if !known {
				var err error
				if typ, err = a.recordType(ctx, canvas.ID, id); err != nil {
					return err
				}
			}
			if typ == "material" {
				return canvasOpRefusal(n, "a material card's title and kind follow its material: set materialId to show another")
			}
		}
		for _, asset := range assetsIn(op) {
			if !loaded {
				var err error
				if own, err = a.s.CanvasImageAssets(ctx, canvas.ID); err != nil {
					return hErr(err)
				}
				loaded = true
			}
			if !slices.Contains(own, asset) {
				return canvasOpRefusal(n, "asset %q is not an image uploaded to this canvas: upload it with "+
					"create_upload_link and the canvas's id as material_id, then use the asset id its PUT answered", asset)
			}
		}
	}
	return nil
}

// recordType is the type of the board's record id as it is now, "" when the
// board holds none (collab refuses the op then).
func (a *api) recordType(ctx context.Context, canvasID, id string) (string, error) {
	board, err := a.s.ReadCanvasBoard(ctx, userID(ctx), canvasID, store.CanvasRead{ID: id})
	var refusal *store.EditRefusal
	switch {
	case errors.As(err, &refusal) && refusal.Code == "not_found":
		return "", nil
	case errors.As(err, &refusal):
		return "", boardRefusal(refusal)
	case err != nil:
		return "", hErr(err)
	}
	var record struct {
		Type string `json:"type"`
	}
	if len(board.Records) == 1 {
		_ = json.Unmarshal(board.Records[0], &record)
	}
	return record.Type, nil
}

// fillCard checks the material card that card (a record, or an edit's set)
// names, and gives it the material's kind and title.
func (a *api) fillCard(ctx context.Context, canvas store.Canvas, n int, card map[string]any) error {
	id, _ := card["materialId"].(string)
	if id == "" {
		return canvasOpRefusal(n, "a material card names its quiz, flashcard set or film by materialId")
	}
	kind, title, err := a.cardMaterial(ctx, canvas, id)
	var refused *huma.ErrorModel
	if errors.As(err, &refused) {
		refused.Detail = fmt.Sprintf("op %d: %s", n, refused.Detail)
		return refused
	}
	if err != nil {
		return hErr(err)
	}
	if given, ok := card["kind"].(string); ok && given != kind {
		return canvasOpRefusal(n, "%s is a %s, not a %s", id, kind, given)
	}
	card["kind"], card["title"] = kind, title
	return nil
}

// cardMaterial is what a material card on canvas may show, as the canvas's
// Misc panel lists it (useCanvasMaterials, useCanvasFilms): a quiz or flashcard
// set of its own (not one inside a note, nor a graded quiz's) the caller can
// open, in the canvas's workspace when it was drawn in one; or a film there.
// A canvas outside workspaces shows no films.
func (a *api) cardMaterial(ctx context.Context, canvas store.Canvas, id string) (kind, title string, err error) {
	refuse := func(detail string) (string, string, error) {
		return "", "", &huma.ErrorModel{
			Status: http.StatusUnprocessableEntity, Title: http.StatusText(http.StatusUnprocessableEntity),
			Detail: detail, Errors: []*huma.ErrorDetail{{Message: "invalid_input"}},
		}
	}
	unknown := fmt.Sprintf("no quiz, flashcard set or film %s that the user can open", id)
	elsewhere := "this canvas's cards show the quizzes, flashcard sets and films of its own workspace"
	// Who may open it: a role, or not found.
	opens := func(role store.WorkspaceRole, err error) (bool, error) {
		if errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrForbidden) {
			return false, nil
		}
		return role != "", err
	}
	user := userID(ctx)
	mt, err := a.s.GetMaterial(ctx, id)
	switch {
	case err == nil:
		if mt.Kind != store.MaterialQuiz && mt.Kind != store.MaterialFlashcards || mt.ParentMaterialID != "" || mt.AssignmentID != "" {
			return refuse(id + " is not a quiz or flashcard set of its own: a card shows one from list_files")
		}
		if ok, err := opens(a.s.MaterialEffectiveRole(ctx, user, id)); err != nil || !ok {
			if err != nil {
				return "", "", err
			}
			return refuse(unknown)
		}
		if canvas.CanvasWorkspaceID != "" && mt.WorkspaceID != canvas.CanvasWorkspaceID {
			return refuse(elsewhere)
		}
		return string(mt.Kind), mt.Title, nil
	case !errors.Is(err, store.ErrNotFound):
		return "", "", err
	}
	file, err := a.s.GetFile(ctx, id)
	if errors.Is(err, store.ErrNotFound) {
		return refuse(unknown)
	}
	if err != nil {
		return "", "", err
	}
	if ok, err := opens(a.s.FileEffectiveRole(ctx, user, id)); err != nil || !ok || file.Kind != store.FileFilm {
		if err != nil {
			return "", "", err
		}
		return refuse(unknown)
	}
	if canvas.CanvasWorkspaceID == "" {
		return refuse("a canvas outside workspaces shows no film cards")
	}
	if file.WorkspaceID != canvas.CanvasWorkspaceID {
		return refuse(elsewhere)
	}
	return string(store.FileFilm), file.Name, nil
}

// assetsIn is every asset an op names: an image record's, an image block's in
// a note card, at any depth.
func assetsIn(v any) []string {
	var out []string
	switch v := v.(type) {
	case map[string]any:
		for key, value := range v {
			if asset, ok := value.(string); ok && key == "asset" {
				out = append(out, asset)
				continue
			}
			out = append(out, assetsIn(value)...)
		}
	case []any:
		for _, value := range v {
			out = append(out, assetsIn(value)...)
		}
	}
	return out
}
