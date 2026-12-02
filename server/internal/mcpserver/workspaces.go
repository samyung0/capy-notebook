package mcpserver

import (
	"context"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type listWorkspacesIn struct {
	WorkspaceID   string `json:"workspace_id,omitempty"`
	Cursor        string `json:"cursor,omitempty"`
	MembersCursor string `json:"members_cursor,omitempty"`
}

type listWorkspacesOut struct {
	Workspaces        []workspace `json:"workspaces" jsonschema:"The user's workspaces; with workspace_id, only that one"`
	NextCursor        string      `json:"next_cursor,omitempty" jsonschema:"Without workspace_id: pass as cursor for the workspaces after these"`
	Topics            []topic     `json:"topics,omitempty" jsonschema:"With workspace_id: the workspace's topics in order"`
	Dashboard         *dashboard  `json:"dashboard,omitempty" jsonschema:"With workspace_id: the workspace's Dashboard"`
	Members           []member    `json:"members,omitempty" jsonschema:"With workspace_id, for a member: the workspace's members"`
	MembersNextCursor string      `json:"members_next_cursor,omitempty" jsonschema:"Pass as members_cursor for the members after these"`
}

type workspace struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	Kind        string   `json:"kind" jsonschema:"class or personal"`
	Role        string   `json:"role,omitempty" jsonschema:"The user's membership: owner, editor or viewer; absent when the user reaches the workspace through a link"`
	CanEdit     bool     `json:"can_edit" jsonschema:"The user may add and change content"`
	CanManage   bool     `json:"can_manage_members" jsonschema:"The user may manage members"`
	TopicCount  int      `json:"topic_count"`
	FileCount   int      `json:"file_count"`
	Tags        []string `json:"tags"`
}

type topic struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
}

type dashboard struct {
	OwnerName   string     `json:"owner_name"`
	MemberCount int        `json:"member_count" jsonschema:"Members, the owner included"`
	Activity    []activity `json:"activity" jsonschema:"Files uploaded, items added and assignments given, newest first"`
}

type activity struct {
	Kind      string    `json:"kind" jsonschema:"uploaded, added, agent (added by Capy's assistant) or assigned"`
	ActorName string    `json:"actor_name,omitempty"`
	ItemKind  string    `json:"item_kind,omitempty" jsonschema:"file, material, or assignment (an assignment or graded quiz: get_assignment reads it)"`
	ItemID    string    `json:"item_id,omitempty"`
	Title     string    `json:"title"`
	At        time.Time `json:"at"`
	Hidden    bool      `json:"hidden,omitempty" jsonschema:"Hidden from members"`
}

type member struct {
	UserID   string    `json:"user_id"`
	Name     string    `json:"name"`
	Role     string    `json:"role" jsonschema:"owner, editor or viewer"`
	JoinedAt time.Time `json:"joined_at"`
}

// listWorkspaces reads GET /api/workspaces, paged by an offset cursor, or for
// one workspace the workspace, its topics, its Dashboard and its members (§5,
// D26). The members route answers 403 to a reader who is not a member, who
// then gets no list, as in the app.
func (t *tools) listWorkspaces(ctx context.Context, c *call, in listWorkspacesIn) (listWorkspacesOut, error) {
	out := listWorkspacesOut{Workspaces: []workspace{}}
	if in.WorkspaceID == "" {
		if in.MembersCursor != "" {
			return out, refusal("members_cursor goes with workspace_id")
		}
		var list []apimodel.Workspace
		if err := t.get(ctx, c, "/api/workspaces", nil, &list); err != nil {
			return out, err
		}
		rows := make([]workspace, 0, len(list))
		for _, w := range list {
			rows = append(rows, workspaceRow(w))
		}
		var err error
		out.Workspaces, out.NextCursor, err = pageRows(rows, in.Cursor, resultBudget-256, size)
		return out, err
	}
	if in.Cursor != "" {
		return out, refusal("cursor pages the workspaces without workspace_id; members_cursor pages a workspace's members")
	}
	var one apimodel.Workspace
	if err := t.get(ctx, c, pathOf("workspaces", in.WorkspaceID), nil, &one); err != nil {
		return out, err
	}
	var topics []apimodel.Topic
	if err := t.get(ctx, c, pathOf("workspaces", in.WorkspaceID, "topics"), nil, &topics); err != nil {
		return out, err
	}
	var board store.WorkspaceDashboard
	if err := t.get(ctx, c, pathOf("workspaces", in.WorkspaceID, "dashboard"), nil, &board); err != nil {
		return out, err
	}
	var members []apimodel.WorkspaceMember
	if err := t.get(ctx, c, pathOf("workspaces", in.WorkspaceID, "members"), nil, &members); err != nil && !forbidden(err) {
		return out, err
	}
	c.touch(one.ID, store.MCPItem{})
	out.Workspaces = append(out.Workspaces, workspaceRow(one))
	for _, tp := range topics {
		out.Topics = append(out.Topics, topic{ID: tp.ID, Name: tp.Name, Description: tp.Description})
	}
	out.Dashboard = &dashboard{OwnerName: board.OwnerName, MemberCount: board.Members, Activity: []activity{}}
	for _, a := range board.Activity {
		row := activity{Kind: a.Kind, ActorName: a.ActorName, Title: a.Title, At: a.At, Hidden: a.Hidden}
		switch {
		case a.FileID != nil:
			row.ItemKind, row.ItemID = "file", *a.FileID
		case a.MaterialID != nil:
			row.ItemKind, row.ItemID = "material", *a.MaterialID
		case a.AssignmentID != nil:
			row.ItemKind, row.ItemID = "assignment", *a.AssignmentID
		}
		out.Dashboard.Activity = append(out.Dashboard.Activity, row)
	}
	rows := make([]member, 0, len(members))
	for _, m := range members {
		rows = append(rows, member{UserID: m.UserID, Name: m.Name, Role: string(m.Role), JoinedAt: m.CreatedAt})
	}
	var err error
	out.Members, out.MembersNextCursor, err = pageRows(rows, in.MembersCursor, resultBudget-size(out)-64, size)
	return out, err
}

func workspaceRow(w apimodel.Workspace) workspace {
	row := workspace{
		ID: w.ID, Name: w.Name, Description: w.Description, Kind: string(w.Kind),
		CanEdit: w.Capabilities.CanEdit, CanManage: w.Capabilities.CanManageMembers,
		TopicCount: w.TopicCount, FileCount: w.FileCount, Tags: []string{},
	}
	if w.Role != nil {
		row.Role = string(*w.Role)
	}
	for _, tag := range w.Tags {
		row.Tags = append(row.Tags, string(tag.Value))
	}
	return row
}
