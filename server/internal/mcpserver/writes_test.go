package mcpserver

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// answer writes a route's JSON answer.
func answer(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// UAT tool testing 2026-12-03 (Epo, "Yes, make them"): a refusal an agent
// would misread says what went wrong: a retry of a file that has not failed,
// a bank past the plan's limit, and trashing a graded quiz's own quiz.
func TestRefusalsSayWhatWentWrong(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/files/f_ready/retry-processing", func(w http.ResponseWriter, r *http.Request) {
		answer(w, http.StatusConflict, map[string]any{"code": "revision_conflict", "message": "someone else changed this first"})
	})
	mux.HandleFunc("POST /api/item-banks", func(w http.ResponseWriter, r *http.Request) {
		answer(w, http.StatusConflict, map[string]any{"status": 409, "detail": "too many question banks",
			"errors": []any{map[string]any{"message": "item_bank_limit"}}})
	})
	mux.HandleFunc("DELETE /api/materials/m_own", func(w http.ResponseWriter, r *http.Request) {
		answer(w, http.StatusNotFound, map[string]any{"message": "not found"})
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, gradedQuizOf: map[string]string{"m_own": "as_quiz"}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{})

	for tool, tc := range map[string]struct {
		args map[string]any
		want string
	}{
		"retry_processing": {map[string]any{"file_id": "f_ready"}, "only a file whose processing failed is"},
		"save_bank": {map[string]any{"name": "One too many"},
			"item_bank_limit: too many question banks\nThe user owns as many question banks as their plan allows"},
		"trash_item": {map[string]any{"type": "material", "id": "m_own"}, "graded quiz as_quiz's own quiz"},
	} {
		res := callTool(t, session, tool, tc.args)
		if !res.IsError || !strings.Contains(resultText(res), tc.want) {
			t.Errorf("%s answered %q, want it to say %q", tool, resultText(res), tc.want)
		}
	}
}

// A trashed file leaves the assignments listing it until restored, so
// trash_item names them (Epo 2026-12-03, "Yes, make them").
func TestTrashNamesTheAssignmentsItLeaves(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("DELETE /api/files/f_1", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""},
		holding:   []store.MCPAssignmentRef{{ID: "as_essay", Title: "Essay"}},
		operation: &store.AgentOperation{Effect: &agenttools.ResourceEffect{TrashEpisodeID: "ep_1"}}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{})

	res := callTool(t, session, "trash_item", map[string]any{"type": "file", "id": "f_1"})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	var out trashItemOut
	if err := json.Unmarshal([]byte(resultText(res)), &out); err != nil {
		t.Fatal(err)
	}
	if out.EpisodeID != "ep_1" || !slices.Equal(out.HiddenFrom, st.holding) {
		t.Fatalf("trash_item = %+v", out)
	}
}

// delete_assignment runs the app's Delete (Epo 2026-12-03, "Delete any, like
// Canvas") and logs its row against the assignment's workspace.
func TestDeleteAssignmentRunsTheAppsDelete(t *testing.T) {
	var deleted []string
	mux := http.NewServeMux()
	mux.HandleFunc("DELETE /api/assignments/{id}", func(w http.ResponseWriter, r *http.Request) {
		deleted = append(deleted, r.PathValue("id"))
		w.WriteHeader(http.StatusNoContent)
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{})

	res := callTool(t, session, "delete_assignment", map[string]any{"assignment_id": "as_1"})
	if res.IsError {
		t.Fatal(resultText(res))
	}
	var out deleteAssignmentOut
	if err := json.Unmarshal([]byte(resultText(res)), &out); err != nil {
		t.Fatal(err)
	}
	if !out.Deleted || !slices.Equal(deleted, []string{"as_1"}) {
		t.Fatalf("delete_assignment = %+v, routes %v", out, deleted)
	}
	want := store.MCPWrite{Operation: "delete_assignment", WorkspaceID: "ws_1", Item: assignmentItem("as_1")}
	if len(st.writes) != 1 || st.writes[0].write != want || st.writes[0].outcome != "succeeded" {
		t.Fatalf("write rows = %+v", st.writes)
	}
}

// A publish whose lost canvas picture could not be drawn again (Epo
// 2026-12-12) fails with the route's words, which question and which step,
// and the trace id, as any failure ends; people's toast shows none of it.
func TestALostCanvasPictureFailsWithItsWords(t *testing.T) {
	mux := http.NewServeMux()
	const lost = "the picture of question 2's canvas is lost and could not be drawn again: " +
		"the new picture could not be stored; nothing was published"
	mux.HandleFunc("POST /api/assignments/as_1/publish", func(w http.ResponseWriter, r *http.Request) {
		answer(w, http.StatusServiceUnavailable, map[string]any{"detail": lost,
			"errors": []any{map[string]any{"message": "canvas_picture_failed"}}})
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{})
	res := callTool(t, session, "set_assignment_state", map[string]any{"assignment_id": "as_1", "state": "publish"})
	if text := resultText(res); !res.IsError ||
		!strings.HasPrefix(text, "set_assignment_state failed: "+lost+". Capy's logs hold the detail (trace ") {
		t.Fatal(text)
	}
}

// A publish whose picture redraw finds collab busy is collab's busy refusal
// (Epo 2026-12-12): the agent reads the approved busy words, as on every
// agent path, with no failure or trace.
func TestABusyRendererAtPublishIsABusyRefusal(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/assignments/as_1/publish", func(w http.ResponseWriter, r *http.Request) {
		answer(w, http.StatusServiceUnavailable, map[string]any{"detail": store.CollaborationBusyText,
			"errors": []any{map[string]any{"message": "collaboration_busy"}}})
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{})
	res := callTool(t, session, "set_assignment_state", map[string]any{"assignment_id": "as_1", "state": "publish"})
	if text := resultText(res); !res.IsError || text != "The server is busy; nothing was changed. Try again in a minute." {
		t.Fatal(text)
	}
}

// A bank write that fails says what landed (Epo 2026-12-07): nothing, or
// what it saved or removed before the failed step, whose outcome is not
// known. One that changed nothing for sure is logged unknown naming its bank
// (todo-question-banks-mcp.md §3.2, §3.3): save_bank's aim, and
// save_questions' c.aim set before its first route.
func TestBankWriteFailuresSayWhatLanded(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/item-banks/ib_1", func(w http.ResponseWriter, r *http.Request) {
		answer(w, http.StatusOK, store.ItemBank{ID: "ib_1", Name: "Cells", Role: store.BankOwner})
	})
	mux.HandleFunc("DELETE /api/item-banks/ib_1/questions/bq_0", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("DELETE /api/item-banks/ib_1/questions/bq_1", func(w http.ResponseWriter, r *http.Request) {
		answer(w, http.StatusInternalServerError, map[string]any{"message": "boom"})
	})
	posted := 0
	mux.HandleFunc("POST /api/item-banks/ib_1/questions", func(w http.ResponseWriter, r *http.Request) {
		if posted++; posted > 1 {
			answer(w, http.StatusInternalServerError, map[string]any{"message": "boom"})
			return
		}
		answer(w, http.StatusCreated, map[string]any{"id": "bq_new"})
	})
	mux.HandleFunc("GET /api/item-banks/ib_2", func(w http.ResponseWriter, r *http.Request) {
		answer(w, http.StatusInternalServerError, map[string]any{"message": "boom"})
	})
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	session := appSession(t, st, capyauth.Middleware(capyauth.Config{})(mux), nil, fakeBlob{})
	question := map[string]any{"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters",
		"parts": []any{map[string]any{"id": "p1", "blocks": []any{map[string]any{"type": "text", "text": "Name it"}},
			"answer": map[string]any{"type": "short", "accepted": []any{"osmosis"}}, "marks": 1, "solution": []any{}}}}
	for _, call := range []struct {
		tool    string
		args    map[string]any
		said    string
		unknown string // the bank an unknown row names; "" when a write landed
	}{
		{"save_bank", map[string]any{"bank_id": "ib_1", "remove_question_ids": []string{"bq_1"}},
			"save_bank failed: whether bq_1 was removed is not known; browse_bank shows the bank as it is now.", "ib_1"},
		{"save_questions", map[string]any{"bank_id": "ib_2", "questions": []any{question}},
			"save_questions failed: nothing was saved.", "ib_2"},
		{"save_bank", map[string]any{"bank_id": "ib_1", "remove_question_ids": []string{"bq_0", "bq_1", "bq_2"}},
			"save_bank failed: removed bq_0 for good; whether bq_1 was removed is not known, and the rest stay; " +
				"browse_bank shows the bank as it is now.", ""},
		{"save_questions", map[string]any{"bank_id": "ib_1", "questions": []any{question, question, question}},
			"save_questions failed: saved bq_new; whether questions[1] was saved is not known, and the rest were not " +
				"saved; browse_bank shows the bank as it is now.", ""},
	} {
		st.writes = nil
		res := callTool(t, session, call.tool, call.args)
		text := resultText(res)
		if !res.IsError || !strings.HasPrefix(text, call.said+" Capy's logs hold the detail (trace ") || len(st.writes) != 1 {
			t.Fatalf("%s = %s, activity %+v", call.tool, text, st.writes)
		}
		if call.unknown != "" {
			want := store.MCPWrite{Item: store.MCPItem{Kind: store.MCPItemBank, ID: call.unknown}}
			if st.writes[0].write != want || st.writes[0].outcome != store.MCPWriteUnknown {
				t.Fatalf("%s activity = %+v", call.tool, st.writes)
			}
		} else if st.writes[0].outcome != store.MCPWriteSucceeded {
			t.Fatalf("%s activity = %+v, want what landed", call.tool, st.writes)
		}
	}
}

// A bank write's refusal names the question once: by its id as
// questions.Validate does, its tags too, or by its place when it has no id
// (Epo 2026-12-08).
func TestBankQuestionRefusalNamesItOnce(t *testing.T) {
	question := func(edit func(map[string]any)) map[string]any {
		q := map[string]any{"id": "lvl", "stem": []any{}, "layout": "paper", "labels": "letters", "parts": []any{
			map[string]any{"id": "p1", "blocks": []any{map[string]any{"type": "text", "text": "Name it"}},
				"answer": map[string]any{"type": "short", "accepted": []any{"osmosis"}}, "marks": 1, "solution": []any{}}}}
		edit(q)
		return q
	}
	for _, tc := range []struct {
		edit func(map[string]any)
		want string
	}{
		{func(q map[string]any) { q["level"] = "bogus" }, "invalid question: question lvl: invalid level"},
		{func(q map[string]any) { q["tags"] = "ecology" }, "question lvl: tags is a list of text"},
		{func(q map[string]any) { q["id"] = "" }, "questions[2]: invalid question: invalid id"},
		// A bank holds no film yet (Epo 2026-12-21), in Rust's words.
		{func(q map[string]any) { q["stem"] = []any{map[string]any{"type": "film", "fileId": "f1"}} },
			"invalid question: question lvl: bank questions can't hold a film"},
		// A calculated part's text comes from its template, as in a quiz
		// (Epo 2026-12-21, "Bank template check").
		{func(q map[string]any) {
			p := q["parts"].([]any)[0].(map[string]any)
			p["calculation"] = `{"prompt":"Add {a}","variables":[{"name":"a","values":[1,2]}],"answers":[["a"]],"tolerance":0}`
			p["answer"] = map[string]any{"type": "short", "accepted": []any{"1"}}
			p["blocks"] = []any{map[string]any{"type": "text", "text": "Add 1"}, map[string]any{"type": "text", "text": "See the figure"}}
		}, "invalid question: part p1: a calculated part's text and explanation come from its calculation; " +
			"put figures, films and other content in the question's opening text (stem)"},
	} {
		if _, err := checkBankQuestion(question(tc.edit), 2); err == nil || err.Error() != tc.want {
			t.Errorf("got %v, want %q", err, tc.want)
		}
	}
}
