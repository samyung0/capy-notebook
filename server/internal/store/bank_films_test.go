package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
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
// cannot read, hidden ones included, is left out and answered. No list, search
// or file route but the reader's finds it, its payer's included, and it opens
// for whoever reads the bank.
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

	files, err := f.s.ListOwnedFiles(ctx, f.user, FileListFilter{All: true, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	items, err := f.s.ListItems(ctx, f.user, ItemListFilter{All: true, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	listed, err := json.Marshal([]any{files, items})
	if err != nil || !bytes.Contains(listed, []byte(film)) || bytes.Contains(listed, []byte(wave)) {
		t.Fatalf("the lists hold %s, err %v", listed, err)
	}
	if _, err := f.s.FileEffectiveRole(ctx, f.user, wave); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a file route = %v", err)
	}
	if ok, err := f.s.CanLinkFilms(ctx, f.user, "", []string{wave}); err != nil || ok {
		t.Fatalf("an item links a bank's film = %v, err %v", ok, err)
	}
	if role, err := f.s.FileReadRole(ctx, f.user, wave); err != nil || role != RoleViewer {
		t.Fatalf("its owner reads as %q, err %v", role, err)
	}
	if _, err := f.s.FileReadRole(ctx, stranger, wave); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a stranger reads = %v", err)
	}

	// The edit keeps the first film's file and lets the other go.
	edited, err := f.s.UpdateItemBankQuestion(ctx, f.user, bank, saved.ID, bankQuestion(t, saved.ID, "Watch again", filmBlock(wave)), nil)
	if err != nil || len(edited.Dropped) != 0 || !slices.Equal(questionFilmIDs(edited.Question), []string{wave}) {
		t.Fatalf("edited = %+v, err %v", edited, err)
	}
	if own := bankFilmOf(t, f.s, saved.ID); len(own) != 1 || own[0].id != wave || filmCopyUsed(t, f.s, f.user) != before+1000 {
		t.Fatalf("after the edit = %+v", own)
	}

	// A viewer's bank takes the film they see and leaves the hidden one out.
	theirs, err := f.s.CreateItemBankQuestion(ctx, reader, defaultBank(t, f.s, reader),
		bankQuestion(t, "q1", "Mine", filmBlock(film), filmBlock(hidden), filmBlock(loose), filmBlock("f_gone")), nil)
	if err != nil || !slices.Equal(theirs.Dropped, []string{hidden, loose, "f_gone"}) || len(bankFilmOf(t, f.s, theirs.ID)) != 1 {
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
}

// A quiz takes a bank question's film as its workspace's (Epo 2026-12-22, "Use
// the one there"): the same stored film already there, seen by members, is
// linked and nothing is copied; a hidden or trashed one is not used, and one
// copy serves every question that shows it, filed in the quiz's topic and
// found again by the next add.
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
	if _, err := f.s.pool.Exec(ctx, `UPDATE files SET hidden=true WHERE id=$1`, here); err != nil {
		t.Fatal(err)
	}
	into, err = f.s.CopyBankQuestionsToQuiz(ctx, f.user, made.ID, bank, []string{both})
	if err != nil || len(into.FilmIDs) != 1 || questionFilmIDs(into.Questions[0])[0] != into.FilmIDs[0] || len(inWorkspace()) != 3 {
		t.Fatalf("past a hidden film = %+v, err %v", into, err)
	}
	used := filmCopyUsed(t, f.s, f.user)
	if err := f.s.DiscardFilmCopies(ctx, f.user, into.FilmIDs); err != nil {
		t.Fatal(err)
	}
	if len(inWorkspace()) != 2 || filmCopyUsed(t, f.s, f.user) != used-1000 {
		t.Fatalf("discarded: %+v", inWorkspace())
	}
}
