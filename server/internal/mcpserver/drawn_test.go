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
	"slices"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/boardpictures"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// fakePictures reads a board's pictures (boardpictures.Pictures): each asked
// for is answered as its asset's name, and refuse refuses them all.
type fakePictures struct {
	asked  []map[string]string
	refuse error
}

func (p *fakePictures) Files(_ context.Context, pictures map[string]string) (map[string][]byte, error) {
	p.asked = append(p.asked, pictures)
	if p.refuse != nil {
		return nil, p.refuse
	}
	files := map[string][]byte{}
	for id, asset := range pictures {
		files[id] = []byte("file of " + asset)
	}
	return files, nil
}

func drawSession(t *testing.T, st *fakeStore, app http.Handler, pipe Pipeline, b Blob, pictures Pictures) *mcp.ClientSession {
	t.Helper()
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{Background: inline, Config: testConfig, Store: st,
		App: capyauth.Middleware(capyauth.Config{})(app), fetch: k.fetch, Pipeline: pipe, Blob: b, Pictures: pictures,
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
// applies the ops to a new board, or to the block's kept board, and draws its
// picture (Epo 2026-12-10, its renderer), and both are stored as the quiz's
// assets, the picture as WebP; the service is sent the block naming them,
// without draw.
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
		board: store.QuestionBoard{Board: []byte("drawn board"), Edited: &store.CanvasBoardEdit{Version: "v2"},
			Picture: []byte("RIFF-picture")}}
	pipe := &fakePipeline{answer: `{"result":{"id":"mat_q","kind":"quiz"},"images":[],"reads":[],` +
		`"wrote":{"operation":"edit_document","workspaceId":"ws_1","itemKind":"material","itemId":"mat_q"}}`}
	session := drawSession(t, st, mux, pipe, blobs, &fakePictures{})
	res := callTool(t, session, "save_questions", map[string]any{"quiz_id": "mat_q", "questions": []any{
		canvasQuestion("q1", map[string]any{"type": "canvas", "draw": drawOps}),
		canvasQuestion("q2", map[string]any{"type": "canvas", "board": "asset_board", "image": "asset_image", "draw": drawOps}),
	}})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	if !reflect.DeepEqual(st.boards, [][]byte{nil, kept}) || len(st.opsSent) != 2 {
		t.Fatalf("boards edited %q with %v", st.boards, st.opsSent)
	}
	stored := st.ensured["mat_q"]
	if len(stored) != 4 {
		t.Fatalf("stored %+v", stored)
	}
	args, _ := pipe.bodies[0]["args"].(map[string]any)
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

// Pictures on a question's canvas (Epo 2026-12-10, P8) follow the workspace
// canvas's rule for agents: an image op names an image of the quiz within a
// canvas picture's size, refused before collab sees it otherwise, and the
// block sent on names every picture the board holds: a kept one by the asset
// its sent pictures gave, a new one by itself. A picture the board holds that
// the block's pictures lost is refused. An asset that is gone is kept as
// named, for the board to show as missing (Epo 2026-12-10).
func TestSaveQuestionsPutsPicturesOnAQuizCanvas(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/materials/mat_q", func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusOK, map[string]any{"id": "mat_q", "kind": "quiz",
			"capabilities": map[string]bool{"canEditContent": true}})
	})
	picture := func(id, quiz string, size int64) store.EditorAsset {
		return store.EditorAsset{ID: id, MaterialID: quiz, Purpose: "image", Status: "ready",
			ContentType: "image/png", SizeBytes: size}
	}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""},
		assets: map[string]store.EditorAsset{
			"asset_board": {ID: "asset_board", MaterialID: "mat_q", Purpose: "board", Status: "ready",
				ObjectPath: "editor-assets/asset_board"},
			"asset_pic":   picture("asset_pic", "mat_q", 1000),
			"asset_big":   picture("asset_big", "mat_q", 2<<20),
			"asset_other": picture("asset_other", "mat_other", 1000),
		},
		board: store.QuestionBoard{Board: []byte("drawn board"), Edited: &store.CanvasBoardEdit{Version: "v2"},
			Records: []json.RawMessage{
				json.RawMessage(`{"id":"i1","type":"image","asset":"asset_pic"}`),
				json.RawMessage(`{"id":"n1","type":"note","blocks":[{"type":"image","asset":"hash_kept"}]}`),
			}}}
	pipe := &fakePipeline{answer: `{"result":{"id":"mat_q","kind":"quiz"},"images":[],"reads":[],` +
		`"wrote":{"operation":"edit_document","workspaceId":"ws_1","itemKind":"material","itemId":"mat_q"}}`}
	blobs := fakeBlob{"editor-assets/asset_board": gzipOf(t, []byte("kept board"))}
	pictures := &fakePictures{}
	session := drawSession(t, st, mux, pipe, blobs, pictures)
	save := func(asset string, kept map[string]any) *mcp.CallToolResult {
		ops := []any{map[string]any{"op": "add", "record": map[string]any{"type": "image", "asset": asset,
			"x": 0, "y": 0, "w": 100, "h": 100}}}
		return callTool(t, session, "save_questions", map[string]any{"quiz_id": "mat_q", "questions": []any{
			canvasQuestion("q1", map[string]any{"type": "canvas", "board": "asset_board", "image": "asset_image",
				"pictures": kept, "draw": ops})}})
	}
	kept := map[string]any{"hash_kept": "asset_old"}
	for asset, refused := range map[string]string{
		"asset_other": `asset "asset_other" is not an image uploaded to this quiz`,
		"asset_big":   "picture asset_big is 2097152 bytes; a canvas picture is at most 1 MiB: upload a smaller one",
	} {
		if res := save(asset, kept); !res.IsError || !strings.Contains(resultText(res), refused) {
			t.Fatalf("%s: %s", asset, resultText(res))
		}
	}
	if len(st.opsSent) != 0 {
		t.Fatalf("collab saw %v", st.opsSent)
	}
	if res := save("asset_pic", map[string]any{"hash_other": "asset_old"}); !res.IsError ||
		!strings.Contains(resultText(res), "the picture hash_kept on its board is not in the block's pictures") {
		t.Fatal(resultText(res))
	}
	if res := save("asset_pic", kept); res.IsError {
		t.Fatal(resultText(res))
	}
	// The draw takes the files of the block's pictures and the op's.
	if asked := pictures.asked[len(pictures.asked)-1]; !reflect.DeepEqual(asked,
		map[string]string{"hash_kept": "asset_old", "asset_pic": "asset_pic"}) ||
		!reflect.DeepEqual(st.imagesSent[len(st.imagesSent)-1],
			map[string][]byte{"hash_kept": []byte("file of asset_old"), "asset_pic": []byte("file of asset_pic")}) {
		t.Fatalf("asked %v, sent %q", asked, st.imagesSent)
	}
	args, _ := pipe.bodies[0]["args"].(map[string]any)
	sent, _ := args["questions"].([]any)
	if got := partCanvas(sent[0]).(map[string]any)["pictures"]; !reflect.DeepEqual(got,
		map[string]any{"hash_kept": "asset_old", "asset_pic": "asset_pic"}) {
		t.Fatalf("pictures sent %v", got)
	}
	st.board.Records[0] = json.RawMessage(`{"id":"i1","type":"image","asset":"asset_gone"}`)
	if res := save("asset_gone", kept); res.IsError {
		t.Fatal(resultText(res))
	}
	args, _ = pipe.bodies[1]["args"].(map[string]any)
	sent, _ = args["questions"].([]any)
	if got := partCanvas(sent[0]).(map[string]any)["pictures"]; !reflect.DeepEqual(got,
		map[string]any{"hash_kept": "asset_old", "asset_gone": "asset_gone"}) {
		t.Fatalf("pictures sent %v", got)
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
	pictures := &fakePictures{}
	session := drawSession(t, st, mux, pipe, blobs, pictures)
	draw := func() string {
		res := callTool(t, session, "save_questions", map[string]any{"quiz_id": "mat_q", "questions": []any{
			canvasQuestion("q1", map[string]any{"type": "canvas", "draw": drawOps})}})
		if !res.IsError {
			t.Fatal("saved")
		}
		return resultText(res)
	}
	if text := draw(); !strings.HasPrefix(text, "question 1's canvas: invalid_input: op 1: arrow lies outside the answer area") ||
		!strings.Contains(text, `"area":{"x":0,"y":0,"w":1920,"h":1200}`) || !strings.HasSuffix(text, "Nothing was saved.") {
		t.Fatalf("refusal = %s", text)
	}
	// A board the renderer refuses, and pictures past the limits, save
	// nothing either.
	st.boardErr = &store.EditRefusal{Code: store.PictureRefused, Message: "the picture is 400000 bytes, over the 307200 a picture may be"}
	if text := draw(); text != "question 1's canvas: its picture could not be drawn: the picture is 400000 bytes, "+
		"over the 307200 a picture may be; nothing was saved" {
		t.Fatalf("picture refusal = %s", text)
	}
	pictures.refuse = &boardpictures.Refusal{Picture: "asset_big", Reason: "is 2097152 bytes; a canvas picture is at most 1 MiB: upload a smaller one"}
	if text := draw(); text != "question 1's canvas: picture asset_big is 2097152 bytes; a canvas picture is at most 1 MiB: upload a smaller one; nothing was saved" {
		t.Fatalf("pictures refusal = %s", text)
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
		board: store.QuestionBoard{Board: []byte("drawn board"), Edited: &store.CanvasBoardEdit{Version: "v1"},
			Picture: []byte("RIFF-picture")}}
	blobs := fakeBlob{}
	session := drawSession(t, st, mux, nil, blobs, &fakePictures{})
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

// fetchJSON is a fetch result's JSON.
func fetchJSON(t *testing.T, res *mcp.CallToolResult) fetchOut {
	t.Helper()
	if res.IsError {
		t.Fatal(resultText(res))
	}
	var out fetchOut
	if err := json.Unmarshal([]byte(resultText(res)), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

var arrowRecord = store.QuestionBoard{Area: store.CanvasArea{W: 1920, H: 1200}, Version: "v1", Count: 1,
	Records: []json.RawMessage{json.RawMessage(`{"id":"arrow","type":"connector","seen":"s1"}`)}}

// Q4 and Epo 2026-12-10: fetch on a drawn canvas's board id reads its records
// and answer area once the asset's resolve route admits the read, with the
// picture its question names after the first page's JSON and its
// hour-stable link; a record read does not send the picture again.
func TestFetchReadsAQuestionCanvas(t *testing.T) {
	mux := http.NewServeMux()
	for _, id := range []string{"asset_board", "asset_image"} {
		mux.HandleFunc("GET /api/editor-assets/"+id+"/resolve", func(w http.ResponseWriter, _ *http.Request) {
			answer(w, http.StatusOK, map[string]any{})
		})
	}
	stored := []byte("stored board")
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""},
		assets: map[string]store.EditorAsset{
			"asset_board": {ID: "asset_board", MaterialID: "mat_q", WorkspaceID: "ws_1", Purpose: "board", Status: "ready",
				ObjectPath: "editor-assets/asset_board"},
			"asset_image": {ID: "asset_image", MaterialID: "mat_q", WorkspaceID: "ws_1", Purpose: "image", Status: "ready",
				ObjectPath: "editor-assets/asset_image"},
		},
		canvasImages: map[string]string{"asset_board": "asset_image"}, board: arrowRecord}
	blobs := fakeBlob{"editor-assets/asset_board": gzipOf(t, stored), "editor-assets/asset_image": pngOf(t)}
	session := drawSession(t, st, mux, nil, blobs, &fakePictures{})
	res := callTool(t, session, "fetch", map[string]any{"id": "asset_board"})
	out := fetchJSON(t, res)
	area, _ := out.Metadata["area"].(map[string]any)
	if out.Text != `[{"id":"arrow","type":"connector","seen":"s1"}]` || area["w"] != 1920.0 || area["h"] != 1200.0 ||
		out.Kind != "question_canvas" || !reflect.DeepEqual(st.boards, [][]byte{stored}) ||
		out.Metadata["image"] != true || out.Metadata["image_id"] != "asset_image" ||
		out.Metadata["image_url"] != "https://bucket.test/editor-assets/asset_image" {
		t.Fatalf("fetch = %+v, boards read %q", out, st.boards)
	}
	if len(res.Content) != 2 || res.Content[1].(*mcp.ImageContent).MIMEType != "image/jpeg" {
		t.Fatalf("content %+v, want the JSON and the picture", res.Content)
	}
	record := callTool(t, session, "fetch", map[string]any{"id": "asset_board", "block_id": "arrow"})
	if out := fetchJSON(t, record); len(record.Content) != 1 || out.Metadata["image"] != false ||
		out.Metadata["image_url"] == nil {
		t.Fatalf("record read = %+v", record.Content)
	}
}

// Epo 2026-12-10: fetch on a member's drawing id reads its board as a
// question canvas's, once the app's drawing route admits the read (the
// member who drew it, the class's staff), with its kept picture after the
// JSON and the route's link to it. One drawn without a picture says image
// false; one the route refuses, or of a graded quiz live for the user, reads
// nothing.
func TestFetchReadsADrawing(t *testing.T) {
	picture := pngOf(t)
	readers := map[string][]string{
		"dr_mine":     {"user_mcp"},
		"dr_class":    {"user_member", "user_mcp"}, // user_mcp is the class's editor
		"dr_practice": {"user_mcp"},
		"dr_bare":     {"user_mcp"},
		"dr_live":     {"user_mcp"},
		"dr_other":    {"user_member"},
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/drawings/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if !slices.Contains(readers[id], capyauth.UserID(r.Context())) {
			answer(w, http.StatusNotFound, map[string]any{"message": "not found"})
			return
		}
		body := map[string]any{"id": id, "partId": "p1", "boardUrl": "https://bucket/board", "pictures": []any{}}
		if id != "dr_bare" {
			body["imageUrl"] = "https://bucket/" + id + ".png"
		}
		answer(w, http.StatusOK, body)
	})
	stored := []byte("drawn board")
	drawings, blobs := map[string]store.Drawing{}, fakeBlob{}
	for id := range readers {
		d := store.Drawing{ID: id, AttemptID: "att_" + id, PartID: "p1", BoardKey: "drawings/" + id + "/board.ydoc.gz"}
		if id != "dr_bare" {
			d.ImageKey, d.ImageType = "drawings/"+id+"/image.png", "image/png"
			blobs[d.ImageKey] = picture
		}
		drawings[id], blobs[d.BoardKey] = d, gzipOf(t, stored)
	}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, drawingsByID: drawings, board: arrowRecord,
		live: map[string]bool{"att_dr_live": true}, attemptAssignment: "asg_1"}
	session := drawSession(t, st, mux, nil, blobs, &fakePictures{})

	for _, id := range []string{"dr_mine", "dr_class", "dr_practice"} {
		res := callTool(t, session, "fetch", map[string]any{"id": id})
		out := fetchJSON(t, res)
		if out.Kind != "drawing" || out.Text != `[{"id":"arrow","type":"connector","seen":"s1"}]` ||
			out.Metadata["image"] != true || out.Metadata["image_url"] != "https://bucket/"+id+".png" ||
			out.Metadata["part_id"] != "p1" || out.Metadata["area"] == nil {
			t.Fatalf("%s: fetch = %+v", id, out)
		}
		if got := res.Content[1].(*mcp.ImageContent); len(res.Content) != 2 || got.MIMEType != "image/png" ||
			!bytes.Equal(got.Data, picture) {
			t.Fatalf("%s: content %+v, want the JSON and the kept picture", id, res.Content)
		}
	}
	if !slices.ContainsFunc(st.reads, func(r loggedRead) bool {
		return r.tool == "fetch" && r.read.WorkspaceID == "ws_1" && r.read.Item == assignmentItem("asg_1")
	}) {
		t.Fatalf("reads %+v, want the drawing's assignment", st.reads)
	}

	bare := callTool(t, session, "fetch", map[string]any{"id": "dr_bare"})
	if out := fetchJSON(t, bare); len(bare.Content) != 1 || out.Metadata["image"] != false ||
		out.Metadata["image_url"] != nil {
		t.Fatalf("a drawing without a picture = %+v", bare.Content)
	}

	read := len(st.boards)
	for id, want := range map[string]string{"dr_other": "not found or not allowed", "dr_live": liveQuiz} {
		res := callTool(t, session, "fetch", map[string]any{"id": id})
		if !res.IsError || !strings.Contains(resultText(res), want) {
			t.Fatalf("%s: %+v", id, res.Content)
		}
	}
	if len(st.boards) != read {
		t.Fatalf("a refused drawing's board was read: %q", st.boards[read:])
	}
}
