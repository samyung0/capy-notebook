package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/questions"
)

func filmBlock(id string) map[string]any { return map[string]any{"type": "film", "fileId": id} }

// landThumbnails records copies' thumbnails as the routes do once copied.
func landThumbnails(t *testing.T, s *Store, copies []ThumbnailCopy) {
	t.Helper()
	for _, c := range copies {
		if err := s.SetCloneThumbnail(context.Background(), c); err != nil {
			t.Fatal(err)
		}
	}
}

func bankFilmOf(t *testing.T, s *Store, questionID string) []filmCopyRow {
	t.Helper()
	return filmCopyRows(t, s, "bank_question_id=$1", questionID)
}

// A bank question's film is its own file on the same stored film (Epo
// 2026-12-22, "Copy owned by the question"): copied once from one the caller
// reads, charged to them, kept by an edit that still names it and deleted with
// its charge by one that does not, or with the question. A film the caller
// cannot read, hidden ones included, is left out and answered. As a file it
// does not exist (TestBankFilmIsNoFile), and it opens for whoever reads the
// bank.
func TestBankQuestionFilms(t *testing.T) {
	f := newStudyFixture(t, "bank-films")
	ctx := context.Background()
	reader := newBlobTestUser(t, f.s, "bank-films-reader")
	stranger := newBlobTestUser(t, f.s, "bank-films-stranger")
	itemCloneMember(t, f.s, f.ws.ID, reader, "viewer")
	film := filmCopyFilm(t, f.s, f.ws.ID, f.user, "wave.cmv", 1000, false)
	hidden := filmCopyFilm(t, f.s, f.ws.ID, f.user, "answer.cmv", 10, true)
	loose := filmCopyFilm(t, f.s, "", f.user, "loose.cmv", 100, false)
	bank := defaultBank(t, f.s, f.user)
	before := filmCopyUsed(t, f.s, f.user)

	saved, err := f.s.CreateItemBankQuestion(ctx, f.user, bank, bankQuestion(t, "q1", "Watch", filmBlock(film), filmBlock(loose), filmBlock(film)), nil)
	if err != nil || len(saved.Dropped) != 0 || len(saved.Thumbnails) != 2 {
		t.Fatalf("saved = %+v, err %v", saved, err)
	}
	own := bankFilmOf(t, f.s, saved.ID)
	if len(own) != 2 || own[0].workspaceID != "" || own[0].payer != f.user || own[0].blob == own[1].blob ||
		!slices.Contains([]string{"films/" + film, "films/" + loose}, own[0].blob) {
		t.Fatalf("own films = %+v", own)
	}
	linked := questionFilmIDs(saved.Question)
	if len(linked) != 2 || slices.Contains(linked, film) || slices.Contains(linked, loose) {
		t.Fatalf("links = %v", linked)
	}
	if used := filmCopyUsed(t, f.s, f.user); used != before+1100 {
		t.Fatalf("used %d, was %d", used, before)
	}
	wave := linked[0]

	if role, err := f.s.FileReadRole(ctx, f.user, wave); err != nil || role != RoleViewer {
		t.Fatalf("its owner reads as %q, err %v", role, err)
	}
	if _, err := f.s.FileReadRole(ctx, stranger, wave); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a stranger reads = %v", err)
	}

	// The edit keeps the first film's file, also for the same film picked
	// again (Epo 2026-12-23, "Charge a film once"), and lets the other go.
	edited, err := f.s.UpdateItemBankQuestion(ctx, f.user, bank, saved.ID,
		bankQuestion(t, saved.ID, "Watch again", filmBlock(film), filmBlock(wave)), nil)
	if err != nil || len(edited.Dropped) != 0 || !slices.Equal(questionFilmIDs(edited.Question), []string{wave}) {
		t.Fatalf("edited = %+v, err %v", edited, err)
	}
	if own := bankFilmOf(t, f.s, saved.ID); len(own) != 1 || own[0].id != wave || filmCopyUsed(t, f.s, f.user) != before+1000 {
		t.Fatalf("after the edit = %+v", own)
	}

	// A viewer's bank takes the film they see and leaves the hidden one out.
	theirs, err := f.s.CreateItemBankQuestion(ctx, reader, defaultBank(t, f.s, reader),
		bankQuestion(t, "q1", "Mine", filmBlock(film), filmBlock(hidden), filmBlock(loose), filmBlock("f_gone")), nil)
	if err != nil || !slices.Equal(theirs.Dropped, []DroppedAsset{
		{QuestionID: theirs.ID, AssetID: hidden}, {QuestionID: theirs.ID, AssetID: loose}, {QuestionID: theirs.ID, AssetID: "f_gone"},
	}) || len(bankFilmOf(t, f.s, theirs.ID)) != 1 {
		t.Fatalf("a viewer's = %+v, err %v", theirs, err)
	}

	if err := f.s.DeleteItemBankQuestion(ctx, f.user, bank, saved.ID); err != nil {
		t.Fatal(err)
	}
	if own := bankFilmOf(t, f.s, saved.ID); len(own) != 0 || filmCopyUsed(t, f.s, f.user) != before {
		t.Fatalf("after the delete = %+v", own)
	}
}

// A bank copy, a move and a duplicate take the source question's films without
// asking who may read them as files, on the same stored film: the copier's
// charge, and a move leaves nothing behind.
func TestBankCopiesTakeFilms(t *testing.T) {
	f := newStudyFixture(t, "bank-film-copies")
	ctx := context.Background()
	reader := newBlobTestUser(t, f.s, "bank-film-copies-reader")
	film := filmCopyFilm(t, f.s, "", f.user, "wave.cmv", 1000, false)
	bank, err := f.s.CreateItemBank(ctx, f.user, "Waves", "", "")
	if err != nil {
		t.Fatal(err)
	}
	q, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q1", "Watch", filmBlock(film)), nil)
	if err != nil {
		t.Fatal(err)
	}
	landThumbnails(t, f.s, q.Thumbnails)
	public := BankPublic
	if _, err := f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &public}); err != nil {
		t.Fatal(err)
	}
	if role, err := f.s.FileReadRole(ctx, reader, questionFilmIDs(q.Question)[0]); err != nil || role != RoleViewer {
		t.Fatalf("a public bank's reader = %q, err %v", role, err)
	}
	before := filmCopyUsed(t, f.s, reader)
	dup, err := f.s.DuplicateItemBank(ctx, reader, bank.ID, "")
	if err != nil || len(dup.Dropped) != 0 || len(dup.Thumbnails) != 1 {
		t.Fatalf("duplicate = %+v, err %v", dup, err)
	}
	copied := bankFilmOf(t, f.s, dup.Copies[0])
	if len(copied) != 1 || copied[0].payer != reader || copied[0].blob != "films/"+film || filmCopyUsed(t, f.s, reader) != before+1000 {
		t.Fatalf("the duplicate's film = %+v", copied)
	}
	mine := defaultBank(t, f.s, f.user)
	used := filmCopyUsed(t, f.s, f.user)
	ids, extras, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, []string{q.ID}, true)
	if err != nil || len(extras.Thumbnails) != 1 {
		t.Fatalf("move = %v, %+v, err %v", ids, extras, err)
	}
	if moved := bankFilmOf(t, f.s, ids[0]); len(moved) != 1 || len(bankFilmOf(t, f.s, q.ID)) != 0 || filmCopyUsed(t, f.s, f.user) != used {
		t.Fatalf("the moved film = %+v", moved)
	}

	// With no storage left a move of the caller's own still goes through,
	// adding nothing, and a copy does not (Epo 2026-12-23, G6). Another
	// payer's questions add to the mover's account, so need the room.
	leaveFree(t, f.s, f.user, 0)
	back, _, err := f.s.CopyItemBankQuestions(ctx, f.user, mine, bank.ID, ids, true)
	if err != nil {
		t.Fatalf("a move with no storage left: %v", err)
	}
	var quota *QuotaExceededError
	if _, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, back, false); !errors.As(err, &quota) {
		t.Fatalf("a copy with no storage left: %v", err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE files SET user_id=$2 WHERE bank_question_id=$1`, back[0], reader); err != nil {
		t.Fatal(err)
	}
	leaveFree(t, f.s, f.user, 999)
	if _, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, back, true); !errors.As(err, &quota) || quota.RequestedBytes != 1000 {
		t.Fatalf("a move of another payer's film with too little left: %+v, %v", quota, err)
	}
	leaveFree(t, f.s, f.user, 1000)
	if _, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, back, true); err != nil {
		t.Fatal(err)
	}
}

// A quiz takes a bank question's film as its workspace's (Epo 2026-12-22, "Use
// the one there"): the same stored film already there, hidden from members or
// not, is linked and nothing is copied; a trashed one is not used, and one copy
// serves every question that shows it, filed in the quiz's topic and found
// again by the next add. A film there that goes before the quiz is written
// refuses it, and a refused insert keeps a copy another item links.
func TestQuizTakesBankFilms(t *testing.T) {
	f := newStudyFixture(t, "bank-film-quiz")
	ctx := context.Background()
	here := filmCopyFilm(t, f.s, f.ws.ID, f.user, "here.cmv", 1000, false)
	loose := filmCopyFilm(t, f.s, "", f.user, "loose.cmv", 100, false)
	bank := defaultBank(t, f.s, f.user)
	bankWith := func(text string, films ...string) string {
		t.Helper()
		var blocks []map[string]any
		for _, id := range films {
			blocks = append(blocks, filmBlock(id))
		}
		q, err := f.s.CreateItemBankQuestion(ctx, f.user, bank, bankQuestion(t, "q1", text, blocks...), nil)
		if err != nil {
			t.Fatal(err)
		}
		landThumbnails(t, f.s, q.Thumbnails)
		return q.ID
	}
	both, again := bankWith("Both", here, loose), bankWith("Again", loose)
	topic, err := f.s.AddTopic(ctx, f.ws.ID, f.user, "Waves", "")
	if err != nil {
		t.Fatal(err)
	}
	inWorkspace := func() []filmCopyRow { return filmCopyRows(t, f.s, "workspace_id=$1", f.ws.ID) }
	links := func(content string) []string {
		t.Helper()
		ids, err := materialdoc.FilmFileIDs(content)
		if err != nil {
			t.Fatal(err)
		}
		return ids
	}

	made, extras, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: f.user, BankID: bank, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: []string{both, again}, Title: "Quiz", TopicID: &topic.ID})
	if err != nil || len(extras.Dropped) != 0 || len(extras.Thumbnails) != 1 {
		t.Fatalf("quiz = %+v, err %v", extras, err)
	}
	rows := inWorkspace()
	if len(rows) != 2 || rows[1].blob != "films/"+loose || rows[1].topicID != topic.ID || rows[1].payer != f.user {
		t.Fatalf("the workspace's films = %+v", rows)
	}
	if got := links(made.Content); !slices.Equal(got, []string{here, rows[1].id}) && !slices.Equal(got, []string{here, rows[1].id, rows[1].id}) {
		t.Fatalf("the quiz links %v, not %s and %s", got, here, rows[1].id)
	}

	into, err := f.s.CopyBankQuestionsToQuiz(ctx, f.user, made.ID, bank, []string{both})
	if err != nil || len(into.FilmIDs) != 0 || !slices.Equal(questionFilmIDs(into.Questions[0]), []string{here, rows[1].id}) {
		t.Fatalf("the next add = %+v, err %v", into, err)
	}
	set := func(change string) {
		t.Helper()
		if _, err := f.s.pool.Exec(ctx, `UPDATE files SET `+change+` WHERE id=$1`, here); err != nil {
			t.Fatal(err)
		}
	}
	set(`hidden=true`)
	into, err = f.s.CopyBankQuestionsToQuiz(ctx, f.user, made.ID, bank, []string{both})
	if err != nil || len(into.FilmIDs) != 0 || questionFilmIDs(into.Questions[0])[0] != here {
		t.Fatalf("a hidden film there = %+v, err %v", into, err)
	}
	picked, err := f.s.readBankCopies(ctx, f.user, bank, f.ws.ID, []string{both})
	if err != nil {
		t.Fatal(err)
	}
	set(`hidden=false, trashed_at=now(), trash_episode_id='ep_bank_film', purge_after=now()+interval '30 days'`)
	if err := f.s.inTx(ctx, func(tx pgx.Tx) error {
		_, err := f.s.copyQuizFilmsTx(ctx, tx, f.user, f.ws.ID, nil, false, picked)
		return err
	}); !errors.Is(err, ErrBankQuestionAssets) {
		t.Fatalf("a film trashed since the plan = %v", err)
	}
	into, err = f.s.CopyBankQuestionsToQuiz(ctx, f.user, made.ID, bank, []string{both})
	if err != nil || len(into.FilmIDs) != 1 || questionFilmIDs(into.Questions[0])[0] != into.FilmIDs[0] {
		t.Fatalf("past a trashed film = %+v, err %v", into, err)
	}
	used := filmCopyUsed(t, f.s, f.user)
	note, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: MaterialNote, Title: "Uses it", Privacy: PrivacyPrivate, Content: filmCopyNote(t, into.FilmIDs[0])})
	if err != nil {
		t.Fatal(err)
	}
	copies := func() int { return len(filmCopyRows(t, f.s, "id=$1", into.FilmIDs[0])) }
	if err := f.s.DiscardFilmCopies(ctx, f.user, into.FilmIDs); err != nil || copies() != 1 {
		t.Fatalf("a copy a note links: %d left, err %v", copies(), err)
	}
	if _, err := f.s.pool.Exec(ctx, `DELETE FROM materials WHERE id=$1`, note.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.s.DiscardFilmCopies(ctx, f.user, into.FilmIDs); err != nil || copies() != 0 || filmCopyUsed(t, f.s, f.user) >= used {
		t.Fatalf("discarded: %d left, err %v", copies(), err)
	}
}

// A film over the copier's per-file plan cap (Epo 2026-12-23, "Leave out, tell
// them") is left out of a bank copy, a duplicate and a quiz, named with the
// cap, and the rest is copied; a save and a move refuse, naming the film.
func TestBankCopiesLeaveOutOversizedFilms(t *testing.T) {
	f := newStudyFixture(t, "bank-film-cap")
	ctx := context.Background()
	limits, err := f.s.PayerPlanLimits(ctx, f.user)
	if err != nil {
		t.Fatal(err)
	}
	fileCap := limits.SourceFileBytes
	big := filmCopyFilm(t, f.s, "", f.user, "big.cmv", 100, false)
	small := filmCopyFilm(t, f.s, "", f.user, "small.cmv", 100, false)
	bank, err := f.s.CreateItemBank(ctx, f.user, "Big", "", "")
	if err != nil {
		t.Fatal(err)
	}
	q, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q1", "Watch", filmBlock(big), filmBlock(small)), nil)
	if err != nil {
		t.Fatal(err)
	}
	own := questionFilmIDs(q.Question)
	if _, err := f.s.pool.Exec(ctx, `UPDATE files SET size_bytes=$2 WHERE id=ANY($1)`, []string{big, own[0]}, fileCap+1); err != nil {
		t.Fatal(err)
	}
	left := []DroppedAsset{{QuestionID: q.ID, AssetID: own[0], LimitBytes: fileCap, Name: "big.cmv"}}
	mine := defaultBank(t, f.s, f.user)

	dup, err := f.s.DuplicateItemBank(ctx, f.user, bank.ID, "")
	if err != nil || !slices.Equal(dup.Dropped, left) || len(bankFilmOf(t, f.s, dup.Copies[0])) != 1 {
		t.Fatalf("duplicate = %+v, err %v", dup.Dropped, err)
	}
	if _, copied, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, []string{q.ID}, false); err != nil || !slices.Equal(copied.Dropped, left) {
		t.Fatalf("copy = %+v, err %v", copied.Dropped, err)
	}
	made, copied, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: f.user, BankID: bank.ID, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: []string{q.ID}, Title: "Quiz"})
	if err != nil || !slices.Equal(copied.Dropped, left) || len(filmCopyLinks(t, made.Content)) != 1 {
		t.Fatalf("quiz = %+v, err %v", copied.Dropped, err)
	}
	var tooLarge *FileTooLargeError
	if _, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, []string{q.ID}, true); !errors.As(err, &tooLarge) || tooLarge.Name != "big.cmv" {
		t.Fatalf("move = %v", err)
	}
	if _, err := f.s.CreateItemBankQuestion(ctx, f.user, mine, bankQuestion(t, "q1", "Watch", filmBlock(big)), nil); !errors.As(err, &tooLarge) || tooLarge.Name != "big.cmv" {
		t.Fatalf("save = %v", err)
	}
	// Add to bank is a copy (Epo 2026-12-23, "One rule everywhere").
	added, err := f.s.AddToItemBank(ctx, f.user, mine, bankQuestion(t, "q1", "Watch", filmBlock(big)), nil)
	if err != nil || !slices.Equal(added.Dropped, []DroppedAsset{{QuestionID: added.ID, AssetID: big, LimitBytes: fileCap, Name: "big.cmv"}}) {
		t.Fatalf("add = %+v, err %v", added.Dropped, err)
	}
	if _, err := f.s.UpdateItemBankQuestion(ctx, f.user, bank.ID, q.ID, bankQuestion(t, q.ID, "Still", filmBlock(own[0])), nil); err != nil {
		t.Fatalf("an edit keeping it = %v", err)
	}
}

// A copied question whose part would be left empty, its film too large or gone,
// is left out whole with its name, the rest copied and only their films taken
// (Epo 2026-12-23, "leave that question out"); a copy with no question left is
// refused, naming it, and so is a move.
func TestBankCopiesLeaveOutEmptiedQuestions(t *testing.T) {
	f := newStudyFixture(t, "bank-film-emptied")
	ctx := context.Background()
	limits, err := f.s.PayerPlanLimits(ctx, f.user)
	if err != nil {
		t.Fatal(err)
	}
	fileCap := limits.SourceFileBytes
	film := func(name string) string { return filmCopyFilm(t, f.s, "", f.user, name, 100, false) }
	bank, err := f.s.CreateItemBank(ctx, f.user, "Waves", "", "")
	if err != nil {
		t.Fatal(err)
	}
	// Each shows a film of its own in the stem; the last two hold only another
	// in their part.
	add := func(stem string, part ...map[string]any) ItemBankQuestion {
		t.Helper()
		q := bankQuestion(t, "q1", "Watch", map[string]any{"type": "text", "text": stem}, filmBlock(film(stem+".cmv")))
		if len(part) > 0 {
			q["parts"].([]any)[0].(map[string]any)["blocks"] = []any{part[0]}
		}
		saved, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, q, nil)
		if err != nil {
			t.Fatal(err)
		}
		return saved
	}
	kept, large, gone := add("Kept"), add("**Large** wave", filmBlock(film("large.cmv"))), add("Gone", filmBlock(film("gone.cmv")))
	largeFilm, goneFilm := questionFilmIDs(large.Question)[1], questionFilmIDs(gone.Question)[1]
	if _, err := f.s.pool.Exec(ctx, `UPDATE files SET size_bytes=$2 WHERE id=$1`, largeFilm, fileCap+1); err != nil {
		t.Fatal(err)
	}
	if err := f.s.DeleteEditorAsset(ctx, f.user, goneFilm); err != nil {
		t.Fatal(err)
	}
	said := func(what string, dropped []DroppedAsset) {
		t.Helper()
		got := map[string]DroppedAsset{}
		for _, d := range dropped {
			got[d.QuestionID] = d
		}
		l, g := got[large.ID], got[gone.ID]
		if len(dropped) != 2 || l.AssetID != largeFilm || l.LimitBytes != fileCap || l.Number != 2 ||
			g.AssetID != goneFilm || g.LimitBytes != 0 || g.Number != 1 {
			t.Fatalf("%s left out %+v", what, dropped)
		}
	}
	all := []string{gone.ID, kept.ID, large.ID}
	mine := defaultBank(t, f.s, f.user)

	used := filmCopyUsed(t, f.s, f.user)
	dup, err := f.s.DuplicateItemBank(ctx, f.user, bank.ID, "")
	if err != nil || len(dup.Copies) != 1 || dup.Count != 1 || filmCopyUsed(t, f.s, f.user) != used+100 {
		t.Fatalf("duplicate = %+v, err %v", dup, err)
	}
	said("the duplicate", dup.Dropped)
	ids, copied, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, all, false)
	if err != nil || len(ids) != 1 || len(bankFilmOf(t, f.s, ids[0])) != 1 {
		t.Fatalf("copy = %v, err %v", ids, err)
	}
	said("the copy", copied.Dropped)

	made, copied, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: f.user, BankID: bank.ID, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: all, Title: "Quiz"})
	if err != nil || len(filmCopyLinks(t, made.Content)) != 1 || len(filmCopyRows(t, f.s, "workspace_id=$1", f.ws.ID)) != 1 {
		t.Fatalf("quiz = %s, err %v", made.Content, err)
	}
	said("the quiz", copied.Dropped)

	var emptied *EmptiedQuestionsError
	_, _, err = f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, []string{large.ID, gone.ID}, false)
	if !errors.As(err, &emptied) {
		t.Fatalf("a copy of none = %v", err)
	}
	said("the refused copy", emptied.Dropped)
	_, err = f.s.CopyBankQuestionsToQuiz(ctx, f.user, made.ID, bank.ID, []string{large.ID, gone.ID})
	if !errors.As(err, &emptied) {
		t.Fatalf("a quiz given none = %v", err)
	}
	said("the refused quiz copy", emptied.Dropped)
	if _, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, []string{kept.ID, gone.ID}, true); !errors.As(err, &emptied) || emptied.Dropped[0].QuestionID != gone.ID {
		t.Fatalf("a move = %v", err)
	}
}

// A question left out for a deleted picture and an oversized film names both,
// in one part or in two, whether copied, moved or duplicated between banks or
// copied into a quiz (Epo 2026-12-23, "Give both reasons"). In one part only the
// film stops a move, which loses nothing by a picture already gone.
func TestBankCopiesGiveBothReasons(t *testing.T) {
	f := newStudyFixture(t, "bank-film-both")
	ctx := context.Background()
	limits, err := f.s.PayerPlanLimits(ctx, f.user)
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Pictures", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(assignmentQuestions), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	mine := defaultBank(t, f.s, f.user)
	for name, parts := range map[string]int{"one part": 1, "two parts": 2} {
		bank, err := f.s.CreateItemBank(ctx, f.user, "Waves", "", "")
		if err != nil {
			t.Fatal(err)
		}
		picture := map[string]any{"type": "image", "image": map[string]any{"assetId": readyAsset(t, f.s, quiz.ID, f.user, "image")},
			"width": 10.0, "height": 10.0}
		film := filmBlock(filmCopyFilm(t, f.s, "", f.user, "large.cmv", 100, false))
		q := bankQuestion(t, "q1", "")
		first := q["parts"].([]any)[0].(map[string]any)
		first["blocks"] = []any{picture, film}
		if parts == 2 {
			second := maps.Clone(first)
			second["id"] = "p2"
			first["blocks"], second["blocks"] = []any{picture}, []any{film}
			q["parts"] = []any{first, second}
		}
		saved, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, q, nil)
		if err != nil {
			t.Fatal(err)
		}
		gone, large := questions.AssetIDs(saved.Question)[0], questionFilmIDs(saved.Question)[0]
		if err := f.s.DeleteEditorAsset(ctx, f.user, gone); err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.pool.Exec(ctx, `UPDATE files SET size_bytes=$2 WHERE id=$1`, large, limits.SourceFileBytes+1); err != nil {
			t.Fatal(err)
		}
		only := []string{saved.ID}
		copied := func(move bool) error {
			_, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, only, move)
			return err
		}
		_, duplicated := f.s.DuplicateItemBank(ctx, f.user, bank.ID, "")
		_, quizzed := f.s.CopyBankQuestionsToQuiz(ctx, f.user, quiz.ID, bank.ID, only)
		for what, err := range map[string]error{"copy": copied(false), "move": copied(true), "duplicate": duplicated, "quiz": quizzed} {
			var tooLarge *FileTooLargeError
			if parts == 1 && what == "move" {
				if !errors.As(err, &tooLarge) || tooLarge.Name != "large.cmv" {
					t.Errorf("%s, %s = %v", name, what, err)
				}
				continue
			}
			var emptied *EmptiedQuestionsError
			if !errors.As(err, &emptied) || len(emptied.Dropped) != 2 ||
				emptied.Dropped[0].AssetID != gone || emptied.Dropped[0].LimitBytes != 0 ||
				emptied.Dropped[1].AssetID != large || emptied.Dropped[1].LimitBytes != limits.SourceFileBytes {
				t.Errorf("%s, %s = %v", name, what, err)
			}
		}
	}
}

// Several questions around the ones left out keep their order in a copy, a
// duplicate and a quiz, and a picture copied before its question was left out
// is not charged. One is left out for a picture, one for its film.
func TestBankCopiesKeepOrderAroundLeftOutQuestions(t *testing.T) {
	f := newStudyFixture(t, "bank-film-order")
	ctx := context.Background()
	limits, err := f.s.PayerPlanLimits(ctx, f.user)
	if err != nil {
		t.Fatal(err)
	}
	holder, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Pictures", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(assignmentQuestions), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	picture := map[string]any{"type": "image", "image": map[string]any{"assetId": readyAsset(t, f.s, holder.ID, f.user, "image")},
		"width": 10.0, "height": 10.0}
	bank, err := f.s.CreateItemBank(ctx, f.user, "Waves", "", "")
	if err != nil {
		t.Fatal(err)
	}
	// A question of text alone, or one whose part holds only block.
	add := func(text string, block map[string]any, stem ...map[string]any) ItemBankQuestion {
		t.Helper()
		q := bankQuestion(t, "q1", text, stem...)
		if block != nil {
			q["parts"].([]any)[0].(map[string]any)["blocks"] = []any{block}
		}
		saved, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, q, nil)
		if err != nil {
			t.Fatal(err)
		}
		return saved
	}
	a := add("A", nil)
	unpictured := add("", picture)
	b := add("B", nil)
	filmed := add("", filmBlock(filmCopyFilm(t, f.s, "", f.user, "large.cmv", 100, false)), picture)
	c := add("C", nil)
	lost := questions.AssetIDs(unpictured.Question)[0]
	if err := f.s.DeleteEditorAsset(ctx, f.user, lost); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE files SET size_bytes=$2 WHERE id=$1`, questionFilmIDs(filmed.Question)[0], limits.SourceFileBytes+1); err != nil {
		t.Fatal(err)
	}
	text := func(q map[string]any) string {
		return q["parts"].([]any)[0].(map[string]any)["blocks"].([]any)[0].(map[string]any)["text"].(string)
	}
	banked := func(ids []string) string {
		t.Helper()
		out := ""
		for _, id := range ids {
			var q map[string]any
			if err := f.s.pool.QueryRow(ctx, `SELECT question FROM item_bank_questions WHERE id=$1`, id).Scan(&q); err != nil {
				t.Fatal(err)
			}
			out += text(q)
		}
		return out
	}
	reasons := func(what string, dropped []DroppedAsset) {
		t.Helper()
		large := map[string]bool{}
		for _, d := range dropped {
			if d.Number == 0 {
				t.Fatalf("%s left out %+v", what, d)
			}
			large[d.QuestionID] = d.LimitBytes > 0
		}
		if len(dropped) != 2 || large[unpictured.ID] || !large[filmed.ID] {
			t.Fatalf("%s left out %+v", what, dropped)
		}
	}
	order := []string{c.ID, unpictured.ID, a.ID, filmed.ID, b.ID}
	used := filmCopyUsed(t, f.s, f.user)
	ids, copied, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, defaultBank(t, f.s, f.user), order, false)
	if err != nil || banked(ids) != "CAB" {
		t.Fatalf("copy = %v, err %v", ids, err)
	}
	reasons("the copy", copied.Dropped)
	dup, err := f.s.DuplicateItemBank(ctx, f.user, bank.ID, "")
	if err != nil || banked(dup.Copies) != "CBA" {
		t.Fatalf("duplicate = %v, err %v", dup.Copies, err)
	}
	reasons("the duplicate", dup.Dropped)
	if now := filmCopyUsed(t, f.s, f.user); now != used {
		t.Fatalf("the copies are charged %d bytes for what was left out", now-used)
	}
	made, copied, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: f.user, BankID: bank.ID, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: order, Title: "Quiz"})
	if err != nil {
		t.Fatal(err)
	}
	var content struct {
		Value []struct {
			Children []struct{ Question map[string]any }
		}
	}
	if err := json.Unmarshal([]byte(made.Content), &content); err != nil {
		t.Fatal(err)
	}
	asked := ""
	for _, node := range content.Value[0].Children {
		asked += text(node.Question)
	}
	if asked != "CAB" {
		t.Fatalf("quiz = %s", made.Content)
	}
	reasons("the quiz", copied.Dropped)
	// New graded quiz's Next is told the same with nothing written, and its
	// Create refuses, naming only the questions, should one stop fitting in
	// between (Epo 2026-12-23, "On Continue").
	checked, err := f.s.CheckBankQuiz(ctx, f.user, bank.ID, f.ws.ID, order)
	if err != nil {
		t.Fatal(err)
	}
	reasons("the check", checked)
	graded := BankQuiz{ActorID: f.user, BankID: bank.ID, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name, QuestionIDs: order, Title: "Test",
		GradedQuiz: &AssignmentForm{Kind: AssignmentMarked, Title: "Test", Draft: true}}
	var emptied *EmptiedQuestionsError
	if _, _, err := f.s.CreateQuizFromBank(ctx, graded); !errors.As(err, &emptied) {
		t.Fatalf("a graded quiz short of questions: err %v", err)
	}
	reasons("the graded quiz", emptied.Dropped)
	var pictures int
	if err := f.s.pool.QueryRow(ctx, `SELECT count(*) FROM editor_assets WHERE material_id=$1`, made.ID).Scan(&pictures); err != nil ||
		pictures != 0 || len(filmCopyRows(t, f.s, "workspace_id=$1", f.ws.ID)) != 0 {
		t.Fatalf("the quiz holds %d pictures, err %v, or a film", pictures, err)
	}
}

// A bank question's film is no file to anyone, its payer included: every list,
// search, chat scope, move, rename, clone and link from another item passes it
// by. Its payer's Files page alone lists it, as the bank's images are, still
// once they lose the bank, and deletes it there (Epo 2026-12-23, "List in
// Files, as pictures").
func TestBankFilmIsNoFile(t *testing.T) {
	f := newStudyFixture(t, "bank-film-no-file")
	ctx := context.Background()
	payer := newBlobTestUser(t, f.s, "bank-film-no-file-payer")
	itemCloneMember(t, f.s, f.ws.ID, payer, "editor")
	bank, err := f.s.CreateItemBank(ctx, f.user, "Shared", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.ShareItemBank(ctx, f.user, bank.ID, f.ws.ID, "editor"); err != nil {
		t.Fatal(err)
	}
	source := filmCopyFilm(t, f.s, "", payer, "quaternion.cmv", 1000, false)
	q, err := f.s.CreateItemBankQuestion(ctx, payer, bank.ID, bankQuestion(t, "q1", "Watch", filmBlock(source)), nil)
	if err != nil {
		t.Fatal(err)
	}
	film := questionFilmIDs(q.Question)[0]
	gone := func(what string, err error) {
		t.Helper()
		if !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s = %v", what, err)
		}
	}
	name := "renamed.cmv"
	_, err = f.s.FileEffectiveRole(ctx, payer, film)
	gone("a file route", err)
	_, err = f.s.UpdateFile(ctx, payer, film, FilePatch{Name: &name})
	gone("a rename", err)
	_, err = f.s.MoveFiles(ctx, payer, []string{film}, MoveTarget{WorkspaceID: f.ws.ID})
	gone("a move", err)
	_, _, err = f.s.CloneFile(ctx, payer, film, CloneTarget{})
	gone("a clone", err)
	if ok, err := f.s.CanLinkFilms(ctx, payer, "", []string{film}); err != nil || ok {
		t.Fatalf("an item links it = %v, err %v", ok, err)
	}
	access, err := f.s.AccountDocumentAccess(ctx, payer, []agenttools.ResourceRef{{Kind: agenttools.KindSourceFile, ID: source}, {Kind: agenttools.KindSourceFile, ID: film}})
	if err != nil || !access[0].CanRead || access[1].CanRead {
		t.Fatalf("chat's access = %+v, err %v", access, err)
	}
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO item_opens (user_id, file_id) VALUES ($1,$2)`, payer, film); err != nil {
		t.Fatal(err)
	}
	files, err := f.s.ListOwnedFiles(ctx, payer, FileListFilter{All: true, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	found, err := f.s.Search(ctx, payer, "quaternion")
	if err != nil {
		t.Fatal(err)
	}
	opens, err := f.s.RecentOpens(ctx, payer, []string{"note"}, 10)
	if err != nil {
		t.Fatal(err)
	}
	_, spoken, err := f.s.VoiceContext(ctx, payer, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	documents, err := f.s.AccountDocuments(ctx, payer, AccountDocumentPlace{})
	if err != nil {
		t.Fatal(err)
	}
	listed, err := json.Marshal([]any{files, found, opens, documents})
	if err != nil || !bytes.Contains(listed, []byte(source)) || bytes.Contains(listed, []byte(film)) || len(spoken) != 1 {
		t.Fatalf("the lists hold %s and %v, err %v", listed, spoken, err)
	}
	// A shared note of the payer's plays the film it owns, not the bank's.
	note, err := f.s.CreateMaterial(ctx, Material{CreatedBy: payer, Kind: "note", Title: "Shared", Content: filmCopyNote(t)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET privacy='link', content=$2::jsonb WHERE id=$1`, note.ID, filmCopyNote(t, source, film)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.AnonymousNoteFilm(ctx, note.ID, source); err != nil {
		t.Fatalf("a shared note's own film = %v", err)
	}
	_, err = f.s.AnonymousNoteFilm(ctx, note.ID, film)
	gone("a shared note's bank film", err)
	// Nor does the activity list name it.
	conn, _, err := f.s.AdmitMCPConnection(ctx, payer, "client_dcr_bank_film", []string{"capy:read", "capy:write"})
	if err != nil {
		t.Fatal(err)
	}
	for i, id := range []string{source, film} {
		if err := f.s.RecordMCPWrite(ctx, MCPCallRef{UserID: payer, ConnectionID: conn, CallID: fmt.Sprintf("mcall_0000000000000000000000a%d", i), Tool: "update_item"},
			MCPWrite{Item: MCPItem{Kind: MCPItemFile, ID: id}}, MCPWriteSucceeded); err != nil {
			t.Fatal(err)
		}
	}
	calls, err := f.s.ListMCPCalls(ctx, payer, MCPCallFilter{UserID: payer, ClientID: "client_dcr_bank_film"}, "", 10)
	if err != nil || len(calls.Items) != 2 || calls.Items[0].ItemName != nil || calls.Items[1].ItemName == nil {
		t.Fatalf("the activity list = %+v, err %v", calls.Items, err)
	}
	// A slide of the payer's own deck plays the film it links, not the copy.
	deck := uid("f")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO files (id, user_id, name, kind, status, size_bytes, blob_path)
		VALUES ($1,$2,'deck.pptx','pptx','ready',1,'sources/'||$1)`, deck, payer); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE files SET trashed_at=now(), trash_episode_id='ep_bank_source',
		purge_after=now()+interval '30 days' WHERE id=$1`, source); err != nil {
		t.Fatal(err)
	}
	if plays, err := f.s.SlideFilmFile(ctx, deck, source, true); plays == film {
		t.Fatalf("a slide plays the bank's film, err %v", err)
	}

	embeds := func(user string) []*EditorAssetItem {
		t.Helper()
		page, err := f.s.ListItems(ctx, user, ItemListFilter{Kinds: []string{"film"}, Limit: 50})
		if err != nil {
			t.Fatal(err)
		}
		var out []*EditorAssetItem
		for _, item := range page.Items {
			if item.Embed != nil {
				out = append(out, item.Embed)
			}
		}
		return out
	}
	if own := embeds(payer); len(own) != 1 || own[0].ID != film || own[0].Purpose != "film" || !own[0].Bank || own[0].LostAccess || own[0].SizeBytes != 1000 {
		t.Fatalf("the payer's Files = %+v", own)
	}
	if others := embeds(f.user); len(others) != 0 {
		t.Fatalf("the bank owner's Files = %+v", others)
	}
	if err := f.s.UnshareItemBank(ctx, f.user, bank.ID, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	if own := embeds(payer); len(own) != 1 || !own[0].LostAccess {
		t.Fatalf("without the bank = %+v", own)
	}
	gone("another's delete", f.s.DeleteEditorAsset(ctx, f.user, film))
	used := filmCopyUsed(t, f.s, payer)
	if err := f.s.DeleteEditorAsset(ctx, payer, film); err != nil || filmCopyUsed(t, f.s, payer) != used-1000 {
		t.Fatalf("the payer's delete = %v", err)
	}
	_, err = f.s.FileReadRole(ctx, f.user, film)
	gone("the bank's film", err)
}

// A film in a quiz has two routes, each with its own gate (Epo 2026-12-23): a
// bank film copied for a hidden quiz is hidden in Files, and a hidden film
// plays for whoever can open a quiz that shows it, or who started its graded
// quiz, still once a republish drops it from a quiz they submitted, and for no
// one else; what they play, their copies take.
func TestHiddenFilmsPlayThroughTheirQuiz(t *testing.T) {
	f := newAssignmentFixture(t, "quiz-film-routes")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	loose := filmCopyFilm(t, f.s, "", f.user, "exam.cmv", 100, false)
	bank := defaultBank(t, f.s, f.user)
	q, err := f.s.CreateItemBankQuestion(ctx, f.user, bank, bankQuestion(t, "q1", "Watch", filmBlock(loose)), nil)
	if err != nil {
		t.Fatal(err)
	}
	quiz, _, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: f.user, BankID: bank, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: []string{q.ID}, Title: "Exam", Hidden: true})
	if err != nil {
		t.Fatal(err)
	}
	film := filmCopyLinks(t, quiz.Content)[0]
	reads := func(user string, want bool) {
		t.Helper()
		role, err := f.s.FileReadRole(ctx, user, film)
		if (err == nil) != want || (want && role != RoleViewer) || (!want && !errors.Is(err, ErrNotFound)) {
			t.Fatalf("%s reads as %q, err %v", user, role, err)
		}
	}
	inFiles := func() bool {
		t.Helper()
		page, err := f.s.ListItems(ctx, f.viewer, ItemListFilter{All: true, Kinds: []string{"film"}, Limit: 50})
		if err != nil {
			t.Fatal(err)
		}
		return slices.ContainsFunc(page.Items, func(i Item) bool { return i.File != nil && i.File.ID == film })
	}
	hide := func(hidden bool) {
		t.Helper()
		if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET hidden=$2 WHERE id=$1`, quiz.ID, hidden); err != nil {
			t.Fatal(err)
		}
	}
	// Hidden film, hidden quiz: no way in.
	reads(f.viewer, false)
	if inFiles() {
		t.Fatal("the class's Files list the exam's film")
	}
	// The quiz shown: the quiz is the only way in.
	hide(false)
	reads(f.viewer, true)
	if _, err := f.s.FileEffectiveRole(ctx, f.viewer, film); !errors.Is(err, ErrNotFound) || inFiles() {
		t.Fatalf("the film's own route = %v", err)
	}
	reads(newBlobTestUser(t, f.s, "quiz-film-routes-stranger"), false)
	mine, err := f.s.CreateItemBankQuestion(ctx, f.viewer, defaultBank(t, f.s, f.viewer), bankQuestion(t, "q1", "Mine", filmBlock(film)), nil)
	if err != nil || len(mine.Dropped) != 0 {
		t.Fatalf("a bank takes what they play = %+v, err %v", mine.Dropped, err)
	}
	hide(true)
	reads(f.viewer, false)

	// A note or set that shows it plays it as a quiz does (Epo 2026-12-23,
	// "Plays in the note").
	set, err := materialdoc.FlashcardsDocument([]materialdoc.Card{{ID: "c", Front: "Wave", Film: &materialdoc.CardFilm{FileID: film}}})
	if err != nil {
		t.Fatal(err)
	}
	for kind, content := range map[MaterialKind]string{"note": filmCopyNote(t, film), "flashcards": set} {
		mt, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
			Kind: kind, Title: string(kind), Content: content})
		if err != nil {
			t.Fatal(err)
		}
		reads(f.viewer, true)
		if inFiles() {
			t.Fatalf("a %s lists the exam's film in Files", kind)
		}
		if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET hidden=true WHERE id=$1`, mt.ID); err != nil {
			t.Fatal(err)
		}
		reads(f.viewer, false)
	}

	// A graded quiz's: once they start, never before.
	form := f.form(t, now.Add(time.Hour))
	asked, err := quizQuestions(quiz.Content)
	if err != nil {
		t.Fatal(err)
	}
	form.Questions = nil
	if err := json.Unmarshal(asked, &form.Questions); err != nil {
		t.Fatal(err)
	}
	graded, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	reads(f.viewer, false)
	run, err := f.s.StartAssignment(ctx, f.viewer, graded.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	reads(f.viewer, true)
	reads(f.other, false)
	// A republish without the film leaves it in what they submitted, and
	// shows it to no one who starts since.
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{}, now); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.RepublishAssignment(ctx, f.user, graded.ID, f.snapshot(frozenFixture(t)[:1]), now); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.StartAssignment(ctx, f.other, graded.ID, false, now); err != nil {
		t.Fatal(err)
	}
	reads(f.viewer, true)
	reads(f.other, false)
}

// A viewer's workspace clone takes a hidden film with the quiz or note they
// play it in, and no other hidden film.
func TestWorkspaceCloneTakesShownFilms(t *testing.T) {
	f := newStudyFixture(t, "clone-quiz-films")
	ctx := context.Background()
	reader := newBlobTestUser(t, f.s, "clone-quiz-films-reader")
	itemCloneMember(t, f.s, f.ws.ID, reader, "viewer")
	filmCopyFilm(t, f.s, f.ws.ID, f.user, "answer.cmv", 10, true)
	film := filmCopyFilm(t, f.s, f.ws.ID, f.user, "wave.cmv", 100, true)
	bank := defaultBank(t, f.s, f.user)
	q, err := f.s.CreateItemBankQuestion(ctx, f.user, bank, bankQuestion(t, "q1", "Watch", filmBlock(film)), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: f.user, BankID: bank, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: []string{q.ID}, Title: "Shown"}); err != nil {
		t.Fatal(err)
	}
	noted := filmCopyFilm(t, f.s, f.ws.ID, f.user, "noted.cmv", 100, true)
	if _, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: "note", Title: "Waves", Content: filmCopyNote(t, noted)}); err != nil {
		t.Fatal(err)
	}
	clone, err := f.s.CloneWorkspace(ctx, reader, f.ws.ID, WorkspaceCreate{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	if films := filmCopyRows(t, f.s, "workspace_id=$1", clone.ID); len(films) != 2 ||
		slices.ContainsFunc(films, func(r filmCopyRow) bool { return r.name == "answer.cmv" }) {
		t.Fatalf("the clone's films = %+v", films)
	}
}
