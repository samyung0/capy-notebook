package mcpserver

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/assetthumb"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/obs"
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

// item is one list_files row: a file, a note, quiz, flashcard set or canvas,
// an answer file left after its assignment closed, an image or audio clip in a
// note or quiz, or a bank question's film. Thumbnails and share links stay
// out: they are links a transcript would keep.
type item struct {
	Type          string     `json:"type" jsonschema:"file, material (a note, quiz, flashcard set or canvas), submission (an answer file left after its assignment closed) or embed (an image or audio clip in a note, quiz or canvas, or a question bank's film)"`
	ID            string     `json:"id"`
	Name          string     `json:"name"`
	Kind          string     `json:"kind" jsonschema:"A file's kind (pdf, docx, md...), a material's (note, quiz, flashcards, canvas) or an embed's (image, audio, or film: a question bank's film, which download_file takes as file_id)"`
	WorkspaceID   string     `json:"workspace_id,omitempty" jsonschema:"Absent outside workspaces; a canvas's is the workspace it was drawn in"`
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

// listFiles reads GET /api/items, with the topicId filter and the canvases
// the Files page lists on their own page (todo-canvas-mcp.md §6.5), or GET
// /api/trash when trashed (§5).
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
	set("canvases", "true")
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
	FileID       string `json:"file_id,omitempty"`
	AssetID      string `json:"asset_id,omitempty"`
	AttemptID    string `json:"attempt_id,omitempty"`
	AssignmentID string `json:"assignment_id,omitempty"`
}

type downloadFileOut struct {
	URL       string    `json:"url" jsonschema:"Fetch it, following redirects, within the hour"`
	ExpiresAt time.Time `json:"expires_at"`
	Name      string    `json:"name"`
	Kind      string    `json:"kind" jsonschema:"The file's kind, such as pdf or docx; an asset's image or audio"`
	SizeBytes int64     `json:"size_bytes"`
	SHA256    string    `json:"sha256,omitempty" jsonschema:"The SHA-256 of the bytes, when recorded"`
	Curl      string    `json:"curl" jsonschema:"A shell command that saves the file under its name"`
}

// submissionTarget is the submission's file a call names with attempt_id (a
// paper's) or assignment_id (a hand-in's), or a plain file with neither.
func submissionTarget(fileID, attemptID, assignmentID string) (dlTarget, error) {
	switch {
	case attemptID != "" && assignmentID != "":
		return dlTarget{}, refusal("give attempt_id (a paper's file) or assignment_id (a hand-in's file), not both")
	case attemptID != "":
		return dlTarget{kind: dlPaper, owner: attemptID, file: fileID}, nil
	case assignmentID != "":
		return dlTarget{kind: dlHandIn, owner: assignmentID, file: fileID}, nil
	}
	return dlTarget{file: fileID}, nil
}

// readSubmission admits the read of a submission's file through its link
// route as the user (staff once it is handed in, its member), names it, and
// records the read against its assignment with the pages a page view shows
// (Epo 2026-12-02, "yes add it"). heldBack has refused a member's own work
// before its release.
func (t *tools) readSubmission(ctx context.Context, c *call, target dlTarget, pages ...int) (store.MCPSubmissionFile, error) {
	var links apimodel.FileLinks
	if err := t.get(ctx, c, target.route(), nil, &links); err != nil {
		return store.MCPSubmissionFile{}, err
	}
	// Gone since the route admitted it, the file reads as any file gone.
	file, err := t.store.MCPSubmissionFile(ctx, target.file, target.owner, target.kind == dlPaper)
	assignmentID := target.owner
	if err == nil && target.kind == dlPaper {
		assignmentID, err = t.store.MCPAttemptAssignment(ctx, target.owner)
	}
	if errors.Is(err, store.ErrNotFound) {
		return file, refusal("not found or not allowed")
	}
	if err != nil {
		return file, err
	}
	c.touch(file.WorkspaceID, assignmentItem(assignmentID), pages...)
	return file, nil
}

// downloadFile makes a resolve-on-fetch link to a file's bytes (§5 row 7,
// Build notes): GET /api/files/{id}/links, which admits the file's readers
// and its payer (fileReadOrPayer) and names the bytes, or for a submission's
// file its own link route (readSubmission), then a signed /dl link whose
// every fetch runs the same route again. So minting and fetching admit the
// same people.
func (t *tools) downloadFile(ctx context.Context, c *call, in downloadFileIn) (downloadFileOut, error) {
	if in.AssetID != "" {
		if in.FileID != "" || in.AttemptID != "" || in.AssignmentID != "" {
			return downloadFileOut{}, refusal("give asset_id alone, or file_id")
		}
		asset, err := t.readAsset(ctx, c, in.AssetID)
		if err != nil {
			return downloadFileOut{}, err
		}
		// A board is no file (Epo 2026-12-12: board JSON in its row).
		if asset.Purpose == "board" {
			return downloadFileOut{}, refusal("asset " + asset.ID + " is a question canvas's board, which is no file: " +
				"fetch reads its records and its picture")
		}
		out := downloadFileOut{Name: asset.Name, Kind: asset.Purpose, SizeBytes: asset.SizeBytes}
		out.URL, out.ExpiresAt = t.links.mint(dlTarget{kind: dlAsset, file: asset.ID}, c.connectionID)
		out.Curl = "curl -fL -o " + shellQuote(strings.ReplaceAll(out.Name, "/", "_")) + " " + shellQuote(out.URL)
		return out, nil
	}
	if in.FileID == "" {
		return downloadFileOut{}, refusal("give file_id, or asset_id")
	}
	target, err := submissionTarget(in.FileID, in.AttemptID, in.AssignmentID)
	if err != nil {
		return downloadFileOut{}, err
	}
	if err := t.heldBack(ctx, c, target.ids()...); err != nil {
		return downloadFileOut{}, err
	}
	out := downloadFileOut{}
	if target.kind != "" {
		file, err := t.readSubmission(ctx, c, target)
		if err != nil {
			return out, err
		}
		out.Name, out.Kind, out.SizeBytes, out.SHA256 = file.Name, file.Kind, file.SizeBytes, file.SHA256
	} else {
		var links apimodel.FileLinks
		if err := t.get(ctx, c, target.route(), nil, &links); err != nil {
			return out, err
		}
		c.touch(links.WorkspaceID, store.MCPItem{Kind: store.MCPItemFile, ID: in.FileID})
		out.Name, out.Kind, out.SizeBytes, out.SHA256 = links.Name, string(links.Kind), links.SizeBytes, links.SourceSHA256
	}
	out.URL, out.ExpiresAt = t.links.mint(target, c.connectionID)
	out.Curl = "curl -fL -o " + shellQuote(strings.ReplaceAll(out.Name, "/", "_")) + " " + shellQuote(out.URL)
	return out, nil
}

// readAsset admits the read of an image or audio clip of a note, quiz or
// flashcard set by its asset id, as the app opens it: its resolve route as
// the user (EditorAssetReadable: whoever may open what it belongs to), then
// heldBack on its material or assignment, against which the read is logged
// (Epo 2026-12-05, "give a way for agent to see every single picture that
// they have an asset id to").
func (t *tools) readAsset(ctx context.Context, c *call, assetID string) (store.EditorAsset, error) {
	if err := t.get(ctx, c, pathOf("editor-assets", assetID, "resolve"), nil, nil); err != nil {
		return store.EditorAsset{}, err
	}
	asset, err := t.store.GetEditorAsset(ctx, assetID)
	if errors.Is(err, store.ErrNotFound) {
		return asset, refusal("not found or not allowed")
	}
	if err != nil {
		return asset, err
	}
	if err := t.heldBack(ctx, c, asset.MaterialID, asset.AssignmentID); err != nil {
		return asset, err
	}
	item := store.MCPItem{Kind: store.MCPItemMaterial, ID: asset.MaterialID}
	if asset.MaterialID == "" {
		item = assignmentItem(asset.AssignmentID)
	}
	c.touch(asset.WorkspaceID, item)
	return asset, nil
}

type assetShown struct {
	AssetID string `json:"asset_id"`
	Name    string `json:"name"`
}

// viewAssets shows images of notes, quizzes and sets after the JSON, each
// fitted as a question's figure is for the grader. Every id is admitted
// first; one whose object cannot be read is named in images_unreadable and
// the rest are shown.
func (t *tools) viewAssets(ctx context.Context, c *call, ids []string) (map[string]any, error) {
	assets := make([]store.EditorAsset, 0, len(ids))
	for _, id := range ids {
		asset, err := t.readAsset(ctx, c, id)
		if err != nil {
			return nil, err
		}
		if asset.Purpose != "image" {
			return nil, refusal("asset " + id + " is " + asset.Purpose + ", not an image: download_file takes it")
		}
		assets = append(assets, asset)
	}
	if t.blob == nil {
		return nil, errors.New("mcpserver: no blob store for images")
	}
	shown, unreadable := []assetShown{}, []assetShown{}
	for _, asset := range assets {
		ref := assetShown{AssetID: asset.ID, Name: asset.Name}
		raw, err := t.readBlob(ctx, asset.ObjectPath, figureReadMax)
		var data []byte
		if err == nil {
			data, err = assetthumb.Fit(ctx, raw, figureEdge, figureQuality)
		}
		if err != nil {
			obs.Log(ctx).Warn("mcp asset image unreadable", "asset", asset.ID, "error", obs.ScrubText(err.Error()))
			unreadable = append(unreadable, ref)
			continue
		}
		c.content = append(c.content, &mcp.ImageContent{Data: data, MIMEType: "image/jpeg"})
		shown = append(shown, ref)
	}
	out := map[string]any{"images": shown}
	if len(unreadable) > 0 {
		out["images_unreadable"] = unreadable
	}
	return out, nil
}

// viewPages is view_pages: an uploaded image through the retrieval service
// (pipelineTool); with attempt_id a file of a paper, whose PDF holds pictures
// of its pages, or with assignment_id an image submitted for an assignment,
// each admitted by its link route (readSubmission) and shown as a paper's
// pages are (renderPaper); or with asset_ids images of notes, quizzes and
// sets (viewAssets). No other PDF, Word or text file has pages here.
func (t *tools) viewPages(entry agenttools.MCPEntry) handler[map[string]any, any] {
	files := t.pipelineTool(entry)
	return func(ctx context.Context, c *call, args map[string]any) (any, error) {
		attemptID, _ := args["attempt_id"].(string)
		assignmentID, _ := args["assignment_id"].(string)
		if list, ok := args["asset_ids"].([]any); ok {
			if args["file_id"] != nil || args["pages"] != nil || attemptID != "" || assignmentID != "" {
				return nil, refusal("give asset_ids alone, or file_id with pages")
			}
			ids := make([]string, 0, len(list))
			for _, raw := range list {
				id, _ := raw.(string)
				ids = append(ids, id)
			}
			return t.viewAssets(ctx, c, ids)
		}
		if args["file_id"] == nil || args["pages"] == nil {
			return nil, refusal("give file_id with pages, or asset_ids")
		}
		if attemptID == "" && assignmentID == "" {
			return files(ctx, c, args)
		}
		fileID, _ := args["file_id"].(string)
		target, err := submissionTarget(fileID, attemptID, assignmentID)
		if err != nil {
			return nil, err
		}
		list, _ := args["pages"].([]any)
		pages := make([]int, 0, len(list))
		for _, raw := range list {
			n, ok := raw.(float64)
			if !ok || n < 1 || n != float64(int(n)) {
				return nil, refusal("pages are page numbers, from 1")
			}
			pages = append(pages, int(n))
		}
		if err := t.heldBack(ctx, c, target.ids()...); err != nil {
			return nil, err
		}
		file, err := t.readSubmission(ctx, c, target, pages...)
		if err != nil {
			return nil, err
		}
		if file.Kind != string(store.FileImage) && (attemptID == "" || file.Kind != string(store.FilePDF)) {
			return nil, refusal("view_pages shows an image, or the pages of a paper answered by upload; download this " + file.Kind +
				" file with download_file and read it yourself")
		}
		shown, images, err := t.renderPaper(ctx, c, []map[string]any{{"fileId": fileID, "name": file.Name}}, pages)
		if err != nil {
			return nil, err
		}
		return map[string]any{"file_id": fileID, "name": file.Name, "pages": shown, "images": images}, nil
	}
}

// shellQuote single-quotes s for a POSIX shell.
func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
