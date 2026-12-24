package httpapi

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"io"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type discussionsOutput struct {
	Body []apimodel.Discussion `nullable:"false"`
}
type discussionOutput struct{ Body apimodel.Discussion }
type commentOutput struct{ Body apimodel.Comment }

type createDiscussionInput struct {
	ID   string `path:"id"`
	Body apimodel.CreateDiscussionReq
}

type discussionIDInput struct {
	ID string `path:"id"`
}

type createCommentInput struct {
	ID   string `path:"id"`
	Body apimodel.CreateCommentReq
}

type updateCommentBodyInput struct {
	ID   string `path:"id"`
	Body apimodel.UpdateCommentReq
}

type collaborationTokenInput struct {
	ID string `path:"id"`
}

// MaterialCollaborationTokenBody names the document: a quiz's keys document
// goes to editors who can write only (live-items, Epo 2026-10-10). Access
// "read" asks for a read channel whatever the user may do: a View or a study
// page never writes, and the server then refuses anything it sends
// (live-items REVIEW5 N2).
type MaterialCollaborationTokenBody struct {
	Document string `json:"document,omitempty" enum:"content,keys"`
	Access   string `json:"access,omitempty" enum:"read"`
	// PreviousToken is the session's last token for this room, even expired:
	// the new token offers its client id again (Q236, regrantedClientIDs).
	PreviousToken string `json:"previousToken,omitempty" maxLength:"8192"`
}

type materialCollaborationTokenInput struct {
	ID   string                          `path:"id"`
	Body *MaterialCollaborationTokenBody `required:"false"`
}

type collaborationTokenResponse struct {
	Token string `json:"token"`
	Room  string `json:"room"`
	URL   string `json:"url"`
	// read is what a viewer gets (signed-in viewers watch the room live, Epo
	// 2026-10-10), and the downgrade an editor gets when a frozen account
	// (their own, or the storage owner's) makes the material read-only, or the
	// storage owner is at its limit (view-only).
	Access    string `json:"access" enum:"write,read"`
	ExpiresAt int64  `json:"expiresAt"`
}

type collaborationTokenOutput struct {
	Body collaborationTokenResponse
}

type projectMaterialReq struct {
	// A quiz: every editor asset its live documents reference, complete
	// questions or not, kept from the asset prune (live-items REVIEW1 S4).
	AssetIDs   []string             `json:"assetIds,omitempty"`
	Content    materialdoc.Envelope `json:"content"`
	YjsVersion int64                `json:"yjsVersion" minimum:"1"`
	// EditedBy is the member whose update the room took last, for the page's
	// "Last edited by" (Epo 2026-12-08); absent from a projection the room
	// did not run (one from the store at start-up or catch-up).
	EditedBy string `json:"editedBy,omitempty"`
}

type projectMaterialInput struct {
	ID     string `path:"id"`
	Secret string `header:"X-Collaboration-Secret"`
	// Hidden from the OpenAPI document, as Huma's own body handling read it.
	ContentType string `header:"Content-Type" hidden:"true"`
	// A projectMaterialReq the handler decodes itself (decodeProjectionBody).
	RawBody []byte
}

type projectMaterialOutput struct {
	Body apimodel.MaterialUpdateResult
}

func (a *api) registerCollaboration(api huma.API) {
	a.registerSourceDocuments(api)
	const tag = "Material collaboration"
	reg(api, http.MethodGet, "/api/materials/{id}/discussions", "listMaterialDiscussions", tag, "List nested material comment discussions", http.StatusOK, a.listMaterialDiscussions)
	regWithMaxBody(api, http.MethodPost, "/api/materials/{id}/discussions", "createMaterialDiscussion", tag, "Create a comment discussion", http.StatusCreated, commentBodyMaxBytes, a.createMaterialDiscussion)
	reg(api, http.MethodDelete, "/api/discussions/{id}", "deleteMaterialDiscussion", tag, "Soft-delete a comment discussion", http.StatusNoContent, a.deleteMaterialDiscussion)
	regWithMaxBody(api, http.MethodPost, "/api/discussions/{id}/comments", "createMaterialComment", tag, "Add a comment to a discussion", http.StatusCreated, commentBodyMaxBytes, a.createMaterialComment)
	regWithMaxBody(api, http.MethodPatch, "/api/comments/{id}", "updateMaterialComment", tag, "Edit an authored comment", http.StatusOK, commentBodyMaxBytes, a.updateMaterialComment)
	reg(api, http.MethodDelete, "/api/comments/{id}", "deleteMaterialComment", tag, "Soft-delete a comment", http.StatusNoContent, a.deleteMaterialComment)
	reg(api, http.MethodPost, "/api/materials/{id}/collaboration-token", "createMaterialCollaborationToken", tag, "Create a short-lived material room token", http.StatusCreated, a.createMaterialCollaborationToken)
	reg(api, http.MethodGet, "/api/materials/{id}/collaboration-state", "getMaterialCollaborationState", tag, "A quiz's or flashcard set's stored Yjs state, for a writer whose room the collaboration server refused for memory", http.StatusOK, a.getMaterialCollaborationState)
	reg(api, http.MethodPost, "/api/materials/readable", "readableMaterials", tag, "List which of these materials the caller can read", http.StatusOK, a.readableMaterials)
	// The handler decodes the 2 MiB body once (decodeProjectionBody, then
	// materialdoc.NewProjection) instead of Huma decoding it twice, into a
	// generic value for schema validation and then into the struct. The
	// collaboration service gives up after 15 s.
	const projectionPath = "/internal/collaboration/materials/{id}/projection"
	project := func(ctx context.Context, in *projectMaterialInput) (*projectMaterialOutput, error) {
		// Huma read a body only in a format it has (JSON) and answered 415
		// otherwise, before any handler ran.
		if err := api.Unmarshal(in.ContentType, []byte("null"), new(any)); err != nil {
			return nil, huma.Error415UnsupportedMediaType(err.Error())
		}
		return a.projectMaterialYjsDocument(ctx, in)
	}
	regWithMaxBody(api, http.MethodPost, projectionPath, "projectMaterialYjsDocument", tag, "Project a durably stored Yjs document", http.StatusOK, materialRequestMaxBytes, project, func(op *huma.Operation) {
		op.SkipValidateBody = true
		op.BodyReadTimeout = 15 * time.Second
		// Documented as the JSON it must hold, as a Body field would be.
		op.RequestBody = &huma.RequestBody{Content: map[string]*huma.MediaType{
			"application/json": {Schema: api.OpenAPI().Components.Schemas.Schema(reflect.TypeOf(projectMaterialReq{}), true, "")},
		}}
	})
	// RawBody also documents a raw byte body the route does not take.
	delete(api.OpenAPI().Paths[projectionPath].Post.RequestBody.Content, "application/octet-stream")
	reg(api, http.MethodPost, "/internal/collaboration/materials/{id}/index", "requestMaterialIndex", tag, "Queue a dirty idle note for retrieval indexing", http.StatusAccepted, a.requestMaterialIndex)
	reg(api, http.MethodPost, "/internal/collaboration/materials/{id}/children", "adoptMaterialChildren", tag, "Make the images and quiz or flashcard blocks an update brought in the material's own", http.StatusOK, a.adoptMaterialChildren)
}

// materialChildBlock is one quiz or flashcard block an update wrote.
type materialChildBlock struct {
	MaterialID string `json:"materialId" minLength:"1"`
	// Copy asks for a copy of the material's own row too, for a block whose
	// quiz another block keeps.
	Copy bool `json:"copy,omitempty"`
}

type materialChildrenInput struct {
	ID     string `path:"id"`
	Secret string `header:"X-Collaboration-Secret"`
	Body   struct {
		// ActorUserID is the user whose connection sent the update (or whose
		// AI edit or Undo brought the ids back); copies check their access.
		ActorUserID string               `json:"actorUserId" minLength:"1"`
		AssetIDs    []string             `json:"assetIds" maxItems:"50" nullable:"false"`
		FilmIDs     []string             `json:"filmIds,omitempty" maxItems:"50" nullable:"false" doc:"The files of the film blocks written"`
		Materials   []materialChildBlock `json:"materials" maxItems:"20" nullable:"false"`
	}
}

type adoptedMaterialChild struct {
	SourceID string `json:"sourceId"`
	// ID is the material's own child, "" when the block or node goes.
	ID string `json:"id"`
}

type materialChildrenOutput struct {
	Body struct {
		Assets    []adoptedMaterialChild `json:"assets" nullable:"false"`
		Films     []adoptedMaterialChild `json:"films" nullable:"false"`
		Materials []adoptedMaterialChild `json:"materials" nullable:"false"`
		// StorageRefused: a copy did not fit the payer's storage; its block goes
		// and the user who pasted is told.
		StorageRefused bool `json:"storageRefused"`
		FilesAdded     bool `json:"filesAdded" doc:"Film files were made, for the note's readers to list again"`
		// DroppedAssets is what else was left out, which the user who pasted is
		// told (Epo 2026-12-23, "leaves it out and names it").
		DroppedAssets []store.DroppedAsset `json:"droppedAssets" nullable:"false"`
	}
}

// adoptMaterialChildren answers the collaboration service's pass over the
// asset, film and quiz or flashcard ids an update brought into a material room
// (collaboration-rs/crates/server/src/children.rs): the material's own child keeps its id and
// leaves the trash, another material's child the actor can read becomes a
// copy, and anything else (unreadable, purged, unknown) gets "".
func (a *api) adoptMaterialChildren(ctx context.Context, in *materialChildrenInput) (*materialChildrenOutput, error) {
	if err := a.checkSourceSecret(ctx, in.Secret); err != nil {
		return nil, err
	}
	actor := in.Body.ActorUserID
	if err := a.s.AssertMaterialEditor(ctx, actor, in.ID); err != nil {
		return nil, hErr(err)
	}
	out := &materialChildrenOutput{}
	out.Body.Assets = []adoptedMaterialChild{}
	out.Body.Films = []adoptedMaterialChild{}
	out.Body.Materials = []adoptedMaterialChild{}
	// The actor pays for the images it pastes, under its plan caps (M16).
	workspaceID, _, limits, err := a.s.EditorAssetMaterial(ctx, in.ID, actor)
	if err != nil {
		return nil, hErr(err)
	}
	var dropped []store.DroppedAsset
	pasted := func(paste store.PasteOutcome) {
		out.Body.StorageRefused = out.Body.StorageRefused || paste.Refused != nil
		out.Body.FilesAdded = out.Body.FilesAdded || paste.Files > 0
		dropped = append(dropped, paste.Dropped...)
		a.copyCloneThumbnails(ctx, paste.Thumbnails)
	}
	if len(in.Body.AssetIDs) > 0 {
		adopted, paste, err := a.s.AdoptEditorAssets(ctx, actor, workspaceID, in.ID, in.Body.AssetIDs, limits)
		if err != nil {
			return nil, hErr(err)
		}
		pasted(paste)
		for _, id := range in.Body.AssetIDs {
			out.Body.Assets = append(out.Body.Assets, adoptedMaterialChild{SourceID: id, ID: adopted[id]})
		}
	}
	if len(in.Body.Materials) > 0 {
		blocks := make([]store.EmbeddedAdoption, len(in.Body.Materials))
		for i, block := range in.Body.Materials {
			blocks[i] = store.EmbeddedAdoption{SourceID: block.MaterialID, Copy: block.Copy}
		}
		adopted, paste, err := a.s.AdoptEmbeddedMaterials(ctx, actor, in.ID, blocks, limits)
		if err != nil {
			return nil, hErr(err)
		}
		pasted(paste)
		for i, block := range blocks {
			out.Body.Materials = append(out.Body.Materials, adoptedMaterialChild{SourceID: block.SourceID, ID: adopted[i]})
		}
	}
	// Last: a film copy is a file of its own, left behind should a step after
	// it fail.
	if len(in.Body.FilmIDs) > 0 {
		adopted, paste, err := a.s.AdoptFilms(ctx, actor, workspaceID, in.ID, in.Body.FilmIDs, limits)
		if err != nil {
			return nil, hErr(err)
		}
		pasted(paste)
		for _, id := range in.Body.FilmIDs {
			out.Body.Films = append(out.Body.Films, adoptedMaterialChild{SourceID: id, ID: adopted[id]})
		}
	}

	out.Body.DroppedAssets = droppedList(dropped)
	return out, nil
}

type materialIndexInput struct {
	ID     string `path:"id"`
	Secret string `header:"X-Collaboration-Secret"`
}
type materialIndexOutput struct {
	Body struct {
		JobID string `json:"jobId"`
	}
}

func (a *api) requestMaterialIndex(ctx context.Context, in *materialIndexInput) (*materialIndexOutput, error) {
	if err := a.checkSourceSecret(ctx, in.Secret); err != nil {
		return nil, err
	}
	jobID, err := a.s.RequestMaterialIndex(ctx, in.ID)
	if err != nil {
		// A refused stored note is a 422, which the scheduler parks.
		return nil, storedContentError(ctx, in.ID, err)
	}
	out := &materialIndexOutput{}
	out.Body.JobID = jobID
	return out, nil
}

type readableMaterialsInput struct {
	Body struct {
		IDs []string `json:"ids" minItems:"1" maxItems:"500" uniqueItems:"true" nullable:"false" doc:"Materials this device keeps a copy of"`
	}
}

type readableMaterialsOutput struct {
	Body struct {
		IDs []string `json:"ids" nullable:"false" doc:"The ones the caller can still read"`
	}
}

// readableMaterials answers a device's sweep of its kept copies at page load:
// a copy of anything the caller can no longer read is deleted there
// (Epo 2026-11-04). One query, however many it asks about.
func (a *api) readableMaterials(ctx context.Context, in *readableMaterialsInput) (*readableMaterialsOutput, error) {
	ids, err := a.s.ReadableMaterialIDs(ctx, userID(ctx), in.Body.IDs)
	if err != nil {
		return nil, err
	}
	out := &readableMaterialsOutput{}
	out.Body.IDs = ids
	return out, nil
}

func (a *api) createMaterialCollaborationToken(
	ctx context.Context,
	in *materialCollaborationTokenInput,
) (*collaborationTokenOutput, error) {
	uid := userID(ctx)
	live := func() error { _, err := a.s.MaterialEffectiveRole(ctx, uid, in.ID); return err }
	// A refusal, or a later read's not found: a trash committed after the
	// role check answers as one before it did.
	refused := func(err error) error {
		if gone := a.deletedError(ctx, agenttools.KindMaterial, in.ID, err, live); gone != nil {
			return gone
		}
		return collaborationError(err)
	}
	role, err := a.s.MaterialEffectiveRole(ctx, uid, in.ID)
	if err != nil {
		return nil, refused(err)
	}
	a.checked(in.ID)
	access := "write"
	if !store.RoleCanEdit(role) {
		// Viewers join read-only: the server closes a read channel that writes.
		access = "read"
	}
	// The room token is the collaboration server's only source of truth for what
	// a connection may do, so lifecycle restrictions have to be resolved here.
	// Tokens are short-lived, which bounds how long a stale grant survives.
	//
	// The role above decided that this user may write; the accounts may
	// still leave the room read-only (roomReadOnly).
	readOnly, err := a.roomReadOnly(ctx, uid, in.ID)
	if err != nil {
		return nil, refused(err)
	}
	if readOnly || (in.Body != nil && in.Body.Access == "read") {
		access = "read"
	}
	me, _ := a.s.Me(ctx, uid)
	room, err := a.s.MaterialRoom(ctx, in.ID)
	if err != nil {
		return nil, refused(err)
	}
	if in.Body != nil && in.Body.Document == "keys" {
		// A quiz's keys go to editors who can write, never to a reader
		// (Epo 2026-10-10): the per-room access check is the key filter.
		mt, err := a.s.GetMaterial(ctx, in.ID)
		if err != nil {
			return nil, refused(err)
		}
		if mt.Kind != store.MaterialQuiz {
			return nil, huma.Error404NotFound("not found")
		}
		if access != "write" {
			return nil, huma.Error403Forbidden("collaboration-read-only")
		}
		room = "keys:" + strings.TrimPrefix(room, "material:")
	}
	schema := 1
	if _, _, found := strings.Cut(room, ":schema:"); found {
		if parsed, parseErr := strconv.Atoi(room[strings.LastIndex(room, ":")+1:]); parseErr == nil {
			schema = parsed
		}
	}
	parent, err := a.s.MaterialParentID(ctx, in.ID)
	if err != nil {
		return nil, collaborationError(err)
	}
	claims := newCollaborationClaims(uid, room, access, me.Name, me.AvatarURL, randID("collab"), schema)
	claims.Parent = parent
	if in.Body != nil && in.Body.PreviousToken != "" {
		if client, _, ok := regrantedClientIDs(a.cfg.CollaborationSecret, in.Body.PreviousToken, uid, room, time.Now()); ok {
			claims.ClientID = client
		}
	}
	token, err := signCollaborationToken(a.cfg.CollaborationSecret, claims)
	if err != nil {
		return nil, &handlerError{error: huma.Error503ServiceUnavailable("collaboration service unavailable"), cause: err}
	}
	return &collaborationTokenOutput{Body: collaborationTokenResponse{
		Token: token, Room: room, URL: a.cfg.CollaborationURL, Access: access,
		ExpiresAt: claims.ExpiresAt,
	}}, nil
}

// roomReadOnly: whether a material's room is read-only for a caller whose
// role may edit it. A frozen account on either side leaves it read-only: a
// frozen actor edits nowhere, and nobody edits what a frozen owner pays for.
// An owner at its storage limit makes the material view-only too. (A locked
// owner's material is not found before this.)
func (a *api) roomReadOnly(ctx context.Context, uid, materialID string) (bool, error) {
	owner, err := a.s.MaterialOwnerAccess(ctx, materialID)
	if err != nil {
		return false, err
	}
	actor, err := a.s.AccountAccess(ctx, uid)
	if err != nil {
		return false, err
	}
	full, err := a.ownerFull(ctx, owner.UserID)
	if err != nil {
		return false, err
	}
	return !owner.CanEdit() || !actor.CanEdit() || full, nil
}

type materialCollaborationStateInput struct {
	ID       string `path:"id" maxLength:"64"`
	Document string `query:"document" enum:"keys" doc:"A quiz's keys document instead of its content"`
}

// MaterialCollaborationState is a material document's stored Yjs state.
type MaterialCollaborationState struct {
	// The room the state is of: the browser edits on it only when its token
	// names the same room.
	Room string `json:"room"`
	// The stored version the state is at.
	Version int64 `json:"version"`
	// The stored base, then the log's rows: Yjs updates, base64.
	Updates [][]byte `json:"updates" nullable:"false"`
}

type materialCollaborationStateOutput struct {
	Body MaterialCollaborationState
}

// getMaterialCollaborationState: a quiz's or flashcard set's stored Yjs
// state, for a writer whose room the collaboration server refused for memory
// and who has no device copy (todo-collab-memory.md decision 5 B): its
// browser edits on it, keeping the edits as drafts, until the room loads.
// Only for who may write in the room now, as its write token says; a keys
// document only for a quiz. A material whose room never loaded has none.
func (a *api) getMaterialCollaborationState(
	ctx context.Context,
	in *materialCollaborationStateInput,
) (*materialCollaborationStateOutput, error) {
	uid := userID(ctx)
	role, err := a.s.MaterialEffectiveRole(ctx, uid, in.ID)
	if err != nil {
		return nil, collaborationError(err)
	}
	readOnly, err := a.roomReadOnly(ctx, uid, in.ID)
	if err != nil {
		return nil, collaborationError(err)
	}
	if !store.RoleCanEdit(role) || readOnly {
		return nil, huma.Error403Forbidden("collaboration-read-only")
	}
	material, err := a.s.GetMaterial(ctx, in.ID)
	if err != nil {
		return nil, collaborationError(err)
	}
	keys := in.Document == "keys"
	if material.Kind != store.MaterialQuiz && (keys || material.Kind != store.MaterialFlashcards) {
		return nil, huma.Error404NotFound("not found")
	}
	state, err := a.s.MaterialStoredState(ctx, in.ID, keys)
	if err != nil {
		return nil, collaborationError(err)
	}
	return &materialCollaborationStateOutput{Body: MaterialCollaborationState{
		Room: state.Room, Version: state.Version, Updates: state.Updates,
	}}, nil
}

func (a *api) projectMaterialYjsDocument(
	ctx context.Context,
	in *projectMaterialInput,
) (*projectMaterialOutput, error) {
	if a.cfg.CollaborationSecret == "" ||
		subtle.ConstantTimeCompare([]byte(in.Secret), []byte(a.cfg.CollaborationSecret)) != 1 {
		return nil, huma.Error401Unauthorized("invalid collaboration service secret")
	}
	obs.ContinueInternalRetry(ctx)
	body, err := decodeProjectionBody(in.RawBody)
	if err != nil {
		return nil, err
	}
	projection, err := materialdoc.NewProjection(body.Content)
	if err != nil {
		return nil, collaborationError(err)
	}
	material, err := a.s.ProjectMaterialContent(ctx, in.ID, projection, body.YjsVersion, body.AssetIDs)
	if err != nil {
		return nil, collaborationError(err)
	}
	if body.EditedBy != "" {
		if err := a.s.SetMaterialEditor(ctx, in.ID, body.EditedBy); err != nil {
			return nil, hErr(err)
		}
	}
	return &projectMaterialOutput{Body: apimodel.MaterialUpdateResult{
		ID: material.ID, Revision: material.Revision, ContentBytes: int(material.SizeBytes),
		NodeCount: material.NodeCount, MaxDepth: material.MaxDepth,
		UpdatedAt: material.UpdatedAt,
	}}, nil
}

// decodeProjectionBody reads the projection body once and refuses what Huma's
// schema validation refused before the route skipped it, with Huma's codes:
// 400 for what does not decode as JSON at all (malformed, a number out of
// float64 range), 422 for a missing, null, unknown or mistyped field or a
// yjsVersion below 1. Field names match regardless of case and the
// `$schema` link the spec documents is ignored; `value` may be null, as its
// schema allows. materialdoc then checks the document itself (400).
func decodeProjectionBody(raw []byte) (projectMaterialReq, error) {
	invalid := func(message string) (projectMaterialReq, error) {
		return projectMaterialReq{}, huma.Error422UnprocessableEntity(message)
	}
	// One null node stands in for `value`: a decoded array replaces it, null
	// clears it, and a missing field leaves it to be refused like a null node.
	nodes := []map[string]any{nil}
	var body struct {
		Schema   json.RawMessage `json:"$schema"`
		AssetIDs []string        `json:"assetIds"`
		Content  struct {
			SchemaVersion *int              `json:"schemaVersion"`
			Value         *[]map[string]any `json:"value"`
		} `json:"content"`
		YjsVersion *int64 `json:"yjsVersion"`
		EditedBy   string `json:"editedBy"`
	}
	body.Content.Value = &nodes
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	err := decoder.Decode(&body)
	if _, end := decoder.Token(); err == nil && end != io.EOF {
		err = errors.New("data after the body")
	}
	if err == nil && body.Schema != nil && json.Unmarshal(body.Schema, new(any)) != nil {
		err = errors.New("unreadable $schema")
	}
	if err != nil {
		// Huma first decoded the body into a generic value and answered 400
		// when that failed; only then did it check the fields (422).
		if json.Unmarshal(raw, new(any)) != nil {
			return projectMaterialReq{}, huma.Error400BadRequest("malformed JSON body")
		}
		return invalid(err.Error())
	}
	if body.YjsVersion == nil || *body.YjsVersion < 1 {
		return invalid("yjsVersion must be an integer of at least 1")
	}
	if body.Content.SchemaVersion == nil {
		return invalid("content.schemaVersion is required")
	}
	req := projectMaterialReq{AssetIDs: body.AssetIDs, YjsVersion: *body.YjsVersion, EditedBy: body.EditedBy}
	req.Content.SchemaVersion = *body.Content.SchemaVersion
	if body.Content.Value != nil {
		req.Content.Value = *body.Content.Value
	}
	for _, node := range req.Content.Value {
		if node == nil {
			return invalid("content.value must be an array of objects")
		}
	}
	return req, nil
}

func (a *api) listMaterialDiscussions(ctx context.Context, in *materialIDInput) (*discussionsOutput, error) {
	if err := a.s.AssertMaterialEditor(ctx, userID(ctx), in.ID); err != nil {
		return nil, collaborationError(err)
	}
	rows, err := a.s.ListCollaborationDiscussions(ctx, in.ID)
	if err != nil {
		return nil, collaborationError(err)
	}
	return &discussionsOutput{Body: rows}, nil
}

func (a *api) createMaterialDiscussion(ctx context.Context, in *createDiscussionInput) (*discussionOutput, error) {
	if err := a.s.AssertMaterialEditor(ctx, userID(ctx), in.ID); err != nil {
		return nil, collaborationError(err)
	}
	discussion, err := a.s.CreateCommentDiscussion(
		ctx,
		in.ID,
		userID(ctx),
		in.Body.BlockID,
		in.Body.AnchorStart,
		in.Body.AnchorEnd,
		in.Body.AnchorVersion,
		in.Body.AnchorQuote,
		string(in.Body.Text),
	)
	if err != nil {
		return nil, collaborationError(err)
	}
	a.publishCommentInvalidation(ctx, in.ID)
	return &discussionOutput{Body: discussion}, nil
}

func (a *api) deleteMaterialDiscussion(ctx context.Context, in *discussionIDInput) (*Empty, error) {
	resource, err := a.s.DiscussionResource(ctx, in.ID)
	if err != nil {
		return nil, collaborationError(err)
	}
	role, err := a.s.MaterialEffectiveRole(ctx, userID(ctx), resource.MaterialID)
	if err != nil {
		return nil, collaborationError(err)
	}
	if resource.UserID != userID(ctx) && role != store.RoleOwner {
		return nil, collaborationError(store.ErrForbidden)
	}
	if err := a.s.SoftDeleteDiscussion(ctx, in.ID, userID(ctx)); err != nil {
		return nil, collaborationError(err)
	}
	a.publishCommentInvalidation(ctx, resource.MaterialID)
	return &Empty{}, nil
}

func (a *api) createMaterialComment(ctx context.Context, in *createCommentInput) (*commentOutput, error) {
	resource, err := a.s.DiscussionResource(ctx, in.ID)
	if err != nil {
		return nil, collaborationError(err)
	}
	if err := a.s.AssertMaterialEditor(ctx, userID(ctx), resource.MaterialID); err != nil {
		return nil, collaborationError(err)
	}
	comment, err := a.s.AddComment(ctx, in.ID, userID(ctx), string(in.Body.Text))
	if err != nil {
		return nil, collaborationError(err)
	}
	a.publishCommentInvalidation(ctx, resource.MaterialID)
	return &commentOutput{Body: comment}, nil
}

func (a *api) updateMaterialComment(ctx context.Context, in *updateCommentBodyInput) (*commentOutput, error) {
	resource, err := a.s.CommentResource(ctx, in.ID)
	if err != nil {
		return nil, collaborationError(err)
	}
	if resource.UserID != userID(ctx) {
		return nil, collaborationError(store.ErrForbidden)
	}
	if err := a.s.AssertMaterialEditor(ctx, userID(ctx), resource.MaterialID); err != nil {
		return nil, collaborationError(err)
	}
	comment, err := a.s.EditOwnComment(ctx, in.ID, userID(ctx), string(in.Body.Text))
	if err != nil {
		return nil, collaborationError(err)
	}
	a.publishCommentInvalidation(ctx, resource.MaterialID)
	return &commentOutput{Body: comment}, nil
}

func (a *api) deleteMaterialComment(ctx context.Context, in *discussionIDInput) (*Empty, error) {
	resource, err := a.s.CommentResource(ctx, in.ID)
	if err != nil {
		return nil, collaborationError(err)
	}
	role, err := a.s.MaterialEffectiveRole(ctx, userID(ctx), resource.MaterialID)
	if err != nil {
		return nil, collaborationError(err)
	}
	if resource.UserID != userID(ctx) && role != store.RoleOwner {
		return nil, collaborationError(store.ErrForbidden)
	}
	if err := a.s.SoftDeleteComment(ctx, in.ID, userID(ctx)); err != nil {
		return nil, collaborationError(err)
	}
	a.publishCommentInvalidation(ctx, resource.MaterialID)
	return &Empty{}, nil
}

// projectLive asks a live material's room to project edits its idle
// projection has not written yet (notes, quizzes, sets, diagrams, mindmaps;
// Epo 2026-10-07/10, Q453).
// Reports whether materials.content moved; a failure serves the stored
// projection and is reported.
func (a *api) projectLive(ctx context.Context, materialID string) bool {
	projected, err := a.s.ProjectLiveNote(ctx, materialID)
	if err != nil {
		obs.CaptureErr(ctx, err, map[string]string{"stage": "live_projection"})
		return false
	}
	return projected
}

func (a *api) publishCommentInvalidation(ctx context.Context, materialID string) {
	if a.rdb == nil {
		return
	}
	event := map[string]any{
		"type": "comments-invalidated", "materialId": materialID,
		"at": time.Now().UTC().UnixMilli(),
	}
	if room, err := a.s.MaterialRoom(ctx, materialID); err == nil {
		event["room"] = room
	}
	payload, _ := json.Marshal(event)
	_ = a.rdb.Publish(ctx, "capy:collaboration:comments", payload).Err()
}

// commentBodyMaxBytes bounds the comment and discussion bodies. Their largest
// is a discussion whose 3,000-character text and 1,000-character quote are
// sent with every character escaped (12 bytes for one outside the BMP) beside
// two base64 anchors of 4 KiB each: about 60 KB.
const commentBodyMaxBytes = 64 << 10
