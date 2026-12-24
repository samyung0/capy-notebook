package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/copytext"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type materialRefsOutput struct {
	Body []apimodel.MaterialRef `nullable:"false"`
}
type materialOutput struct {
	Body apimodel.Material
}

// materialCopyOutput is a material just made as a copy and what the copy left
// out.
type materialCopyOutput struct {
	Body MaterialCopy
}

type MaterialCopy struct {
	apimodel.Material
	DroppedAssets []store.DroppedAsset `json:"droppedAssets" nullable:"false" doc:"Films, pictures and clips over the caller's plan cap for one that the copy left out, and the images and films of each quiz question left out whole (number); empty for a material that is no copy"`
}

type materialUpdateOutput struct {
	Body apimodel.MaterialUpdateResult
}
type materialIDInput struct {
	ID string `path:"id"`
}
type trashMaterialInput struct {
	ID        string `path:"id"`
	RequestID string `query:"requestId" maxLength:"64" doc:"Optional idempotency key for this trash action"`
}
type createMaterialInput struct {
	ID   string `path:"id"`
	Body apimodel.CreateMaterialReq
}
type createStandaloneMaterialInput struct {
	Body apimodel.CreateMaterialReq
}
type materialsListInput struct {
	Kind        string `query:"kind" doc:"Comma-separated kinds: note, quiz, flashcards, mindmap, diagram; empty means note, quiz, flashcards"`
	WorkspaceID string `query:"workspaceId" doc:"Comma-separated workspace ids"`
	Location    string `query:"location" doc:"Comma-separated places the material lives: workspace, standalone; empty means anywhere. Note-embedded quizzes and flashcard sets are never listed"`
	Scope       string `query:"scope" enum:"owned,member" default:"owned" doc:"owned: the materials the caller pays for, wherever they sit (the Files page); member: the materials the caller can open, in its workspaces, those it is a member of and its standalone ones"`
	Sort        string `query:"sort" enum:"updated,created,title,kind,workspace" default:"updated"`
	Dir         string `query:"dir" enum:"asc,desc" default:"desc"`
	Limit       int    `query:"limit" minimum:"1" maximum:"100" default:"40"`
	Cursor      string `query:"cursor" doc:"Opaque cursor from the previous page"`
}
type materialPageOutput struct {
	Body apimodel.MaterialPage
}

// csv splits a comma-separated query value, dropping blanks.
func csv(value string) []string {
	out := []string{}
	for _, part := range strings.Split(value, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}

type updateMaterialInput struct {
	ID   string `path:"id"`
	Body apimodel.UpdateMaterialReq
}
type createEmbeddedMaterialInput struct {
	ID   string `path:"id"`
	Body apimodel.CreateEmbeddedMaterialReq
}
type updateMaterialSharingInput struct {
	ID   string `path:"id"`
	Body apimodel.UpdateStandaloneSharingReq
}

func (a *api) registerMaterials(api huma.API) {
	const tag = "Materials"
	reg(api, http.MethodGet, "/api/materials", "listOwnedMaterials", tag, "List the notes, quizzes and flashcard sets the caller pays for, or can open (scope=member)", http.StatusOK, a.listOwnedMaterials)
	regWithMaxBody(api, http.MethodPost, "/api/materials", "createStandaloneMaterial", tag, "Create a standalone note", http.StatusCreated, materialRequestMaxBytes, a.createStandaloneMaterial)
	reg(api, http.MethodGet, "/api/workspaces/{id}/materials", "listMaterials", tag, "List study materials", http.StatusOK, a.listMaterials)
	regWithMaxBody(api, http.MethodPost, "/api/workspaces/{id}/materials", "createMaterial", tag, "Create a note material", http.StatusCreated, materialRequestMaxBytes, a.createMaterial)
	reg(api, http.MethodGet, "/api/materials/{id}", "getMaterial", tag, "Get a material", http.StatusOK, a.getMaterial)
	regWithMaxBody(api, http.MethodPost, "/api/materials/{id}/embedded", "createEmbeddedMaterial", tag, "Create a quiz or flashcard set embedded in a note", http.StatusCreated, materialRequestMaxBytes, a.createEmbeddedMaterial)
	regWithMaxBody(api, http.MethodPatch, "/api/materials/{id}/metadata", "updateMaterial", tag, "Update material metadata", http.StatusOK, materialRequestMaxBytes, a.updateMaterial)
	reg(api, http.MethodPatch, "/api/materials/{id}/sharing", "updateMaterialSharing", tag, "Update standalone material sharing", http.StatusOK, a.updateMaterialSharing)
	reg(api, http.MethodDelete, "/api/materials/{id}", "deleteMaterial", tag, "Move a material to the trash", http.StatusNoContent, a.deleteMaterial)
	reg(api, http.MethodPost, "/api/materials/{id}/process-changes", "processNoteChanges", tag, "Index a workspace note's changes now", http.StatusAccepted, a.processNoteChanges)
	a.registerTrash(api)
	a.registerUndo(api)
	a.registerMembership(api)
	a.registerCollaboration(api)
}

// assertMaterialOwner checks material edit authority: the owner of a
// standalone material, or an effective editor of the containing workspace.
func (a *api) assertMaterialOwner(ctx context.Context, matID string) error {
	err := a.s.AssertMaterialEditor(ctx, userID(ctx), matID)
	if errors.Is(err, store.ErrForbidden) {
		// Existing quiz/flashcardSet handlers map only not-found; keep unauthorized
		// mutation indistinguishable from a missing private resource.
		return store.ErrNotFound
	}
	return err
}

// materialResponse renders material for a caller holding role. readOnly (see
// api.readOnly) strips editing where a frozen account makes it read-only, and
// full (see api.ownerFull) strips content editing while the storage owner is
// at its limit.
func (a *api) materialResponse(
	ctx context.Context,
	material store.Material,
	role store.WorkspaceRole,
	readOnly, full bool,
) (*materialOutput, error) {
	material.IsOwner = role == store.RoleOwner
	var storageFull store.StorageFullBy
	material.Capabilities, storageFull = editingOf(role, readOnly, full, material.OwnerUserID, userID(ctx))
	if role == "" {
		material.Role = nil
	} else {
		material.Role = &role
	}
	body, err := apimodel.FromMaterial(material)
	if err != nil {
		return nil, materialContentError(ctx, material.ID, err)
	}
	body.SharePath = a.s.MaterialSharePath(material)
	if err := a.signCovers(ctx, body.Cover); err != nil {
		return nil, hErr(err)
	}
	tags, editor, description, err := a.s.MaterialMeta(ctx, material.ID)
	if err != nil {
		return nil, hErr(err)
	}
	body.Tags, body.LastEditedBy, body.Description = apimodel.WrapTags(tags), editor, description
	// A note's footer also credits its live embeds: the app unions them with
	// the document's current embeds (Epo 2026-10-11), so it gets them by id.
	if material.Kind == "note" {
		if body.EmbedCredits, err = a.s.EmbedCredits(ctx, material.ID); err != nil {
			return nil, hErr(err)
		}
	}
	// The reader's plan: an image or audio file they add is charged to them
	// (M16).
	limits, err := a.s.PayerPlanLimits(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	body.ImageMaxBytes = limits.EditorAssetBytes("image")
	body.AudioMaxBytes = limits.EditorAssetBytes("audio")
	if body.RemovedAssetIDs, err = a.s.MissingEditorAssetIDs(ctx, body.Content.EditorAssetIDs()); err != nil {
		return nil, hErr(err)
	}
	body.StorageFull = storageFull
	return &materialOutput{Body: body}, nil
}

// editingOf is what a material's response says of the caller's editing, for a
// caller holding role on a material payerID pays for: its capabilities, with
// editing off where readOnly (api.readOnly: a frozen account) and content
// editing off where full (api.ownerFull: the payer at its storage limit), and,
// for an editor no frozen account stops, whose full storage that is. A canvas
// says the same (canvasResponse).
func editingOf(role store.WorkspaceRole, readOnly, full bool, payerID, viewerID string) (store.AccessCapabilities, store.StorageFullBy) {
	capabilities := store.CapabilitiesForRole(role, true)
	capabilities.CanEdit = capabilities.CanEdit && !readOnly
	capabilities.CanEditContent = capabilities.CanEdit && !full
	var storageFull store.StorageFullBy
	if store.RoleCanEdit(role) && !readOnly {
		storageFull = store.FullBy(full, payerID, viewerID)
	}
	return capabilities, storageFull
}

func (a *api) listMaterials(ctx context.Context, in *workspaceIDInput) (*materialRefsOutput, error) {
	if _, err := a.workspaceRead(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	res, err := a.s.ListMaterialRefs(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	return &materialRefsOutput{Body: res}, nil
}

func (a *api) listOwnedMaterials(ctx context.Context, in *materialsListInput) (*materialPageOutput, error) {
	for _, kind := range csv(in.Kind) {
		switch kind {
		case "note", "quiz", "flashcards", "mindmap", "diagram", "canvas":
		default:
			return nil, huma.Error400BadRequest("unsupported material kind")
		}
	}
	for _, location := range csv(in.Location) {
		switch location {
		case "workspace", "standalone":
		default:
			return nil, huma.Error400BadRequest("unsupported material location")
		}
	}
	page, err := a.s.ListOwnedMaterials(ctx, userID(ctx), store.MaterialListFilter{
		Kinds: csv(in.Kind), WorkspaceIDs: csv(in.WorkspaceID), Locations: csv(in.Location), Member: in.Scope == "member",
		Sort: in.Sort, Ascending: in.Dir == "asc", Limit: in.Limit, Cursor: in.Cursor,
	})
	if err != nil {
		return nil, hErr(err)
	}
	if err := a.signMaterialCovers(ctx, page.Items); err != nil {
		return nil, err
	}
	return &materialPageOutput{Body: page}, nil
}

// createStandaloneMaterial creates a note outside any workspace. Standalone
// quizzes and flashcard sets keep their typed creation routes.
func (a *api) createStandaloneMaterial(ctx context.Context, in *createStandaloneMaterialInput) (*materialOutput, error) {
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	if in.Body.GradedQuiz != nil {
		return nil, huma.Error422UnprocessableEntity("a graded quiz is made in a workspace")
	}
	if in.Body.Kind != "note" {
		return nil, huma.Error400BadRequest("unsupported material kind")
	}
	title := string(in.Body.Title)
	if title == "" {
		title = copytext.T(a.userLocale(ctx, userID(ctx)), copytext.UntitledNote)
	}
	content := materialdoc.Empty()
	if in.Body.Content != nil {
		content = *in.Body.Content
	}
	raw, err := materialdoc.Marshal(content)
	if err != nil {
		return nil, huma.Error400BadRequest(err.Error())
	}
	if err := materialdoc.ValidateKind(raw, "note"); err != nil {
		return nil, huma.Error400BadRequest(err.Error())
	}
	res, err := a.s.CreateMaterial(ctx, store.Material{
		CreatedBy: userID(ctx), Kind: "note", Title: title, Content: raw, Privacy: "private",
	})
	if err != nil {
		return nil, hErr(err)
	}
	return a.materialResponse(ctx, res, store.RoleOwner, false, false)
}

func (a *api) createMaterial(ctx context.Context, in *createMaterialInput) (*materialOutput, error) {
	if err := a.s.AssertWorkspaceEditor(ctx, userID(ctx), in.ID); err != nil {
		return nil, collaborationError(err)
	}
	ws, err := a.s.GetWorkspaceShared(ctx, in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	kind := in.Body.Kind
	// Mind maps are no longer made, only opened (Epo 2026-11-13); a diagram
	// holds Mermaid's mindmap syntax.
	switch kind {
	case "note", "quiz", "flashcards", "diagram":
	default:
		return nil, huma.Error400BadRequest("unsupported material kind")
	}
	title := string(in.Body.Title)
	if title == "" {
		var err error
		title, err = a.s.DisambiguateMaterialTitle(ctx, in.ID, copytext.T(a.userLocale(ctx, userID(ctx)), copytext.UntitledNote))
		if err != nil {
			return nil, hErr(err)
		}
	}
	content := materialdoc.Empty()
	if in.Body.Content != nil {
		content = *in.Body.Content
	}
	raw, err := materialdoc.Marshal(content)
	if err != nil {
		return nil, huma.Error400BadRequest(err.Error())
	}
	if err := materialdoc.ValidateKind(raw, string(kind)); err != nil {
		return nil, huma.Error400BadRequest(err.Error())
	}
	res, err := a.s.CreateMaterial(ctx, store.Material{
		CreatedBy:      userID(ctx),
		WorkspaceID:    in.ID,
		WorkspaceName:  ws.Name,
		Kind:           kind,
		Title:          title,
		Content:        raw,
		ScopeTopics:    in.Body.ScopeTopics,
		ScopeFileNames: in.Body.ScopeFileNames,
		Privacy:        "private",
		GradedQuiz:     gradedQuizForm(in.Body.GradedQuiz),
		// A quiz starts hidden from members until shown (Epo 2026-11-16,
		// every quiz an editor makes).
		Hidden: kind == store.MaterialQuiz,
	})
	if err != nil {
		return nil, assignmentError(err)
	}
	a.gradedQuizMade(ctx, res.AssignmentID)
	role, err := a.s.MaterialEffectiveRole(ctx, userID(ctx), res.ID)
	if err != nil {
		return nil, hErr(err)
	}
	return a.materialResponse(ctx, res, role, false, false)
}

// getMaterialInput can leave the body out: a device that keeps a copy of the
// note paints from it and joins the room by difference (Epo 2026-11-04), so
// only the rest of the read travels.
type getMaterialInput struct {
	ID        string `path:"id"`
	NoContent bool   `query:"noContent" doc:"Leave the document out (an empty value), for a device holding its own copy"`
}

func (a *api) getMaterial(ctx context.Context, in *getMaterialInput) (*materialOutput, error) {
	role, err := a.s.MaterialEffectiveRole(ctx, userID(ctx), in.ID)
	if err != nil {
		return a.getTrashedMaterial(ctx, in, err)
	}
	a.checked(in.ID)
	// Not found past the role check: trashed since, read as a trashed one.
	res, err := a.s.GetMaterial(ctx, in.ID)
	if err != nil {
		return a.getTrashedMaterial(ctx, in, err)
	}
	// View reads a material (a note, a live quiz or set, a diagram or
	// mindmap, Q453) while its room may hold edits the idle projection has
	// not written yet: the room projects them now. A failed projection serves
	// the stored one and is reported.
	if !in.NoContent && a.projectLive(ctx, in.ID) {
		if res, err = a.s.GetMaterial(ctx, in.ID); err != nil {
			return a.getTrashedMaterial(ctx, in, err)
		}
	}
	readOnly, err := a.readOnly(ctx, res.OwnerUserID)
	if err != nil {
		return nil, hErr(err)
	}
	full, err := a.ownerFull(ctx, res.OwnerUserID)
	if err != nil {
		return nil, hErr(err)
	}
	out, err := a.materialResponse(ctx, res, role, readOnly, full)
	// The workspace reads a quiz to view it, without keys. Editing joins the
	// quiz's live rooms; only note export reads GET /api/quizzes/{id}/edit.
	if err == nil && res.Kind == "quiz" {
		if err := materialdoc.LearnerQuiz(out.Body.Content); err != nil {
			return nil, storedContentError(ctx, in.ID, err)
		}
	}
	if err == nil && in.NoContent {
		out.Body.Content.Value = []map[string]any{}
	}
	return out, err
}

// getTrashedMaterial opens a trashed material from the Trash: no role, so
// every capability is off and the app shows it read-only.
func (a *api) getTrashedMaterial(ctx context.Context, in *getMaterialInput, denied error) (*materialOutput, error) {
	mt, err := a.trashedMaterial(ctx, in.ID, !in.NoContent, denied)
	if err != nil {
		live := func() error { _, err := a.s.MaterialEffectiveRole(ctx, userID(ctx), in.ID); return err }
		if gone := a.deletedError(ctx, agenttools.KindMaterial, in.ID, err, live); gone != nil {
			return nil, gone
		}
		return nil, hErr(err)
	}
	out, err := a.materialResponse(ctx, mt, "", true, false)
	if err != nil {
		return nil, err
	}
	if mt.Kind == "quiz" {
		if err := materialdoc.LearnerQuiz(out.Body.Content); err != nil {
			return nil, storedContentError(ctx, in.ID, err)
		}
	}
	if in.NoContent {
		out.Body.Content.Value = []map[string]any{}
	}
	return out, nil
}

func (a *api) updateMaterial(
	ctx context.Context,
	in *updateMaterialInput,
) (*materialUpdateOutput, error) {
	// Metadata is an edit, refused for a frozen actor here and for a frozen
	// owner by the store. Content goes through collaboration and sharing has
	// its own path.
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	if err := a.s.AssertMaterialEditor(ctx, userID(ctx), in.ID); err != nil {
		return nil, collaborationError(err)
	}
	coverArt, clearCover, err := in.Body.CoverPatch.Check()
	if err != nil {
		return nil, err
	}
	patch := store.MaterialPatch{
		Description:    apimodel.Str(in.Body.Description),
		NoteFont:       in.Body.NoteFont,
		Title:          apimodel.Str(in.Body.Title),
		ScopeTopics:    in.Body.ScopeTopics,
		ScopeFileNames: in.Body.ScopeFileNames,
		Cover:          coverArt,
		ClearCover:     clearCover,
		UpdatedBy:      userID(ctx),
	}
	if in.Body.Tags != nil {
		tags := apimodel.ToTagRefs(*in.Body.Tags)
		patch.Tags = &tags
	}
	// topicId: "" unfiles (NULL), a real id files it, omitted leaves it.
	if in.Body.TopicID != nil {
		if *in.Body.TopicID == "" {
			var none *string
			patch.TopicID = &none
		} else {
			cid := *in.Body.TopicID
			p := &cid
			patch.TopicID = &p
		}
	}
	res, err := a.s.UpdateMaterial(ctx, in.ID, patch)
	if err != nil {
		if errors.Is(err, materialdoc.ErrInvalid) {
			return nil, huma.Error400BadRequest(err.Error())
		}
		return nil, hErr(err)
	}
	return &materialUpdateOutput{Body: apimodel.MaterialUpdateResult{
		ID:           res.ID,
		Revision:     res.Revision,
		ContentBytes: len(res.Content),
		NodeCount:    res.NodeCount,
		MaxDepth:     res.MaxDepth,
		UpdatedAt:    res.UpdatedAt,
	}}, nil
}

// updateMaterialSharing: narrowing is a recovery action a frozen account
// keeps; the store refuses widening.
func (a *api) updateMaterialSharing(
	ctx context.Context,
	in *updateMaterialSharingInput,
) (*materialOutput, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	material, err := a.s.UpdateStandaloneMaterialPrivacy(
		ctx, userID(ctx), in.ID, "", in.Body.Privacy,
	)
	if err != nil {
		return nil, hErr(err)
	}
	readOnly, err := a.readOnly(ctx, material.OwnerUserID)
	if err != nil {
		return nil, hErr(err)
	}
	full, err := a.ownerFull(ctx, material.OwnerUserID)
	if err != nil {
		return nil, hErr(err)
	}
	return a.materialResponse(ctx, material, store.RoleOwner, readOnly, full)
}

// deleteMaterial moves the material into the trash (see deleteFile).
func (a *api) createEmbeddedMaterial(ctx context.Context, in *createEmbeddedMaterialInput) (*materialCopyOutput, error) {
	if err := a.assertMaterialOwner(ctx, in.ID); err != nil {
		return nil, collaborationError(err)
	}
	if in.Body.Kind != "quiz" && in.Body.Kind != "flashcards" {
		return nil, huma.Error400BadRequest("unsupported embedded material kind")
	}
	if in.Body.SourceID != "" {
		return a.copyIntoNote(ctx, in)
	}
	cards := make([][2]string, len(in.Body.Cards))
	for i, card := range in.Body.Cards {
		cards[i] = [2]string{card.Front, card.Back}
	}
	mt, err := a.s.CreateEmbeddedMaterial(ctx, userID(ctx), in.ID, store.EmbeddedDraft{
		Kind: in.Body.Kind, Questions: apimodel.EncodeQuestions(in.Body.Questions),
		Cards: cards,
	})
	if errors.Is(err, materialdoc.ErrInvalid) {
		// The request's questions or cards, answered as createMaterial does.
		return nil, huma.Error400BadRequest(err.Error())
	}
	if err != nil {
		return nil, hErr(err)
	}
	return a.materialCopyResponse(ctx, mt, nil)
}

// materialCopyResponse renders a material the caller just made.
func (a *api) materialCopyResponse(ctx context.Context, mt store.Material, dropped []store.DroppedAsset) (*materialCopyOutput, error) {
	role, err := a.s.MaterialEffectiveRole(ctx, userID(ctx), mt.ID)
	if err != nil {
		return nil, hErr(err)
	}
	made, err := a.materialResponse(ctx, mt, role, false, false)
	if err != nil {
		return nil, err
	}
	return &materialCopyOutput{Body: MaterialCopy{Material: made.Body, DroppedAssets: droppedList(dropped)}}, nil
}

// copyIntoNote is the Quiz or Flashcards picker's Insert: the note's own copy
// of a quiz or set the caller may open, made as a paste's copy is (questions
// or cards and their images, no attempts or progress). One the caller cannot
// open, or of another kind, is 404; one past a quota is the quota's error.
func (a *api) copyIntoNote(ctx context.Context, in *createEmbeddedMaterialInput) (*materialCopyOutput, error) {
	actor := userID(ctx)
	src, err := a.s.GetMaterial(ctx, in.Body.SourceID)
	if err != nil {
		return nil, hErr(err)
	}
	if src.Kind != in.Body.Kind {
		return nil, hErr(store.ErrNotFound)
	}
	// The actor pays for the copied images, under its plan caps (M16).
	_, _, limits, err := a.s.EditorAssetMaterial(ctx, in.ID, actor)
	if err != nil {
		return nil, hErr(err)
	}
	adopted, paste, err := a.s.AdoptEmbeddedMaterials(ctx, actor, in.ID,
		[]store.EmbeddedAdoption{{SourceID: src.ID, Copy: true, Standalone: true}}, limits)
	if err != nil {
		return nil, hErr(err)
	}
	if adopted[0] == "" {
		if paste.Refused != nil {
			return nil, hErr(paste.Refused)
		}
		return nil, hErr(store.ErrNotFound)
	}
	a.copyCloneThumbnails(ctx, paste.Thumbnails)
	mt, err := a.s.GetMaterial(ctx, adopted[0])
	if err != nil {
		return nil, hErr(err)
	}
	return a.materialCopyResponse(ctx, mt, paste.Dropped)
}

func (a *api) deleteMaterial(ctx context.Context, in *trashMaterialInput) (*Empty, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	if err := a.orPayer(ctx, agenttools.KindMaterial, in.ID, a.assertMaterialOwner(ctx, in.ID)); err != nil {
		return nil, collaborationError(err)
	}
	op, err := trashOperation(ctx, in.RequestID, agenttools.KindMaterial, in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	if _, err := a.s.TrashMaterial(ctx, userID(ctx), in.ID, "", op); err != nil {
		return nil, trashError(err)
	}
	return &Empty{}, nil
}

// processNoteChanges is a note's Process in the Indexing tab: the owner
// queues its index job now (ProcessNoteChanges); another member gets 403.
func (a *api) processNoteChanges(ctx context.Context, in *materialIDInput) (*Empty, error) {
	if _, err := a.s.ProcessNoteChanges(ctx, userID(ctx), in.ID); err != nil {
		return nil, collaborationError(err)
	}
	return &Empty{}, nil
}
