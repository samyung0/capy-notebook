package mcpserver

import (
	"context"
	"net/url"
	"strconv"
	"strings"

	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The study reads (todo-mcp.md §5 rows 27 and 28, D8): what Learning,
// Practice, Study, Members, History and the result pages show, from the
// routes those pages read, as the user. A learner reads their own; the
// members routes answer a class's owner and editors alone, so a learner's
// member_id reads not found or not allowed (D9). Each result passes the
// app's JSON through, its lists paged together under the budget.

// touchRows records a listing read of each workspace rows name
// (workspaceId), as list_files does for a list across workspaces.
func touchRows(c *call, body map[string]any, keys ...string) {
	for _, key := range keys {
		rows, _ := body[key].([]any)
		for _, raw := range rows {
			row, _ := raw.(map[string]any)
			ws, _ := row["workspaceId"].(string)
			c.touch(ws, store.MCPItem{})
		}
	}
}

type getStudyIn struct {
	WorkspaceID string `json:"workspace_id,omitempty"`
	TopicID     string `json:"topic_id,omitempty"`
	List        string `json:"list,omitempty"`
	MemberID    string `json:"member_id,omitempty"`
	MaterialID  string `json:"material_id,omitempty"`
	QuestionID  string `json:"question_id,omitempty"`
	Cursor      string `json:"cursor,omitempty"`
}

// studyList is the questions route's list for topic_id or list.
func (in getStudyIn) studyList() url.Values {
	if in.TopicID != "" {
		return url.Values{"list": {"topic"}, "topicId": {in.TopicID}}
	}
	return url.Values{"list": {in.List}}
}

// getStudy reads the page the arguments name (§5 row 27): Learning's
// Overview and Continue (GET /api/learning/overview, …/continue); a
// workspace's Practice (GET /api/workspaces/{id}/practice) with the learner's
// labels (…/study/topics) or, for a class's staff, the members' standings
// (…/study/members); a topic's or Frequently wrong's questions
// (…/study/questions); a member's profile, questions and answer (…/study/
// members/{memberId}, …/questions, …/answers/{materialId}/{questionId}).
func (t *tools) getStudy(ctx context.Context, c *call, in getStudyIn) (map[string]any, error) {
	questions := in.TopicID != "" || in.List != ""
	answer := in.MaterialID != "" || in.QuestionID != ""
	switch {
	case in.WorkspaceID == "" && (questions || in.MemberID != "" || answer):
		return nil, refusal("topic_id, list, member_id, material_id and question_id go with workspace_id")
	case in.TopicID != "" && in.List != "":
		return nil, refusal("give topic_id or list, not both")
	case answer && (in.MemberID == "" || in.MaterialID == "" || in.QuestionID == "" || questions):
		return nil, refusal("a member's answer takes member_id, material_id and question_id only")
	}
	room := resultBudget - 512
	if in.WorkspaceID == "" {
		var overview, more map[string]any
		if err := t.get(ctx, c, "/api/learning/overview", nil, &overview); err != nil {
			return nil, err
		}
		if err := t.get(ctx, c, "/api/learning/continue", nil, &more); err != nil {
			return nil, err
		}
		overview["continue"] = more["items"]
		lists := []string{"next", "workspaces", "teaches", "continue"}
		for _, list := range lists {
			rows, _ := overview[list].([]any)
			for _, row := range rows {
				if row, ok := row.(map[string]any); ok {
					withoutIconLink(row)
				}
			}
		}
		next, err := pageLists(overview, lists, in.Cursor, room)
		touchRows(c, overview, lists...)
		return paged(overview, "overview", next), err
	}
	ws := pathOf("workspaces", in.WorkspaceID, "study")
	var body map[string]any
	view, lists := "", []string{}
	switch {
	case answer:
		if err := t.get(ctx, c, ws+"/members/"+url.PathEscape(in.MemberID)+"/answers/"+url.PathEscape(in.MaterialID)+
			"/"+url.PathEscape(in.QuestionID), nil, &body); err != nil {
			return nil, err
		}
		c.touch(in.WorkspaceID, store.MCPItem{Kind: store.MCPItemMaterial, ID: in.MaterialID})
		return paged(body, "member_answer", ""), nil
	case in.MemberID != "" && questions:
		if err := t.get(ctx, c, ws+"/members/"+url.PathEscape(in.MemberID)+"/questions", in.studyList(), &body); err != nil {
			return nil, err
		}
		view, lists = "member_questions", []string{"questions"}
	case in.MemberID != "":
		if err := t.get(ctx, c, ws+"/members/"+url.PathEscape(in.MemberID), nil, &body); err != nil {
			return nil, err
		}
		rows, _ := body["assignments"].([]any)
		for _, row := range rows {
			if a, ok := row.(map[string]any); ok {
				appKind(a)
			}
		}
		view, lists = "member", []string{"assignments", "topics", "missed", "activity"}
	case questions:
		if err := t.get(ctx, c, ws+"/questions", in.studyList(), &body); err != nil {
			return nil, err
		}
		view, lists = "questions", []string{"questions"}
	default:
		var err error
		if body, view, lists, err = t.practice(ctx, c, in.WorkspaceID); err != nil {
			return nil, err
		}
	}
	c.touch(in.WorkspaceID, store.MCPItem{})
	next, err := pageLists(body, lists, in.Cursor, room)
	return paged(body, view, next), err
}

// practice is a workspace's Practice page with its study standing: a
// learner's own labels per topic, or for a class's owner and editors each
// member's standing (Study → Members), as the app's Study page picks: by the
// persisted role (studyView), so a link editor reads their own and a frozen
// owner still reads the members', as the members routes admit them.
func (t *tools) practice(ctx context.Context, c *call, workspaceID string) (map[string]any, string, []string, error) {
	var w apimodel.Workspace
	if err := t.get(ctx, c, pathOf("workspaces", workspaceID), nil, &w); err != nil {
		return nil, "", nil, err
	}
	var practice map[string]any
	if err := t.get(ctx, c, pathOf("workspaces", workspaceID, "practice"), nil, &practice); err != nil {
		return nil, "", nil, err
	}
	body := map[string]any{"suggestions": practice["suggestions"], "practice_items": practice["items"],
		"reviews": practice["reviews"]}
	if members, ok := practice["members"]; ok {
		body["class_members"] = members
	}
	if w.Kind == store.WorkspaceClass && w.Role != nil && store.RoleCanEdit(*w.Role) {
		var standing map[string]any
		if err := t.get(ctx, c, pathOf("workspaces", workspaceID, "study", "members"), nil, &standing); err != nil {
			return nil, "", nil, err
		}
		body["members"], body["topics"] = standing["members"], standing["topics"]
		return body, "staff", []string{"suggestions", "practice_items", "reviews", "members", "topics"}, nil
	}
	var topics map[string]any
	if err := t.get(ctx, c, pathOf("workspaces", workspaceID, "study", "topics"), nil, &topics); err != nil {
		return nil, "", nil, err
	}
	body["topics"] = topics["topics"]
	return body, "learner", []string{"suggestions", "practice_items", "reviews", "topics"}, nil
}

// paged is a study read's result: the app's JSON, which page it is, and the
// cursor of the rest.
func paged(body map[string]any, view, next string) map[string]any {
	if body == nil {
		body = map[string]any{}
	}
	body["view"] = view
	if next != "" {
		body["next_cursor"] = next
	}
	return body
}

type listAttemptsIn struct {
	WorkspaceID string   `json:"workspace_id,omitempty"`
	Kind        []string `json:"kind,omitempty"`
	Status      []string `json:"status,omitempty"`
	Sort        string   `json:"sort,omitempty"`
	Order       string   `json:"order,omitempty"`
	Limit       int      `json:"limit,omitempty"`
	Cursor      string   `json:"cursor,omitempty"`
	AttemptID   string   `json:"attempt_id,omitempty"`
	SessionID   string   `json:"session_id,omitempty"`
}

// listAttempts reads the user's History (GET /api/learning/history), a quiz
// or flashcard attempt's result (GET /api/attempts/{id}) or a review
// session's (GET /api/review/sessions/{id}/result) (§5 row 28).
func (t *tools) listAttempts(ctx context.Context, c *call, in listAttemptsIn) (map[string]any, error) {
	filtered := in.WorkspaceID != "" || in.Kind != nil || in.Status != nil || in.Sort != "" || in.Order != "" || in.Limit != 0
	switch {
	case in.AttemptID != "" && in.SessionID != "":
		return nil, refusal("give attempt_id or session_id, not both")
	case (in.AttemptID != "" || in.SessionID != "") && filtered:
		return nil, refusal("a result takes cursor only")
	}
	room := resultBudget - 512
	if in.SessionID != "" {
		var result map[string]any
		if err := t.get(ctx, c, pathOf("review", "sessions", in.SessionID, "result"), nil, &result); err != nil {
			return nil, err
		}
		session, _ := result["session"].(map[string]any)
		ws, _ := session["workspaceId"].(string)
		c.touch(ws, store.MCPItem{})
		next, err := pageLists(result, []string{"items"}, in.Cursor, room)
		return paged(result, "review_result", next), err
	}
	if in.AttemptID != "" {
		var result map[string]any
		if err := t.get(ctx, c, pathOf("attempts", in.AttemptID), nil, &result); err != nil {
			return nil, err
		}
		ws, _ := result["workspaceId"].(string)
		material, _ := result["materialId"].(string)
		if material != "" {
			c.touch(ws, store.MCPItem{Kind: store.MCPItemMaterial, ID: material})
		} else {
			c.touch(ws, store.MCPItem{})
		}
		// Each question with the answers to its parts beside it, as
		// get_assignment shows an attempt.
		questions, _ := result["questions"].([]any)
		answers, _ := result["answers"].(map[string]any)
		rows := make([]any, 0, len(questions))
		for _, raw := range questions {
			q, _ := raw.(map[string]any)
			given := map[string]any{}
			parts, _ := q["parts"].([]any)
			for _, p := range parts {
				part, _ := p.(map[string]any)
				id, _ := part["id"].(string)
				if answer, ok := answers[id]; ok {
					given[id] = answer
				}
			}
			rows = append(rows, map[string]any{"question": q, "answers": given})
		}
		result["questions"] = rows
		delete(result, "answers")
		next, err := pageLists(result, []string{"questions", "cards"}, in.Cursor, room)
		return paged(result, "attempt_result", next), err
	}
	offset, err := offsetOf(in.Cursor)
	if err != nil {
		return nil, err
	}
	query := url.Values{"offset": {strconv.Itoa(offset)}}
	for name, value := range map[string]string{"workspaceId": in.WorkspaceID, "kind": strings.Join(in.Kind, ","),
		"status": strings.Join(in.Status, ","), "sort": in.Sort, "dir": in.Order} {
		if value != "" {
			query.Set(name, value)
		}
	}
	if in.Limit > 0 {
		query.Set("limit", strconv.Itoa(in.Limit))
	}
	var history struct {
		Items []map[string]any `json:"items"`
		More  bool             `json:"more"`
	}
	if err := t.get(ctx, c, "/api/learning/history", query, &history); err != nil {
		return nil, err
	}
	for _, row := range history.Items {
		withoutIconLink(row)
	}
	routeNext := ""
	if history.More {
		routeNext = strconv.Itoa(offset + len(history.Items))
	}
	page, next := pageRoute(history.Items, offset, routeNext, room)
	for _, row := range page {
		ws, _ := row["workspaceId"].(string)
		c.touch(ws, store.MCPItem{})
	}
	out := map[string]any{"attempts": page, "view": "history"}
	if next != "" {
		out["next_cursor"] = next
	}
	return out, nil
}
