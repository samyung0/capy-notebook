package httpapi

import (
	"context"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/cover"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The Files page's one list (store.ListItems): files, submissions, blocks and
// embeds together.

type itemsListInput struct {
	Kind        string `query:"kind" doc:"Comma-separated kinds: file kinds, note, quiz, flashcards; image and audio also match embedded images and audio"`
	WorkspaceID string `query:"workspaceId" doc:"Comma-separated workspace ids; a submission sits in its assignment's workspace"`
	Location    string `query:"location" doc:"Comma-separated locations: workspace, standalone"`
	TopicID     string `query:"topicId" doc:"Keeps the files, notes, quizzes and flashcard sets filed in this topic"`
	Query       string `query:"q" maxLength:"120" doc:"Keeps rows whose shown name holds this text, any case"`
	Scope       string `query:"scope" enum:"owned,all" default:"owned" doc:"owned: what the caller pays for, wherever it sits (My files); all: those plus every file and block of its own workspaces and those it is a member of (All files)"`
	Sort        string `query:"sort" enum:"added,name,size,kind,workspace" default:"added"`
	Dir         string `query:"dir" enum:"asc,desc" default:"desc"`
	Limit       int    `query:"limit" minimum:"1" maximum:"100" default:"40"`
	Cursor      string `query:"cursor" doc:"Opaque cursor from the previous page"`
	Canvases    bool   `query:"canvases" doc:"Also the canvases the caller holds, kind canvas: its own, and with scope all the ones shared with its workspaces (MCP's list_files; the Files page lists them on their own page)"`
}

type itemPageOutput struct {
	Body store.ItemPage
}

func (a *api) registerItems(api huma.API) {
	reg(api, http.MethodGet, "/api/items", "listItems", "Content",
		"List the caller's files, handed-in submissions it may delete, notes, quizzes, flashcard sets and embedded images and audio as one list (the Files page)",
		http.StatusOK, a.listItems)
}

// listFilter reads the Files page's Kind, Workspace and Location filters for
// its Trash and Canvas tabs.
func listFilter(kind, workspaces, location string) (store.ListFilter, error) {
	if err := checkLocations(location); err != nil {
		return store.ListFilter{}, err
	}
	return store.ListFilter{Kinds: csv(kind), WorkspaceIDs: csv(workspaces), Locations: csv(location)}, nil
}

func checkLocations(location string) error {
	for _, l := range csv(location) {
		if l != "workspace" && l != "standalone" {
			return huma.Error400BadRequest("unsupported location")
		}
	}
	return nil
}

func (a *api) listItems(ctx context.Context, in *itemsListInput) (*itemPageOutput, error) {
	if err := checkLocations(in.Location); err != nil {
		return nil, err
	}
	page, err := a.s.ListItems(ctx, userID(ctx), store.ItemListFilter{
		Kinds: csv(in.Kind), WorkspaceIDs: csv(in.WorkspaceID), Locations: csv(in.Location),
		Query: strings.TrimSpace(in.Query), TopicID: in.TopicID, All: in.Scope == "all",
		Sort: in.Sort, Ascending: in.Dir == "asc", Limit: in.Limit, Cursor: in.Cursor, Canvases: in.Canvases,
	})
	if err != nil {
		return nil, hErr(err)
	}
	// Every row is one the caller may read, so it may see its thumbnail and
	// cover.
	var covers []*cover.Cover
	for _, item := range page.Items {
		switch {
		case item.Material != nil:
			covers = append(covers, item.Material.Cover)
		case item.File != nil:
			files := []store.File{*item.File}
			if err := a.signFileThumbnails(ctx, files); err != nil {
				return nil, hErr(err)
			}
			*item.File = files[0]
		case item.Embed != nil:
			if item.Embed.ThumbnailURL, err = a.thumbnailURL(ctx, item.Embed.ThumbnailKey); err != nil {
				return nil, hErr(err)
			}
		}
	}
	if err := a.signCovers(ctx, covers...); err != nil {
		return nil, err
	}
	return &itemPageOutput{Body: page}, nil
}
