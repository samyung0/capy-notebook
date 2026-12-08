package mcpserver

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/boardrender"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// fakeRender is the board render service: the boards it drew, each answered
// with a WebP picture.
type fakeRender struct{ boards [][]byte }

func (r *fakeRender) Render(_ context.Context, board []byte) (boardrender.Picture, error) {
	r.boards = append(r.boards, board)
	return boardrender.Picture{Data: []byte("RIFF-picture"), Type: "image/webp"}, nil
}

func drawSession(t *testing.T, st *fakeStore, app http.Handler, pipe Pipeline, b Blob, render Renderer) *mcp.ClientSession {
	t.Helper()
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{Background: inline, Config: testConfig, Store: st,
		App: capyauth.Middleware(capyauth.Config{})(app), fetch: k.fetch, Pipeline: pipe, Blob: b, Render: render,
		AppURL: "https://app.example"}))
	t.Cleanup(srv.Close)
	return connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))
}

// canvasQuestion is a question of one canvas part, answered on the canvas
// block given.
func canvasQuestion(id string, canvas map[string]any) map[string]any {
	return map[string]any{"id": id, "stem": []any{}, "layout": "paper", "labels": "letters",
		"parts": []any{map[string]any{"id": "p1",
			"blocks": []any{map[string]any{"type": "text", "text": "Draw the force"}, canvas},
			"answer": map[string]any{"type": "canvas"}, "marks": 2, "solution": []any{},
			"markscheme": []any{map[string]any{"text": "Arrow down", "marks": 2}}}}}
}

// partCanvas is a sent question's canvas block.
func partCanvas(q any) any {
	return q.(map[string]any)["parts"].([]any)[0].(map[string]any)["blocks"].([]any)[1]
}

func gzipOf(t *testing.T, data []byte) []byte {
	t.Helper()
	packed, err := gzipped(data)
	if err != nil {
		t.Fatal(err)
	}
	return packed
}

func inflate(t *testing.T, data []byte) []byte {
	t.Helper()
	r, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	out, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

var drawOps = []any{map[string]any{"op": "add", "record": map[string]any{"id": "arrow", "type": "connector"}}}

// Epo 2026-12-08 (todo-canvas-question-mcp.md Q1): a quiz question's canvas
// block with draw is drawn before the retrieval service writes it: collab
// applies the ops to a new board, or to the block's kept board, the render
// service draws the picture, and both are stored as the quiz's assets; the
// service is sent the block naming them, without draw.
func TestSaveQuestionsDrawsAQuizCanvas(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/materials/mat_q", func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusOK, map[string]any{"id": "mat_q", "kind": "quiz",
			"capabilities": map[string]bool{"canEditContent": true}})
	})
	kept := []byte("kept board")
	blobs := fakeBlob{"editor-assets/asset_board": gzipOf(t, kept)}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""},
		assets: map[string]store.EditorAsset{"asset_board": {ID: "asset_board", MaterialID: "mat_q", Purpose: "board",
			Status: "ready", ObjectPath: "editor-assets/asset_board"}},
		board: store.QuestionBoard{Board: []byte("drawn board"), Edited: &store.CanvasBoardEdit{Version: "v2"}}}
	pipe := &fakePipeline{answer: `{"result":{"id":"mat_q","kind":"quiz"},"images":[],"reads":[],` +
		`"wrote":{"operation":"edit_document","workspaceId":"ws_1","itemKind":"material","itemId":"mat_q"}}`}
	render := &fakeRender{}
	session := drawSession(t, st, mux, pipe, blobs, render)
	res := callTool(t, session, "save_questions", map[string]any{"quiz_id": "mat_q", "questions": []any{
		canvasQuestion("q1", map[string]any{"type": "canvas", "draw": drawOps}),
		canvasQuestion("q2", map[string]any{"type": "canvas", "board": "asset_board", "image": "asset_image", "draw": drawOps}),
	}})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	if !reflect.DeepEqual(st.boards, [][]byte{nil, kept}) || len(st.opsSent) != 2 ||
		!reflect.DeepEqual(render.boards, [][]byte{[]byte("drawn board"), []byte("drawn board")}) {
		t.Fatalf("boards edited %q with %v, drawn %q", st.boards, st.opsSent, render.boards)
	}
	stored := st.ensured["mat_q"]
	if len(stored) != 4 {
		t.Fatalf("stored %+v", stored)
	}
	args, _ := pipe.bodies[0]["arguments"].(map[string]any)
	questions, _ := args["questions"].([]any)
	for i, raw := range questions {
		canvas := partCanvas(raw)
		board, image := stored[2*i], stored[2*i+1]
		want := map[string]any{"type": "canvas", "board": board.ID, "image": image.ID}
		if !reflect.DeepEqual(canvas, want) || board.Purpose != "board" || image.Purpose != "image" ||
			image.ContentType != "image/webp" {
			t.Fatalf("question %d sent %v, stored %+v %+v", i+1, canvas, board, image)
		}
		if got := inflate(t, blobs[board.ObjectPath]); string(got) != "drawn board" ||
			string(blobs[image.ObjectPath]) != "RIFF-picture" {
			t.Fatalf("question %d stored board %q, picture %q", i+1, got, blobs[image.ObjectPath])
		}
	}
}

// A refused op saves nothing (Q2): its refusal names the question, the
// element and the area, and neither the retrieval service nor the bucket
// sees anything.
func TestSaveQuestionsRefusedDrawingSavesNothing(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/materials/mat_q", func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusOK, map[string]any{"id": "mat_q", "kind": "quiz",
			"capabilities": map[string]bool{"canEditContent": true}})
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, boardErr: &store.EditRefusal{
		Code: "invalid_input", Message: "op 1: arrow lies outside the answer area",
		Details: json.RawMessage(`{"id":"arrow","area":{"x":0,"y":0,"w":1920,"h":1200}}`)}}
	pipe, blobs := &fakePipeline{}, fakeBlob{}
	session := drawSession(t, st, mux, pipe, blobs, &fakeRender{})
	res := callTool(t, session, "save_questions", map[string]any{"quiz_id": "mat_q", "questions": []any{
		canvasQuestion("q1", map[string]any{"type": "canvas", "draw": drawOps})}})
	text := resultText(res)
	if !res.IsError || !strings.HasPrefix(text, "question 1's canvas: invalid_input: op 1: arrow lies outside the answer area") ||
		!strings.Contains(text, `"area":{"x":0,"y":0,"w":1920,"h":1200}`) || !strings.HasSuffix(text, "Nothing was saved.") {
		t.Fatalf("refusal = %s", text)
	}
	if len(pipe.bodies) != 0 || len(blobs) != 0 || len(st.ensured) != 0 {
		t.Fatalf("saved: pipeline %v, bucket %v, assets %v", pipe.bodies, blobs, st.ensured)
	}
}

// A bank question's drawing goes to the bank question route naming its new
// assets, which the write's context carries for the store to insert as the
// question's own (store.WithDrawnAssets).
func TestSaveQuestionsDrawsABankCanvas(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/item-banks/ib_1", func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusOK, store.ItemBank{ID: "ib_1", Name: "Forces", Role: store.BankOwner})
	})
	var sent map[string]any
	var carried []store.AgentAsset
	mux.HandleFunc("POST /api/item-banks/ib_1/questions", func(w http.ResponseWriter, r *http.Request) {
		carried = store.DrawnAssets(r.Context())
		_ = json.NewDecoder(r.Body).Decode(&sent)
		answer(w, http.StatusCreated, map[string]any{"id": "bq_new"})
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""},
		board: store.QuestionBoard{Board: []byte("drawn board"), Edited: &store.CanvasBoardEdit{Version: "v1"}}}
	blobs := fakeBlob{}
	session := drawSession(t, st, mux, nil, blobs, &fakeRender{})
	res := callTool(t, session, "save_questions", map[string]any{"bank_id": "ib_1", "questions": []any{
		canvasQuestion("q1", map[string]any{"type": "canvas", "draw": drawOps})}})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	if len(carried) != 2 {
		t.Fatalf("carried %+v", carried)
	}
	canvas := partCanvas(sent["question"])
	want := map[string]any{"type": "canvas", "board": carried[0].ID, "image": carried[1].ID}
	if !reflect.DeepEqual(canvas, want) || string(inflate(t, blobs[carried[0].ObjectPath])) != "drawn board" {
		t.Fatalf("sent %v, carried %+v", canvas, carried)
	}
}

// Q4: fetch on a drawn canvas's board id reads its records and answer area,
// once the asset's resolve route admits the read.
func TestFetchReadsAQuestionCanvas(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/editor-assets/asset_board/resolve", func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusOK, map[string]any{})
	})
	stored := []byte("stored board")
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""},
		assets: map[string]store.EditorAsset{"asset_board": {ID: "asset_board", MaterialID: "mat_q", WorkspaceID: "ws_1",
			Purpose: "board", Status: "ready", ObjectPath: "editor-assets/asset_board"}},
		board: store.QuestionBoard{Area: store.CanvasArea{W: 1920, H: 1200}, Version: "v1", Count: 1,
			Records: []json.RawMessage{json.RawMessage(`{"id":"arrow","type":"connector","seen":"s1"}`)}}}
	session := drawSession(t, st, mux, nil, fakeBlob{"editor-assets/asset_board": gzipOf(t, stored)}, &fakeRender{})
	res := callTool(t, session, "fetch", map[string]any{"id": "asset_board"})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	var out fetchOut
	if err := json.Unmarshal([]byte(resultText(res)), &out); err != nil {
		t.Fatal(err)
	}
	area, _ := out.Metadata["area"].(map[string]any)
	if out.Text != `[{"id":"arrow","type":"connector","seen":"s1"}]` || area["w"] != 1920.0 || area["h"] != 1200.0 ||
		out.Kind != "question_canvas" || !reflect.DeepEqual(st.boards, [][]byte{stored}) {
		t.Fatalf("fetch = %+v, boards read %q", out, st.boards)
	}
}
