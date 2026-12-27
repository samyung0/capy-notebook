package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type topicsOutput struct {
	Body []apimodel.Topic `nullable:"false"`
}
type topicOutput struct {
	Body apimodel.Topic
}
type addTopicInput struct {
	ID   string `path:"id"`
	Body apimodel.AddTopicReq
}
type topicIDInput struct {
	ID string `path:"id"`
}
type updateTopicInput struct {
	ID   string `path:"id"`
	Body apimodel.UpdateTopicReq
}
type reorderTopicsInput struct {
	ID   string `path:"id"`
	Body apimodel.ReorderTopicsReq
}
type reorderContentInput struct {
	ID   string `path:"id"`
	Body apimodel.ReorderContentReq
}
type filesOutput struct {
	Body []apimodel.File `nullable:"false"`
}
type workspaceRecentOutput struct {
	Body apimodel.WorkspaceRecent
}
type filesListInput struct {
	Kind        string `query:"kind" doc:"Comma-separated file kinds"`
	WorkspaceID string `query:"workspaceId" doc:"Comma-separated workspace ids"`
	// The upload panel asks for the files still ingesting in one request.
	IDs      []string `query:"id" maxItems:"100" uniqueItems:"true" doc:"Comma-separated file ids: only these"`
	Location string   `query:"location" doc:"Comma-separated locations: workspace, standalone"`
	Query    string   `query:"q" maxLength:"120" doc:"Keeps files whose name holds this text, any case"`
	Scope    string   `query:"scope" enum:"owned,all,member" default:"owned" doc:"owned: the files the caller pays for, wherever they sit (the Files page's My files); all: those plus every file in its own workspaces and those it is a member of (All files); member: the files the caller can open, in its workspaces, those it is a member of and link or public ones it opened"`
	Sort     string   `query:"sort" enum:"added,name,size,kind,workspace" default:"added"`
	Dir      string   `query:"dir" enum:"asc,desc" default:"desc"`
	Limit    int      `query:"limit" minimum:"1" maximum:"100" default:"40"`
	Cursor   string   `query:"cursor" doc:"Opaque cursor from the previous page"`
}
type filePageOutput struct {
	Body apimodel.FilePage
}
type fileOutput struct {
	Body apimodel.File
}
type fileIDInput struct {
	ID string `path:"id"`
}
type trashFileInput struct {
	ID        string `path:"id"`
	RequestID string `query:"requestId" maxLength:"64" doc:"Optional idempotency key for this trash action"`
}
type updateFileInput struct {
	ID   string `path:"id"`
	Body apimodel.UpdateFileReq
}

func (a *api) registerContent(api huma.API) {
	const tag = "Content"
	reg(api, http.MethodGet, "/api/workspaces/{id}/topics", "listTopics", tag, "List topics", http.StatusOK, a.listTopics)
	reg(api, http.MethodPost, "/api/workspaces/{id}/topics", "addTopic", tag, "Add a topic", http.StatusCreated, a.addTopic)
	reg(api, http.MethodPost, "/api/workspaces/{id}/topics/reorder", "reorderTopics", tag, "Reorder topics", http.StatusNoContent, a.reorderTopics)
	reg(api, http.MethodPost, "/api/workspaces/{id}/content/reorder", "reorderContent", tag, "Move and reorder topic content", http.StatusNoContent, a.reorderContent)
	reg(api, http.MethodPatch, "/api/topics/{id}", "updateTopic", tag, "Update a topic", http.StatusOK, a.updateTopic)
	reg(api, http.MethodDelete, "/api/topics/{id}", "deleteTopic", tag, "Delete a topic", http.StatusNoContent, a.deleteTopic)

	reg(api, http.MethodGet, "/api/files", "listOwnedFiles", tag, "List the files the caller pays for, or can open (scope=member)", http.StatusOK, a.listOwnedFiles)
	reg(api, http.MethodGet, "/api/workspaces/{id}/files", "listWorkspaceFiles", tag, "List workspace files", http.StatusOK, a.listWorkspaceFiles)
	reg(api, http.MethodGet, "/api/workspaces/{id}/recent", "listWorkspaceRecent", tag, "List a workspace's newest files and materials", http.StatusOK, a.listWorkspaceRecent)
	reg(api, http.MethodPost, "/api/workspaces/{id}/files/blank", "createBlankFile", tag, "Create a blank Word or Excel file", http.StatusCreated, a.createBlankFile)
	reg(api, http.MethodPost, "/api/files/blank", "createStandaloneBlankFile", tag, "Create a blank Word or Excel file with no workspace", http.StatusCreated, a.createStandaloneBlankFile)
	reg(api, http.MethodGet, "/api/files/{id}", "getFile", tag, "Get a file", http.StatusOK, a.getFile)
	reg(api, http.MethodGet, "/api/files/{id}/links", "getFileLinks", tag, "Get presigned file reads", http.StatusOK, a.getFileLinks)
	reg(api, http.MethodGet, "/api/files/{id}/films/{linkId}", "getSlideFilm", tag, "Resolve a deck's slide film link to the film it plays", http.StatusOK, a.getSlideFilm)
	reg(api, http.MethodPatch, "/api/files/{id}", "updateFile", tag, "Update a file", http.StatusOK, a.updateFile)
	reg(api, http.MethodDelete, "/api/files/{id}", "deleteFile", tag, "Move a file to the trash", http.StatusNoContent, a.deleteFile)
	reg(api, http.MethodPost, "/api/files/shown-in", "listFilmsShownIn", tag, "Where films the caller manages are shown, for the warning before they are deleted", http.StatusOK, a.listFilmsShownIn)
	reg(api, http.MethodPost, "/api/files/move", "moveFiles", tag, "Move files into a workspace", http.StatusOK, a.moveFiles)
}

func (a *api) assertWorkspaceEditor(ctx context.Context, wsID string) error {
	err := a.s.AssertWorkspaceEditor(ctx, userID(ctx), wsID)
	if errors.Is(err, store.ErrForbidden) {
		return store.ErrNotFound
	}
	return err
}

func (a *api) listTopics(ctx context.Context, in *workspaceIDInput) (*topicsOutput, error) {
	if _, err := a.workspaceRead(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	res, err := a.s.ListTopics(ctx, in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	return &topicsOutput{Body: res}, nil
}

func (a *api) addTopic(ctx context.Context, in *addTopicInput) (*topicOutput, error) {
	if err := a.assertWorkspaceEditor(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	res, err := a.s.AddTopic(ctx, in.ID, userID(ctx), string(in.Body.Name),
		strings.TrimSpace(string(in.Body.Description)))
	if err != nil {
		return nil, hErr(err)
	}
	return &topicOutput{Body: res}, nil
}

func (a *api) updateTopic(ctx context.Context, in *updateTopicInput) (*topicOutput, error) {
	if err := a.assertTopicEditor(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	patch := store.TopicPatch{Name: apimodel.Str(in.Body.Name), Order: in.Body.Order}
	if in.Body.Description != nil {
		description := strings.TrimSpace(string(*in.Body.Description))
		patch.Description = &description
	}
	res, err := a.s.UpdateTopic(ctx, userID(ctx), in.ID, patch)
	if err != nil {
		return nil, hErr(err)
	}
	return &topicOutput{Body: res}, nil
}

func (a *api) reorderTopics(ctx context.Context, in *reorderTopicsInput) (*Empty, error) {
	if err := a.assertWorkspaceEditor(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	if err := a.s.ReorderTopics(ctx, userID(ctx), in.ID, in.Body.IDs); err != nil {
		return nil, hErr(err)
	}
	return &Empty{}, nil
}

func (a *api) reorderContent(ctx context.Context, in *reorderContentInput) (*Empty, error) {
	if err := a.assertWorkspaceEditor(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	items := make([]store.ContentOrderItem, len(in.Body.Items))
	for i, item := range in.Body.Items {
		items[i] = store.ContentOrderItem{ID: item.ID, Type: item.Type}
	}
	if err := a.s.ReorderContent(ctx, in.ID, userID(ctx), in.Body.TopicID, items); err != nil {
		return nil, hErr(err)
	}
	return &Empty{}, nil
}

func (a *api) deleteTopic(ctx context.Context, in *topicIDInput) (*Empty, error) {
	if err := a.assertTopicEditor(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	if err := a.s.DeleteTopic(ctx, userID(ctx), in.ID); err != nil {
		return nil, hErr(err)
	}
	return &Empty{}, nil
}

func (a *api) listOwnedFiles(ctx context.Context, in *filesListInput) (*filePageOutput, error) {
	for _, location := range csv(in.Location) {
		switch location {
		case "workspace", "standalone":
		default:
			return nil, huma.Error400BadRequest("unsupported file location")
		}
	}
	page, err := a.s.ListOwnedFiles(ctx, userID(ctx), store.FileListFilter{
		Kinds: csv(in.Kind), WorkspaceIDs: csv(in.WorkspaceID), IDs: in.IDs, Locations: csv(in.Location), Query: strings.TrimSpace(in.Query), Member: in.Scope == "member", All: in.Scope == "all",
		Sort: in.Sort, Ascending: in.Dir == "asc", Limit: in.Limit, Cursor: in.Cursor,
	})
	if err != nil {
		return nil, hErr(err)
	}
	if err := a.signFileThumbnails(ctx, page.Items); err != nil {
		return nil, hErr(err)
	}
	return &filePageOutput{Body: page}, nil
}

func (a *api) listWorkspaceFiles(ctx context.Context, in *workspaceIDInput) (*filesOutput, error) {
	if _, err := a.workspaceRead(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	res, err := a.s.ListFiles(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	if err := a.signFileThumbnails(ctx, res); err != nil {
		return nil, hErr(err)
	}
	return &filesOutput{Body: res}, nil
}

// workspaceRecentCount is the empty viewer's 2x2 quick-open grid.
const workspaceRecentCount = 4

// listWorkspaceRecent serves the empty viewer's grid to every reader of the
// workspace (members, link and public readers alike), unlike the owned lists.
func (a *api) listWorkspaceRecent(ctx context.Context, in *workspaceIDInput) (*workspaceRecentOutput, error) {
	if _, err := a.workspaceRead(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	res, err := a.s.ListWorkspaceRecent(ctx, userID(ctx), in.ID, workspaceRecentCount)
	if err != nil {
		return nil, hErr(err)
	}
	if err := a.signFileThumbnails(ctx, res.Files); err != nil {
		return nil, hErr(err)
	}
	if err := a.signMaterialCovers(ctx, res.Materials); err != nil {
		return nil, err
	}
	return &workspaceRecentOutput{Body: res}, nil
}

// signFileThumbnails gives each row its hour-stable thumbnail link. Callers
// pass only rows an access-scoped query returned for this caller, so a link is
// minted exactly for files the caller can already read (openwiki/thumbnails.md,
// TestListThumbnailsFollowReadAccess). Signing is local: no database call.
func (a *api) signFileThumbnails(ctx context.Context, files []store.File) error {
	caller := userID(ctx)
	for i := range files {
		url, err := a.thumbnailURL(ctx, files[i].ThumbnailKey)
		if err != nil {
			return err
		}
		files[i].ThumbnailURL = url
		// Every list ends here, so each row says whether the caller pays.
		files[i].IsPayer = caller != "" && files[i].PayerID == caller
	}
	return nil
}

func (a *api) thumbnailURL(ctx context.Context, key string) (*string, error) {
	if key == "" || a.blob == nil {
		return nil, nil
	}
	url, err := a.blob.PresignStableGet(ctx, key)
	if err != nil {
		return nil, err
	}
	return &url, nil
}

func (a *api) getFile(ctx context.Context, in *fileIDInput) (*fileOutput, error) {
	_, err := a.fileRead(ctx, in.ID)
	var res store.File
	if err == nil {
		res, err = a.s.GetFile(ctx, in.ID)
	}
	if err != nil {
		// Opened from the Trash: read-only.
		if res, _, err = a.trashedFile(ctx, in.ID, err); err != nil {
			live := func() error { _, err := a.fileRead(ctx, in.ID); return err }
			if gone := a.deletedError(ctx, agenttools.KindSourceFile, in.ID, err, live); gone != nil {
				return nil, gone
			}
			return nil, hErr(err)
		}
		// Its /preview route answers only live files; links signs its bytes.
		res.PreviewURL = nil
		return &fileOutput{Body: res}, nil
	}
	// A drawn film embedded in a note or canvas can show its saved first
	// frame on devices without WebGPU. Only a live file read signs it.
	if res.Kind == store.FileFilm {
		if res.ThumbnailURL, err = a.thumbnailURL(ctx, res.ThumbnailKey); err != nil {
			return nil, hErr(err)
		}
	}
	res.IsPayer = res.PayerID == userID(ctx)
	if res.ThumbnailNeeded, err = a.thumbnailNeeded(ctx, res); err != nil {
		return nil, hErr(err)
	}
	return &fileOutput{Body: res}, nil
}

// thumbnailNeeded: the caller may draw the file's card and it needs one (Epo
// 2026-12-08). Only editors set a card, as only they capture edits.
func (a *api) thumbnailNeeded(ctx context.Context, f store.File) (bool, error) {
	if f.Status != store.FileReady ||
		!takesThumbnailCapture(store.ThumbnailTarget{Name: f.Name, Kind: string(f.Kind)}) {
		return false, nil
	}
	// A reader FileEffectiveRole does not know (a file an assignment attaches,
	// let in by FileReadRole) draws nothing; that is no error for the read.
	// A bank question's film has its bank's editors.
	role, err := a.s.FileEffectiveRole(ctx, userID(ctx), f.ID)
	edits := err == nil && store.RoleCanEdit(role)
	if errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrForbidden) {
		edits, err = a.s.EditsBankFilm(ctx, userID(ctx), f.ID)
	}
	if err != nil || !edits {
		return false, err
	}
	if needed, err := a.s.ThumbnailNeeded(ctx, f.ID); err != nil || !needed {
		return false, err
	}
	// A capture the route would refuse is not asked for on every open.
	target, err := a.s.ThumbnailTarget(ctx, f.ID)
	if err != nil {
		return false, err
	}
	return a.fileCaptureAllowed(ctx, target)
}

type fileLinksOutput struct {
	Body apimodel.FileLinks
}

type slideFilmInput struct {
	ID     string `path:"id"`
	LinkID string `path:"linkId" maxLength:"64"`
}

type slideFilmOutput struct {
	Body apimodel.SlideFilmTarget
}

// getSlideFilm answers the film a slide's link plays for a reader of deck id
// (store.SlideFilmFile): its copy in the deck's place, so a copied deck plays
// its own workspace's film while its bytes keep the original's id. A copy
// hidden from members answers only an editor of the deck.
func (a *api) getSlideFilm(ctx context.Context, in *slideFilmInput) (*slideFilmOutput, error) {
	role, err := a.s.FileReadRole(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	fileID, err := a.s.SlideFilmFile(ctx, in.ID, in.LinkID, store.RoleCanEdit(role))
	if err != nil {
		return nil, hErr(err)
	}
	return &slideFilmOutput{Body: apimodel.SlideFilmTarget{FileID: fileID}}, nil
}

// getFileLinks presigns the source and citation-preview objects. Owners plus
// link/public viewers, like every other file read. Bytes never proxy through
// the gateway.
func (a *api) getFileLinks(ctx context.Context, in *fileIDInput) (*fileLinksOutput, error) {
	// The read check (fileRead, or the payer's Download) and the role the
	// strip needs, in one lookup.
	role, err := a.fileReadOrPayer(ctx, in.ID)
	var source store.FileBlob
	var preview string
	if err == nil {
		source, preview, err = a.s.FileBlobPaths(ctx, in.ID)
	}
	if err != nil {
		// Opened from the Trash: a ready PDF is its own citation preview, as
		// in FileBlobPaths.
		file, blob, err := a.trashedFile(ctx, in.ID, err)
		if err != nil {
			return nil, hErr(err)
		}
		source, role = blob, ""
		if file.PreviewURL != nil {
			preview = blob.Path
		}
	}
	if a.blob == nil {
		return nil, huma.Error503ServiceUnavailable("blob store not configured")
	}
	if source.Path == "" {
		return nil, huma.Error404NotFound("no content")
	}
	signed, err := a.blob.PresignGetWithExpiry(ctx, source.Path)
	if err != nil {
		return nil, hErr(err)
	}
	out := apimodel.FileLinks{URL: signed.URL, ExpiresAt: signed.ExpiresAt, SourceSHA256: source.SHA256,
		Name: source.Name, Kind: source.Kind, SizeBytes: source.SizeBytes, WorkspaceID: source.WorkspaceID}
	// The payer's full storage explains view-only only to those who could
	// edit; a viewer was never editing (like materials and source sessions).
	if store.RoleCanEdit(role) {
		payer, err := a.s.FilePayerID(ctx, in.ID)
		if err != nil {
			return nil, hErr(err)
		}
		full, err := a.ownerFull(ctx, payer)
		if err != nil {
			return nil, hErr(err)
		}
		out.StorageFull = store.FullBy(full, payer, userID(ctx))
	}
	if preview != "" {
		signedPreview, err := a.blob.PresignGetWithExpiry(ctx, preview)
		if err != nil {
			return nil, hErr(err)
		}
		out.PreviewURL = &signedPreview.URL
	}
	return &fileLinksOutput{Body: out}, nil
}

func (a *api) updateFile(ctx context.Context, in *updateFileInput) (*fileOutput, error) {
	if err := a.assertFileEditor(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	patch := store.FilePatch{Name: apimodel.Str(in.Body.Name), FilmDisplay: in.Body.FilmDisplay}
	// The upload's name rule (Q346); the store keeps the extension.
	if patch.Name != nil && !fieldlimits.ValidFileName(*patch.Name) {
		return nil, invalidFileName()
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
	res, err := a.s.UpdateFile(ctx, userID(ctx), in.ID, patch)
	if errors.Is(err, store.ErrFileExtensionChanged) {
		return nil, &huma.ErrorModel{
			Status: http.StatusUnprocessableEntity, Title: http.StatusText(http.StatusUnprocessableEntity),
			Detail: "a rename keeps the file's extension",
			Errors: []*huma.ErrorDetail{{Message: "file_extension_changed"}},
		}
	}
	if err != nil {
		return nil, hErr(err)
	}
	return &fileOutput{Body: res}, nil
}

type moveFilesInput struct {
	Body apimodel.MoveFilesReq
}

type filmsShownInInput struct {
	Body struct {
		FileIDs     []string `json:"fileIds,omitempty" maxItems:"500"`
		WorkspaceID string   `json:"workspaceId,omitempty" doc:"Every film of this workspace, shown outside it"`
	}
}

type filmsShownInOutput struct {
	Body struct {
		Titles []string `json:"titles" nullable:"false" doc:"The items the caller edits, by title; an untitled one is empty"`
		Others int      `json:"others" doc:"How many other items show them"`
	}
}

func (a *api) listFilmsShownIn(ctx context.Context, in *filmsShownInInput) (*filmsShownInOutput, error) {
	use, err := a.s.FilmsShownIn(ctx, userID(ctx), in.Body.FileIDs, in.Body.WorkspaceID)
	if err != nil {
		return nil, hErr(err)
	}
	out := &filmsShownInOutput{}
	out.Body.Titles, out.Body.Others = make([]string, len(use.Items)), use.Others
	for i, item := range use.Items {
		out.Body.Titles[i] = item.Title
	}
	return out, nil
}

type filesOutputBody struct {
	Body []apimodel.File
}

func (a *api) moveFiles(ctx context.Context, in *moveFilesInput) (*filesOutputBody, error) {
	b := in.Body
	target := store.MoveTarget{WorkspaceID: b.WorkspaceID, TopicName: strings.TrimSpace(string(b.TopicName))}
	if b.TopicID != "" {
		if target.TopicName != "" {
			return nil, huma.Error422UnprocessableEntity("give at most one of topicId or topicName")
		}
		target.TopicID = &b.TopicID
	}
	files, err := a.s.MoveFiles(ctx, userID(ctx), b.FileIDs, target)
	switch {
	case errors.Is(err, store.ErrFileProcessing):
		return nil, &huma.ErrorModel{
			Status: http.StatusConflict, Title: http.StatusText(http.StatusConflict),
			Detail: "a file is still processing",
			Errors: []*huma.ErrorDetail{{Message: "file_processing"}},
		}
	case err != nil:
		return nil, hErr(err)
	}
	if err := a.signFileThumbnails(ctx, files); err != nil {
		return nil, hErr(err)
	}
	return &filesOutputBody{Body: files}, nil
}

// deleteFile moves the file into the trash. Blobs, index and charges stay
// until the owner purges it or the 30-day sweep does; the trash transition
// trigger cancels pipeline work and evicts the source room.
func (a *api) deleteFile(ctx context.Context, in *trashFileInput) (*Empty, error) {
	if err := a.orPayer(ctx, agenttools.KindSourceFile, in.ID, a.assertFileEditor(ctx, in.ID)); err != nil {
		return nil, hErr(err)
	}
	op, err := trashOperation(ctx, in.RequestID, agenttools.KindSourceFile, in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	if _, err := a.s.TrashFile(ctx, userID(ctx), in.ID, op); err != nil {
		return nil, trashError(err)
	}
	return &Empty{}, nil
}
