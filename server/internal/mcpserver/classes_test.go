package mcpserver

import (
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"

	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
)

// Review finding 4: the Done tab groups a route page by class, out of its
// own order, so a page the budget cuts resumes in that same route page past
// the rows shown, then goes on with the route's cursor: every row once.
func TestDoneTabPagesAcrossClassesWithoutSkipping(t *testing.T) {
	pad := strings.Repeat("x", 20_000)
	// A member's rows, whose title the member's view keeps.
	row := func(id, ws string) map[string]any { return map[string]any{"id": id, "workspaceId": ws, "title": pad} }
	var mu sync.Mutex
	var cursors []string
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/todo/done", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		cursors = append(cursors, r.URL.Query().Get("cursor"))
		mu.Unlock()
		page := map[string]any{"workspaces": []any{}}
		if cursor := r.URL.Query().Get("cursor"); cursor == "" || cursor == "0" {
			// The route's order is A1, B1, A2, B2, grouped by class.
			page = map[string]any{"nextCursor": "4", "workspaces": []any{
				map[string]any{"workspaceId": "ws_a", "name": "A", "items": []any{row("A1", "ws_a"), row("A2", "ws_a")}},
				map[string]any{"workspaceId": "ws_b", "name": "B", "items": []any{row("B1", "ws_b"), row("B2", "ws_b")}},
			}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(page)
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{})

	var seen, nexts []string
	cursor := ""
	for range 3 {
		args := map[string]any{"done": true}
		if cursor != "" {
			args["cursor"] = cursor
		}
		res := callTool(t, session, "list_assignments", args)
		if res.IsError {
			t.Fatal(resultText(res))
		}
		var out listAssignmentsOut
		if err := json.Unmarshal([]byte(resultText(res)), &out); err != nil {
			t.Fatal(err)
		}
		for _, a := range out.Assignments {
			seen = append(seen, a["id"].(string))
		}
		nexts = append(nexts, out.NextCursor)
		if cursor = out.NextCursor; cursor == "" {
			break
		}
	}
	if want := []string{"A1", "A2", "B1", "B2"}; !slices.Equal(seen, want) {
		t.Fatalf("rows %v, want %v", seen, want)
	}
	if want := []string{"0:2", "4", ""}; !slices.Equal(nexts, want) {
		t.Fatalf("cursors %v, want %v", nexts, want)
	}
	if want := []string{"", "0", "4"}; !slices.Equal(cursors, want) {
		t.Fatalf("route cursors %v, want %v", cursors, want)
	}
}

// The To do lists what the app's To do tab does (MCP testing 2026-12-03, Epo
// "Yes, fix all three"): GET /api/todo also sends what is done, ticked off or
// closed, which the app shows on Done, and work past due stays while open.
func TestToDoListsWhatTheAppsToDoTabLists(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/todo", func(w http.ResponseWriter, r *http.Request) {
		mine := func(id string, row, own map[string]any) map[string]any {
			row["id"], row["mine"] = id, own
			return row
		}
		staff := func(id string, manage map[string]any) map[string]any {
			return map[string]any{"id": id, "manage": manage}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"workspaces": []any{
			map[string]any{"workspaceId": "ws_a", "name": "A", "items": []any{
				mine("open", map[string]any{}, map[string]any{"done": false}),
				mine("past_due", map[string]any{"dueAt": "2026-11-01T00:00:00Z"}, map[string]any{}),
				mine("done", map[string]any{}, map[string]any{"done": true}),
				mine("ticked", map[string]any{}, map[string]any{"checkedOff": true}),
				mine("closed", map[string]any{"closedAt": "2026-11-02T00:00:00Z"}, map[string]any{}),
				staff("to_mark", map[string]any{"toApprove": 2}),
				staff("to_grade", map[string]any{"toGrade": 1}),
				staff("marks_ticked", map[string]any{"toApprove": 1, "approvalsCheckedOff": true}),
				staff("nothing_waiting", map[string]any{"toApprove": 0, "toGrade": 0}),
			}},
		}})
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{})

	res := callTool(t, session, "list_assignments", map[string]any{})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	var out listAssignmentsOut
	if err := json.Unmarshal([]byte(resultText(res)), &out); err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, a := range out.Assignments {
		ids = append(ids, a["id"].(string))
	}
	if want := []string{"open", "past_due", "to_mark", "to_grade"}; !slices.Equal(ids, want) {
		t.Fatalf("rows %v, want %v", ids, want)
	}
}

// Review finding 7 (D11, §7): get_assignment with pages renders pages as
// view_pages does, so that call takes the heavy class; without them it is a
// read, and the argument counts in any case the handler reads.
func TestHeavyWithPutsTheCallInTheHeavyClass(t *testing.T) {
	tool := boundTool{class: ratelimit.MCPRead, heavyWith: "pages"}
	for args, want := range map[string]ratelimit.MCPClass{
		`{"attempt_id":"att_1"}`:                ratelimit.MCPRead,
		`{"attempt_id":"att_1","pages":[1, 2]}`: ratelimit.MCPHeavy,
		`{"attempt_id":"att_1","Pages":[1]}`:    ratelimit.MCPHeavy,
		`{"attempt_id":"att_1","pages":null}`:   ratelimit.MCPRead,
	} {
		if got := tool.classOf(json.RawMessage(args)); got != want {
			t.Fatalf("%s: class %s, want %s", args, got, want)
		}
	}
	tools := (&tools{}).catalog()
	if got := tools["fetch"].heavyWith; got != "preview" {
		t.Fatalf("fetch heavyWith %q, want preview", got)
	}
	if got := tools["get_assignment"].heavyWith; got != "pages" {
		t.Fatalf("get_assignment heavyWith %q, want pages", got)
	}
}

// A 403 whose code says why (the chat's, the plan's limits, the account's
// states) reaches the agent with its message and what to do, from a huma
// route's errors or a raw handler's code; any other 403 and every 404 read
// "not found or not allowed" (§5).
func TestRouteRefusalsSayWhy(t *testing.T) {
	answer := func(status int, body string) string {
		rec := &recorder{header: http.Header{}, status: status}
		rec.body.WriteString(body)
		return newRouteErr(rec).Error()
	}
	for _, tc := range []struct {
		status     int
		body, want string
	}{
		{http.StatusForbidden, `{"status":403,"detail":"workspace limit exceeded","errors":[{"message":"workspace_limit_exceeded"}]}`,
			"workspace_limit_exceeded: workspace limit exceeded\nThe user already has as many workspaces as their plan allows, so none was made. Tell the user."},
		{http.StatusForbidden, `{"message":"material editor access required"}`, "not found or not allowed"},
		{http.StatusForbidden, `{"status":403,"detail":"insufficient workspace role"}`, "not found or not allowed"},
		{http.StatusNotFound, `{"code":"moved_out","message":"this file was moved"}`, "not found or not allowed"},
		// The app's words for kinds (Epo 2026-12-02), in a huma route's detail.
		{http.StatusUnprocessableEntity, `{"status":422,"title":"Unprocessable Entity","detail":"only a marked assignment is upload-only"}`,
			"status 422: only a graded quiz is answered by upload only"},
		{http.StatusUnprocessableEntity, `{"status":422,"detail":"an unmarked assignment has no quiz or time limit"}`,
			"status 422: an assignment has no quiz or time limit"},
	} {
		if got := answer(tc.status, tc.body); got != tc.want {
			t.Errorf("%d %s = %q, want %q", tc.status, tc.body, got, tc.want)
		}
	}
}

// An assignment is made without a graded quiz's attempts, marking and show
// answers, which it does not use: the form carries the values the app's
// dialog sends for them (Epo 2026-12-04, "yes shouldnt need those"), and the
// assignment it returns leaves them out.
func TestAssignmentIsMadeWithoutAGradedQuizsSettings(t *testing.T) {
	var form map[string]any
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/workspaces/ws_1/assignments", func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&form); err != nil {
			t.Error(err)
		}
		answer(w, http.StatusCreated, map[string]any{"id": "as_new", "workspaceId": "ws_1", "kind": "unmarked", "attempts": 1,
			"uploadOnly": false, "paperFile": false,
			"manage": map[string]any{"assignAll": true, "marking": "ai_approve", "showAnswers": "closed", "shuffle": false}})
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{})

	res := callTool(t, session, "save_assignment", map[string]any{"kind": "assignment", "workspace_id": "ws_1",
		"title": "Essay", "show_grades": "automatic", "assign_all": true, "draft": true})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	if form["attempts"] != 1.0 || form["marking"] != "ai_approve" || form["showAnswers"] != "closed" || form["draft"] != true {
		t.Fatalf("form = %v", form)
	}
	var out struct {
		Assignment map[string]any `json:"assignment"`
	}
	if err := json.Unmarshal([]byte(resultText(res)), &out); err != nil {
		t.Fatal(err)
	}
	if want := map[string]any{"assignAll": true}; out.Assignment["attempts"] != nil || out.Assignment["uploadOnly"] != nil || out.Assignment["paperFile"] != nil || !maps.Equal(out.Assignment["manage"].(map[string]any), want) {
		t.Fatalf("assignment = %v", out.Assignment)
	}
}

// Publishing with 5 or more lost canvas pictures is processing (Epo
// 2026-12-12): the agent is told the counts; a publish that went out says
// nothing more.
func TestAProcessingPublishSaysItsCounts(t *testing.T) {
	processing := map[string]any{"manage": map[string]any{"publishing": map[string]any{"done": 0, "total": 7}}}
	want := "Publishing is processing: 0 of 7 canvases drawn. Capy draws its lost canvas pictures and publishes it " +
		"after the last; read it with get_assignment to follow it."
	if got := publishingText(processing); got != want {
		t.Fatalf("processing: %q", got)
	}
	if got := publishingText(map[string]any{"manage": map[string]any{}}); got != "" {
		t.Fatalf("published: %q", got)
	}
}

// Epo 2026-12-14: MCP results carry no presigned links, so get_study and
// list_attempts drop their rows' signed workspace icons.
func TestStudyResultsCarryNoIconLinks(t *testing.T) {
	row := map[string]any{"workspaceId": "ws_1", "iconId": "waves-01", "iconImageUrl": "https://bucket.example.test/icon.png"}
	app := jsonApp(map[string]any{
		"/api/learning/overview": map[string]any{"next": []any{row}, "workspaces": []any{row}, "teaches": []any{row}},
		"/api/learning/continue": map[string]any{"items": []any{row}},
		"/api/learning/history":  map[string]any{"items": []any{row}, "more": false},
	})
	session := appSession(t, &fakeStore{accounts: map[string]string{"user_mcp": ""}}, app, nil, nil)
	for _, tool := range []string{"get_study", "list_attempts"} {
		res := callTool(t, session, tool, map[string]any{})
		if text := resultText(res); res.IsError || !strings.Contains(text, "waves-01") || strings.Contains(text, "iconImageUrl") {
			t.Fatalf("%s = %s", tool, text)
		}
	}
}
