package httpapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The question bank tools (todo-question-banks-mcp.md §3, §8): browse_bank,
// save_bank, save_questions with bank_id, copy_bank_questions and explore,
// through the gateway's real routes as the token's user.

// mcpBankQuestion is a one-part short-answer question in the stored format.
func mcpBankQuestion(text string) map[string]any {
	return map[string]any{"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters",
		"parts": []any{map[string]any{"id": "p1", "blocks": []any{map[string]any{"type": "text", "text": text}},
			"answer": map[string]any{"type": "short", "accepted": []any{"osmosis"}}, "marks": 1, "solution": []any{}}}}
}

// withImage is q with an image block naming assetID in its first part.
func withImage(q map[string]any, assetID string) map[string]any {
	part := q["parts"].([]any)[0].(map[string]any)
	part["blocks"] = append(part["blocks"].([]any), map[string]any{"type": "image",
		"image": map[string]any{"assetId": assetID}, "width": 40, "height": 30, "description": "A cell"})
	return q
}

// seedImage is a ready 2×2 PNG of materialID, paid for by userID.
func (f *mcpFixture) seedImage(t *testing.T, materialID, userID string) string {
	t.Helper()
	id := "asset_" + materialID
	var picture bytes.Buffer
	if err := png.Encode(&picture, image.NewGray(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	size := picture.Len()
	if _, _, err := f.blobs.Put("editor-assets/"+id, &picture); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(context.Background(), `INSERT INTO editor_assets
		(id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ($1,$2,$3,$3,'cell.png','image',$4,'image/png',$5,'ready',now())`,
		id, materialID, userID, "editor-assets/"+id, size); err != nil {
		t.Fatal(err)
	}
	return id
}

type mcpBankRow struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	IsDefault     bool   `json:"is_default"`
	Role          string `json:"role"`
	Privacy       string `json:"privacy"`
	QuestionCount int    `json:"question_count"`
	ByYou         bool   `json:"by_you"`
	URL           string `json:"url"`
	PublicOnly    bool   `json:"public_only"`
	WorkspaceRole string `json:"workspace_role"`
	Shares        []struct {
		WorkspaceID string `json:"workspace_id"`
		Role        string `json:"role"`
	} `json:"shares"`
}

type mcpBankRead struct {
	Banks []mcpBankRow `json:"banks"`
	Bank  *mcpBankRow  `json:"bank"`
	Tags  []struct {
		Name  string `json:"name"`
		Count int    `json:"count"`
	} `json:"tags"`
	Questions  []map[string]any `json:"questions"`
	Total      *int             `json:"total"`
	NextCursor string           `json:"next_cursor"`
}

func bankNames(rows []mcpBankRow) []string {
	var out []string
	for _, row := range rows {
		out = append(out, row.Name+":"+row.Role)
	}
	return out
}

// browse_bank lists the banks a user reaches as the app does (My bank first,
// a workspace share for its staff, a redeemed link, never a bank reached only
// as the public), opens a public one by id, and reads a bank's questions a
// budget-cut page at a time, each filter narrowing the read.
func TestMCPItemBankBrowse(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	shared, err := f.st.CreateItemBank(ctx, f.user, "Cell bank", "Cells", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	linked, err := f.st.CreateItemBank(ctx, f.stranger, "Linked drills", "", "")
	if err != nil {
		t.Fatal(err)
	}
	public, err := f.st.CreateItemBank(ctx, f.stranger, "Public drills", "", "")
	if err != nil {
		t.Fatal(err)
	}
	for bank, privacy := range map[string]store.ItemBankPrivacy{linked.ID: store.BankLink, public.ID: store.BankPublic} {
		if _, err := f.st.UpdateItemBank(ctx, f.stranger, bank, store.ItemBankPatch{Privacy: &privacy}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO item_bank_link_grants (bank_id, user_id) VALUES ($1,$2)`, linked.ID, f.user); err != nil {
		t.Fatal(err)
	}

	var read mcpBankRead
	callMCPTool(t, f.session(t, f.user), "browse_bank", nil, &read)
	if got := bankNames(read.Banks); !slices.Equal(got, []string{"My bank:owner", "Cell bank:owner", "Linked drills:viewer"}) ||
		!read.Banks[0].IsDefault || !read.Banks[1].ByYou || len(read.Banks[1].Shares) != 1 ||
		read.Banks[1].Shares[0].WorkspaceID != f.ws.ID || !strings.HasSuffix(read.Banks[1].URL, "/question-banks/"+shared.ID) {
		t.Fatalf("the owner's banks = %+v", read.Banks)
	}
	callMCPTool(t, f.session(t, f.editor), "browse_bank", nil, &read)
	if got := bankNames(read.Banks); !slices.Equal(got, []string{"My bank:owner", "Cell bank:editor"}) || read.Banks[1].Shares != nil {
		t.Fatalf("the editor's banks = %+v", read.Banks)
	}
	callMCPTool(t, f.session(t, f.viewer), "browse_bank", nil, &read)
	if got := bankNames(read.Banks); !slices.Equal(got, []string{"My bank:owner"}) {
		t.Fatalf("a member reaches no class bank: %+v", read.Banks)
	}
	callMCPTool(t, f.session(t, f.editor), "browse_bank", map[string]any{"workspace_id": f.ws.ID}, &read)
	if len(read.Banks) != 1 || read.Banks[0].ID != shared.ID || read.Banks[0].WorkspaceRole != "editor" {
		t.Fatalf("the workspace's banks = %+v", read.Banks)
	}
	callMCPTool(t, f.session(t, f.user), "browse_bank", map[string]any{"bank_id": public.ID}, &read)
	if read.Bank == nil || !read.Bank.PublicOnly || read.Bank.Role != "viewer" || read.Bank.ByYou {
		t.Fatalf("a public bank by id = %+v", read.Bank)
	}

	// 25 questions of about 4 KB: the route's page of 20 is cut by the budget.
	long := strings.Repeat("A cell divides. ", 250)
	var made []string
	for i := range 25 {
		tags := []string{"cells"}
		if i%5 == 0 {
			tags = append(tags, "mitosis")
		}
		text := fmt.Sprintf("Question %d. %s", i, long)
		if i == 7 {
			text = "Question 7. Chloroplasts hold chlorophyll."
		}
		q, err := f.st.CreateItemBankQuestion(ctx, f.user, shared.ID, mcpBankQuestion(text), tags)
		if err != nil {
			t.Fatal(err)
		}
		made = append(made, q.ID)
	}
	s := f.session(t, f.editor)
	var seen []string
	pages := 0
	for cursor := ""; ; {
		pages++
		args := map[string]any{"bank_id": shared.ID}
		if cursor != "" {
			args["cursor"] = cursor
		}
		text, isErr := callMCPTool(t, s, "browse_bank", args, &read)
		if isErr || len(text) > 48_000 {
			t.Fatalf("page %d: %d bytes, %s", pages, len(text), text[:min(len(text), 300)])
		}
		if (cursor == "") != (read.Tags != nil) || *read.Total != 25 {
			t.Fatalf("page %d: tags %v, total %v", pages, read.Tags, read.Total)
		}
		for _, q := range read.Questions {
			seen = append(seen, q["id"].(string))
		}
		if cursor = read.NextCursor; cursor == "" {
			break
		}
	}
	slices.Reverse(made)
	if pages < 3 || !slices.Equal(seen, made) {
		t.Fatalf("%d pages read %v, want newest first %v", pages, seen, made)
	}
	// A cut cursor carries its limit: another limit with it is refused.
	callMCPTool(t, s, "browse_bank", map[string]any{"bank_id": shared.ID}, &read)
	if text, isErr := callMCPTool(t, s, "browse_bank", map[string]any{"bank_id": shared.ID, "cursor": read.NextCursor, "limit": 5}, nil); !isErr ||
		!strings.Contains(text, "this cursor goes with limit 20") {
		t.Fatalf("a cut cursor with another limit = %s", text)
	}

	callMCPTool(t, s, "browse_bank", map[string]any{"bank_id": shared.ID, "tags": []string{"mitosis"}, "order": "oldest"}, &read)
	if *read.Total != 5 || read.Questions[0]["id"] != made[len(made)-1] {
		t.Fatalf("tags and order = %d, first %v", *read.Total, read.Questions[0]["id"])
	}
	callMCPTool(t, s, "browse_bank", map[string]any{"bank_id": shared.ID, "query": "chloroplst"}, &read)
	if len(read.Questions) == 0 || !strings.HasPrefix(firstText(read.Questions[0]), "Question 7.") {
		t.Fatalf("query = %d questions", len(read.Questions))
	}
	callMCPTool(t, s, "browse_bank", map[string]any{"bank_id": shared.ID, "question_ids": []string{made[3], made[1]}}, &read)
	if len(read.Questions) != 2 || read.Questions[0]["id"] != made[3] || read.Questions[1]["id"] != made[1] ||
		!slices.Equal(anyStrings(read.Questions[0]["tags"]), []string{"cells"}) {
		t.Fatalf("question_ids = %v", read.Questions)
	}

	// A row passes back into save_questions unchanged, replacing itself.
	var saved struct {
		Questions []struct {
			ID       string `json:"id"`
			Replaced bool   `json:"replaced"`
		} `json:"questions"`
	}
	callMCPTool(t, f.writeSession(t, f.editor), "save_questions", map[string]any{"bank_id": shared.ID, "questions": []any{read.Questions[0]}}, &saved)
	if len(saved.Questions) != 1 || saved.Questions[0].ID != made[3] || !saved.Questions[0].Replaced {
		t.Fatalf("a row saved back = %+v", saved)
	}
}

func firstText(q map[string]any) string {
	part := q["parts"].([]any)[0].(map[string]any)
	return part["blocks"].([]any)[0].(map[string]any)["text"].(string)
}

func anyStrings(v any) []string {
	var out []string
	for _, s := range v.([]any) {
		out = append(out, s.(string))
	}
	return out
}

// save_bank creates (shared with a class, its row in that class), renames,
// describes and removes questions; My bank keeps its name, a viewer is
// refused before any route, and a Free account's bank past its plan gets the
// limit's guidance.
func TestMCPItemBankSave(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	s := f.writeSession(t, f.user)
	var saved struct {
		Bank    mcpBankRow `json:"bank"`
		Created bool       `json:"created"`
		Removed []string   `json:"removed"`
	}
	callMCPTool(t, s, "save_bank", map[string]any{"name": "Class bank", "workspace_id": f.ws.ID}, &saved)
	if !saved.Created || saved.Bank.Name != "Class bank" || len(saved.Bank.Shares) != 1 || saved.Bank.Shares[0].Role != "editor" {
		t.Fatalf("create = %+v", saved)
	}
	bankID := saved.Bank.ID
	callMCPTool(t, s, "save_bank", map[string]any{"bank_id": bankID, "name": "Cell bank", "description": "Cells"}, &saved)
	if saved.Created || saved.Bank.Name != "Cell bank" {
		t.Fatalf("rename = %+v", saved)
	}
	var mine string
	if err := f.st.Pool().QueryRow(ctx, `SELECT id FROM item_banks WHERE user_id=$1 AND is_default`, f.user).Scan(&mine); err != nil {
		t.Fatal(err)
	}
	if text, isErr := callMCPTool(t, s, "save_bank", map[string]any{"bank_id": mine, "name": "Renamed"}, nil); !isErr ||
		text != "Bank "+mine+" is the user's My bank, which keeps its name, so nothing was changed." {
		t.Fatalf("rename My bank = %s", text)
	}
	if text, isErr := callMCPTool(t, f.writeSession(t, f.editor), "save_bank", map[string]any{"bank_id": bankID, "name": "Mine"}, nil); !isErr ||
		text != "The user can read bank "+bankID+" but only its owner can rename or describe it." {
		t.Fatalf("an editor renames = %s", text)
	}
	q, err := f.st.CreateItemBankQuestion(ctx, f.user, bankID, mcpBankQuestion("Name it"), []string{})
	if err != nil {
		t.Fatal(err)
	}
	callMCPTool(t, f.writeSession(t, f.editor), "save_bank", map[string]any{"bank_id": bankID, "remove_question_ids": []string{q.ID}}, &saved)
	if !slices.Equal(saved.Removed, []string{q.ID}) || saved.Bank.QuestionCount != 0 {
		t.Fatalf("remove = %+v", saved)
	}

	// The class's owner sees the create in the class's activity; the rest of
	// the bank's rows sit outside workspaces, in the caller's own list.
	page := f.activity(t, f.user, "/api/workspaces/"+f.ws.ID+"/mcp-calls?limit=100")
	if !slices.ContainsFunc(page.Items, func(row store.MCPWorkspaceCall) bool {
		return row.Operation != nil && *row.Operation == "create_bank" && row.ItemKind != nil && *row.ItemKind == "item_bank" &&
			row.ItemName != nil && *row.ItemName == "Cell bank"
	}) {
		t.Fatalf("no create_bank row in the class: %+v", page.Items)
	}

	// A Free account's banks past its plan, My bank included.
	limits, err := f.st.PlanLimits(store.PlanFree)
	if err != nil {
		t.Fatal(err)
	}
	editor := f.writeSession(t, f.editor)
	for i := 1; i < limits.ItemBanks; i++ {
		if text, isErr := callMCPTool(t, editor, "save_bank", map[string]any{"name": fmt.Sprintf("Bank %d", i)}, nil); isErr {
			t.Fatalf("bank %d refused: %s", i+1, text)
		}
	}
	if text, isErr := callMCPTool(t, editor, "save_bank", map[string]any{"name": "One too many"}, nil); !isErr ||
		!strings.HasPrefix(text, "item_bank_limit: ") || !strings.Contains(text, "get_account shows the plan") {
		t.Fatalf("past the plan = %s", text)
	}
}

// save_questions with bank_id adds and replaces by the bank's ids, keeps the
// tags a replace leaves out, copies an image the user opens and names one
// they cannot, checks every question before the first write, refuses a
// viewer and a live graded quiz's image, and reports what landed before a
// refusal; a call without bank_id still goes to the retrieval service.
func TestMCPItemBankSaveQuestions(t *testing.T) {
	f, retrieval := newMCPPipelineFixture(t, nil)
	ctx := context.Background()
	bank, err := f.st.CreateItemBank(ctx, f.user, "Cell bank", "", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	quiz := f.makeQuiz(t)
	image := f.seedImage(t, quiz.ID, f.user)
	theirs, err := f.st.CreateQuiz(ctx, store.Quiz{UserID: f.stranger, Name: "Theirs", Questions: json.RawMessage(`[]`)})
	if err != nil {
		t.Fatal(err)
	}
	hidden := f.seedImage(t, theirs.ID, f.stranger)
	s := f.writeSession(t, f.user)
	type savedOut struct {
		Questions []struct {
			ID       string `json:"id"`
			Replaced bool   `json:"replaced"`
		} `json:"questions"`
		ImagesDropped []struct {
			QuestionID string `json:"question_id"`
			AssetID    string `json:"asset_id"`
		} `json:"images_dropped"`
	}
	count := func() int {
		var n int
		if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM item_bank_questions WHERE bank_id=$1`, bank.ID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	add := mcpBankQuestion("First")
	add["tags"] = []any{"cells", "Cells", "mitosis"}
	var saved savedOut
	callMCPTool(t, s, "save_questions", map[string]any{"bank_id": bank.ID,
		"questions": []any{add, withImage(mcpBankQuestion("Pictured"), image)}}, &saved)
	if len(saved.Questions) != 2 || saved.Questions[0].Replaced || saved.ImagesDropped != nil {
		t.Fatalf("add = %+v", saved)
	}
	first, pictured := saved.Questions[0].ID, saved.Questions[1].ID
	// The copied image opens by its asset id for the bank's readers only.
	var copied string
	if err := f.st.Pool().QueryRow(ctx, `SELECT id FROM editor_assets WHERE bank_question_id=$1`, pictured).Scan(&copied); err != nil {
		t.Fatal(err)
	}
	var link struct {
		URL string `json:"url"`
	}
	if text, _ := callMCPTool(t, f.session(t, f.editor), "download_file", map[string]any{"asset_id": copied}, &link); link.URL == "" {
		t.Fatalf("download_file of a bank question's image = %s", text)
	}
	if text, isErr := callMCPTool(t, f.session(t, f.stranger), "download_file", map[string]any{"asset_id": copied}, nil); !isErr ||
		text != "not found or not allowed" {
		t.Fatalf("a stranger's download of a bank image = %s", text)
	}
	// view_pages shows it by its asset id, to the bank's readers only.
	viewed, err := f.session(t, f.editor).CallTool(ctx, &mcp.CallToolParams{Name: "view_pages",
		Arguments: map[string]any{"asset_ids": []string{copied}}})
	if err != nil {
		t.Fatal(err)
	}
	var shown struct {
		Images []struct {
			AssetID string `json:"asset_id"`
		} `json:"images"`
		Unreadable []any `json:"images_unreadable"`
	}
	text := viewed.Content[0].(*mcp.TextContent).Text
	if json.Unmarshal([]byte(text), &shown) != nil || viewed.IsError || len(shown.Images) != 1 ||
		shown.Images[0].AssetID != copied || shown.Unreadable != nil || len(viewed.Content) != 2 {
		t.Fatalf("view_pages of a bank question's image = %s (%d contents)", text, len(viewed.Content))
	}
	if _, ok := viewed.Content[1].(*mcp.ImageContent); !ok {
		t.Fatalf("view_pages content = %T, want an image", viewed.Content[1])
	}
	if text, isErr := callMCPTool(t, f.session(t, f.stranger), "view_pages", map[string]any{"asset_ids": []string{copied}}, nil); !isErr ||
		text != "not found or not allowed" {
		t.Fatalf("a stranger's view of a bank image = %s", text)
	}
	page, err := f.st.ListItemBankQuestions(ctx, f.user, bank.ID, store.ItemBankFilter{IDs: []string{first, pictured}})
	if err != nil || !slices.Equal(page.Items[0].Tags, []string{"cells", "mitosis"}) ||
		strings.Contains(fmt.Sprint(page.Items[1].Question), image) {
		t.Fatalf("stored = %+v, %v (the image is copied under a new id)", page.Items, err)
	}

	// A replace with tags takes them; one without keeps them.
	retag := mcpBankQuestion("First, again")
	retag["id"], retag["tags"] = first, []any{"cells"}
	keep := mcpBankQuestion("Pictured, again")
	keep["id"] = pictured
	callMCPTool(t, s, "save_questions", map[string]any{"bank_id": bank.ID, "questions": []any{retag, keep}}, &saved)
	page, _ = f.st.ListItemBankQuestions(ctx, f.user, bank.ID, store.ItemBankFilter{IDs: []string{first, pictured}})
	if !saved.Questions[0].Replaced || !saved.Questions[1].Replaced || !slices.Equal(page.Items[0].Tags, []string{"cells"}) ||
		count() != 2 {
		t.Fatalf("replace = %+v, stored %+v", saved, page.Items)
	}

	// An image the user cannot open is left out and named.
	callMCPTool(t, s, "save_questions", map[string]any{"bank_id": bank.ID,
		"questions": []any{withImage(mcpBankQuestion("Theirs"), hidden)}}, &saved)
	if len(saved.ImagesDropped) != 1 || saved.ImagesDropped[0].AssetID != hidden || saved.ImagesDropped[0].QuestionID != saved.Questions[0].ID {
		t.Fatalf("an image the user cannot open = %+v", saved)
	}

	// Checked before the first write: a format error, a tag with a comma.
	// The refusal names the question by its id.
	bad := mcpBankQuestion("Bad")
	bad["id"] = "bad"
	delete(bad, "parts")
	comma := mcpBankQuestion("Comma")
	comma["id"] = "comma"
	comma["tags"] = []any{"a, b"}
	for second, named := range map[*map[string]any]string{&bad: "invalid question: question bad: ", &comma: "question comma: "} {
		before := count()
		if text, isErr := callMCPTool(t, s, "save_questions", map[string]any{"bank_id": bank.ID,
			"questions": []any{mcpBankQuestion("Fine"), *second}}, nil); !isErr || !strings.HasPrefix(text, named) || count() != before {
			t.Fatalf("a bad second question = %s, %d questions (was %d)", text, count(), before)
		}
	}

	// A viewer of the bank: the role text, before any route.
	if text, isErr := callMCPTool(t, f.writeSession(t, f.stranger), "save_questions", map[string]any{"bank_id": bank.ID,
		"questions": []any{mcpBankQuestion("Mine")}}, nil); !isErr || text != "not found or not allowed" {
		t.Fatalf("a stranger = %s", text)
	}
	public := store.BankPublic
	if _, err := f.st.UpdateItemBank(ctx, f.user, bank.ID, store.ItemBankPatch{Privacy: &public}); err != nil {
		t.Fatal(err)
	}
	if text, isErr := callMCPTool(t, f.writeSession(t, f.stranger), "save_questions", map[string]any{"bank_id": bank.ID,
		"questions": []any{mcpBankQuestion("Mine")}}, nil); !isErr || !strings.HasPrefix(text, "The user can read bank "+bank.ID+" but not change its questions") {
		t.Fatalf("a public viewer = %s", text)
	}

	// A plan cap at the second question: the first stays, and the refusal says so.
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO item_bank_questions (id, bank_id, question, created_by)
		SELECT 'bq_fill' || n || $1, $1, '{}', $2 FROM generate_series(1, $3) n`, bank.ID, f.user, 100-count()-1); err != nil {
		t.Fatal(err)
	}
	text, isErr := callMCPTool(t, s, "save_questions", map[string]any{"bank_id": bank.ID,
		"questions": []any{mcpBankQuestion("Last"), mcpBankQuestion("Over")}}, nil)
	if !isErr || !strings.HasPrefix(text, "saved bq_") || !strings.Contains(text, "questions[1] was refused") ||
		!strings.Contains(text, "bank_question_limit") || count() != 100 {
		t.Fatalf("over the plan = %s, %d questions", text, count())
	}

	// Without bank_id the call is the pipeline's.
	callMCPTool(t, s, "save_questions", map[string]any{"quiz_id": quiz.ID, "questions": []any{mcpBankQuestion("Quiz")}}, nil)
	retrieval.mu.Lock()
	defer retrieval.mu.Unlock()
	if !slices.ContainsFunc(retrieval.bodies, func(b toolsCallBody) bool { return b.Tool == "save_questions" }) {
		t.Fatalf("the quiz path did not reach the retrieval service: %+v", retrieval.bodies)
	}
}

// A member's agent naming an image or a film of a graded quiz live for them is
// refused (D33; Epo 2026-12-23), nothing is written, and the film does not
// download, until they submit.
func TestMCPItemBankHoldsBackLiveQuizImages(t *testing.T) {
	f := newMCPClass(t)
	ctx := context.Background()
	var made mcpAssignment
	callMCPTool(t, f.writeSession(t, f.user), "save_assignment", map[string]any{"kind": "graded_quiz", "quiz_id": f.quiz.ID,
		"title": "Osmosis", "due_at": time.Now().Add(time.Hour).UTC().Format(time.RFC3339), "attempts": 1, "assign_all": true,
		"marking": "manual", "show_answers": "submitted", "show_grades": "automatic"}, &made)
	var started struct {
		ID string `json:"id"`
	}
	f.app(t, f.member, http.MethodPost, "/api/assignments/"+made.Assignment.ID+"/start", map[string]any{}, &started)
	image := f.seedImage(t, made.Assignment.Manage.QuizID, f.user)
	bank, err := f.st.CreateItemBank(ctx, f.member, "Revision", "", "")
	if err != nil {
		t.Fatal(err)
	}
	text, isErr := callMCPTool(t, f.writeSession(t, f.member), "save_questions", map[string]any{"bank_id": bank.ID,
		"questions": []any{withImage(mcpBankQuestion("Copied"), image)}}, nil)
	var n int
	_ = f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM item_bank_questions WHERE bank_id=$1`, bank.ID).Scan(&n)
	if !isErr || text != "Image "+image+" is part of a graded quiz the user has not submitted yet, so it cannot be copied into a bank. Nothing was saved." || n != 0 {
		t.Fatalf("a live quiz's image = %s, %d written", text, n)
	}

	film := "f_" + rand.Text()
	if _, _, err := f.blobs.Put("films/"+film, strings.NewReader("film")); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO files (id, workspace_id, user_id, name, kind, status, size_bytes, blob_path, hidden)
		VALUES ($1,$2,$3,'exam.cmv','film','ready',500,'films/'||$1,true)`, film, f.class.ID, f.user); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `UPDATE assignments SET questions=jsonb_set(questions, '{0,stem}',
		jsonb_build_array(jsonb_build_object('type','film','fileId',$2::text))) WHERE id=$1`, made.Assignment.ID, film); err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO file_links (file_id, assignment_id, opens) VALUES ($2, $1, true)`, made.Assignment.ID, film); err != nil {
		t.Fatal(err)
	}
	withFilm := mcpBankQuestion("Copied")
	withFilm["stem"] = []any{map[string]any{"type": "film", "fileId": film}}
	save := func() (string, bool) {
		return callMCPTool(t, f.writeSession(t, f.member), "save_questions", map[string]any{"bank_id": bank.ID, "questions": []any{withFilm}}, nil)
	}
	text, isErr = save()
	_ = f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM item_bank_questions WHERE bank_id=$1`, bank.ID).Scan(&n)
	if !isErr || !strings.HasPrefix(text, "Film "+film+" is part of a graded quiz") || n != 0 {
		t.Fatalf("a live quiz's film = %s, %d written", text, n)
	}
	download := map[string]any{"file_id": film}
	if text := mcpRefusal(t, f, f.member, "download_file", download); !strings.Contains(text, "graded quiz the user has not submitted yet") {
		t.Fatalf("a live quiz's film downloads = %s", text)
	}
	if text, isErr := callMCPTool(t, f.writeSession(t, f.user), "download_file", download, nil); isErr {
		t.Fatalf("the teacher's download = %s", text)
	}
	f.app(t, f.member, http.MethodPost, "/api/assignment-attempts/"+started.ID+"/submit", map[string]any{"answers": map[string]any{}}, nil)
	// Submitted, the film is no longer held, and hidden in Files it still plays
	// only inside the quiz (Epo 2026-12-24).
	if text := mcpRefusal(t, f, f.member, "download_file", download); strings.Contains(text, "graded quiz") {
		t.Fatalf("once submitted, the hidden film's download = %s", text)
	}
	if _, err := f.st.Pool().Exec(ctx, "UPDATE files SET hidden=false WHERE id=$1", film); err != nil {
		t.Fatal(err)
	}
	if text, isErr := callMCPTool(t, f.writeSession(t, f.member), "download_file", download, nil); isErr {
		t.Fatalf("once submitted, a film shown in Files downloads = %s", text)
	}
}

// An insert that fails before its edit is sent deletes the image and film
// copies the request made, and their storage with them. The route cannot reach this
// today (the store holds copies to a stricter check first), so the copies
// are made up here.
func TestBankInsertDiscardsCopiesBeforeTheEdit(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	used := func() int64 {
		var n int64
		_ = f.st.Pool().QueryRow(ctx, `SELECT used_bytes FROM user_storage WHERE user_id=$1`, f.user).Scan(&n)
		return n
	}
	quiz := f.makeQuiz(t)
	before := used()
	copied, film := f.seedImage(t, quiz.ID, f.user), "f_"+rand.Text()
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO files (id, user_id, name, kind, status, size_bytes, blob_path)
		VALUES ($1,$2,'wave.cmv','film','ready',500,'films/'||$1)`, film, f.user); err != nil {
		t.Fatal(err)
	}
	copies := store.BankQuizCopies{Questions: []map[string]any{{"id": "q1", "layout": "bogus"}}, AssetIDs: []string{copied}, FilmIDs: []string{film}}
	err := (&api{s: f.st}).insertBankCopies(auth.WithUserID(ctx, f.user), quiz, copies)
	if err == nil || !strings.Contains(err.Error(), "invalid question") {
		t.Fatalf("insert = %v", err)
	}
	var left int
	if err := f.st.Pool().QueryRow(ctx, `SELECT (SELECT count(*) FROM editor_assets WHERE id=$1)
		+ (SELECT count(*) FROM files WHERE id=$2)`, copied, film).Scan(&left); err != nil ||
		left != 0 || used() != before {
		t.Fatalf("after: %d copies left, %d bytes used (was %d), %v", left, used(), before, err)
	}
}

// copy_bank_questions copies into a bank and moves out of one, refuses a
// role short of either naming the bank, adds to the end of a quiz through its
// rooms, makes a hidden quiz filed in a topic, duplicates a bank, names an
// image a copy drops, and passes a full bank's limit on with guidance.
func TestMCPItemBankCopy(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	var sent struct {
		Commands []map[string]any `json:"commands"`
	}
	refuse := false
	authority := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&sent)
		w.Header().Set("Content-Type", "application/json")
		if refuse {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"code":"quiz_bounds","message":"the quiz would hold too many questions"}`))
			return
		}
		_, _ = w.Write([]byte(`{"operationId":"op","outcome":"succeeded","kind":"edit_document"}`))
	}))
	t.Cleanup(authority.Close)
	f.st.ConfigureCollaboration(authority.URL, "collab-test-secret")

	source, err := f.st.CreateItemBank(ctx, f.user, "Source", "", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.st.CreateItemBank(ctx, f.user, "Target", "", "")
	if err != nil {
		t.Fatal(err)
	}
	quiz := f.makeQuiz(t)
	image := f.seedImage(t, quiz.ID, f.user)
	var ids []string
	for i := range 3 {
		q := mcpBankQuestion(fmt.Sprintf("Question %d", i))
		if i == 0 {
			q = withImage(q, image)
		}
		made, err := f.st.CreateItemBankQuestion(ctx, f.user, source.ID, q, []string{})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, made.ID)
	}
	s := f.writeSession(t, f.user)
	type copyOut struct {
		Copied        int      `json:"copied"`
		TargetBankID  string   `json:"target_bank_id"`
		Moved         bool     `json:"moved"`
		QuizID        string   `json:"quiz_id"`
		WorkspaceID   string   `json:"workspace_id"`
		TopicID       string   `json:"topic_id"`
		Created       bool     `json:"created"`
		QuestionIDs   []string `json:"question_ids"`
		Bank          *mcpBankRow
		ImagesDropped []struct {
			QuestionID string `json:"question_id"`
			AssetID    string `json:"asset_id"`
			LimitBytes int64  `json:"limit_bytes"`
			LeftOut    bool   `json:"question_left_out"`
		} `json:"images_dropped"`
	}
	// Each copy's text, by the ids a copy returned.
	texts := func(bankID string, copies []string) []string {
		out := make([]string, len(copies))
		for i, id := range copies {
			_ = f.st.Pool().QueryRow(ctx, `SELECT question->'parts'->0->'blocks'->0->>'text' FROM item_bank_questions
				WHERE id=$1 AND bank_id=$2`, id, bankID).Scan(&out[i])
		}
		return out
	}
	var out copyOut
	// The copies' ids come in the order asked, though the bank copies newest first.
	callMCPTool(t, s, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": ids[:2], "target_bank_id": target.ID}, &out)
	if out.Copied != 2 || out.TargetBankID != target.ID || out.Moved || out.ImagesDropped != nil ||
		!slices.Equal(texts(target.ID, out.QuestionIDs), []string{"Question 0", "Question 1"}) {
		t.Fatalf("copy to a bank = %+v", out)
	}
	callMCPTool(t, s, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": ids[2:], "target_bank_id": target.ID, "move": true}, &out)
	if out.Copied != 1 || !out.Moved || !slices.Equal(texts(target.ID, out.QuestionIDs), []string{"Question 2"}) {
		t.Fatalf("move = %+v", out)
	}

	// An editor of the class reads Source (shared to edit) but only views Target.
	viewOnly := store.ItemBankShareRole("viewer")
	if _, err := f.st.ShareItemBank(ctx, f.user, target.ID, f.ws.ID, viewOnly); err != nil {
		t.Fatal(err)
	}
	editor := f.writeSession(t, f.editor)
	if text, isErr := callMCPTool(t, editor, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": ids[:1], "target_bank_id": target.ID}, nil); !isErr ||
		text != "The user can read bank "+target.ID+" but not add to it." {
		t.Fatalf("into a bank the user views = %s", text)
	}
	editorBank, err := f.st.CreateItemBank(ctx, f.editor, "Editor's", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if text, isErr := callMCPTool(t, editor, "copy_bank_questions", map[string]any{"bank_id": target.ID, "question_ids": ids[2:], "target_bank_id": editorBank.ID, "move": true}, nil); !isErr ||
		text != "The user can read bank "+target.ID+" but not move questions out of it." {
		t.Fatalf("a viewer's move = %s", text)
	}

	// Into a quiz: appended at its end through its rooms, in order (the first
	// after the quiz's last question, each next after the one before; a room
	// puts an insert with no anchor first), the image a quiz asset.
	callMCPTool(t, s, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": ids[:2], "quiz_id": quiz.ID}, &out)
	if out.Copied != 2 || out.QuizID != quiz.ID || out.WorkspaceID != f.ws.ID || len(out.QuestionIDs) != 2 || len(sent.Commands) != 2 {
		t.Fatalf("into a quiz = %+v, sent %v", out, sent.Commands)
	}
	after := "q_mcp_1"
	for i, command := range sent.Commands {
		node, _ := command["node"].(map[string]any)
		if command["type"] != "insert_child" || command["afterNodeId"] != after || node["id"] != out.QuestionIDs[i] {
			t.Fatalf("insert %d = %v, want after %s", i, command, after)
		}
		after = out.QuestionIDs[i]
	}
	var quizImages int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM editor_assets WHERE material_id=$1 AND id<>$2`, quiz.ID, image).Scan(&quizImages); err != nil || quizImages != 1 {
		t.Fatalf("the quiz's copied images = %d, %v", quizImages, err)
	}
	// The authority refuses: the copies' images go, and the storage with them.
	var usedBefore int64
	_ = f.st.Pool().QueryRow(ctx, `SELECT used_bytes FROM user_storage WHERE user_id=$1`, f.user).Scan(&usedBefore)
	refuse = true
	if text, isErr := callMCPTool(t, s, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": ids[:1], "quiz_id": quiz.ID}, nil); !isErr {
		t.Fatalf("a refused insert = %s", text)
	}
	refuse = false
	var usedAfter int64
	_ = f.st.Pool().QueryRow(ctx, `SELECT used_bytes FROM user_storage WHERE user_id=$1`, f.user).Scan(&usedAfter)
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM editor_assets WHERE material_id=$1 AND id<>$2`, quiz.ID, image).Scan(&quizImages); err != nil ||
		quizImages != 1 || usedAfter != usedBefore {
		t.Fatalf("after a refused insert: %d images, %d bytes (was %d)", quizImages, usedAfter, usedBefore)
	}

	// A new quiz, hidden and filed in a topic.
	callMCPTool(t, s, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": ids[1:2], "workspace_id": f.ws.ID,
		"quiz_name": "From the bank", "topic_id": f.topic.ID}, &out)
	made, err := f.st.GetMaterial(ctx, out.QuizID)
	if err != nil || !out.Created || made.TopicID == nil || *made.TopicID != f.topic.ID || !made.Hidden {
		t.Fatalf("a new quiz = %+v, %+v, %v", out, made, err)
	}
	if held, err := quizQuestionIDs(made.Content); err != nil || len(out.QuestionIDs) != 1 || !slices.Equal(out.QuestionIDs, held) {
		t.Fatalf("a new quiz's ids = %v, it holds %v (%v)", out.QuestionIDs, held, err)
	}

	// A duplicate copies every question, its ids newest first.
	callMCPTool(t, s, "copy_bank_questions", map[string]any{"bank_id": source.ID, "duplicate": true}, &out)
	if out.Bank == nil || out.Bank.Name != "Source copy" || out.Copied != 2 ||
		!slices.Equal(texts(out.Bank.ID, out.QuestionIDs), []string{"Question 1", "Question 0"}) {
		t.Fatalf("duplicate = %+v", out)
	}

	// A question holding only a film over the plan's file size is left out and
	// named with the cap; alone, or moved, it is refused naming the reason, and
	// so is a move of one that holds more (Epo 2026-12-23).
	limits, err := f.st.PayerPlanLimits(ctx, f.user)
	if err != nil {
		t.Fatal(err)
	}
	filmed := func(bare bool) (string, string) {
		t.Helper()
		film := "f_" + rand.Text()
		if _, err := f.st.Pool().Exec(ctx, `INSERT INTO files (id, user_id, name, kind, status, size_bytes, blob_path)
			VALUES ($1,$2,'wave.cmv','film','ready',500,'films/'||$1)`, film, f.user); err != nil {
			t.Fatal(err)
		}
		q := mcpBankQuestion("Watch")
		block := map[string]any{"type": "film", "fileId": film}
		if bare {
			q["parts"].([]any)[0].(map[string]any)["blocks"] = []any{block}
		} else {
			q["stem"] = []any{block}
		}
		made, err := f.st.CreateItemBankQuestion(ctx, f.user, source.ID, q, []string{})
		if err != nil {
			t.Fatal(err)
		}
		var own string
		if err := f.st.Pool().QueryRow(ctx, `UPDATE files SET size_bytes=$2 WHERE bank_question_id=$1 RETURNING id`, made.ID, limits.SourceFileBytes+1).Scan(&own); err != nil {
			t.Fatal(err)
		}
		return made.ID, own
	}
	bare, bareFilm := filmed(true)
	texted, _ := filmed(false)
	out = copyOut{}
	callMCPTool(t, s, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": []string{bare, ids[1]}, "target_bank_id": target.ID}, &out)
	if out.Copied != 1 || !slices.Equal(texts(target.ID, out.QuestionIDs), []string{"Question 1"}) || len(out.ImagesDropped) != 1 ||
		out.ImagesDropped[0].QuestionID != bare || out.ImagesDropped[0].AssetID != bareFilm ||
		out.ImagesDropped[0].LimitBytes != limits.SourceFileBytes || !out.ImagesDropped[0].LeftOut {
		t.Fatalf("a question left out = %+v", out)
	}
	for _, move := range []bool{false, true} {
		if text, isErr := callMCPTool(t, s, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": []string{bare}, "target_bank_id": target.ID, "move": move}, nil); !isErr ||
			!strings.Contains(text, "file limit of") {
			t.Fatalf("nothing left, move %v = %s", move, text)
		}
	}
	if text, isErr := callMCPTool(t, s, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": []string{texted}, "target_bank_id": target.ID, "move": true}, nil); !isErr ||
		!strings.Contains(text, `"wave.cmv" is over`) {
		t.Fatalf("a move losing a film = %s", text)
	}

	// The pictured question's image is unfinished: a copy into a bank leaves
	// it out and names it, a move refuses rather than lose it.
	if _, err := f.st.Pool().Exec(ctx, `UPDATE editor_assets SET status='pending', completed_at=NULL WHERE bank_question_id=$1`, ids[0]); err != nil {
		t.Fatal(err)
	}
	if text, isErr := callMCPTool(t, editor, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": ids[:1], "target_bank_id": editorBank.ID, "move": true}, nil); !isErr ||
		!strings.HasPrefix(text, "status 422") {
		t.Fatalf("a move losing an image = %s", text)
	}
	callMCPTool(t, editor, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": ids[:1], "target_bank_id": editorBank.ID}, &out)
	if len(out.ImagesDropped) != 1 || out.ImagesDropped[0].QuestionID != ids[0] {
		t.Fatalf("a dropped image = %+v", out)
	}

	// A full target bank: the limit with its guidance.
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO item_bank_questions (id, bank_id, question, created_by)
		SELECT 'bq_full' || n || $1, $1, '{}', $2 FROM generate_series(1, 100) n`, editorBank.ID, f.editor); err != nil {
		t.Fatal(err)
	}
	if text, isErr := callMCPTool(t, editor, "copy_bank_questions", map[string]any{"bank_id": source.ID, "question_ids": ids[1:2], "target_bank_id": editorBank.ID}, nil); !isErr ||
		!strings.HasPrefix(text, "bank_question_limit: ") || !strings.Contains(text, "the bank's owner can upgrade") {
		t.Fatalf("a full bank = %s", text)
	}

	// Bank writes are in the caller's own list, naming the bank.
	connections, err := f.st.ListMCPConnections(ctx, f.user)
	if err != nil || len(connections) != 1 {
		t.Fatalf("connections = %+v, %v", connections, err)
	}
	rows := f.activity(t, f.user, "/api/mcp-connections/"+connections[0].ID+"/calls?limit=100")
	if !slices.ContainsFunc(rows.Items, func(row store.MCPWorkspaceCall) bool {
		return row.Operation != nil && *row.Operation == "copy_to_bank" && row.ItemKind != nil && *row.ItemKind == "item_bank" &&
			row.ItemName != nil && *row.ItemName == "Target" && row.WorkspaceID == nil
	}) {
		t.Fatalf("no copy_to_bank row: %+v", rows.Items)
	}
}

// explore lists what accounts share, each kind with its fields, a quiz's
// first question without its key, a default bank by its author's name; cuts
// a long page under the budget with a cursor that resumes; passes the
// route's refusals on; and logs nothing.
func TestMCPExplore(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	author := f.stranger
	if _, err := f.st.Pool().Exec(ctx, `UPDATE users SET name='Ana' WHERE id=$1`, author); err != nil {
		t.Fatal(err)
	}
	gaps := `{"id":"g1","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"g1p","blocks":[{"type":"text","text":"Steel bands use (1) ______ drums."}],"answer":{"type":"gaps","accepted":[["oil"]]},"marks":1,"solution":[]}]}`
	quiz, err := f.st.CreateQuiz(ctx, store.Quiz{UserID: author, Name: "Public quiz", Questions: json.RawMessage(`[` + gaps + `]`), Privacy: store.PrivacyPublic})
	if err != nil {
		t.Fatal(err)
	}
	var mine string
	if err := f.st.Pool().QueryRow(ctx, `SELECT id FROM item_banks WHERE user_id=$1 AND is_default`, author).Scan(&mine); err != nil {
		t.Fatal(err)
	}
	public := store.BankPublic
	if _, err := f.st.UpdateItemBank(ctx, author, mine, store.ItemBankPatch{Privacy: &public}); err != nil {
		t.Fatal(err)
	}
	s := f.session(t, f.user)
	type exploreOut struct {
		Items []struct {
			ID            string         `json:"id"`
			Kind          string         `json:"kind"`
			Name          string         `json:"name"`
			ByYou         bool           `json:"by_you"`
			URL           string         `json:"url"`
			QuestionCount *int           `json:"question_count"`
			FirstQuestion map[string]any `json:"first_question"`
		} `json:"items"`
		Counts     map[string]int `json:"counts"`
		NextCursor string         `json:"next_cursor"`
	}
	var out exploreOut
	text, _ := callMCPTool(t, s, "explore", map[string]any{"kind": "all", "author": author}, &out)
	if len(out.Items) != 2 || strings.Contains(text, `"cover"`) || strings.Contains(text, `"accepted"`) || strings.Contains(text, "oil") {
		t.Fatalf("explore = %s", text)
	}
	for _, item := range out.Items {
		switch item.Kind {
		case "quiz":
			if item.ID != quiz.ID || !strings.HasSuffix(item.URL, "/materials/"+quiz.ID) || item.FirstQuestion["type"] != "gaps" ||
				!strings.Contains(item.FirstQuestion["stem"].(string), "[blank]") || item.ByYou {
				t.Fatalf("the quiz = %+v", item)
			}
		case "bank":
			if item.Name != "Ana’s bank" || !strings.HasSuffix(item.URL, "/question-banks/"+mine) {
				t.Fatalf("the default bank = %+v", item)
			}
		}
	}
	// copy_item copies a standalone public quiz explore listed.
	var copy struct {
		ID string `json:"id"`
	}
	callMCPTool(t, f.writeSession(t, f.user), "copy_item", map[string]any{"type": "material", "id": quiz.ID,
		"workspace_id": "none", "name": "My copy"}, &copy)
	if copy.ID == "" || copy.ID == quiz.ID {
		t.Fatalf("copy_item of a public quiz = %+v", copy)
	}
	callMCPTool(t, f.session(t, author), "explore", map[string]any{"kind": "quiz", "author": author}, &out)
	if len(out.Items) != 1 || !out.Items[0].ByYou {
		t.Fatalf("the author's own = %+v", out.Items)
	}
	callMCPTool(t, s, "explore", map[string]any{"kind": "quiz", "query": "publc quiz", "author": author}, &out)
	if out.Counts["quiz"] != 1 {
		t.Fatalf("counts = %v", out.Counts)
	}
	if text, isErr := callMCPTool(t, s, "explore", map[string]any{"kind": "quiz", "sort": "match"}, nil); !isErr || !strings.HasPrefix(text, "status 422") {
		t.Fatalf("match without query = %s", text)
	}

	// 50 public banks with 500-character descriptions overflow one result
	// (made directly: past the author's plan, which the listing never reads).
	if _, err := f.st.Pool().Exec(ctx, `INSERT INTO item_banks (id, user_id, name, description, privacy)
		SELECT 'ib_drills' || n || $1, $1, 'Drills ' || lpad(n::text, 2, '0'), repeat('长描述 ', 125), 'public'
		FROM generate_series(1, 50) n`, author); err != nil {
		t.Fatal(err)
	}
	seen := map[string]int{}
	pages := 0
	for cursor := ""; ; {
		pages++
		args := map[string]any{"kind": "bank", "author": author, "sort": "name"}
		if cursor != "" {
			args["cursor"] = cursor
		}
		text, isErr := callMCPTool(t, s, "explore", args, &out)
		if isErr || len(text) > 48_000 {
			t.Fatalf("page %d: %d bytes", pages, len(text))
		}
		for _, item := range out.Items {
			seen[item.ID]++
		}
		if cursor = out.NextCursor; cursor == "" {
			break
		}
		if pages == 1 && !strings.HasPrefix(cursor, ":") {
			t.Fatalf("the first page's cut cursor = %q", cursor)
		}
	}
	if pages < 2 || len(seen) != 51 {
		t.Fatalf("%d pages, %d banks", pages, len(seen))
	}
	for id, n := range seen {
		if n != 1 {
			t.Fatalf("bank %s listed %d times", id, n)
		}
	}
	callMCPTool(t, s, "explore", map[string]any{"kind": "bank", "author": author, "sort": "name"}, &out)
	if text, isErr := callMCPTool(t, s, "explore", map[string]any{"kind": "bank", "author": author, "sort": "name", "cursor": out.NextCursor, "limit": 50}, nil); !isErr ||
		!strings.Contains(text, "this cursor goes without limit") {
		t.Fatalf("a cut cursor with another limit = %s", text)
	}

	// No activity: the user's own list holds no explore row.
	var rows int
	if err := f.st.Pool().QueryRow(ctx, `SELECT count(*) FROM mcp_activity WHERE user_id=$1 AND tool='explore'`, f.user).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("explore rows = %d, %v", rows, err)
	}
}

// Decisions 11 and 14 (Epo 2026-12-06): fetch format plate reads a quiz in a
// public workspace for an account outside it, without its keys, and a private
// one stays not found; that visitor's read leaves no row in the workspace's
// activity, while a member's read still does.
func TestMCPPublicReadsByVisitors(t *testing.T) {
	f := newMCPFixture(t, nil)
	ctx := context.Background()
	quiz := f.makeQuiz(t)
	plate := map[string]any{"id": quiz.ID, "format": "plate"}
	if text, isErr := callMCPTool(t, f.session(t, f.stranger), "fetch", plate, nil); !isErr || text != "not found or not allowed" {
		t.Fatalf("a private workspace's quiz = %s", text)
	}
	if _, err := f.st.Pool().Exec(ctx, `UPDATE workspaces SET privacy='public' WHERE id=$1`, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	text, isErr := callMCPTool(t, f.session(t, f.stranger), "fetch", plate, nil)
	if isErr || !strings.Contains(text, "Cells divide?") || strings.Contains(text, `\"correct\"`) {
		t.Fatalf("a public workspace's quiz = %s", text)
	}
	callMCPTool(t, f.session(t, f.viewer), "fetch", plate, nil)
	page := f.activity(t, f.user, "/api/workspaces/"+f.ws.ID+"/mcp-calls?limit=100")
	readers := map[string]int{}
	for _, row := range page.Items {
		if row.Kind == "read" {
			readers[row.UserID]++
		}
	}
	if readers[f.stranger] != 0 || readers[f.viewer] != 1 {
		t.Fatalf("read rows by user = %v", readers)
	}
}
