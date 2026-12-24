package store

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

// drawer stands in for boardpictures.Pictures: it records what it is handed
// and answers err.
type drawer struct {
	handed [][]map[string]any
	owns   func(int, EditorAsset) bool
	err    error
	// lost is answered as the lost canvases when a publish may queue them.
	lost    []LostCanvas
	onCheck func()
}

func (d *drawer) DrawMissing(_ context.Context, qs []map[string]any, owns func(int, EditorAsset) bool, queueAt int) ([]LostCanvas, error) {
	d.handed, d.owns = append(d.handed, qs), owns
	if d.onCheck != nil {
		d.onCheck()
	}
	if queueAt > 0 && len(d.lost) >= queueAt {
		return d.lost, nil
	}
	return nil, d.err
}

// Publishing hands the questions it freezes to the canvas picture drawer
// first (Epo 2026-12-10, P7), only when one holds a drawn canvas, with the
// assignment's quiz as the owner of the rows it may draw: a lost picture it
// could not draw again fails the publish and the assignment stays a draft;
// once the pictures are drawn it publishes.
func TestPublishingDrawsCanvasPicturesFirst(t *testing.T) {
	f := newAssignmentFixture(t, "canvas-publish")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	form := f.form(t, now.Add(time.Hour))
	form.Draft, form.Questions = true, nil
	draft, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	lost := &CanvasPictureFailed{Question: 1, Step: PictureStepStore, Cause: errors.New("bucket down")}
	d := &drawer{err: lost}
	f.s.ConfigureCanvasPictures(d)
	drawn := frozenFixture(t)
	stem, _ := drawn[0]["stem"].([]any)
	drawn[0]["stem"] = append(stem, map[string]any{"type": "canvas", "board": "asset_board", "image": "asset_image"})
	if _, err := f.s.PublishAssignment(ctx, f.user, draft.ID, f.snapshot(drawn), now); !errors.Is(err, lost) {
		t.Fatalf("lost picture: %v", err)
	}
	if got, err := f.s.GetAssignment(ctx, f.user, draft.ID, now); err != nil || !got.Draft || len(d.handed) != 1 {
		t.Fatalf("after the refusal %+v, err %v, handed %d", got, err, len(d.handed))
	}
	if !d.owns(0, EditorAsset{MaterialID: form.QuizID}) || d.owns(0, EditorAsset{MaterialID: "mat_other"}) {
		t.Fatal("the drawer may draw rows other than the quiz's")
	}
	// Without a drawn canvas the drawer is not asked.
	d.err = nil
	if _, err := f.s.PublishAssignment(ctx, f.user, draft.ID, f.snapshot(frozenFixture(t)), now); err != nil || len(d.handed) != 1 {
		t.Fatalf("publish: %v, handed %d", err, len(d.handed))
	}
}

// A graded quiz made with new content draws nothing first: a drawn canvas is
// its quiz's own assets, which a new quiz has none of, so a canvas naming
// another account's board and a pending upload's picture reaches no drawer
// (which would read the board and write the upload's key); the graded quiz is
// made with them named, shown as missing (Epo 2026-12-10). Fails if the
// drawer is handed them.
func TestCreatingAGradedQuizDrawsNothingFirst(t *testing.T) {
	f := newAssignmentFixture(t, "canvas-create")
	ctx := context.Background()
	now := time.Now().UTC()
	d := &drawer{}
	f.s.ConfigureCanvasPictures(d)
	outsider := newBlobTestUser(t, f.s, "canvas-create-outsider")
	ws, err := f.s.CreateWorkspace(ctx, outsider, WorkspaceCreate{Name: "Theirs", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	theirs, err := f.s.CreateQuiz(ctx, Quiz{UserID: outsider, Name: "Theirs", WorkspaceID: ws.ID, WorkspaceName: ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	pending := uid("asset")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO editor_assets
		(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status)
		VALUES ($1,$2,$3,$4,$4,'canvas.webp','image',$5,'image/webp',10,'pending')`,
		pending, f.ws.ID, f.quiz.ID, f.user, "editor-assets/"+pending+"/"+uid("blob")+".webp"); err != nil {
		t.Fatal(err)
	}
	canvas := map[string]any{"type": "canvas", "board": readyAsset(t, f.s, theirs.ID, outsider, "board"), "image": pending}
	raw, err := json.Marshal([]any{bankQuestion(t, "q1", "Draw it", canvas)})
	if err != nil {
		t.Fatal(err)
	}
	content, err := materialdoc.QuizDocument(raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.editor, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: MaterialQuiz, Title: "Drawn", Content: content, Hidden: true, GradedQuiz: gradedForm(now.Add(time.Hour))}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.CreateMaterialDraft(ctx, MaterialDraft{ActorUserID: f.editor, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: MaterialQuiz, Title: "Drawn too", Questions: raw, Hidden: true, GradedQuiz: gradedForm(now.Add(time.Hour))}); err != nil {
		t.Fatal(err)
	}
	if len(d.handed) != 0 {
		t.Fatalf("handed %v", d.handed)
	}
}

// A graded quiz made from a bank's questions or a copy of a quiz whose lost
// canvas picture could not be drawn again fails saying nothing was made (Epo
// 2026-12-12); publishing says nothing was published.
func TestCopiesFailWhenALostPictureIsNotRedrawn(t *testing.T) {
	f := newAssignmentFixture(t, "canvas-copy-drawing")
	ctx := context.Background()
	now := time.Now().UTC()
	f.s.ConfigureCanvasPictures(&drawer{err: &CanvasPictureFailed{Question: 1, Step: PictureStepDraw}})
	const want = "the picture of question 1's canvas is lost and could not be drawn again: the drawing failed; nothing was made"
	drawn := bankQuestion(t, "q1", "Draw it", map[string]any{"type": "canvas", "board": "asset_board", "image": "asset_image"})

	_, _, err := f.s.CopyQuizToGradedQuiz(ctx, QuizCopy{ActorID: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		SourceID: f.quiz.ID, Questions: []map[string]any{drawn}, Title: "Copied", Form: *gradedForm(now.Add(time.Hour))}, now)
	if err == nil || err.Error() != want {
		t.Fatalf("graded copy: %v", err)
	}

	bank, err := f.s.CreateItemBank(ctx, f.user, "Drawn", "", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	item, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q1", "Draw it"), nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(drawn)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE item_bank_questions SET question=$2::jsonb WHERE id=$1`, item.ID, raw); err != nil {
		t.Fatal(err)
	}
	_, _, err = f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: f.user, BankID: bank.ID, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: []string{item.ID}, Title: "From the bank",
		GradedQuiz: gradedForm(now.Add(time.Hour)), Hidden: true})
	if err == nil || err.Error() != want {
		t.Fatalf("from the bank: %v", err)
	}
	var made int
	if err := f.s.pool.QueryRow(ctx, `SELECT count(*) FROM materials WHERE workspace_id=$1 AND title IN ('Copied', 'From the bank')`,
		f.ws.ID).Scan(&made); err != nil || made != 0 {
		t.Fatalf("made %d, err %v", made, err)
	}
}
