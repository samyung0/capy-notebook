package mcpserver

import (
	"context"
	"strconv"
	"strings"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type listFilesIn struct {
	WorkspaceID string   `json:"workspace_id,omitempty"`
	TopicID     string   `json:"topic_id,omitempty"`
	Kind        []string `json:"kind,omitempty"`
	Query       string   `json:"query,omitempty"`
	Scope       string   `json:"scope,omitempty"`
	Sort        string   `json:"sort,omitempty"`
	Order       string   `json:"order,omitempty"`
	Limit       int      `json:"limit,omitempty"`
	Cursor      string   `json:"cursor,omitempty"`
	Trashed     bool     `json:"trashed,omitempty"`
}

type listFilesOut struct {
	Items      []item `json:"items"`
	NextCursor string `json:"next_cursor,omitempty" jsonschema:"Pass as cursor for the next page; absent on the last"`
}

// item is one list_files row: a file, a note, quiz or flashcard set, an
// answer file left after its assignment closed, or an image or audio clip in
// a note or quiz. Thumbnails and share links stay out: they are links a
// transcript would keep.
type item struct {
	Type          string     `json:"type" jsonschema:"file, material (a note, quiz or flashcard set), submission (an answer file left after its assignment closed) or embed (an image or audio clip in a note or quiz)"`
	ID            string     `json:"id"`
	Name          string     `json:"name"`
	Kind          string     `json:"kind" jsonschema:"A file's kind (pdf, docx, md...), a material's (note, quiz, flashcards) or an embed's (image, audio)"`
	WorkspaceID   string     `json:"workspace_id,omitempty" jsonschema:"Absent outside workspaces"`
	WorkspaceName string     `json:"workspace_name,omitempty"`
	TopicID       string     `json:"topic_id,omitempty"`
	Status        string     `json:"status,omitempty" jsonschema:"A file's processing: pending, processing, ready or failed"`
	Indexed       *bool      `json:"indexed,omitempty" jsonschema:"A file's text can be searched"`
	Hidden        bool       `json:"hidden,omitempty" jsonschema:"Hidden from the workspace's members"`
	SizeBytes     int64      `json:"size_bytes"`
	AddedAt       *time.Time `json:"added_at,omitempty" jsonschema:"Absent on trashed rows"`
	QuestionCount *int       `json:"question_count,omitempty"`
	CardCount     *int       `json:"card_count,omitempty"`
	MaterialID    string     `json:"material_id,omitempty" jsonschema:"An embed's note, quiz or set"`
	LostAccess    bool       `json:"lost_access,omitempty" jsonschema:"In a workspace the user has left: they still pay for it"`
	TrashedAt     *time.Time `json:"trashed_at,omitempty"`
	PurgeAfter    *time.Time `json:"purge_after,omitempty" jsonschema:"When the trash deletes it for good"`
	EpisodeID     string     `json:"episode_id,omitempty" jsonschema:"A trashed item's trash episode, which restoring names"`
	CanRestore    *bool      `json:"can_restore,omitempty"`
}

// listFiles reads GET /api/items, with the topicId filter, or GET /api/trash
// when trashed (§5).
func (t *tools) listFiles(ctx context.Context, c *call, in listFilesIn) (listFilesOut, error) {
	out := listFilesOut{Items: []item{}}
	query := map[string][]string{}
	set := func(name, value string) {
		if value != "" {
			query[name] = []string{value}
		}
	}
	if in.Limit > 0 {
		set("limit", strconv.Itoa(in.Limit))
	}
	set("cursor", in.Cursor)
	set("kind", strings.Join(in.Kind, ","))
	if in.WorkspaceID == "none" {
		set("location", "standalone")
	}
	if in.Trashed {
		if in.TopicID != "" || in.Query != "" || in.Sort != "" || in.Order != "" {
			return out, refusal("trashed takes workspace_id, kind, limit and cursor only")
		}
		if in.WorkspaceID != "none" {
			set("workspaceId", in.WorkspaceID)
		}
		var page apimodel.TrashPage
		if err := t.get(ctx, c, "/api/trash", query, &page); err != nil {
			return out, err
		}
		for _, row := range page.Items {
			out.Items = append(out.Items, trashRow(row))
			c.touch(row.WorkspaceID, store.MCPItem{})
		}
		out.NextCursor = page.NextCursor
		return out, nil
	}
	if in.WorkspaceID != "none" {
		set("workspaceId", in.WorkspaceID)
	}
	set("topicId", in.TopicID)
	set("q", in.Query)
	set("scope", in.Scope)
	set("sort", in.Sort)
	set("dir", in.Order)
	var page store.ItemPage
	if err := t.get(ctx, c, "/api/items", query, &page); err != nil {
		return out, err
	}
	for _, row := range page.Items {
		r := itemRow(row)
		out.Items = append(out.Items, r)
		c.touch(r.WorkspaceID, store.MCPItem{})
	}
	out.NextCursor = page.NextCursor
	return out, nil
}

func itemRow(row store.Item) item {
	out := item{Type: string(row.Type)}
	switch {
	case row.File != nil:
		f := row.File
		indexed := f.Indexed
		out.ID, out.Name, out.Kind, out.WorkspaceID, out.WorkspaceName = f.ID, f.Name, string(f.Kind), f.WorkspaceID, f.WorkspaceName
		out.Status, out.Indexed, out.Hidden, out.SizeBytes, out.AddedAt = string(f.Status), &indexed, f.Hidden, f.SizeBytes, &f.AddedAt
		out.LostAccess = f.LostAccess
		if f.TopicID != nil {
			out.TopicID = *f.TopicID
		}
	case row.Material != nil:
		m := row.Material
		out.ID, out.Name, out.Kind, out.WorkspaceID, out.WorkspaceName = m.ID, m.Title, string(m.Kind), m.WorkspaceID, m.WorkspaceName
		out.Hidden, out.SizeBytes, out.AddedAt, out.LostAccess = m.Hidden, m.SizeBytes, &m.CreatedAt, m.LostAccess
		out.QuestionCount, out.CardCount = m.QuestionCount, m.CardCount
		if m.TopicID != nil {
			out.TopicID = *m.TopicID
		}
	case row.Submission != nil:
		p := row.Submission
		out.ID, out.Name, out.Kind, out.WorkspaceID, out.WorkspaceName = p.ID, p.Name, p.Kind, p.WorkspaceID, p.WorkspaceName
		out.SizeBytes, out.AddedAt = p.Bytes, &p.CreatedAt
	case row.Embed != nil:
		e := row.Embed
		out.ID, out.Name, out.Kind, out.WorkspaceID, out.WorkspaceName = e.ID, e.Name, e.Purpose, e.WorkspaceID, e.WorkspaceName
		out.SizeBytes, out.AddedAt, out.MaterialID, out.LostAccess = e.SizeBytes, &e.CreatedAt, e.MaterialID, e.LostAccess
	}
	return out
}

func trashRow(row store.TrashItem) item {
	out := item{
		Type: "material", ID: row.ID, Name: row.Title, Kind: row.MaterialKind, WorkspaceID: row.WorkspaceID,
		WorkspaceName: row.WorkspaceName, SizeBytes: row.SizeBytes, LostAccess: row.LostAccess,
		EpisodeID: row.EpisodeID,
	}
	trashed, purge, restore := row.TrashedAt, row.PurgeAfter, row.CanRestore
	out.TrashedAt, out.PurgeAfter, out.CanRestore = &trashed, &purge, &restore
	if row.FileKind != "" {
		out.Type, out.Kind = "file", row.FileKind
	}
	return out
}

type downloadFileIn struct {
	FileID string `json:"file_id"`
}

type downloadFileOut struct {
	URL       string    `json:"url" jsonschema:"Fetch it, following redirects, within the hour"`
	ExpiresAt time.Time `json:"expires_at"`
	Name      string    `json:"name"`
	Kind      string    `json:"kind" jsonschema:"The file's kind, such as pdf or docx"`
	SizeBytes int64     `json:"size_bytes"`
	SHA256    string    `json:"sha256,omitempty" jsonschema:"The SHA-256 of the bytes, when recorded"`
	Curl      string    `json:"curl" jsonschema:"A shell command that saves the file under its name"`
}

// downloadFile makes a resolve-on-fetch link to a file's bytes (§5 row 7,
// Build notes): GET /api/files/{id}/links, which admits the file's readers
// and its payer (fileReadOrPayer) and names the bytes, then a signed /dl link
// whose every fetch runs the same route again. So minting and fetching admit
// the same people.
func (t *tools) downloadFile(ctx context.Context, c *call, in downloadFileIn) (downloadFileOut, error) {
	if err := t.heldBack(ctx, c, in.FileID); err != nil {
		return downloadFileOut{}, err
	}
	var links apimodel.FileLinks
	if err := t.get(ctx, c, pathOf("files", in.FileID, "links"), nil, &links); err != nil {
		return downloadFileOut{}, err
	}
	link, expires := t.links.mint(in.FileID, c.connectionID)
	c.touch(links.WorkspaceID, store.MCPItem{Kind: store.MCPItemFile, ID: in.FileID})
	name := strings.ReplaceAll(links.Name, "/", "_")
	return downloadFileOut{
		URL: link, ExpiresAt: expires, Name: links.Name, Kind: string(links.Kind), SizeBytes: links.SizeBytes,
		SHA256: links.SourceSHA256, Curl: "curl -fL -o " + shellQuote(name) + " " + shellQuote(link),
	}, nil
}

// shellQuote single-quotes s for a POSIX shell.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
