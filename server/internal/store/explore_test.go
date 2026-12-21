package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

// explored is every Explore item of kind by author, read page by page (the
// author keeps the list to one test's items); it fails on an item listed
// twice.
func explored(t *testing.T, s *Store, f ExploreFilter) []ExploreItem {
	t.Helper()
	if f.Sort == "" {
		f.Sort = "newest"
	}
	var out []ExploreItem
	seen := map[string]bool{}
	for page := 0; ; page++ {
		got, err := s.Explore(context.Background(), f)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range got.Items {
			if seen[item.ID] {
				t.Fatalf("%s listed again on page %d", item.ID, page)
			}
			seen[item.ID] = true
			out = append(out, item)
		}
		if f.Cursor = got.NextCursor; f.Cursor == "" {
			return out
		}
	}
}

func exploreIDs(items []ExploreItem) []string {
	out := make([]string, len(items))
	for i, item := range items {
		out[i] = item.ID
	}
	return out
}

// exploreFixture is one author's public workspace (with a tag, a file and a
// quiz in it), public bank, public standalone quiz and flashcard set, created
// an hour apart, each changed at its own time, and what Explore leaves out:
// a private workspace, bank and quiz, a hidden quiz in the public workspace.
type exploreFixture struct {
	author                           string
	ws, bank, quiz, inWorkspace, set string
	left                             []string
}

func newExploreFixture(t *testing.T, s *Store, label string) exploreFixture {
	t.Helper()
	ctx := context.Background()
	f := exploreFixture{author: newBlobTestUser(t, s, label)}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := s.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	ws, err := s.CreateWorkspace(ctx, f.author, WorkspaceCreate{Name: "Cell biology", Tags: []TagRef{{Value: "Osmosis"}}})
	if err != nil {
		t.Fatal(err)
	}
	f.ws = ws.ID
	exec(`UPDATE workspaces SET privacy='public' WHERE id=$1`, ws.ID)
	file, err := s.createReadyFile(ctx, ws.ID, f.author, "lesson.pdf", "pdf", nil, "", 10, "sources/"+uid("explore"))
	if err != nil {
		t.Fatal(err)
	}
	private, err := s.CreateWorkspace(ctx, f.author, WorkspaceCreate{Name: "Cell notes", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	bank, err := s.CreateItemBank(ctx, f.author, "Photosynthesis drills", "Light and dark reactions", "")
	if err != nil {
		t.Fatal(err)
	}
	f.bank = bank.ID
	if _, err := s.CreateItemBankQuestion(ctx, f.author, bank.ID, bankQuestion(t, "q1", "Name the pigment"), nil); err != nil {
		t.Fatal(err)
	}
	public := BankPublic
	if _, err := s.UpdateItemBank(ctx, f.author, bank.ID, ItemBankPatch{Privacy: &public}); err != nil {
		t.Fatal(err)
	}
	quiz := func(name, wsID string, privacy Privacy) string {
		t.Helper()
		q, err := s.CreateQuiz(ctx, Quiz{UserID: f.author, Name: name, WorkspaceID: wsID, Questions: json.RawMessage(`[]`), Privacy: privacy})
		if err != nil {
			t.Fatal(err)
		}
		return q.ID
	}
	f.quiz = quiz("Mitochondria quiz", "", PrivacyPublic)
	f.inWorkspace = quiz("Enzymes quiz", ws.ID, PrivacyPrivate)
	hidden := quiz("Hidden cell quiz", ws.ID, PrivacyPrivate)
	exec(`UPDATE materials SET hidden=true WHERE id=$1`, hidden)
	deck, err := materialdoc.FlashcardsDocument([]materialdoc.Card{{ID: uid("card"), Front: "Nucleus", Back: "Holds DNA"}})
	if err != nil {
		t.Fatal(err)
	}
	set, err := s.CreateMaterial(ctx, Material{CreatedBy: f.author, Kind: "flashcards", Title: "Organelle cards", Content: deck, Privacy: PrivacyPublic})
	if err != nil {
		t.Fatal(err)
	}
	f.set = set.ID
	privateBank, err := s.CreateItemBank(ctx, f.author, "Cell drafts", "", "")
	if err != nil {
		t.Fatal(err)
	}
	f.left = []string{private.ID, privateBank.ID, quiz("Cell quiz draft", "", PrivacyPrivate), hidden, defaultBank(t, s, f.author)}

	// Created an hour apart; changed (the workspace by its file) each at its
	// own time, the hidden quiz last, which the workspace's time leaves out.
	exec(`UPDATE workspaces SET created_at=now()-interval '5 hours' WHERE id=$1`, ws.ID)
	exec(`UPDATE files SET added_at=now()-interval '15 minutes' WHERE id=$1`, file.ID)
	exec(`UPDATE item_banks SET created_at=now()-interval '4 hours', updated_at=now()-interval '5 minutes' WHERE id=$1`, bank.ID)
	for id, at := range map[string][2]string{
		f.quiz: {"3 hours", "40 minutes"}, f.inWorkspace: {"2 hours", "50 minutes"},
		f.set: {"1 hour", "30 minutes"}, hidden: {"6 hours", "1 minute"},
	} {
		exec(`UPDATE materials SET created_at=now()-$2::interval, updated_at=now()-$3::interval WHERE id=$1`, id, at[0], at[1])
	}
	return f
}

// Explore lists every kind alone and all together: a public workspace, a
// public bank, and quizzes and flashcard sets public alone or in a public
// workspace; nothing private or hidden. Newest, updated (a workspace by what
// it holds) and A–Z order them, and author with limit pages through a few at
// a time.
func TestExploreListsAndSorts(t *testing.T) {
	s := openAccessTestStore(t)
	f := newExploreFixture(t, s, "u_explore_lists")
	for kind, want := range map[string][]string{
		"workspace": {f.ws}, "bank": {f.bank}, "quiz": {f.inWorkspace, f.quiz}, "flashcards": {f.set},
		"all": {f.set, f.inWorkspace, f.quiz, f.bank, f.ws},
	} {
		if got := exploreIDs(explored(t, s, ExploreFilter{Kind: kind, Author: f.author, Limit: 2})); !slices.Equal(got, want) {
			t.Fatalf("%s newest = %v, want %v", kind, got, want)
		}
	}
	for sort, want := range map[string][]string{
		"updated": {f.bank, f.ws, f.set, f.quiz, f.inWorkspace},
		"name":    {f.ws, f.inWorkspace, f.quiz, f.set, f.bank},
	} {
		if got := exploreIDs(explored(t, s, ExploreFilter{Kind: "all", Sort: sort, Author: f.author, Limit: 2})); !slices.Equal(got, want) {
			t.Fatalf("all by %s = %v, want %v", sort, got, want)
		}
	}

	items := explored(t, s, ExploreFilter{Kind: "all", Author: f.author})
	byID := map[string]ExploreItem{}
	for _, item := range items {
		byID[item.ID] = item
		if item.Author.ID != f.author || item.Author.Name == "" {
			t.Fatalf("%s author = %+v", item.ID, item.Author)
		}
	}
	for _, id := range f.left {
		if _, ok := byID[id]; ok {
			t.Fatalf("%s is listed", id)
		}
	}
	ws, bank, quiz, set := byID[f.ws], byID[f.bank], byID[f.inWorkspace], byID[f.set]
	if ws.Kind != ExploreWorkspace || ws.Name != "Cell biology" || ws.IconID == "" || ws.FileCount == nil || *ws.FileCount != 1 {
		t.Fatalf("workspace = %+v", ws)
	}
	if bank.Kind != ExploreBank || bank.Description != "Light and dark reactions" || bank.QuestionCount == nil || *bank.QuestionCount != 1 ||
		bank.Question == nil || bank.IsDefault {
		t.Fatalf("bank = %+v", bank)
	}
	answer := bank.Question["parts"].([]any)[0].(map[string]any)["answer"].(map[string]any)
	if _, keyed := answer["accepted"]; keyed || answer["type"] != "short" {
		t.Fatalf("the bank card's question = %v, want it answer-free", bank.Question)
	}
	if quiz.Kind != ExploreQuiz || quiz.WorkspaceID != f.ws || quiz.QuestionCount == nil || *quiz.QuestionCount != 0 || len(quiz.Preview) == 0 {
		t.Fatalf("quiz in the workspace = %+v", quiz)
	}
	if set.Kind != ExploreFlashcards || set.WorkspaceID != "" || set.CardCount == nil || *set.CardCount != 1 || len(set.Preview) == 0 {
		t.Fatalf("flashcard set = %+v", set)
	}
}

// A public bank question this build cannot compute (here a variable named
// abs, which an earlier rule set took) leaves its card with no sample
// question, and the rest of Explore shows (Epo 2026-12-21, "Leave that
// question out").
func TestExploreLeavesOutABankQuestionItCannotCompute(t *testing.T) {
	s := openAccessTestStore(t)
	f := newExploreFixture(t, s, "u_explore_bad_bank")
	bad := `{"id":"q1","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p1",` +
		`"blocks":[{"type":"text","text":"Add 1"}],"marks":1,"solution":[],"answer":{"type":"short","accepted":["1"]},` +
		`"calculation":"{\"prompt\":\"Add {abs}\",\"variables\":[{\"name\":\"abs\",\"values\":[1,2]}],\"answers\":[[\"abs\"]]}"}]}`
	if _, err := s.pool.Exec(context.Background(), `UPDATE item_bank_questions SET question=$2::jsonb WHERE bank_id=$1`, f.bank, bad); err != nil {
		t.Fatal(err)
	}
	items := explored(t, s, ExploreFilter{Kind: "all", Author: f.author})
	if got := exploreIDs(items); !slices.Equal(got, []string{f.set, f.inWorkspace, f.quiz, f.bank, f.ws}) {
		t.Fatalf("all = %v", got)
	}
	for _, item := range items {
		if item.ID == f.bank && (item.Question != nil || item.QuestionCount == nil || *item.QuestionCount != 1) {
			t.Fatalf("bank = %+v", item)
		}
	}
}

// A search tolerates typos as the account search does, on a workspace's name
// or tags, a bank's name and a quiz's or set's title, and counts every
// kind's hits whatever kind is asked. match ranks the query as typed first,
// pages by offset, and shows a hit with typos only while fewer than three
// hits of its kind are closer.
func TestExploreSearch(t *testing.T) {
	s := openAccessTestStore(t)
	f := newExploreFixture(t, s, "u_explore_search")
	ctx := context.Background()
	quiz := func(name string) string {
		t.Helper()
		q, err := s.CreateQuiz(ctx, Quiz{UserID: f.author, Name: name, Questions: json.RawMessage(`[]`), Privacy: PrivacyPublic})
		if err != nil {
			t.Fatal(err)
		}
		return q.ID
	}
	search := func(kind, query string) ExplorePage {
		t.Helper()
		page, err := s.Explore(ctx, ExploreFilter{Kind: kind, Query: query, Sort: "match", Author: f.author})
		if err != nil {
			t.Fatal(err)
		}
		return page
	}

	if page := search("quiz", "mitochondira"); !slices.Equal(exploreIDs(page.Items), []string{f.quiz}) ||
		page.Counts == nil || *page.Counts != (ExploreCounts{All: 1, Quiz: 1}) {
		t.Fatalf("a typo = %v %+v", exploreIDs(page.Items), page.Counts)
	}
	if page := search("bank", "osmosis"); len(page.Items) != 0 || page.Counts == nil || *page.Counts != (ExploreCounts{All: 1, Workspace: 1}) {
		t.Fatalf("the bank tab on a workspace's tag = %v %+v", exploreIDs(page.Items), page.Counts)
	}
	typo := quiz("Photosyntesis basics")
	if got := exploreIDs(explored(t, s, ExploreFilter{Kind: "all", Query: "photosynthesis", Sort: "match", Author: f.author, Limit: 1})); !slices.Equal(got, []string{f.bank, typo}) {
		t.Fatalf("photosynthesis = %v, want the bank as typed, then the typo", got)
	}
	if page := search("all", "photosynthesis"); page.Counts == nil || *page.Counts != (ExploreCounts{All: 2, Bank: 1, Quiz: 1}) {
		t.Fatalf("photosynthesis counts = %+v", page.Counts)
	}

	exact := []string{quiz("Glycolysis steps"), quiz("Glycolysis yield"), quiz("Glycolysis review")}
	quiz("Glycolisis drill")
	if page := search("quiz", "glycolysis"); len(page.Items) != 3 || !slices.Equal(exploreIDs(page.Items), []string{exact[2], exact[1], exact[0]}) ||
		page.Counts.Quiz != 3 {
		t.Fatalf("three as typed = %v %+v, want them newest first and the typo left out", exploreIDs(page.Items), page.Counts)
	}
	if _, err := s.Explore(ctx, ExploreFilter{Kind: "all", Query: "cell", Sort: "match", Cursor: encodeListCursor("1", "x")}); !errors.Is(err, ErrInvalidCursor) {
		t.Fatalf("a keyset cursor on a match page: err %v", err)
	}
}

func TestExploreMaterialMetadata(t *testing.T) {
	s := openAccessTestStore(t)
	f := newExploreFixture(t, s, "u_explore_tags")
	tags := []TagRef{{Value: "Respiration"}}
	description := "Energy in cells"
	if _, err := s.UpdateMaterial(t.Context(), f.quiz, MaterialPatch{Description: &description, Tags: &tags, UpdatedBy: f.author}); err != nil {
		t.Fatal(err)
	}
	hits := explored(t, s, ExploreFilter{Author: f.author, Kind: "all", Query: "respiration", Sort: "match"})
	if len(hits) != 1 || hits[0].ID != f.quiz || !slices.Equal(hits[0].Tags, []string{"Respiration"}) || hits[0].Description != description {
		t.Fatalf("tag match = %+v", hits)
	}
	paths, err := s.SitemapPaths(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{SharePath(s.shareLinkSecret, f.ws), materialSharePath(s.shareLinkSecret, "quiz", f.quiz, "", ""), materialSharePath(s.shareLinkSecret, "flashcards", f.set, "", "")} {
		if !slices.Contains(paths, path) {
			t.Errorf("missing %s", path)
		}
	}
	if slices.Contains(paths, materialSharePath(s.shareLinkSecret, "quiz", f.inWorkspace, "", "")) {
		t.Error("workspace quiz listed as standalone")
	}
}
