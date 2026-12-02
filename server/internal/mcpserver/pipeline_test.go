package mcpserver

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// fakePipeline is the retrieval service: each /tools/call body it was sent,
// answered with answer or err.
type fakePipeline struct {
	bodies []map[string]any
	answer string
	err    error
}

func (f *fakePipeline) PostRaw(_ context.Context, path string, body any) (json.RawMessage, error) {
	if path != "/tools/call" {
		return nil, &pipeline.Error{Path: path, Status: http.StatusNotFound}
	}
	raw, _ := json.Marshal(body)
	var sent map[string]any
	_ = json.Unmarshal(raw, &sent)
	f.bodies = append(f.bodies, sent)
	if f.err != nil {
		return nil, f.err
	}
	return json.RawMessage(f.answer), nil
}

func pipelineSession(t *testing.T, st *fakeStore, pipe *fakePipeline) *mcp.ClientSession {
	t.Helper()
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{background: inline,
		Config: testConfig, Store: st, App: testApp(), fetch: k.fetch, Pipeline: pipe, AppURL: "https://app.example",
	}))
	t.Cleanup(srv.Close)
	return connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))
}

func callTool(t *testing.T, session *mcp.ClientSession, name string, args map[string]any) *mcp.CallToolResult {
	t.Helper()
	res, err := session.CallTool(context.Background(), &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatal(err)
	}
	return res
}

func resultText(res *mcp.CallToolResult) string {
	return res.Content[0].(*mcp.TextContent).Text
}

// §1, §5 rows 3–6: a pipeline tool is one POST /tools/call naming the actor
// (the token's user and connection, a fresh call id), the account scope, the
// operations capy:read and capy:write grant and the arguments; its reads land
// in the read log and its images follow the JSON. A search runs on a session
// opened for it and closed after (D10).
func TestPipelineToolsDispatchToToolsCall(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	pipe := &fakePipeline{answer: `{"result":{"results":[{"id":"f_1","title":"Cells"}]},"images":[],` +
		`"reads":[{"workspaceId":"ws_1","itemId":""}]}`}
	session := pipelineSession(t, st, pipe)

	res := callTool(t, session, "search", map[string]any{"query": "cells"})
	if res.IsError || resultText(res) != `{"results":[{"id":"f_1","title":"Cells"}]}` {
		t.Fatalf("search = %+v", res)
	}
	sent := pipe.bodies[0]
	actor, _ := sent["actor"].(map[string]any)
	callID, _ := actor["callId"].(string)
	if actor["userId"] != "user_mcp" || actor["connectionId"] != "conn_1" || !strings.HasPrefix(callID, "mcall_") {
		t.Fatalf("actor = %+v", actor)
	}
	want := map[string]any{
		"actor":           actor,
		"scope":           map[string]any{"workspaces": []any{map[string]any{"id": "ws_1", "name": "Biology", "canEdit": true}}},
		"operations":      []any{"source.read", "material.read", "material.create", "document.edit"},
		"tool":            "search",
		"args":            map[string]any{"query": "cells"},
		"contractVersion": float64(agenttools.ContractVersion),
		"appUrl":          "https://app.example",
		"spendSessionId":  "cr_1",
	}
	if !reflect.DeepEqual(sent, want) {
		t.Fatalf("sent %+v\nwant %+v", sent, want)
	}
	if !reflect.DeepEqual(st.sessions, []string{"cr_1"}) || !reflect.DeepEqual(st.settled, []string{"cr_1"}) {
		t.Fatalf("sessions %v, settled %v", st.sessions, st.settled)
	}
	if want := []loggedRead{{"search", store.MCPRead{WorkspaceID: "ws_1"}}}; !reflect.DeepEqual(st.reads, want) {
		t.Fatalf("read log %+v", st.reads)
	}

	// view_pages: the JSON, then each page as an image; no session.
	jpeg := []byte("\xff\xd8jpeg")
	pipe.answer = `{"result":{"id":"f_1","pages":[{"page":2}]},"images":[{"data":"` +
		base64.StdEncoding.EncodeToString(jpeg) + `","mimeType":"image/jpeg"}],` +
		`"reads":[{"workspaceId":"ws_1","itemKind":"file","itemId":"f_1","pages":[2]}]}`
	res = callTool(t, session, "view_pages", map[string]any{"file_id": "f_1", "pages": []any{2}})
	if res.IsError || len(res.Content) != 2 || resultText(res) != `{"id":"f_1","pages":[{"page":2}]}` {
		t.Fatalf("view_pages = %+v", res)
	}
	image, ok := res.Content[1].(*mcp.ImageContent)
	if !ok || string(image.Data) != string(jpeg) || image.MIMEType != "image/jpeg" || res.StructuredContent == nil {
		t.Fatalf("view_pages content = %+v", res.Content)
	}
	if pipe.bodies[1]["spendSessionId"] != nil || len(st.sessions) != 1 {
		t.Fatalf("view_pages opened a session: %+v", pipe.bodies[1])
	}
	// The read names the pages viewed, for "Viewed pages 2 of …".
	if got := st.reads[len(st.reads)-1]; !reflect.DeepEqual(got, loggedRead{"view_pages", store.MCPRead{WorkspaceID: "ws_1",
		Item: store.MCPItem{Kind: store.MCPItemFile, ID: "f_1"}, Pages: []int{2}}}) {
		t.Fatalf("read log %+v", st.reads)
	}
}

// Review finding 8: a failed call tells the client only that it failed, with
// the trace id; a transport error naming the internal host stays in the logs
// and Sentry. The read log is written after the call (Epo 2026-12-02), so a
// failed insert leaves the call's answer as it was.
func TestFailuresKeepTheirDetailInside(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	pipe := &fakePipeline{err: errors.New(`Post "http://retrieval:8001/tools/call": dial tcp 172.18.0.5:8001: connect: connection refused`)}
	session := pipelineSession(t, st, pipe)
	res := callTool(t, session, "fetch", map[string]any{"id": "m_1"})
	if text := resultText(res); !res.IsError || !strings.HasPrefix(text, "fetch failed; Capy's logs hold the detail (trace ") ||
		strings.Contains(text, "retrieval") {
		t.Fatalf("transport failure = %q", text)
	}
	st.readsErr = errors.New(`ERROR: relation "mcp_activity" does not exist (SQLSTATE 42P01)`)
	if res = callTool(t, session, "list_workspaces", nil); res.IsError {
		t.Fatalf("read log failure = %q", resultText(res))
	}
}

// The service's refusals reach the agent as refusals; a busy model is
// rate_limited with its wait; a user out of credits is refused before the
// service is called (D10).
func TestPipelineRefusals(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	pipe := &fakePipeline{}
	session := pipelineSession(t, st, pipe)
	fetch := map[string]any{"id": "m_1"}
	for _, tc := range []struct {
		err  error
		want string
	}{
		{&pipeline.Error{Status: http.StatusNotFound, Body: []byte(`{"code":"unavailable_target","message":"not found or not allowed"}`)},
			"not found or not allowed"},
		{&pipeline.Error{Status: http.StatusUnprocessableEntity, Body: []byte(`{"code":"invalid_input","message":"The cursor is past the note's end."}`)},
			"The cursor is past the note's end."},
		{&pipeline.Error{Status: http.StatusServiceUnavailable, Body: []byte(`{"code":"provider_busy","message":"busy","retryAfterSeconds":7}`)},
			`{"code":"rate_limited","retry_after_seconds":7}`},
		// A write refused for a reason the service passed on: its code too.
		{&pipeline.Error{Status: http.StatusForbidden, Body: []byte(`{"code":"permission_denied","message":"You do not have permission"}`)},
			"permission_denied: You do not have permission"},
	} {
		pipe.err = tc.err
		res := callTool(t, session, "fetch", fetch)
		if !res.IsError || resultText(res) != tc.want {
			t.Errorf("%v: %+v, want %q", tc.err, res.Content, tc.want)
		}
	}
	calls := len(pipe.bodies)
	st.sessionErr = &store.CreditsExhaustedError{UserID: "user_mcp"}
	res := callTool(t, session, "search", map[string]any{"query": "cells"})
	if !res.IsError || !strings.Contains(resultText(res), "AI credits are used up") || len(pipe.bodies) != calls {
		t.Fatalf("search at zero credits = %+v", res.Content)
	}
	if len(st.reads) != 0 {
		t.Fatalf("a refused call logged reads: %+v", st.reads)
	}
}

// §5 rows 11–14: a pipeline write needs capy:write, is one /tools/call
// granting the write operations and carrying the call's token, and logs one
// row with what the retrieval service says it wrote; a refused write logs
// none. A capy:read token is granted reads only.
func TestPipelineWritesLogTheirActivity(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	pipe := &fakePipeline{answer: `{"result":{"id":"mat_1","kind":"note"},"images":[],"reads":[],` +
		`"wrote":{"operation":"create_material","workspaceId":"ws_1","itemKind":"material","itemId":"mat_1"}}`}
	session := pipelineSession(t, st, pipe)
	args := map[string]any{"workspace_id": "ws_1", "title": "Cells", "markdown": "# Cells"}
	if res := callTool(t, session, "create_note", args); res.IsError || resultText(res) != `{"id":"mat_1","kind":"note"}` {
		t.Fatalf("create_note = %+v", res.Content)
	}
	sent := pipe.bodies[0]
	if sent["tool"] != "create_note" || !reflect.DeepEqual(sent["operations"],
		[]any{"source.read", "material.read", "material.create", "document.edit"}) || sent["spendSessionId"] != nil {
		t.Fatalf("sent %+v", sent)
	}
	actor, _ := sent["actor"].(map[string]any)
	token, _ := actor["callToken"].(string)
	callID, _ := actor["callId"].(string)
	if err := VerifyCallToken(testConfig.LinkSecret, token, callID, "conn_1", "user_mcp", time.Now()); err != nil {
		t.Fatalf("actor %+v: %v", actor, err)
	}
	want := store.MCPWrite{Operation: "create_material", WorkspaceID: "ws_1", Item: store.MCPItem{Kind: store.MCPItemMaterial, ID: "mat_1"}}
	if len(st.writes) != 1 || st.writes[0].call.Tool != "create_note" || st.writes[0].write != want ||
		st.writes[0].outcome != store.MCPWriteSucceeded {
		t.Fatalf("activity %+v", st.writes)
	}

	pipe.err = &pipeline.Error{Status: http.StatusUnprocessableEntity,
		Body: []byte(`{"code":"stale_target","message":"block b1 changed"}`)}
	res := callTool(t, session, "edit_document", map[string]any{"id": "mat_1", "commands": []any{
		map[string]any{"type": "remove_block", "block_id": "b1", "expected_text": "Old"}}})
	if !res.IsError || resultText(res) != "block b1 changed" || len(st.writes) != 1 {
		t.Fatalf("refused edit = %+v, activity %+v", res.Content, st.writes)
	}

	if got := operations([]string{ScopeRead}); !reflect.DeepEqual(got,
		[]agenttools.Operation{agenttools.OpSourceRead, agenttools.OpMaterialRead}) {
		t.Fatalf("capy:read grants %v", got)
	}
}

// Review findings 3 and 5: a write whose outcome is unknown names where it
// aimed, a pipeline write's from the service's failure or, when the service
// never answered, from its arguments, as a Go tool's, so its row reaches the
// workspace's owner; a write's result over the budget is trimmed, never
// refused after it landed.
func TestUnknownWritesNameTheirAimAndLargeResultsTrim(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	pipe := &fakePipeline{err: &pipeline.Error{Status: http.StatusBadGateway, Body: []byte(`{"code":"write_unknown",` +
		`"message":"no try answered","wrote":{"operation":"edit_document","workspaceId":"ws_1","itemKind":"material","itemId":"mat_1"}}`)}}
	session := pipelineSession(t, st, pipe)
	res := callTool(t, session, "edit_document", map[string]any{"id": "mat_1", "commands": []any{
		map[string]any{"type": "remove_block", "block_id": "b1", "expected_text": "Old"}}})
	want := store.MCPWrite{Operation: "edit_document", WorkspaceID: "ws_1", Item: store.MCPItem{Kind: store.MCPItemMaterial, ID: "mat_1"}}
	if !res.IsError || !strings.HasPrefix(resultText(res), "edit_document failed") || len(st.writes) != 1 ||
		st.writes[0].write != want || st.writes[0].outcome != store.MCPWriteUnknown {
		t.Fatalf("unknown pipeline write = %s, activity %+v", resultText(res), st.writes)
	}
	pipe.err = errors.New("connection reset")
	res = callTool(t, session, "edit_document", map[string]any{"id": "mat_1", "commands": []any{
		map[string]any{"type": "remove_block", "block_id": "b1", "expected_text": "Old"}}})
	if w := st.writes[1]; !res.IsError || w.write != (store.MCPWrite{WorkspaceID: "ws_1", Item: want.Item}) ||
		w.outcome != store.MCPWriteUnknown {
		t.Fatalf("unanswered pipeline write = %s, activity %+v", resultText(res), w)
	}

	res = callTool(t, session, "save_topic", map[string]any{"workspace_id": "ws_1", "name": "Cells"})
	if w := st.writes[2]; !res.IsError || w.write != (store.MCPWrite{WorkspaceID: "ws_1"}) || w.outcome != store.MCPWriteUnknown {
		t.Fatalf("unknown Go write = %s, activity %+v", resultText(res), w)
	}

	ids := make([]string, 5000)
	for i := range ids {
		ids[i] = fmt.Sprintf("b_%010d", i)
	}
	raw, _ := json.Marshal(map[string]any{"result": map[string]any{"id": "mat_2", "block_ids": ids}, "images": []any{}, "reads": []any{},
		"wrote": map[string]any{"operation": "create_material", "workspaceId": "ws_1", "itemKind": "material", "itemId": "mat_2"}})
	pipe.err, pipe.answer = nil, string(raw)
	res = callTool(t, session, "create_note", map[string]any{"workspace_id": "ws_1", "title": "Long", "markdown": "# Long"})
	var out struct {
		BlockIDs []string `json:"block_ids"`
		Cut      bool     `json:"block_ids_cut"`
	}
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil || !out.Cut || len(out.BlockIDs) == 0 ||
		len(out.BlockIDs) >= len(ids) || len(resultText(res)) > resultBudget || st.writes[3].outcome != store.MCPWriteSucceeded {
		t.Fatalf("large create_note = %d bytes, cut %v, %d ids, activity %+v", len(resultText(res)), out.Cut, len(out.BlockIDs), st.writes[3])
	}
}
