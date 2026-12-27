package httpapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

const mcpPipeSecret = "mcp-pipeline-secret-for-gateway-tests"

// fakeRetrieval is the retrieval service's /tools/call as far as the gateway
// sees it: like the real one, it asks the gateway's internal account routes
// whether the actor may read the item, reads a quiz through the inspect
// route, and answers the result, a page image for view_pages and the read.
type fakeRetrieval struct {
	g      *mcpGateway
	mu     sync.Mutex
	bodies []toolsCallBody
	// hits are the item ids a search answers, a passage each.
	hits []string
	// papers are the /paper/pages calls' files, each answered with its pages
	// as images.
	papers [][]map[string]string
}

type toolsCallBody struct {
	Actor struct {
		UserID       string `json:"userId"`
		ConnectionID string `json:"connectionId"`
		CallID       string `json:"callId"`
	} `json:"actor"`
	Scope struct {
		Workspaces []store.ScopeWorkspace `json:"workspaces"`
	} `json:"scope"`
	Operations     []string       `json:"operations"`
	Tool           string         `json:"tool"`
	Args           map[string]any `json:"args"`
	SpendSessionID string         `json:"spendSessionId"`
}

func (r *fakeRetrieval) internal(path string, body any) *httptest.ResponseRecorder {
	raw, _ := json.Marshal(body)
	return r.g.send("api.example.test", http.MethodPost, path, "", string(raw), map[string]string{"X-Pipeline-Secret": mcpPipeSecret})
}

func (r *fakeRetrieval) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.URL.Path == "/paper/pages" {
		var body struct {
			Files []map[string]string `json:"files"`
			Pages []int               `json:"pages"`
		}
		_ = json.NewDecoder(req.Body).Decode(&body)
		r.mu.Lock()
		r.papers = append(r.papers, body.Files)
		r.mu.Unlock()
		pages := []any{}
		for _, n := range body.Pages {
			pages = append(pages, map[string]any{"page": n, "file_id": body.Files[0]["fileId"], "file_page": n,
				"image": "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString([]byte("jpeg"))})
		}
		writeJSON(w, http.StatusOK, map[string]any{"pages": pages})
		return
	}
	if req.URL.Path != "/tools/call" || req.Header.Get("X-Pipeline-Secret") != mcpPipeSecret {
		http.NotFound(w, req)
		return
	}
	var body toolsCallBody
	if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	r.mu.Lock()
	r.bodies = append(r.bodies, body)
	hits := r.hits
	r.mu.Unlock()
	answer := map[string]any{"images": []any{}, "reads": []any{}}
	if body.Tool == "search" {
		results := []any{}
		for _, id := range hits {
			results = append(results, map[string]any{"id": id, "title": id, "text": "a passage"})
		}
		answer["result"] = map[string]any{"results": results}
		writeJSON(w, http.StatusOK, answer)
		return
	}
	id, _ := body.Args["id"].(string)
	if id == "" {
		id, _ = body.Args["file_id"].(string)
	}
	rec := r.internal("/api/internal/documents/access", map[string]any{"actorUserId": body.Actor.UserID,
		"items": []map[string]string{{"kind": "source_file", "id": id}, {"kind": "material", "id": id}}})
	var access struct {
		Items []store.DocumentAccess `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &access); err != nil || rec.Code != http.StatusOK {
		http.Error(w, rec.Body.String(), http.StatusInternalServerError)
		return
	}
	i := slices.IndexFunc(access.Items, func(row store.DocumentAccess) bool { return row.CanRead })
	if i < 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"code": "unavailable_target", "message": "not found or not allowed"})
		return
	}
	row := access.Items[i]
	result := map[string]any{"id": id}
	if body.Tool == "fetch" && row.MaterialKind == "quiz" {
		rec := r.internal("/api/internal/documents/inspect", map[string]any{"scope": "account", "userId": body.Actor.UserID,
			"target": map[string]string{"kind": "material", "id": id}})
		if rec.Code != http.StatusOK {
			http.Error(w, rec.Body.String(), http.StatusInternalServerError)
			return
		}
		result["text"] = rec.Body.String()
	}
	if body.Tool == "view_pages" {
		answer["images"] = []map[string]string{{"data": base64.StdEncoding.EncodeToString([]byte("jpeg")), "mimeType": "image/jpeg"}}
	}
	answer["result"] = result
	itemKind := store.MCPItemMaterial
	if row.Kind == agenttools.KindSourceFile {
		itemKind = store.MCPItemFile
	}
	answer["reads"] = []map[string]string{{"workspaceId": row.WorkspaceID, "itemKind": itemKind, "itemId": id}}
	writeJSON(w, http.StatusOK, answer)
}

// newMCPPipelineFixture is the MCP fixture with the retrieval service faked
// and a collaboration authority whose inspection of any material is a quiz
// question with its key.
func newMCPPipelineFixture(t *testing.T, edit func(*Config)) (*mcpFixture, *fakeRetrieval) {
	t.Helper()
	retrieval := &fakeRetrieval{}
	service := httptest.NewServer(retrieval)
	t.Cleanup(service.Close)
	f := newMCPFixture(t, func(g *mcpGateway, c *Config) {
		retrieval.g = g
		g.pipe = pipeline.New(service.URL, mcpPipeSecret)
		c.PipelineSecret, c.AppURL = mcpPipeSecret, "https://app.example.test"
		if edit != nil {
			edit(c)
		}
	})
	question, _ := json.Marshal(map[string]any{"id": "q_mcp_1", "stem": []any{}, "layout": "paper", "labels": "letters",
		"parts": []any{map[string]any{"id": "q_mcp_1:part:1", "blocks": []any{map[string]any{"type": "text", "text": "Cells divide?"}},
			"answer": map[string]any{"type": "boolean", "correct": true}, "marks": 1, "solution": []any{}}}})
	inspection, _ := json.Marshal(map[string]any{"roomSchema": 1, "blocks": []any{map[string]any{
		"id": "quiz", "type": "quiz", "text": "",
		"children": []any{map[string]any{"id": "q_mcp_1", "type": "quiz_question", "text": string(question)}},
	}}})
	authority := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(inspection)
	}))
	t.Cleanup(authority.Close)
	f.st.ConfigureCollaboration(authority.URL, "collab-test-secret")
	return f, retrieval
}

// picture is a stored image, the one kind view_pages shows by file_id. An image
// upload queues its caption, which needs models this fixture has not got.
func (f *mcpFixture) picture(t *testing.T, hidden bool) store.File {
	t.Helper()
	file := f.upload(t, "cells.pdf", hidden)
	if _, err := f.st.Pool().Exec(context.Background(), `UPDATE files SET kind='image', name='cells.png' WHERE id=$1`, file.ID); err != nil {
		t.Fatal(err)
	}
	return file
}

func (f *mcpFixture) makeQuiz(t *testing.T) store.Material {
	t.Helper()
	content, err := materialdoc.QuizDocument(json.RawMessage(`[{"id":"q_mcp_1","stem":[],"parts":[{"id":"q_mcp_1:part:1",`+
		`"blocks":[{"type":"text","text":"Cells divide?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],`+
		`"layout":"paper","labels":"letters"}]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := f.st.CreateMaterial(context.Background(), store.Material{
		CreatedBy: f.user, WorkspaceID: f.ws.ID, Kind: "quiz", Title: "Cell quiz", Content: content,
	})
	if err != nil {
		t.Fatal(err)
	}
	return quiz
}

// §9's matrix for tools 3–6, which run in the retrieval service: each call
// names its actor and account scope, and the service's reads through the
// gateway's account routes decide. Owners, editors and a frozen editor read
// the hidden file, viewers and strangers do not, a stranger reads nothing of
// the workspace, a viewer reads a quiz without its keys, a suspended account
// is refused at the door, and every read is in the owner's log (D21).
func TestMCPPipelineToolsAuthorizationMatrix(t *testing.T) {
	f, retrieval := newMCPPipelineFixture(t, nil)
	ctx := context.Background()
	frozen, suspended := f.frozenEditor(t), f.user+"_suspended"
	f.addUser(t, suspended)
	f.member(t, suspended, "viewer")
	quiz, picture := f.makeQuiz(t), f.picture(t, true)

	for _, tc := range []struct {
		name, user     string
		member, hidden bool // reads the workspace; reads the hidden file
		keys           bool // the quiz comes with its keys
	}{
		{"owner", f.user, true, true, true},
		{"editor", f.editor, true, true, true},
		{"viewer", f.viewer, true, false, false},
		{"stranger", f.stranger, false, false, false},
		{"frozen editor", frozen, true, true, true},
	} {
		s := f.session(t, tc.user)
		for _, call := range []struct {
			tool string
			args map[string]any
		}{
			{"fetch", map[string]any{"id": f.hidden.ID}},
			{"view_pages", map[string]any{"file_id": picture.ID, "pages": []any{1}}},
		} {
			if text, isErr := callMCPTool(t, s, call.tool, call.args, nil); isErr == tc.hidden ||
				(isErr && text != "not found or not allowed") {
				t.Errorf("%s %s hidden = %s", tc.name, call.tool, text)
			}
		}
		if text, isErr := callMCPTool(t, s, "fetch", map[string]any{"id": f.shown.ID}, nil); isErr == tc.member {
			t.Errorf("%s fetch shown = %s", tc.name, text)
		}
		var read struct {
			Text string `json:"text"`
		}
		text, isErr := callMCPTool(t, s, "fetch", map[string]any{"id": quiz.ID}, &read)
		if isErr == tc.member || (tc.member && strings.Contains(read.Text, `\"correct\"`) != tc.keys) ||
			(tc.member && !strings.Contains(read.Text, "Cells divide?")) {
			t.Errorf("%s fetch quiz = %s", tc.name, text)
		}
		// search runs over the user's own scope: the workspace for a member.
		if text, isErr := callMCPTool(t, s, "search", map[string]any{"query": "cells"}, nil); isErr {
			t.Errorf("%s search = %s", tc.name, text)
		}
		sent := retrieval.bodies[len(retrieval.bodies)-1]
		inScope := slices.ContainsFunc(sent.Scope.Workspaces, func(w store.ScopeWorkspace) bool { return w.ID == f.ws.ID })
		if sent.Tool != "search" || sent.Actor.UserID != tc.user || inScope != tc.member ||
			!slices.Equal(sent.Operations, []string{"source.read", "material.read"}) {
			t.Errorf("%s search sent %+v", tc.name, sent)
		}
	}

	// D21: the owner's log holds each read the service reported.
	var logged int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM mcp_activity
		WHERE kind='read' AND workspace_id=$1 AND user_id=$2 AND tool='view_pages' AND item_kind='file' AND item_id=$3`, f.ws.ID, f.editor, picture.ID).Scan(&logged); err != nil || logged != 1 {
		t.Fatalf("editor's view_pages reads logged = %d %v", logged, err)
	}
	// D10: each search ran on its own session, an MCP one, closed after.
	var open, mcpSessions int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FILTER (WHERE status='open'), count(*) FILTER (WHERE surface='mcp')
		FROM provider_sessions WHERE actor_user_id=$1`, f.user).Scan(&open, &mcpSessions); err != nil || open != 0 || mcpSessions != 1 {
		t.Fatalf("owner's sessions: %d open, %d mcp, %v", open, mcpSessions, err)
	}

	calls := len(retrieval.bodies)
	fetch := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"fetch","arguments":{"id":"` + f.shown.ID + `"}}}`
	if _, err := f.st.Pool().Exec(ctx, `UPDATE users SET suspended_at=now(), suspended_reason='test' WHERE id=$1`, suspended); err != nil {
		t.Fatal(err)
	}
	if rec := f.send(mcpTestHost, http.MethodPost, "/mcp", f.mcpToken(t, suspended), fetch, nil); rec.Code != http.StatusForbidden ||
		responseCode(rec) != "account_suspended" || len(retrieval.bodies) != calls {
		t.Fatalf("suspended fetch = %d %s", rec.Code, rec.Body)
	}
}

// §7: view_pages counts in the heavy class, fetch in the read class; a page
// comes back as an image after the JSON.
func TestMCPPipelineHeavyClass(t *testing.T) {
	f, _ := newMCPPipelineFixture(t, func(c *Config) {
		c.RateLimit.MCPHeavy = ratelimit.Rule{Limit: 1, Window: time.Hour}
	})
	s, picture := f.session(t, f.user), f.picture(t, false)
	res, err := s.CallTool(context.Background(), &mcp.CallToolParams{Name: "view_pages",
		Arguments: map[string]any{"file_id": picture.ID, "pages": []any{1}}})
	if err != nil || res.IsError || len(res.Content) != 2 {
		t.Fatalf("view_pages = %+v %v", res, err)
	}
	if image, ok := res.Content[1].(*mcp.ImageContent); !ok || !bytes.Equal(image.Data, []byte("jpeg")) {
		t.Fatalf("view_pages image = %+v", res.Content[1])
	}
	text, isErr := callMCPTool(t, s, "view_pages", map[string]any{"file_id": picture.ID, "pages": []any{1}}, nil)
	if !isErr || !strings.Contains(text, `"code":"rate_limited"`) {
		t.Fatalf("second heavy call = %s", text)
	}
	if text, isErr := callMCPTool(t, s, "fetch", map[string]any{"id": f.shown.ID}, nil); isErr {
		t.Fatalf("fetch past the heavy class = %s", text)
	}
}

// Review finding 1: the class charge follows the call the SDK runs. A
// batch is refused before anything runs or is charged; keys differing only
// in case ("Method", "Name"), which encoding/json would read, leave the call
// the SDK runs (view_pages) charged as heavy; and N heavy calls take N heavy
// tokens, the next one rate_limited.
func TestMCPChargesTheCallTheSDKRuns(t *testing.T) {
	f, retrieval := newMCPPipelineFixture(t, func(c *Config) {
		c.RateLimit.MCPHeavy = ratelimit.Rule{Limit: 3, Window: time.Hour}
	})
	token, picture := f.mcpToken(t, f.user), f.picture(t, false)
	viewPages := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"view_pages",` +
		`"arguments":{"file_id":"` + picture.ID + `","pages":[1]}}}`
	post := func(body string) *httptest.ResponseRecorder {
		return f.send(mcpTestHost, http.MethodPost, "/mcp", token, body, nil)
	}
	viewed := func() int {
		retrieval.mu.Lock()
		defer retrieval.mu.Unlock()
		n := 0
		for _, body := range retrieval.bodies {
			if body.Tool == "view_pages" {
				n++
			}
		}
		return n
	}

	if rec := post("[" + viewPages + "," + viewPages + "]"); rec.Code != http.StatusBadRequest ||
		responseCode(rec) != "batch_not_supported" || viewed() != 0 {
		t.Fatalf("batch = %d %s, %d view_pages run", rec.Code, rec.Body, viewed())
	}
	crafted := `{"jsonrpc":"2.0","id":1,"method":"tools/call","Method":"ping","params":{"name":"view_pages",` +
		`"Name":"list_files","arguments":{"file_id":"` + picture.ID + `","pages":[1]}}}`
	for i, body := range []string{crafted, viewPages, viewPages} {
		if rec := post(body); rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), `"isError":true`) {
			t.Fatalf("heavy call %d = %d %s", i+1, rec.Code, rec.Body)
		}
	}
	rec := post(viewPages)
	if !strings.Contains(rec.Body.String(), `\"code\":\"rate_limited\"`) || viewed() != 3 {
		t.Fatalf("fourth heavy call = %d %s, %d view_pages run", rec.Code, rec.Body, viewed())
	}
}

// §5 row 4: fetch reads a note's Plate JSON, its comment threads and a PDF's
// own marks through the app's routes as the user: comments for the note's
// owner and editors only, a quiz's Plate JSON without keys for anyone, and
// nothing for a stranger.
func TestMCPFetchReadsThroughTheApp(t *testing.T) {
	f, _ := newMCPPipelineFixture(t, nil)
	ctx := context.Background()
	var envelope materialdoc.Envelope
	if err := json.Unmarshal([]byte(f.note.Content), &envelope); err != nil {
		t.Fatal(err)
	}
	block, _ := envelope.Value[0]["id"].(string)
	if _, err := f.st.CreateCommentDiscussion(ctx, f.note.ID, f.editor, &block, nil, nil, 1, "", "Check this"); err != nil {
		t.Fatal(err)
	}
	quiz := f.makeQuiz(t)
	type fetched struct {
		ID       string         `json:"id"`
		URL      string         `json:"url"`
		Text     string         `json:"text"`
		Metadata map[string]any `json:"metadata"`
	}
	var out fetched
	owner := f.session(t, f.user)
	if text, isErr := callMCPTool(t, owner, "fetch", map[string]any{"id": f.note.ID, "part": "comments"}, &out); isErr ||
		!strings.Contains(out.Text, `"block_id":"`+block+`"`) || !strings.Contains(out.Text, `"block_text":"body"`) ||
		!strings.Contains(out.Text, "Check this") || out.Metadata["threads"] != float64(1) ||
		out.URL != "https://app.example.test/materials/"+f.note.ID {
		t.Fatalf("owner comments = %s", text)
	}
	// §8: the editor wrote the comment and the owner the note; each says so.
	if !strings.Contains(out.Text, `"author":{"id":"`+f.editor+`","name":"MCP"},"by_you":false`) ||
		out.Metadata["by_you"] != true {
		t.Fatalf("owner comments' authors = %s %v", out.Text, out.Metadata)
	}
	viewer := f.session(t, f.viewer)
	if text, isErr := callMCPTool(t, viewer, "fetch", map[string]any{"id": f.note.ID, "part": "comments"}, nil); !isErr ||
		text != "Only the note's owner and editors read its comments, as in the app." {
		t.Fatalf("viewer comments = %s", text)
	}
	if text, isErr := callMCPTool(t, viewer, "fetch", map[string]any{"id": f.note.ID, "format": "plate"}, &out); isErr ||
		out.Metadata["format"] != "plate" || !strings.Contains(out.Text, `"text":"body"`) ||
		out.Metadata["by_you"] != false || !reflect.DeepEqual(out.Metadata["author"], map[string]any{"id": f.user, "name": "MCP"}) {
		t.Fatalf("viewer plate = %s", text)
	}
	if text, isErr := callMCPTool(t, viewer, "fetch", map[string]any{"id": quiz.ID, "format": "plate"}, &out); isErr ||
		!strings.Contains(out.Text, "Cells divide?") || strings.Contains(out.Text, `"correct"`) {
		t.Fatalf("viewer quiz plate = %s", text)
	}
	if text, isErr := callMCPTool(t, viewer, "fetch", map[string]any{"id": f.shown.ID, "part": "annotations"}, &out); isErr ||
		out.Metadata["part"] != "annotations" || out.Text != "[]" {
		t.Fatalf("viewer annotations = %s", text)
	}
	stranger := f.session(t, f.stranger)
	for _, args := range []map[string]any{
		{"id": f.note.ID, "format": "plate"}, {"id": f.shown.ID, "part": "annotations"},
	} {
		if text, isErr := callMCPTool(t, stranger, "fetch", args, nil); !isErr || text != "not found or not allowed" {
			t.Errorf("stranger fetch %v = %s", args, text)
		}
	}
	var logged int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM mcp_activity
		WHERE kind='read' AND workspace_id=$1 AND user_id=$2 AND tool='fetch' AND item_kind='material' AND item_id=$3`, f.ws.ID, f.user, f.note.ID).Scan(&logged); err != nil || logged != 1 {
		t.Fatalf("owner's comment read logged = %d %v", logged, err)
	}
}
