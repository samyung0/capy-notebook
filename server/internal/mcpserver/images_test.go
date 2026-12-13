package mcpserver

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// fakeBlob is the bucket: stored objects by path.
type fakeBlob map[string][]byte

func (b fakeBlob) Open(_ context.Context, path string) (io.ReadCloser, error) {
	data, ok := b[path]
	if !ok {
		return nil, store.ErrNotFound
	}
	return io.NopCloser(bytes.NewReader(data)), nil
}

func (b fakeBlob) PutObjectOnce(_ context.Context, key string, body io.ReadSeeker, _, _ string) (string, error) {
	data, err := io.ReadAll(body)
	b[key] = data
	return "etag", err
}

func (b fakeBlob) Delete(_ context.Context, path string) error {
	delete(b, path)
	return nil
}

// PresignStableGet is constant per path, as the memory store's is.
func (b fakeBlob) PresignStableGet(_ context.Context, path string) (string, error) {
	return "https://bucket.test/" + path, nil
}

// pagesPipeline is the retrieval service's /paper/pages, answering answer and
// keeping the body it was sent.
type pagesPipeline struct {
	sent   map[string]any
	answer string
}

func (p *pagesPipeline) PostRaw(_ context.Context, path string, body any) (json.RawMessage, error) {
	if path != "/paper/pages" {
		return nil, &pipeline.Error{Path: path, Status: http.StatusNotFound}
	}
	raw, _ := json.Marshal(body)
	_ = json.Unmarshal(raw, &p.sent)
	return json.RawMessage(p.answer), nil
}

func pngOf(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 4, 4))); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// jsonApp answers each GET path with its JSON, as the app's routes do.
func jsonApp(routes map[string]any) http.Handler {
	mux := http.NewServeMux()
	for path, body := range routes {
		mux.HandleFunc("GET "+path, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(body)
		})
	}
	return capyauth.Middleware(capyauth.Config{})(mux)
}

// attemptApp answers the attempt routes get_assignment reads: att_1 answered
// in the app with a figure and two drawings, att_paper answered on paper.
func attemptApp() http.Handler {
	return jsonApp(map[string]any{
		"/api/assignment-attempts/att_1": map[string]any{
			"id": "att_1", "workspaceId": "ws_1", "assignmentId": "asg_1", "paperFiles": []any{},
			"questions": []any{map[string]any{
				"id":   "q1",
				"stem": []any{map[string]any{"type": "image", "image": map[string]any{"assetId": "as_fig"}}},
				"parts": []any{
					map[string]any{"id": "p1", "kind": "canvas"},
					map[string]any{"id": "p2", "kind": "canvas"},
				},
			}},
			"answers": map[string]any{"p1": map[string]any{"drawing": "d1"}, "p2": map[string]any{"drawing": "d2"}},
		},
		"/api/assignment-attempts/att_paper": map[string]any{
			"id": "att_paper", "workspaceId": "ws_1", "assignmentId": "asg_1", "paper": "read",
			"paperFiles": []any{map[string]any{"id": "f_scan", "name": "scan.pdf"}},
			"questions":  []any{}, "answers": map[string]any{},
		},
	})
}

func attemptSession(t *testing.T, st *fakeStore, pipe Pipeline, b Blob) *mcp.ClientSession {
	t.Helper()
	return appSession(t, st, attemptApp(), pipe, b)
}

func appSession(t *testing.T, st *fakeStore, app http.Handler, pipe Pipeline, b Blob) *mcp.ClientSession {
	t.Helper()
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{Background: inline,
		Config: testConfig, Store: st, App: app, fetch: k.fetch, Pipeline: pipe, Blob: b,
	}))
	t.Cleanup(srv.Close)
	return connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))
}

// readAttempt calls get_assignment with args and decodes its JSON.
func readAttempt(t *testing.T, session *mcp.ClientSession, args map[string]any) (getAssignmentOut, *mcp.CallToolResult) {
	t.Helper()
	res := callTool(t, session, "get_assignment", args)
	if res.IsError {
		t.Fatal(resultText(res))
	}
	var out getAssignmentOut
	if err := json.Unmarshal([]byte(resultText(res)), &out); err != nil {
		t.Fatal(err)
	}
	return out, res
}

// §5 row 23: each drawn answer's kept picture follows an attempt's JSON, then
// the question's figure as the grader is sent it (JPEG); a drawing stored with
// no picture says image false, since no server render of a drawing exists.
func TestGetAssignmentShowsAnAttemptsImages(t *testing.T) {
	figure, drawn := pngOf(t), pngOf(t)
	st := &fakeStore{
		accounts: map[string]string{"user_mcp": ""},
		assets: map[string]store.EditorAsset{"as_fig": {
			ID: "as_fig", AssignmentID: "asg_1", Purpose: "image", Status: "ready", ObjectPath: "figs/as_fig",
		}},
		drawings: map[string]store.Drawing{
			"p1": {PartID: "p1", ImageKey: "drawings/p1", ImageType: "image/png"},
			"p2": {PartID: "p2"},
		},
	}
	session := attemptSession(t, st, nil, fakeBlob{"figs/as_fig": figure, "drawings/p1": drawn})

	out, res := readAttempt(t, session, map[string]any{"attempt_id": "att_1"})
	wantShown := []shownImage{
		{Kind: "drawing", QuestionID: "q1", PartID: "p1"},
		{Kind: "figure", QuestionID: "q1", AssetID: "as_fig"},
	}
	if !reflect.DeepEqual(out.Images, wantShown) {
		t.Fatalf("images %+v, want %+v", out.Images, wantShown)
	}
	wantDrawings := []drawnAnswer{{PartID: "p1", Image: true}, {PartID: "p2", Image: false}}
	if len(out.Questions) != 1 || !reflect.DeepEqual(out.Questions[0].Drawings, wantDrawings) {
		t.Fatalf("questions %+v, want drawings %+v", out.Questions, wantDrawings)
	}
	if len(res.Content) != 3 {
		t.Fatalf("content %d, want the JSON and two images", len(res.Content))
	}
	if got := res.Content[1].(*mcp.ImageContent); got.MIMEType != "image/png" || !bytes.Equal(got.Data, drawn) {
		t.Fatalf("drawing %s, want the kept picture", got.MIMEType)
	}
	if got := res.Content[2].(*mcp.ImageContent); got.MIMEType != "image/jpeg" {
		t.Fatalf("figure %s, want image/jpeg", got.MIMEType)
	}
	if len(st.reads) != 1 || st.reads[0].read.Item != (store.MCPItem{Kind: store.MCPItemAssignment, ID: "asg_1"}) {
		t.Fatalf("reads %+v, want the assignment", st.reads)
	}
}

// §5 row 23: pages of an attempt answered on paper are rendered as AI
// marking renders them (/paper/pages) and follow the JSON; pages of an
// attempt answered in the app are refused.
func TestGetAssignmentShowsAPapersPages(t *testing.T) {
	page := pngOf(t)
	pipe := &pagesPipeline{answer: `{"pages":[{"page":2,"file_id":"f_scan","file_page":2,"image":"data:image/png;base64,` +
		base64.StdEncoding.EncodeToString(page) + `"}]}`}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := attemptSession(t, st, pipe, fakeBlob{})

	res := callTool(t, session, "get_assignment", map[string]any{"attempt_id": "att_paper", "pages": []int{2}})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	wantSent := map[string]any{"files": []any{map[string]any{"fileId": "f_scan", "name": "scan.pdf"}}, "pages": []any{float64(2)}}
	if !reflect.DeepEqual(pipe.sent, wantSent) {
		t.Fatalf("sent %v, want %v", pipe.sent, wantSent)
	}
	var out getAssignmentOut
	if err := json.Unmarshal([]byte(resultText(res)), &out); err != nil {
		t.Fatal(err)
	}
	if want := []paperPage{{Page: 2, FileID: "f_scan", FilePage: 2}}; !reflect.DeepEqual(out.Pages, want) {
		t.Fatalf("pages %+v, want %+v", out.Pages, want)
	}
	if want := []shownImage{{Kind: "page", Page: 2}}; !reflect.DeepEqual(out.Images, want) {
		t.Fatalf("images %+v, want %+v", out.Images, want)
	}
	if got := res.Content[1].(*mcp.ImageContent); got.MIMEType != "image/png" || !bytes.Equal(got.Data, page) {
		t.Fatalf("page %s, want the rendered page", got.MIMEType)
	}

	res = callTool(t, session, "get_assignment", map[string]any{"attempt_id": "att_1", "pages": []int{1}})
	if !res.IsError || resultText(res) != "pages go with an attempt answered on paper" {
		t.Fatalf("pages of an in-app attempt: %v %q", res.IsError, resultText(res))
	}
}

// Review findings 5 and 8: with more images than a page shows, the member's
// drawing is kept and figures are cut; an image that cannot be read is left
// out and named, and the read goes on.
func TestGetAssignmentKeepsTheMembersDrawingAndSkipsUnreadableImages(t *testing.T) {
	var stem []any
	assets := map[string]store.EditorAsset{}
	blobs := fakeBlob{"drawings/p1": pngOf(t)}
	for _, id := range []string{"f1", "f2", "f3", "f4"} {
		stem = append(stem, map[string]any{"type": "image", "image": map[string]any{"assetId": id}})
		assets[id] = store.EditorAsset{ID: id, AssignmentID: "asg_1", Purpose: "image", Status: "ready", ObjectPath: "figs/" + id}
		blobs["figs/"+id] = pngOf(t)
	}
	delete(blobs, "figs/f2")
	app := jsonApp(map[string]any{"/api/assignment-attempts/att_1": map[string]any{
		"id": "att_1", "workspaceId": "ws_1", "assignmentId": "asg_1",
		"questions": []any{map[string]any{"id": "q1", "stem": stem, "parts": []any{map[string]any{"id": "p1"}}}},
		"answers":   map[string]any{"p1": map[string]any{"drawing": "d1"}},
	}})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, assets: assets,
		drawings: map[string]store.Drawing{"p1": {PartID: "p1", ImageKey: "drawings/p1", ImageType: "image/png"}}}
	out, res := readAttempt(t, appSession(t, st, app, nil, blobs), map[string]any{"attempt_id": "att_1"})

	q := out.Questions[0]
	if !q.ImagesCut || !reflect.DeepEqual(q.Drawings, []drawnAnswer{{PartID: "p1", Image: true}}) {
		t.Fatalf("question %+v, want its drawing shown and figures cut", q)
	}
	wantShown := []shownImage{
		{Kind: "drawing", QuestionID: "q1", PartID: "p1"},
		{Kind: "figure", QuestionID: "q1", AssetID: "f1"},
		{Kind: "figure", QuestionID: "q1", AssetID: "f3"},
	}
	if !reflect.DeepEqual(out.Images, wantShown) || len(res.Content) != 4 {
		t.Fatalf("images %+v (%d contents), want %+v", out.Images, len(res.Content), wantShown)
	}
	if want := []shownImage{{Kind: "figure", QuestionID: "q1", AssetID: "f2"}}; !reflect.DeepEqual(out.Unreadable, want) {
		t.Fatalf("unreadable %+v, want %+v", out.Unreadable, want)
	}
}

// Review finding 6 (D6): a question too long for a result on its own is cut
// and marked, and the next question pages after it; a paper's text page too
// long is cut and marked too.
func TestGetAssignmentCutsWhatIsTooLargeAlone(t *testing.T) {
	essay := strings.Repeat("Osmosis moves water. ", 4000)
	app := jsonApp(map[string]any{"/api/assignment-attempts/att_1": map[string]any{
		"id": "att_1", "workspaceId": "ws_1", "assignmentId": "asg_1",
		"questions": []any{
			map[string]any{"id": "q1", "parts": []any{map[string]any{"id": "p1"}}},
			map[string]any{"id": "q2", "parts": []any{map[string]any{"id": "p2"}}},
		},
		"answers": map[string]any{"p1": essay, "p2": "Short."},
	}})
	pipe := &pagesPipeline{answer: `{"pages":[{"page":1,"file_id":"f_doc","file_page":1,"text":"` + essay + `"}]}`}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, app, pipe, fakeBlob{})

	out, _ := readAttempt(t, session, map[string]any{"attempt_id": "att_1"})
	if len(out.Questions) != 1 || !out.Questions[0].Cut || out.NextCursor != "1" {
		t.Fatalf("first page %d questions, cut %v, next %q", len(out.Questions), out.Questions[0].Cut, out.NextCursor)
	}
	if answer := out.Questions[0].Answers["p1"].(string); !strings.HasPrefix(essay, answer) || len(answer) < 40_000 {
		t.Fatalf("cut answer %d bytes, want most of the essay", len(answer))
	}
	if out, _ = readAttempt(t, session, map[string]any{"attempt_id": "att_1", "cursor": "1"}); len(out.Questions) != 1 ||
		out.Questions[0].Cut || out.Questions[0].Answers["p2"] != "Short." {
		t.Fatalf("second page %+v", out.Questions)
	}

	paper := jsonApp(map[string]any{"/api/assignment-attempts/att_paper": map[string]any{
		"id": "att_paper", "workspaceId": "ws_1", "assignmentId": "asg_1", "paper": "read",
		"paperFiles": []any{map[string]any{"id": "f_doc", "name": "essay.docx"}},
	}})
	out, _ = readAttempt(t, appSession(t, st, paper, pipe, fakeBlob{}), map[string]any{"attempt_id": "att_paper", "pages": []int{1}})
	if page := out.Pages[0]; !page.TextCut || !strings.HasPrefix(essay, page.Text) || len(page.Text) < 40_000 {
		t.Fatalf("text page cut %v, %d bytes", page.TextCut, len(page.Text))
	}
}

// Every picture an agent has an asset id for can be seen (Epo 2026-12-05):
// view_pages shows a note's image after the JSON, admitted by the app's
// resolve route and logged against its note, and download_file links to an
// asset's original bytes; a question canvas's board, JSON in its row (Epo
// 2026-12-12), is no file and points to fetch.
func TestAssetsAreSeenByTheirIDs(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/editor-assets/{id}/resolve", func(w http.ResponseWriter, r *http.Request) {
		answer(w, http.StatusOK, map[string]any{"assetId": r.PathValue("id"), "url": "https://bucket.example.test/signed"})
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, assets: map[string]store.EditorAsset{
		"as_img": {ID: "as_img", WorkspaceID: "ws_1", MaterialID: "m_note", Name: "cell.png", Purpose: "image",
			Status: "ready", ObjectPath: "editor-assets/as_img"},
		"as_clip": {ID: "as_clip", WorkspaceID: "ws_1", MaterialID: "m_note", Name: "clip.mp3", Purpose: "audio",
			Status: "ready", SizeBytes: 10},
		"as_board": {ID: "as_board", WorkspaceID: "ws_1", MaterialID: "m_quiz", Name: "board.json", Purpose: "board",
			Status: "ready"},
		// An image of a live graded quiz's quiz, and of a graded quiz's
		// frozen copy, which belongs to its assignment alone.
		"as_live":   {ID: "as_live", MaterialID: "m_live", Name: "q.png", Purpose: "image", Status: "ready"},
		"as_frozen": {ID: "as_frozen", AssignmentID: "as_quiz", Name: "q.png", Purpose: "image", Status: "ready"},
	}, live: map[string]bool{"m_live": true, "as_quiz": true}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{"editor-assets/as_img": pngOf(t)})

	res := callTool(t, session, "view_pages", map[string]any{"asset_ids": []string{"as_img"}})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	var shown struct {
		Images []assetShown `json:"images"`
	}
	if err := json.Unmarshal([]byte(resultText(res)), &shown); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(shown.Images, []assetShown{{AssetID: "as_img", Name: "cell.png"}}) || len(res.Content) != 2 {
		t.Fatalf("view_pages = %s with %d contents", resultText(res), len(res.Content))
	}
	if got := res.Content[1].(*mcp.ImageContent); got.MIMEType != "image/jpeg" {
		t.Fatalf("image %s, want image/jpeg", got.MIMEType)
	}
	if len(st.reads) != 1 || st.reads[0].read.Item != (store.MCPItem{Kind: store.MCPItemMaterial, ID: "m_note"}) {
		t.Fatalf("reads %+v, want the note", st.reads)
	}

	res = callTool(t, session, "download_file", map[string]any{"asset_id": "as_clip"})
	var link downloadFileOut
	if err := json.Unmarshal([]byte(resultText(res)), &link); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(link.URL, "/dl/asset.as_clip.") || link.Kind != "audio" || link.Name != "clip.mp3" {
		t.Fatalf("download_file = %+v", link)
	}
	res = callTool(t, session, "download_file", map[string]any{"asset_id": "as_board"})
	if !res.IsError || resultText(res) != "asset as_board is a question canvas's board, which is no file: "+
		"fetch reads its records and its picture" {
		t.Fatalf("download_file of a board = %s", resultText(res))
	}

	// Held back as what they belong to is, by both tools.
	for _, id := range []string{"as_live", "as_frozen"} {
		for tool, args := range map[string]map[string]any{
			"view_pages":    {"asset_ids": []string{id}},
			"download_file": {"asset_id": id},
		} {
			if res := callTool(t, session, tool, args); !res.IsError || !strings.Contains(resultText(res), "graded quiz") {
				t.Errorf("%s of %s: %s", tool, id, resultText(res))
			}
		}
	}
}
