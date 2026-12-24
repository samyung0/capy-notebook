package httpapi_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// drawingQuestion is one question whose one part, draw-a, is drawn; sample is
// its drawn sample answer, {board, image} asset ids, or nil.
func drawingQuestion(sample map[string]any) map[string]any {
	answer := map[string]any{"type": "canvas"}
	if sample != nil {
		answer["sample"] = sample
	}
	return map[string]any{
		"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters",
		"parts": []any{map[string]any{"id": "draw-a", "blocks": []any{map[string]any{"type": "text", "text": "Draw it."}, map[string]any{"type": "canvas"}},
			"answer": answer, "marks": 2, "markscheme": []any{map[string]any{"text": "Shape", "marks": 2}}, "solution": []any{}}},
	}
}

// drawingQuiz is u_owner's private quiz of drawingQuestion(sample).
func drawingQuiz(t *testing.T, h http.Handler, sample map[string]any) string {
	t.Helper()
	rec := doReq(t, h, http.MethodPost, "/api/quizzes", "u_owner", map[string]any{
		"name": fmt.Sprintf("Drawn %d", time.Now().UnixNano()), "privacy": "private",
		"questions": []any{drawingQuestion(sample)},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create quiz → %d %s", rec.Code, rec.Body.String())
	}
	var quiz struct{ ID string }
	_ = json.Unmarshal(rec.Body.Bytes(), &quiz)
	t.Cleanup(func() { doReq(t, h, http.MethodDelete, "/api/quizzes/"+quiz.ID, "u_owner", nil) })
	return quiz.ID
}

// drawingAssignment gives a quiz of one drawing part to the seeded class's
// members, marked as marking says.
func drawingAssignment(t *testing.T, h http.Handler, marking string) string {
	t.Helper()
	classForTest(t)
	assignmentID, _ := makeGradedQuiz(t, h, "u_owner", []any{drawingQuestion(nil)}, gradedQuizForm("Drawn", marking))
	return assignmentID
}

func startDrawingAttempt(t *testing.T, h http.Handler, assignmentID, user string) string {
	t.Helper()
	run := doReq(t, h, http.MethodPost, "/api/assignments/"+assignmentID+"/start", user, map[string]any{})
	if run.Code != http.StatusOK && run.Code != http.StatusCreated {
		t.Fatalf("start: status = %d body=%s", run.Code, run.Body.String())
	}
	var attempt struct{ ID string }
	_ = json.Unmarshal(run.Body.Bytes(), &attempt)
	return attempt.ID
}

// drawingDone is what Done sends: a board and a marking image, base64.
func drawingDone(t *testing.T) map[string]any {
	t.Helper()
	var png bytes.Buffer
	if err := pngEncode(&png); err != nil {
		t.Fatal(err)
	}
	return map[string]any{
		"board": map[string]any{"blocks": map[string]any{}},
		"image": base64.StdEncoding.EncodeToString(png.Bytes()),
	}
}

// sampleBoard inserts a drawn sample answer's board asset of material: board
// JSON in its row, no object (Epo 2026-12-12).
func sampleBoard(t *testing.T, st *store.Store, id, material string) {
	t.Helper()
	if _, err := st.Pool().Exec(context.Background(), `INSERT INTO editor_assets
		(id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at, board)
		VALUES ($1,$2,'u_owner','u_owner','board.json','board','','application/json',20,'ready',now(),'{"blocks":{}}')`,
		id, material); err != nil {
		t.Fatal(err)
	}
}

func bucketKeys(t *testing.T, mem *blob.Memory, prefix string) []string {
	t.Helper()
	listing, err := mem.ListObjects(context.Background(), prefix, "", 1000)
	if err != nil {
		t.Fatal(err)
	}
	keys := make([]string, 0, len(listing.Keys))
	for _, key := range listing.Keys {
		keys = append(keys, key.Key)
	}
	return keys
}

// TestADrawingReachesTheBucketOnlyForItsOwnRunningAttempt (security regression,
// Epo 2026-11-07, Q693): a board and image sent for another member's attempt, an
// unknown one, or a malformed id are refused before anything is written under
// drawings/; the member's own Done writes its image, its board kept as JSON
// in its row (Epo 2026-12-12) and read back by them alone, and only they
// forget it.
func TestADrawingReachesTheBucketOnlyForItsOwnRunningAttempt(t *testing.T) {
	h, st, _, mem := openGradingAPIWithBlob(t, "full")
	ctx := context.Background()
	id := drawingAssignment(t, h, "ai_approve")
	if _, err := st.Pool().Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ('ws_e2e_private', 'u_other', 'viewer') ON CONFLICT DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = st.Pool().Exec(context.Background(), `DELETE FROM workspace_members WHERE workspace_id='ws_e2e_private' AND user_id='u_other'`)
	})
	attempt := startDrawingAttempt(t, h, id, "u_viewer")
	done := drawingDone(t)
	for _, refused := range []struct {
		user, path string
		status     int
	}{
		{"u_other", "/api/assignment-attempts/" + attempt + "/drawings/draw-a", http.StatusNotFound},
		{"u_owner", "/api/assignment-attempts/" + attempt + "/drawings/draw-a", http.StatusNotFound},
		{"u_viewer", "/api/assignment-attempts/at_0000000000/drawings/draw-a", http.StatusNotFound},
		{"u_viewer", "/api/assignment-attempts/" + attempt + "..x/drawings/draw-a", http.StatusUnprocessableEntity},
	} {
		expectStatus(t, doReq(t, h, http.MethodPut, refused.path, refused.user, done), refused.status, refused.user+" "+refused.path)
	}
	if keys := bucketKeys(t, mem, "drawings/"); len(keys) != 0 {
		t.Fatalf("refused drawings left %v in the bucket", keys)
	}

	expectStatus(t, doReq(t, h, http.MethodPut, "/api/assignment-attempts/"+attempt+"/drawings/draw-a", "u_viewer", done), http.StatusOK, "the member's Done")
	if keys := bucketKeys(t, mem, "drawings/"+attempt+"/"); len(keys) != 1 {
		t.Fatalf("the member's Done wrote %v, want its image", keys)
	}
	held, err := st.AttemptDrawings(ctx, attempt)
	if err != nil {
		t.Fatal(err)
	}
	board := "/api/drawings/" + held["draw-a"].ID + "/board"
	if rec := doReq(t, h, http.MethodGet, board, "u_viewer", nil); rec.Code != http.StatusOK ||
		strings.TrimSpace(rec.Body.String()) != `{"blocks":{}}` {
		t.Fatalf("the member reads its board = %d %s", rec.Code, rec.Body.String())
	}
	expectStatus(t, doReq(t, h, http.MethodGet, board, "u_other", nil), http.StatusNotFound, "another member's read")
	expectStatus(t, doReq(t, h, http.MethodDelete, "/api/assignment-attempts/"+attempt+"/drawings/draw-a", "u_other", nil), http.StatusNotFound, "another member's delete")
	expectStatus(t, doReq(t, h, http.MethodDelete, "/api/assignment-attempts/"+attempt+"/drawings/draw-a", "u_viewer", nil), http.StatusNoContent, "the member's delete")
}

// TestManualGradingKeepsTheDrawingsPicture (Epo 2026-12-02): marked by hand,
// Done still stores the board and its picture, kept with the attempt; a Done
// without its picture is refused with nothing written.
func TestManualGradingKeepsTheDrawingsPicture(t *testing.T) {
	h, st, _, mem := openGradingAPIWithBlob(t, "full")
	id := drawingAssignment(t, h, "manual")
	attempt := startDrawingAttempt(t, h, id, "u_viewer")
	expectStatus(t, doReq(t, h, http.MethodPut, "/api/assignment-attempts/"+attempt+"/drawings/draw-a", "u_viewer",
		map[string]any{"board": drawingDone(t)["board"]}), http.StatusUnprocessableEntity, "Done without its picture")
	if keys := bucketKeys(t, mem, "drawings/"); len(keys) != 0 {
		t.Fatalf("a Done without its picture wrote %v", keys)
	}
	expectStatus(t, doReq(t, h, http.MethodPut, "/api/assignment-attempts/"+attempt+"/drawings/draw-a", "u_viewer", drawingDone(t)), http.StatusOK, "Done")
	if keys := bucketKeys(t, mem, "drawings/"+attempt+"/"); len(keys) != 1 {
		t.Fatalf("manual grading wrote %v, want its picture", keys)
	}
	held, err := st.AttemptDrawings(context.Background(), attempt)
	if err != nil || held["draw-a"].ImageKey == "" {
		t.Fatalf("stored drawing = %+v, err %v", held["draw-a"], err)
	}
}

// TestRegradeSendsADrawingsKeptPictureAgain (Epo 2026-12-02): AI marking keeps
// an assignment drawing's picture, so Regrade with AI marks it again on it.
func TestRegradeSendsADrawingsKeptPictureAgain(t *testing.T) {
	h, st, _ := openGradingAPI(t, "full")
	id := drawingAssignment(t, h, "ai_approve")
	attempt := startDrawingAttempt(t, h, id, "u_viewer")
	expectStatus(t, doReq(t, h, http.MethodPut, "/api/assignment-attempts/"+attempt+"/drawings/draw-a", "u_viewer", drawingDone(t)), http.StatusOK, "Done")
	before := gradedImages.Load()
	expectStatus(t, doReq(t, h, http.MethodPost, "/api/assignment-attempts/"+attempt+"/submit", "u_viewer", map[string]any{"answers": map[string]any{}}), http.StatusOK, "submit")
	waitForMarks(t, h, attempt, "draw-a")
	expectStatus(t, doReq(t, h, http.MethodPost, "/api/assignments/"+id+"/approve-ai-marks", "u_owner", map[string]any{"questionId": "q1"}), http.StatusOK, "approve")
	expectStatus(t, doReq(t, h, http.MethodPost, "/api/assignment-attempts/"+attempt+"/regrade", "u_owner", map[string]any{"questionId": "q1"}), http.StatusOK, "regrade")
	waitForMarks(t, h, attempt, "draw-a")
	if sent := gradedImages.Load() - before; sent != 2 {
		t.Fatalf("grading calls with the picture = %d, want the marking and the regrade", sent)
	}
	held, err := st.AttemptDrawings(context.Background(), attempt)
	if err != nil || held["draw-a"].ImageKey == "" {
		t.Fatalf("after the regrade the drawing = %+v, err %v", held["draw-a"], err)
	}
}

// TestDrawnSampleOfAnotherMaterialIsNeverSent (security regression, Q693): a
// drawn sample answer naming another material's image is not read for the
// model, and the part stays Not marked; the quiz's own image goes with it.
func TestDrawnSampleOfAnotherMaterialIsNeverSent(t *testing.T) {
	h, st, _, mem := openGradingAPIWithBlob(t, "full")
	ctx := context.Background()
	other := drawingQuiz(t, h, nil)
	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	board, image := "asset_sb_"+suffix, "asset_si_"+suffix
	var png bytes.Buffer
	if err := pngEncode(&png); err != nil {
		t.Fatal(err)
	}
	sampleBoard(t, st, board, other)
	path := "editor-assets/" + image + "/blob"
	if _, _, err := mem.Put(path, bytes.NewReader(png.Bytes())); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Pool().Exec(ctx, `INSERT INTO editor_assets
		(id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ($1,$2,'u_owner','u_owner','sample','image',$3,'image/png',$4,'ready',now())`,
		image, other, path, png.Len()); err != nil {
		t.Fatal(err)
	}
	quiz := drawingQuiz(t, h, map[string]any{"board": board, "image": image})
	check := func() map[string]any {
		t.Helper()
		rec := doReq(t, h, http.MethodPost, "/api/quizzes/"+quiz+"/check", "u_owner", map[string]any{
			"questionId": "q1", "answers": map[string]any{"draw-a": drawingDone(t)},
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("check → %d %s", rec.Code, rec.Body.String())
		}
		var detail struct{ Questions []map[string]any }
		_ = json.Unmarshal(rec.Body.Bytes(), &detail)
		return gradedParts(t, detail.Questions)["draw-a"]
	}
	before := gradedSamples.Load()
	if part := check(); part["pending"] != true {
		t.Fatalf("a part with another material's sample = %+v, want Not marked", part)
	}
	if sent := gradedSamples.Load() - before; sent != 0 {
		t.Fatalf("another material's image went to the model %d times", sent)
	}
	// The same images, the quiz's own: the sample goes and the part marks.
	if _, err := st.Pool().Exec(ctx, `UPDATE editor_assets SET material_id=$1 WHERE id = ANY($2)`, quiz, []string{board, image}); err != nil {
		t.Fatal(err)
	}
	if part := check(); part["pending"] != nil || part["awarded"] != float64(2) {
		t.Fatalf("a part with its own sample = %+v", part)
	}
	if sent := gradedSamples.Load() - before; sent != 1 {
		t.Fatalf("the quiz's own sample went %d times, want once", sent)
	}
}

// TestDrawnSampleTakesAServerDrawnPicture (Epo 2026-12-11): publishing
// redraws a lost drawn sample answer's picture on the server, which may be
// up to DrawnPictureBytes, past Done's DrawingImageBytes: one that size goes
// to the model; one byte over leaves the part Not marked.
func TestDrawnSampleTakesAServerDrawnPicture(t *testing.T) {
	h, st, _, mem := openGradingAPIWithBlob(t, "full")
	ctx := context.Background()
	other := drawingQuiz(t, h, nil)
	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	board, image := "asset_sb_"+suffix, "asset_si_"+suffix
	sampleBoard(t, st, board, other)
	if _, err := st.Pool().Exec(ctx, `INSERT INTO editor_assets
		(id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ($1,$2,'u_owner','u_owner','sample','image',$3,'image/webp',1,'ready',now())`,
		image, other, "editor-assets/"+image+"/blob"); err != nil {
		t.Fatal(err)
	}
	quiz := drawingQuiz(t, h, map[string]any{"board": board, "image": image})
	if _, err := st.Pool().Exec(ctx, `UPDATE editor_assets SET material_id=$1 WHERE id = ANY($2)`, quiz, []string{board, image}); err != nil {
		t.Fatal(err)
	}
	check := func(size int) map[string]any {
		t.Helper()
		if _, _, err := mem.Put("editor-assets/"+image+"/blob", bytes.NewReader(make([]byte, size))); err != nil {
			t.Fatal(err)
		}
		rec := doReq(t, h, http.MethodPost, "/api/quizzes/"+quiz+"/check", "u_owner", map[string]any{
			"questionId": "q1", "answers": map[string]any{"draw-a": drawingDone(t)},
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("check → %d %s", rec.Code, rec.Body.String())
		}
		var detail struct{ Questions []map[string]any }
		_ = json.Unmarshal(rec.Body.Bytes(), &detail)
		return gradedParts(t, detail.Questions)["draw-a"]
	}
	before := gradedSamples.Load()
	if part := check(fieldlimits.DrawnPictureBytes); part["pending"] != nil || part["awarded"] != float64(2) {
		t.Fatalf("a part with a server-drawn sample = %+v", part)
	}
	if sent := gradedSamples.Load() - before; sent != 1 {
		t.Fatalf("the server-drawn sample went %d times, want once", sent)
	}
	if part := check(fieldlimits.DrawnPictureBytes + 1); part["pending"] != true {
		t.Fatalf("a part with a sample past the cap = %+v, want Not marked", part)
	}
}

// fillStorageToLimit puts userID exactly at their storage limit as the gate
// reads it (the counter plus the pending deltas earlier tests left), restoring
// the counter afterwards.
func fillStorageToLimit(t *testing.T, st *store.Store, userID string) store.StorageUsage {
	t.Helper()
	ctx := context.Background()
	usage, err := st.StorageUsage(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	var held int64
	_ = st.Pool().QueryRow(ctx, `SELECT used_bytes FROM user_storage WHERE user_id=$1`, userID).Scan(&held)
	if _, err := st.Pool().Exec(ctx, `INSERT INTO user_storage (user_id, used_bytes) VALUES ($1,$2)
		ON CONFLICT (user_id) DO UPDATE SET used_bytes=EXCLUDED.used_bytes`,
		userID, held+usage.LimitBytes-usage.UsedBytes); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = st.Pool().Exec(context.Background(), `UPDATE user_storage SET used_bytes=$1 WHERE user_id=$2`, held, userID)
	})
	return usage
}

// TestAssignmentDrawingSavesPastStorage (Epo 2026-11-08, superseding Q693's
// refusal): storage never blocks an assignment, so a member at their limit saves
// a drawing all the same, charged to no one (Epo 2026-11-25).
func TestAssignmentDrawingSavesPastStorage(t *testing.T) {
	h, st, _, _ := openGradingAPIWithBlob(t, "full")
	ctx := context.Background()
	id := drawingAssignment(t, h, "ai_approve")
	attempt := startDrawingAttempt(t, h, id, "u_viewer")
	usage := fillStorageToLimit(t, st, "u_viewer")
	expectStatus(t, doReq(t, h, http.MethodPut, "/api/assignment-attempts/"+attempt+"/drawings/draw-a", "u_viewer", drawingDone(t)), http.StatusOK, "Done at the limit")
	after, err := st.StorageUsage(ctx, "u_viewer")
	if err != nil {
		t.Fatal(err)
	}
	if after.UsedBytes != usage.LimitBytes {
		t.Fatalf("used %d after saving, want the limit %d unchanged", after.UsedBytes, usage.LimitBytes)
	}
}

// TestPracticeDrawingCheckOverStorageCallsNoModel (Epo 2026-11-07, Q694): a
// practice check of a drawing past the learner's storage is refused with the
// storage message before any marking is paid for.
func TestPracticeDrawingCheckOverStorageCallsNoModel(t *testing.T) {
	h, st, calls := openGradingAPI(t, "full")
	quiz := drawingQuiz(t, h, nil)
	fillStorageToLimit(t, st, "u_owner")
	before := calls.Load()
	rec := doReq(t, h, http.MethodPost, "/api/quizzes/"+quiz+"/check", "u_owner", map[string]any{
		"questionId": "q1", "answers": map[string]any{"draw-a": drawingDone(t)},
	})
	if rec.Code != http.StatusForbidden || errorCode(t, rec) != "storage_quota_exceeded" {
		t.Fatalf("check past storage → %d %s", rec.Code, rec.Body.String())
	}
	if made := calls.Load() - before; made != 0 {
		t.Fatalf("%d model calls before the storage refusal", made)
	}
}

// TestPracticeDrawingIsLoggedAsAIMarked: a drawing the model marked on a
// practice check logs the AI as its grader.
func TestPracticeDrawingIsLoggedAsAIMarked(t *testing.T) {
	h, st, _ := openGradingAPI(t, "full")
	quiz := drawingQuiz(t, h, nil)
	rec := doReq(t, h, http.MethodPost, "/api/quizzes/"+quiz+"/check", "u_owner", map[string]any{
		"questionId": "q1", "answers": map[string]any{"draw-a": drawingDone(t)},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("check → %d %s", rec.Code, rec.Body.String())
	}
	var grader string
	if err := st.Pool().QueryRow(context.Background(), `SELECT grader FROM answer_events
		WHERE material_id=$1 AND part_id='draw-a' ORDER BY created_at DESC LIMIT 1`, quiz).Scan(&grader); err != nil {
		t.Fatal(err)
	}
	if grader != "ai" {
		t.Fatalf("grader = %q, want ai", grader)
	}
}

// TestASharedCanvasIsMarkedPerPartOnOneDrawing (Epo 2026-11-23): parts
// answering in the stem's canvas send one drawing, under the first of them;
// each is graded with its image, and it is stored once, its picture kept
// (Epo 2026-12-10). A drawing sent under the other is refused.
func TestASharedCanvasIsMarkedPerPartOnOneDrawing(t *testing.T) {
	h, st, _ := openGradingAPI(t, "full")
	shared := func(id, text string) map[string]any {
		return map[string]any{"id": id, "blocks": []any{map[string]any{"type": "text", "text": text}},
			"answer": map[string]any{"type": "canvas", "shared": true}, "marks": 1,
			"markscheme": []any{map[string]any{"text": text, "marks": 1}}, "solution": []any{}}
	}
	rec := doReq(t, h, http.MethodPost, "/api/quizzes", "u_owner", map[string]any{
		"name": "Shared canvas", "privacy": "private",
		"questions": []any{map[string]any{
			"id": "q1", "layout": "paper", "labels": "letters",
			"stem":  []any{map[string]any{"type": "text", "text": "A Punnett square."}, map[string]any{"type": "canvas"}},
			"parts": []any{shared("s1", "Fill in the boxes."), shared("s2", "Write the ratio.")},
		}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create quiz → %d %s", rec.Code, rec.Body.String())
	}
	var quiz struct{ ID string }
	_ = json.Unmarshal(rec.Body.Bytes(), &quiz)
	t.Cleanup(func() { doReq(t, h, http.MethodDelete, "/api/quizzes/"+quiz.ID, "u_owner", nil) })
	check := func(part string) *httptest.ResponseRecorder {
		return doReq(t, h, http.MethodPost, "/api/quizzes/"+quiz.ID+"/check", "u_owner", map[string]any{
			"questionId": "q1", "answers": map[string]any{part: drawingDone(t)},
		})
	}
	expectStatus(t, check("s2"), http.StatusUnprocessableEntity, "a drawing under the second sharing part")
	before := gradedImages.Load()
	rec = check("s1")
	if rec.Code != http.StatusOK {
		t.Fatalf("check → %d %s", rec.Code, rec.Body.String())
	}
	var detail struct {
		ID        string
		Answers   map[string]any
		Questions []map[string]any
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &detail)
	parts := gradedParts(t, detail.Questions)
	if parts["s1"]["awarded"] != float64(1) || parts["s2"]["awarded"] != float64(1) {
		t.Fatalf("graded = %+v", parts)
	}
	if sent := gradedImages.Load() - before; sent != 2 {
		t.Fatalf("grading calls with the drawing = %d, want 2", sent)
	}
	held, err := st.AttemptDrawings(context.Background(), detail.ID)
	if err != nil || len(held) != 1 || held["s1"].ImageKey == "" {
		t.Fatalf("stored drawings = %+v, err %v", held, err)
	}
	// Kept as the compact text it was checked as (Postgres json).
	if board, err := st.DrawingBoard(context.Background(), held["s1"].ID); err != nil || string(board) != `{"blocks":{}}` {
		t.Fatalf("stored board = %s, err %v", board, err)
	}
	if _, named := detail.Answers["s2"]; named {
		t.Fatalf("answers = %v", detail.Answers)
	}
}

// TestASharedCanvasIsMarkedInOneCallOnOneImage (Epo 2026-11-23): an
// assignment's parts answering in the stem's canvas go to one marking call,
// each with the one drawing's image, byte for byte, which the pipeline then
// sends once; the canvas they answer in is no figure of theirs. The picture
// stays with the attempt once both are marked (Epo 2026-12-02).
func TestASharedCanvasIsMarkedInOneCallOnOneImage(t *testing.T) {
	h, st, _ := openGradingAPI(t, "full")
	classForTest(t)
	shared := func(id, text string) map[string]any {
		return map[string]any{"id": id, "blocks": []any{map[string]any{"type": "text", "text": text}},
			"answer": map[string]any{"type": "canvas", "shared": true}, "marks": 1,
			"markscheme": []any{map[string]any{"text": text, "marks": 1}}, "solution": []any{}}
	}
	assignment, _ := makeGradedQuiz(t, h, "u_owner", []any{map[string]any{
		"id": "q1", "layout": "paper", "labels": "letters",
		"stem":  []any{map[string]any{"type": "text", "text": "A Punnett square."}, map[string]any{"type": "canvas"}},
		"parts": []any{shared("s1", "Fill in the boxes."), shared("s2", "Write the ratio.")},
	}}, gradedQuizForm("Shared canvas", "ai_approve"))
	attempt := startDrawingAttempt(t, h, assignment, "u_viewer")
	expectStatus(t, doReq(t, h, http.MethodPut, "/api/assignment-attempts/"+attempt+"/drawings/s1", "u_viewer", drawingDone(t)), http.StatusOK, "Done")
	gradedBatches.Lock()
	before := len(gradedBatches.calls)
	gradedBatches.Unlock()
	rec := doReq(t, h, http.MethodPost, "/api/assignment-attempts/"+attempt+"/submit", "u_viewer", map[string]any{"answers": map[string]any{}})
	if rec.Code != http.StatusOK {
		t.Fatalf("submit: status = %d body=%s", rec.Code, rec.Body.String())
	}
	waitForMarks(t, h, attempt, "s1", "s2")
	gradedBatches.Lock()
	calls := gradedBatches.calls[before:]
	gradedBatches.Unlock()
	if len(calls) != 1 || len(calls[0]) != 2 {
		t.Fatalf("marking calls = %d, want one of both parts", len(calls))
	}
	a, b := calls[0][0], calls[0][1]
	if a.Image == "" || a.Image != b.Image || len(a.Figures)+len(b.Figures) != 0 {
		t.Fatalf("parts sent %d and %d image bytes, %d and %d figures", len(a.Image), len(b.Image), len(a.Figures), len(b.Figures))
	}
	if strings.Contains(a.Question, "[Figure") || strings.Contains(b.Question, "[Figure") {
		t.Fatalf("the answer canvas is a figure: %q / %q", a.Question, b.Question)
	}
	held, err := st.AttemptDrawings(context.Background(), attempt)
	if err != nil || held["s1"].ImageKey == "" {
		t.Fatalf("after marking the drawing = %+v, err %v", held["s1"], err)
	}
}

// TestAnUnreadableKeptImageLeavesThePartNotMarked: Check again over a drawing
// whose kept image can't be read leaves that part Not marked rather than failing
// the check.
func TestAnUnreadableKeptImageLeavesThePartNotMarked(t *testing.T) {
	h, st, _, mem := openGradingAPIWithBlob(t, "fail-once")
	quiz := drawingQuiz(t, h, nil)
	check := func(attempt string) (int, map[string]any, string) {
		t.Helper()
		rec := doReq(t, h, http.MethodPost, "/api/quizzes/"+quiz+"/check", "u_owner", map[string]any{
			"questionId": "q1", "answers": map[string]any{"draw-a": drawingDone(t)}, "attemptId": attempt,
		})
		var detail struct {
			ID        string
			Questions []map[string]any
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &detail)
		return rec.Code, gradedParts(t, detail.Questions)["draw-a"], detail.ID
	}
	code, part, attempt := check("")
	if code != http.StatusOK || part["pending"] != true {
		t.Fatalf("first check → %d %+v", code, part)
	}
	held, err := st.AttemptDrawings(context.Background(), attempt)
	if err != nil || held["draw-a"].ImageKey == "" {
		t.Fatalf("no kept image: %+v, err %v", held, err)
	}
	if err := mem.Delete(context.Background(), held["draw-a"].ImageKey); err != nil {
		t.Fatal(err)
	}
	before := gradedImages.Load()
	code, part, _ = check(attempt)
	if code != http.StatusOK || part["pending"] != true {
		t.Fatalf("check again over an unreadable image → %d %+v", code, part)
	}
	if sent := gradedImages.Load() - before; sent != 0 {
		t.Fatalf("%d grading calls without an image to send", sent)
	}
}

// TestABoardsPicturesAreStoredWithItAndReadByItsLinks (Epo 2026-11-09): the
// pictures pasted on an answer board go up with it at Done and at Check, are
// stored beside the board, and come back as links under the ids their image
// blocks name; too many, or one that is no image, is refused with nothing
// written.
func TestABoardsPicturesAreStoredWithItAndReadByItsLinks(t *testing.T) {
	h, st, _, mem := openGradingAPIWithBlob(t, "full")
	ctx := context.Background()
	attempt := startDrawingAttempt(t, h, drawingAssignment(t, h, "ai_approve"), "u_viewer")
	path := "/api/assignment-attempts/" + attempt + "/drawings/draw-a"
	done := drawingDone(t)
	picture := func(id string) map[string]any {
		return map[string]any{"sourceId": id, "data": done["image"]}
	}
	with := func(pictures ...map[string]any) map[string]any {
		return map[string]any{"board": done["board"], "image": done["image"], "pictures": pictures}
	}
	many := make([]map[string]any, 17)
	for i := range many {
		many[i] = picture("hash" + string(rune('a'+i)))
	}
	expectStatus(t, doReq(t, h, http.MethodPut, path, "u_viewer", with(many...)), http.StatusUnprocessableEntity, "seventeen pictures")
	expectStatus(t, doReq(t, h, http.MethodPut, path, "u_viewer", with(map[string]any{
		"sourceId": "hashA", "data": base64.StdEncoding.EncodeToString([]byte("not an image")),
	})), http.StatusBadRequest, "a picture that is no image")
	if keys := bucketKeys(t, mem, "drawings/"); len(keys) != 0 {
		t.Fatalf("refused pictures left %v in the bucket", keys)
	}

	rec := doReq(t, h, http.MethodPut, path, "u_viewer", with(picture("hashA"), picture("hashB")))
	expectStatus(t, rec, http.StatusOK, "Done with two pictures")
	var saved struct{ ID string }
	_ = json.Unmarshal(rec.Body.Bytes(), &saved)
	if keys := bucketKeys(t, mem, "drawings/"+attempt+"/"); len(keys) != 3 {
		t.Fatalf("Done wrote %v, want an image and two pictures", keys)
	}
	read := doReq(t, h, http.MethodGet, "/api/drawings/"+saved.ID, "u_viewer", nil)
	expectStatus(t, read, http.StatusOK, "the drawer's read")
	var drawing struct {
		ImageURL string
		Pictures []struct{ SourceID, URL string }
	}
	_ = json.Unmarshal(read.Body.Bytes(), &drawing)
	if len(drawing.Pictures) != 2 || drawing.Pictures[0].SourceID != "hashA" || drawing.Pictures[0].URL == "" {
		t.Fatalf("the drawing's pictures = %+v", drawing.Pictures)
	}
	// Its own picture too, which its thumbnails show (Epo 2026-12-10).
	if drawing.ImageURL == "" {
		t.Fatal("the drawing's read gave no picture link")
	}

	// A practice check keeps them with the attempt it makes.
	quiz := drawingQuiz(t, h, nil)
	check := doReq(t, h, http.MethodPost, "/api/quizzes/"+quiz+"/check", "u_owner", map[string]any{
		"questionId": "q1", "answers": map[string]any{"draw-a": with(picture("hashA"))},
	})
	expectStatus(t, check, http.StatusOK, "a check with a picture")
	var kept int
	if err := st.Pool().QueryRow(ctx, `SELECT count(*) FROM drawing_pictures p JOIN drawings d ON d.id=p.drawing_id
		JOIN attempts t ON t.id=d.attempt_id WHERE t.material_id=$1 AND d.user_id='u_owner'`, quiz).Scan(&kept); err != nil || kept != 1 {
		t.Fatalf("the check kept %d pictures, err %v", kept, err)
	}
}

// TestADrawingOpensOnlyItsQuizsPictures: a question's canvas names its pictures
// by asset id in JSON its author writes, so a drawing links only those of the
// quiz it answers, never another account's by an id its author remembered, nor
// a board of its own.
func TestADrawingOpensOnlyItsQuizsPictures(t *testing.T) {
	h, st, _ := openGradingAPI(t, "full")
	ctx := context.Background()
	picture := func(id, quiz, user, purpose string) {
		t.Helper()
		if _, err := st.Pool().Exec(ctx, `INSERT INTO editor_assets
			(id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at, board)
			VALUES ($1,$2,$3,$3,'picture',$4::text,CASE WHEN $4='board' THEN '' ELSE 'editor-assets/'||$1||'/blob' END,
				'image/webp',1,'ready',now(),CASE WHEN $4='board' THEN '{}'::json END)`, id, quiz, user, purpose); err != nil {
			t.Fatal(err)
		}
	}
	stamp := fmt.Sprint(time.Now().UnixNano())
	private, own, board := "asset_private_"+stamp, "asset_own_"+stamp, "asset_board_"+stamp
	question := drawingQuestion(nil)
	question["parts"].([]any)[0].(map[string]any)["blocks"].([]any)[1] = map[string]any{"type": "canvas", "board": "c_board",
		"image": "c_image", "pictures": map[string]any{"mine": own, "theirs": private, "board": board}}
	create := map[string]any{"name": "Drawn " + stamp, "privacy": "private", "questions": []any{question}}
	rec := doReq(t, h, http.MethodPost, "/api/quizzes", "u_viewer", create)
	expectStatus(t, rec, http.StatusCreated, "create")
	var quiz struct{ ID string }
	_ = json.Unmarshal(rec.Body.Bytes(), &quiz)
	t.Cleanup(func() { doReq(t, h, http.MethodDelete, "/api/quizzes/"+quiz.ID, "u_viewer", nil) })
	// The ids name nothing when the quiz is made: once the other account's
	// picture exists, a new quiz naming it is refused (Epo 2026-12-23).
	picture(private, drawingQuiz(t, h, nil), "u_owner", "image")
	expectStatus(t, doReq(t, h, http.MethodPost, "/api/quizzes", "u_viewer", create), http.StatusUnprocessableEntity, "create with another quiz's picture")
	picture(own, quiz.ID, "u_viewer", "image")
	picture(board, quiz.ID, "u_viewer", "board")
	expectStatus(t, doReq(t, h, http.MethodPost, "/api/quizzes/"+quiz.ID+"/check", "u_viewer", map[string]any{
		"questionId": "q1", "answers": map[string]any{"draw-a": drawingDone(t)}}), http.StatusOK, "check")
	var drawing string
	if err := st.Pool().QueryRow(ctx, `SELECT d.id FROM drawings d JOIN attempts t ON t.id=d.attempt_id WHERE t.material_id=$1`, quiz.ID).Scan(&drawing); err != nil {
		t.Fatal(err)
	}
	read := doReq(t, h, http.MethodGet, "/api/drawings/"+drawing, "u_viewer", nil)
	expectStatus(t, read, http.StatusOK, "read")
	var body struct{ Pictures []struct{ SourceID string } }
	_ = json.Unmarshal(read.Body.Bytes(), &body)
	if len(body.Pictures) != 1 || body.Pictures[0].SourceID != "mine" {
		t.Fatalf("the drawing's pictures = %s", read.Body.String())
	}
}
