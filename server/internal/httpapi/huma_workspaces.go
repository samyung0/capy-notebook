package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/cover"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type listWorkspacesInput struct {
	Q    string `query:"q"`
	Sort string `query:"sort"`
	Tag  string `query:"tag" doc:"Comma-separated tags"`
}
type workspacesOutput struct {
	Body []apimodel.Workspace `nullable:"false"`
}
type workspaceOutput struct {
	Body apimodel.Workspace
}
type workspaceIDInput struct {
	ID string `path:"id"`
}
type createWorkspaceInput struct {
	Body apimodel.CreateWorkspaceReq
}
type updateWorkspaceInput struct {
	ID   string `path:"id"`
	Body apimodel.UpdateWorkspaceReq
}
type updateWorkspaceSharingInput struct {
	ID   string `path:"id"`
	Body apimodel.UpdateWorkspaceSharingReq
}
type workspaceStatsOutput struct {
	Body apimodel.WorkspaceStats
}

func (a *api) registerWorkspaces(api huma.API) {
	const tag = "Workspaces"
	reg(api, http.MethodGet, "/api/workspaces", "listWorkspaces", tag, "List workspaces", http.StatusOK, a.listWorkspaces)
	reg(api, http.MethodPost, "/api/workspaces", "createWorkspace", tag, "Create a workspace", http.StatusCreated, a.createWorkspace)
	reg(api, http.MethodGet, "/api/workspaces/{id}", "getWorkspace", tag, "Get a workspace", http.StatusOK, a.getWorkspace)
	reg(api, http.MethodPatch, "/api/workspaces/{id}", "updateWorkspace", tag, "Update a workspace", http.StatusOK, a.updateWorkspace)
	reg(api, http.MethodPatch, "/api/workspaces/{id}/sharing", "updateWorkspaceSharing", tag, "Update workspace sharing", http.StatusOK, a.updateWorkspaceSharing)
	reg(api, http.MethodDelete, "/api/workspaces/{id}", "deleteWorkspace", tag, "Delete a workspace", http.StatusNoContent, a.deleteWorkspace)
	reg(api, http.MethodGet, "/api/workspaces/{id}/stats", "getWorkspaceStats", tag, "Workspace stats", http.StatusOK, a.getWorkspaceStats)
	reg(api, http.MethodPost, "/api/workspaces/{id}/visit", "visitWorkspace", tag, "Note that the caller opened a workspace", http.StatusNoContent, a.visitWorkspace)
	reg(api, http.MethodDelete, "/api/workspaces/{id}/visit", "forgetWorkspace", tag, "Forget the caller's visit to a workspace", http.StatusNoContent, a.forgetWorkspace)
}

// visitWorkspace records the open behind recent workspaces; a visitor's link
// or public workspace then lists with their own. Repeats within a few minutes
// are acknowledged without a write.
func (a *api) visitWorkspace(ctx context.Context, in *workspaceIDInput) (*Empty, error) {
	return &Empty{}, hErr(a.s.RecordWorkspaceVisit(ctx, userID(ctx), in.ID))
}

// forgetWorkspace drops the caller's visit, needing no access: a workspace they
// reach only as a visitor leaves their lists.
func (a *api) forgetWorkspace(ctx context.Context, in *workspaceIDInput) (*Empty, error) {
	return &Empty{}, hErr(a.s.ForgetWorkspaceVisit(ctx, userID(ctx), in.ID))
}

// workspaceOutputFor renders w with the requester's membership and effective
// role, so an editor member or share-role editor gets the controls they hold,
// and resolves the owner's storage status so the client can warn before the
// next write is refused.
func (a *api) workspaceOutputFor(
	ctx context.Context,
	w store.Workspace,
) (*workspaceOutput, error) {
	member, effective, err := a.s.WorkspaceRoles(ctx, userID(ctx), w.ID)
	if err != nil {
		return nil, hErr(err)
	}
	actor, err := a.s.AccountAccess(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	out := &workspaceOutput{Body: apimodel.FromWorkspaceAccess(w, member, effective, !actor.CanEdit())}
	if err := a.signWorkspaceArt(ctx, &out.Body); err != nil {
		return nil, err
	}
	return out, nil
}

// Resolve banners and icons together, once per list.
func (a *api) signWorkspaceArt(ctx context.Context, workspaces ...*apimodel.Workspace) error {
	covers := make([]*cover.Cover, 0, len(workspaces))
	icons := make(map[*apimodel.Workspace]*cover.Cover)
	for _, w := range workspaces {
		covers = append(covers, w.Cover)
		if w.IconAsset != "" {
			icon := &cover.Cover{Style: cover.StyleImage, Asset: w.IconAsset}
			icons[w] = icon
			covers = append(covers, icon)
		}
	}
	if err := a.signCovers(ctx, covers...); err != nil {
		return err
	}
	for w, c := range icons {
		w.IconImageURL = c.ImageURL
	}
	return nil
}

func (a *api) listWorkspaces(ctx context.Context, in *listWorkspacesInput) (*workspacesOutput, error) {
	res, err := a.s.ListWorkspaces(ctx, userID(ctx), in.Q, in.Sort, in.Tag)
	if err != nil {
		return nil, hErr(err)
	}
	actor, err := a.s.AccountAccess(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	actorReadOnly := !actor.CanEdit()
	out := make([]apimodel.Workspace, len(res))
	art := make([]*apimodel.Workspace, len(res))
	for i, workspace := range res {
		effective := store.EffectiveRole(workspace.MemberRole, workspace.Privacy, workspace.ShareRole)
		out[i] = apimodel.FromWorkspaceAccess(workspace, workspace.MemberRole, effective, actorReadOnly)
		art[i] = &out[i]
	}
	if err := a.signWorkspaceArt(ctx, art...); err != nil {
		return nil, err
	}
	return &workspacesOutput{Body: out}, nil
}

func (a *api) getWorkspace(ctx context.Context, in *workspaceIDInput) (*workspaceOutput, error) {
	// Owners get a normal (touching) read; everyone else with access reads the
	// shared projection.
	isOwner, err := a.workspaceRead(ctx, in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	var res store.Workspace
	if isOwner {
		res, err = a.s.GetWorkspace(ctx, userID(ctx), in.ID)
	} else {
		res, err = a.s.GetWorkspaceShared(ctx, in.ID)
	}
	if err != nil {
		return nil, hErr(err)
	}
	out, err := a.workspaceOutputFor(ctx, res)
	if err != nil {
		return nil, err
	}
	quiz, flashcards, err := a.s.WorkspaceHolds(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	out.Body.HasQuiz, out.Body.HasFlashcards = &quiz, &flashcards
	return out, nil
}

func (a *api) createWorkspace(ctx context.Context, in *createWorkspaceInput) (*workspaceOutput, error) {
	if in.Body.Cover != nil {
		if err := in.Body.Cover.Check(); err != nil {
			return nil, huma.Error422UnprocessableEntity(err.Error())
		}
	}
	res, err := a.s.CreateWorkspace(
		ctx,
		userID(ctx),
		in.Body.ToWorkspaceCreate(),
	)
	if err != nil {
		return nil, hErr(err)
	}
	return a.workspaceOutputFor(ctx, res)
}

// updateWorkspace changes descriptive metadata. Owner and editor members only;
// the store refuses a frozen actor or owner.
func (a *api) updateWorkspace(ctx context.Context, in *updateWorkspaceInput) (*workspaceOutput, error) {
	p := store.WorkspacePatch{
		Name: apimodel.Str(in.Body.Name), IconID: apimodel.Str(in.Body.IconID), Description: apimodel.Str(in.Body.Description),
		IconAsset: in.Body.IconAsset, AutoProcess: in.Body.AutoProcess,
	}
	var err error
	if p.Cover, p.ClearCover, err = in.Body.CoverPatch.Check(); err != nil {
		return nil, err
	}
	if in.Body.Tags != nil {
		t := apimodel.ToTagRefs(*in.Body.Tags)
		p.Tags = &t
	}
	res, err := a.s.UpdateWorkspace(ctx, userID(ctx), in.ID, p)
	if err != nil {
		return nil, hErr(err)
	}
	return a.workspaceOutputFor(ctx, res)
}

// updateWorkspaceSharing: narrowing is a recovery action a frozen account
// keeps, so the store refuses only widening by a frozen actor or owner.
func (a *api) updateWorkspaceSharing(ctx context.Context, in *updateWorkspaceSharingInput) (*workspaceOutput, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	res, err := a.s.UpdateWorkspaceSharing(
		ctx,
		userID(ctx),
		in.ID,
		in.Body.Privacy,
		in.Body.ShareRole,
	)
	if err != nil {
		return nil, hErr(err)
	}
	return a.workspaceOutputFor(ctx, res)
}

func (a *api) deleteWorkspace(ctx context.Context, in *workspaceIDInput) (*Empty, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	removed, err := a.s.DeleteWorkspaceWithResult(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	a.publishNotificationRemovals(ctx, removed)
	return &Empty{}, nil
}

func (a *api) getWorkspaceStats(ctx context.Context, in *workspaceIDInput) (*workspaceStatsOutput, error) {
	res, err := a.s.WorkspaceStats(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	return &workspaceStatsOutput{Body: res}, nil
}
