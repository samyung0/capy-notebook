package httpapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
	"github.com/samyung0/capy-notebook/server/internal/store"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

func TestCheckExtractionRequestHoldsTheRunCaps(t *testing.T) {
	pages := func(n int) []int {
		out := make([]int, n)
		for i := range out {
			out[i] = i + 1
		}
		return out
	}
	paper := func(n ...int) []apimodel.ExtractionFile {
		return []apimodel.ExtractionFile{{FileID: "p", Pages: n}}
	}
	ok := apimodel.CreateExtractionReq{
		Paper: []apimodel.ExtractionFile{
			{FileID: "p1", Pages: pages(10)}, {FileID: "p2", Pages: pages(10)}, {FileID: "p3"},
			{FileID: "p4"}, {FileID: "p5"},
		},
		Answers: []apimodel.ExtractionFile{{FileID: "s1", Pages: pages(10)}, {FileID: "s2"}, {FileID: "s3"}},
	}
	if err := checkExtractionRequest(ok); err != nil {
		t.Fatalf("30 pages in 8 files refused: %v", err)
	}
	for name, req := range map[string]apimodel.CreateExtractionReq{
		"31 pages": {Paper: paper(pages(20)...), Answers: []apimodel.ExtractionFile{{FileID: "s", Pages: pages(11)}}},
		"6 question files": {Paper: []apimodel.ExtractionFile{
			{FileID: "1"}, {FileID: "2"}, {FileID: "3"}, {FileID: "4"}, {FileID: "5"}, {FileID: "6"},
		}},
		"4 answer files": {
			Paper:   paper(1),
			Answers: []apimodel.ExtractionFile{{FileID: "1"}, {FileID: "2"}, {FileID: "3"}, {FileID: "4"}},
		},
		"page 0":          {Paper: paper(0)},
		"page twice":      {Paper: paper(2, 2)},
		"paper as answer": {Paper: paper(1), Answers: []apimodel.ExtractionFile{{FileID: "p"}}},
	} {
		if err := checkExtractionRequest(req); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestInternalCheckQuestionAnswersWithTheRefusal(t *testing.T) {
	check := func(question string) string {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/internal/questions/check", strings.NewReader(`{"question":`+question+`}`))
		(&api{}).internalCheckQuestion(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d: %s", rec.Code, rec.Body)
		}
		var body struct{ Problem string }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body.Problem
	}
	valid := `{"id":"q","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p","blocks":[{"type":"text","text":"Pick"}],"answer":{"type":"mcq","options":["a","b"],"correct":[0]},"marks":1,"solution":[]}]}`
	if problem := check(valid); problem != "" {
		t.Fatalf("valid question refused: %s", problem)
	}
	open := `{"id":"q","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p","blocks":[{"type":"text","text":"Show"}],"answer":{"type":"open","accepted":[]},"marks":3,"markscheme":[{"text":"1M","marks":1}],"solution":[]}]}`
	if problem := check(open); !strings.Contains(problem, "marking items must add up") {
		t.Fatalf("problem = %q", problem)
	}
}

func TestPipelineExtractionErrorKeepsTheRefusal(t *testing.T) {
	mapped := pipelineExtractionError(&pipeline.Error{Path: "/extract", Status: http.StatusBadRequest,
		Body: []byte(`{"code":"page_out_of_range","message":"paper.pdf has 16 pages; page 17 is past its end."}`)})
	var model *huma.ErrorModel
	if !errors.As(mapped, &model) || model.Status != http.StatusBadRequest || model.Errors[0].Message != "page_out_of_range" || !strings.Contains(model.Detail, "page 17") {
		t.Fatalf("mapped = %#v", mapped)
	}
	if pipelineExtractionError(&pipeline.Error{Path: "/extract", Status: http.StatusServiceUnavailable, Body: []byte(`{"code":"provider_busy","message":"busy"}`)}) != nil {
		t.Fatal("a busy answer is not a refusal")
	}
}

// A finished run's figures become the quiz's own editor assets, charged to
// the starter like images it uploads (M16), and the quiz's image blocks point
// at them. Needs Postgres (CI).
func TestFinishedExtractionStoresItsFiguresAsTheQuizsAssets(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.LoadPlanLimits(ctx); err != nil {
		t.Fatal(err)
	}
	mem := blob.NewMemory()
	a := &api{s: st, blob: mem}
	run, err := st.CreateExtraction(ctx, store.ExtractionStart{ID: uuid.NewString(), WorkspaceID: "ws_e2e_private", UserID: "u_editor", Title: "Figures " + uuid.NewString()})
	if err != nil {
		t.Fatal(err)
	}
	var crop bytes.Buffer
	if err := jpeg.Encode(&crop, image.NewGray(image.Rect(0, 0, 40, 30)), nil); err != nil {
		t.Fatal(err)
	}
	question := `[{"id":"q8","stem":[{"type":"text","text":"In the figure, ABC is a triangle."},` +
		`{"type":"image","image":{"assetId":"figure:q8-1"},"width":40,"height":30,"description":"Triangle ABC"}],` +
		`"layout":"paper","labels":"letters","parts":[{"id":"p","blocks":[{"type":"text","text":"Find x."}],` +
		`"answer":{"type":"short","accepted":["3"]},"marks":1,"solution":[]}]}]`
	ended := a.finishExtraction(ctx, run, "u_editor", "E2E Private Workspace", extractionEvent{
		Type: "done", Questions: json.RawMessage(question), Report: json.RawMessage(`{}`),
		Figures: []agentFigure{{ID: "q8-1", Image: crop.Bytes()}},
	})
	if ended.Status != store.ExtractionDone || ended.QuizID == nil {
		t.Fatalf("run = %+v", ended)
	}
	t.Cleanup(func() {
		_, _ = st.Pool().Exec(context.Background(), `DELETE FROM materials WHERE id=$1`, *ended.QuizID)
	})
	assetID := store.ChatAssetID(run.ID, "extraction/figure/q8-1")
	asset, err := st.GetEditorAsset(ctx, assetID)
	if err != nil || asset.MaterialID != *ended.QuizID || asset.UserID != "u_editor" || asset.SizeBytes != int64(crop.Len()) {
		t.Fatalf("asset = %+v (%v)", asset, err)
	}
	quiz, err := st.GetMaterial(ctx, *ended.QuizID)
	if err != nil || !strings.Contains(quiz.Content, assetID) || strings.Contains(quiz.Content, "figure:q8-1") {
		t.Fatalf("quiz content does not point at %s (%v)", assetID, err)
	}
	if listing, err := mem.ListObjects(ctx, "editor-assets/"+assetID+"/", "", 10); err != nil || len(listing.Keys) != 1 {
		t.Fatalf("stored objects = %+v (%v)", listing, err)
	}
}

// A run started for a graded quiz keeps its form, and its quiz is made with
// that graded quiz, which froze the questions (Epo 2026-11-16). Needs Postgres
// (CI).
func TestExtractionMakesItsGradedQuiz(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.LoadPlanLimits(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Pool().Exec(ctx, `UPDATE workspaces SET kind='class' WHERE id='ws_e2e_private'`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = st.Pool().Exec(context.Background(), `UPDATE workspaces SET kind='personal' WHERE id='ws_e2e_private'`)
	})
	a := &api{s: st, blob: blob.NewMemory()}
	due := time.Now().Add(time.Hour)
	form := &store.AssignmentForm{Kind: store.AssignmentMarked, Title: "Converted", DueAt: &due, Attempts: 1,
		Assignees: []string{"u_editor"}, Marking: store.MarkingManual, ShowAnswers: store.AnswersAfterSubmit,
		ShowGrades: store.GradesAutomatic, Files: []store.AssignmentFileRef{}}
	run, err := st.CreateExtraction(ctx, store.ExtractionStart{ID: uuid.NewString(), WorkspaceID: "ws_e2e_private", UserID: "u_editor",
		Title: "Graded " + uuid.NewString(), GradedQuiz: form})
	if err != nil {
		t.Fatal(err)
	}
	kept, err := st.GetExtraction(ctx, "u_editor", run.ID)
	if err != nil || kept.GradedQuiz == nil || kept.GradedQuiz.Title != "Converted" || !kept.GradedQuiz.DueAt.Equal(due) {
		t.Fatalf("the run's form = %+v, err %v", kept.GradedQuiz, err)
	}
	question := `[{"id":"q1","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p","blocks":[{"type":"text","text":"Find x."}],` +
		`"answer":{"type":"short","accepted":["3"]},"marks":1,"solution":[]}]}]`
	ended := a.finishExtraction(ctx, kept, "u_editor", "E2E Private Workspace", extractionEvent{
		Type: "done", Questions: json.RawMessage(question), Report: json.RawMessage(`{}`),
	})
	if ended.Status != store.ExtractionDone || ended.QuizID == nil || ended.AssignmentID == nil {
		t.Fatalf("run = %+v", ended)
	}
	t.Cleanup(func() {
		_, _ = st.Pool().Exec(context.Background(), `DELETE FROM assignments WHERE id=$1`, *ended.AssignmentID)
	})
	made, err := st.GetAssignment(ctx, "u_editor", *ended.AssignmentID, time.Now())
	if err != nil || made.Manage == nil || made.Questions != 1 {
		t.Fatalf("its graded quiz = %+v, err %v", made, err)
	}
}

// A run's questions lose only their cropped figures, and the report moves
// their questions to figuresLeftOut.
func TestFiguresLeftOutOfAQuiz(t *testing.T) {
	question := `[{"id":"q8","stem":[{"type":"text","text":"In the figure"},` +
		`{"type":"image","image":{"assetId":"figure:q8-1"},"width":40,"height":30},` +
		`{"type":"image","image":{"assetId":"asset_upload"},"width":4,"height":3}],` +
		`"layout":"paper","labels":"letters","parts":[{"id":"p","blocks":[{"type":"text","text":"Find x."}],` +
		`"answer":{"type":"short","accepted":["3"]},"marks":1,"solution":[]}]}]`
	bare, ok := withoutFigures(json.RawMessage(question))
	if !ok || strings.Contains(string(bare), "figure:") || !strings.Contains(string(bare), "asset_upload") {
		t.Fatalf("bare = %s (%v)", bare, ok)
	}
	var report store.ExtractionReport
	moved := figuresLeftOut(json.RawMessage(`{"figures":["8","9"],"figuresLeftOut":["3"]}`))
	if err := json.Unmarshal(moved, &report); err != nil {
		t.Fatal(err)
	}
	if len(report.Figures) != 0 || strings.Join(report.FiguresLeftOut, ",") != "3,8,9" {
		t.Fatalf("report = %+v", report)
	}
}

// The report names parts saved with no answer, and says nothing of them when
// there are none.
func TestAReportNamesMissingAnswers(t *testing.T) {
	var report store.ExtractionReport
	raw := `{"recorded":["1","2"],"answersMissing":["2(a)"],"windows":1}`
	if err := json.Unmarshal([]byte(raw), &report); err != nil {
		t.Fatal(err)
	}
	if strings.Join(report.AnswersMissing, ",") != "2(a)" {
		t.Fatalf("report = %+v", report)
	}
	empty, err := json.Marshal(store.ExtractionReport{})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(empty), "answersMissing") {
		t.Fatalf("empty report = %s", empty)
	}
}

// A run's questions split in printed order: the ones QuizDocument takes, and for
// the rest the room's node after the question printed before it.
func TestAnIncompleteQuestionIsKeptForTheRoom(t *testing.T) {
	question := func(id, answer string) string {
		return `{"id":"` + id + `","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p` + id + `",` +
			`"blocks":[{"type":"text","text":"Pick."}],"answer":` + answer + `,"marks":1,"solution":[]}]}`
	}
	keyed := `{"type":"mcq","options":["a","b"],"correct":[1]}`
	none := `{"type":"mcq","options":["a","b"],"correct":[]}`
	raw := "[" + question("q1", none) + "," + question("q2", keyed) + "," + question("q3", none) + "]"
	complete, incomplete, err := materialdoc.SplitIncomplete(json.RawMessage(raw))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := materialdoc.QuizDocument(complete, nil); err != nil {
		t.Fatalf("complete questions refused: %v", err)
	}
	var kept []map[string]any
	if err := json.Unmarshal(complete, &kept); err != nil || len(kept) != 1 || kept[0]["id"] != "q2" {
		t.Fatalf("complete = %s (%v)", complete, err)
	}
	if len(incomplete) != 2 || incomplete[0].After != "" || incomplete[1].After != "q2" ||
		incomplete[0].Node["type"] != "quiz_question" || incomplete[1].Node["id"] != "q3" {
		t.Fatalf("incomplete = %+v", incomplete)
	}
}

// A quiz whose questions all lack answers still saves: an empty quiz, its
// questions sent to the authority in printed order, and the report keeps naming
// the parts. If the authority refuses, they are named as questions with no copy.
// Needs Postgres (CI).
func TestAQuizWithNoAnswersSavesAndGoesToTheRoom(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.LoadPlanLimits(ctx); err != nil {
		t.Fatal(err)
	}
	var sent struct {
		Target   store.DocumentTarget `json:"target"`
		Commands []struct {
			Type        string          `json:"type"`
			ParentType  string          `json:"parentType"`
			AfterNodeID *string         `json:"afterNodeId"`
			Node        json.RawMessage `json:"node"`
		} `json:"commands"`
	}
	refuse := false
	authority := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if refuse {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if err := json.NewDecoder(r.Body).Decode(&sent); err != nil {
			t.Error(err)
		}
		_, _ = w.Write([]byte(`{"operationId":"op","kind":"edit_document","toolVersion":1,"outcome":"succeeded"}`))
	}))
	t.Cleanup(authority.Close)
	st.ConfigureCollaboration(authority.URL, "collab-test-secret")
	a := &api{s: st, blob: blob.NewMemory()}
	questions := `[{"id":"q1","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p1",` +
		`"blocks":[{"type":"text","text":"Pick."}],"answer":{"type":"mcq","options":["a","b"],"correct":[]},"marks":1,"solution":[]}]},` +
		`{"id":"q2","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p2",` +
		`"blocks":[{"type":"text","text":"Name."}],"answer":{"type":"short","accepted":[]},"marks":1,"solution":[]}]}]`
	finish := func(title string) store.Extraction {
		run, err := st.CreateExtraction(ctx, store.ExtractionStart{ID: uuid.NewString(), WorkspaceID: "ws_e2e_private", UserID: "u_editor", Title: title + " " + uuid.NewString()})
		if err != nil {
			t.Fatal(err)
		}
		ended := a.finishExtraction(ctx, run, "u_editor", "E2E Private Workspace", extractionEvent{
			Type: "done", Questions: json.RawMessage(questions),
			Report: json.RawMessage(`{"missing":["3"],"answersMissing":["1","2"]}`),
		})
		if ended.Status != store.ExtractionDone || ended.QuizID == nil {
			code, message := "", ""
			if ended.ErrorCode != nil {
				code = *ended.ErrorCode
			}
			if ended.Error != nil {
				message = *ended.Error
			}
			t.Fatalf("run ended %s: %s: %s", ended.Status, code, message)
		}
		t.Cleanup(func() {
			_, _ = st.Pool().Exec(context.Background(), `DELETE FROM materials WHERE id=$1`, *ended.QuizID)
		})
		return ended
	}
	ended := finish("No answers")
	if sent.Target.ID != *ended.QuizID || len(sent.Commands) != 2 || sent.Commands[0].Type != "insert_child" ||
		sent.Commands[0].ParentType != "quiz" || sent.Commands[0].AfterNodeID != nil ||
		sent.Commands[1].AfterNodeID == nil || *sent.Commands[1].AfterNodeID != "q1" {
		t.Fatalf("sent = %+v", sent)
	}
	if strings.Join(ended.Report.AnswersMissing, ",") != "1,2" {
		t.Fatalf("report = %+v", ended.Report)
	}
	refuse = true
	left := finish("Left out")
	if strings.Join(left.Report.Missing, ",") != "3,1,2" || len(left.Report.AnswersMissing) != 0 {
		t.Fatalf("report = %+v", left.Report)
	}
}

// A starter whose storage has room for the quiz but not its figures gets
// the quiz without them, its figures named in the report and no asset
// stored (Epo 2026-11-04). Needs Postgres (CI).
func TestAFullStarterGetsTheQuizWithoutItsFigures(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.LoadPlanLimits(ctx); err != nil {
		t.Fatal(err)
	}
	user := "u_extract_full_" + uuid.NewString()[:8]
	if _, err := st.Pool().Exec(ctx, `INSERT INTO users (id,name,email) VALUES ($1,'Full',$2)`, user, user+"@example.test"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM users WHERE id=$1`, user) })
	ws, err := st.CreateWorkspace(ctx, user, store.WorkspaceCreate{Name: "Quiz", Tags: []store.TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM workspaces WHERE id=$1`, ws.ID) })
	usage, err := st.StorageUsage(ctx, user)
	if err != nil {
		t.Fatal(err)
	}
	// Room for the quiz (a few KB), not for a 300 KB figure.
	if _, err := st.Pool().Exec(ctx, `INSERT INTO user_storage (user_id, used_bytes) VALUES ($1,$2)
		ON CONFLICT (user_id) DO UPDATE SET used_bytes=EXCLUDED.used_bytes`,
		user, usage.LimitBytes-100_000); err != nil {
		t.Fatal(err)
	}
	mem := blob.NewMemory()
	a := &api{s: st, blob: mem}
	run, err := st.CreateExtraction(ctx, store.ExtractionStart{ID: uuid.NewString(), WorkspaceID: ws.ID, UserID: user, Title: "Full " + uuid.NewString()})
	if err != nil {
		t.Fatal(err)
	}
	var crop bytes.Buffer
	if err := jpeg.Encode(&crop, image.NewGray(image.Rect(0, 0, 40, 30)), nil); err != nil {
		t.Fatal(err)
	}
	padded := append(crop.Bytes(), bytes.Repeat([]byte{7}, 300_000)...)
	question := `[{"id":"q8","stem":[{"type":"text","text":"In the figure, ABC is a triangle."},` +
		`{"type":"image","image":{"assetId":"figure:q8-1"},"width":40,"height":30}],` +
		`"layout":"paper","labels":"letters","parts":[{"id":"p","blocks":[{"type":"text","text":"Find x."}],` +
		`"answer":{"type":"short","accepted":["3"]},"marks":1,"solution":[]}]}]`
	ended := a.finishExtraction(ctx, run, user, "Quiz", extractionEvent{
		Type: "done", Questions: json.RawMessage(question),
		Report:  json.RawMessage(`{"figures":["8"],"figuresLeftOut":[]}`),
		Figures: []agentFigure{{ID: "q8-1", Image: padded}},
	})
	if ended.Status != store.ExtractionDone || ended.QuizID == nil || ended.Report == nil ||
		strings.Join(ended.Report.FiguresLeftOut, ",") != "8" || len(ended.Report.Figures) != 0 {
		t.Fatalf("run = %+v report = %+v", ended, ended.Report)
	}
	quiz, err := st.GetMaterial(ctx, *ended.QuizID)
	if err != nil || strings.Contains(quiz.Content, "asset_") || !strings.Contains(quiz.Content, "ABC is a triangle") {
		t.Fatalf("quiz content = %.200s (%v)", quiz.Content, err)
	}
	if _, err := st.GetEditorAsset(ctx, store.ChatAssetID(run.ID, "extraction/figure/q8-1")); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("figure asset = %v, want none", err)
	}
	if listing, err := mem.ListObjects(ctx, "editor-assets/", "", 10); err != nil || len(listing.Keys) != 0 {
		t.Fatalf("stored objects = %+v (%v)", listing, err)
	}
}

func drawnPage(t *testing.T, side int) string {
	t.Helper()
	var out bytes.Buffer
	if err := jpeg.Encode(&out, image.NewGray(image.Rect(0, 0, side, side)), nil); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(out.Bytes())
}

// A flat page is small in bytes whatever its size, so its pixels are held too.
func TestDrawnPagesAreHeldToTheirPixels(t *testing.T) {
	file := store.File{Name: "paper.docx"}
	if err := checkDrawnPages(file, apimodel.ExtractionFile{Pages: []int{1}, Images: []string{drawnPage(t, 1568)}}); err != nil {
		t.Fatalf("a page as the picker draws it: %v", err)
	}
	if err := checkDrawnPages(file, apimodel.ExtractionFile{Pages: []int{1}, Images: []string{drawnPage(t, 3000)}}); err == nil {
		t.Fatal("a 9 megapixel page was taken")
	}
}

func TestAPDFSendsItsDrawnPagesAndWhatEachIs(t *testing.T) {
	file := store.File{Name: "paper.pdf", Kind: store.FilePDF}
	drawn := []string{drawnPage(t, 1568)}
	if err := checkPickedPages(file, apimodel.ExtractionFile{Pages: []int{1}, Images: drawn, Layers: []string{"scan"}}); err != nil {
		t.Fatalf("a drawn page: %v", err)
	}
	for name, picked := range map[string]apimodel.ExtractionFile{
		"not drawn": {Pages: []int{1}, Layers: []string{"scan"}},
		"no layer":  {Pages: []int{1}, Images: drawn},
		"no page":   {},
	} {
		if err := checkPickedPages(file, picked); err == nil {
			t.Errorf("%s was taken", name)
		}
	}
}

// The wait can outlast the role that started the run: confirming checks it again, and
// the run stays waiting, so its starter can still cancel.
func TestARemovedEditorCannotConfirmARun(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.LoadPlanLimits(ctx); err != nil {
		t.Fatal(err)
	}
	owner, editor := "u_confirm_owner_"+uuid.NewString()[:8], "u_confirm_editor_"+uuid.NewString()[:8]
	for _, user := range []string{owner, editor} {
		if _, err := st.Pool().Exec(ctx, `INSERT INTO users (id,name,email) VALUES ($1,'Confirm',$2)`, user, user+"@example.test"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM users WHERE id=$1`, user) })
	}
	ws, err := st.CreateWorkspace(ctx, owner, store.WorkspaceCreate{Name: "Quiz", Tags: []store.TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(context.Background(), `DELETE FROM workspaces WHERE id=$1`, ws.ID) })
	if _, err := st.Pool().Exec(ctx, `INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'editor')`, ws.ID, editor); err != nil {
		t.Fatal(err)
	}
	run, err := st.CreateExtraction(ctx, store.ExtractionStart{ID: uuid.NewString(), WorkspaceID: ws.ID, UserID: editor, Title: "Paper"})
	if err != nil {
		t.Fatal(err)
	}
	found := json.RawMessage(`[{"label":"1","first":1,"last":1,"parts":[]}]`)
	if err := st.AwaitExtractionConfirm(ctx, run.ID, found); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Pool().Exec(ctx, `DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2`, ws.ID, editor); err != nil {
		t.Fatal(err)
	}
	a := &api{s: st, blob: blob.NewMemory()}
	asEditor := auth.WithUserID(ctx, editor)
	in := &confirmExtractionInput{ID: run.ID, Body: apimodel.ConfirmExtractionReq{Questions: 1}}
	if _, err := a.confirmExtraction(asEditor, in); err == nil {
		t.Fatal("a removed editor confirmed the run")
	}
	waiting, err := st.GetExtraction(ctx, editor, run.ID)
	if err != nil || waiting.Status != store.ExtractionConfirming {
		t.Fatalf("after the refusal: %+v, %v", waiting, err)
	}
}

// The quiz a run saves starts hidden or not as its starter's switch said (Epo
// 2026-11-11). Needs Postgres (CI).
func TestFinishedExtractionHidesItsQuizAsTheStarterChose(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(st.Close)
	if err := st.LoadPlanLimits(ctx); err != nil {
		t.Fatal(err)
	}
	a := &api{s: st, blob: blob.NewMemory()}
	question := `[{"id":"q1","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p",` +
		`"blocks":[{"type":"text","text":"Find x."}],"answer":{"type":"short","accepted":["3"]},"marks":1,"solution":[]}]}]`
	for _, hidden := range []bool{true, false} {
		run, err := st.CreateExtraction(ctx, store.ExtractionStart{
			ID: uuid.NewString(), WorkspaceID: "ws_e2e_private", UserID: "u_editor", Title: "Hidden " + uuid.NewString(), Hidden: hidden,
		})
		if err != nil {
			t.Fatal(err)
		}
		ended := a.finishExtraction(ctx, run, "u_editor", "E2E Private Workspace", extractionEvent{
			Type: "done", Questions: json.RawMessage(question), Report: json.RawMessage(`{}`),
		})
		if ended.Status != store.ExtractionDone || ended.QuizID == nil {
			t.Fatalf("run = %+v", ended)
		}
		t.Cleanup(func() {
			_, _ = st.Pool().Exec(context.Background(), `DELETE FROM materials WHERE id=$1`, *ended.QuizID)
		})
		quiz, err := st.GetMaterial(ctx, *ended.QuizID)
		if err != nil || quiz.Hidden != hidden {
			t.Fatalf("hidden = %v, want %v (%v)", quiz.Hidden, hidden, err)
		}
	}
}
