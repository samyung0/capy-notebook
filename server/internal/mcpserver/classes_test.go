package mcpserver

import (
	"encoding/json"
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
	row := func(id, ws string) map[string]any { return map[string]any{"id": id, "workspaceId": ws, "pad": pad} }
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
	if got := tools["get_assignment"].heavyWith; got != "pages" {
		t.Fatalf("get_assignment heavyWith %q, want pages", got)
	}
}
