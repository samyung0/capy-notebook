package httpapi

import (
	"context"
	"errors"
	"net/http"
	"regexp"

	"github.com/danielgtaylor/huma/v2"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Workspace IDs are existing prefixed tokens, not UUIDs. Bound input without
// changing already issued share links, including development seed IDs.
var summaryWorkspaceID = regexp.MustCompile(`^ws_[A-Za-z0-9_-]{1,64}$`)

// workspaceSummaryInput takes the share token, not the bare id (Sam
// 2026-10-18): a guessed id reaches neither the summary nor Postgres.
type workspaceSummaryInput struct {
	Token string `path:"token" maxLength:"128" doc:"The summary link's {id}.{signature}"`
}

type workspaceSummaryOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         store.WorkspaceSummary
}
type workspaceSummaryHeadOutput struct {
	CacheControl string `header:"Cache-Control"`
}

func (a *api) registerWorkspaceSummary(api huma.API) {
	reg(api, http.MethodGet, "/api/public/workspaces/{token}/summary", "getPublicWorkspaceSummary", "Sharing", "Get public workspace metadata", http.StatusOK, a.getPublicWorkspaceSummary)
	reg(api, http.MethodHead, "/api/public/workspaces/{token}/summary", "headPublicWorkspaceSummary", "Sharing", "Check public workspace metadata", http.StatusOK, a.headPublicWorkspaceSummary)
	reg(api, http.MethodGet, "/api/public/workspaces/{token}/thumbnails/{ref}", "getPublicWorkspaceThumbnail", "Sharing", "Get a shared file thumbnail URL", http.StatusOK, a.getPublicWorkspaceThumbnail)
}

type workspaceThumbnailInput struct {
	Token string `path:"token" maxLength:"128"`
	Ref   string `path:"ref" pattern:"^[a-f0-9]{32}$"`
}

func (a *api) getPublicWorkspaceThumbnail(ctx context.Context, in *workspaceThumbnailInput) (*anonymousAssetOutput, error) {
	id, ok := a.s.VerifyShareToken(in.Token)
	if !ok || !summaryWorkspaceID.MatchString(id) {
		return nil, huma.Error404NotFound("not found")
	}
	key, err := a.s.PublicWorkspaceThumbnail(ctx, id, in.Ref)
	if err != nil {
		return nil, hErr(err)
	}
	return a.signedAnonymousAsset(ctx, key, "image/webp")
}

func (a *api) readPublicWorkspaceSummary(ctx context.Context, token string) (store.WorkspaceSummary, error) {
	id, ok := a.s.VerifyShareToken(token)
	if !ok || !summaryWorkspaceID.MatchString(id) {
		return store.WorkspaceSummary{}, huma.Error404NotFound("not found")
	}
	summary, err := a.s.PublicWorkspaceSummary(ctx, id)
	if errors.Is(err, store.ErrSummaryTooLarge) {
		return store.WorkspaceSummary{}, huma.Error422UnprocessableEntity("workspace summary exceeds public response limit")
	}
	if err != nil {
		return store.WorkspaceSummary{}, hErr(err)
	}
	return summary, nil
}
func (a *api) getPublicWorkspaceSummary(ctx context.Context, in *workspaceSummaryInput) (*workspaceSummaryOutput, error) {
	summary, err := a.readPublicWorkspaceSummary(ctx, in.Token)
	if err != nil {
		return nil, err
	}
	if err := a.signIcons(ctx, []iconLink{{summary.IconAsset, &summary.IconImageURL}}, summary.Cover); err != nil {
		return nil, err
	}
	if summary.Cover != nil {
		summary.Cover.Asset = ""
	}
	return &workspaceSummaryOutput{CacheControl: "no-store", Body: summary}, nil
}
func (a *api) headPublicWorkspaceSummary(ctx context.Context, in *workspaceSummaryInput) (*workspaceSummaryHeadOutput, error) {
	if _, err := a.readPublicWorkspaceSummary(ctx, in.Token); err != nil {
		return nil, err
	}
	return &workspaceSummaryHeadOutput{CacheControl: "no-store"}, nil
}
