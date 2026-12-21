package mcpserver

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// fetchOut is fetch's result in ChatGPT's fetch shape (id, title, text, url,
// metadata) with the item's kind and the cursor of the rest. The content
// read in the retrieval service answers the same keys; text holds JSON where
// the item is data.
type fetchOut struct {
	ID         string         `json:"id"`
	Title      string         `json:"title"`
	URL        string         `json:"url"`
	Kind       string         `json:"kind"`
	Text       string         `json:"text"`
	Metadata   map[string]any `json:"metadata"`
	NextCursor string         `json:"next_cursor,omitempty"`
}

// pageRoom is what a fetch page's text holds, counted as escaped in the
// result's JSON (textSize), under the result budget with room for the rest of
// the result: the retrieval service's TEXT_BUDGET.
const pageRoom = 36_000

// fetch reads one item (§5 row 4): its content in the retrieval service, or
// through the app's own routes its Plate JSON or an HTML block's source (GET
// /api/materials/{id}), a note's comment threads (part comments, …/discussions,
// which lists them to the note's owner and editors, D9), the user's own marks
// on a PDF (part annotations, GET /api/files/{id}/annotations), a canvas's
// board as records (fetchCanvas), or a question canvas's (fetchQuestionBoard)
// or a member's drawing's (fetchDrawing) with its picture.
func (t *tools) fetch(entry agenttools.MCPEntry) handler[map[string]any, any] {
	return func(ctx context.Context, c *call, args map[string]any) (any, error) {
		id, _ := args["id"].(string)
		format, _ := args["format"].(string)
		part, _ := args["part"].(string)
		cursor, _ := args["cursor"].(string)
		block, _ := args["block_id"].(string)
		if format == "html" && block == "" {
			return nil, refusal("format html needs the block_id of an html_embed in a note")
		}
		if format == "plate" && part != "" && part != "content" {
			return nil, refusal("format plate goes with part content only")
		}
		if block != "" && (format == "plate" || part != "" && part != "content") {
			return nil, refusal("block_id needs part content and format blocks or html")
		}
		if err := t.heldBack(ctx, c, id); err != nil {
			return nil, err
		}
		if check, _ := args["check_drawing"].(bool); check {
			if _, preview := args["preview"]; preview || part != "" || block != "" || format != "" {
				return nil, refusal("check_drawing takes a canvas id and optionally cursor")
			}
			return t.fetchCanvas(ctx, c, id, "", cursor, nil, true)
		}
		delete(args, "check_drawing")
		if raw, ok := args["preview"]; ok {
			if block != "" || cursor != "" || format != "" || part != "" {
				return nil, refusal("preview takes only the canvas id and the top left corner")
			}
			box, _ := raw.(map[string]any)
			x, xok := box["x"].(float64)
			y, yok := box["y"].(float64)
			if !xok || !yok || float64(int64(x)) != x || float64(int64(y)) != y {
				return nil, refusal("preview needs integer x and y coordinates")
			}
			small, _ := box["small"].(bool)
			at := previewRequest{at: [2]int64{int64(x), int64(y)}, small: small}
			return t.fetchCanvas(ctx, c, id, "", "", &at, false)
		}
		switch {
		case part == "comments":
			return t.fetchComments(ctx, c, id, cursor)
		case part == "annotations":
			return t.fetchAnnotations(ctx, c, id, cursor)
		case format == "plate" || format == "html":
			return t.fetchMaterialSource(ctx, c, id, block, cursor)
		}
		// A drawn canvas, a question canvas's board or a member's drawing,
		// reads as its records with its picture (drawn.go).
		if drawingID := strings.HasPrefix(id, drawingPrefix); drawingID || strings.HasPrefix(id, "asset_") {
			if (format != "" && format != "blocks") || (part != "" && part != "content") {
				return nil, refusal("a drawn canvas reads as records, without format or part")
			}
			if drawingID {
				return t.fetchDrawing(ctx, c, id, block, cursor)
			}
			return t.fetchQuestionBoard(ctx, c, id, block, cursor)
		}
		// A canvas reads through its own routes (canvas.go), a page of its
		// records or with block_id one record.
		canvas, err := t.isCanvas(ctx, id)
		if err != nil {
			return nil, err
		}
		if canvas {
			return t.fetchCanvas(ctx, c, id, block, cursor, nil, false)
		}
		return t.callPipeline(ctx, c, entry, args)
	}
}

// itemURL is where the app opens an item: kind files or materials.
func (t *tools) itemURL(kind, id string) string {
	return strings.TrimRight(t.appURL, "/") + pathOf(kind, id)[len("/api"):]
}

// material reads GET /api/materials/{id}: the route projects a live room
// first and strips a quiz's keys for everyone.
func (t *tools) material(ctx context.Context, c *call, id string) (apimodel.Material, error) {
	var m apimodel.Material
	if err := t.get(ctx, c, pathOf("materials", id), nil, &m); err != nil {
		return m, err
	}
	if m.Kind == "canvas" {
		return m, refusal("A canvas has no Plate JSON or comments: fetch reads its records without format or part.")
	}
	return m, nil
}

// A Plate read and a single HTML source read use the app's normal material
// permissions, live projection and activity log.
func (t *tools) fetchMaterialSource(ctx context.Context, c *call, id, block, cursor string) (any, error) {
	m, err := t.material(ctx, c, id)
	if err != nil {
		return nil, err
	}
	out, err := materialSourcePage(m, block, cursor)
	if err != nil {
		return nil, err
	}
	out.ID, out.Title, out.Kind, out.URL = m.ID, m.Title, string(m.Kind), t.itemURL("materials", m.ID)
	out.Metadata["workspace_id"], out.Metadata["workspace_name"] = m.WorkspaceID, m.WorkspaceName
	if err := t.authored(ctx, c, agenttools.KindMaterial, m.ID, out.Metadata); err != nil {
		return nil, err
	}
	c.touch(m.WorkspaceID, store.MCPItem{Kind: store.MCPItemMaterial, ID: m.ID})
	return out, nil
}

func materialSourcePage(m apimodel.Material, block, cursor string) (fetchOut, error) {
	if block != "" {
		for _, node := range m.Content.Value {
			if m.Kind != "note" || node["id"] != block || node["type"] != materialdoc.HTMLEmbedType {
				continue
			}
			source, _ := node["html"].(string)
			out, err := textPage(source, "embed", cursor)
			if err != nil {
				return fetchOut{}, err
			}
			out.Metadata = map[string]any{"format": "html", "block_id": block}
			return out, nil
		}
		return fetchOut{}, refusal("Use format html with a note and the block_id of one of its HTML embeds.")
	}
	fitted := make([]map[string]any, len(m.Content.Value))
	for i, node := range m.Content.Value {
		fitted[i] = fitNode(node)
	}
	nodes, next, err := pageRows(fitted, cursor, pageRoom, textSize)
	if err != nil {
		return fetchOut{}, err
	}
	return fetchOut{Text: compact(nodes), NextCursor: next, Metadata: map[string]any{
		"format": "plate", "schema_version": m.Content.SchemaVersion, "nodes": len(m.Content.Value),
	}}, nil
}

// Split one oversized record or HTML snippet without cutting a UTF-8
// character or joining parts of two versions.
func textPage(text, what, cursor string) (fetchOut, error) {
	mark := textMark(text)
	start := 0
	if cursor != "" {
		at, given, _ := strings.Cut(cursor, ".")
		n, err := strconv.Atoi(at)
		if err != nil || n < 0 || strconv.Itoa(n) != at || given == "" {
			return fetchOut{}, refusal("The cursor is not one this read gave.")
		}
		if given != mark {
			return fetchOut{}, refusal("The " + what + " changed since the last page: read it again without a cursor.")
		}
		if n >= len(text) || !utf8.RuneStart(text[n]) {
			return fetchOut{}, refusal("The cursor is past the " + what + "'s end.")
		}
		start = n
	}
	page := text[start:]
	for n := escapedSize(page); n > pageRoom; n = escapedSize(page) {
		page = cut(page, len(page)*pageRoom/n*9/10)
	}
	out := fetchOut{Text: page}
	if end := start + len(page); end < len(text) {
		out.NextCursor = fmt.Sprintf("%d.%s", end, mark)
	}
	return out, nil
}

// textMark is a short hash of the content, so a later page knows it is
// the same (the retrieval service's _mark).
func textMark(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])[:12]
}

// escapedSize is the length of s inside a result's JSON, as a string.
func escapedSize(s string) int {
	raw, _ := json.Marshal(s)
	return len(raw) - 2
}

// authored adds who wrote or uploaded an item, and whether that is the
// caller, to a fetch's metadata, so the client can tell other people's text
// from its user's (§8).
func (t *tools) authored(ctx context.Context, c *call, kind agenttools.ResourceKind, id string, metadata map[string]any) error {
	author, err := t.store.ItemAuthor(ctx, kind, id, c.userID)
	if err != nil {
		return err
	}
	metadata["by_you"] = author.ID != "" && author.ID == c.userID
	if author.ID != "" {
		metadata["author"] = author
	}
	return nil
}

// thread is one comment thread as fetch shows it, with the block it is
// anchored to as plain text.
type thread struct {
	ID string `json:"id"`
	// Cut: the thread alone overflows a result, so its anchored block's text
	// and its last comments were left out.
	Cut       bool         `json:"cut,omitempty"`
	BlockID   string       `json:"block_id,omitempty"`
	BlockText string       `json:"block_text,omitempty"`
	Quote     string       `json:"quote,omitempty"`
	Author    store.Author `json:"author"`
	ByYou     bool         `json:"by_you"`
	CreatedAt time.Time    `json:"created_at"`
	Comments  []comment    `json:"comments"`
}

type comment struct {
	ID        string       `json:"id"`
	Author    store.Author `json:"author"`
	ByYou     bool         `json:"by_you"`
	Text      string       `json:"text"`
	Edited    bool         `json:"edited,omitempty"`
	CreatedAt time.Time    `json:"created_at"`
}

func (t *tools) fetchComments(ctx context.Context, c *call, id, cursor string) (any, error) {
	var discussions []store.Discussion
	if err := t.get(ctx, c, pathOf("materials", id, "discussions"), nil, &discussions); err != nil {
		if forbidden(err) {
			return nil, refusal("Only the note's owner and editors read its comments, as in the app.")
		}
		return nil, err
	}
	m, err := t.material(ctx, c, id)
	if err != nil {
		return nil, err
	}
	threads := make([]thread, 0, len(discussions))
	for _, d := range discussions {
		th := thread{ID: d.ID, Quote: d.AnchorQuote, Author: store.Author{ID: d.CreatedBy, Name: d.AuthorName},
			ByYou: d.CreatedBy == c.userID, CreatedAt: d.CreatedAt, Comments: []comment{}}
		if d.BlockID != nil {
			th.BlockID = *d.BlockID
			if node := findNode(m.Content.Value, th.BlockID); node != nil {
				th.BlockText = nodeText(node)
			}
		}
		for _, cm := range d.Comments {
			if !cm.IsDeleted {
				th.Comments = append(th.Comments, comment{
					ID: cm.ID, Author: store.Author{ID: cm.UserID, Name: cm.AuthorName}, ByYou: cm.UserID == c.userID,
					Text: cm.Text, Edited: cm.IsEdited, CreatedAt: cm.CreatedAt,
				})
			}
		}
		threads = append(threads, fitThread(th))
	}
	page, next, err := pageRows(threads, cursor, pageRoom, textSize)
	if err != nil {
		return nil, err
	}
	metadata := map[string]any{
		"part": "comments", "threads": len(threads), "workspace_id": m.WorkspaceID, "workspace_name": m.WorkspaceName,
	}
	if err := t.authored(ctx, c, agenttools.KindMaterial, m.ID, metadata); err != nil {
		return nil, err
	}
	c.touch(m.WorkspaceID, store.MCPItem{Kind: store.MCPItemMaterial, ID: m.ID})
	return fetchOut{
		ID: m.ID, Title: m.Title, URL: t.itemURL("materials", m.ID), Kind: string(m.Kind), Text: compact(page),
		Metadata: metadata, NextCursor: next,
	}, nil
}

func (t *tools) fetchAnnotations(ctx context.Context, c *call, id, cursor string) (any, error) {
	var file store.File
	if err := t.get(ctx, c, pathOf("files", id), nil, &file); err != nil {
		return nil, err
	}
	var list store.PDFAnnotationList
	if err := t.get(ctx, c, pathOf("files", id, "annotations"), nil, &list); err != nil {
		return nil, err
	}
	page, next, err := pageRows(list.Marks, cursor, pageRoom, textSize)
	if err != nil {
		return nil, err
	}
	metadata := map[string]any{
		"part": "annotations", "marks": len(list.Marks), "shared": list.Shared, "workspace_id": file.WorkspaceID,
	}
	if err := t.authored(ctx, c, agenttools.KindSourceFile, file.ID, metadata); err != nil {
		return nil, err
	}
	c.touch(file.WorkspaceID, store.MCPItem{Kind: store.MCPItemFile, ID: file.ID})
	return fetchOut{
		ID: file.ID, Title: file.Name, URL: t.itemURL("files", file.ID), Kind: string(file.Kind), Text: compact(page),
		Metadata: metadata, NextCursor: next,
	}, nil
}

// fitNode is node whole, or when it alone overflows a page (a large table),
// its id and type with as much of its text as fits, marked cut: the rest of
// the note still reads, and fetch's blocks read the node's text in full.
func fitNode(node map[string]any) map[string]any {
	if textSize(node) <= pageRoom {
		return node
	}
	text := nodeText(node)
	stub := map[string]any{"id": node["id"], "type": node["type"], "cut": true, "text": text}
	for n := len(text); textSize(stub) > pageRoom; {
		n = n * pageRoom / textSize(stub) * 9 / 10
		stub["text"] = cut(text, n)
	}
	return stub
}

// fitThread is th whole, or when it alone overflows a page, without its
// anchored block's text and with the comments that fit, marked cut.
func fitThread(th thread) thread {
	if textSize(th) <= pageRoom {
		return th
	}
	th.Cut, th.BlockText = true, ""
	for len(th.Comments) > 0 && textSize(th) > pageRoom {
		th.Comments = th.Comments[:len(th.Comments)-1]
	}
	return th
}

// findNode is the Plate node with this id, at any depth.
func findNode(nodes []map[string]any, id string) map[string]any {
	for _, node := range nodes {
		if node["id"] == id {
			return node
		}
		if found := findNode(children(node), id); found != nil {
			return found
		}
	}
	return nil
}

func children(node map[string]any) []map[string]any {
	raw, _ := node["children"].([]any)
	out := make([]map[string]any, 0, len(raw))
	for _, child := range raw {
		if child, ok := child.(map[string]any); ok {
			out = append(out, child)
		}
	}
	return out
}

// nodeText is a Plate node's text leaves run together.
func nodeText(node map[string]any) string {
	if text, ok := node["text"].(string); ok {
		return text
	}
	var b strings.Builder
	for _, child := range children(node) {
		b.WriteString(nodeText(child))
	}
	return b.String()
}

func compact(v any) string {
	raw, _ := json.Marshal(v)
	return string(raw)
}
