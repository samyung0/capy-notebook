package mcpserver

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The class tools (todo-mcp.md §5 rows 22–26, D25). Each runs the app's own
// assignment routes as the user, so the routes' kind and role checks decide
// (huma_assignments.go): a class's owner and editor members make, publish and
// mark; whoever an assignment went to reads their own and ticks it; an
// assignment route answers not found in a personal workspace and to a member
// it was not given to. The routes also take the app's Assignment rate class.
// Results pass the app's JSON through as the pages read it, without
// presigned links (a transcript would keep them).

// assignmentItem names an assignment in the activity.
func assignmentItem(id string) store.MCPItem {
	return store.MCPItem{Kind: store.MCPItemAssignment, ID: id}
}

// kindNames are the app's words for an assignment's kind (Epo 2026-12-02,
// "shouldnt the naming conform with graded/ungraded assignments and graded
// quizzes?"): MCP takes and returns assignment and graded_quiz, and the app's
// routes keep unmarked and marked.
var kindNames = map[string]string{"unmarked": "assignment", "marked": "graded_quiz"}

// apiKind is the routes' kind for an MCP kind name; the tools' schemas take
// no other name.
func apiKind(name string) string {
	for kind, n := range kindNames {
		if n == name {
			return kind
		}
	}
	return ""
}

// appKind gives an assignment row or object the app's name for its kind. An
// assignment leaves out the graded quiz's settings it holds only as the app's
// dialog fills them (createAssignment) or never sets: attempts, upload only,
// paper file, marking, show answers and shuffle.
func appKind(a map[string]any) map[string]any {
	if kind, _ := a["kind"].(string); kindNames[kind] != "" {
		a["kind"] = kindNames[kind]
	}
	if a["kind"] == "assignment" {
		for _, key := range []string{"attempts", "uploadOnly", "paperFile"} {
			delete(a, key)
		}
		if manage, ok := a["manage"].(map[string]any); ok {
			for _, key := range []string{"marking", "showAnswers", "shuffle"} {
				delete(manage, key)
			}
		}
	}
	return a
}

// appWording puts the routes' refusals that say marked or unmarked in the
// app's words, as MCP passes them on (newRouteErr).
var appWording = strings.NewReplacer(
	"a marked assignment takes a quiz, not files", "a graded quiz takes a quiz, not files",
	"an unmarked assignment has no quiz or time limit", "an assignment has no quiz or time limit",
	"only a marked assignment is upload-only", "only a graded quiz is answered by upload only",
	"only a published marked assignment can be republished", "only a published graded quiz can be republished",
	"an upload-only assignment takes uploads", "a graded quiz answered by upload only takes uploads",
	"an assignment taking uploads only has one attempt", "a graded quiz answered by upload only has one attempt",
	"this assignment is not graded", "this is not a published graded assignment (one with points)",
)

// tickClosed and tickSubmitted refuse a To do tick the app offers none for.
const (
	tickClosed    = "assignment_closed: it has closed, so its To do tick no longer changes, as in the app"
	tickSubmitted = "submitted: the user submitted or handed it in, so it stays done; not_done only puts back " +
		"an item checked off without doing it, or a plain assignment's tick"
)

// liveQuiz is what a read of a graded quiz live for the user answers (Epo
// 2026-12-02): before they submit it, no tool returns its questions, figures,
// papers or their own answers so far.
const liveQuiz = "Part of a graded quiz the user has not submitted yet, or is taking again: Capy keeps its " +
	"questions, papers and the user's own answers from agents while it is open and unsubmitted and while " +
	"an attempt of theirs runs; they take it in the app"

// unreleased is what a read of a member's own submitted work answers before
// its assignment releases it (Epo 2026-12-02, "yea sure on the rule").
const unreleased = "The user's own submitted work: Capy shows it to agents once its assignment has closed, " +
	"its grades show and, for a graded quiz, its answers are shown; until then get_assignment gives its " +
	"status and ids only (mine)"

// heldBack refuses a read naming any of ids that the user's agent may not
// read (store.MCPHeldIDs): a graded quiz live for them or what belongs to it
// (the assignment, their attempt, its own quiz, its question paper, their
// answer uploads), and their own submitted work (an attempt, a paper's or a
// hand-in's file) before it is released. Staff are never held.
func (t *tools) heldBack(ctx context.Context, c *call, ids ...string) error {
	named := []string{}
	for _, id := range ids {
		if id != "" {
			named = append(named, id)
		}
	}
	held, err := t.store.MCPHeldIDs(ctx, c.userID, named)
	switch {
	case err != nil:
		return err
	case len(held.Live) > 0:
		return refusal(liveQuiz + ": " + strings.Join(held.Live, ", ") + ".")
	case len(held.Unreleased) > 0:
		return refusal(unreleased + ": " + strings.Join(held.Unreleased, ", ") + ".")
	}
	return nil
}

// memberFields are what a member's agent reads of an assignment or graded
// quiz given to them (Epo 2026-12-02, "show both assignments and graded quiz
// metadata, e.g. due date, name, time etc. but not content"): its details,
// never its questions or its files; mineFields are their own state, beside
// which go their submitted files' ids and names (memberView), and markFields
// their marks, kept only once the assignment released their own work
// ("until then status and ids only"). Picked rather than dropped, so a field
// the app adds later stays out until chosen.
var (
	memberFields = []string{"id", "workspaceId", "workspaceName", "manages", "kind", "title", "postedAt",
		"postedBy", "dueAt", "closedAt", "closed", "noLate", "latePenaltyPct", "timeLimitMin", "attempts",
		"questions", "marks", "points", "allowUploads", "uploadOnly", "paperFile", "topicIds", "gradesHidden"}
	mineFields = []string{"done", "doneAt", "checkedOff", "checkedAt", "runningAttemptId", "countedAttemptId",
		"attemptsUsed", "paperHandedIn", "late", "latePenaltyPct", "missing", "waitingAnswers"}
	markFields = []string{"correct", "mark", "total", "waitingMarks"}
)

// pick is the keys of m that are present, in a new map.
func pick(m map[string]any, keys []string) map[string]any {
	out := map[string]any{}
	for _, key := range keys {
		if v, ok := m[key]; ok {
			out[key] = v
		}
	}
	return out
}

// memberView is an assignment row as a member's agent reads it: staff's
// (manage present) whole, a member's its details and their own state, a
// hand-in's files as ids and names, and their marks once released.
func memberView(row map[string]any, released bool) map[string]any {
	if row["manage"] != nil {
		return row
	}
	out := pick(row, memberFields)
	if mine, ok := row["mine"].(map[string]any); ok {
		own := pick(mine, mineFields)
		if released {
			maps.Copy(own, pick(mine, markFields))
		}
		if files, _ := mine["handIn"].([]any); len(files) > 0 {
			named := make([]any, 0, len(files))
			for _, f := range files {
				if file, ok := f.(map[string]any); ok {
					named = append(named, pick(file, []string{"id", "name", "kind"}))
				}
			}
			own["handIn"] = named
		}
		out["mine"] = own
	}
	return out
}

// memberViews puts rows through memberView in place, reading which of the
// members' rows have released their work, and gives every row the app's name
// for its kind (appKind).
func (t *tools) memberViews(ctx context.Context, rows []map[string]any) error {
	var ids []string
	for _, row := range rows {
		if id, _ := row["id"].(string); row["manage"] == nil && id != "" {
			ids = append(ids, id)
		}
	}
	released, err := t.store.MCPReleased(ctx, ids)
	if err != nil {
		return err
	}
	for i, row := range rows {
		id, _ := row["id"].(string)
		rows[i] = appKind(memberView(row, released[id]))
	}
	return nil
}

// withoutIconLink drops a study row's signed custom workspace icon: MCP
// results carry no presigned links, as withoutLinks.
func withoutIconLink(row map[string]any) { delete(row, "iconImageUrl") }

// withoutLinks drops an assignment's file cards' presigned thumbnails.
func withoutLinks(assignment map[string]any) map[string]any {
	files, _ := assignment["files"].([]any)
	for _, f := range files {
		if card, ok := f.(map[string]any); ok {
			delete(card, "thumbnailUrl")
		}
	}
	return assignment
}

// offsetOf reads an offset cursor: a position in a list as it is now.
func offsetOf(cursor string) (int, error) {
	if cursor == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(cursor)
	if err != nil || n < 0 {
		return 0, refusal("the cursor is not one this list gave")
	}
	return n, nil
}

// doneCursor reads a Done-tab cursor: the route's own offset, or after a page
// the budget cut, "<offset>:<shown>", that route page again past the rows of
// it already shown. The route groups its page by class, out of its own
// order, so an offset into the grouped rows means nothing to it.
func doneCursor(cursor string) (route, shown string, err error) {
	route, shown, cut := strings.Cut(cursor, ":")
	if _, err := offsetOf(route); err != nil {
		return "", "", err
	}
	if n, err := strconv.Atoi(shown); cut && (err != nil || n < 1) {
		return "", "", refusal("the cursor is not one this list gave")
	}
	return route, shown, nil
}

// pageRoute pages a route's page of rows that started at offset under room
// bytes: the rows that fit, and the cursor of the rest, an offset into the
// whole list, as the routes' own cursors are, or the route's next cursor
// once every row fit.
func pageRoute(rows []map[string]any, offset int, routeNext string, room int) ([]map[string]any, string) {
	page, next, _ := pageRows(rows, "", room, size)
	if next == "" {
		return page, routeNext
	}
	return page, strconv.Itoa(offset + len(page))
}

// pageLists pages the lists of body named by keys as one list, in that
// order, from the offset cursor names: each key keeps the rows of its list
// that fit in room bytes beside body's other fields (every key present), and
// the cursor of the rest is returned. The first row is always taken.
func pageLists(body map[string]any, keys []string, cursor string, room int) (string, error) {
	type row struct {
		key   string
		value any
	}
	var rows []row
	for _, key := range keys {
		list, _ := body[key].([]any)
		for _, v := range list {
			rows = append(rows, row{key, v})
		}
		body[key] = []any{}
	}
	page, next, err := pageRows(rows, cursor, room-size(body), func(r any) int { return size(r.(row).value) })
	if err != nil {
		return "", err
	}
	for _, r := range page {
		body[r.key] = append(body[r.key].([]any), r.value)
	}
	return next, nil
}

type listAssignmentsIn struct {
	WorkspaceID string `json:"workspace_id,omitempty"`
	Done        bool   `json:"done,omitempty"`
	Pending     bool   `json:"pending,omitempty"`
	Closed      bool   `json:"closed,omitempty"`
	TopicID     string `json:"topic_id,omitempty"`
	Kind        string `json:"kind,omitempty"`
	Sort        string `json:"sort,omitempty"`
	Order       string `json:"order,omitempty"`
	Cursor      string `json:"cursor,omitempty"`
}

type listAssignmentsOut struct {
	Assignments []map[string]any `json:"assignments" jsonschema:"The app's assignment rows; To do's also name their class (workspaceName) and whether the user is its staff (manages)"`
	Members     *int             `json:"members,omitempty" jsonschema:"With workspace_id, for the class's owner and editors: its members"`
	NextCursor  string           `json:"next_cursor,omitempty" jsonschema:"Pass as cursor for the next page; absent on the last"`
}

// todoClass is one class of To do or its Done tab, its rows passed through.
type todoClass struct {
	WorkspaceID string           `json:"workspaceId"`
	Name        string           `json:"name"`
	Manages     bool             `json:"manages"`
	Items       []map[string]any `json:"items"`
}

// onTodoTab is whether the app's To do tab lists a GET /api/todo row
// (todoRows.ts): answers or submissions waiting on the user that they have not
// ticked off, or work given to them that is open, published, and neither done
// nor ticked. The route also sends the rest, which the app shows elsewhere.
func onTodoTab(row map[string]any) bool {
	if manage, ok := row["manage"].(map[string]any); ok && manage["approvalsCheckedOff"] != true {
		toApprove, _ := manage["toApprove"].(float64)
		toGrade, _ := manage["toGrade"].(float64)
		if toApprove > 0 || toGrade > 0 {
			return true
		}
	}
	mine, ok := row["mine"].(map[string]any)
	return ok && row["draft"] != true && row["closedAt"] == nil && mine["done"] != true && mine["checkedOff"] != true
}

// listAssignments reads the To do (GET /api/todo, or GET /api/todo/done for
// its Done tab) across the user's classes, or one class's GET
// /api/workspaces/{id}/assignments with the page's filters (§5 row 22).
func (t *tools) listAssignments(ctx context.Context, c *call, in listAssignmentsIn) (listAssignmentsOut, error) {
	out := listAssignmentsOut{Assignments: []map[string]any{}}
	room := resultBudget - 512
	kind := apiKind(in.Kind)
	if in.WorkspaceID != "" {
		offset, err := offsetOf(in.Cursor)
		if err != nil {
			return out, err
		}
		query := url.Values{}
		for name, on := range map[string]bool{"pending": in.Pending, "closed": in.Closed, "done": in.Done} {
			if on {
				query.Set(name, "true")
			}
		}
		for name, value := range map[string]string{"topic": in.TopicID, "kind": kind, "sort": in.Sort,
			"dir": in.Order, "cursor": in.Cursor} {
			if value != "" {
				query.Set(name, value)
			}
		}
		var list struct {
			Items      []map[string]any `json:"items"`
			Members    *int             `json:"members"`
			NextCursor string           `json:"nextCursor"`
		}
		if err := t.get(ctx, c, pathOf("workspaces", in.WorkspaceID, "assignments"), query, &list); err != nil {
			return out, err
		}
		c.touch(in.WorkspaceID, store.MCPItem{})
		if err := t.memberViews(ctx, list.Items); err != nil {
			return out, err
		}
		out.Members = list.Members
		out.Assignments, out.NextCursor = pageRoute(list.Items, offset, list.NextCursor, room)
		return out, nil
	}
	switch {
	case in.Pending || in.Closed || in.TopicID != "" || in.Sort != "":
		return out, refusal("pending, closed, topic_id and sort go with workspace_id")
	case !in.Done && (in.Kind != "" || in.Order != ""):
		return out, refusal("without workspace_id, kind and order go with done")
	}
	var classes []todoClass
	routeNext, routeCursor, skip := "", "", ""
	var err error
	if in.Done {
		if routeCursor, skip, err = doneCursor(in.Cursor); err != nil {
			return out, err
		}
		query := url.Values{}
		if routeCursor != "" {
			query.Set("cursor", routeCursor)
		}
		if in.Order != "" {
			query.Set("dir", in.Order)
		}
		if done := map[string]string{"marked": "quiz", "unmarked": "task"}[kind]; done != "" {
			query.Set("type", done)
		}
		var done struct {
			Workspaces []todoClass `json:"workspaces"`
			NextCursor string      `json:"nextCursor"`
		}
		if err := t.get(ctx, c, "/api/todo/done", query, &done); err != nil {
			return out, err
		}
		classes, routeNext = done.Workspaces, done.NextCursor
	} else {
		var todo struct {
			Workspaces []todoClass `json:"workspaces"`
		}
		if err := t.get(ctx, c, "/api/todo", nil, &todo); err != nil {
			return out, err
		}
		classes = todo.Workspaces
	}
	rows := []map[string]any{}
	for _, class := range classes {
		for _, row := range class.Items {
			if !in.Done && !onTodoTab(row) {
				continue
			}
			row["workspaceName"], row["manages"] = class.Name, class.Manages
			rows = append(rows, row)
		}
	}
	if err := t.memberViews(ctx, rows); err != nil {
		return out, err
	}
	if !in.Done {
		skip = in.Cursor
	}
	var next string
	if out.Assignments, next, err = pageRows(rows, skip, room, size); err != nil {
		return out, err
	}
	switch {
	case in.Done && next != "":
		out.NextCursor = cmp.Or(routeCursor, "0") + ":" + next
	case in.Done:
		out.NextCursor = routeNext
	default:
		out.NextCursor = next
	}
	for _, row := range out.Assignments {
		ws, _ := row["workspaceId"].(string)
		c.touch(ws, store.MCPItem{})
	}
	return out, nil
}

type getAssignmentIn struct {
	AssignmentID string `json:"assignment_id,omitempty"`
	AttemptID    string `json:"attempt_id,omitempty"`
	CodingOnly   bool   `json:"coding_only,omitempty"`
	Pages        []int  `json:"pages,omitempty"`
	Cursor       string `json:"cursor,omitempty"`
}

type getAssignmentOut struct {
	Assignment map[string]any    `json:"assignment,omitempty" jsonschema:"With assignment_id: for the class's owner and editors its settings as the app shows them (manage); for a member its details and their own state (mine), without its questions or files"`
	Report     map[string]any    `json:"report,omitempty" jsonschema:"With assignment_id, for the class's owner and editors: members (each one's state and counted attempt), questions (each with its mark scheme and how members did) and answers (each waiting or counted answer with its attempt), paged together"`
	Attempt    map[string]any    `json:"attempt,omitempty" jsonschema:"With attempt_id: the attempt as the app shows it to the user, its questions apart"`
	Questions  []attemptQuestion `json:"questions,omitempty" jsonschema:"With attempt_id: its questions, each with the member's answers"`
	Coding     []codingRow       `json:"coding,omitempty" jsonschema:"With coding_only, for staff: the code and test cases of each coding part, in order, without truncation"`
	Pages      []paperPage       `json:"pages,omitempty" jsonschema:"With pages: the paper's pages, each an image after the JSON or, for a text or Office file, its text"`
	Images     []shownImage      `json:"images,omitempty" jsonschema:"What each image after the JSON shows, in order"`
	Unreadable []shownImage      `json:"images_unreadable,omitempty" jsonschema:"Images that could not be read just now, so are left out: what each would have shown"`
	NextCursor string            `json:"next_cursor,omitempty" jsonschema:"Pass as cursor for the next page"`
}

// attemptQuestion is one question of an attempt with the member's answers to
// its parts, by part id, next to it (§5 row 23).
type attemptQuestion struct {
	Question  map[string]any `json:"question" jsonschema:"The question as the attempt shows it to the user: a submitted one's graded copy, with keys, mark schemes and marks so far where the user may see them"`
	Answers   map[string]any `json:"answers" jsonschema:"The member's answers to its parts, by part id; a drawn answer is {drawing: id}, whose board and picture fetch reads"`
	Drawings  []drawnAnswer  `json:"drawings,omitempty" jsonschema:"Its drawn answers: whether each follows as an image"`
	ImagesCut bool           `json:"images_cut,omitempty" jsonschema:"It has more images than one page shows: its figures past them are left out, never the member's drawings"`
	Cut       bool           `json:"cut,omitempty" jsonschema:"Too long for one result. Coding data omitted (staff can use coding_only), other long texts shortened as needed."`
	// images are what follows the JSON for it: the member's drawings, then
	// the question's figures, so a cut keeps the member's work.
	images []pendingImage
}

// drawnAnswer is a part answered by drawing: its image follows when the
// drawing was stored with its picture, which an assignment keeps with the
// attempt (Epo 2026-12-02); no server render of a drawing exists yet.
type drawnAnswer struct {
	PartID string `json:"part_id"`
	Image  bool   `json:"image" jsonschema:"Its image follows the JSON; false when Capy keeps no image of it"`
}

// shownImage says what one image after the JSON is.
type shownImage struct {
	Kind       string `json:"kind" jsonschema:"figure (a question's image or drawn canvas), drawing (a member's drawn answer) or page (a paper's page)"`
	QuestionID string `json:"question_id,omitempty"`
	PartID     string `json:"part_id,omitempty" jsonschema:"A drawing's part"`
	AssetID    string `json:"asset_id,omitempty" jsonschema:"A figure's image"`
	Page       int    `json:"page,omitempty"`
}

// paperPage is one page of a paper answered by upload.
type paperPage struct {
	Page     int    `json:"page" jsonschema:"Its number across the paper's files, from 1"`
	FileID   string `json:"file_id"`
	FilePage int    `json:"file_page" jsonschema:"Its page within its file"`
	Text     string `json:"text,omitempty" jsonschema:"A text or Office file's whole text, as one page"`
	TextCut  bool   `json:"text_cut,omitempty" jsonschema:"Its text was cut to fit one result; asked for alone, the page keeps the most of it"`
}

// getAssignment reads an assignment, with its report for staff (GET
// /api/assignments/{id} and …/report), or one attempt (GET
// /api/assignment-attempts/{id}) with its images (§5 row 23).
func (t *tools) getAssignment(ctx context.Context, c *call, in getAssignmentIn) (getAssignmentOut, error) {
	var out getAssignmentOut
	switch {
	case (in.AssignmentID == "") == (in.AttemptID == ""):
		return out, refusal("give assignment_id or attempt_id")
	case len(in.Pages) > 0 && in.CodingOnly:
		return out, refusal("coding_only takes no pages")
	case len(in.Pages) > 0 && in.AttemptID == "":
		return out, refusal("pages go with attempt_id")
	case len(in.Pages) > 0 && in.Cursor != "":
		return out, refusal("pages take no cursor")
	}
	if in.AttemptID != "" {
		if err := t.heldBack(ctx, c, in.AttemptID); err != nil {
			return out, err
		}
		return t.getAttempt(ctx, c, in)
	}
	var assignment map[string]any
	if err := t.get(ctx, c, pathOf("assignments", in.AssignmentID), nil, &assignment); err != nil {
		return out, err
	}
	ws, _ := assignment["workspaceId"].(string)
	c.touch(ws, assignmentItem(in.AssignmentID))
	if assignment["manage"] == nil {
		if in.CodingOnly {
			return out, codingStaffOnly
		}
		if in.Cursor != "" {
			return out, refusal("cursor pages a report, which only the class's owner and editors read")
		}
		return t.memberAssignment(ctx, c, assignment)
	}
	out.Assignment = appKind(withoutLinks(assignment))
	var report map[string]any
	if err := t.get(ctx, c, pathOf("assignments", in.AssignmentID, "report"), nil, &report); err != nil {
		return out, err
	}
	if in.CodingOnly {
		questions, _ := report["questions"].([]any)
		return codingPage(in, questions, nil)
	}
	room := resultBudget - size(out) - 512
	next, err := pageLists(report, []string{"members", "questions", "answers"}, in.Cursor, room)
	// pageLists always keeps the first row even when it alone exceeds the budget.
	if rows, _ := report["questions"].([]any); len(rows) == 1 && size(report) > room {
		row, _ := rows[0].(map[string]any)
		q, _ := row["question"].(map[string]any)
		if omitCodingData(q, nil) {
			row["cut"] = true
		}
	}
	out.Report, out.NextCursor = report, next
	return out, err
}

// memberAssignment is an assignment as a member's agent reads it
// (memberView), a graded quiz answered on paper also naming their paper's
// files with their attempts: the ids download_file and view_pages take once
// the work is released.
func (t *tools) memberAssignment(ctx context.Context, c *call, assignment map[string]any) (getAssignmentOut, error) {
	rows := []map[string]any{assignment}
	if err := t.memberViews(ctx, rows); err != nil {
		return getAssignmentOut{}, err
	}
	view := rows[0]
	own, _ := view["mine"].(map[string]any)
	if uploads, _ := assignment["allowUploads"].(bool); own != nil && uploads && view["kind"] == "graded_quiz" {
		id, _ := assignment["id"].(string)
		files, err := t.store.MCPPaperFiles(ctx, c.userID, id)
		if err != nil {
			return getAssignmentOut{}, err
		}
		if len(files) > 0 {
			own["paperFiles"] = files
		}
	}
	return getAssignmentOut{Assignment: view}, nil
}

// attemptImages is at most how many images one get_assignment result shows,
// as view_pages's four (D6).
const attemptImages = 4

// getAttempt reads one attempt: its questions with the member's answers,
// paged so the JSON fits the budget and at most four images follow it, or
// with pages the paper's pages. A question too long for a result on its own
// is cut (fitQuestion), so every question reads.
func (t *tools) getAttempt(ctx context.Context, c *call, in getAssignmentIn) (getAssignmentOut, error) {
	var out getAssignmentOut
	var attempt map[string]any
	if err := t.get(ctx, c, pathOf("assignment-attempts", in.AttemptID), nil, &attempt); err != nil {
		return out, err
	}
	ws, _ := attempt["workspaceId"].(string)
	assignmentID, _ := attempt["assignmentId"].(string)
	// A paper's page view names its pages, as view_pages's does.
	c.touch(ws, assignmentItem(assignmentID), in.Pages...)
	if len(in.Pages) > 0 {
		return t.paperPages(ctx, c, attempt, in.Pages)
	}
	questions, _ := attempt["questions"].([]any)
	answers, _ := attempt["answers"].(map[string]any)
	if in.CodingOnly {
		var assignment map[string]any
		if err := t.get(ctx, c, pathOf("assignments", assignmentID), nil, &assignment); err != nil {
			return out, err
		}
		if assignment["manage"] == nil {
			return out, codingStaffOnly
		}
		if attempt["status"] != "submitted" {
			return out, refusal("coding_only needs a submitted attempt")
		}
		return codingPage(in, questions, answers)
	}
	delete(attempt, "questions")
	delete(attempt, "answers")
	out.Attempt = attempt
	var drawings map[string]store.Drawing
	if drawn(answers) {
		var err error
		if drawings, err = t.store.AttemptDrawings(ctx, in.AttemptID); err != nil {
			return out, err
		}
	}
	rows := make([]attemptQuestion, 0, len(questions))
	for _, raw := range questions {
		q, _ := raw.(map[string]any)
		rows = append(rows, questionWithAnswers(assignmentID, q, answers, drawings))
	}
	start, err := offsetOf(in.Cursor)
	if err != nil || start > len(rows) {
		return out, refusal("the cursor is not one this list gave")
	}
	room := resultBudget - size(out) - 512
	shown := 0
	for i := start; i < len(rows); i++ {
		row := rows[i]
		if len(out.Questions) == 0 {
			row = fitQuestion(row, room-1)
		}
		n := size(row) + 1
		if len(out.Questions) > 0 && (room-n < 0 || shown+len(row.images) > attemptImages) {
			out.NextCursor = strconv.Itoa(i)
			break
		}
		if len(row.images) > attemptImages {
			row.images, row.ImagesCut = row.images[:attemptImages], true
		}
		room -= n
		shown += len(row.images)
		out.Questions = append(out.Questions, row)
	}
	for i := range out.Questions {
		if err := t.showImages(ctx, c, &out, &out.Questions[i]); err != nil {
			return out, err
		}
	}
	return out, nil
}

// drawn says whether any answer is a drawing.
func drawn(answers map[string]any) bool {
	for _, answer := range answers {
		if m, _ := answer.(map[string]any); m != nil && m["drawing"] != nil {
			return true
		}
	}
	return false
}

// questionWithAnswers is q with the member's answers to its parts and the
// images that show it: its drawn answers' kept pictures (drawings, by part),
// then its figures.
func questionWithAnswers(assignmentID string, q, answers map[string]any, drawings map[string]store.Drawing) attemptQuestion {
	row := attemptQuestion{Question: q, Answers: map[string]any{}}
	id, _ := q["id"].(string)
	parts, _ := q["parts"].([]any)
	for _, raw := range parts {
		p, _ := raw.(map[string]any)
		partID, _ := p["id"].(string)
		answer, given := answers[partID]
		if !given {
			continue
		}
		row.Answers[partID] = answer
		if m, _ := answer.(map[string]any); m != nil && m["drawing"] != nil {
			row.Drawings = append(row.Drawings, drawnAnswer{PartID: partID})
		}
	}
	for i := range row.Drawings {
		d := drawings[row.Drawings[i].PartID]
		if d.ImageKey == "" {
			continue
		}
		row.images = append(row.images, pendingImage{shown: shownImage{Kind: "drawing", QuestionID: id,
			PartID: d.PartID}, key: d.ImageKey, mime: d.ImageType, drawing: &row.Drawings[i]})
	}
	for _, assetID := range figureAssets(q) {
		row.images = append(row.images, pendingImage{shown: shownImage{Kind: "figure", QuestionID: id, AssetID: assetID},
			assignmentID: assignmentID})
	}
	return row
}

// fitQuestion is row whole, or when it alone is over room bytes (a long
// essay answered in three parts, with feedback), cut as D6 cuts a row too
// large alone: its longest texts are shortened until it fits, and it is
// marked cut. Ids and other short strings stay whole.
func fitQuestion(row attemptQuestion, room int) attemptQuestion {
	for over := size(row) - room; over > 0; over = size(row) - room {
		if !row.Cut && omitCodingData(row.Question, row.Answers) {
			row.Cut = true
			continue
		}
		text, set := longestText(map[string]any{"q": row.Question, "a": row.Answers})
		if len(text) <= cutFloor {
			break
		}
		row.Cut = true
		set(cut(text, max(len(text)-over-16, cutFloor)))
	}
	return row
}

// cutFloor is the length below which fitQuestion leaves a string whole.
const cutFloor = 256

// longestText finds v's longest string leaf, through maps and lists, with
// a setter that replaces it in place.
func longestText(v any) (string, func(string)) {
	best, set := "", func(string) {}
	var walk func(v any, put func(string))
	walk = func(v any, put func(string)) {
		switch v := v.(type) {
		case string:
			if len(v) > len(best) {
				best, set = v, put
			}
		case map[string]any:
			for k, child := range v {
				walk(child, func(s string) { v[k] = s })
			}
		case []any:
			for i, child := range v {
				walk(child, func(s string) { v[i] = s })
			}
		}
	}
	walk(v, nil)
	return best, set
}

// figureAssets are a question's figures stored as its assignment's images,
// in order, as the grader is sent them: the stem's, its groups' and its
// parts' images and drawn canvases (a bank figure's link stays in the JSON).
func figureAssets(q map[string]any) []string {
	lists := []any{q["stem"]}
	for _, key := range []string{"groups", "parts"} {
		list, _ := q[key].([]any)
		for _, raw := range list {
			if m, ok := raw.(map[string]any); ok {
				lists = append(lists, m["blocks"])
			}
		}
	}
	var out []string
	seen := map[string]bool{}
	for _, list := range lists {
		blocks, _ := list.([]any)
		for _, raw := range blocks {
			b, _ := raw.(map[string]any)
			var id string
			switch b["type"] {
			case "image":
				image, _ := b["image"].(map[string]any)
				id, _ = image["assetId"].(string)
			case "canvas":
				id, _ = b["image"].(string)
			}
			if id != "" && !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
	}
	return out
}

type saveAssignmentIn struct {
	AssignmentID   string          `json:"assignment_id,omitempty"`
	WorkspaceID    string          `json:"workspace_id,omitempty"`
	Kind           string          `json:"kind,omitempty"`
	QuizID         string          `json:"quiz_id,omitempty"`
	PaperFileID    string          `json:"paper_file_id,omitempty"`
	Title          string          `json:"title,omitempty"`
	DueAt          json.RawMessage `json:"due_at,omitempty"`
	AssignAll      *bool           `json:"assign_all,omitempty"`
	Assignees      *[]string       `json:"assignees,omitempty"`
	Attempts       *int            `json:"attempts,omitempty"`
	NoLate         *bool           `json:"no_late,omitempty"`
	LatePenaltyPct *int            `json:"late_penalty_pct,omitempty"`
	TimeLimitMin   json.RawMessage `json:"time_limit_min,omitempty"`
	Points         json.RawMessage `json:"points,omitempty"`
	TotalMarks     json.RawMessage `json:"total_marks,omitempty"`
	Marking        string          `json:"marking,omitempty"`
	ShowAnswers    string          `json:"show_answers,omitempty"`
	ShowGrades     string          `json:"show_grades,omitempty"`
	Shuffle        *bool           `json:"shuffle,omitempty"`
	AllowUploads   *bool           `json:"allow_uploads,omitempty"`
	UploadOnly     *bool           `json:"upload_only,omitempty"`
	Files          *[]itemIn       `json:"files,omitempty"`
	Draft          *bool           `json:"draft,omitempty"`
}

// aim is the assignment where it is, or the class a new one goes in: the
// one named, or its quiz's or paper file's.
func (in saveAssignmentIn) aim(ctx context.Context, s Store) store.MCPWrite {
	switch {
	case in.AssignmentID != "":
		return aimAt(ctx, s, assignmentItem(in.AssignmentID))
	case in.QuizID != "":
		return store.MCPWrite{WorkspaceID: aimAt(ctx, s, store.MCPItem{Kind: store.MCPItemMaterial, ID: in.QuizID}).WorkspaceID}
	case in.PaperFileID != "":
		return store.MCPWrite{WorkspaceID: aimAt(ctx, s, store.MCPItem{Kind: store.MCPItemFile, ID: in.PaperFileID}).WorkspaceID}
	}
	return store.MCPWrite{WorkspaceID: in.WorkspaceID}
}

type saveAssignmentOut struct {
	Assignment map[string]any `json:"assignment" jsonschema:"The assignment as the app shows it to its staff"`
	Created    bool           `json:"created"`
	// Processing: made published, it waits on its lost canvas pictures
	// (publishingText).
	Processing string `json:"processing,omitempty" jsonschema:"Set when publishing is processing: Capy draws the graded quiz's lost canvas pictures and publishes it after the last"`
}

// saveAssignment creates an assignment (POST /api/workspaces/{id}/assignments),
// a graded quiz from a quiz (POST /api/quizzes/{id}/graded-copy) or from a
// file (POST /api/files/{id}/graded-quiz), or changes one: its paper (PUT
// /api/assignments/{id}/paper-file), then its settings (PUT
// /api/assignments/{id}), the whole form, read from the assignment as it is
// and changed where the call says (§5 row 24).
func (t *tools) saveAssignment(ctx context.Context, c *call, in saveAssignmentIn) (saveAssignmentOut, error) {
	var out saveAssignmentOut
	if in.AssignmentID == "" {
		return t.createAssignment(ctx, c, in)
	}
	if in.WorkspaceID != "" || in.Kind != "" || in.QuizID != "" || in.Draft != nil {
		return out, refusal("workspace_id, kind, quiz_id and draft are set only when an assignment is made")
	}
	item := assignmentItem(in.AssignmentID)
	var current map[string]any
	if err := t.get(ctx, c, pathOf("assignments", in.AssignmentID), nil, &current); err != nil {
		return out, err
	}
	if current["manage"] == nil {
		return out, refusal("not found or not allowed")
	}
	// Each route's answer is decoded into a fresh map: the app leaves a
	// cleared field out (dueAt, closedAt …), and decoding over the last read
	// would keep its old value.
	if in.PaperFileID != "" {
		var updated map[string]any
		if err := t.send(ctx, c, http.MethodPut, pathOf("assignments", in.AssignmentID, "paper-file"), nil,
			map[string]any{"fileId": in.PaperFileID}, &updated); err != nil {
			return out, err
		}
		t.wroteItem(ctx, c, "update_assignment", item)
		current = updated
	}
	form, err := formOf(current)
	if err != nil {
		return out, err
	}
	changed, err := in.apply(form)
	if err != nil {
		return out, err
	}
	if changed {
		var updated map[string]any
		if err := t.send(ctx, c, http.MethodPut, pathOf("assignments", in.AssignmentID), nil, form, &updated); err != nil {
			if c.write != nil && refused(err) {
				return out, refusal("the paper file was changed; then the settings were refused: " + err.Error())
			}
			return out, err
		}
		t.wroteItem(ctx, c, "update_assignment", item)
		current = updated
	} else if in.PaperFileID == "" {
		return out, refusal("give something to change")
	}
	out.Assignment = appKind(withoutLinks(current))
	return out, nil
}

// createAssignment makes an assignment, or a graded quiz from a quiz or a
// file, with the whole form the call gives: the app's dialog sends every
// setting, so the call names the ones the dialog shows for its kind.
func (t *tools) createAssignment(ctx context.Context, c *call, in saveAssignmentIn) (saveAssignmentOut, error) {
	var out saveAssignmentOut
	kind := apiKind(in.Kind)
	switch {
	case kind == "" || in.Title == "" || in.ShowGrades == "" || (in.AssignAll == nil && in.Assignees == nil):
		return out, refusal("creating needs kind, title, show_grades and assign_all or assignees")
	case kind == "marked" && (in.Attempts == nil || in.Marking == "" || in.ShowAnswers == ""):
		return out, refusal("creating a graded quiz also needs attempts, marking and show_answers")
	case kind == "unmarked" && (in.QuizID != "" || in.PaperFileID != ""):
		return out, refusal("an assignment takes files, not quiz_id or paper_file_id")
	case kind == "unmarked" && in.WorkspaceID == "":
		return out, refusal("an assignment needs workspace_id")
	case kind == "marked" && (in.QuizID == "") == (in.PaperFileID == ""):
		return out, refusal("a graded quiz needs quiz_id or paper_file_id")
	case kind == "marked" && in.WorkspaceID != "":
		return out, refusal("a graded quiz is made in its quiz's or file's class: omit workspace_id")
	}
	form := map[string]any{"kind": kind, "assignees": []string{}, "files": []any{}, "assignAll": false,
		"noLate": false, "latePenaltyPct": 0, "draft": false, "shuffle": false}
	// An assignment uses none of a graded quiz's attempts, marking and show
	// answers: the app's dialog hides them and sends its starting values
	// (assignmentDefaults), and so does this (Epo 2026-12-04, "yes shouldnt
	// need those").
	if kind == "unmarked" {
		form["attempts"], form["marking"], form["showAnswers"] = 1, "ai_approve", "closed"
	}
	if _, err := in.apply(form); err != nil {
		return out, err
	}
	var made map[string]any
	var err error
	switch {
	case in.QuizID != "":
		err = t.send(ctx, c, http.MethodPost, pathOf("quizzes", in.QuizID, "graded-copy"), nil,
			map[string]any{"gradedQuiz": form}, &made)
	case in.PaperFileID != "":
		err = t.send(ctx, c, http.MethodPost, pathOf("files", in.PaperFileID, "graded-quiz"), nil,
			map[string]any{"gradedQuiz": form}, &made)
	default:
		err = t.send(ctx, c, http.MethodPost, pathOf("workspaces", in.WorkspaceID, "assignments"), nil, form, &made)
	}
	if err != nil {
		return out, err
	}
	id, _ := made["id"].(string)
	ws, _ := made["workspaceId"].(string)
	c.wrote("create_assignment", ws, assignmentItem(id))
	return saveAssignmentOut{Assignment: appKind(withoutLinks(made)), Created: true, Processing: publishingText(made)}, nil
}

// formOf is the settings form of an assignment as staff read it, as the
// app's edit dialog fills it (assignmentDefaults).
func formOf(a map[string]any) (map[string]any, error) {
	manage, _ := a["manage"].(map[string]any)
	form := map[string]any{}
	for _, key := range []string{"kind", "title", "dueAt", "timeLimitMin", "attempts", "noLate", "latePenaltyPct",
		"draft", "allowUploads", "uploadOnly", "points"} {
		if v, ok := a[key]; ok {
			form[key] = v
		}
	}
	for _, key := range []string{"quizId", "assignAll", "assignees", "marking", "showAnswers", "showGrades", "shuffle"} {
		if v, ok := manage[key]; ok {
			form[key] = v
		}
	}
	if paper, _ := a["paperFile"].(bool); paper {
		form["totalMarks"] = a["marks"]
	}
	files := []any{}
	cards, _ := a["files"].([]any)
	for _, raw := range cards {
		card, _ := raw.(map[string]any)
		ref := map[string]any{}
		for _, key := range []string{"fileId", "materialId"} {
			if v, ok := card[key]; ok {
				ref[key] = v
			}
		}
		files = append(files, ref)
	}
	form["files"] = files
	return form, nil
}

// apply sets the fields the call gives on form, the routes' settings body,
// and says whether any was given. A null clears due_at, time_limit_min,
// points or total_marks.
func (in saveAssignmentIn) apply(form map[string]any) (bool, error) {
	changed := false
	set := func(key string, v any) {
		form[key], changed = v, true
	}
	if in.Title != "" {
		set("title", in.Title)
	}
	for key, raw := range map[string]json.RawMessage{"dueAt": in.DueAt, "timeLimitMin": in.TimeLimitMin,
		"points": in.Points, "totalMarks": in.TotalMarks} {
		if len(raw) == 0 {
			continue
		}
		var v any
		if err := json.Unmarshal(raw, &v); err != nil {
			return false, refusal(key + " is not a value")
		}
		if v == nil {
			delete(form, key)
			changed = true
			continue
		}
		if key == "dueAt" {
			at, ok := v.(string)
			if _, err := time.Parse(time.RFC3339, at); !ok || err != nil {
				return false, refusal("due_at is an RFC 3339 time, or null")
			}
		}
		set(key, v)
	}
	for key, v := range map[string]*bool{"assignAll": in.AssignAll, "noLate": in.NoLate, "shuffle": in.Shuffle,
		"allowUploads": in.AllowUploads, "uploadOnly": in.UploadOnly, "draft": in.Draft} {
		if v != nil {
			set(key, *v)
		}
	}
	for key, v := range map[string]*int{"attempts": in.Attempts, "latePenaltyPct": in.LatePenaltyPct} {
		if v != nil {
			set(key, *v)
		}
	}
	for key, v := range map[string]string{"marking": in.Marking, "showAnswers": in.ShowAnswers, "showGrades": in.ShowGrades} {
		if v != "" {
			set(key, v)
		}
	}
	if in.Assignees != nil {
		set("assignees", *in.Assignees)
	}
	if in.Files != nil {
		refs := []any{}
		for _, f := range *in.Files {
			item, err := itemRef(f.Type, f.ID)
			if err != nil {
				return false, err
			}
			key := "materialId"
			if item.Kind == store.MCPItemFile {
				key = "fileId"
			}
			refs = append(refs, map[string]any{key: f.ID})
		}
		set("files", refs)
	}
	return changed, nil
}

type setAssignmentStateIn struct {
	AssignmentID string `json:"assignment_id"`
	State        string `json:"state"`
}

func (in setAssignmentStateIn) aim(ctx context.Context, s Store) store.MCPWrite {
	return aimAt(ctx, s, assignmentItem(in.AssignmentID))
}

type setAssignmentStateOut struct {
	AssignmentID string         `json:"assignment_id"`
	State        string         `json:"state"`
	Assignment   map[string]any `json:"assignment,omitempty" jsonschema:"The assignment after the change, for a staff change"`
	// Processing: publishing waits on its lost canvas pictures (Epo
	// 2026-12-12, store.CanvasQueueAt).
	Processing string `json:"processing,omitempty" jsonschema:"Set when publishing is processing: Capy draws the draft's lost canvas pictures and publishes it after the last"`
}

// assignmentStates are each staff state's route and the operation its
// activity row names; done and not_done are the To do tick (todoTick).
var assignmentStates = map[string]struct {
	method, path string
	body         map[string]any
	operation    string
}{
	"publish":        {http.MethodPost, "publish", nil, "publish_assignment"},
	"republish":      {http.MethodPost, "republish", nil, "republish_assignment"},
	"close":          {http.MethodPut, "closed", map[string]any{"closed": true}, "close_assignment"},
	"reopen":         {http.MethodPut, "closed", map[string]any{"closed": false}, "reopen_assignment"},
	"release_grades": {http.MethodPost, "release-grades", nil, "release_grades"},
}

// setAssignmentState runs the state's route (§5 row 25): POST …/publish,
// …/republish or …/release-grades, or PUT …/closed; done and not_done are
// the To do tick (todoTick).
func (t *tools) setAssignmentState(ctx context.Context, c *call, in setAssignmentStateIn) (setAssignmentStateOut, error) {
	out := setAssignmentStateOut{AssignmentID: in.AssignmentID, State: in.State}
	if in.State == "done" || in.State == "not_done" {
		return out, t.todoTick(ctx, c, in.AssignmentID, in.State == "done")
	}
	state, ok := assignmentStates[in.State]
	if !ok {
		return out, refusal("state is publish, republish, close, reopen, release_grades, done or not_done")
	}
	var assignment map[string]any
	var body any
	if state.body != nil {
		body = state.body
	}
	if err := t.send(ctx, c, state.method, pathOf("assignments", in.AssignmentID, state.path), nil, body, &assignment); err != nil {
		return out, err
	}
	t.wroteItem(ctx, c, state.operation, assignmentItem(in.AssignmentID))
	out.Processing = publishingText(assignment)
	if assignment != nil {
		out.Assignment = appKind(withoutLinks(assignment))
	}
	return out, nil
}

// publishingText says a publish is processing, with its counts, when the
// assignment is publishing while its canvas pictures are drawn.
func publishingText(assignment map[string]any) string {
	manage, _ := assignment["manage"].(map[string]any)
	publishing, _ := manage["publishing"].(map[string]any)
	if publishing == nil {
		return ""
	}
	return fmt.Sprintf("Publishing is processing: %v of %v canvases drawn. Capy draws its lost canvas pictures "+
		"and publishes it after the last; read it with get_assignment to follow it.", publishing["done"], publishing["total"])
}

type deleteAssignmentIn struct {
	AssignmentID string `json:"assignment_id"`
}

func (in deleteAssignmentIn) aim(ctx context.Context, s Store) store.MCPWrite {
	return aimAt(ctx, s, assignmentItem(in.AssignmentID))
}

type deleteAssignmentOut struct {
	AssignmentID string `json:"assignment_id"`
	Deleted      bool   `json:"deleted"`
}

// deleteAssignment deletes an assignment or graded quiz with its results as
// the app's Delete does, DELETE /api/assignments/{id} (Epo 2026-12-03,
// "Delete any, like Canvas"): its attempts, marks and grades, and a graded
// quiz's own quiz. Nothing restores it. Its place is read first: the row
// is gone after.
func (t *tools) deleteAssignment(ctx context.Context, c *call, in deleteAssignmentIn) (deleteAssignmentOut, error) {
	item := assignmentItem(in.AssignmentID)
	place, _ := t.store.MCPItemPlace(ctx, item)
	if err := t.send(ctx, c, http.MethodDelete, pathOf("assignments", in.AssignmentID), nil, nil, nil); err != nil {
		return deleteAssignmentOut{}, err
	}
	c.wrote("delete_assignment", place.WorkspaceID, item)
	return deleteAssignmentOut{AssignmentID: in.AssignmentID, Deleted: true}, nil
}

// todoTick checks an assignment off the user's To do, or back on, as the
// app's To do tick does (useTodoTick, Epo 2026-12-02: "do exactly what todo
// tick does"): a plain assignment, which takes no uploads, is ticked done
// (PUT …/done); anything else, an assignment taking files or a graded quiz,
// is checked off (PUT …/todo-check), which submits and hands in nothing.
// What the app offers no tick for is refused, as its canTick decides
// (TodoTable.tsx): a closed one, and putting back one submitted or handed in.
// Staff's tick of the answers waiting on them is not offered.
func (t *tools) todoTick(ctx context.Context, c *call, id string, checked bool) error {
	var a struct {
		Kind         string `json:"kind"`
		AllowUploads bool   `json:"allowUploads"`
		Closed       bool   `json:"closed"`
		Mine         *struct {
			Done bool `json:"done"`
		} `json:"mine"`
	}
	if err := t.get(ctx, c, pathOf("assignments", id), nil, &a); err != nil {
		return err
	}
	plain := a.Kind == "unmarked" && !a.AllowUploads
	switch {
	case a.Mine == nil:
		// Not given to the user: the route answers not found or not allowed.
	case a.Closed:
		return refusal(tickClosed)
	case !checked && !plain && a.Mine.Done:
		return refusal(tickSubmitted)
	}
	path, body := "todo-check", map[string]any{"approvals": false, "checked": checked}
	if plain {
		path, body = "done", map[string]any{"done": checked}
	}
	if err := t.send(ctx, c, http.MethodPut, pathOf("assignments", id, path), nil, body, nil); err != nil {
		return err
	}
	operation := "set_done"
	if !checked {
		operation = "set_not_done"
	}
	t.wroteItem(ctx, c, operation, assignmentItem(id))
	return nil
}

type setMarksIn struct {
	AttemptID    string          `json:"attempt_id,omitempty"`
	QuestionID   string          `json:"question_id,omitempty"`
	Parts        []partMark      `json:"parts,omitempty"`
	Comment      *string         `json:"comment,omitempty"`
	AssignmentID string          `json:"assignment_id,omitempty"`
	UserID       string          `json:"user_id,omitempty"`
	Points       json.RawMessage `json:"points,omitempty"`
}

type partMark struct {
	PartID string    `json:"part_id"`
	Items  []float64 `json:"items,omitempty"`
	Mark   *float64  `json:"mark,omitempty"`
}

// aim is the assignment, the attempt's when the call names an attempt.
func (in setMarksIn) aim(ctx context.Context, s Store) store.MCPWrite {
	id := in.AssignmentID
	if in.AttemptID != "" {
		id, _ = s.MCPAttemptAssignment(ctx, in.AttemptID)
	}
	if id == "" {
		return store.MCPWrite{}
	}
	return aimAt(ctx, s, assignmentItem(id))
}

type setMarksOut struct {
	AttemptID      string     `json:"attempt_id,omitempty"`
	QuestionID     string     `json:"question_id,omitempty"`
	Parts          []partSeen `json:"parts,omitempty" jsonschema:"The question's parts as now marked"`
	Comment        string     `json:"comment,omitempty"`
	Correct        *float64   `json:"correct,omitempty" jsonschema:"The attempt's marks decided so far"`
	Mark           *float64   `json:"mark,omitempty" jsonschema:"The same after any late penalty, which is what counts"`
	Total          *float64   `json:"total,omitempty"`
	WaitingAnswers *int       `json:"waiting_answers,omitempty" jsonschema:"Answers in the attempt still waiting for a mark"`
	AssignmentID   string     `json:"assignment_id,omitempty"`
	UserID         string     `json:"user_id,omitempty"`
	Points         *float64   `json:"points,omitempty" jsonschema:"The member's grade now; absent once cleared"`
}

type partSeen struct {
	PartID  string   `json:"part_id"`
	Awarded *float64 `json:"awarded,omitempty"`
	Marks   *float64 `json:"marks,omitempty"`
	Waiting bool     `json:"waiting,omitempty" jsonschema:"It still waits for a mark"`
}

// setMarks saves a teacher's marks (§5 row 26): one question's marks and
// comment on a member's attempt (POST /api/assignment-attempts/{id}/marks),
// keeping the comment there when the call names none, as the app's box
// does; or a member's grade (PUT /api/assignments/{id}/grades/{userId}).
func (t *tools) setMarks(ctx context.Context, c *call, in setMarksIn) (setMarksOut, error) {
	var out setMarksOut
	marks := in.AttemptID != "" || in.QuestionID != "" || in.Parts != nil || in.Comment != nil
	grade := in.AssignmentID != "" || in.UserID != "" || len(in.Points) > 0
	switch {
	case marks == grade:
		return out, refusal("give attempt_id and question_id to mark a question, or assignment_id, user_id and points to grade a member")
	case grade && (in.AssignmentID == "" || in.UserID == "" || len(in.Points) == 0):
		return out, refusal("a grade needs assignment_id, user_id and points (null clears it)")
	case marks && (in.AttemptID == "" || in.QuestionID == ""):
		return out, refusal("marks need attempt_id and question_id")
	case marks && len(in.Parts) == 0 && in.Comment == nil:
		// Saving signs the comment, so a save changing nothing would re-sign
		// it, as the app's Save refuses to.
		return out, refusal("give parts or comment: nothing to save")
	}
	if grade {
		var points *float64
		if err := json.Unmarshal(in.Points, &points); err != nil {
			return out, refusal("points is a number, or null")
		}
		body := map[string]any{}
		if points != nil {
			body["points"] = *points
		}
		if err := t.send(ctx, c, http.MethodPut, pathOf("assignments", in.AssignmentID, "grades", in.UserID), nil, body, nil); err != nil {
			return out, err
		}
		t.wroteItem(ctx, c, "set_grade", assignmentItem(in.AssignmentID))
		return setMarksOut{AssignmentID: in.AssignmentID, UserID: in.UserID, Points: points}, nil
	}
	comment := ""
	if in.Comment != nil {
		// Trimmed, as the app's box sends it.
		comment = strings.TrimSpace(*in.Comment)
	} else {
		var attempt struct {
			Questions []map[string]any `json:"questions"`
		}
		if err := t.get(ctx, c, pathOf("assignment-attempts", in.AttemptID), nil, &attempt); err != nil {
			return out, err
		}
		for _, q := range attempt.Questions {
			if q["id"] == in.QuestionID {
				comment, _ = q["comment"].(string)
			}
		}
	}
	parts := make([]map[string]any, 0, len(in.Parts))
	for _, p := range in.Parts {
		part := map[string]any{"partId": p.PartID}
		if p.Items != nil {
			part["items"] = p.Items
		}
		if p.Mark != nil {
			part["mark"] = *p.Mark
		}
		parts = append(parts, part)
	}
	var marked struct {
		AssignmentID   string           `json:"assignmentId"`
		Correct        float64          `json:"correct"`
		Mark           float64          `json:"mark"`
		Total          float64          `json:"total"`
		WaitingAnswers int              `json:"waitingAnswers"`
		Questions      []map[string]any `json:"questions"`
	}
	if err := t.send(ctx, c, http.MethodPost, pathOf("assignment-attempts", in.AttemptID, "marks"), nil,
		map[string]any{"questionId": in.QuestionID, "parts": parts, "comment": comment}, &marked); err != nil {
		return out, err
	}
	t.wroteItem(ctx, c, "set_marks", assignmentItem(marked.AssignmentID))
	out = setMarksOut{AttemptID: in.AttemptID, QuestionID: in.QuestionID, Correct: &marked.Correct, Mark: &marked.Mark,
		Total: &marked.Total, WaitingAnswers: &marked.WaitingAnswers, Parts: []partSeen{}}
	for _, q := range marked.Questions {
		if q["id"] != in.QuestionID {
			continue
		}
		out.Comment, _ = q["comment"].(string)
		list, _ := q["parts"].([]any)
		for _, raw := range list {
			p, _ := raw.(map[string]any)
			seen := partSeen{}
			seen.PartID, _ = p["id"].(string)
			if v, ok := p["awarded"].(float64); ok {
				seen.Awarded = &v
			}
			if v, ok := p["marks"].(float64); ok {
				seen.Marks = &v
			}
			_, seen.Waiting = p["pending"]
			out.Parts = append(out.Parts, seen)
		}
	}
	return out, nil
}
