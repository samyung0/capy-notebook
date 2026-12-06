package mcpserver

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The Go write tools (todo-mcp.md §5 rows 9, 10, 15–18, 20 and 21; 19 is in
// uploads.go). Each runs the app's own routes as the user, so the app's
// validation, caps, account gates, role checks and rate classes decide; each
// records what it changed with call.wrote for the activity (D18, D21).

// itemRef is a file or material an argument names: type file or material.
func itemRef(kind, id string) (store.MCPItem, error) {
	switch kind {
	case "file":
		return store.MCPItem{Kind: store.MCPItemFile, ID: id}, nil
	case "material":
		return store.MCPItem{Kind: store.MCPItemMaterial, ID: id}, nil
	}
	return store.MCPItem{}, refusal("type is file or material")
}

// resourceKind is the trash routes' name for an item's kind.
func resourceKind(item store.MCPItem) agenttools.ResourceKind {
	if item.Kind == store.MCPItemFile {
		return agenttools.KindSourceFile
	}
	return agenttools.KindMaterial
}

// itemPath is the item's route under /api: files/{id} or materials/{id}.
func itemPath(item store.MCPItem, rest ...string) string {
	collection := "materials"
	if item.Kind == store.MCPItemFile {
		collection = "files"
	}
	return pathOf(append([]string{collection, item.ID}, rest...)...)
}

// aimAt is a write's aim at an item where it is now (outside workspaces when
// it cannot be read).
func aimAt(ctx context.Context, s Store, item store.MCPItem) store.MCPWrite {
	place, _ := s.MCPItemPlace(ctx, item)
	return store.MCPWrite{WorkspaceID: place.WorkspaceID, Item: item}
}

// aimRef is aimAt for an item an argument names, or no aim for a type that
// is neither file nor material (the handler refuses it).
func aimRef(ctx context.Context, s Store, kind, id string) store.MCPWrite {
	item, err := itemRef(kind, id)
	if err != nil {
		return store.MCPWrite{}
	}
	return aimAt(ctx, s, item)
}

// wroteItem records operation on item where it is now (outside workspaces
// when it cannot be read).
func (t *tools) wroteItem(ctx context.Context, c *call, operation string, item store.MCPItem) store.MCPPlace {
	place, _ := t.store.MCPItemPlace(ctx, item)
	c.wrote(operation, place.WorkspaceID, item)
	return place
}

type saveWorkspaceIn struct {
	WorkspaceID string    `json:"workspace_id,omitempty"`
	Name        string    `json:"name,omitempty"`
	Description *string   `json:"description,omitempty"`
	Kind        string    `json:"kind,omitempty"`
	Tags        *[]string `json:"tags,omitempty"`
}

func (in saveWorkspaceIn) aim(context.Context, Store) store.MCPWrite {
	if in.WorkspaceID == "" {
		return store.MCPWrite{}
	}
	return store.MCPWrite{WorkspaceID: in.WorkspaceID, Item: store.MCPItem{Kind: store.MCPItemWorkspace, ID: in.WorkspaceID}}
}

type saveWorkspaceOut struct {
	Workspace workspace `json:"workspace"`
	Created   bool      `json:"created"`
}

// saveWorkspace creates a workspace (POST /api/workspaces) or changes one
// (PATCH /api/workspaces/{id}); kind only at create (§5 row 9, D24).
func (t *tools) saveWorkspace(ctx context.Context, c *call, in saveWorkspaceIn) (saveWorkspaceOut, error) {
	var tags *[]apimodel.TagInput
	if in.Tags != nil {
		list := make([]apimodel.TagInput, 0, len(*in.Tags))
		for _, value := range *in.Tags {
			list = append(list, apimodel.TagInput{Value: apimodel.TagValue(value)})
		}
		tags = &list
	}
	var saved apimodel.Workspace
	if in.WorkspaceID == "" {
		if in.Name == "" {
			return saveWorkspaceOut{}, refusal("name is required to create a workspace")
		}
		body := map[string]any{"name": in.Name}
		if in.Description != nil {
			body["description"] = *in.Description
		}
		if in.Kind != "" {
			body["kind"] = in.Kind
		}
		if tags != nil {
			body["tags"] = *tags
		}
		if err := t.send(ctx, c, http.MethodPost, "/api/workspaces", nil, body, &saved); err != nil {
			return saveWorkspaceOut{}, err
		}
		c.wrote("create_workspace", saved.ID, store.MCPItem{Kind: store.MCPItemWorkspace, ID: saved.ID})
		return saveWorkspaceOut{Workspace: workspaceRow(saved), Created: true}, nil
	}
	if in.Kind != "" {
		return saveWorkspaceOut{}, refusal("kind is set only when a workspace is made")
	}
	body := map[string]any{}
	if in.Name != "" {
		body["name"] = in.Name
	}
	if in.Description != nil {
		body["description"] = *in.Description
	}
	if tags != nil {
		body["tags"] = *tags
	}
	if len(body) == 0 {
		return saveWorkspaceOut{}, refusal("give name, description or tags to change")
	}
	if err := t.send(ctx, c, http.MethodPatch, pathOf("workspaces", in.WorkspaceID), nil, body, &saved); err != nil {
		return saveWorkspaceOut{}, err
	}
	c.wrote("update_workspace", saved.ID, store.MCPItem{Kind: store.MCPItemWorkspace, ID: saved.ID})
	return saveWorkspaceOut{Workspace: workspaceRow(saved)}, nil
}

type saveTopicIn struct {
	WorkspaceID string  `json:"workspace_id"`
	TopicID     string  `json:"topic_id,omitempty"`
	Name        string  `json:"name,omitempty"`
	Description *string `json:"description,omitempty"`
	Order       *int    `json:"order,omitempty"`
	Delete      bool    `json:"delete,omitempty"`
}

func (in saveTopicIn) aim(context.Context, Store) store.MCPWrite {
	aim := store.MCPWrite{WorkspaceID: in.WorkspaceID}
	if in.TopicID != "" {
		aim.Item = store.MCPItem{Kind: store.MCPItemTopic, ID: in.TopicID}
	}
	return aim
}

type savedTopic struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspace_id"`
	Name        string `json:"name,omitempty"`
	Description string `json:"description,omitempty"`
	Order       int    `json:"order"`
	Created     bool   `json:"created,omitempty"`
	Deleted     bool   `json:"deleted,omitempty" jsonschema:"The topic is gone; its items stay in the workspace outside any topic"`
}

// saveTopic creates (POST /api/workspaces/{id}/topics), changes (PATCH
// /api/topics/{id}) or deletes (DELETE /api/topics/{id}) a topic, and places
// it in the order as the app's drag and drop does (§5 row 10, D24). A topic
// to change or delete must be one of workspace_id's, read through its topics
// route, so the activity names the right workspace.
func (t *tools) saveTopic(ctx context.Context, c *call, in saveTopicIn) (savedTopic, error) {
	created := in.TopicID == ""
	switch {
	case in.Delete && (created || in.Name != "" || in.Description != nil || in.Order != nil):
		return savedTopic{}, refusal("delete takes workspace_id and topic_id only")
	case created && in.Name == "":
		return savedTopic{}, refusal("name is required to create a topic")
	case !created && !in.Delete && in.Name == "" && in.Description == nil && in.Order == nil:
		return savedTopic{}, refusal("give name, description, order or delete")
	}
	var saved apimodel.Topic
	if !created {
		var err error
		if saved, err = t.topicIn(ctx, c, in.WorkspaceID, in.TopicID); err != nil {
			return savedTopic{}, err
		}
	}
	item := store.MCPItem{Kind: store.MCPItemTopic, ID: in.TopicID}
	if in.Delete {
		if err := t.send(ctx, c, http.MethodDelete, pathOf("topics", in.TopicID), nil, nil, nil); err != nil {
			return savedTopic{}, err
		}
		c.wrote("delete_topic", in.WorkspaceID, item)
		return savedTopic{ID: in.TopicID, WorkspaceID: in.WorkspaceID, Deleted: true}, nil
	}
	body := map[string]any{}
	if in.Name != "" {
		body["name"] = in.Name
	}
	if in.Description != nil {
		body["description"] = *in.Description
	}
	operation := "update_topic"
	switch {
	case created:
		if err := t.send(ctx, c, http.MethodPost, pathOf("workspaces", in.WorkspaceID, "topics"), nil, body, &saved); err != nil {
			return savedTopic{}, err
		}
		operation, item.ID = "create_topic", saved.ID
		c.wrote(operation, saved.WorkspaceID, item)
	case len(body) > 0:
		if err := t.send(ctx, c, http.MethodPatch, pathOf("topics", in.TopicID), nil, body, &saved); err != nil {
			return savedTopic{}, err
		}
		c.wrote(operation, saved.WorkspaceID, item)
	}
	if in.Order != nil {
		if err := t.placeTopic(ctx, c, saved.WorkspaceID, saved.ID, *in.Order); err != nil {
			if c.write != nil && refused(err) {
				return savedTopic{}, refusal("the topic " + saved.ID + " was saved; then its order was refused: " + err.Error())
			}
			return savedTopic{}, err
		}
		c.wrote(operation, saved.WorkspaceID, item)
		saved.Order = *in.Order
	}
	return savedTopic{ID: saved.ID, WorkspaceID: saved.WorkspaceID, Name: saved.Name, Description: saved.Description,
		Order: saved.Order, Created: created}, nil
}

// topicIn reads a topic of the workspace, refusing one of another.
func (t *tools) topicIn(ctx context.Context, c *call, workspaceID, topicID string) (apimodel.Topic, error) {
	var topics []apimodel.Topic
	if err := t.get(ctx, c, pathOf("workspaces", workspaceID, "topics"), nil, &topics); err != nil {
		return apimodel.Topic{}, err
	}
	i := slices.IndexFunc(topics, func(tp apimodel.Topic) bool { return tp.ID == topicID })
	if i < 0 {
		return apimodel.Topic{}, refusal("topic_id is not a topic of workspace_id")
	}
	return topics[i], nil
}

// placeTopic puts a topic at place order (0 first) among its workspace's
// topics as the app's drag and drop does: the whole order, sent to POST
// /api/workspaces/{id}/topics/reorder.
func (t *tools) placeTopic(ctx context.Context, c *call, workspaceID, topicID string, order int) error {
	var topics []apimodel.Topic
	if err := t.get(ctx, c, pathOf("workspaces", workspaceID, "topics"), nil, &topics); err != nil {
		return err
	}
	ids := []string{}
	for _, tp := range topics {
		if tp.ID != topicID {
			ids = append(ids, tp.ID)
		}
	}
	if order > len(ids) {
		return refusal(fmt.Sprintf("order is at most %d, the place after the last topic", len(ids)))
	}
	return t.send(ctx, c, http.MethodPost, pathOf("workspaces", workspaceID, "topics", "reorder"), nil,
		map[string]any{"ids": slices.Insert(ids, order, topicID)}, nil)
}

type updateItemIn struct {
	Type        string `json:"type"`
	ID          string `json:"id"`
	WorkspaceID string `json:"workspace_id,omitempty"`
	Name        string `json:"name,omitempty"`
	TopicID     string `json:"topic_id,omitempty"`
	AfterID     string `json:"after_id,omitempty"`
	Hidden      *bool  `json:"hidden,omitempty"`
}

// aim is the item where it is now, or the workspace a file moves into.
func (in updateItemIn) aim(ctx context.Context, s Store) store.MCPWrite {
	aim := aimRef(ctx, s, in.Type, in.ID)
	if in.WorkspaceID != "" {
		aim.WorkspaceID = in.WorkspaceID
	}
	return aim
}

type updateItemOut struct {
	Type        string   `json:"type"`
	ID          string   `json:"id"`
	WorkspaceID string   `json:"workspace_id,omitempty" jsonschema:"Absent outside workspaces"`
	TopicID     string   `json:"topic_id,omitempty" jsonschema:"Absent outside topics"`
	Changed     []string `json:"changed" jsonschema:"What changed: workspace, name, topic, hidden, order"`
}

// updateItem renames, files, hides or shows, orders and moves an item into a
// workspace, each through the route the app uses (§5 row 15, D24): the move
// POST /api/files/move, then PATCH /api/files/{id} or
// /api/materials/{id}/metadata (the app's rename and topic route for every
// material kind), PUT …/hidden, and POST /api/workspaces/{id}/content/reorder.
// A refused step leaves the steps before it made, and says so.
func (t *tools) updateItem(ctx context.Context, c *call, in updateItemIn) (updateItemOut, error) {
	item, err := itemRef(in.Type, in.ID)
	if err != nil {
		return updateItemOut{}, err
	}
	switch {
	case in.WorkspaceID == "" && in.Name == "" && in.TopicID == "" && in.AfterID == "" && in.Hidden == nil:
		return updateItemOut{}, refusal("give workspace_id, name, topic_id, after_id or hidden to change")
	case in.WorkspaceID != "" && item.Kind != store.MCPItemFile:
		return updateItemOut{}, refusal("workspace_id moves a file from outside workspaces into one; notes, quizzes and sets stay where they are")
	}
	changed := []string{}
	step := func(err error, names ...string) error {
		if err == nil {
			changed = append(changed, names...)
			return nil
		}
		if len(changed) == 0 {
			return err
		}
		// What changed before stays changed, and is in the activity.
		t.wroteItem(ctx, c, "update_item", item)
		if refused(err) {
			return refusal("changed " + strings.Join(changed, ", ") + "; then " + strings.Join(names, " and ") +
				" was refused: " + err.Error())
		}
		return err
	}
	topicDone := false
	if in.WorkspaceID != "" {
		// The move files the file in topic_id, or outside topics.
		body := map[string]any{"fileIds": []string{in.ID}, "workspaceId": in.WorkspaceID}
		if in.TopicID != "" && in.TopicID != "none" {
			body["topicId"] = in.TopicID
		}
		names := []string{"workspace"}
		if in.TopicID != "" {
			names, topicDone = append(names, "topic"), true
		}
		if err := step(t.send(ctx, c, http.MethodPost, "/api/files/move", nil, body, nil), names...); err != nil {
			return updateItemOut{}, err
		}
	}
	if in.Name != "" || (in.TopicID != "" && !topicDone) {
		body := map[string]any{}
		if in.Name != "" {
			field := "name"
			if item.Kind == store.MCPItemMaterial {
				field = "title"
			}
			body[field] = in.Name
		}
		if in.TopicID != "" && !topicDone {
			// The routes' empty topic id takes the item out of its topic.
			topicID := in.TopicID
			if topicID == "none" {
				topicID = ""
			}
			body["topicId"] = topicID
		}
		path := itemPath(item)
		if item.Kind == store.MCPItemMaterial {
			path = itemPath(item, "metadata")
		}
		names := []string{}
		if in.Name != "" {
			names = append(names, "name")
		}
		if _, ok := body["topicId"]; ok {
			names = append(names, "topic")
		}
		if err := step(t.send(ctx, c, http.MethodPatch, path, nil, body, nil), names...); err != nil {
			return updateItemOut{}, err
		}
	}
	if in.Hidden != nil {
		if err := step(t.send(ctx, c, http.MethodPut, itemPath(item, "hidden"), nil,
			map[string]any{"hidden": *in.Hidden}, nil), "hidden"); err != nil {
			return updateItemOut{}, err
		}
	}
	if in.AfterID != "" {
		if err := step(t.placeAfter(ctx, c, item, in.AfterID), "order"); err != nil {
			return updateItemOut{}, err
		}
	}
	place := t.wroteItem(ctx, c, "update_item", item)
	return updateItemOut{Type: in.Type, ID: in.ID, WorkspaceID: place.WorkspaceID, TopicID: place.TopicID, Changed: changed}, nil
}

// contentRow is a file or material as the workspace's tree orders it.
type contentRow struct {
	ID       string    `json:"id"`
	TopicID  *string   `json:"topicId"`
	Position int64     `json:"position"`
	AddedAt  time.Time `json:"addedAt"`
	Created  time.Time `json:"createdAt"`
	kind     string
}

// placeAfter puts item right after another item of its topic, or first, as
// the app's drag and drop does: the topic's rows in the tree's order (by
// position, files first on ties, then newest; src/features/workspace/
// workspaceContent.ts), the item taken out and put back, sent whole to the
// reorder route.
func (t *tools) placeAfter(ctx context.Context, c *call, item store.MCPItem, afterID string) error {
	place, err := t.store.MCPItemPlace(ctx, item)
	if errors.Is(err, store.ErrNotFound) {
		return refusal("not found or not allowed")
	}
	if err != nil {
		return err
	}
	if place.WorkspaceID == "" {
		return refusal("an item outside workspaces has no order")
	}
	var files, materials []contentRow
	if err := t.get(ctx, c, pathOf("workspaces", place.WorkspaceID, "files"), nil, &files); err != nil {
		return err
	}
	if err := t.get(ctx, c, pathOf("workspaces", place.WorkspaceID, "materials"), nil, &materials); err != nil {
		return err
	}
	var rows []contentRow
	for kind, list := range map[string][]contentRow{"file": files, "material": materials} {
		for _, row := range list {
			if row.TopicID != nil && *row.TopicID != "" && *row.TopicID == place.TopicID ||
				(row.TopicID == nil || *row.TopicID == "") && place.TopicID == "" {
				row.kind = kind
				rows = append(rows, row)
			}
		}
	}
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if a.Position != b.Position {
			return a.Position < b.Position
		}
		if a.kind != b.kind {
			return a.kind == "file"
		}
		return a.added().After(b.added())
	})
	kind := "material"
	if item.Kind == store.MCPItemFile {
		kind = "file"
	}
	order := []apimodel.ContentOrderItem{}
	for _, row := range rows {
		if row.ID != item.ID || row.kind != kind {
			order = append(order, apimodel.ContentOrderItem{ID: row.ID, Type: row.kind})
		}
	}
	at := 0
	if afterID != "first" {
		at = slices.IndexFunc(order, func(o apimodel.ContentOrderItem) bool { return o.ID == afterID }) + 1
		if at == 0 {
			return refusal("after_id is not an item of the same topic")
		}
	}
	order = slices.Insert(order, at, apimodel.ContentOrderItem{ID: item.ID, Type: kind})
	var topicID *string
	if place.TopicID != "" {
		topicID = &place.TopicID
	}
	return t.send(ctx, c, http.MethodPost, pathOf("workspaces", place.WorkspaceID, "content", "reorder"), nil,
		map[string]any{"topicId": topicID, "items": order}, nil)
}

// added is when a row was added: a file's addedAt, a material's createdAt.
func (r contentRow) added() time.Time {
	if r.kind == "file" {
		return r.AddedAt
	}
	return r.Created
}

type itemIn struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}

func (in itemIn) aim(ctx context.Context, s Store) store.MCPWrite {
	return aimRef(ctx, s, in.Type, in.ID)
}

type trashItemOut struct {
	Type       string     `json:"type"`
	ID         string     `json:"id"`
	EpisodeID  string     `json:"episode_id" jsonschema:"The trash episode restore_item names"`
	PurgeAfter *time.Time `json:"purge_after,omitempty" jsonschema:"When the trash deletes it for good"`
	// Epo 2026-12-03 ("Yes, make them"): a trashed item leaves the
	// assignments listing it until restored, so the result says which.
	HiddenFrom []store.MCPAssignmentRef `json:"hidden_from_assignments,omitempty" jsonschema:"Assignments that list it among their files: they leave it out while it is in the trash, and restore_item puts it back in them"`
}

// trashItem moves an item to the trash: DELETE /api/files/{id} or
// /api/materials/{id} with the call id as its requestId (§5 row 16), whose
// receipt names the trash episode.
func (t *tools) trashItem(ctx context.Context, c *call, in itemIn) (trashItemOut, error) {
	item, err := itemRef(in.Type, in.ID)
	if err != nil {
		return trashItemOut{}, err
	}
	place, _ := t.store.MCPItemPlace(ctx, item)
	if err := t.send(ctx, c, http.MethodDelete, itemPath(item), url.Values{"requestId": {c.callID}}, nil, nil); err != nil {
		// A graded quiz's own quiz goes only with its graded quiz; its
		// class's staff, who see it as manage.quizId, are told so.
		if item.Kind == store.MCPItemMaterial {
			if owner, ownerErr := t.store.MCPGradedQuizOf(ctx, c.userID, item.ID); ownerErr == nil && owner != "" {
				return trashItemOut{}, refusal("quiz " + item.ID + " is graded quiz " + owner + "'s own quiz, " +
					"which is not trashed on its own: delete_assignment deletes it with its graded quiz")
			}
		}
		return trashItemOut{}, err
	}
	c.wrote("trash", place.WorkspaceID, item)
	receipt, err := t.store.GetAgentOperation(ctx, store.RequestOperationID(c.userID, c.callID))
	if err != nil {
		return trashItemOut{}, err
	}
	out := trashItemOut{Type: in.Type, ID: in.ID}
	if out.HiddenFrom, err = t.store.MCPAssignmentsHolding(ctx, item); err != nil {
		return out, err
	}
	if receipt.Effect != nil {
		out.EpisodeID, out.PurgeAfter = receipt.Effect.TrashEpisodeID, receipt.Effect.PurgeAfter
	}
	return out, nil
}

type restoreItemIn struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	EpisodeID string `json:"episode_id"`
}

func (in restoreItemIn) aim(ctx context.Context, s Store) store.MCPWrite {
	return aimRef(ctx, s, in.Type, in.ID)
}

type restoredItem struct {
	Type        string `json:"type"`
	ID          string `json:"id"`
	WorkspaceID string `json:"workspace_id,omitempty" jsonschema:"Absent outside workspaces"`
	TopicID     string `json:"topic_id,omitempty"`
}

// restoreItem restores an item from the trash: POST
// /api/trash/{kind}/{id}/restore with the episode and the call id as its
// requestId (§5 row 17).
func (t *tools) restoreItem(ctx context.Context, c *call, in restoreItemIn) (restoredItem, error) {
	item, err := itemRef(in.Type, in.ID)
	if err != nil {
		return restoredItem{}, err
	}
	body := map[string]any{"episodeId": in.EpisodeID, "requestId": c.callID}
	if err := t.send(ctx, c, http.MethodPost, pathOf("trash", string(resourceKind(item)), in.ID, "restore"), nil, body, nil); err != nil {
		return restoredItem{}, err
	}
	place := t.wroteItem(ctx, c, "restore", item)
	return restoredItem{Type: in.Type, ID: in.ID, WorkspaceID: place.WorkspaceID, TopicID: place.TopicID}, nil
}

type copyBankIn struct {
	QuestionIDs []string `json:"question_ids"`
	WorkspaceID string   `json:"workspace_id"`
	QuizID      string   `json:"quiz_id,omitempty"`
	QuizName    string   `json:"quiz_name,omitempty"`
	TopicID     string   `json:"topic_id,omitempty"`
}

func (in copyBankIn) aim(context.Context, Store) store.MCPWrite {
	aim := store.MCPWrite{WorkspaceID: in.WorkspaceID}
	if in.QuizID != "" {
		aim.Item = store.MCPItem{Kind: store.MCPItemMaterial, ID: in.QuizID}
	}
	return aim
}

type copyBankOut struct {
	QuizID      string `json:"quiz_id"`
	WorkspaceID string `json:"workspace_id"`
	Created     bool   `json:"created" jsonschema:"A new quiz was made, hidden from members until shown"`
}

// copyBankQuestions runs POST /api/bank/copy (§5 row 18).
func (t *tools) copyBankQuestions(ctx context.Context, c *call, in copyBankIn) (copyBankOut, error) {
	body := map[string]any{"questionIds": in.QuestionIDs, "workspaceId": in.WorkspaceID}
	for name, value := range map[string]string{"quizId": in.QuizID, "quizName": in.QuizName, "topicId": in.TopicID} {
		if value != "" {
			body[name] = value
		}
	}
	var copied struct {
		WorkspaceID string `json:"workspaceId"`
		QuizID      string `json:"quizId"`
	}
	if err := t.send(ctx, c, http.MethodPost, "/api/bank/copy", nil, body, &copied); err != nil {
		var route *routeErr
		if errors.As(err, &route) && route.code == "stale_target" {
			_, last, _ := strings.Cut(route.message, "stale_target: ")
			if id, ok := strings.CutSuffix(last, " already exists"); ok {
				return copyBankOut{}, refusal("bank question " + id + " is already in quiz " + in.QuizID +
					": a bank question goes in a quiz once, so nothing was copied")
			}
		}
		return copyBankOut{}, err
	}
	c.wrote("copy_bank_questions", copied.WorkspaceID, store.MCPItem{Kind: store.MCPItemMaterial, ID: copied.QuizID})
	return copyBankOut{QuizID: copied.QuizID, WorkspaceID: copied.WorkspaceID, Created: in.QuizID == ""}, nil
}

type retryIn struct {
	FileID string `json:"file_id"`
}

func (in retryIn) aim(ctx context.Context, s Store) store.MCPWrite {
	return aimAt(ctx, s, store.MCPItem{Kind: store.MCPItemFile, ID: in.FileID})
}

type retryOut struct {
	FileID string `json:"file_id"`
	Queued bool   `json:"queued" jsonschema:"Processing starts again; list_files shows its status"`
}

// retryProcessing runs POST /api/files/{id}/retry-processing with the fast
// parse the app's Retry sends (§5 row 20).
func (t *tools) retryProcessing(ctx context.Context, c *call, in retryIn) (retryOut, error) {
	item := store.MCPItem{Kind: store.MCPItemFile, ID: in.FileID}
	if err := t.send(ctx, c, http.MethodPost, itemPath(item, "retry-processing"), nil,
		map[string]any{"parseMode": "fast"}, nil); err != nil {
		var route *routeErr
		if errors.As(err, &route) && route.status == http.StatusConflict {
			return retryOut{}, refusal("file " + in.FileID + " was not retried: only a file whose processing " +
				"failed is, and not while it is already queued; list_files shows its status")
		}
		return retryOut{}, err
	}
	t.wroteItem(ctx, c, "retry_processing", item)
	return retryOut{FileID: in.FileID, Queued: true}, nil
}

type copyItemIn struct {
	Type        string `json:"type"`
	ID          string `json:"id"`
	WorkspaceID string `json:"workspace_id"`
	Name        string `json:"name"`
	TopicID     string `json:"topic_id,omitempty"`
}

// aim is the workspace the copy goes in, naming the item copied: the copy's
// id is known only once it is made.
func (in copyItemIn) aim(context.Context, Store) store.MCPWrite {
	item, err := itemRef(in.Type, in.ID)
	if err != nil {
		return store.MCPWrite{}
	}
	aim := store.MCPWrite{Item: item}
	if in.WorkspaceID != "none" {
		aim.WorkspaceID = in.WorkspaceID
	}
	return aim
}

type copiedItem struct {
	Type        string `json:"type"`
	ID          string `json:"id" jsonschema:"The copy's id"`
	Name        string `json:"name"`
	WorkspaceID string `json:"workspace_id,omitempty" jsonschema:"Absent outside workspaces"`
	TopicID     string `json:"topic_id,omitempty"`
}

// copyItem runs POST /api/files/{id}/clone or /api/materials/{id}/clone
// (§5 row 21, D24): a file's copy shares the original's index. The copy's
// row is a write where the copy lands; a copy out of another workspace is
// also a read there, so that workspace's owner sees its content leave (D21),
// as download_file's read is.
func (t *tools) copyItem(ctx context.Context, c *call, in copyItemIn) (copiedItem, error) {
	item, err := itemRef(in.Type, in.ID)
	if err != nil {
		return copiedItem{}, err
	}
	if err := t.heldBack(ctx, c, in.ID); err != nil {
		return copiedItem{}, err
	}
	source, err := t.store.MCPItemPlace(ctx, item)
	if errors.Is(err, store.ErrNotFound) {
		return copiedItem{}, refusal("not found or not allowed")
	}
	if err != nil {
		return copiedItem{}, err
	}
	if in.WorkspaceID == "none" && in.TopicID != "" {
		return copiedItem{}, refusal("a copy outside workspaces has no topic")
	}
	nameField := "name"
	if item.Kind == store.MCPItemMaterial {
		nameField = "title"
	}
	body := map[string]any{nameField: in.Name}
	if in.WorkspaceID != "none" {
		body["workspaceId"] = in.WorkspaceID
	}
	if in.TopicID != "" {
		body["topicId"] = in.TopicID
	}
	var copied struct {
		ID          string  `json:"id"`
		Name        string  `json:"name"`
		Title       string  `json:"title"`
		WorkspaceID string  `json:"workspaceId"`
		TopicID     *string `json:"topicId"`
	}
	if err := t.send(ctx, c, http.MethodPost, itemPath(item, "clone"), nil, body, &copied); err != nil {
		return copiedItem{}, err
	}
	made := store.MCPItem{Kind: item.Kind, ID: copied.ID}
	place := t.wroteItem(ctx, c, "copy_item", made)
	if source.WorkspaceID != place.WorkspaceID {
		c.touch(source.WorkspaceID, item)
	}
	return copiedItem{Type: in.Type, ID: copied.ID, Name: copied.Name + copied.Title, WorkspaceID: place.WorkspaceID,
		TopicID: place.TopicID}, nil
}
