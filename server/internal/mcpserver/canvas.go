package mcpserver

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Canvas over MCP (todo-canvas-mcp.md §6.5): fetch reads a canvas's board as
// records, and edit_canvas and create_canvas write it, each through the
// canvas's own app routes as the user (GET /api/canvases/{id}, …/records,
// POST …/edit, POST /api/canvases), so the canvas's rules decide: private to
// its creator until shared with its workspace, then by the members' roles. A
// canvas's activity names its workspace only once it is shared there: before
// that it is its creator's alone.

// canvasInfo is GET /api/canvases/{id} as the canvas tools read it.
type canvasInfo struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	WorkspaceID  string `json:"workspaceId"`
	Shared       bool   `json:"shared"`
	Capabilities struct {
		CanEditContent bool `json:"canEditContent"`
	} `json:"capabilities"`
	Trash *store.Trashed `json:"trash"`
}

// place is the workspace a canvas's activity names: its own once shared.
func (i canvasInfo) place() string {
	if i.Shared {
		return i.WorkspaceID
	}
	return ""
}

func canvasItem(id string) store.MCPItem {
	return store.MCPItem{Kind: store.MCPItemMaterial, ID: id}
}

// canvasURL is where the app opens a canvas: its workspace's Canvas tab, or
// the user's Canvas page for one outside workspaces.
func (t *tools) canvasURL(workspaceID, id string) string {
	base := strings.TrimRight(t.appURL, "/")
	if workspaceID != "" {
		return base + "/workspaces/" + url.PathEscape(workspaceID) + "?view=canvas&c=" + url.QueryEscape(id)
	}
	return base + "/canvas?c=" + url.QueryEscape(id)
}

// isCanvas reports whether id names a canvas, which fetch reads through the
// canvas's routes rather than the retrieval service. It admits nothing: the
// routes do.
func (t *tools) isCanvas(ctx context.Context, id string) (bool, error) {
	place, err := t.store.MCPItemPlace(ctx, canvasItem(id))
	if errors.Is(err, store.ErrNotFound) {
		return false, nil
	}
	return place.Kind == string(store.MaterialCanvas), err
}

// canvas reads a canvas the user holds; one in the trash is refused.
func (t *tools) canvas(ctx context.Context, c *call, id string) (canvasInfo, error) {
	var info canvasInfo
	if err := t.get(ctx, c, pathOf("canvases", id), nil, &info); err != nil {
		return info, err
	}
	if info.Trash != nil {
		return info, refusal("This canvas is in the trash: restore_item brings it back first.")
	}
	return info, nil
}

// fetchCanvas reads a canvas's board as records (§6.2), a page at a time, or
// with block one record whole (canvasRecord).
func (t *tools) fetchCanvas(ctx context.Context, c *call, id, block, cursor string, preview *previewRequest, check bool) (any, error) {
	info, err := t.canvas(ctx, c, id)
	if err != nil {
		return nil, err
	}
	var out fetchOut
	if preview != nil {
		out, err = t.previewCanvas(ctx, c, info.ID, *preview)
	} else if block != "" {
		out, err = t.canvasRecord(ctx, c, info.ID, block, cursor)
	} else {
		out, err = t.canvasPage(ctx, c, info.ID, cursor, check)
	}
	if err != nil {
		return nil, err
	}
	out.ID, out.Title, out.URL, out.Kind = info.ID, info.Title, t.canvasURL(info.WorkspaceID, info.ID), string(store.MaterialCanvas)
	out.Metadata["workspace_id"], out.Metadata["shared"] = info.WorkspaceID, info.Shared
	out.Metadata["can_edit"] = info.Capabilities.CanEditContent
	if err := t.authored(ctx, c, agenttools.KindMaterial, info.ID, out.Metadata); err != nil {
		return nil, err
	}
	c.touch(info.place(), canvasItem(info.ID))
	return out, nil
}

// canvasPage is a page of a canvas's records in z-order: the collaboration
// server pages them at pageRoom bytes of record JSON and cuts a record over
// a page alone to its id, type, seen and box (block_id reads it whole). The
// cursor is the next page's first record by its place in z-order, so a
// record added or removed between pages can shift the rest (each page names
// the board's version).
func (t *tools) canvasPage(ctx context.Context, c *call, id, cursor string, check bool) (fetchOut, error) {
	from := 0
	if cursor != "" {
		n, err := strconv.Atoi(cursor)
		if err != nil || n < 0 || strconv.Itoa(n) != cursor {
			return fetchOut{}, refusal("The cursor is not one this read gave.")
		}
		from = n
	}
	var board store.CanvasBoard
	query := url.Values{"from": {strconv.Itoa(from)}, "budget": {strconv.Itoa(pageRoom)}}
	if err := t.get(ctx, c, pathOf("canvases", id, "records"), query, &board); err != nil {
		return fetchOut{}, err
	}
	// Collab counts the records' JSON as it is, and the page's text escapes
	// it again: a page heavy in quotes may run over, so its last records go
	// to the next page, and a record alone over is cut as collab cuts one.
	records, next := board.Records, board.Next
	for len(records) > 1 && textSize(records) > pageRoom {
		records = records[:len(records)-1]
		at := from + len(records)
		next = &at
	}
	if len(records) == 1 && textSize(records) > pageRoom {
		records = []json.RawMessage{cutRecord(records[0])}
	}
	out := fetchOut{Text: compact(records), Metadata: map[string]any{
		"format": "records", "version": board.Version, "bounds": board.Bounds, "count": board.Count,
	}}
	if check {
		out.Metadata["checks"] = drawingChecks(records)
	}
	if next != nil {
		out.NextCursor = strconv.Itoa(*next)
	}
	return out, nil
}

// cutRecord is a record's id, type, seen and box, marked cut, as the
// collaboration server cuts one too large for a page.
func cutRecord(record json.RawMessage) json.RawMessage {
	var full map[string]json.RawMessage
	if json.Unmarshal(record, &full) != nil {
		return record
	}
	cut := map[string]json.RawMessage{"cut": json.RawMessage("true")}
	for _, key := range []string{"id", "type", "seen", "x", "y", "w", "h"} {
		if value, ok := full[key]; ok {
			cut[key] = value
		}
	}
	raw, _ := json.Marshal(cut)
	return raw
}

// canvasRecord is one record of a canvas whole, its JSON a page at a time, as
// fetch reads a note's block (the retrieval service's _fetch_block). The
// cursor is <offset>.<mark>: where in the record's JSON the page starts, and
// that JSON's mark, so a record someone changed between pages is refused
// rather than joined from two versions.
func (t *tools) canvasRecord(ctx context.Context, c *call, id, record, cursor string) (fetchOut, error) {
	var board store.CanvasBoard
	err := t.get(ctx, c, pathOf("canvases", id, "records"), url.Values{"record": {record}}, &board)
	var route *routeErr
	if errors.As(err, &route) && route.status == http.StatusConflict && route.code == "not_found" {
		return fetchOut{}, refusal("The canvas has no record " + record + ": fetch it for its record ids.")
	}
	if err != nil {
		return fetchOut{}, err
	}
	if len(board.Records) != 1 {
		return fetchOut{}, fmt.Errorf("canvas record read answered %d records", len(board.Records))
	}
	return recordPage(board.Records[0], record, board.Version, cursor)
}

// recordPage is a page of one record's JSON from cursor (canvasRecord).
func recordPage(whole json.RawMessage, record, version, cursor string) (fetchOut, error) {
	text := compact(whole)
	mark := textMark(text)
	start := 0
	if cursor != "" {
		at, given, _ := strings.Cut(cursor, ".")
		n, err := strconv.Atoi(at)
		if err != nil || n < 0 || strconv.Itoa(n) != at || given == "" {
			return fetchOut{}, refusal("The cursor is not one this read gave.")
		}
		if given != mark {
			return fetchOut{}, refusal("The record changed since the last page: read it again without a cursor.")
		}
		if n >= len(text) || !utf8.RuneStart(text[n]) {
			return fetchOut{}, refusal("The cursor is past the record's end.")
		}
		start = n
	}
	page := text[start:]
	for n := escapedSize(page); n > pageRoom; n = escapedSize(page) {
		page = cut(page, len(page)*pageRoom/n*9/10)
	}
	out := fetchOut{Text: page, Metadata: map[string]any{"format": "records", "block_id": record, "version": version}}
	if end := start + len(page); end < len(text) {
		out.NextCursor = fmt.Sprintf("%d.%s", end, mark)
	}
	return out, nil
}

// textMark is a short hash of a record's JSON, so a later page knows it is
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

type editCanvasIn struct {
	FileID string           `json:"file_id"`
	Ops    []map[string]any `json:"ops"`
}

// aim is the canvas, in no workspace: whether it is shared is unknown once
// the call failed.
func (in editCanvasIn) aim(context.Context, Store) store.MCPWrite {
	return store.MCPWrite{Item: canvasItem(in.FileID)}
}

type createCanvasIn struct {
	Title       string           `json:"title"`
	WorkspaceID string           `json:"workspace_id"`
	Ops         []map[string]any `json:"ops,omitempty"`
}

// canvasOut is what edit_canvas and create_canvas answer: the canvas, and what
// the ops wrote. The canvas viewer reads file_id, title and url from it.
type canvasOut struct {
	FileID      string                  `json:"file_id"`
	Title       string                  `json:"title"`
	URL         string                  `json:"url"`
	WorkspaceID string                  `json:"workspace_id,omitempty" jsonschema:"The workspace it was drawn in; absent outside workspaces"`
	Created     bool                    `json:"created,omitempty"`
	Version     string                  `json:"version,omitempty" jsonschema:"The board's version after the ops"`
	Records     []store.CanvasRecordRef `json:"records,omitempty" jsonschema:"Each record the ops added or changed, with its id, type and new seen"`
	Removed     []string                `json:"removed,omitempty" jsonschema:"The ids the ops removed"`
}

func (t *tools) canvasOut(info canvasInfo) canvasOut {
	return canvasOut{FileID: info.ID, Title: info.Title, URL: t.canvasURL(info.WorkspaceID, info.ID), WorkspaceID: info.WorkspaceID}
}

type viewCanvasIn struct {
	FileID string `json:"file_id"`
}

// viewCanvasOut is view_canvas's answer, a note: the board goes to the page
// in the result's _meta (bind).
type viewCanvasOut struct {
	Note string `json:"note"`
}

// viewCanvasData is what the page draws: the board's whole Yjs state, a
// base64 V1 update, and the canvas's title.
type viewCanvasData struct {
	State string `json:"state"`
	Title string `json:"title"`
}

// viewCanvas is the canvas viewer's read (§6.6): the board's whole saved
// state, through the canvas's records route as the user, for the page alone.
// The page, not the agent, reads it, so it logs no read.
func (t *tools) viewCanvas(ctx context.Context, c *call, in viewCanvasIn) (viewCanvasOut, error) {
	info, err := t.canvas(ctx, c, in.FileID)
	if err != nil {
		return viewCanvasOut{}, err
	}
	var board store.CanvasBoard
	if err := t.get(ctx, c, pathOf("canvases", info.ID, "records"), url.Values{"state": {"true"}}, &board); err != nil {
		return viewCanvasOut{}, err
	}
	c.viewer = viewCanvasData{State: board.State, Title: info.Title}
	return viewCanvasOut{Note: "The canvas viewer draws this canvas; fetch reads its records."}, nil
}

// editCanvas applies ops to a canvas the user edits (POST
// /api/canvases/{id}/edit): the route checks the cards and images they write
// and the collaboration server applies them through the room, all or none.
// The call id keys the edit, so the same call landing twice applies it once.
func (t *tools) editCanvas(ctx context.Context, c *call, in editCanvasIn) (canvasOut, error) {
	info, err := t.canvas(ctx, c, in.FileID)
	if err != nil {
		return canvasOut{}, err
	}
	out := t.canvasOut(info)
	if err := t.drawCanvas(ctx, c, info.ID, in.Ops, &out); err != nil {
		return canvasOut{}, err
	}
	c.wrote("edit_canvas", info.place(), canvasItem(info.ID))
	return out, nil
}

// createCanvas makes a canvas (POST /api/canvases), private to the user, then
// validates initial records before creation. A later write can still fail,
// in which case the refusal names the new canvas.
func (t *tools) createCanvas(ctx context.Context, c *call, in createCanvasIn) (canvasOut, error) {
	body := map[string]any{"title": in.Title}
	switch in.WorkspaceID {
	case "":
		return canvasOut{}, refusal(`workspace_id is a workspace id, or "none" for a canvas outside workspaces`)
	case "none":
	default:
		body["workspaceId"] = in.WorkspaceID
	}
	if len(in.Ops) > 0 {
		var checked struct {
			Valid bool `json:"valid"`
		}
		check := map[string]any{"ops": in.Ops}
		if in.WorkspaceID != "none" {
			check["workspaceId"] = in.WorkspaceID
		}
		if err := t.send(ctx, c, http.MethodPost, "/api/canvases/check", nil, check, &checked); err != nil {
			return canvasOut{}, canvasRefusal(err)
		}
		if !checked.Valid {
			return canvasOut{}, refusal("could not validate the initial records")
		}
	}
	var info canvasInfo
	if err := t.send(ctx, c, http.MethodPost, "/api/canvases", nil, body, &info); err != nil {
		return canvasOut{}, err
	}
	c.wrote("create_canvas", "", canvasItem(info.ID))
	out := t.canvasOut(info)
	out.Created = true
	if len(in.Ops) == 0 {
		return out, nil
	}
	if err := t.drawCanvas(ctx, c, info.ID, in.Ops, &out); err != nil {
		made := fmt.Sprintf("The canvas %s (%s) was made, ", info.ID, out.URL)
		if refused(err) {
			return canvasOut{}, refusal(made + "but its ops were refused, so it is empty: " + err.Error())
		}
		return canvasOut{}, refusal(made + "but drawing its ops failed and may not have landed: fetch it to see, " +
			"then send what is missing with edit_canvas.")
	}
	return out, nil
}

// drawCanvas sends ops to the canvas's edit route under the call's id and
// adds what they wrote to out.
func (t *tools) drawCanvas(ctx context.Context, c *call, id string, ops []map[string]any, out *canvasOut) error {
	var edit store.CanvasBoardEdit
	err := t.send(ctx, c, http.MethodPost, pathOf("canvases", id, "edit"), nil,
		map[string]any{"requestId": c.callID, "ops": ops}, &edit)
	if err != nil {
		return canvasRefusal(err)
	}
	out.Version, out.Records, out.Removed = edit.Version, edit.Records, edit.Removed
	return nil
}

// canvasRefusal words a refused edit for the agent: the collaboration
// server's code and message, and for a stale seen the records as they are
// now (details), so the agent can send the ops again without another fetch.
func canvasRefusal(err error) error {
	var route *routeErr
	if !errors.As(err, &route) || route.status != http.StatusConflict {
		return err
	}
	text := route.code + ": " + route.detail
	if len(route.details) > 0 && string(route.details) != "null" {
		now := compact(route.details)
		if len(now) > pageRoom {
			now = cut(now, pageRoom) + " … (cut: fetch reads the canvas)"
		}
		text += "\nAs they are now: " + now
	}
	return refusal(text)
}
