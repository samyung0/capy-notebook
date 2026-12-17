package mcpserver

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/boardpictures"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// canvasApp is a canvas's app routes as the canvas tools run them: a shared
// canvas of ws_1 whose board holds records, read in pages, one record or its
// state as the collaboration server reads them (reads keeps each query), an
// edit route answering edit (or refusing with refusal), and the create route.
type canvasApp struct {
	records []any
	state   string
	invalid bool
	reads   []url.Values
	edits   []map[string]any
	created []map[string]any
	edit    map[string]any
	refusal map[string]any
}

func (a *canvasApp) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/canvases/check", func(w http.ResponseWriter, r *http.Request) {
		if a.invalid {
			answer(w, 409, map[string]any{"status": 409, "detail": "ops[0].record.data.key is empty", "errors": []any{map[string]any{"message": "invalid_input"}}})
			return
		}
		answer(w, 200, map[string]bool{"valid": true})
	})
	canvas := map[string]any{"id": "cv_1", "title": "Triangles", "workspaceId": "ws_1", "shared": true,
		"capabilities": map[string]bool{"canEditContent": true}}
	mux.HandleFunc("GET /api/canvases/cv_1", func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusOK, canvas)
	})
	mux.HandleFunc("GET /api/canvases/cv_1/records", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		a.reads = append(a.reads, q)
		board := map[string]any{"version": "v1", "count": len(a.records), "bounds": map[string]any{"x": 0, "y": 0, "w": 400, "h": 300}}
		switch {
		case q.Get("state") == "true":
			answer(w, http.StatusOK, map[string]any{"version": "v1", "state": a.state})
		case q.Get("record") != "":
			for _, record := range a.records {
				if record.(map[string]any)["id"] == q.Get("record") {
					board["records"] = []any{record}
					answer(w, http.StatusOK, board)
					return
				}
			}
			answer(w, http.StatusConflict, map[string]any{"status": 409, "detail": "no record on the board",
				"errors": []any{map[string]any{"message": "not_found", "value": map[string]any{"id": q.Get("record")}}}})
		default:
			// collab's page(): records from from within budget bytes, a
			// comma each, one over the budget alone cut.
			from, _ := strconv.Atoi(q.Get("from"))
			budget, _ := strconv.Atoi(q.Get("budget"))
			page, used := []any{}, 0
			for at := from; at < len(a.records); at++ {
				record := a.records[at]
				raw, _ := json.Marshal(record)
				if len(raw) > budget {
					full := record.(map[string]any)
					record = map[string]any{"cut": true, "id": full["id"], "type": full["type"], "seen": full["seen"]}
					raw, _ = json.Marshal(record)
				}
				if len(page) > 0 && used+len(raw)+1 > budget {
					board["next"] = at
					break
				}
				used += len(raw) + 1
				page = append(page, record)
			}
			board["records"] = page
			answer(w, http.StatusOK, board)
		}
	})
	mux.HandleFunc("POST /api/canvases/{id}/edit", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		body["canvas"] = r.PathValue("id")
		a.edits = append(a.edits, body)
		if a.refusal != nil {
			answer(w, http.StatusConflict, a.refusal)
			return
		}
		answer(w, http.StatusOK, a.edit)
	})
	mux.HandleFunc("POST /api/canvases", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		a.created = append(a.created, body)
		answer(w, http.StatusCreated, map[string]any{"id": "cv_new", "title": body["title"], "workspaceId": body["workspaceId"]})
	})
	return capyauth.Middleware(capyauth.Config{})(mux)
}

// fetch reads a canvas through its own routes, not the retrieval service
// (todo-canvas-mcp.md §6.5): its records in pages the collaboration server
// cuts at 36,000 bytes, the cursor its next record, the board's version,
// bounds and count, and a read logged in its workspace once it is shared
// there. A page heavy in quotes, which the result's text escapes again, ends
// early so it still fits; a cursor it did not give is refused.
func TestFetchReadsACanvasAsRecordsInPages(t *testing.T) {
	app := &canvasApp{}
	for i := range 200 {
		app.records = append(app.records, map[string]any{"id": fmt.Sprintf("e%d", i), "type": "text", "seen": "s",
			"x": i, "y": 0, "w": 100, "h": 20, "text": strings.Repeat(`say "hi" <b> `, 20)})
	}
	pipe := &fakePipeline{err: fmt.Errorf("the retrieval service was called")}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, placeKind: "canvas"}
	session := appSession(t, st, app.handler(), pipe, fakeBlob{})

	var seen []any
	cursor := ""
	for page := 0; ; page++ {
		args := map[string]any{"id": "cv_1"}
		if cursor != "" {
			args["cursor"] = cursor
		}
		res := callTool(t, session, "fetch", args)
		var out fetchOut
		if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil {
			t.Fatalf("page %d: %s", page, resultText(res))
		}
		if escapedSize(out.Text) > pageRoom || out.Kind != "canvas" || out.Metadata["version"] != "v1" ||
			out.Metadata["count"] != float64(200) || out.URL != "/workspaces/ws_1?view=canvas&c=cv_1" {
			t.Fatalf("page %d = %d bytes, %+v", page, escapedSize(out.Text), out.Metadata)
		}
		if read := app.reads[len(app.reads)-1]; read.Get("budget") != "36000" || read.Get("from") != strconv.Itoa(len(seen)) {
			t.Fatalf("page %d asked %v", page, read)
		}
		var records []any
		if err := json.Unmarshal([]byte(out.Text), &records); err != nil {
			t.Fatal(err)
		}
		seen = append(seen, records...)
		if cursor = out.NextCursor; cursor == "" {
			break
		}
	}
	if len(seen) != 200 || len(pipe.bodies) != 0 {
		t.Fatalf("read %d records, retrieval service sent %v", len(seen), pipe.bodies)
	}
	if len(st.reads) == 0 || st.reads[0].read.WorkspaceID != "ws_1" || st.reads[0].read.Item.ID != "cv_1" {
		t.Fatalf("reads = %+v", st.reads)
	}
	if res := callTool(t, session, "fetch", map[string]any{"id": "cv_1", "cursor": "e12"}); !res.IsError ||
		resultText(res) != "The cursor is not one this read gave." {
		t.Fatalf("a foreign cursor answered %q", resultText(res))
	}
}

// A record too large for a page comes cut, and fetch with its id as block_id
// reads it whole (§6.4), its JSON a page at a time under <offset>.<mark>
// cursors; a record changed between pages, and an id the board does not
// hold, are refused.
func TestFetchReadsACanvasRecordWhole(t *testing.T) {
	note := map[string]any{"id": "n1", "type": "note", "seen": "s", "x": 0, "y": 0, "w": 300, "h": 900,
		"blocks": []any{map[string]any{"type": "paragraph", "text": strings.Repeat("Mitochondria make ATP. ", 4000)}}}
	app := &canvasApp{records: []any{note}}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, placeKind: "canvas"}
	session := appSession(t, st, app.handler(), nil, fakeBlob{})

	res := callTool(t, session, "fetch", map[string]any{"id": "cv_1"})
	var out fetchOut
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil || out.Text != `[{"cut":true,"id":"n1","seen":"s","type":"note"}]` {
		t.Fatalf("the page = %s", resultText(res))
	}

	whole := ""
	cursor := ""
	for page := 0; ; page++ {
		args := map[string]any{"id": "cv_1", "block_id": "n1"}
		if cursor != "" {
			args["cursor"] = cursor
		}
		res := callTool(t, session, "fetch", args)
		var out fetchOut
		if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil || escapedSize(out.Text) > pageRoom ||
			out.Metadata["block_id"] != "n1" {
			t.Fatalf("page %d: %s", page, resultText(res))
		}
		whole += out.Text
		if cursor = out.NextCursor; cursor == "" {
			break
		}
		if page == 0 {
			// Changed after the first page: its cursor is refused.
			app.records = []any{map[string]any{"id": "n1", "type": "note", "seen": "s2"}}
			res := callTool(t, session, "fetch", map[string]any{"id": "cv_1", "block_id": "n1", "cursor": cursor})
			if !res.IsError || !strings.HasPrefix(resultText(res), "The record changed since the last page") {
				t.Fatalf("a changed record answered %q", resultText(res))
			}
			app.records = []any{note}
		}
	}
	if want, _ := json.Marshal(note); whole != string(want) {
		t.Fatalf("the record read whole differs: %d bytes, want %d", len(whole), len(want))
	}
	res = callTool(t, session, "fetch", map[string]any{"id": "cv_1", "block_id": "n9"})
	if !res.IsError || resultText(res) != "The canvas has no record n9: fetch it for its record ids." {
		t.Fatalf("an unknown record answered %q", resultText(res))
	}
}

// edit_canvas sends its ops to the canvas's edit route under the call's id
// (§6.3): the result names what they wrote, and the write logs in the shared
// canvas's workspace. A stale seen reads collab's code with the records as
// they are now.
func TestEditCanvasSendsItsOpsUnderTheCallID(t *testing.T) {
	app := &canvasApp{edit: map[string]any{"version": "v2",
		"records": []any{map[string]any{"id": "e9", "type": "shape", "seen": "s9"}}, "removed": []any{"e1"}}}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, app.handler(), nil, fakeBlob{})
	ops := []any{map[string]any{"op": "add", "record": map[string]any{"type": "shape", "shapeType": "rect"}},
		map[string]any{"op": "remove", "id": "e1", "seen": "s1"}}

	res := callTool(t, session, "edit_canvas", map[string]any{"file_id": "cv_1", "ops": ops})
	var out canvasOut
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil {
		t.Fatal(resultText(res))
	}
	if out.Version != "v2" || len(out.Records) != 1 || out.Records[0].Seen != "s9" || len(out.Removed) != 1 ||
		out.FileID != "cv_1" || out.Title != "Triangles" || out.URL != "/workspaces/ws_1?view=canvas&c=cv_1" {
		t.Fatalf("edit_canvas = %+v", out)
	}
	sent := app.edits[0]
	if id, _ := sent["requestId"].(string); !strings.HasPrefix(id, "mcall_") || len(sent["ops"].([]any)) != 2 {
		t.Fatalf("sent %v", sent)
	}
	want := store.MCPWrite{Operation: "edit_canvas", WorkspaceID: "ws_1", Item: canvasItem("cv_1")}
	if len(st.writes) != 1 || st.writes[0].write != want || st.writes[0].outcome != "succeeded" {
		t.Fatalf("write rows = %+v", st.writes)
	}

	app.refusal = map[string]any{"status": 409, "detail": "e1 changed since it was read", "errors": []any{
		map[string]any{"message": "stale", "value": map[string]any{"records": []any{map[string]any{"id": "e1", "seen": "s2"}}}}}}
	res = callTool(t, session, "edit_canvas", map[string]any{"file_id": "cv_1", "ops": ops[1:]})
	if text := resultText(res); !res.IsError || !strings.HasPrefix(text, "stale: e1 changed since it was read\n") ||
		!strings.Contains(text, `"seen":"s2"`) {
		t.Fatalf("a stale edit answered %q", text)
	}
}

// create_canvas makes a canvas through the app's create, outside workspaces
// for "none", then draws its ops; ops refused leave the canvas made, and the
// refusal names it.
func TestCreateCanvasMakesItThenDraws(t *testing.T) {
	app := &canvasApp{edit: map[string]any{"version": "v1", "records": []any{map[string]any{"id": "e1", "type": "text", "seen": "s"}}, "removed": []any{}}}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, app.handler(), nil, fakeBlob{})
	ops := []any{map[string]any{"op": "add", "record": map[string]any{"type": "text", "text": "Hi"}}}

	res := callTool(t, session, "create_canvas", map[string]any{"title": "Mine", "workspace_id": "none", "ops": ops})
	var out canvasOut
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil {
		t.Fatal(resultText(res))
	}
	if !out.Created || out.FileID != "cv_new" || out.URL != "/canvas?c=cv_new" || len(out.Records) != 1 ||
		app.created[0]["workspaceId"] != nil || app.edits[0]["canvas"] != "cv_new" {
		t.Fatalf("create_canvas = %+v, created %v, edits %v", out, app.created, app.edits)
	}

	app.refusal = map[string]any{"status": 409, "detail": "unknown key", "errors": []any{map[string]any{"message": "invalid_input"}}}
	res = callTool(t, session, "create_canvas", map[string]any{"title": "Mine", "workspace_id": "ws_1", "ops": ops})
	if text := resultText(res); !res.IsError || !strings.Contains(text, "The canvas cv_new") ||
		!strings.Contains(text, "invalid_input: unknown key") || app.created[1]["workspaceId"] != "ws_1" {
		t.Fatalf("refused ops answered %q", text)
	}
}

// list_files asks the items list for canvases too (§6.5); the Files page does
// not.
func TestListFilesAsksForCanvases(t *testing.T) {
	var query string
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/items", func(w http.ResponseWriter, r *http.Request) {
		query = r.URL.RawQuery
		answer(w, http.StatusOK, map[string]any{"items": []any{map[string]any{"type": "material",
			"material": map[string]any{"id": "cv_1", "kind": "canvas", "title": "Triangles", "workspaceId": "ws_1"}}}})
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{})

	res := callTool(t, session, "list_files", map[string]any{"kind": []string{"canvas"}})
	var out listFilesOut
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil {
		t.Fatal(resultText(res))
	}
	if !strings.Contains(query, "canvases=true") || len(out.Items) != 1 || out.Items[0].Kind != "canvas" {
		t.Fatalf("list_files sent %q, answered %+v", query, out.Items)
	}
}

// The canvas viewer (§6.6): the server advertises MCP Apps and serves the page
// as ui://capy/canvas, edit_canvas and create_canvas name it, and view_canvas,
// for the page alone, answers the board's whole state in the result's _meta
// (capy/viewer), past the result budget, its content and structuredContent a
// one-line note, with no read logged. A client
// whose capabilities leave out MCP Apps lists neither view_canvas nor any ui
// meta, and its call to view_canvas is refused.
func TestCanvasViewer(t *testing.T) {
	app := &canvasApp{state: strings.Repeat("A", 2*resultBudget)}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{Background: inline, Config: testConfig, Store: st, App: app.handler(),
		fetch: k.fetch, Blob: fakeBlob{}}))
	t.Cleanup(srv.Close)
	caps := &mcp.ClientCapabilities{}
	caps.AddExtension(uiExtension, map[string]any{"mimeTypes": []string{appMIME}})
	session := connectWith(t, srv.URL+"/mcp", k.mcpToken(t, nil), &mcp.ClientOptions{Capabilities: caps})
	ctx := context.Background()

	ext := session.InitializeResult().Capabilities.Extensions[uiExtension]
	if !reflect.DeepEqual(ext, map[string]any{"mimeTypes": []any{appMIME}}) {
		t.Fatalf("extension = %#v", ext)
	}
	listed, err := session.ListResources(ctx, nil)
	if err != nil || len(listed.Resources) != 1 || listed.Resources[0].URI != agenttools.MCPCanvasViewer ||
		listed.Resources[0].MIMEType != appMIME {
		t.Fatalf("resources = %+v, %v", listed, err)
	}
	read, err := session.ReadResource(ctx, &mcp.ReadResourceParams{URI: agenttools.MCPCanvasViewer})
	if err != nil || len(read.Contents) != 1 || read.Contents[0].MIMEType != appMIME ||
		read.Contents[0].Text != canvasViewer || !strings.HasPrefix(canvasViewer, "<!doctype html>") {
		t.Fatalf("read = %v", err)
	}

	uiOf := func(session *mcp.ClientSession) map[string]any {
		t.Helper()
		tools, err := session.ListTools(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		ui := map[string]any{}
		for _, tool := range tools.Tools {
			ui[tool.Name] = tool.Meta["ui"]
		}
		return ui
	}
	ui := uiOf(session)
	viewer := map[string]any{"resourceUri": agenttools.MCPCanvasViewer}
	if !reflect.DeepEqual(ui["edit_canvas"], viewer) || !reflect.DeepEqual(ui["create_canvas"], viewer) ||
		!reflect.DeepEqual(ui["view_canvas"], map[string]any{"visibility": []any{"app"}}) || ui["fetch"] != nil {
		t.Fatalf("_meta.ui = %v", ui)
	}

	res := callTool(t, session, "view_canvas", map[string]any{"file_id": "cv_1"})
	board, _ := res.Meta[viewerKey].(map[string]any)
	structured, _ := json.Marshal(res.StructuredContent)
	if res.IsError || len(res.Content) != 1 || len(resultText(res)) > 200 || len(structured) > 200 ||
		!strings.Contains(string(structured), `"note"`) || board["state"] != app.state || board["title"] != "Triangles" {
		t.Fatalf("view_canvas = %v, content %v, structured %s", res.IsError, res.Content, structured)
	}
	if len(st.reads) != 0 {
		t.Fatalf("reads = %+v", st.reads)
	}

	plain := connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))
	if ui := uiOf(plain); ui["edit_canvas"] != nil || ui["create_canvas"] != nil {
		t.Fatalf("a client without MCP Apps listed _meta.ui = %v", ui)
	} else if _, listed := ui["view_canvas"]; listed {
		t.Fatal("a client without MCP Apps listed view_canvas")
	}
	res = callTool(t, plain, "view_canvas", map[string]any{"file_id": "cv_1"})
	if !res.IsError || res.StructuredContent != nil || !strings.HasPrefix(resultText(res), "view_canvas serves a viewer page") {
		t.Fatalf("a client without MCP Apps: view_canvas answered %q", resultText(res))
	}
}

func TestFetchCanvasPreviewShowsOnlyOwnedPicturesAndReportsOmissions(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, placeKind: "canvas",
		preview: store.CanvasPreview{Board: json.RawMessage(`{"blocks":{}}`), Version: "live", Area: store.CanvasArea{X: -200, Y: 40, W: 1920, H: 1200}, Images: []string{"own", "other"}, Omitted: []string{"card"}},
		assets: map[string]store.EditorAsset{
			"own":   {MaterialID: "cv_1", Status: "ready", Purpose: "image"},
			"other": {MaterialID: "cv_2", Status: "ready", Purpose: "image"},
		}, board: store.QuestionBoard{Picture: []byte("drawn")},
	}
	app := &canvasApp{}
	pictures := &fakePictures{}
	session := drawSession(t, st, app.handler(), nil, fakeBlob{}, pictures)
	args := map[string]any{"id": "cv_1", "preview": map[string]any{"x": -200, "y": 40}}
	res := callTool(t, session, "fetch", args)
	var out fetchOut
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil || len(res.Content) != 2 {
		t.Fatalf("preview: %s", resultText(res))
	}
	img := res.Content[1].(*mcp.ImageContent)
	if img.MIMEType != "image/webp" || string(img.Data) != "drawn" || out.Metadata["version"] != "live" ||
		compact(out.Metadata["omitted"]) != `["card"]` || compact(out.Metadata["missing_images"]) != `["other"]` ||
		out.Metadata["area"].(map[string]any)["x"] != float64(-200) {
		t.Fatalf("result: %+v", out)
	}
	if st.previewAt != [2]int64{-200, 40} || st.previewActor != "user_mcp" || st.previewCanvas != "cv_1" ||
		len(app.reads) != 0 || !reflect.DeepEqual(pictures.asked, []map[string]string{{"own": "own"}}) ||
		len(st.boards) != 1 || len(st.imagesSent[0]) != 1 || len(st.opsSent) != 0 || len(st.writes) != 0 {
		t.Fatalf("read %s %s %v, pictures %v", st.previewActor, st.previewCanvas, st.previewAt, pictures.asked)
	}
	args["cursor"] = "1"
	if got := callTool(t, session, "fetch", args); !got.IsError || len(st.boards) != 1 {
		t.Fatalf("preview with cursor: %s", resultText(got))
	}
}

func TestFetchCanvasPreviewListsPicturesOverTheCapAsMissing(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, placeKind: "canvas",
		preview: store.CanvasPreview{Board: json.RawMessage(`{"blocks":{}}`), Version: "live", Area: store.CanvasArea{W: 1920, H: 1200}, Images: []string{"small", "big"}, Omitted: []string{}},
		assets: map[string]store.EditorAsset{
			"small": {MaterialID: "cv_1", Status: "ready", Purpose: "image", SizeBytes: boardcatalog.PictureBytesMax},
			"big":   {MaterialID: "cv_1", Status: "ready", Purpose: "image", SizeBytes: boardcatalog.PictureBytesMax + 1},
		}, board: store.QuestionBoard{Picture: []byte("drawn")},
	}
	pictures := &fakePictures{}
	session := drawSession(t, st, (&canvasApp{}).handler(), nil, fakeBlob{}, pictures)
	res := callTool(t, session, "fetch", map[string]any{"id": "cv_1", "preview": map[string]any{"x": 0, "y": 0}})
	var out fetchOut
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil || len(res.Content) != 2 {
		t.Fatalf("preview: %s", resultText(res))
	}
	if compact(out.Metadata["missing_images"]) != `["big"]` || !reflect.DeepEqual(pictures.asked, []map[string]string{{"small": "small"}}) {
		t.Fatalf("missing %v, pictures %v", out.Metadata["missing_images"], pictures.asked)
	}
}

func TestCreateCanvasRejectsInvalidRecordsBeforeCreation(t *testing.T) {
	app := &canvasApp{invalid: true}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, app.handler(), nil, fakeBlob{})
	res := callTool(t, session, "create_canvas", map[string]any{"title": "Stats", "workspace_id": "none", "ops": []any{map[string]any{"op": "add", "record": map[string]any{"type": "statistics", "data": map[string]any{"key": ""}}}}})
	if !res.IsError || len(app.created) > 0 || len(app.edits) > 0 {
		t.Fatalf("expected preflight rejection before writes: %+v", res)
	}
}

// Pictures past the shared byte budget refuse the preview with the count
// refusal's hint: a smaller area holds fewer pictures.
func TestCanvasPreviewOverThePictureBudgetSaysMoveTheArea(t *testing.T) {
	err := previewError(&boardpictures.Refusal{Picture: "asset_9", Reason: boardcatalog.PictureOverTotal()})
	if want := "picture asset_9 " + boardcatalog.PictureOverTotal() + "; move the area"; err == nil || err.Error() != want {
		t.Fatalf("refusal = %v", err)
	}
}

func TestFetchCanvasPreviewRechecksLiveRoomAndReusesOnlyMatchingDraws(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, placeKind: "canvas",
		preview: store.CanvasPreview{Board: json.RawMessage(`{"blocks":{}}`), Version: "one"},
		board:   store.QuestionBoard{Picture: []byte("drawn")}}
	session := drawSession(t, st, (&canvasApp{}).handler(), nil, fakeBlob{}, &fakePictures{})
	box := map[string]any{"x": 0, "y": 0}
	fetch := func(want int) {
		t.Helper()
		st.previewActor = ""
		res := callTool(t, session, "fetch", map[string]any{"id": "cv_1", "preview": box})
		if res.IsError || len(res.Content) != 2 || len(st.boards) != want || st.previewActor != "user_mcp" {
			t.Fatalf("draws %d, actor %s: %s", len(st.boards), st.previewActor, resultText(res))
		}
	}
	fetch(1)
	fetch(1)
	box["small"] = true
	fetch(2)
	box["x"] = 1
	fetch(3)
	st.preview.Version = "two"
	fetch(4)
}

func TestFetchCanvasPreviewRechecksPicturesBeforeReuse(t *testing.T) {
	ready := store.EditorAsset{MaterialID: "cv_1", Status: "ready", Purpose: "image"}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, placeKind: "canvas",
		preview: store.CanvasPreview{Board: json.RawMessage(`{"blocks":{}}`), Version: "live", Images: []string{"a", "b"}},
		assets:  map[string]store.EditorAsset{"a": ready, "b": ready},
		board:   store.QuestionBoard{Picture: []byte("drawn")}}
	pictures := &fakePictures{files: map[string][]byte{"a": []byte("A"), "b": []byte("B")}}
	session := drawSession(t, st, (&canvasApp{}).handler(), nil, fakeBlob{}, pictures)
	fetch := func(draws int, missing string) {
		t.Helper()
		res := callTool(t, session, "fetch", map[string]any{"id": "cv_1", "preview": map[string]any{"x": 0, "y": 0}})
		var out fetchOut
		if res.IsError || len(res.Content) != 2 || json.Unmarshal([]byte(resultText(res)), &out) != nil || compact(out.Metadata["missing_images"]) != missing || len(st.boards) != draws {
			t.Fatalf("draws %d, expected %d: %s", len(st.boards), draws, resultText(res))
		}
	}
	fetch(1, "[]")
	fetch(1, "[]")
	pictures.files["a"], pictures.files["b"] = pictures.files["b"], pictures.files["a"]
	fetch(2, "[]")
	delete(pictures.files, "b")
	fetch(3, `["b"]`)
	pictures.files["b"] = []byte("A")
	fetch(3, "[]")
	delete(st.assets, "a")
	fetch(4, `["a"]`)
	if len(pictures.asked) != 6 || len(st.imagesSent[3]) != 1 {
		t.Fatalf("read requests %v, draws %v", pictures.asked, st.imagesSent)
	}
}

func TestFetchCanvasChecksGeometryWithoutDrawing(t *testing.T) {
	app := &canvasApp{records: []any{
		json.RawMessage(`{"id":"g","type":"plane","elements":[{"id":"O","type":"point","coords":[0,0]},{"id":"A","type":"point","coords":[1,0]},{"id":"P","type":"point","coords":[1.04,1]},{"id":"c","type":"circle","center":"O","radius":1},{"type":"segment","id":"AP","points":["A","P"]}]}`),
		json.RawMessage(`{"id":"s","type":"solid","form":[{"id":"f","kind":"frustum","r":9,"h":8}]}`),
	}}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, placeKind: "canvas"}
	session := appSession(t, st, app.handler(), nil, fakeBlob{})
	result := callTool(t, session, "fetch", map[string]any{"id": "cv_1", "check_drawing": true})
	var out fetchOut
	if err := json.Unmarshal([]byte(resultText(result)), &out); err != nil {
		t.Fatal(resultText(result))
	}
	checks := compact(out.Metadata["checks"])
	if !strings.Contains(checks, "2.2906°") || !strings.Contains(checks, "frustum") || len(st.boards) != 0 {
		t.Fatalf("checks %s", checks)
	}
	// A check reads records only: no preview or single record beside it.
	for _, extra := range []map[string]any{{"preview": map[string]any{"x": 0, "y": 0}}, {"block_id": "g"}} {
		args := map[string]any{"id": "cv_1", "check_drawing": true}
		maps.Copy(args, extra)
		res := callTool(t, session, "fetch", args)
		if !res.IsError || resultText(res) != "check_drawing takes a canvas id and optionally cursor" {
			t.Fatalf("%v: %s", extra, resultText(res))
		}
	}
}

func TestDrawingChecksReadEachPlaneElementAlone(t *testing.T) {
	// The ellipse's center is a pair; the near tangent beside it still shows.
	checks := drawingChecks([]json.RawMessage{json.RawMessage(`{"id":"g","type":"plane","elements":[{"id":"O","type":"point","coords":[0,0]},{"id":"A","type":"point","coords":[1,0]},{"id":"P","type":"point","coords":[1.04,1]},{"id":"c","type":"circle","center":"O","radius":1},{"type":"segment","id":"AP","points":["A","P"]},{"id":"e","type":"ellipse","center":[3,3],"radii":[1,0.5]}]}`)})
	if len(checks) != 1 || !strings.Contains(checks[0], "2.2906°") {
		t.Fatalf("checks %v", checks)
	}
}

func TestDrawingChecksReportNearTangentsOnly(t *testing.T) {
	// T is typed to three decimals; PA and PB are secants and OQ a radius
	// carried outside, none of which is a slightly-off tangent.
	checks := drawingChecks([]json.RawMessage{json.RawMessage(`{"id":"g","type":"plane","elements":[{"id":"O","type":"point","coords":[0,0]},{"id":"T","type":"point","coords":[0.5,0.866]},{"id":"P","type":"point","coords":[2,0]},{"id":"A","type":"point","coords":[0.8,0.6]},{"id":"B","type":"point","coords":[0.8,-0.6]},{"id":"Q","type":"point","coords":[0,3]},{"id":"R","type":"point","coords":[0,1]},{"id":"c","type":"circle","center":"O","radius":1},{"type":"segment","id":"PT","points":["P","T"]},{"type":"segment","id":"PA","points":["P","A"]},{"type":"segment","id":"PB","points":["P","B"]},{"type":"segment","id":"RQ","points":["R","Q"]}]}`)})
	if len(checks) != 1 || !strings.Contains(checks[0], "segment PT at T") {
		t.Fatalf("checks %v", checks)
	}
}

func TestDrawingChecksListFindingsBeforeDimensionsAndSayWhatWasLeftOut(t *testing.T) {
	var records []json.RawMessage
	for n := range 13 {
		records = append(records, json.RawMessage(fmt.Sprintf(`{"id":"s%d","type":"solid","form":[{"id":"p","kind":"cuboid","w":2,"d":3,"h":4}]}`, n)))
	}
	records = append(records,
		json.RawMessage(`{"id":"a","type":"connector","source":{"position":[10,10]},"target":{"position":[50,10]}}`),
		json.RawMessage(`{"id":"b","type":"connector","source":{"position":[50,10]},"target":{"position":[50,60]}}`),
		json.RawMessage(`{"id":"t1","type":"text","x":0,"y":0,"w":40,"h":20}`),
		json.RawMessage(`{"id":"t2","type":"text","x":30,"y":10,"w":40,"h":20}`),
		json.RawMessage(`{"id":"bad","type":"text","x":"left"}`),
	)
	checks := drawingChecks(records)
	if len(checks) != 12 ||
		!strings.Contains(checks[0], "a and b meet at [50 10]") ||
		!strings.Contains(checks[1], "t2 and t1 have overlapping text boxes") ||
		!strings.Contains(checks[2], "bad could not be checked") ||
		!strings.Contains(checks[3], "s0 part p (cuboid)") ||
		checks[11] != "5 more observations on this page are not shown. Check fewer records with block_id." {
		t.Fatalf("checks %q", checks)
	}
}

func TestCanvasPreviewPoolBoundsRetainedBytesAndEntries(t *testing.T) {
	var p previewPool
	for n := range 40 {
		p.remember(previewKey{id: strconv.Itoa(n)}, []byte("diagram"))
	}
	if len(p.recent) != 32 || p.get(previewKey{id: "0"}) != nil {
		t.Fatalf("retained %d", len(p.recent))
	}
	for _, id := range []string{"a", "b", "c"} {
		p.remember(previewKey{id: id}, make([]byte, 2<<20))
	}
	if len(p.recent) != 2 || p.get(previewKey{id: "a"}) != nil {
		t.Fatal("retained over four MiB")
	}
}

func TestCanvasPreviewsTakeTurnsPerUserAndRefuseALongWait(t *testing.T) {
	defer func(wait time.Duration) { previewWait = wait }(previewWait)
	previewWait = 50 * time.Millisecond
	p := previewPool{slots: make(chan struct{}, 2)}
	leave, err := p.enter(t.Context(), "a")
	if err != nil {
		t.Fatal(err)
	}
	// Another user still gets the second slot; the same user waits its turn.
	other, err := p.enter(t.Context(), "b")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.enter(t.Context(), "a"); err == nil || err.Error() != store.CollaborationBusyText {
		t.Fatalf("second preview of a: %v", err)
	}
	// Both slots are taken, so a third user is refused as busy too.
	if _, err := p.enter(t.Context(), "c"); err == nil || err.Error() != store.CollaborationBusyText {
		t.Fatalf("third user: %v", err)
	}
	leave()
	other()
	again, err := p.enter(t.Context(), "a")
	if err != nil {
		t.Fatal(err)
	}
	again()
	if len(p.users) != 0 || len(p.slots) != 0 {
		t.Fatalf("left %d users, %d slots", len(p.users), len(p.slots))
	}
}
