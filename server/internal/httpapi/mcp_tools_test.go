package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/bankmigrations"
	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/bank"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/mcpserver"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
	"github.com/samyung0/capy-notebook/server/internal/store"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

// mcpFixture is one workspace seen through the MCP host: the gateway's user
// owns it, with an editor, a viewer and a stranger beside it, a shown and a
// hidden file, a note in a topic and a trashed note.
type mcpFixture struct {
	*mcpGateway
	srv                      *httptest.Server
	ws                       store.Workspace
	topic                    store.Topic
	shown, hidden            store.File
	note, trashed            store.Material
	editor, viewer, stranger string
}

func newMCPFixture(t *testing.T, edit func(*mcpGateway, *Config)) *mcpFixture {
	t.Helper()
	f := &mcpFixture{mcpGateway: newMCPGatewayConfig(t, edit)}
	f.srv = httptest.NewServer(f.h)
	t.Cleanup(f.srv.Close)
	ctx := context.Background()
	f.editor, f.viewer, f.stranger = f.user+"_editor", f.user+"_viewer", f.user+"_stranger"
	for _, id := range []string{f.editor, f.viewer, f.stranger} {
		f.addUser(t, id)
	}
	var err error
	if f.ws, err = f.st.CreateWorkspace(ctx, f.user, store.WorkspaceCreate{Name: "MCP biology", Tags: []store.TagRef{}}); err != nil {
		t.Fatal(err)
	}
	f.member(t, f.editor, "editor")
	f.member(t, f.viewer, "viewer")
	if f.topic, err = f.st.AddTopic(ctx, f.ws.ID, f.user, "Cells", ""); err != nil {
		t.Fatal(err)
	}
	f.shown = f.upload(t, "shown.pdf", false)
	f.hidden = f.upload(t, "hidden.pdf", true)
	f.note = f.makeNote(t, "Cell note", &f.topic.ID)
	f.trashed = f.makeNote(t, "Old note", nil)
	if _, err := f.st.TrashMaterial(ctx, f.user, f.trashed.ID, "", store.AgentOperation{}); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *mcpFixture) member(t *testing.T, user, role string) {
	t.Helper()
	if _, err := f.st.Pool().Exec(context.Background(), `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1, $2, $3)`, f.ws.ID, user, role); err != nil {
		t.Fatal(err)
	}
}

// upload lands a file as a finished browser upload does, its bytes in the
// memory bucket.
func (f *mcpFixture) upload(t *testing.T, name string, hidden bool) store.File {
	t.Helper()
	return f.uploadAs(t, f.user, name, hidden)
}

// uploadAs is upload by another member, who then pays for the file.
func (f *mcpFixture) uploadAs(t *testing.T, user, name string, hidden bool) store.File {
	t.Helper()
	return f.uploadTo(t, user, f.ws.ID, name, hidden)
}

// uploadTo is uploadAs into another workspace.
func (f *mcpFixture) uploadTo(t *testing.T, user, wsID, name string, hidden bool) store.File {
	t.Helper()
	ctx := context.Background()
	body := []byte("%PDF-1.4 " + name)
	path := "sources/" + wsID + "/" + name
	if _, _, err := f.blobs.Put(path, bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	id := fmt.Sprintf("up_%d", time.Now().UnixNano())
	if _, err := f.st.CreateUploadSession(ctx, store.NewUploadSession{
		ID: id, WorkspaceID: wsID, CreatedBy: user, Hidden: hidden, ObjectPath: path, FinalPath: path,
		Name: name, Kind: sourceupload.KindFromName(name), ContentType: "application/pdf",
		DeclaredSize: int64(len(body)), ParseMode: sourceupload.ParseModeNone, ExpiresAt: time.Now().Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(body)
	file, err := f.st.FinalizeUploadSession(ctx, user, id, "etag-"+id, hex.EncodeToString(sum[:]), "")
	if err != nil {
		t.Fatal(err)
	}
	return file
}

func (f *mcpFixture) makeNote(t *testing.T, title string, topicID *string) store.Material {
	t.Helper()
	content, err := materialdoc.Marshal(materialdoc.Envelope{
		SchemaVersion: materialdoc.SchemaVersion, Value: []map[string]any{materialdoc.ParagraphNode("body")},
	})
	if err != nil {
		t.Fatal(err)
	}
	note, err := f.st.CreateMaterial(context.Background(), store.Material{
		CreatedBy: f.user, WorkspaceID: f.ws.ID, Kind: "note", Title: title, TopicID: topicID, Content: content,
	})
	if err != nil {
		t.Fatal(err)
	}
	return note
}

// frozenEditor adds an editor whose account is frozen (freeze).
func (f *mcpFixture) frozenEditor(t *testing.T) string {
	t.Helper()
	frozen := f.user + "_frozen"
	f.addUser(t, frozen)
	f.member(t, frozen, "editor")
	f.freeze(t, frozen)
	return frozen
}

// freeze freezes user's account: a lapsed Pro period 20 days gone, over the
// Free limit.
func (f *mcpFixture) freeze(t *testing.T, frozen string) {
	t.Helper()
	ctx := context.Background()
	limits, err := f.st.PlanLimits(store.PlanFree)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO user_subscriptions
			(stripe_subscription_id, user_id, status, plan_tier, current_period_end, stripe_event_created)
		VALUES ('sub_'||$1, $1, 'canceled', 'pro', now() - interval '20 days', extract(epoch FROM now() - interval '20 days')::bigint);
		`, frozen); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO user_storage (user_id, used_bytes) VALUES ($1, $2)
		ON CONFLICT (user_id) DO UPDATE SET used_bytes=excluded.used_bytes`,
		frozen, limits.StorageBytes+1); err != nil {
		t.Fatal(err)
	}
	if status, err := f.st.AccountAccess(ctx, frozen); err != nil || status.State != store.AccountOverQuotaFrozen {
		t.Fatalf("frozen setup: %+v %v", status, err)
	}
}

// session connects an in-process go-sdk client as user, with capy:read.
func (f *mcpFixture) session(t *testing.T, user string) *mcp.ClientSession {
	t.Helper()
	return f.sessionScoped(t, user, "capy:read")
}

// writeSession connects as user with both scopes.
func (f *mcpFixture) writeSession(t *testing.T, user string) *mcp.ClientSession {
	t.Helper()
	return f.sessionScoped(t, user, "capy:read capy:write")
}

func (f *mcpFixture) sessionScoped(t *testing.T, user, scope string) *mcp.ClientSession {
	t.Helper()
	client := mcp.NewClient(&mcp.Implementation{Name: "test-client", Version: "1"}, nil)
	session, err := client.Connect(context.Background(), &mcp.StreamableClientTransport{
		Endpoint: f.srv.URL + "/mcp", DisableStandaloneSSE: true,
		HTTPClient: &http.Client{Transport: bearerTransport(f.mcpTokenScoped(t, user, scope))},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return session
}

// callMCPTool calls a tool and, unless the result is an error, decodes its
// structured content into a zeroed out after checking the text is the same
// JSON. It returns the result's text and whether it is an error.
func callMCPTool(t *testing.T, s *mcp.ClientSession, name string, args map[string]any, out any) (string, bool) {
	t.Helper()
	res, err := s.CallTool(context.Background(), &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	text := res.Content[0].(*mcp.TextContent).Text
	if res.IsError {
		return text, true
	}
	structured, err := json.Marshal(res.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	var fromText, fromStructured any
	if json.Unmarshal([]byte(text), &fromText) != nil || json.Unmarshal(structured, &fromStructured) != nil ||
		!reflect.DeepEqual(fromText, fromStructured) {
		t.Fatalf("%s: text %s differs from structured %s", name, text, structured)
	}
	if out != nil {
		reflect.ValueOf(out).Elem().SetZero()
		if err := json.Unmarshal(structured, out); err != nil {
			t.Fatal(err)
		}
	}
	return text, false
}

type mcpItems struct {
	Items []struct {
		ID         string     `json:"id"`
		Type       string     `json:"type"`
		Kind       string     `json:"kind"`
		TopicID    string     `json:"topic_id"`
		Hidden     bool       `json:"hidden"`
		TrashedAt  *time.Time `json:"trashed_at"`
		EpisodeID  string     `json:"episode_id"`
		CanRestore *bool      `json:"can_restore"`
	} `json:"items"`
	NextCursor string `json:"next_cursor"`
}

func (m mcpItems) ids() []string {
	var out []string
	for _, item := range m.Items {
		out = append(out, item.ID)
	}
	slices.Sort(out)
	return out
}

func sorted(ids ...string) []string {
	slices.Sort(ids)
	return ids
}

// §5 and §9: each Go tool reads the app's own routes as the token's user
// through the gateway, answers structured content with the same JSON as text,
// and leaves its workspace reads in the owner's log (D21), which only the
// owner reads.
func TestMCPToolsThroughTheGateway(t *testing.T) {
	f := newMCPFixture(t, func(g *mcpGateway, c *Config) {
		c.Bank = mcpTestBank(t, g.st)
	})
	ctx := context.Background()
	t.Cleanup(func() {
		_, _ = f.st.Pool().Exec(context.Background(), `DELETE FROM bank_progress WHERE user_id=$1`, f.user)
	})
	s := f.session(t, f.user)

	// list_workspaces: the list, then one workspace with its topics,
	// Dashboard and members.
	var workspaces struct {
		Workspaces []struct {
			ID string `json:"id"`
		} `json:"workspaces"`
		Topics []struct {
			ID string `json:"id"`
		} `json:"topics"`
		Dashboard *struct {
			MemberCount int `json:"member_count"`
			Activity    []struct {
				ItemID string `json:"item_id"`
			} `json:"activity"`
		} `json:"dashboard"`
		Members []struct {
			UserID string `json:"user_id"`
			Role   string `json:"role"`
		} `json:"members"`
	}
	callMCPTool(t, s, "list_workspaces", nil, &workspaces)
	if !slices.ContainsFunc(workspaces.Workspaces, func(w struct {
		ID string `json:"id"`
	}) bool {
		return w.ID == f.ws.ID
	}) {
		t.Fatalf("list_workspaces = %+v", workspaces)
	}
	callMCPTool(t, s, "list_workspaces", map[string]any{"workspace_id": f.ws.ID}, &workspaces)
	if len(workspaces.Workspaces) != 1 || len(workspaces.Topics) != 1 || workspaces.Topics[0].ID != f.topic.ID ||
		workspaces.Dashboard == nil || workspaces.Dashboard.MemberCount != 3 || len(workspaces.Members) != 3 {
		t.Fatalf("list_workspaces one = %+v", workspaces)
	}

	// list_files: the workspace, one topic, a page at a time, and the trash.
	var items mcpItems
	callMCPTool(t, s, "list_files", map[string]any{"workspace_id": f.ws.ID}, &items)
	if got, want := items.ids(), sorted(f.shown.ID, f.hidden.ID, f.note.ID); !slices.Equal(got, want) {
		t.Fatalf("list_files = %v, want %v", got, want)
	}
	callMCPTool(t, s, "list_files", map[string]any{"workspace_id": f.ws.ID, "topic_id": f.topic.ID}, &items)
	if got := items.ids(); !slices.Equal(got, []string{f.note.ID}) || items.Items[0].TopicID != f.topic.ID {
		t.Fatalf("list_files in the topic = %+v", items)
	}
	callMCPTool(t, s, "list_files", map[string]any{"workspace_id": f.ws.ID, "kind": []string{"pdf"}, "limit": 1}, &items)
	first := items.ids()
	if len(first) != 1 || items.NextCursor == "" {
		t.Fatalf("list_files first page = %+v", items)
	}
	callMCPTool(t, s, "list_files", map[string]any{"workspace_id": f.ws.ID, "kind": []string{"pdf"}, "limit": 1, "cursor": items.NextCursor}, &items)
	if got := append(first, items.ids()...); !slices.Equal(sorted(got...), sorted(f.shown.ID, f.hidden.ID)) || items.NextCursor != "" {
		t.Fatalf("list_files pages = %v then %+v", first, items)
	}
	callMCPTool(t, s, "list_files", map[string]any{"workspace_id": f.ws.ID, "trashed": true}, &items)
	if got := items.ids(); !slices.Equal(got, []string{f.trashed.ID}) || items.Items[0].TrashedAt == nil ||
		items.Items[0].EpisodeID == "" || items.Items[0].CanRestore == nil {
		t.Fatalf("list_files trashed = %+v", items)
	}
	if text, isErr := callMCPTool(t, s, "list_files", map[string]any{"trashed": true, "topic_id": f.topic.ID}, nil); !isErr {
		t.Fatalf("trashed with topic_id = %s, want refused", text)
	}

	// download_file: a link on the MCP host that redirects to the bytes.
	var download struct {
		URL    string `json:"url"`
		Name   string `json:"name"`
		SHA256 string `json:"sha256"`
		Curl   string `json:"curl"`
	}
	callMCPTool(t, s, "download_file", map[string]any{"file_id": f.shown.ID}, &download)
	sum := sha256.Sum256([]byte("%PDF-1.4 shown.pdf"))
	if download.Name != "shown.pdf" || download.SHA256 != hex.EncodeToString(sum[:]) ||
		!strings.HasPrefix(download.URL, "https://"+mcpTestHost+"/dl/") || !strings.Contains(download.Curl, download.URL) {
		t.Fatalf("download_file = %+v", download)
	}
	if rec := f.fetch(download.URL); rec.Code != http.StatusFound || !strings.HasPrefix(rec.Header().Get("Location"), "memory://") {
		t.Fatalf("GET %s = %d %v %s", download.URL, rec.Code, rec.Header(), rec.Body)
	}

	// browse_bank: the syllabus with the caller's progress, a topic with the
	// caller's scores, then questions without their keys.
	if rec := f.send("app.example.test", http.MethodPost, "/api/bank/questions/mq1/check", f.sessionToken(t),
		`{"answers":{"mq1p":[0]}}`, nil); rec.Code != http.StatusOK {
		t.Fatalf("check mq1 = %d %s", rec.Code, rec.Body)
	}
	var syllabus struct {
		Exams []struct {
			ID string `json:"id"`
		} `json:"exams"`
		AnsweredTopics []struct {
			TopicID        string  `json:"topic_id"`
			Answered       int     `json:"answered"`
			Correct        int     `json:"correct"`
			NextQuestionID *string `json:"next_question_id"`
		} `json:"answered_topics"`
	}
	callMCPTool(t, s, "browse_bank", nil, &syllabus)
	if len(syllabus.Exams) != 1 || len(syllabus.AnsweredTopics) != 1 || syllabus.AnsweredTopics[0].Correct != 1 ||
		syllabus.AnsweredTopics[0].NextQuestionID == nil || *syllabus.AnsweredTopics[0].NextQuestionID != "mq2" {
		t.Fatalf("browse_bank = %+v", syllabus)
	}
	var topic struct {
		TopicQuestions []struct {
			ID    string   `json:"id"`
			Score *float64 `json:"score"`
		} `json:"topic_questions"`
	}
	callMCPTool(t, s, "browse_bank", map[string]any{"topic_id": "t"}, &topic)
	if len(topic.TopicQuestions) != 2 || topic.TopicQuestions[0].Score == nil || *topic.TopicQuestions[0].Score != 1 ||
		topic.TopicQuestions[1].Score != nil {
		t.Fatalf("browse_bank topic = %+v", topic)
	}
	text, _ := callMCPTool(t, s, "browse_bank", map[string]any{"question_ids": []string{"mq2"}}, nil)
	if !strings.Contains(text, `"id":"mq2"`) || strings.Contains(text, `"correct"`) {
		t.Fatalf("browse_bank questions = %s", text)
	}

	// list_chats: the account's chats, a workspace's, and one with its
	// messages.
	accountChat, err := f.st.CreateConversation(ctx, f.user, "", "Account chat")
	if err != nil {
		t.Fatal(err)
	}
	wsChat, err := f.st.CreateConversation(ctx, f.user, f.ws.ID, "Cell chat")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.AddUserMessage(ctx, f.user, wsChat.ID, "What is a cell?", false); err != nil {
		t.Fatal(err)
	}
	var chats struct {
		Conversations []struct {
			ID string `json:"id"`
		} `json:"conversations"`
		Messages []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
	}
	callMCPTool(t, s, "list_chats", nil, &chats)
	if len(chats.Conversations) != 1 || chats.Conversations[0].ID != accountChat.ID {
		t.Fatalf("list_chats = %+v", chats)
	}
	callMCPTool(t, s, "list_chats", map[string]any{"workspace_id": f.ws.ID}, &chats)
	if len(chats.Conversations) != 1 || chats.Conversations[0].ID != wsChat.ID {
		t.Fatalf("list_chats in the workspace = %+v", chats)
	}
	callMCPTool(t, s, "list_chats", map[string]any{"conversation_id": wsChat.ID}, &chats)
	if len(chats.Messages) != 1 || chats.Messages[0].Content != "What is a cell?" {
		t.Fatalf("list_chats messages = %+v", chats)
	}

	// list_notifications and get_account.
	tx, err := f.st.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateNotificationTx(ctx, tx, store.NotificationParams{UserID: f.user, Kind: store.NotifSystem,
		Data:        json.RawMessage(`{"code":"pending_edits_too_large","fileId":"` + f.shown.ID + `","fileName":"shown.pdf"}`),
		WorkspaceID: f.ws.ID}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var notifications struct {
		UnreadCount   int `json:"unread_count"`
		Notifications []struct {
			Kind string `json:"kind"`
			Data struct {
				FileID string `json:"fileId"`
			} `json:"data"`
		} `json:"notifications"`
	}
	callMCPTool(t, s, "list_notifications", nil, &notifications)
	if notifications.UnreadCount != 1 || len(notifications.Notifications) != 1 ||
		notifications.Notifications[0].Data.FileID != f.shown.ID {
		t.Fatalf("list_notifications = %+v", notifications)
	}
	var account struct {
		Account struct {
			UserID             string    `json:"user_id"`
			State              string    `json:"state"`
			CreditsLimitMicros int64     `json:"credits_limit_micros"`
			CreditsPeriodStart time.Time `json:"credits_period_start"`
		} `json:"account"`
		UsageEvents []any `json:"usage_events"`
	}
	callMCPTool(t, s, "get_account", nil, &account)
	var me store.BillingInfo
	if rec := f.serve("app.example.test", http.MethodGet, "/api/billing", f.sessionToken(t), nil); json.Unmarshal(rec.Body.Bytes(), &me) != nil {
		t.Fatalf("/api/billing = %d %s", rec.Code, rec.Body)
	}
	// Review finding 4: the credits as Billing has them.
	if account.Account.UserID != f.user || account.Account.State != "active" || account.UsageEvents == nil ||
		account.Account.CreditsLimitMicros != me.CreditsLimitMicros || me.CreditsLimitMicros == 0 ||
		!account.Account.CreditsPeriodStart.Equal(me.CreditsPeriodStart) {
		t.Fatalf("get_account = %+v, Billing's credits %d from %v", account, me.CreditsLimitMicros, me.CreditsPeriodStart)
	}

	// D21: the owner's log holds each workspace read, the downloaded file and
	// the opened chat by id; editors and viewers get 404.
	mcpserver.WaitActivity()
	rec := f.serve("app.example.test", http.MethodGet, "/api/workspaces/"+f.ws.ID+"/mcp-calls", f.sessionToken(t), nil)
	var log store.MCPWorkspaceCallPage
	if err := json.Unmarshal(rec.Body.Bytes(), &log); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("mcp-calls = %d %s", rec.Code, rec.Body)
	}
	tools := map[string]int{}
	named := map[string]string{}
	for _, row := range log.Items {
		tools[row.Tool]++
		if row.ItemID != nil {
			named[*row.ItemID] = row.Tool
		}
		if row.UserID != f.user || row.ClientID != mcpTestClient || row.Kind != "read" {
			t.Fatalf("log row = %+v", row)
		}
	}
	// One list_workspaces read with workspace_id; five list_files calls on
	// the workspace (the refused one reads nothing); the download; two
	// list_chats calls in it.
	if want := map[string]int{"list_workspaces": 1, "list_files": 5, "download_file": 1, "list_chats": 2}; !reflect.DeepEqual(tools, want) {
		t.Fatalf("logged tools %v, want %v", tools, want)
	}
	if named[f.shown.ID] != "download_file" || named[wsChat.ID] != "list_chats" {
		t.Fatalf("logged items %v", named)
	}
	for _, user := range []string{f.editor, f.viewer} {
		mcpserver.WaitActivity()
		rec := f.serve("app.example.test", http.MethodGet, "/api/workspaces/"+f.ws.ID+"/mcp-calls", f.sessionTokenFor(t, user), nil)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s reads the log: %d %s", user, rec.Code, rec.Body)
		}
	}
}

// fetch GETs a download link on the MCP host.
func (f *mcpFixture) fetch(link string) *httptest.ResponseRecorder {
	parsed, _ := url.Parse(link)
	return f.send(parsed.Host, http.MethodGet, parsed.Path, "", "", nil)
}

// mcpTestBank creates a migrated bank database beside the test database with
// exam e, subject s, topic t and two closed questions, mq1 and mq2, each one
// mcq part right with option 0; it is dropped when the test ends.
func mcpTestBank(t *testing.T, st *store.Store) *bank.Store {
	t.Helper()
	ctx := context.Background()
	db := fmt.Sprintf("bank_mcp_%d", time.Now().UnixNano())
	if _, err := st.Pool().Exec(ctx, "CREATE DATABASE "+pgx.Identifier{db}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	parsed, _ := url.Parse(testdb.URL(t))
	parsed.Path = "/" + db
	pool, err := pgxpool.New(ctx, parsed.String())
	if err != nil {
		t.Fatal(err)
	}
	bankStore := bank.New(parsed.String(), "", "https://bank.example/assets", parsed.String())
	t.Cleanup(func() {
		bankStore.Close()
		pool.Close()
		_, _ = st.Pool().Exec(context.Background(), "DROP DATABASE "+pgx.Identifier{db}.Sanitize()+" WITH (FORCE)")
	})
	if err := store.MigrateFS(ctx, pool, bankmigrations.FS); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO exams VALUES('e','Exam',1,'Example exam','{"style":"type","color":"#7866cf"}','An exam for tests.');INSERT INTO subjects VALUES('s','e','Subject',1);INSERT INTO topics VALUES('t','s','Topic',1)`); err != nil {
		t.Fatal(err)
	}
	for i, id := range []string{"mq1", "mq2"} {
		q := `{"id":"` + id + `","stem":[{"type":"text","text":"Passage ` + id + `"}],"parts":[{"id":"` + id + `p","blocks":[{"type":"text","text":"Which?"}],"answer":{"type":"mcq","options":["A","B"],"correct":[0]},"marks":1,"solution":[{"type":"text","text":"A."}]}],"layout":"paper","labels":"letters"}`
		if _, err := pool.Exec(ctx, `INSERT INTO questions(id,topic_id,position,content,run)VALUES($1,'t',$2,$3,'test')`, id, i+1, q); err != nil {
			t.Fatal(err)
		}
	}
	return bankStore
}

// §5 Build notes and §9: a download link resolves on every fetch, so losing
// read access to the file (removed from the workspace, or the file hidden
// from a viewer) or revoking the connection stops it after minting.
func TestMCPDownloadLinksResolveOnFetch(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	link := func(user string) string {
		var out struct {
			URL string `json:"url"`
		}
		if text, isErr := callMCPTool(t, f.session(t, user), "download_file", map[string]any{"file_id": f.shown.ID}, &out); isErr {
			t.Fatalf("download_file as %s: %s", user, text)
		}
		return out.URL
	}
	editorLink, viewerLink := link(f.editor), link(f.viewer)
	expect := func(step, link string, status int, code string) {
		t.Helper()
		rec := f.fetch(link)
		if rec.Code != status || (code != "" && responseCode(rec) != code) {
			t.Fatalf("%s: %d %s, want %d %s", step, rec.Code, rec.Body, status, code)
		}
	}
	expect("editor", editorLink, http.StatusFound, "")
	expect("tampered", editorLink+"x", http.StatusNotFound, "not_found")
	if _, err := f.st.Pool().Exec(ctx, `DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2`, f.ws.ID, f.editor); err != nil {
		t.Fatal(err)
	}
	expect("editor removed", editorLink, http.StatusNotFound, "download_refused")
	f.member(t, f.editor, "editor")
	expect("editor back", editorLink, http.StatusFound, "")

	expect("viewer", viewerLink, http.StatusFound, "")
	if err := f.st.SetItemHidden(ctx, f.user, agenttools.KindSourceFile, f.shown.ID, true); err != nil {
		t.Fatal(err)
	}
	expect("hidden from the viewer", viewerLink, http.StatusNotFound, "download_refused")
	expect("editor sees hidden", editorLink, http.StatusFound, "")

	connections, err := f.st.ListMCPConnections(ctx, f.editor)
	if err != nil || len(connections) != 1 {
		t.Fatalf("connections = %v, %v", connections, err)
	}
	if _, err := f.st.RevokeMCPConnection(ctx, f.editor, connections[0].ID); err != nil {
		t.Fatal(err)
	}
	expect("revoked", editorLink, http.StatusForbidden, "connection_revoked")
}

// §5 row 7 (review finding 2): download_file admits anyone who can read the
// file and its payer, minting from the same read the link's fetch runs. An
// editor who uploaded a file and left the workspace still mints and fetches
// it; a viewer who left, paying nothing, can do neither, a link minted before
// leaving included.
func TestMCPDownloadFollowsThePayer(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	paid := f.uploadAs(t, f.editor, "editor.pdf", false)
	mint := func(user string) (string, bool) {
		t.Helper()
		var out struct {
			URL  string `json:"url"`
			Name string `json:"name"`
		}
		text, isErr := callMCPTool(t, f.session(t, user), "download_file", map[string]any{"file_id": paid.ID}, &out)
		if isErr {
			return text, false
		}
		if out.Name != "editor.pdf" {
			t.Fatalf("download_file as %s named %q", user, out.Name)
		}
		return out.URL, true
	}
	viewerLink, ok := mint(f.viewer)
	if !ok {
		t.Fatalf("viewer's download_file = %s", viewerLink)
	}
	for _, user := range []string{f.editor, f.viewer} {
		if _, err := f.st.Pool().Exec(ctx, `DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2`, f.ws.ID, user); err != nil {
			t.Fatal(err)
		}
	}
	link, ok := mint(f.editor)
	if !ok {
		t.Fatalf("payer's download_file after leaving = %s", link)
	}
	if rec := f.fetch(link); rec.Code != http.StatusFound {
		t.Fatalf("payer's link = %d %s", rec.Code, rec.Body)
	}
	if text, ok := mint(f.viewer); ok || text != "not found or not allowed" {
		t.Fatalf("former viewer's download_file = %s, %v", text, ok)
	}
	if rec := f.fetch(viewerLink); rec.Code != http.StatusNotFound || responseCode(rec) != "download_refused" {
		t.Fatalf("former viewer's earlier link = %d %s", rec.Code, rec.Body)
	}
}

// §9's matrix for the Go tools: owners and editors list and download hidden
// files, viewers neither list nor download them, strangers reach nothing, a
// frozen account keeps reading, and a suspended one is refused at the door
// and on its download links. The pipeline tools' matrix is in
// mcp_pipeline_test.go.
func TestMCPAuthorizationMatrix(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	frozen, suspended := f.frozenEditor(t), f.user+"_suspended"
	f.addUser(t, suspended)
	f.member(t, suspended, "viewer")

	all := sorted(f.shown.ID, f.hidden.ID, f.note.ID)
	for _, tc := range []struct {
		name, user string
		files      []string // what list_files shows; none for a stranger, as in the app
		member     bool
		hidden     bool // may download the hidden file
	}{
		{"owner", f.user, all, true, true},
		{"editor", f.editor, all, true, true},
		{"viewer", f.viewer, sorted(f.shown.ID, f.note.ID), true, false},
		{"stranger", f.stranger, nil, false, false},
		{"frozen editor", frozen, all, true, true},
	} {
		s := f.session(t, tc.user)
		var items mcpItems
		text, isErr := callMCPTool(t, s, "list_files", map[string]any{"workspace_id": f.ws.ID}, &items)
		if got := items.ids(); isErr || !slices.Equal(got, tc.files) {
			t.Errorf("%s list_files = %v %s, want %v", tc.name, got, text, tc.files)
		}
		if text, isErr := callMCPTool(t, s, "list_workspaces", map[string]any{"workspace_id": f.ws.ID}, nil); isErr == tc.member {
			t.Errorf("%s list_workspaces = %s", tc.name, text)
		}
		if text, isErr := callMCPTool(t, s, "download_file", map[string]any{"file_id": f.shown.ID}, nil); isErr == tc.member {
			t.Errorf("%s download shown = %s", tc.name, text)
		}
		if text, isErr := callMCPTool(t, s, "download_file", map[string]any{"file_id": f.hidden.ID}, nil); isErr == tc.hidden {
			t.Errorf("%s download hidden = %s", tc.name, text)
		}
	}
	var account struct {
		Account struct {
			State string `json:"state"`
		} `json:"account"`
	}
	callMCPTool(t, f.session(t, frozen), "get_account", nil, &account)
	if account.Account.State != string(store.AccountOverQuotaFrozen) {
		t.Fatalf("frozen get_account = %+v", account)
	}

	var download struct {
		URL string `json:"url"`
	}
	callMCPTool(t, f.session(t, suspended), "download_file", map[string]any{"file_id": f.shown.ID}, &download)
	if _, err := f.st.Pool().Exec(ctx, `UPDATE users SET suspended_at=now(), suspended_reason='test' WHERE id=$1`, suspended); err != nil {
		t.Fatal(err)
	}
	if rec := f.serve(mcpTestHost, http.MethodPost, "/mcp", f.mcpToken(t, suspended), nil); rec.Code != http.StatusForbidden ||
		responseCode(rec) != "account_suspended" {
		t.Fatalf("suspended tools/list = %d %s", rec.Code, rec.Body)
	}
	if rec := f.fetch(download.URL); rec.Code != http.StatusForbidden || responseCode(rec) != "account_suspended" {
		t.Fatalf("suspended download = %d %s", rec.Code, rec.Body)
	}
}

// §7 and D11: a tool call over its mcp class, or over the general allowance,
// is an isError result naming rate_limited and the wait, while other messages
// over the allowance keep HTTP 429; with Redis down a call is refused 503.
func TestMCPRateClasses(t *testing.T) {
	listWorkspaces := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_workspaces","arguments":{}}}`
	limited := func(t *testing.T, rec *httptest.ResponseRecorder) {
		t.Helper()
		body := rec.Body.String()
		if rec.Code != http.StatusOK || !strings.Contains(body, `"isError":true`) ||
			!strings.Contains(body, `\"code\":\"rate_limited\"`) || !strings.Contains(body, `\"retry_after_seconds\":`) {
			t.Fatalf("limited call = %d %s", rec.Code, body)
		}
	}
	answered := func(t *testing.T, rec *httptest.ResponseRecorder) {
		t.Helper()
		if body := rec.Body.String(); rec.Code != http.StatusOK || strings.Contains(body, `"isError":true`) {
			t.Fatalf("call = %d %s", rec.Code, body)
		}
	}

	t.Run("read class", func(t *testing.T) {
		g := newMCPGatewayConfig(t, func(_ *mcpGateway, c *Config) {
			c.RateLimit.MCPRead = ratelimit.Rule{Limit: 1, Window: time.Hour}
		})
		token := g.mcpToken(t, g.user)
		answered(t, g.send(mcpTestHost, http.MethodPost, "/mcp", token, listWorkspaces, nil))
		limited(t, g.send(mcpTestHost, http.MethodPost, "/mcp", token, listWorkspaces, nil))
		if rec := g.serve(mcpTestHost, http.MethodPost, "/mcp", token, nil); rec.Code != http.StatusOK {
			t.Fatalf("tools/list past the read class = %d %s", rec.Code, rec.Body)
		}
	})

	t.Run("general allowance", func(t *testing.T) {
		g := newMCPGatewayWith(t, ratelimit.Rule{Limit: 1, Window: time.Hour})
		token := g.mcpToken(t, g.user)
		if rec := g.serve(mcpTestHost, http.MethodPost, "/mcp", token, nil); rec.Code != http.StatusOK {
			t.Fatalf("tools/list = %d %s", rec.Code, rec.Body)
		}
		limited(t, g.send(mcpTestHost, http.MethodPost, "/mcp", token, listWorkspaces, nil))
		if rec := g.serve(mcpTestHost, http.MethodPost, "/mcp", token, nil); rec.Code != http.StatusTooManyRequests ||
			responseCode(rec) != "rate_limited" {
			t.Fatalf("tools/list past the allowance = %d %s", rec.Code, rec.Body)
		}
	})

	t.Run("redis down", func(t *testing.T) {
		g := newMCPGatewayConfig(t, func(_ *mcpGateway, c *Config) {
			c.RateLimit.MCPRead = ratelimit.Rule{Limit: 100, Window: time.Hour}
		})
		token := g.mcpToken(t, g.user)
		_ = g.rdb.Close()
		rec := g.send(mcpTestHost, http.MethodPost, "/mcp", token, listWorkspaces, nil)
		if rec.Code != http.StatusServiceUnavailable || responseCode(rec) != "rate_limit_unavailable" ||
			rec.Header().Get("Retry-After") == "" {
			t.Fatalf("redis down = %d %s", rec.Code, rec.Body)
		}
	})
}
