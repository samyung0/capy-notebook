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

// attemptApp answers the attempt routes get_assignment reads: att_1 answered
// in the app with a figure and two drawings, att_paper answered on paper.
func attemptApp() http.Handler {
	mux := http.NewServeMux()
	write := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}
	mux.HandleFunc("GET /api/assignment-attempts/att_1", func(w http.ResponseWriter, _ *http.Request) {
		write(w, map[string]any{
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
		})
	})
	mux.HandleFunc("GET /api/assignment-attempts/att_paper", func(w http.ResponseWriter, _ *http.Request) {
		write(w, map[string]any{
			"id": "att_paper", "workspaceId": "ws_1", "assignmentId": "asg_1", "paper": "read",
			"paperFiles": []any{map[string]any{"id": "f_scan", "name": "scan.pdf"}},
			"questions":  []any{}, "answers": map[string]any{},
		})
	})
	return capyauth.Middleware(capyauth.Config{})(mux)
}

func attemptSession(t *testing.T, st *fakeStore, pipe Pipeline, b Blob) *mcp.ClientSession {
	t.Helper()
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{
		Config: testConfig, Store: st, App: attemptApp(), fetch: k.fetch, Pipeline: pipe, Blob: b,
	}))
	t.Cleanup(srv.Close)
	return connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))
}

// §5 row 23: an attempt's question figure follows its JSON as the grader is
// sent it (JPEG), then each drawn answer whose marking image Capy keeps; a
// drawing with no kept image says image false, since no server render of a
// drawing exists.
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

	res := callTool(t, session, "get_assignment", map[string]any{"attempt_id": "att_1"})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	var out getAssignmentOut
	if err := json.Unmarshal([]byte(resultText(res)), &out); err != nil {
		t.Fatal(err)
	}
	wantShown := []shownImage{
		{Kind: "figure", QuestionID: "q1", AssetID: "as_fig"},
		{Kind: "drawing", QuestionID: "q1", PartID: "p1"},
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
	if got := res.Content[1].(*mcp.ImageContent); got.MIMEType != "image/jpeg" {
		t.Fatalf("figure %s, want image/jpeg", got.MIMEType)
	}
	if got := res.Content[2].(*mcp.ImageContent); got.MIMEType != "image/png" || !bytes.Equal(got.Data, drawn) {
		t.Fatalf("drawing %s, want the kept marking image", got.MIMEType)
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
