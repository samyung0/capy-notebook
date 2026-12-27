package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// mcpClass is a class beside the fixture's personal workspace: the
// fixture's user owns it, its editor teaches, its viewer and a second
// member learn, and its stranger is not in it. It holds a practice quiz of
// an open question and a multiple choice one.
type mcpClass struct {
	*mcpFixture
	class  store.Workspace
	quiz   store.Material
	member string
}

func newMCPClass(t *testing.T) *mcpClass {
	t.Helper()
	return addMCPClass(t, newMCPFixture(t, nil))
}

// addMCPClass adds the class to a fixture made otherwise.
func addMCPClass(t *testing.T, fixture *mcpFixture) *mcpClass {
	t.Helper()
	f := &mcpClass{mcpFixture: fixture}
	ctx := context.Background()
	f.member = f.user + "_member"
	f.addUser(t, f.member)
	var err error
	if f.class, err = f.st.CreateWorkspace(ctx, f.user, store.WorkspaceCreate{Name: "MCP class", Kind: store.WorkspaceClass,
		Tags: []store.TagRef{}}); err != nil {
		t.Fatal(err)
	}
	for user, role := range map[string]string{f.editor: "editor", f.viewer: "viewer", f.member: "viewer"} {
		if _, err := f.st.Pool().Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)`,
			f.class.ID, user, role); err != nil {
			t.Fatal(err)
		}
	}
	content, err := materialdoc.QuizDocument(json.RawMessage(`[`+
		`{"id":"q_open","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"q_open:part:1",`+
		`"blocks":[{"type":"text","text":"Explain osmosis."}],"answer":{"type":"open","accepted":[]},"marks":2,`+
		`"markscheme":[{"text":"Water moves across a membrane","marks":2}],"solution":[]}]},`+
		`{"id":"q_mcq","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"q_mcq:part:1",`+
		`"blocks":[{"type":"text","text":"Pick the second"}],"answer":{"type":"mcq","options":["a","b"],"correct":[1]},`+
		`"marks":1,"solution":[]}]}]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	if f.quiz, err = f.st.CreateMaterial(ctx, store.Material{CreatedBy: f.user, WorkspaceID: f.class.ID, Kind: "quiz",
		Title: "Osmosis practice", Content: content}); err != nil {
		t.Fatal(err)
	}
	return f
}

// app runs an app route as user with a session token, as the browser does.
func (f *mcpClass) app(t *testing.T, user, method, path string, body any, out any) {
	t.Helper()
	raw, _ := json.Marshal(body)
	if body == nil {
		raw = nil
	}
	rec := f.send("app.example.test", method, path, f.sessionTokenFor(t, user), string(raw), nil)
	if rec.Code >= http.StatusBadRequest {
		t.Fatalf("%s %s as %s = %d %s", method, path, user, rec.Code, rec.Body)
	}
	if out != nil {
		if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
			t.Fatal(err)
		}
	}
}

// takeQuiz starts and submits the graded quiz in the app as user, the
// open part answered with text, and returns the attempt with its questions'
// ids: a graded quiz's copy mints its own.
func (f *mcpClass) takeQuiz(t *testing.T, user, assignmentID, text string) (attempt, openQ, openPart string) {
	t.Helper()
	var started struct {
		ID        string `json:"id"`
		Questions []struct {
			ID    string `json:"id"`
			Parts []struct {
				ID string `json:"id"`
			} `json:"parts"`
		} `json:"questions"`
	}
	f.app(t, user, http.MethodPost, "/api/assignments/"+assignmentID+"/start", map[string]any{}, &started)
	openQ, openPart = started.Questions[0].ID, started.Questions[0].Parts[0].ID
	f.app(t, user, http.MethodPost, "/api/assignment-attempts/"+started.ID+"/submit", map[string]any{
		"answers": map[string]any{openPart: text, started.Questions[1].Parts[0].ID: []int{1}},
	}, nil)
	return started.ID, openQ, openPart
}

// refused calls a tool expecting a refusal and returns its text.
func mcpRefusal(t *testing.T, f *mcpClass, user, tool string, args map[string]any) string {
	t.Helper()
	text, isErr := callMCPTool(t, f.writeSession(t, user), tool, args, nil)
	if !isErr {
		t.Fatalf("%s %s as %s was not refused: %s", tool, args, user, text)
	}
	return text
}

type mcpAssignment struct {
	Assignment struct {
		ID           string  `json:"id"`
		WorkspaceID  string  `json:"workspaceId"`
		Kind         string  `json:"kind"`
		Title        string  `json:"title"`
		DueAt        *string `json:"dueAt"`
		Draft        bool    `json:"draft"`
		Closed       bool    `json:"closed"`
		ClosedAt     *string `json:"closedAt"`
		GradesHidden bool    `json:"gradesHidden"`
		Manage       *struct {
			QuizID    string `json:"quizId"`
			AssignAll bool   `json:"assignAll"`
			Marking   string `json:"marking"`
			ToApprove int    `json:"toApprove"`
		} `json:"manage"`
		Mine *struct {
			Done             bool    `json:"done"`
			CheckedOff       bool    `json:"checkedOff"`
			AttemptsUsed     int     `json:"attemptsUsed"`
			RunningAttemptID *string `json:"runningAttemptId"`
			CountedAttemptID *string `json:"countedAttemptId"`
			PaperHandedIn    bool    `json:"paperHandedIn"`
		} `json:"mine"`
	} `json:"assignment"`
	Created bool `json:"created"`
}

// §5 rows 22–26 and §9 (phase 3): a teacher's agent makes and publishes a
// graded quiz, a member submits it in the app, the agent reads the answers
// and marks them as a teacher's save and releases the grades, and the member
// then sees the marks and the comment; each write and read is in the owner's
// activity, named by the assignment.
func TestMCPClassToolsThroughTheGateway(t *testing.T) {
	f := newMCPClass(t)
	teacher := f.writeSession(t, f.user)

	// save_assignment names every setting at create: no defaults are taken.
	if text := mcpRefusal(t, f, f.user, "save_assignment", map[string]any{"kind": "graded_quiz", "quiz_id": f.quiz.ID,
		"title": "Osmosis"}); !strings.Contains(text, "creating needs") {
		t.Fatalf("a create without its settings = %s", text)
	}
	due := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	var made mcpAssignment
	callMCPTool(t, teacher, "save_assignment", map[string]any{"kind": "graded_quiz", "quiz_id": f.quiz.ID, "title": "Osmosis",
		"due_at": due, "attempts": 1, "assign_all": true, "marking": "manual", "show_answers": "submitted",
		"show_grades": "manual", "draft": true}, &made)
	quiz := made.Assignment
	if !made.Created || quiz.Kind != "graded_quiz" || !quiz.Draft || quiz.WorkspaceID != f.class.ID || quiz.Manage == nil ||
		quiz.Manage.QuizID == "" || quiz.Manage.QuizID == f.quiz.ID {
		t.Fatalf("graded quiz made = %+v", made)
	}
	var state struct {
		Assignment struct {
			Draft    bool    `json:"draft"`
			Closed   bool    `json:"closed"`
			ClosedAt *string `json:"closedAt"`
		} `json:"assignment"`
	}
	callMCPTool(t, teacher, "set_assignment_state", map[string]any{"assignment_id": quiz.ID, "state": "publish"}, &state)
	if state.Assignment.Draft {
		t.Fatalf("published = %+v", state)
	}
	// A change names only what changes; the rest stays as it was.
	callMCPTool(t, teacher, "save_assignment", map[string]any{"assignment_id": quiz.ID, "title": "Osmosis check"}, &made)
	if made.Created || made.Assignment.Title != "Osmosis check" || !made.Assignment.Manage.AssignAll ||
		made.Assignment.Manage.Marking != "manual" {
		t.Fatalf("renamed = %+v", made)
	}
	// An assignment in the class, for its members to tick.
	var task mcpAssignment
	callMCPTool(t, teacher, "save_assignment", map[string]any{"kind": "assignment", "workspace_id": f.class.ID,
		"title": "Read chapter 4", "due_at": due, "attempts": 1, "assign_all": true, "marking": "manual",
		"show_answers": "closed", "show_grades": "automatic"}, &task)
	if task.Assignment.Kind != "assignment" || task.Assignment.Draft || task.Assignment.DueAt == nil {
		t.Fatalf("task made = %+v", task)
	}
	// Review finding 2: null clears the due date, and the result says so.
	var undated mcpAssignment
	callMCPTool(t, teacher, "save_assignment", map[string]any{"assignment_id": task.Assignment.ID, "due_at": nil}, &undated)
	if undated.Assignment.DueAt != nil || undated.Assignment.Title != "Read chapter 4" {
		t.Fatalf("due date cleared = %+v", undated.Assignment)
	}
	// One graded on points, which staff grade per member.
	var graded mcpAssignment
	callMCPTool(t, teacher, "save_assignment", map[string]any{"kind": "assignment", "workspace_id": f.class.ID,
		"title": "Lab report", "attempts": 1, "assign_all": true, "marking": "manual", "show_answers": "closed",
		"show_grades": "automatic", "allow_uploads": true, "points": 10}, &graded)

	// The member submits in the app.
	attempt, openQ, openPart := f.takeQuiz(t, f.viewer, quiz.ID, "Water crosses a membrane.")

	// list_assignments: the class's pending list holds the quiz, the To do
	// names its class.
	var list struct {
		Assignments []map[string]any `json:"assignments"`
	}
	callMCPTool(t, teacher, "list_assignments", map[string]any{"workspace_id": f.class.ID, "pending": true}, &list)
	if len(list.Assignments) != 1 || list.Assignments[0]["id"] != quiz.ID {
		t.Fatalf("pending = %+v", list.Assignments)
	}
	callMCPTool(t, f.session(t, f.member), "list_assignments", nil, &list)
	if len(list.Assignments) != 3 || list.Assignments[0]["workspaceName"] != "MCP class" {
		t.Fatalf("a member's To do = %+v", list.Assignments)
	}

	// get_assignment: the report names the attempt and the answer waiting.
	var report struct {
		Report struct {
			Members []struct {
				UserID    string  `json:"userId"`
				AttemptID *string `json:"attemptId"`
			} `json:"members"`
			Questions []map[string]any `json:"questions"`
			Answers   []struct {
				AttemptID  string `json:"attemptId"`
				QuestionID string `json:"questionId"`
				Waiting    bool   `json:"waiting"`
			} `json:"answers"`
		} `json:"report"`
	}
	callMCPTool(t, teacher, "get_assignment", map[string]any{"assignment_id": quiz.ID}, &report)
	waiting := slices.IndexFunc(report.Report.Answers, func(a struct {
		AttemptID  string `json:"attemptId"`
		QuestionID string `json:"questionId"`
		Waiting    bool   `json:"waiting"`
	}) bool {
		return a.Waiting
	})
	if len(report.Report.Questions) != 2 || waiting < 0 || report.Report.Answers[waiting].AttemptID != attempt ||
		report.Report.Answers[waiting].QuestionID != openQ {
		t.Fatalf("report = %+v", report.Report)
	}
	// With attempt_id: each question with the member's answers beside it.
	var read struct {
		Attempt   map[string]any `json:"attempt"`
		Questions []struct {
			Question map[string]any `json:"question"`
			Answers  map[string]any `json:"answers"`
		} `json:"questions"`
	}
	callMCPTool(t, teacher, "get_assignment", map[string]any{"attempt_id": attempt}, &read)
	if len(read.Questions) != 2 || read.Questions[0].Answers[openPart] != "Water crosses a membrane." ||
		read.Attempt["userId"] != f.viewer || read.Attempt["questions"] != nil {
		t.Fatalf("attempt read = %+v", read)
	}

	// set_marks: a teacher's save, then a second save without a comment keeps it.
	var marked struct {
		WaitingAnswers int    `json:"waiting_answers"`
		Comment        string `json:"comment"`
		Parts          []struct {
			PartID  string   `json:"part_id"`
			Awarded *float64 `json:"awarded"`
		} `json:"parts"`
	}
	// Review finding 9: a save with neither marks nor a comment would only
	// re-sign the comment, so it is refused.
	if text := mcpRefusal(t, f, f.user, "set_marks", map[string]any{"attempt_id": attempt, "question_id": openQ}); !strings.Contains(text, "give parts or comment") {
		t.Fatalf("an empty save = %s", text)
	}
	callMCPTool(t, teacher, "set_marks", map[string]any{"attempt_id": attempt, "question_id": openQ,
		"parts": []any{map[string]any{"part_id": openPart, "items": []float64{2}}}, "comment": "  Clear.\n"}, &marked)
	if marked.WaitingAnswers != 0 || marked.Comment != "Clear." || len(marked.Parts) != 1 || *marked.Parts[0].Awarded != 2 {
		t.Fatalf("marked = %+v", marked)
	}
	callMCPTool(t, f.writeSession(t, f.editor), "set_marks", map[string]any{"attempt_id": attempt, "question_id": openQ,
		"parts": []any{map[string]any{"part_id": openPart, "items": []float64{1.5}}}}, &marked)
	if marked.Comment != "Clear." || *marked.Parts[0].Awarded != 1.5 {
		t.Fatalf("an editor's second mark = %+v", marked)
	}

	// The member's agent reads their attempt only once the quiz has closed
	// with its grades shown (Epo 2026-12-02): not while they wait for
	// release, nor released while it is open.
	member := f.session(t, f.viewer)
	ownHeld := func(when string) {
		t.Helper()
		if text := mcpRefusal(t, f, f.viewer, "get_assignment", map[string]any{"attempt_id": attempt}); !strings.Contains(text, "own submitted work") {
			t.Fatalf("%s the member reads their attempt: %s", when, text)
		}
	}
	memberView := func() map[string]any {
		t.Helper()
		var own struct {
			Attempt   map[string]any `json:"attempt"`
			Questions []struct {
				Question map[string]any `json:"question"`
			} `json:"questions"`
		}
		callMCPTool(t, member, "get_assignment", map[string]any{"attempt_id": attempt}, &own)
		own.Attempt["question"] = own.Questions[0].Question
		return own.Attempt
	}
	ownHeld("before release")
	callMCPTool(t, teacher, "set_assignment_state", map[string]any{"assignment_id": quiz.ID, "state": "release_grades"}, nil)
	ownHeld("released, still open,")
	callMCPTool(t, teacher, "set_assignment_state", map[string]any{"assignment_id": quiz.ID, "state": "close"}, &state)
	if !state.Assignment.Closed || state.Assignment.ClosedAt == nil {
		t.Fatalf("closed = %+v", state)
	}
	shown := memberView()
	part := shown["question"].(map[string]any)["parts"].([]any)[0].(map[string]any)
	if shown["gradesHidden"] != false || shown["question"].(map[string]any)["comment"] != "Clear." || part["awarded"] != 1.5 {
		t.Fatalf("closed and released, the member sees = %+v", shown)
	}
	state.Assignment.ClosedAt = nil
	callMCPTool(t, teacher, "set_assignment_state", map[string]any{"assignment_id": quiz.ID, "state": "reopen"}, &state)
	if state.Assignment.Closed || state.Assignment.ClosedAt != nil {
		t.Fatalf("reopened = %+v", state)
	}
	ownHeld("reopened,")
	// A member's points grade.
	var grade struct {
		Points *float64 `json:"points"`
	}
	callMCPTool(t, teacher, "set_marks", map[string]any{"assignment_id": graded.Assignment.ID, "user_id": f.viewer,
		"points": 7.5}, &grade)
	if grade.Points == nil || *grade.Points != 7.5 {
		t.Fatalf("graded = %+v", grade)
	}

	// A member ticks their own plain assignment: its tick is its done.
	callMCPTool(t, f.writeSession(t, f.viewer), "set_assignment_state", map[string]any{"assignment_id": task.Assignment.ID,
		"state": "done"}, nil)
	var mine mcpAssignment
	callMCPTool(t, member, "get_assignment", map[string]any{"assignment_id": task.Assignment.ID}, &mine)
	if mine.Assignment.Mine == nil || !mine.Assignment.Mine.Done || mine.Assignment.Manage != nil {
		t.Fatalf("a member's own assignment = %+v", mine.Assignment)
	}
	callMCPTool(t, f.writeSession(t, f.viewer), "set_assignment_state", map[string]any{"assignment_id": task.Assignment.ID,
		"state": "not_done"}, nil)
	mine = mcpAssignment{}
	callMCPTool(t, member, "get_assignment", map[string]any{"assignment_id": task.Assignment.ID}, &mine)
	if mine.Assignment.Mine == nil || mine.Assignment.Mine.Done {
		t.Fatalf("a member's unticked assignment = %+v", mine.Assignment)
	}

	// Each write, and each read of the class, is in its owner's activity,
	// named by the assignment, a graded quiz's kind marked.
	page := f.activity(t, f.user, "/api/workspaces/"+f.class.ID+"/mcp-calls")
	var writes []string
	for _, row := range page.Items {
		if row.Kind == "write" {
			kind := map[bool]string{true: "marked", false: "unmarked"}[*row.ItemID == quiz.ID]
			if *row.ItemKind != store.MCPItemAssignment || row.ItemName == nil || row.Outcome != "succeeded" ||
				row.AssignmentKind == nil || *row.AssignmentKind != kind {
				t.Fatalf("write row = %+v", row)
			}
			writes = append(writes, *row.Operation)
		}
	}
	slices.Reverse(writes)
	if want := []string{"create_assignment", "publish_assignment", "update_assignment", "create_assignment",
		"update_assignment", "create_assignment", "set_marks", "set_marks", "release_grades", "close_assignment",
		"reopen_assignment", "set_grade", "set_done", "set_not_done"}; !slices.Equal(writes, want) {
		t.Fatalf("writes = %v, want %v", writes, want)
	}
	reads := map[string]bool{}
	for _, row := range page.Items {
		if row.Kind == "read" {
			reads[row.Tool] = true
		}
	}
	if !reads["list_assignments"] || !reads["get_assignment"] {
		t.Fatalf("reads = %v", reads)
	}
}

// §9's matrix for the class tools: a member's connection is refused every
// staff action and every other member's work, a stranger reads nothing of
// the class, and a personal workspace has no assignments. Every refusal
// reads "not found or not allowed", as the routes answer 404 or 403.
func TestMCPClassToolsAuthorizationMatrix(t *testing.T) {
	f := newMCPClass(t)
	due := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	var made mcpAssignment
	callMCPTool(t, f.writeSession(t, f.editor), "save_assignment", map[string]any{"kind": "graded_quiz", "quiz_id": f.quiz.ID,
		"title": "Osmosis", "due_at": due, "attempts": 1, "assign_all": true, "marking": "manual",
		"show_answers": "submitted", "show_grades": "automatic"}, &made)
	quiz := made.Assignment.ID
	attempt, openQ, openPart := f.takeQuiz(t, f.member, quiz, "Diffusion of water.")

	staffActions := []struct {
		tool string
		args map[string]any
	}{
		{"save_assignment", map[string]any{"assignment_id": quiz, "title": "Mine now"}},
		{"save_assignment", map[string]any{"kind": "assignment", "workspace_id": f.class.ID, "title": "x", "attempts": 1,
			"assign_all": true, "marking": "manual", "show_answers": "closed", "show_grades": "automatic"}},
		{"save_assignment", map[string]any{"kind": "graded_quiz", "quiz_id": f.quiz.ID, "title": "x", "due_at": due, "attempts": 1,
			"assign_all": true, "marking": "manual", "show_answers": "closed", "show_grades": "automatic"}},
		{"set_assignment_state", map[string]any{"assignment_id": quiz, "state": "publish"}},
		{"set_assignment_state", map[string]any{"assignment_id": quiz, "state": "republish"}},
		{"set_assignment_state", map[string]any{"assignment_id": quiz, "state": "close"}},
		{"set_assignment_state", map[string]any{"assignment_id": quiz, "state": "release_grades"}},
		{"set_marks", map[string]any{"attempt_id": attempt, "question_id": openQ, "comment": "x",
			"parts": []any{map[string]any{"part_id": openPart, "items": []float64{2}}}}},
		{"get_study", map[string]any{"workspace_id": f.class.ID, "member_id": f.member}},
	}
	for _, user := range []string{f.viewer, f.member, f.stranger} {
		for _, action := range staffActions {
			if text := mcpRefusal(t, f, user, action.tool, action.args); text != "not found or not allowed" {
				t.Fatalf("%s %s as %s = %s", action.tool, action.args, user, text)
			}
		}
	}
	// A learner never reads another member's attempt or the report; a
	// stranger reads nothing.
	for _, user := range []string{f.viewer, f.stranger} {
		if text := mcpRefusal(t, f, user, "get_assignment", map[string]any{"attempt_id": attempt}); text != "not found or not allowed" {
			t.Fatalf("%s reads another's attempt = %s", user, text)
		}
	}
	var learner mcpAssignment
	callMCPTool(t, f.session(t, f.viewer), "get_assignment", map[string]any{"assignment_id": quiz}, &learner)
	if learner.Assignment.Manage != nil {
		t.Fatalf("a member reads staff's side = %+v", learner.Assignment)
	}
	if text := mcpRefusal(t, f, f.viewer, "get_assignment", map[string]any{"assignment_id": quiz, "cursor": "1"}); !strings.Contains(text, "report") {
		t.Fatalf("a member pages the report = %s", text)
	}
	if text := mcpRefusal(t, f, f.stranger, "list_assignments", map[string]any{"workspace_id": f.class.ID}); text != "not found or not allowed" {
		t.Fatalf("a stranger lists the class = %s", text)
	}
	// A personal workspace has no assignments.
	if text := mcpRefusal(t, f, f.user, "save_assignment", map[string]any{"kind": "assignment", "workspace_id": f.ws.ID, "title": "x",
		"attempts": 1, "assign_all": true, "marking": "manual", "show_answers": "closed", "show_grades": "automatic"}); text != "not found or not allowed" {
		t.Fatalf("an assignment in a personal workspace = %s", text)
	}
	// A stranger ticks nothing of the class.
	if text := mcpRefusal(t, f, f.stranger, "set_assignment_state", map[string]any{"assignment_id": quiz, "state": "done"}); text != "not found or not allowed" {
		t.Fatalf("a stranger ticks = %s", text)
	}
	// The editor marks as the owner does.
	callMCPTool(t, f.writeSession(t, f.editor), "set_marks", map[string]any{"attempt_id": attempt, "question_id": openQ,
		"parts": []any{map[string]any{"part_id": openPart, "items": []float64{1}}}, "comment": ""}, nil)
	// No write a refusal stopped is in the activity.
	for _, row := range f.activity(t, f.user, "/api/workspaces/"+f.class.ID+"/mcp-calls").Items {
		if row.Kind == "write" && row.UserID != f.editor {
			t.Fatalf("a refused write left a row: %+v", row)
		}
	}
}

// tickFixture is a class with a plain assignment, one taking files and a
// graded quiz, each given to every member and published by its owner.
func tickFixture(t *testing.T) (f *mcpClass, plain, files, quiz string) {
	t.Helper()
	f = newMCPClass(t)
	teacher := f.writeSession(t, f.user)
	due := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	create := func(args map[string]any) string {
		t.Helper()
		maps.Copy(args, map[string]any{"due_at": due, "attempts": 1, "assign_all": true, "marking": "manual",
			"show_answers": "closed", "show_grades": "automatic"})
		var made mcpAssignment
		callMCPTool(t, teacher, "save_assignment", args, &made)
		return made.Assignment.ID
	}
	plain = create(map[string]any{"kind": "assignment", "workspace_id": f.class.ID, "title": "Read chapter 4"})
	files = create(map[string]any{"kind": "assignment", "workspace_id": f.class.ID, "title": "Lab report",
		"allow_uploads": true})
	quiz = create(map[string]any{"kind": "graded_quiz", "quiz_id": f.quiz.ID, "title": "Osmosis"})
	return f, plain, files, quiz
}

// rowIDs are the ids of list_assignments' rows, each of the kind it names.
func rowIDs(t *testing.T, s *mcp.ClientSession, args map[string]any) map[string]string {
	t.Helper()
	var list struct {
		Assignments []struct {
			ID   string `json:"id"`
			Kind string `json:"kind"`
		} `json:"assignments"`
	}
	callMCPTool(t, s, "list_assignments", args, &list)
	kinds := map[string]string{}
	for _, row := range list.Assignments {
		kinds[row.ID] = row.Kind
	}
	return kinds
}

// set_assignment_state's done and not_done are the app's To do tick (Epo
// 2026-12-02, "do exactly what todo tick does"): a plain assignment's tick
// is its done; an assignment taking files and a graded quiz are only checked
// off To do, nothing handed in or submitted, and show on its Done tab. What
// the app offers no tick for (canTick) is refused: a closed item, and
// not_done on work submitted.
func TestMCPTodoTickIsTheAppsTick(t *testing.T) {
	f, plain, files, quiz := tickFixture(t)
	member := f.writeSession(t, f.viewer)
	tick := func(id, state string) mcpAssignment {
		t.Helper()
		callMCPTool(t, member, "set_assignment_state", map[string]any{"assignment_id": id, "state": state}, nil)
		var read mcpAssignment
		callMCPTool(t, member, "get_assignment", map[string]any{"assignment_id": id}, &read)
		if read.Assignment.Mine == nil {
			t.Fatalf("%s has no mine: %+v", id, read.Assignment)
		}
		return read
	}
	if mine := tick(plain, "done").Assignment.Mine; !mine.Done || mine.CheckedOff {
		t.Fatalf("a plain assignment ticked = %+v", mine)
	}
	if mine := tick(plain, "not_done").Assignment.Mine; mine.Done {
		t.Fatalf("a plain assignment put back = %+v", mine)
	}
	// A file added to the hand-in, not handed in: the tick hands nothing in.
	f.handIn(t, f.viewer, "", files, "draft.pdf")
	for _, id := range []string{files, quiz} {
		if mine := tick(id, "done").Assignment.Mine; mine.Done || !mine.CheckedOff || mine.AttemptsUsed != 0 ||
			mine.RunningAttemptID != nil || mine.PaperHandedIn {
			t.Fatalf("%s checked off = %+v", id, mine)
		}
	}
	done := rowIDs(t, member, map[string]any{"done": true})
	if done[files] != "assignment" || done[quiz] != "graded_quiz" {
		t.Fatalf("the Done tab = %v", done)
	}
	if mine := tick(files, "not_done").Assignment.Mine; mine.Done || mine.CheckedOff {
		t.Fatalf("an assignment taking files put back = %+v", mine)
	}
	// Submitted, a graded quiz stays done: not_done says so.
	f.takeQuiz(t, f.viewer, quiz, "Water crosses a membrane.")
	if text := mcpRefusal(t, f, f.viewer, "set_assignment_state", map[string]any{"assignment_id": quiz,
		"state": "not_done"}); !strings.HasPrefix(text, "submitted: ") {
		t.Fatalf("not_done on a submitted quiz = %s", text)
	}
	// Closed, nothing ticks.
	callMCPTool(t, f.writeSession(t, f.user), "set_assignment_state", map[string]any{"assignment_id": files,
		"state": "close"}, nil)
	if text := mcpRefusal(t, f, f.viewer, "set_assignment_state", map[string]any{"assignment_id": files,
		"state": "done"}); !strings.HasPrefix(text, "assignment_closed: ") {
		t.Fatalf("done on a closed assignment = %s", text)
	}
}

// Epo 2026-12-02 ("shouldnt the naming conform"): list_assignments' kind
// filter takes the app's names, in a class and on the Done tab; a member's
// profile names its assignments' kinds so; and a route's refusal reaches the
// agent in the app's words.
func TestMCPClassToolsSpeakTheAppsWords(t *testing.T) {
	f, plain, files, quiz := tickFixture(t)
	teacher := f.writeSession(t, f.user)
	assignments := rowIDs(t, teacher, map[string]any{"workspace_id": f.class.ID, "kind": "assignment"})
	if len(assignments) != 2 || assignments[plain] != "assignment" || assignments[files] != "assignment" {
		t.Fatalf("the class's assignments = %v", assignments)
	}
	if quizzes := rowIDs(t, teacher, map[string]any{"workspace_id": f.class.ID, "kind": "graded_quiz"}); len(quizzes) != 1 ||
		quizzes[quiz] != "graded_quiz" {
		t.Fatalf("the class's graded quizzes = %v", quizzes)
	}
	member := f.writeSession(t, f.viewer)
	for _, id := range []string{plain, quiz} {
		callMCPTool(t, member, "set_assignment_state", map[string]any{"assignment_id": id, "state": "done"}, nil)
	}
	if done := rowIDs(t, member, map[string]any{"done": true, "kind": "graded_quiz"}); len(done) != 1 || done[quiz] == "" {
		t.Fatalf("the Done tab's graded quizzes = %v", done)
	}
	// The routes' own names are not MCP's.
	if text := mcpRefusal(t, f, f.user, "list_assignments", map[string]any{"workspace_id": f.class.ID,
		"kind": "marked"}); !strings.Contains(text, "marked does not equal any of") {
		t.Fatalf("a route's kind = %s", text)
	}
	var profile struct {
		Assignments []struct {
			ID   string `json:"id"`
			Kind string `json:"kind"`
		} `json:"assignments"`
	}
	callMCPTool(t, teacher, "get_study", map[string]any{"workspace_id": f.class.ID, "member_id": f.viewer}, &profile)
	kinds := map[string]string{}
	for _, row := range profile.Assignments {
		kinds[row.ID] = row.Kind
	}
	if kinds[plain] != "assignment" || kinds[quiz] != "graded_quiz" {
		t.Fatalf("a member's profile = %v", kinds)
	}
	// The route says "this assignment is not graded".
	if text := mcpRefusal(t, f, f.user, "set_marks", map[string]any{"assignment_id": plain, "user_id": f.viewer,
		"points": 1}); !strings.HasSuffix(text, ": this is not a published graded assignment (one with points)") {
		t.Fatalf("a grade on an ungraded assignment = %s", text)
	}
}

// §5 rows 27 and 28 (D8): the study reads return what the learner's Study
// and History pages show, staff read the members' standings and one
// member's profile, and a learner reads no other member's (D9).
func TestMCPStudyTools(t *testing.T) {
	f := newMCPClass(t)
	// The member practises the class's quiz in the app.
	f.app(t, f.member, http.MethodPost, "/api/quizzes/"+f.quiz.ID+"/check", map[string]any{
		"questionId": "q_mcq", "answers": map[string]any{"q_mcq:part:1": []int{1}},
	}, nil)

	learner := f.session(t, f.member)
	var overview map[string]any
	callMCPTool(t, learner, "get_study", nil, &overview)
	if overview["view"] != "overview" || overview["workspaces"] == nil || overview["continue"] == nil {
		t.Fatalf("overview = %+v", overview)
	}
	var study map[string]any
	callMCPTool(t, learner, "get_study", map[string]any{"workspace_id": f.class.ID}, &study)
	if study["view"] != "learner" || study["topics"] == nil || study["practice_items"] == nil {
		t.Fatalf("a learner's study = %+v", study)
	}
	var wrong map[string]any
	callMCPTool(t, learner, "get_study", map[string]any{"workspace_id": f.class.ID, "list": "wrong"}, &wrong)
	if wrong["view"] != "questions" {
		t.Fatalf("frequently wrong = %+v", wrong)
	}
	if text, isErr := callMCPTool(t, learner, "get_study", map[string]any{"workspace_id": f.class.ID, "member_id": f.viewer}, nil); !isErr ||
		text != "not found or not allowed" {
		t.Fatalf("a learner reads another member = %s", text)
	}

	var history struct {
		Attempts []map[string]any `json:"attempts"`
	}
	callMCPTool(t, learner, "list_attempts", nil, &history)
	if len(history.Attempts) != 1 || history.Attempts[0]["kind"] != "quiz" || history.Attempts[0]["materialId"] != f.quiz.ID {
		t.Fatalf("history = %+v", history.Attempts)
	}
	practised, _ := history.Attempts[0]["id"].(string)
	var result struct {
		View      string `json:"view"`
		Questions []struct {
			Answers map[string]any `json:"answers"`
		} `json:"questions"`
	}
	callMCPTool(t, learner, "list_attempts", map[string]any{"attempt_id": practised}, &result)
	if result.View != "attempt_result" || len(result.Questions) == 0 {
		t.Fatalf("attempt result = %+v", result)
	}
	if text, isErr := callMCPTool(t, f.session(t, f.viewer), "list_attempts", map[string]any{"attempt_id": practised}, nil); !isErr ||
		text != "not found or not allowed" {
		t.Fatalf("another member reads the attempt = %s", text)
	}

	teacher := f.session(t, f.editor)
	var staff map[string]any
	callMCPTool(t, teacher, "get_study", map[string]any{"workspace_id": f.class.ID}, &staff)
	members, _ := staff["members"].([]any)
	if staff["view"] != "staff" || len(members) != 2 {
		t.Fatalf("staff's study = %+v", staff)
	}
	var profile map[string]any
	callMCPTool(t, teacher, "get_study", map[string]any{"workspace_id": f.class.ID, "member_id": f.member}, &profile)
	if profile["view"] != "member" || profile["userId"] != f.member {
		t.Fatalf("a member's profile = %+v", profile)
	}

	// Each read of the class is in its owner's log.
	tools := map[string]bool{}
	for _, row := range f.activity(t, f.user, "/api/workspaces/"+f.class.ID+"/mcp-calls").Items {
		tools[row.Tool] = true
	}
	if !tools["get_study"] || !tools["list_attempts"] {
		t.Fatalf("reads = %v", tools)
	}
}

// Review finding 3: get_study picks the staff view by the persisted role, as
// the app's Study page and the members routes do: a class's link editor
// reads their own study, and a frozen owner still reads the members'.
func TestMCPGetStudyFollowsTheWorkspaceRole(t *testing.T) {
	f := newMCPClass(t)
	ctx := context.Background()
	if _, err := f.st.Pool().Exec(ctx, `UPDATE workspaces SET privacy='link', share_role='editor' WHERE id=$1`, f.class.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO workspace_link_grants (workspace_id, user_id) VALUES ($1, $2)`,
		f.class.ID, f.stranger); err != nil {
		t.Fatal(err)
	}
	var study map[string]any
	callMCPTool(t, f.session(t, f.stranger), "get_study", map[string]any{"workspace_id": f.class.ID}, &study)
	if study["view"] != "learner" {
		t.Fatalf("a link editor's study = %+v", study)
	}
	f.freeze(t, f.user)
	callMCPTool(t, f.session(t, f.user), "get_study", map[string]any{"workspace_id": f.class.ID}, &study)
	if members, _ := study["members"].([]any); study["view"] != "staff" || len(members) != 2 {
		t.Fatalf("a frozen owner's study = %+v", study)
	}
}

// Review finding 7 (§7, D11): get_assignment with pages renders pages as
// view_pages does, so it takes the heavy class; without pages it is a read.
func TestMCPGetAssignmentPagesTakeTheHeavyClass(t *testing.T) {
	f := newMCPFixture(t, func(_ *mcpGateway, c *Config) {
		c.RateLimit.MCPHeavy = ratelimit.Rule{Limit: 1, Window: time.Hour}
	})
	s := f.session(t, f.user)
	pages := map[string]any{"attempt_id": "att_none", "pages": []int{1}}
	if text, _ := callMCPTool(t, s, "get_assignment", pages, nil); text != "not found or not allowed" {
		t.Fatalf("first call with pages = %s", text)
	}
	if text, _ := callMCPTool(t, s, "get_assignment", pages, nil); !strings.Contains(text, `"code":"rate_limited"`) {
		t.Fatalf("second call with pages = %s", text)
	}
	if text, _ := callMCPTool(t, s, "get_assignment", map[string]any{"attempt_id": "att_none"}, nil); text != "not found or not allowed" {
		t.Fatalf("a call without pages = %s", text)
	}
}

// Epo 2026-12-02: a member's agent reads nothing of a graded quiz live for
// them, on every path: their running attempt (and its pages), the quiz's own
// quiz, its paper (download, fetch in every part, page views, a search by
// id, copies); a search leaves its passages out, and the assignment's details
// name no file. Staff read it all, an unmarked assignment's files stay
// readable, and once submitted the paper reads as the app allows while their
// own attempt waits for the close.
func TestMCPLiveGradedQuizIsHeldBack(t *testing.T) {
	pipelined, retrieval := newMCPPipelineFixture(t, nil)
	f := addMCPClass(t, pipelined)
	ctx := context.Background()
	teacher := f.writeSession(t, f.user)
	due := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	var made mcpAssignment
	callMCPTool(t, teacher, "save_assignment", map[string]any{"kind": "graded_quiz", "quiz_id": f.quiz.ID, "title": "Osmosis",
		"due_at": due, "attempts": 1, "assign_all": true, "marking": "manual", "show_answers": "submitted",
		"show_grades": "automatic"}, &made)
	quiz := made.Assignment
	var task mcpAssignment
	callMCPTool(t, teacher, "save_assignment", map[string]any{"kind": "assignment", "workspace_id": f.class.ID,
		"title": "Read", "due_at": due, "attempts": 1, "assign_all": true, "marking": "manual",
		"show_answers": "closed", "show_grades": "automatic"}, &task)
	paper := f.uploadTo(t, f.user, f.class.ID, "paper.pdf", false)
	reading := f.uploadTo(t, f.user, f.class.ID, "reading.pdf", false)
	if _, err := f.st.Pool().Exec(ctx, `UPDATE files SET preview='{"text":"1. Explain osmosis."}' WHERE id=$1`, paper.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO assignment_files (assignment_id, file_id, position)
		VALUES ($1, $2, 0), ($3, $4, 0)`, quiz.ID, paper.ID, task.Assignment.ID, reading.ID); err != nil {
		t.Fatal(err)
	}
	// A film members see in Files, downloadable until the quiz shows it; a link
	// made before stops too (Epo 2026-12-23, "Every film in the quiz").
	film := "f_live_film"
	if _, _, err := f.blobs.Put("films/"+film, strings.NewReader("film")); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO files (id, workspace_id, user_id, name, kind, status, size_bytes, blob_path)
		VALUES ($1,$2,$3,'class.cmv','film','ready',500,'films/'||$1)`, film, f.class.ID, f.user); err != nil {
		t.Fatal(err)
	}
	var link struct {
		URL string `json:"url"`
	}
	callMCPTool(t, f.session(t, f.member), "download_file", map[string]any{"file_id": film}, &link)
	if rec := f.fetch(link.URL); rec.Code != http.StatusFound {
		t.Fatalf("the film before the quiz shows it = %d", rec.Code)
	}
	if _, err := f.st.Pool().Exec(ctx, `UPDATE assignments SET questions=jsonb_set(questions, '{0,stem}',
		jsonb_build_array(jsonb_build_object('type','film','fileId',$2::text))) WHERE id=$1`, quiz.ID, film); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO file_links (file_id, assignment_id, opens) VALUES ($2, $1, true)`, quiz.ID, film); err != nil {
		t.Fatal(err)
	}
	if rec := f.fetch(link.URL); rec.Code != http.StatusForbidden {
		t.Fatalf("an earlier link to a live quiz's film = %d", rec.Code)
	}
	var started struct {
		ID string `json:"id"`
	}
	f.app(t, f.member, http.MethodPost, "/api/assignments/"+quiz.ID+"/start", map[string]any{}, &started)

	held := func(user, tool string, args map[string]any) {
		t.Helper()
		if text := mcpRefusal(t, f, user, tool, args); !strings.Contains(text, "graded quiz the user has not submitted yet") {
			t.Fatalf("%s %v as %s = %s", tool, args, user, text)
		}
	}
	for _, call := range []struct {
		tool string
		args map[string]any
	}{
		{"get_assignment", map[string]any{"attempt_id": started.ID}},
		{"get_assignment", map[string]any{"attempt_id": started.ID, "pages": []int{1}}},
		{"download_file", map[string]any{"file_id": paper.ID}},
		{"fetch", map[string]any{"id": paper.ID}},
		{"fetch", map[string]any{"id": paper.ID, "part": "annotations"}},
		{"fetch", map[string]any{"id": quiz.Manage.QuizID}},
		{"fetch", map[string]any{"id": quiz.Manage.QuizID, "format": "plate"}},
		{"view_pages", map[string]any{"file_id": paper.ID, "pages": []int{1}}},
		{"search", map[string]any{"query": "osmosis", "file_ids": []string{reading.ID, paper.ID}}},
		{"copy_item", map[string]any{"type": "file", "id": paper.ID, "workspace_id": "none", "name": "Mine"}},
		{"download_file", map[string]any{"file_id": film}},
		{"fetch", map[string]any{"id": film}},
		{"view_pages", map[string]any{"file_id": film, "pages": []int{1}}},
		{"search", map[string]any{"query": "osmosis", "file_ids": []string{reading.ID, film}}},
		{"copy_item", map[string]any{"type": "file", "id": film, "workspace_id": "none", "name": "Mine"}},
	} {
		held(f.member, call.tool, call.args)
	}
	// Open and not started holds it too.
	held(f.viewer, "download_file", map[string]any{"file_id": paper.ID})
	// The History never held a graded quiz's attempt.
	if text := mcpRefusal(t, f, f.member, "list_attempts", map[string]any{"attempt_id": started.ID}); text != "not found or not allowed" {
		t.Fatalf("list_attempts on the running attempt = %s", text)
	}
	retrieval.mu.Lock()
	retrieval.hits = []string{paper.ID, reading.ID}
	retrieval.mu.Unlock()
	var found struct {
		Results []struct {
			ID string `json:"id"`
		} `json:"results"`
	}
	callMCPTool(t, f.session(t, f.member), "search", map[string]any{"query": "osmosis"}, &found)
	if len(found.Results) != 1 || found.Results[0].ID != reading.ID {
		t.Fatalf("a member's search = %+v", found.Results)
	}
	callMCPTool(t, f.session(t, f.member), "download_file", map[string]any{"file_id": reading.ID}, nil)
	files := func(user string) []any {
		t.Helper()
		var read struct {
			Assignment map[string]any `json:"assignment"`
		}
		callMCPTool(t, f.session(t, user), "get_assignment", map[string]any{"assignment_id": quiz.ID}, &read)
		list, _ := read.Assignment["files"].([]any)
		return list
	}
	if member, teacher := files(f.member), files(f.user); member != nil || len(teacher) != 1 ||
		teacher[0].(map[string]any)["preview"] == nil {
		t.Fatalf("files: the member's %+v, the teacher's %+v", member, teacher)
	}
	var todo struct {
		Assignments []map[string]any `json:"assignments"`
	}
	callMCPTool(t, f.session(t, f.member), "list_assignments", map[string]any{"workspace_id": f.class.ID}, &todo)
	for _, row := range todo.Assignments {
		if row["files"] != nil {
			t.Fatalf("a member's row names files: %+v", row)
		}
	}

	// Staff read the running attempt and the paper.
	callMCPTool(t, teacher, "get_assignment", map[string]any{"attempt_id": started.ID}, nil)
	callMCPTool(t, teacher, "download_file", map[string]any{"file_id": paper.ID}, nil)
	// Submitted, the paper reads as the app allows; their attempt waits for
	// the close (grades automatic, answers on submission), then reads as the
	// app shows it.
	f.app(t, f.member, http.MethodPost, "/api/assignment-attempts/"+started.ID+"/submit", map[string]any{"answers": map[string]any{}}, nil)
	callMCPTool(t, f.session(t, f.member), "download_file", map[string]any{"file_id": paper.ID}, nil)
	if text := mcpRefusal(t, f, f.member, "get_assignment", map[string]any{"attempt_id": started.ID}); !strings.Contains(text, "own submitted work") {
		t.Fatalf("submitted, still open = %s", text)
	}
	callMCPTool(t, teacher, "set_assignment_state", map[string]any{"assignment_id": quiz.ID, "state": "close"}, nil)
	callMCPTool(t, f.session(t, f.member), "get_assignment", map[string]any{"attempt_id": started.ID}, nil)
}

// handIn uploads a file of user's into a paper's attempt or an assignment's
// hand-in, as the app's upload with attemptId or handInId does.
func (f *mcpClass) handIn(t *testing.T, user, attemptID, assignmentID, name string) store.File {
	t.Helper()
	ctx := context.Background()
	body, kind, contentType := []byte("%PDF-1.4 "+name), "pdf", "application/pdf"
	if strings.HasSuffix(name, ".png") {
		body, kind, contentType = []byte("\x89PNG "+name), "image", "image/png"
	}
	path := "sources/submissions/" + name
	if _, _, err := f.blobs.Put(path, bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	id := fmt.Sprintf("up_%d", time.Now().UnixNano())
	if _, err := f.st.CreateUploadSession(ctx, store.NewUploadSession{
		ID: id, CreatedBy: user, ObjectPath: path, FinalPath: path, Name: name, Kind: kind,
		ContentType: contentType, DeclaredSize: int64(len(body)), ParseMode: sourceupload.ParseModeNone,
		ExpiresAt: time.Now().Add(time.Hour), AttemptID: attemptID, HandInID: assignmentID,
	}); err != nil {
		t.Fatal(err)
	}
	file, err := f.st.FinalizeUploadSession(ctx, user, id, "etag-"+id, "", "")
	if err != nil {
		t.Fatal(err)
	}
	return file
}

// Epo 2026-12-02 ("yes add it", "yea sure on the rule"): a paper's files and
// an assignment's handed-in files go through download_file and view_pages by
// the app's submission routes, with their attempt or assignment. Staff read
// them once handed in; a member's agent reads their own attempt, its pages
// and files only once the assignment has closed, its grades show and, for a
// graded quiz, Show answers is not Never, and before that sees their ids in
// get_assignment, which names neither its questions nor its files. A link
// checks again at every fetch, and each read is in the owner's activity,
// named by the assignment. Their marks join their state at the release too.
func TestMCPSubmissionsReadOnceReleased(t *testing.T) {
	pipelined, retrieval := newMCPPipelineFixture(t, nil)
	f := addMCPClass(t, pipelined)
	teacher := f.writeSession(t, f.user)
	due := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	var made mcpAssignment
	callMCPTool(t, teacher, "save_assignment", map[string]any{"kind": "graded_quiz", "quiz_id": f.quiz.ID, "title": "Osmosis",
		"due_at": due, "attempts": 1, "assign_all": true, "marking": "manual", "show_answers": "submitted",
		"show_grades": "manual", "allow_uploads": true}, &made)
	quiz := made.Assignment.ID
	callMCPTool(t, teacher, "save_assignment", map[string]any{"kind": "assignment", "workspace_id": f.class.ID,
		"title": "Lab report", "due_at": due, "attempts": 1, "assign_all": true, "marking": "manual",
		"show_answers": "closed", "show_grades": "automatic", "allow_uploads": true}, &made)
	lab := made.Assignment.ID

	// The member answers the quiz on paper and hands in the lab report.
	var started struct {
		ID string `json:"id"`
	}
	f.app(t, f.member, http.MethodPost, "/api/assignments/"+quiz+"/start", map[string]any{"upload": true}, &started)
	paper := f.handIn(t, f.member, started.ID, "", "answers.pdf")
	f.app(t, f.member, http.MethodPost, "/api/assignment-attempts/"+started.ID+"/submit", map[string]any{"answers": map[string]any{}}, nil)
	report := f.handIn(t, f.member, "", lab, "report.pdf")
	photo := f.handIn(t, f.member, "", lab, "photo.png")
	f.app(t, f.member, http.MethodPut, "/api/assignments/"+lab+"/done", map[string]any{"done": true}, nil)

	// The member's get_assignment: details and their own state with ids,
	// no questions and no files.
	var details struct {
		Assignment map[string]any `json:"assignment"`
	}
	callMCPTool(t, f.session(t, f.member), "get_assignment", map[string]any{"assignment_id": quiz}, &details)
	mine, _ := details.Assignment["mine"].(map[string]any)
	papers, _ := mine["paperFiles"].([]any)
	if details.Assignment["title"] != "Osmosis" || details.Assignment["dueAt"] == nil || details.Assignment["files"] != nil ||
		details.Assignment["manage"] != nil || mine["paperHandedIn"] != true || len(papers) != 1 ||
		papers[0].(map[string]any)["id"] != paper.ID || papers[0].(map[string]any)["attemptId"] != started.ID ||
		papers[0].(map[string]any)["name"] != "answers.pdf" {
		t.Fatalf("the member's graded quiz = %+v", details.Assignment)
	}
	callMCPTool(t, f.session(t, f.member), "get_assignment", map[string]any{"assignment_id": lab}, &details)
	mine, _ = details.Assignment["mine"].(map[string]any)
	if handIn, _ := mine["handIn"].([]any); len(handIn) != 2 || handIn[0].(map[string]any)["id"] != report.ID ||
		handIn[0].(map[string]any)["name"] != "report.pdf" || len(handIn[0].(map[string]any)) != 3 {
		t.Fatalf("the member's lab report = %+v", details.Assignment)
	}
	// Status and ids only until released: no marks, though its grades show.
	marks := func(assignmentID string) bool {
		t.Helper()
		var got struct {
			Assignment map[string]any `json:"assignment"`
		}
		callMCPTool(t, f.session(t, f.member), "get_assignment", map[string]any{"assignment_id": assignmentID}, &got)
		own, _ := got.Assignment["mine"].(map[string]any)
		_, ok := own["waitingMarks"]
		return ok
	}
	if marks(quiz) || marks(lab) {
		t.Fatal("the member's marks show before release")
	}

	paperRead := []struct {
		tool string
		args map[string]any
	}{
		{"get_assignment", map[string]any{"attempt_id": started.ID}},
		{"get_assignment", map[string]any{"attempt_id": started.ID, "pages": []int{1}}},
		{"download_file", map[string]any{"file_id": paper.ID, "attempt_id": started.ID}},
		{"download_file", map[string]any{"file_id": paper.ID}},
		{"view_pages", map[string]any{"file_id": paper.ID, "attempt_id": started.ID, "pages": []int{1}}},
		{"fetch", map[string]any{"id": paper.ID}},
	}
	reportRead := []struct {
		tool string
		args map[string]any
	}{
		{"download_file", map[string]any{"file_id": report.ID, "assignment_id": lab}},
		{"download_file", map[string]any{"file_id": report.ID}},
		{"view_pages", map[string]any{"file_id": photo.ID, "assignment_id": lab, "pages": []int{1}}},
	}
	held := func(step string, reads []struct {
		tool string
		args map[string]any
	}) {
		t.Helper()
		for _, read := range reads {
			if text := mcpRefusal(t, f, f.member, read.tool, read.args); !strings.Contains(text, "own submitted work") {
				t.Fatalf("%s: %s %v = %s", step, read.tool, read.args, text)
			}
		}
	}
	reads := func(step, user string, reads []struct {
		tool string
		args map[string]any
	}) {
		t.Helper()
		for _, read := range reads {
			if text, isErr := callMCPTool(t, f.session(t, user), read.tool, read.args, nil); isErr {
				t.Fatalf("%s: %s %v as %s = %s", step, read.tool, read.args, user, text)
			}
		}
	}
	quizState := func(state string) {
		t.Helper()
		callMCPTool(t, teacher, "set_assignment_state", map[string]any{"assignment_id": quiz, "state": state}, nil)
	}

	// Staff read both once handed in, through the submission routes; a link
	// resolves to the bytes.
	reads("staff", f.user, paperRead[:3])
	reads("staff", f.editor, append(paperRead[4:5], reportRead[0], reportRead[2]))
	var link struct {
		URL  string `json:"url"`
		Name string `json:"name"`
	}
	callMCPTool(t, teacher, "download_file", map[string]any{"file_id": paper.ID, "attempt_id": started.ID}, &link)
	if rec := f.fetch(link.URL); link.Name != "answers.pdf" || rec.Code != http.StatusFound ||
		!strings.HasPrefix(rec.Header().Get("Location"), "memory://") {
		t.Fatalf("staff's paper link %+v = %d %s", link, rec.Code, rec.Body)
	}
	// Another member reads neither, by any route.
	for _, read := range []map[string]any{{"file_id": paper.ID, "attempt_id": started.ID}, {"file_id": report.ID, "assignment_id": lab}} {
		if text := mcpRefusal(t, f, f.viewer, "download_file", read); text != "not found or not allowed" {
			t.Fatalf("another member's download %v = %s", read, text)
		}
	}
	// A view of a page names its file by the attempt it belongs to.
	if last := retrieval.papers[len(retrieval.papers)-1]; len(last) != 1 || last[0]["fileId"] != photo.ID || last[0]["name"] != "photo.png" {
		t.Fatalf("pages asked for %+v", last)
	}
	// An ordinary assignment's PDF is as the member picked it: no page view,
	// and no read of it in the activity (Epo 2026-12-23).
	asked := len(retrieval.papers)
	if text := mcpRefusal(t, f, f.user, "view_pages", map[string]any{"file_id": report.ID, "assignment_id": lab, "pages": []int{1}}); !strings.Contains(text, "download_file") || len(retrieval.papers) != asked {
		t.Fatalf("viewing a submitted PDF = %s", text)
	}

	// The member: open, then closed with grades held for release, are held.
	held("open", paperRead)
	held("open", reportRead)
	quizState("close")
	held("closed, grades held", paperRead)
	// Released: all three hold, and the member reads their own work.
	quizState("release_grades")
	reads("closed and released", f.member, paperRead[:5])
	var mineLink struct {
		URL string `json:"url"`
	}
	callMCPTool(t, f.session(t, f.member), "download_file", map[string]any{"file_id": paper.ID, "attempt_id": started.ID}, &mineLink)
	if rec := f.fetch(mineLink.URL); rec.Code != http.StatusFound {
		t.Fatalf("the member's paper link = %d %s", rec.Code, rec.Body)
	}
	// Show answers Never holds a graded quiz's work again, and the link
	// minted before checks again at its fetch.
	callMCPTool(t, teacher, "save_assignment", map[string]any{"assignment_id": quiz, "show_answers": "never"}, nil)
	held("Show answers never", paperRead)
	if rec := f.fetch(mineLink.URL); rec.Code != http.StatusForbidden || responseCode(rec) != "download_refused" {
		t.Fatalf("the member's link after Show answers never = %d %s", rec.Code, rec.Body)
	}
	// An assignment has no Show answers: closed with grades shown, it reads.
	callMCPTool(t, teacher, "set_assignment_state", map[string]any{"assignment_id": lab, "state": "close"}, nil)
	reads("lab closed", f.member, reportRead)
	if !marks(lab) {
		t.Fatal("the member's marks are missing once the lab is released")
	}

	// Each read of a submission is in the owner's activity, named by its
	// assignment, a page view with its pages.
	views := 0
	for _, row := range f.activity(t, f.user, "/api/workspaces/"+f.class.ID+"/mcp-calls").Items {
		if row.Kind == "read" && (row.Tool == "view_pages" || row.Tool == "download_file") {
			if row.ItemKind == nil || *row.ItemKind != store.MCPItemAssignment || row.ItemID == nil ||
				(*row.ItemID != quiz && *row.ItemID != lab) {
				t.Fatalf("a submission's read = %+v", row)
			}
			if row.Tool == "view_pages" && (len(row.Pages) != 1 || row.Pages[0] != 1) {
				t.Fatalf("a page view's row = %+v", row)
			}
			views++
		}
	}
	if views == 0 {
		t.Fatal("no submission read in the activity")
	}
}
