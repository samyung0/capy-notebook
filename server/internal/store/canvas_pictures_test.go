package store

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strconv"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

// picture is a ready image of the material, a picture on its canvas's board.
func picture(t *testing.T, s *Store, materialID, userID, contentType string, size int) string {
	t.Helper()
	id := uid("asset")
	if _, err := s.pool.Exec(context.Background(), `INSERT INTO editor_assets
		(id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ($1,$2,$3,$3,'picture','image',$4,$5,$6,'ready',now())`,
		id, materialID, userID, "editor-assets/picture/"+uid("blob"), contentType, size); err != nil {
		t.Fatal(err)
	}
	return id
}

// Pictures on a question's canvas (Epo 2026-12-10, P8) are kept with the
// question as its board is: a quiz's save checks each one's row (its own
// image, within a canvas picture's bytes, a PNG, JPEG, GIF or WebP) and keeps
// it; a copy into a bank question and back into a quiz makes each a new row
// over the same object, charged to the copier, the ids on the board kept.
func TestQuestionCanvasPicturesAreCheckedKeptAndCopied(t *testing.T) {
	f := newStudyFixture(t, "canvas-pictures")
	ctx := context.Background()
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Forces", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	other, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Other", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	board, image := readyAsset(t, f.s, quiz.ID, f.user, "board"), readyAsset(t, f.s, quiz.ID, f.user, "image")
	own := picture(t, f.s, quiz.ID, f.user, "image/gif", 1<<20)
	// Each canvas gets its own budget, even if it reuses an earlier asset.
	full := slices.Repeat([]string{own}, 10)
	owns := func(a EditorAsset) bool { return a.MaterialID == quiz.ID }
	if err := checkCanvasPicturesTx(ctx, f.s.pool, [][]string{full, full}, owns); err != nil {
		t.Fatal(err)
	}
	if err := checkCanvasPicturesTx(ctx, f.s.pool, [][]string{append(full, own)}, owns); !errors.Is(err, ErrCanvasPicture) {
		t.Fatalf("oversize canvas: %v", err)
	}
	canvas := func(picture string) map[string]any {
		return map[string]any{"type": "canvas", "board": board, "image": image,
			"pictures": map[string]any{"hash_1": picture}}
	}
	save := func(picture string) error {
		raw, err := json.Marshal([]any{bankQuestion(t, "q1", "Draw it", canvas(picture))})
		if err != nil {
			t.Fatal(err)
		}
		content, err := materialdoc.QuizDocument(raw, nil)
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.s.UpdateMaterial(ctx, quiz.ID, MaterialPatch{Content: &content, UpdatedBy: f.user})
		return err
	}
	for name, refused := range map[string]string{
		"over a canvas picture's bytes": picture(t, f.s, quiz.ID, f.user, "image/png", 1<<20+1),
		"not a board's type":            picture(t, f.s, quiz.ID, f.user, "image/svg+xml", 100),
		"another quiz's":                picture(t, f.s, other.ID, f.user, "image/png", 100),
	} {
		if err := save(refused); !errors.Is(err, ErrCanvasPicture) {
			t.Fatalf("%s: err %v", name, err)
		}
	}
	// A new quiz is refused as a save is (Epo 2026-12-23, LF-L3): it holds no
	// picture yet. One with no row stays, to show as missing.
	create := func(picture string) error {
		raw, err := json.Marshal([]any{bankQuestion(t, "q1", "Draw it", canvas(picture))})
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "New", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
			Questions: raw, Privacy: PrivacyPrivate})
		return err
	}
	if err := create(own); !errors.Is(err, ErrCanvasPicture) {
		t.Fatalf("a new quiz naming another's picture: %v", err)
	}
	if err := create("asset_gone"); err != nil {
		t.Fatal(err)
	}
	if err := save(own); err != nil {
		t.Fatal(err)
	}
	if asset, err := f.s.GetEditorAsset(ctx, own); err != nil || asset.Trashed {
		t.Fatalf("the quiz's picture = %+v, err %v", asset, err)
	}

	// Into a bank question: a new row over the same object, charged to the
	// copier, the board's id kept.
	item, err := f.s.CreateItemBankQuestion(ctx, f.user, defaultBank(t, f.s, f.user),
		bankQuestion(t, "q1", "Draw it", canvas(own)), nil)
	if err != nil {
		t.Fatal(err)
	}
	banked := item.Question["stem"].([]any)[0].(map[string]any)["pictures"].(map[string]any)["hash_1"].(string)
	source, err := f.s.GetEditorAsset(ctx, own)
	if err != nil {
		t.Fatal(err)
	}
	copied, err := f.s.GetEditorAsset(ctx, banked)
	if err != nil || banked == own || copied.BankQuestionID != item.ID || copied.UserID != f.user ||
		copied.ObjectPath != source.ObjectPath {
		t.Fatalf("bank copy %s = %+v, err %v", banked, copied, err)
	}

	// Back into a quiz: the quiz's own, over the same object.
	made, _, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: f.user, BankID: defaultBank(t, f.s, f.user),
		WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name, QuestionIDs: []string{item.ID}, Title: "From the bank"})
	if err != nil {
		t.Fatal(err)
	}
	stored, err := f.s.GetQuiz(ctx, made.ID)
	if err != nil {
		t.Fatal(err)
	}
	var qs []map[string]any
	if err := json.Unmarshal(stored.Questions, &qs); err != nil {
		t.Fatal(err)
	}
	quizzed := qs[0]["stem"].([]any)[0].(map[string]any)["pictures"].(map[string]any)["hash_1"].(string)
	again, err := f.s.GetEditorAsset(ctx, quizzed)
	if err != nil || quizzed == banked || again.MaterialID != made.ID || again.ObjectPath != source.ObjectPath {
		t.Fatalf("quiz copy %s = %+v, err %v", quizzed, again, err)
	}
}

// A drawing's board points to its question canvas's pictures (Epo
// 2026-12-10, "im fine with pointing to teachers photos"): read from the
// attempt's question, each by its id on the board with its object, while one
// whose asset is gone is left out for the board to show as missing.
func TestADrawingPointsToItsQuestionsPictures(t *testing.T) {
	f := newStudyFixture(t, "drawing-question-pictures")
	ctx := context.Background()
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Forces", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	shown := picture(t, f.s, quiz.ID, f.user, "image/png", 100)
	question := bankQuestion(t, "q1", "Draw it", map[string]any{"type": "canvas", "board": "c_board", "image": "c_image",
		"pictures": map[string]any{"hash_shown": shown, "hash_gone": "asset_gone"}})
	question["parts"].([]any)[0].(map[string]any)["answer"] = map[string]any{"type": "canvas", "shared": true}
	qs := []map[string]any{question}
	files := map[string]int64{}
	for i := range 10 {
		files[strconv.Itoa(i)] = 1 << 20
	}
	files["0"] -= 100
	if err := f.s.CheckDrawingPictures(ctx, quiz.ID, qs, "p1", files); err != nil {
		t.Fatal(err)
	}
	files["0"]++
	if err := f.s.CheckDrawingPictures(ctx, quiz.ID, qs, "p1", files); err == nil || err.Error() != boardcatalog.PicturesTooLarge() {
		t.Fatalf("answer one byte over with its question: %v", err)
	}
	// Another item's picture, which the drawing never shows, takes a slot and
	// no bytes (Epo 2026-12-23, LF-L2).
	if err := f.s.CheckDrawingPictures(ctx, "mat_other", qs, "p1", files); err != nil {
		t.Fatalf("a picture not the quiz's counts: %v", err)
	}
	raw, err := json.Marshal(qs)
	if err != nil {
		t.Fatal(err)
	}
	attempt := uid("att")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO attempts (id, user_id, material_id, kind, correct, total, pct, questions)
		VALUES ($1,$2,$3,'quiz',0,2,0,$4)`, attempt, f.user, quiz.ID, raw); err != nil {
		t.Fatal(err)
	}
	got, err := f.s.DrawingQuestionPictures(ctx, Drawing{AttemptID: attempt, PartID: "p1"})
	if err != nil {
		t.Fatal(err)
	}
	asset, err := f.s.GetEditorAsset(ctx, shown)
	if err != nil {
		t.Fatal(err)
	}
	want := []DrawingPicture{{SourceID: "hash_shown", Object: DrawingObject{Key: asset.ObjectPath, Bytes: 100, Type: "image/png"}}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("pictures = %+v", got)
	}
}
