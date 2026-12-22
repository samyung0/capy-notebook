package store

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// The Files page's one list (Epo 2026-11-09): to the user a file is any of
// them, so uploaded files, hand-in files left unhanded at the close (handed-in
// work is on its assignment's page, Epo 2026-11-25), blocks (notes, quizzes,
// flashcard sets) and embedded images and audio (an item bank question's too,
// Epo 2026-11-14) page, sort and filter together. A narrow UNION ALL picks the page by a shared sort key; each row
// is then read whole by its own listing (by IDs), as Recent reads its opens.
// Drawn answers keep their own list.

type ItemType string

const (
	ItemFile       ItemType = "file"
	ItemSubmission ItemType = "submission"
	ItemMaterial   ItemType = "material"
	ItemEmbed      ItemType = "embed"
)

// Item is one row of the list: exactly the field its Type names is set.
type Item struct {
	Type       ItemType          `json:"type" enum:"file,submission,material,embed"`
	File       *File             `json:"file,omitempty"`
	Submission *SubmittedPaper   `json:"submission,omitempty"`
	Material   *MaterialListItem `json:"material,omitempty"`
	Embed      *EditorAssetItem  `json:"embed,omitempty"`
}

type ItemPage struct {
	Items      []Item `json:"items" nullable:"false"`
	NextCursor string `json:"nextCursor,omitempty"`
}

// ItemListFilter narrows the list; empty slices mean no filter.
type ItemListFilter struct {
	// Kinds are file kinds, material kinds (note, quiz, flashcards) and an
	// embed's image or audio, which match image and audio files too.
	Kinds        []string
	WorkspaceIDs []string
	// Locations holds "workspace" and "standalone"; a submission sits in its
	// assignment's workspace.
	Locations []string
	// Query keeps rows whose shown name holds it, any case.
	Query string
	// TopicID keeps the files and blocks filed in that topic; submissions and
	// embeds sit in none (todo-mcp.md §5, list_files).
	TopicID string
	// All adds the files and blocks of the caller's own and member workspaces
	// it does not pay for, as Recent lists them; submissions and embeds are
	// always its own.
	All bool
	// Canvases adds the canvases the caller holds (MCP's list_files, kind
	// canvas): its own, and with All the ones shared with its workspaces. The
	// Files page lists none; they have their own page (ListCanvases).
	Canvases  bool
	Sort      string
	Ascending bool
	Limit     int
	Cursor    string
}

// itemMaterialKinds are the blocks the list holds. Canvases have their own
// page and list (ListCanvases; Epo 2026-11-10), and join it only for MCP
// (ItemListFilter.Canvases).
var itemMaterialKinds = []string{"note", "quiz", "flashcards"}

// Every branch yields the same columns: the row's type and id, a key unique
// across tables for the cursor, then the sort and filter values as shown, and
// the topic a file or block is filed in.
var itemListSorts = map[string]listSort{
	"added":     {column: "u.at", kind: "time"},
	"name":      {column: "u.name", kind: "text"},
	"size":      {column: "u.size", kind: "int"},
	"kind":      {column: "u.kind", kind: "text"},
	"workspace": {column: "u.ws_name", kind: "text"},
}

var itemLocations = map[string]string{
	"workspace":  `u.workspace_id IS NOT NULL`,
	"standalone": `u.workspace_id IS NULL`,
}

// ListFilter is the Files page's Kind, Location and Workspace filters for its
// Trash and Canvas tabs; empty slices mean no filter.
type ListFilter struct {
	Kinds        []string
	WorkspaceIDs []string
	// Locations holds "workspace" and "standalone".
	Locations []string
}

// where appends f's arguments to args and returns its " AND ..." clause over
// the kind and workspace id columns given (a standalone row's id is NULL).
// kind is "" where the list has no kinds.
func (f ListFilter) where(args *[]any, kind, workspaceID string) (string, error) {
	clause := ""
	if len(f.Kinds) > 0 && kind != "" {
		*args = append(*args, f.Kinds)
		clause += fmt.Sprintf(` AND %s = ANY($%d::text[])`, kind, len(*args))
	}
	if len(f.WorkspaceIDs) > 0 {
		*args = append(*args, f.WorkspaceIDs)
		clause += fmt.Sprintf(` AND %s = ANY($%d::text[])`, workspaceID, len(*args))
	}
	if len(f.Locations) > 0 {
		preds := make([]string, 0, len(f.Locations))
		for _, location := range f.Locations {
			switch location {
			case "workspace":
				preds = append(preds, workspaceID+` IS NOT NULL`)
			case "standalone":
				preds = append(preds, workspaceID+` IS NULL`)
			default:
				return "", fmt.Errorf("unknown list location %q", location)
			}
		}
		clause += ` AND (` + strings.Join(preds, " OR ") + `)`
	}
	return clause, nil
}

// itemUnionSQL is the four tables as one, for the caller $1. All files reads
// the caller's own rows and its workspaces' others' rows as separate branches,
// each on its own index (TestItemsCost, 2026-11-09). canvases adds the
// canvases the caller holds a role on (materialAccessRow.canvasRole, as
// lostCanvasSQL reads it), each under the workspace it was drawn in.
func itemUnionSQL(all, canvases bool) string {
	fileBranch := func(scope string) string {
		return `SELECT 'file' AS type, f.id, 'file:' || f.id AS key, f.added_at AS at, lower(f.name) AS name,
			f.size_bytes AS size, f.kind::text AS kind, lower(` + fileWorkspaceNameSQL + `) AS ws_name,
			NULLIF(f.workspace_id, '') AS workspace_id, f.topic_id
		FROM files f LEFT JOIN workspaces w ON w.id=f.workspace_id
		WHERE ` + scope + ` AND f.trashed_at IS NULL AND f.submission_position IS NULL AND f.bank_question_id IS NULL`
	}
	materialBranch := func(scope string) string {
		return `SELECT 'material', m.id, 'material:' || m.id, m.created_at, lower(m.title),
			m.size_bytes, m.kind::text, lower(` + materialWorkspaceNameSQL + `), NULLIF(m.workspace_id, ''), m.topic_id
		FROM materials m
		WHERE ` + scope + ` AND m.trashed_at IS NULL AND m.parent_material_id IS NULL AND m.assignment_id IS NULL
			AND m.kind IN ('note','quiz','flashcards')`
	}
	files := fileBranch(`f.user_id=$1`)
	materials := materialBranch(`m.owner_user_id=$1`)
	if all {
		files = fileBranch(`f.user_id=$1 AND workspace_item_visible(f.hidden, f.workspace_id, $1)`) + `
	UNION ALL
	` + fileBranch(`f.workspace_id IN (`+memberWorkspacesSQL("$1")+`) AND f.user_id<>$1
			AND workspace_item_visible(f.hidden, f.workspace_id, $1)`)
		materials = materialBranch(`m.owner_user_id=$1 AND workspace_item_visible(`+materialHiddenSQL+`, m.workspace_id, $1)`) + `
	UNION ALL
	` + materialBranch(`m.workspace_id IN (`+memberWorkspacesSQL("$1")+`) AND m.owner_user_id<>$1
			AND workspace_item_visible(`+materialHiddenSQL+`, m.workspace_id, $1)`)
	}
	if canvases {
		scope := `m.owner_user_id=$1`
		if all {
			scope = `(m.owner_user_id=$1 OR m.canvas_workspace_id = ANY(ARRAY(` + memberWorkspacesSQL("$1") + `)))`
		}
		materials += `
	UNION ALL
	SELECT 'material', m.id, 'material:' || m.id, m.created_at, lower(m.title), m.size_bytes, m.kind::text,
			lower(COALESCE(cw.name, '')), m.canvas_workspace_id, NULL
		FROM materials m LEFT JOIN workspaces cw ON cw.id=m.canvas_workspace_id
		WHERE ` + scope + ` AND m.kind='canvas' AND m.trashed_at IS NULL AND NOT ` + lostCanvasSQL("m", "$1")
	}
	return files + `
	UNION ALL
	SELECT 'submission', f.id, 'submission:' || f.id, f.added_at, lower(f.name),
			f.size_bytes, f.kind::text, lower(w.name), h.workspace_id, NULL
		FROM files f JOIN assignments h ON h.id = f.hand_in_assignment_id JOIN workspaces w ON w.id = h.workspace_id
		WHERE f.user_id=$1 AND ` + leftHandInSQL + `
	UNION ALL
	` + materials + `
	UNION ALL
	SELECT 'embed', a.id, 'embed:' || a.id, a.created_at, lower(` + embedHomeTitleSQL("top", "$1") + `),
			a.size_bytes, a.purpose::text, lower(` + workspaceNameSQL("COALESCE(top.workspace_id, top.canvas_workspace_id)",
		"COALESCE((SELECT cw.name FROM workspaces cw WHERE cw.id=top.canvas_workspace_id), top.workspace_name, '')") + `),
			COALESCE(NULLIF(top.workspace_id, ''), top.canvas_workspace_id), NULL
		FROM editor_assets a
		-- Each asset's note by its key; as plain joins the planner hashes
		-- the whole materials table twice (OFFSET 0 keeps the lookup per row).
		CROSS JOIN LATERAL (SELECT m.trashed_at AS asset_trashed_at, top.title, top.workspace_id,
				top.workspace_name, top.trashed_at, top.canvas_workspace_id, top.kind, top.owner_user_id, top.canvas_shared
			FROM materials m JOIN materials top ON top.id=COALESCE(m.parent_material_id, m.id)
			WHERE m.id=a.material_id OFFSET 0) top
		WHERE a.user_id=$1 AND a.status='ready' AND a.trashed_at IS NULL AND a.purpose IN ('image','audio','cover')
			AND (` + embedHomeLostSQL("top", "$1") + ` OR (top.asset_trashed_at IS NULL AND top.trashed_at IS NULL))
	UNION ALL
	SELECT 'embed', a.id, 'embed:' || a.id, a.created_at, '', a.size_bytes, a.purpose::text, '', NULL, NULL
		FROM editor_assets a JOIN item_bank_questions q ON q.id=a.bank_question_id
		WHERE a.user_id=$1 AND a.status='ready' AND a.trashed_at IS NULL AND a.purpose IN ('image','audio')
	UNION ALL
	-- A bank question's film, listed as its images are (Epo 2026-12-23).
	SELECT 'embed', f.id, 'embed:' || f.id, f.added_at, '', f.size_bytes, 'film', '', NULL, NULL
		FROM files f WHERE f.user_id=$1 AND f.bank_question_id IS NOT NULL
	UNION ALL
	-- A workspace's or bank's cover image, named after its item.
	SELECT 'embed', a.id, 'embed:' || a.id, a.created_at,
			lower(COALESCE(` + workspaceNameSQL("cw.id", "cw.name") + `, cb.name, '')), a.size_bytes, a.purpose::text,
			lower(COALESCE(` + workspaceNameSQL("cw.id", "cw.name") + `, '')), cw.id, NULL
		FROM editor_assets a
		LEFT JOIN workspaces cw ON cw.id=a.workspace_id
		LEFT JOIN item_banks cb ON cb.id=a.item_bank_id
		WHERE a.user_id=$1 AND a.status='ready' AND a.trashed_at IS NULL AND a.purpose='cover' AND a.material_id IS NULL`
}

// ListItems pages through the Files page's list: what the caller pays for,
// or with All also what its workspaces hold, newest first by default.
func (s *Store) ListItems(ctx context.Context, userID string, f ItemListFilter) (ItemPage, error) {
	sort, ok := itemListSorts[f.Sort]
	if !ok {
		sort = itemListSorts["added"]
	}
	if f.Limit <= 0 || f.Limit > listPageMax {
		f.Limit = listPageMax
	}
	args := []any{userID}
	where := ` WHERE true`
	if len(f.Kinds) > 0 {
		args = append(args, f.Kinds)
		where += fmt.Sprintf(` AND u.kind = ANY($%d)`, len(args))
	}
	if len(f.WorkspaceIDs) > 0 {
		args = append(args, f.WorkspaceIDs)
		where += fmt.Sprintf(` AND u.workspace_id = ANY($%d)`, len(args))
	}
	if f.Query != "" {
		args = append(args, f.Query)
		where += fmt.Sprintf(` AND strpos(u.name, lower($%d)) > 0`, len(args))
	}
	if f.TopicID != "" {
		args = append(args, f.TopicID)
		where += fmt.Sprintf(` AND u.topic_id = $%d`, len(args))
	}
	if len(f.Locations) > 0 {
		preds := make([]string, 0, len(f.Locations))
		for _, location := range f.Locations {
			pred, ok := itemLocations[location]
			if !ok {
				return ItemPage{}, fmt.Errorf("unknown item location %q", location)
			}
			preds = append(preds, pred)
		}
		where += ` AND (` + strings.Join(preds, " OR ") + `)`
	}
	clause, cursorArgs, err := cursorClause(sort, "u.key", f.Ascending, f.Cursor, len(args)+1)
	if err != nil {
		return ItemPage{}, err
	}
	where += clause
	args = append(args, cursorArgs...)
	args = append(args, f.Limit+1)
	// Project only the active sort value so PostgreSQL can skip unused
	// expressions such as the access-checked workspace name.
	rows, err := s.pool.Query(ctx, `SELECT u.type, u.id, u.key, `+sort.column+`, u.kind
		FROM (`+itemUnionSQL(f.All, f.Canvases)+`) u`+where+
		orderClause(sort, "u.key", f.Ascending)+fmt.Sprintf(` LIMIT $%d`, len(args)), args...)
	if err != nil {
		return ItemPage{}, err
	}
	type picked struct {
		typ      ItemType
		id, kind string
	}
	var page []picked
	var key, text string
	var at time.Time
	var size int64
	var primary any = &text
	switch sort.kind {
	case "time":
		primary = &at
	case "int":
		primary = &size
	}
	out := ItemPage{Items: []Item{}}
	for rows.Next() {
		// The extra row signals another page. Keep the last returned row's key.
		if len(page) == f.Limit {
			out.NextCursor = encodeListCursor(cursorPrimary(sort, at, text, size), key)
			break
		}
		var p picked
		if err := rows.Scan(&p.typ, &p.id, &key, primary, &p.kind); err != nil {
			rows.Close()
			return ItemPage{}, err
		}
		page = append(page, p)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return ItemPage{}, err
	}

	ids := map[ItemType][]string{}
	var canvasIDs []string
	for _, p := range page {
		if p.typ == ItemMaterial && p.kind == string(MaterialCanvas) {
			canvasIDs = append(canvasIDs, p.id)
			continue
		}
		ids[p.typ] = append(ids[p.typ], p.id)
	}
	files := map[string]*File{}
	if len(ids[ItemFile]) > 0 {
		res, err := s.ListOwnedFiles(ctx, userID, FileListFilter{IDs: ids[ItemFile], All: f.All, Limit: len(ids[ItemFile])})
		if err != nil {
			return ItemPage{}, err
		}
		for i := range res.Items {
			files[res.Items[i].ID] = &res.Items[i]
		}
	}
	submissions := map[string]*SubmittedPaper{}
	if len(ids[ItemSubmission]) > 0 {
		res, err := s.SubmittedPapers(ctx, userID, ids[ItemSubmission])
		if err != nil {
			return ItemPage{}, err
		}
		for i := range res {
			submissions[res[i].ID] = &res[i]
		}
	}
	materials := map[string]*MaterialListItem{}
	if len(ids[ItemMaterial]) > 0 {
		res, err := s.ListOwnedMaterials(ctx, userID, MaterialListFilter{
			IDs: ids[ItemMaterial], Kinds: itemMaterialKinds, All: f.All, Limit: len(ids[ItemMaterial]),
		})
		if err != nil {
			return ItemPage{}, err
		}
		for i := range res.Items {
			materials[res.Items[i].ID] = &res.Items[i]
		}
	}
	if len(canvasIDs) > 0 {
		if err := s.canvasItems(ctx, userID, canvasIDs, materials); err != nil {
			return ItemPage{}, err
		}
	}
	embeds := map[string]*EditorAssetItem{}
	if len(ids[ItemEmbed]) > 0 {
		res, err := s.ListEditorAssets(ctx, userID, EditorAssetFilter{IDs: ids[ItemEmbed], Limit: len(ids[ItemEmbed])})
		if err != nil {
			return ItemPage{}, err
		}
		for i := range res.Items {
			embeds[res.Items[i].ID] = &res.Items[i]
		}
	}
	// A row gone between the two reads (deleted, trashed) is skipped.
	for _, p := range page {
		item := Item{Type: p.typ}
		switch p.typ {
		case ItemFile:
			item.File = files[p.id]
		case ItemSubmission:
			item.Submission = submissions[p.id]
		case ItemMaterial:
			item.Material = materials[p.id]
		case ItemEmbed:
			item.Embed = embeds[p.id]
		}
		if item.File != nil || item.Submission != nil || item.Material != nil || item.Embed != nil {
			out.Items = append(out.Items, item)
		}
	}
	return out, nil
}

// canvasItems reads the canvases ListItems picked as material rows into out:
// the workspace a canvas sits in is the one it was drawn in.
func (s *Store) canvasItems(ctx context.Context, userID string, ids []string, out map[string]*MaterialListItem) error {
	rows, err := s.pool.Query(ctx, `SELECT m.id, m.title, COALESCE(m.canvas_workspace_id, ''),
			`+workspaceNameSQL("m.canvas_workspace_id", "COALESCE(cw.name, '')")+`,
			m.privacy, m.created_at, m.updated_at, m.size_bytes, m.owner_user_id=$1
		FROM materials m LEFT JOIN workspaces cw ON cw.id=m.canvas_workspace_id
		WHERE m.id = ANY($2) AND m.kind='canvas' AND m.trashed_at IS NULL`, userID, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		item := MaterialListItem{Kind: MaterialCanvas}
		if err := rows.Scan(&item.ID, &item.Title, &item.WorkspaceID, &item.WorkspaceName,
			&item.Privacy, &item.CreatedAt, &item.UpdatedAt, &item.SizeBytes, &item.IsOwner); err != nil {
			return err
		}
		out[item.ID] = &item
	}
	return rows.Err()
}
