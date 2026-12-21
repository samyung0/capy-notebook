package httpapi

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/mcpserver"
	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// withUploads gives the gateway what an upload and a retry need: the model
// pins a processing job takes, and a served memory store, whose PUT links are
// paths the MCP host sends an upload's bytes to in process.
func withUploads(t *testing.T, g *mcpGateway, c *Config) {
	t.Helper()
	g.blobs = blob.NewServedMemory()
	reg, err := models.New(context.Background(), g.st.Pool())
	if err != nil {
		t.Fatal(err)
	}
	g.st.SetModelRegistry(reg)
	c.ModelRegistry = reg
}

// put sends body to an upload link on the MCP host, over a real connection
// (the upload route sets its deadlines on it), and decodes the answer.
func (f *mcpFixture) put(t *testing.T, link string, body []byte) (int, map[string]any) {
	t.Helper()
	parsed, err := url.Parse(link)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPut, f.srv.URL+parsed.Path, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Host = parsed.Host
	resp, err := f.srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

// uploadLink mints a link for a text file of size bytes into the fixture's
// workspace as user.
func (f *mcpFixture) uploadLink(t *testing.T, user, name string, size int) string {
	t.Helper()
	return f.uploadLinkFor(t, user, map[string]any{
		"workspace_id": f.ws.ID, "name": name, "size_bytes": size, "content_type": "text/plain",
	})
}

// uploadLinkFor mints a link with args as user.
func (f *mcpFixture) uploadLinkFor(t *testing.T, user string, args map[string]any) string {
	t.Helper()
	var link struct {
		URL  string `json:"url"`
		Curl string `json:"curl"`
	}
	text, isErr := callMCPTool(t, f.writeSession(t, user), "create_upload_link", args, &link)
	if isErr {
		t.Fatalf("create_upload_link as %s: %s", user, text)
	}
	if !strings.HasPrefix(link.URL, "https://"+mcpTestHost+"/ul/") || !strings.Contains(link.Curl, link.URL) {
		t.Fatalf("create_upload_link = %+v", link)
	}
	return link.URL
}

// A locally prepared picture travels through the MCP link as one upload.
// The editor stores the still for previews and the companion for Open 3D.
func TestMCPUploadModelPicture(t *testing.T) {
	f := newMCPFixture(t, func(g *mcpGateway, c *Config) { withUploads(t, g, c) })
	var still bytes.Buffer
	if err := png.Encode(&still, image.NewGray(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	const model = `{"data":"ATOM      1  N   GLY A   1       1.000   2.000   3.000  1.00 20.00           N","pose":[0,0,0,0,0,0,0,1]}`
	body := append(bytes.Clone(still.Bytes()), model...)
	body = append(binary.BigEndian.AppendUint32(body, uint32(len(model))), "CAPY3D01"...)
	cards, err := materialdoc.FlashcardsDocument([]materialdoc.Card{{ID: "c_0000000001", Front: "Model", Back: "Glycine"}})
	if err != nil {
		t.Fatal(err)
	}
	set, err := f.st.CreateMaterial(t.Context(), store.Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, Kind: "flashcards", Title: "Structures", Content: cards})
	if err != nil {
		t.Fatal(err)
	}
	canvas, err := f.st.CreateCanvas(t.Context(), f.user, "Structures", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, destination := range []store.Material{f.note, f.makeQuiz(t), set, canvas} {
		t.Run(string(destination.Kind), func(t *testing.T) {
			link := f.uploadLinkFor(t, f.user, map[string]any{
				"material_id": destination.ID, "model3d": true, "name": "structure.model.png",
				"size_bytes": len(body), "content_type": "image/png",
			})
			status, answer := f.put(t, link, body)
			id, _ := answer["id"].(string)
			if status != http.StatusCreated || answer["type"] != "asset" || !strings.HasPrefix(id, "asset_model_") {
				t.Fatalf("model PUT = %d %v", status, answer)
			}
			asset, err := f.st.GetEditorAsset(t.Context(), id)
			if err != nil || asset.MaterialID != destination.ID || asset.SizeBytes != int64(len(body)) {
				t.Fatalf("model asset = %+v, %v", asset, err)
			}
			if got, _, ok := f.blobs.Object(asset.ObjectPath); !ok || !bytes.Equal(got, still.Bytes()) {
				t.Fatal("expected only the still at the image key")
			}
			if got, _, ok := f.blobs.Object(asset.ObjectPath + ".json"); !ok || string(got) != model {
				t.Fatal("model or camera changed")
			}
		})
	}
}

// activity reads an activity list as user.
func (f *mcpFixture) activity(t *testing.T, user, path string) store.MCPWorkspaceCallPage {
	t.Helper()
	rec := f.serve("app.example.test", http.MethodGet, path, f.sessionTokenFor(t, user), nil)
	var page store.MCPWorkspaceCallPage
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &page) != nil {
		t.Fatalf("GET %s as %s = %d %s", path, user, rec.Code, rec.Body)
	}
	return page
}

// §5 rows 9, 10 and 15–21: each Go write tool runs the app's route as the
// token's user and changes what the app would; each leaves its activity row
// with the item's current name, in the owner's list and the user's
// per-connection list (D18, D21).
func TestMCPWriteToolsThroughTheGateway(t *testing.T) {
	f := newMCPFixture(t, func(g *mcpGateway, c *Config) { withUploads(t, g, c) })
	ctx := context.Background()
	s := f.writeSession(t, f.user)

	// save_workspace: create with kind and tags, then rename.
	var saved struct {
		Workspace struct {
			ID   string   `json:"id"`
			Name string   `json:"name"`
			Kind string   `json:"kind"`
			Tags []string `json:"tags"`
		} `json:"workspace"`
		Created bool `json:"created"`
	}
	callMCPTool(t, s, "save_workspace", map[string]any{"name": "Made by MCP", "kind": "class", "tags": []string{"bio"}}, &saved)
	if !saved.Created || saved.Workspace.Kind != "class" || !slices.Equal(saved.Workspace.Tags, []string{"bio"}) {
		t.Fatalf("save_workspace create = %+v", saved)
	}
	made := saved.Workspace.ID
	callMCPTool(t, s, "save_workspace", map[string]any{"workspace_id": f.ws.ID, "name": "MCP biology II"}, &saved)
	if saved.Created || saved.Workspace.Name != "MCP biology II" {
		t.Fatalf("save_workspace rename = %+v", saved)
	}

	// save_topic: create first in order, rename, delete one.
	var topic struct {
		ID      string `json:"id"`
		Order   int    `json:"order"`
		Created bool   `json:"created"`
		Deleted bool   `json:"deleted"`
	}
	callMCPTool(t, s, "save_topic", map[string]any{"workspace_id": f.ws.ID, "name": "Genetics", "order": 0}, &topic)
	if !topic.Created || topic.Order != 0 {
		t.Fatalf("save_topic create = %+v", topic)
	}
	genetics := topic.ID
	callMCPTool(t, s, "save_topic", map[string]any{"workspace_id": f.ws.ID, "topic_id": genetics, "name": "Heredity"}, &topic)
	if text, isErr := callMCPTool(t, s, "save_topic", map[string]any{"workspace_id": made, "topic_id": genetics, "name": "x"}, nil); !isErr ||
		text != "topic_id is not a topic of workspace_id" {
		t.Fatalf("save_topic in another workspace = %s", text)
	}
	callMCPTool(t, s, "save_topic", map[string]any{"workspace_id": f.ws.ID, "name": "Scratch"}, &topic)
	callMCPTool(t, s, "save_topic", map[string]any{"workspace_id": f.ws.ID, "topic_id": topic.ID, "delete": true}, &topic)
	if !topic.Deleted {
		t.Fatalf("save_topic delete = %+v", topic)
	}
	topics, err := f.st.ListTopics(ctx, f.ws.ID)
	if err != nil || len(topics) != 2 || topics[0].ID != genetics || topics[0].Name != "Heredity" {
		t.Fatalf("topics = %+v, %v", topics, err)
	}

	// update_item: rename and file the note in Heredity, hide the shown file,
	// then place it first among the items outside topics.
	var updated struct {
		TopicID string   `json:"topic_id"`
		Changed []string `json:"changed"`
	}
	callMCPTool(t, s, "update_item", map[string]any{"type": "material", "id": f.note.ID, "name": "Cell note II", "topic_id": genetics}, &updated)
	if updated.TopicID != genetics || !slices.Equal(updated.Changed, []string{"name", "topic"}) {
		t.Fatalf("update_item note = %+v", updated)
	}
	callMCPTool(t, s, "update_item", map[string]any{"type": "file", "id": f.shown.ID, "hidden": true, "after_id": "first"}, &updated)
	if !slices.Equal(updated.Changed, []string{"hidden", "order"}) {
		t.Fatalf("update_item file = %+v", updated)
	}
	files, err := f.st.ListFiles(ctx, f.user, f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	var shown, hidden store.File
	for _, file := range files {
		switch file.ID {
		case f.shown.ID:
			shown = file
		case f.hidden.ID:
			hidden = file
		}
	}
	if !shown.Hidden || shown.Position >= hidden.Position {
		t.Fatalf("shown after update_item = %+v, hidden file at %d", shown, hidden.Position)
	}
	// A refused step after a made one says what was made.
	text, isErr := callMCPTool(t, s, "update_item", map[string]any{"type": "file", "id": f.shown.ID, "hidden": false, "after_id": "f_nowhere"}, nil)
	if !isErr || !strings.HasPrefix(text, "changed hidden; then order was refused") {
		t.Fatalf("update_item half refused = %s", text)
	}

	// trash_item, then restore_item with the episode it returned.
	var trashed struct {
		EpisodeID string `json:"episode_id"`
	}
	callMCPTool(t, s, "trash_item", map[string]any{"type": "material", "id": f.note.ID}, &trashed)
	if trashed.EpisodeID == "" {
		t.Fatalf("trash_item = %+v", trashed)
	}
	var restored struct {
		WorkspaceID string `json:"workspace_id"`
		TopicID     string `json:"topic_id"`
	}
	callMCPTool(t, s, "restore_item", map[string]any{"type": "material", "id": f.note.ID, "episode_id": trashed.EpisodeID}, &restored)
	if restored.WorkspaceID != f.ws.ID || restored.TopicID != genetics {
		t.Fatalf("restore_item = %+v", restored)
	}
	var receipts int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM agent_operations
		WHERE id LIKE 'req\_%:mcall\_%' AND conversation_id IS NULL AND actor_user_id=$1`, f.user).Scan(&receipts); err != nil || receipts != 2 {
		t.Fatalf("trash and restore receipts = %d, %v", receipts, err)
	}

	// copy_bank_questions into a new quiz, copy_item outside workspaces.
	bank, err := f.st.CreateItemBank(ctx, f.user, "Cell bank", "", "")
	if err != nil {
		t.Fatal(err)
	}
	banked, err := f.st.CreateItemBankQuestion(ctx, f.user, bank.ID, mcpBankQuestion("Cells divide?"), []string{})
	if err != nil {
		t.Fatal(err)
	}
	var bankCopy struct {
		QuizID  string `json:"quiz_id"`
		Created bool   `json:"created"`
	}
	callMCPTool(t, s, "copy_bank_questions", map[string]any{"bank_id": bank.ID, "question_ids": []string{banked.ID},
		"workspace_id": f.ws.ID, "quiz_name": "Bank quiz"}, &bankCopy)
	if bankCopy.QuizID == "" || !bankCopy.Created {
		t.Fatalf("copy_bank_questions = %+v", bankCopy)
	}
	var copied struct {
		ID          string `json:"id"`
		Name        string `json:"name"`
		WorkspaceID string `json:"workspace_id"`
	}
	callMCPTool(t, s, "copy_item", map[string]any{"type": "material", "id": f.note.ID, "workspace_id": "none", "name": "My copy"}, &copied)
	if copied.ID == "" || copied.ID == f.note.ID || copied.Name != "My copy" || copied.WorkspaceID != "" {
		t.Fatalf("copy_item = %+v", copied)
	}
	// The copy outside workspaces goes to the trash: its row is outside
	// workspaces too, in the user's own list (below).
	var trashedCopy struct {
		EpisodeID string `json:"episode_id"`
	}
	if callMCPTool(t, s, "trash_item", map[string]any{"type": "material", "id": copied.ID}, &trashedCopy); trashedCopy.EpisodeID == "" {
		t.Fatalf("trash_item of the copy = %+v", trashedCopy)
	}

	// retry_processing: refused for a file that did not fail, queued for one
	// that did.
	if text, isErr := callMCPTool(t, s, "retry_processing", map[string]any{"file_id": f.hidden.ID}, nil); !isErr {
		t.Fatalf("retry_processing of a ready file = %s", text)
	}
	if _, err := f.st.Pool().Exec(ctx, `UPDATE files SET status='failed' WHERE id=$1`, f.hidden.ID); err != nil {
		t.Fatal(err)
	}
	var retried struct {
		Queued bool `json:"queued"`
	}
	callMCPTool(t, s, "retry_processing", map[string]any{"file_id": f.hidden.ID}, &retried)
	if !retried.Queued {
		t.Fatalf("retry_processing = %+v", retried)
	}

	// create_upload_link, then the PUT: the bytes become a file of the
	// workspace, processed as an upload from the app is.
	body := []byte("cells divide by mitosis\n")
	status, answer := f.put(t, f.uploadLink(t, f.user, "mitosis.txt", len(body)), body)
	if status != http.StatusCreated || answer["type"] != "file" || answer["name"] != "mitosis.txt" {
		t.Fatalf("PUT = %d %v", status, answer)
	}
	uploaded, err := f.st.GetFile(ctx, answer["id"].(string))
	if err != nil || uploaded.WorkspaceID != f.ws.ID || uploaded.SizeBytes != int64(len(body)) {
		t.Fatalf("uploaded file = %+v, %v", uploaded, err)
	}

	// The owner's activity: every write, newest first, with names; reads too.
	page := f.activity(t, f.user, "/api/workspaces/"+f.ws.ID+"/mcp-calls?limit=100")
	operations := map[string]int{}
	var last *store.MCPWorkspaceCall
	for i, row := range page.Items {
		if i > 0 && row.At.After(page.Items[i-1].At) {
			t.Fatalf("rows out of order at %d", i)
		}
		if row.Kind != "write" {
			continue
		}
		if row.Outcome != "succeeded" || row.ConnectionID == "" || !strings.HasPrefix(row.CallID, "mcall_") {
			t.Fatalf("write row = %+v", row)
		}
		operations[*row.Operation]++
		if last == nil {
			last = &page.Items[i]
		}
	}
	for op, n := range map[string]int{"update_workspace": 1, "create_topic": 2, "update_topic": 1, "delete_topic": 1,
		"update_item": 3, "trash": 1, "restore": 1, "copy_bank_questions": 1, "retry_processing": 1,
		"create_upload_link": 1, "upload": 1} {
		if operations[op] != n {
			t.Errorf("operation %s: %d rows, want %d (all %v)", op, operations[op], n, operations)
		}
	}
	if last == nil || *last.Operation != "upload" || *last.ItemName != "mitosis.txt" || *last.WorkspaceName != "MCP biology II" {
		t.Fatalf("newest write = %+v", last)
	}
	// A copy out of the workspace is a read there, naming what was copied
	// (D21); a note's rows name its kind.
	if !slices.ContainsFunc(page.Items, func(row store.MCPWorkspaceCall) bool {
		return row.Kind == "read" && row.Tool == "copy_item" && *row.ItemID == f.note.ID && *row.ItemName == "Cell note II"
	}) {
		t.Fatalf("no read row for the copy out of the workspace: %+v", page.Items)
	}
	if !slices.ContainsFunc(page.Items, func(row store.MCPWorkspaceCall) bool {
		return row.Operation != nil && *row.Operation == "trash" && *row.ItemID == f.note.ID &&
			row.MaterialKind != nil && *row.MaterialKind == "note"
	}) {
		t.Fatalf("no trash row naming the note's kind: %+v", page.Items)
	}
	// The workspace made outside this one has its row there.
	if page := f.activity(t, f.user, "/api/workspaces/"+made+"/mcp-calls"); len(page.Items) != 1 ||
		*page.Items[0].Operation != "create_workspace" || *page.Items[0].ItemName != "Made by MCP" {
		t.Fatalf("made workspace's activity = %+v", page.Items)
	}

	// The user's own list for the connection holds the copy outside
	// workspaces, which no workspace list shows.
	connections, err := f.st.ListMCPConnections(ctx, f.user)
	if err != nil || len(connections) != 1 {
		t.Fatalf("connections = %+v, %v", connections, err)
	}
	mine := f.activity(t, f.user, "/api/mcp-connections/"+connections[0].ID+"/calls?limit=100")
	outside := func(operation string) bool {
		return slices.ContainsFunc(mine.Items, func(row store.MCPWorkspaceCall) bool {
			return row.Operation != nil && *row.Operation == operation && row.WorkspaceID == nil && *row.ItemName == "My copy"
		})
	}
	if !outside("copy_item") || !outside("trash") || len(mine.Items) <= len(page.Items) {
		t.Fatalf("connection activity = %d rows, workspace %d", len(mine.Items), len(page.Items))
	}
}

// §9's matrix for the Go writes: owners and editors write, viewers and
// strangers are refused as not found or not allowed, a frozen editor is
// refused every change, a grace editor (over its storage limit) organizes but
// cannot upload, and a suspended account is refused at the door.
func TestMCPWriteAuthorizationMatrix(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	frozen := f.frozenEditor(t)
	grace := f.lapsedEditor(t, "_grace", 2)
	suspended := f.user + "_suspended"
	f.addUser(t, suspended)
	f.member(t, suspended, "editor")

	for _, tc := range []struct {
		name, user       string
		organize, upload bool
	}{
		{"owner", f.user, true, true},
		{"editor", f.editor, true, true},
		{"viewer", f.viewer, false, false},
		{"stranger", f.stranger, false, false},
		{"frozen editor", frozen, false, false},
		{"grace editor", grace, true, false},
	} {
		s := f.writeSession(t, tc.user)
		text, isErr := callMCPTool(t, s, "save_topic", map[string]any{"workspace_id": f.ws.ID, "name": "By " + tc.name}, nil)
		if isErr == tc.organize {
			t.Errorf("%s save_topic = %s", tc.name, text)
		}
		text, isErr = callMCPTool(t, s, "update_item", map[string]any{"type": "material", "id": f.note.ID, "name": "Renamed by " + tc.name}, nil)
		if isErr == tc.organize {
			t.Errorf("%s update_item = %s", tc.name, text)
		}
		text, isErr = callMCPTool(t, s, "create_upload_link", map[string]any{
			"workspace_id": f.ws.ID, "name": "by.txt", "size_bytes": 3, "content_type": "text/plain",
		}, nil)
		if isErr == tc.upload {
			t.Errorf("%s create_upload_link = %s", tc.name, text)
		}
		if !tc.organize && !tc.upload && tc.user != frozen && text != "not found or not allowed" {
			t.Errorf("%s refusal = %q", tc.name, text)
		}
	}
	// Refused writes leave no activity row; the made ones do.
	var refused int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM mcp_activity WHERE kind='write' AND user_id = ANY($1)`,
		[]string{f.viewer, f.stranger, frozen}).Scan(&refused); err != nil || refused != 0 {
		t.Fatalf("refused writes recorded = %d, %v", refused, err)
	}

	if _, err := f.st.Pool().Exec(ctx, `UPDATE users SET suspended_at=now(), suspended_reason='test' WHERE id=$1`, suspended); err != nil {
		t.Fatal(err)
	}
	call := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"save_topic","arguments":{"workspace_id":"` + f.ws.ID + `","name":"x"}}}`
	if rec := f.send(mcpTestHost, http.MethodPost, "/mcp", f.mcpTokenScoped(t, suspended, "capy:write"), call, nil); rec.Code != http.StatusForbidden ||
		responseCode(rec) != "account_suspended" {
		t.Fatalf("suspended save_topic = %d %s", rec.Code, rec.Body)
	}
	// capy:read alone lists no write and calls none.
	if rec := f.send(mcpTestHost, http.MethodPost, "/mcp", f.mcpToken(t, f.user), call, nil); rec.Code != http.StatusForbidden ||
		!strings.Contains(rec.Header().Get("WWW-Authenticate"), `scope="capy:write"`) {
		t.Fatalf("read-only save_topic = %d %v", rec.Code, rec.Header())
	}
}

// lapsedEditor adds an editor whose Pro period ended days ago while over the
// Free limit: 2 days is grace, 20 frozen.
func (f *mcpFixture) lapsedEditor(t *testing.T, suffix string, days int) string {
	t.Helper()
	ctx := context.Background()
	user := f.user + suffix
	f.addUser(t, user)
	f.member(t, user, "editor")
	limits, err := f.st.PlanLimits(store.PlanFree)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO user_subscriptions
			(stripe_subscription_id, user_id, status, plan_tier, current_period_end, stripe_event_created)
		VALUES ('sub_'||$1, $1, 'canceled', 'pro', now() - make_interval(days => $2), extract(epoch FROM now() - make_interval(days => $2))::bigint)`,
		user, days); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO user_storage (user_id, used_bytes) VALUES ($1, $2)`,
		user, limits.StorageBytes+1); err != nil {
		t.Fatal(err)
	}
	return user
}

// §5 row 19: an upload link takes one PUT of exactly its bytes, which go to
// the bucket through the app's create and complete. A changed token is not
// found; a used link is gone; a link whose connection was revoked, or whose
// user lost the right to upload there, is refused when the bytes arrive, and
// nothing is uploaded or recorded. A note's image is an asset named by its
// asset id; no upload stays open.
func TestMCPUploadLinks(t *testing.T) {
	f := newMCPFixture(t, func(g *mcpGateway, c *Config) { withUploads(t, g, c) })
	ctx := context.Background()
	body := []byte("abc")

	link := f.uploadLink(t, f.editor, "one.txt", len(body))
	if status, answer := f.put(t, link+"x", body); status != http.StatusNotFound || answer["code"] != "not_found" {
		t.Fatalf("tampered = %d %v", status, answer)
	}
	if status, answer := f.put(t, link, []byte("abcd")); status != http.StatusBadRequest || answer["code"] != "size_mismatch" {
		t.Fatalf("wrong size = %d %v", status, answer)
	}
	if status, answer := f.put(t, link, body); status != http.StatusCreated {
		t.Fatalf("first PUT = %d %v", status, answer)
	}
	if status, answer := f.put(t, link, body); status != http.StatusGone || answer["code"] != "link_used" {
		t.Fatalf("second PUT = %d %v", status, answer)
	}

	var picture bytes.Buffer
	if err := png.Encode(&picture, image.NewGray(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	figure := f.uploadLinkFor(t, f.editor, map[string]any{"material_id": f.note.ID, "name": "fig.png",
		"size_bytes": picture.Len(), "content_type": "image/png"})
	status, answer := f.put(t, figure, picture.Bytes())
	if status != http.StatusCreated || answer["type"] != "asset" || !strings.HasPrefix(fmt.Sprint(answer["id"]), "asset_") {
		t.Fatalf("image PUT = %d %v", status, answer)
	}
	var open int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM upload_sessions WHERE created_by=$1 AND status='pending'`,
		f.editor).Scan(&open); err != nil || open != 0 {
		t.Fatalf("open uploads = %d, %v", open, err)
	}

	lost := f.uploadLink(t, f.editor, "lost.txt", len(body))
	if _, err := f.st.Pool().Exec(ctx, `UPDATE workspace_members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2`,
		f.ws.ID, f.editor); err != nil {
		t.Fatal(err)
	}
	if status, answer := f.put(t, lost, body); status != http.StatusNotFound || answer["code"] != "upload_refused" ||
		answer["message"] != "not found or not allowed" {
		t.Fatalf("lost write access = %d %v", status, answer)
	}
	if _, err := f.st.Pool().Exec(ctx, `UPDATE workspace_members SET role='editor' WHERE workspace_id=$1 AND user_id=$2`,
		f.ws.ID, f.editor); err != nil {
		t.Fatal(err)
	}

	revoked := f.uploadLink(t, f.editor, "revoked.txt", len(body))
	connections, err := f.st.ListMCPConnections(ctx, f.editor)
	if err != nil || len(connections) != 1 {
		t.Fatalf("connections = %+v, %v", connections, err)
	}
	if _, err := f.st.RevokeMCPConnection(ctx, f.editor, connections[0].ID); err != nil {
		t.Fatal(err)
	}
	if status, answer := f.put(t, revoked, body); status != http.StatusForbidden || answer["code"] != "connection_revoked" {
		t.Fatalf("revoked = %d %v", status, answer)
	}

	var names []string
	rows, err := f.st.Pool().Query(ctx, `SELECT name FROM files WHERE workspace_id=$1 AND name LIKE '%.txt'`, f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var name string
		_ = rows.Scan(&name)
		names = append(names, name)
	}
	if rows.Close(); !slices.Equal(names, []string{"one.txt"}) {
		t.Fatalf("uploaded = %v", names)
	}
	var uploads int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM mcp_activity WHERE user_id=$1 AND operation='upload'`,
		f.editor).Scan(&uploads); err != nil || uploads != 2 {
		t.Fatalf("upload rows (one.txt and fig.png) = %d, %v", uploads, err)
	}
}

// D21 and the Connected apps' Recent activity: the workspace list is its
// owner's alone and narrows by member and app, whose choices its filters
// route lists; another member's chat keeps its title from the owner; an
// app's list is its user's alone and holds their calls through every
// connection of theirs to it, those before a Reconnect too.
func TestMCPActivityLists(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	callMCPTool(t, f.writeSession(t, f.user), "save_topic", map[string]any{"workspace_id": f.ws.ID, "name": "Owner's"}, nil)
	callMCPTool(t, f.writeSession(t, f.editor), "save_topic", map[string]any{"workspace_id": f.ws.ID, "name": "Editor's"}, nil)
	callMCPTool(t, f.session(t, f.viewer), "list_files", map[string]any{"workspace_id": f.ws.ID}, nil)

	var filters store.MCPCallFilters
	if rec := f.serve("app.example.test", http.MethodGet, "/api/workspaces/"+f.ws.ID+"/mcp-calls/filters", f.sessionToken(t), nil); rec.Code != http.StatusOK ||
		json.Unmarshal(rec.Body.Bytes(), &filters) != nil || len(filters.Members) != 3 || len(filters.Apps) != 1 ||
		filters.Apps[0].ClientID != mcpTestClient {
		t.Fatalf("filters = %d %s", rec.Code, rec.Body)
	}
	if rec := f.serve("app.example.test", http.MethodGet, "/api/workspaces/"+f.ws.ID+"/mcp-calls/filters", f.sessionTokenFor(t, f.editor), nil); rec.Code != http.StatusNotFound {
		t.Fatalf("editor reads the filters: %d", rec.Code)
	}

	path := "/api/workspaces/" + f.ws.ID + "/mcp-calls"
	if page := f.activity(t, f.user, path); len(page.Items) != 3 || page.Items[0].UserID != f.viewer ||
		page.Items[0].Kind != "read" || page.Items[1].UserID != f.editor || *page.Items[1].ItemName != "Editor's" {
		t.Fatalf("owner's list = %+v", page.Items)
	}
	if page := f.activity(t, f.user, path+"?userId="+f.editor); len(page.Items) != 1 || page.Items[0].UserID != f.editor {
		t.Fatalf("by member = %+v", page.Items)
	}
	if page := f.activity(t, f.user, path+"?clientId="+url.QueryEscape(mcpTestClient)+"&limit=2"); len(page.Items) != 2 ||
		page.NextCursor == "" {
		t.Fatalf("by app, first page = %+v", page)
	} else if next := f.activity(t, f.user, path+"?clientId="+url.QueryEscape(mcpTestClient)+"&limit=2&cursor="+url.QueryEscape(page.NextCursor)); len(next.Items) != 1 ||
		next.Items[0].UserID != f.user {
		t.Fatalf("by app, second page = %+v", next)
	}
	if page := f.activity(t, f.user, path+"?clientId=other"); len(page.Items) != 0 {
		t.Fatalf("by another app = %+v", page.Items)
	}
	for _, user := range []string{f.editor, f.viewer} {
		if rec := f.serve("app.example.test", http.MethodGet, path, f.sessionTokenFor(t, user), nil); rec.Code != http.StatusNotFound {
			t.Fatalf("%s reads the workspace list: %d", user, rec.Code)
		}
	}

	connections, err := f.st.ListMCPConnections(ctx, f.editor)
	if err != nil || len(connections) != 1 {
		t.Fatalf("connections = %+v, %v", connections, err)
	}
	mine := "/api/mcp-connections/" + connections[0].ID + "/calls"
	if page := f.activity(t, f.editor, mine); len(page.Items) != 1 || *page.Items[0].Operation != "create_topic" {
		t.Fatalf("editor's connection list = %+v", page.Items)
	}
	if rec := f.serve("app.example.test", http.MethodGet, mine, f.sessionToken(t), nil); rec.Code != http.StatusNotFound {
		t.Fatalf("owner reads the editor's connection: %d", rec.Code)
	}

	// The editor revokes and reconnects the app, then reads their own chat
	// in the workspace: both connections' calls list under either, and the
	// owner sees the read without the chat's title.
	if _, err := f.st.RevokeMCPConnection(ctx, f.editor, connections[0].ID); err != nil {
		t.Fatal(err)
	}
	reconnected, err := f.st.ReconnectMCPConnection(ctx, f.editor, connections[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	chat, err := f.st.CreateConversation(ctx, f.editor, f.ws.ID, "Editor's exam plan")
	if err != nil {
		t.Fatal(err)
	}
	callMCPTool(t, f.session(t, f.editor), "list_chats", map[string]any{"conversation_id": chat.ID}, nil)
	for _, id := range []string{connections[0].ID, reconnected.ID} {
		page := f.activity(t, f.editor, "/api/mcp-connections/"+id+"/calls")
		if len(page.Items) != 2 || page.Items[0].ConnectionID != reconnected.ID || *page.Items[0].ItemName != "Editor's exam plan" ||
			page.Items[1].ConnectionID != connections[0].ID {
			t.Fatalf("app list through %s = %+v", id, page.Items)
		}
	}
	page := f.activity(t, f.user, path+"?userId="+f.editor)
	if len(page.Items) != 2 || page.Items[0].Tool != "list_chats" || *page.Items[0].ItemKind != "chat" || page.Items[0].ItemName != nil {
		t.Fatalf("owner's view of the editor's chat read = %+v", page.Items)
	}
}

// save_workspace runs the app's workspace cap (10 owned and joined
// together on Free): past it the tool is refused, saying why as the chat
// does, and nothing is made.
func TestMCPSaveWorkspaceCap(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	limits, err := f.st.PlanLimits(store.PlanFree)
	if err != nil || limits.OwnedWorkspaces == 0 {
		t.Fatalf("Free limits = %+v, %v", limits, err)
	}
	s := f.writeSession(t, f.editor)
	for i := 1; i < limits.OwnedWorkspaces; i++ {
		if text, isErr := callMCPTool(t, s, "save_workspace", map[string]any{"name": fmt.Sprintf("Mine %d", i)}, nil); isErr {
			t.Fatalf("workspace %d (one joined before) refused: %s", i+1, text)
		}
	}
	text, isErr := callMCPTool(t, s, "save_workspace", map[string]any{"name": "One too many"}, nil)
	var made int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM workspace_members WHERE user_id=$1`, f.editor).Scan(&made); err != nil {
		t.Fatal(err)
	}
	if !isErr || made != limits.OwnedWorkspaces || !strings.HasPrefix(text, "workspace_limit_exceeded: ") ||
		!strings.Contains(text, "as many workspaces as their plan allows") {
		t.Fatalf("past the cap = %q (error %v), %d workspaces", text, isErr, made)
	}
}

// ?check=1 on the app's upload creates (create_upload_link's check, §5 row
// 19): the checks run and answer 204, opening no batch and no upload, and
// refuse as the create does; the app's own create is unchanged.
func TestUploadCheckMode(t *testing.T) {
	f := newMCPFixture(t, func(g *mcpGateway, c *Config) { withUploads(t, g, c) })
	ctx := context.Background()
	path := "/api/workspaces/" + f.ws.ID + "/sources/uploads"
	// Over a real connection: the create sets its read deadline on it.
	post := func(user, path string, body map[string]any) (int, []byte) {
		t.Helper()
		raw, _ := json.Marshal(body)
		req, err := http.NewRequest(http.MethodPost, f.srv.URL+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		req.Host = "app.example.test"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+f.sessionTokenFor(t, user))
		resp, err := f.srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var answer bytes.Buffer
		_, _ = answer.ReadFrom(resp.Body)
		return resp.StatusCode, answer.Bytes()
	}
	create := func(user, query, batch string) (int, []byte) {
		return post(user, path+query, map[string]any{"name": "check.txt", "sizeBytes": 3, "contentType": "text/plain",
			"batchId": batch, "batchTotal": 1})
	}
	count := func(query string, args ...any) int {
		var n int
		if err := f.st.Pool().QueryRow(ctx, query, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	batches := func(batch string) int { return count(`SELECT count(*) FROM source_batches WHERE id=$1`, batch) }
	uploads := func() int { return count(`SELECT count(*) FROM upload_sessions WHERE created_by=$1`, f.editor) }
	notifications := count(`SELECT count(*) FROM notifications`)
	if status, body := create(f.editor, "?check=1", "b_check_mode"); status != http.StatusNoContent || len(body) != 0 ||
		batches("b_check_mode") != 0 || uploads() != 0 {
		t.Fatalf("check = %d %s, batches %d, uploads %d", status, body, batches("b_check_mode"), uploads())
	}
	if status, body := create(f.viewer, "?check=1", "b_check_viewer"); status != http.StatusNotFound && status != http.StatusForbidden {
		t.Fatalf("viewer's check = %d %s", status, body)
	}
	status, body := create(f.editor, "", "b_check_mode")
	var start struct {
		UploadID string `json:"uploadId"`
		URL      string `json:"url"`
	}
	if status != http.StatusCreated || json.Unmarshal(body, &start) != nil || start.UploadID == "" || start.URL == "" ||
		batches("b_check_mode") != 1 || uploads() != 1 {
		t.Fatalf("the app's create = %d %s, batches %d", status, body, batches("b_check_mode"))
	}
	if after := count(`SELECT count(*) FROM notifications`); after != notifications {
		t.Fatalf("notifications %d → %d", notifications, after)
	}
	assets := "/api/materials/" + f.note.ID + "/editor-assets/uploads"
	asset := map[string]any{"name": "fig.png", "purpose": "image", "sizeBytes": 3, "contentType": "image/png"}
	if status, body := post(f.editor, assets+"?check=1", asset); status != http.StatusNoContent || uploads() != 1 {
		t.Fatalf("asset check = %d %s", status, body)
	}
	if status, body := post(f.editor, assets, asset); status != http.StatusCreated {
		t.Fatalf("the app's asset create = %d %s", status, body)
	}
}

// mcpActor is the MCP actor of user's call through connection as the
// retrieval service forwards it: the call signed by the gateway, as for a
// call it is running (mcpserver.CallToken).
func mcpActor(user, connection, callID, tool string) map[string]string {
	return map[string]string{"connectionId": connection, "callId": callID, "tool": tool,
		"callToken": mcpserver.CallToken([]byte(mcpTestLinkSecret), callID, connection, user, time.Now().Add(time.Minute))}
}

// The actor binding of the internal write routes (todo-mcp.md §1, §4): a chat
// turn's message binds as before; an MCP call binds to its user's live
// connection with the gateway's signature of the call, its receipt carrying
// the call id and no conversation, the material's id derived from the call
// id; another user's connection is not found, a revoked one refused, a call
// id the gateway did not mint invalid, and a call it did not sign (made up),
// or whose signature expired (a late retry), refused.
func TestInternalWriteActors(t *testing.T) {
	f, _ := newMCPPipelineFixture(t, nil)
	ctx := context.Background()
	internal := func(body map[string]any) (int, map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(body)
		rec := f.send("api.example.test", http.MethodPost, "/api/internal/materials", "", string(raw),
			map[string]string{"X-Pipeline-Secret": mcpPipeSecret})
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	note := func(title string) map[string]any {
		return map[string]any{"workspaceId": f.ws.ID, "userId": f.editor, "kind": "note", "title": title}
	}

	conv, err := f.st.CreateConversation(ctx, f.editor, f.ws.ID, "Chat")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO messages (id, conversation_id, role, status) VALUES ('m_actor', $1, 'assistant', 'streaming')`,
		conv.ID); err != nil {
		t.Fatal(err)
	}
	chat := note("From chat")
	chat["assistantMessageId"], chat["toolCallId"] = "m_actor", "call_1"
	if status, out := internal(chat); status != http.StatusCreated && status != http.StatusOK {
		t.Fatalf("chat = %d %v", status, out)
	}
	receipt, err := f.st.GetAgentOperation(ctx, store.ChatOperationID("m_actor", "call_1"))
	if err != nil || receipt.ConversationID != conv.ID || receipt.MessageID != "m_actor" {
		t.Fatalf("chat receipt = %+v, %v", receipt, err)
	}

	// The connection the editor's MCP session made.
	callMCPTool(t, f.session(t, f.editor), "list_files", map[string]any{"workspace_id": f.ws.ID}, nil)
	connections, err := f.st.ListMCPConnections(ctx, f.editor)
	if err != nil || len(connections) != 1 {
		t.Fatalf("connections = %+v, %v", connections, err)
	}
	const callID = "mcall_0123456789abcdef01234567"
	byMCP := note("From an agent")
	byMCP["mcp"] = map[string]string{"connectionId": connections[0].ID, "callId": callID, "tool": "create_note"}
	if status, out := internal(byMCP); status != http.StatusBadRequest || out["code"] != "invalid_input" {
		t.Fatalf("a call the gateway did not sign = %d %v", status, out)
	}
	byMCP["mcp"] = mcpActor(f.editor, connections[0].ID, callID, "create_note")
	if status, out := internal(byMCP); status != http.StatusCreated && status != http.StatusOK {
		t.Fatalf("mcp = %d %v", status, out)
	}
	receipt, err = f.st.GetAgentOperation(ctx, store.ChatOperationID("", callID))
	if err != nil || receipt.ConversationID != "" || receipt.MessageID != "" || receipt.CallID != callID {
		t.Fatalf("mcp receipt = %+v, %v", receipt, err)
	}
	if material, err := f.st.GetMaterial(ctx, store.ChatMaterialID("", callID)); err != nil || material.Title != "From an agent" {
		t.Fatalf("mcp material = %+v, %v", material, err)
	}
	// Once its signature expired, a late retry writes nothing.
	byMCP["mcp"] = map[string]string{"connectionId": connections[0].ID, "callId": callID, "tool": "create_note",
		"callToken": mcpserver.CallToken([]byte(mcpTestLinkSecret), callID, connections[0].ID, f.editor, time.Now().Add(-time.Second))}
	if status, out := internal(byMCP); status != http.StatusConflict || out["code"] != "mcp_call_expired" {
		t.Fatalf("a retry after the signature expired = %d %v", status, out)
	}

	foreign := note("Foreign")
	foreign["userId"] = f.user
	foreign["mcp"] = mcpActor(f.user, connections[0].ID, "mcall_0123456789abcdef01234568", "create_note")
	if status, out := internal(foreign); status != http.StatusNotFound {
		t.Fatalf("another user's connection = %d %v", status, out)
	}
	invalid := note("Invalid")
	invalid["mcp"] = map[string]string{"connectionId": connections[0].ID, "callId": "call_1", "tool": "create_note"}
	if status, out := internal(invalid); status != http.StatusBadRequest || out["code"] != "invalid_input" {
		t.Fatalf("unminted call id = %d %v", status, out)
	}
	if _, err := f.st.RevokeMCPConnection(ctx, f.editor, connections[0].ID); err != nil {
		t.Fatal(err)
	}
	revoked := note("Revoked")
	revoked["mcp"] = mcpActor(f.editor, connections[0].ID, "mcall_0123456789abcdef01234569", "create_note")
	if status, out := internal(revoked); status != http.StatusForbidden || out["code"] != "connection_revoked" {
		t.Fatalf("revoked connection = %d %v", status, out)
	}
}
