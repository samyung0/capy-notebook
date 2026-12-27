package store

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/boardjson"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

func bankQuestion(t *testing.T, id, text string, extra ...map[string]any) map[string]any {
	t.Helper()
	var q map[string]any
	if err := json.Unmarshal([]byte(`{"id":"`+id+`","stem":[],"layout":"paper","labels":"letters",
		"parts":[{"id":"p1","blocks":[{"type":"text","text":"`+text+`"}],
		"answer":{"type":"short","accepted":["osmosis"]},"marks":2,"solution":[]}]}`), &q); err != nil {
		t.Fatal(err)
	}
	for _, block := range extra {
		q["stem"] = append(q["stem"].([]any), block)
	}
	return q
}

// defaultBank is the user's default bank, made with the account.
func defaultBank(t *testing.T, s *Store, user string) string {
	t.Helper()
	var id string
	if err := s.pool.QueryRow(context.Background(), `SELECT id FROM item_banks WHERE user_id=$1 AND is_default`, user).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func bankQuestionIDs(page ItemBankPage) []string {
	var out []string
	for _, item := range page.Items {
		out = append(out, item.Question["id"].(string))
	}
	return out
}

// Banks belong to people (Epo 2026-12-03): every account starts with its
// default bank and makes others; a workspace share admits the workspace's
// owner and editors, never its viewers, at the share's role; only the owner
// renames, shares and deletes, and the default bank keeps its name and stays.
func TestItemBanksOwnershipAndShares(t *testing.T) {
	f := newStudyFixture(t, "item-banks")
	ctx := context.Background()
	editor := newBlobTestUser(t, f.s, "item-banks-editor")
	viewer := newBlobTestUser(t, f.s, "item-banks-viewer")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,$2,'editor'), ($1,$3,'viewer')`, f.ws.ID, editor, viewer); err != nil {
		t.Fatal(err)
	}
	mine := defaultBank(t, f.s, f.user)
	banks, err := f.s.ItemBanks(ctx, f.user)
	if err != nil || len(banks) != 1 || banks[0].ID != mine || !banks[0].IsDefault || banks[0].Role != BankOwner || banks[0].Name != "" {
		t.Fatalf("a new account's banks = %+v, err %v", banks, err)
	}

	cells, err := f.s.CreateItemBank(ctx, f.user, "Cells", "Year 10 cell biology", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	if cells.Role != BankOwner || len(cells.Shares) != 1 || cells.Shares[0].WorkspaceID != f.ws.ID || cells.Shares[0].Role != "editor" {
		t.Fatalf("made from the workspace = %+v", cells)
	}
	if _, err := f.s.CreateItemBank(ctx, f.user, "Algebra", "", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.CreateItemBankQuestion(ctx, editor, cells.ID, bankQuestion(t, "q1", "Explain turgor"), []string{"osmosis", "plants"}); err != nil {
		t.Fatalf("the workspace's editor adds: %v", err)
	}
	if _, err := f.s.CreateItemBankQuestion(ctx, f.user, cells.ID, bankQuestion(t, "q2", "Name the organelle"), []string{"cells", "osmosis"}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.ListItemBankQuestions(ctx, viewer, cells.ID, ItemBankFilter{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("the workspace's viewer reads: err %v", err)
	}

	page, err := f.s.ListItemBankQuestions(ctx, editor, cells.ID, ItemBankFilter{Limit: 1})
	if err != nil || page.Total != 2 || !slices.Equal(bankQuestionIDs(page), []string{"q2"}) || page.NextCursor == "" {
		t.Fatalf("first page = %v (total %d), err %v", bankQuestionIDs(page), page.Total, err)
	}
	oldest, err := f.s.ListItemBankQuestions(ctx, editor, cells.ID, ItemBankFilter{Ascending: true})
	if err != nil || !slices.Equal(bankQuestionIDs(oldest), []string{"q1", "q2"}) || oldest.Items[0].Number != 2 || oldest.Items[1].Number != 1 {
		t.Fatalf("oldest first = %+v, err %v", oldest.Items, err)
	}
	found, err := f.s.ListItemBankQuestions(ctx, f.user, cells.ID, ItemBankFilter{Query: "OSMOSIS", Tags: []string{"plants", "none"}})
	if err != nil || found.Total != 1 || !slices.Equal(bankQuestionIDs(found), []string{"q1"}) || found.Items[0].Number != 2 {
		t.Fatalf("search = %+v, err %v", found.Items, err)
	}
	// By id, as by search and in either order, a question keeps its number.
	named, err := f.s.ListItemBankQuestions(ctx, editor, cells.ID, ItemBankFilter{IDs: []string{found.Items[0].ID}})
	if err != nil || len(named.Items) != 1 || named.Items[0].Number != 2 {
		t.Fatalf("by id = %+v, err %v", named.Items, err)
	}
	if tags, err := f.s.ItemBankTags(ctx, editor, cells.ID); err != nil ||
		!slices.Equal(tags, []ItemBankTag{{"cells", 1}, {"osmosis", 2}, {"plants", 1}}) {
		t.Fatalf("tags = %v, err %v", tags, err)
	}

	// The editor's list: their default, then the shared bank.
	theirs, err := f.s.ItemBanks(ctx, editor)
	if err != nil || len(theirs) != 2 || !theirs[0].IsDefault || theirs[1].ID != cells.ID ||
		theirs[1].Role != BankEditor || theirs[1].Count != 2 || len(theirs[1].Shares) != 0 || theirs[1].Owner.Name == "" {
		t.Fatalf("the editor's banks = %+v, err %v", theirs, err)
	}
	ours, err := f.s.ItemBanks(ctx, f.user)
	if err != nil || len(ours) != 3 || ours[0].ID != mine || ours[1].Name != "Algebra" || ours[2].Name != "Cells" {
		t.Fatalf("the owner's banks = %+v, err %v", ours, err)
	}
	shared, err := f.s.WorkspaceItemBanks(ctx, editor, f.ws.ID)
	if err != nil || len(shared) != 1 || shared[0].ID != cells.ID || shared[0].WorkspaceRole != "editor" {
		t.Fatalf("the workspace's banks = %+v, err %v", shared, err)
	}
	if _, err := f.s.WorkspaceItemBanks(ctx, viewer, f.ws.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a viewer lists the workspace's banks: err %v", err)
	}

	// A view share lets the editor read, not write; only the owner manages.
	if _, err := f.s.ShareItemBank(ctx, f.user, cells.ID, f.ws.ID, "viewer"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.ListItemBankQuestions(ctx, editor, cells.ID, ItemBankFilter{}); err != nil {
		t.Fatalf("a view share reads: %v", err)
	}
	if _, err := f.s.CreateItemBankQuestion(ctx, editor, cells.ID, bankQuestion(t, "q3", "Mine"), nil); !errors.Is(err, ErrForbidden) {
		t.Fatalf("a view share writes: err %v", err)
	}
	if _, err := f.s.UpdateItemBank(ctx, editor, cells.ID, ItemBankPatch{Description: new(string)}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("a shared reader edits the settings: err %v", err)
	}
	renamed := "Cell biology"
	if bank, err := f.s.UpdateItemBank(ctx, f.user, cells.ID, ItemBankPatch{Name: &renamed}); err != nil || bank.Name != renamed || bank.Description != "Year 10 cell biology" {
		t.Fatalf("renamed = %+v, err %v", bank, err)
	}
	if _, err := f.s.UpdateItemBank(ctx, f.user, mine, ItemBankPatch{Name: &renamed}); !errors.Is(err, ErrDefaultItemBank) {
		t.Fatalf("rename the default: err %v", err)
	}
	if err := f.s.DeleteItemBank(ctx, f.user, mine); !errors.Is(err, ErrDefaultItemBank) {
		t.Fatalf("delete the default: err %v", err)
	}
	if err := f.s.UnshareItemBank(ctx, f.user, cells.ID, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.GetItemBank(ctx, editor, cells.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unshared, the editor reads: err %v", err)
	}
	if err := f.s.DeleteItemBank(ctx, f.user, cells.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.GetItemBank(ctx, f.user, cells.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted: err %v", err)
	}
}

// A link bank admits whoever redeemed its signed link as a viewer; making it
// private again clears the grants.
func TestItemBankLinkGrants(t *testing.T) {
	f := newStudyFixture(t, "item-bank-link")
	ctx := context.Background()
	other := newBlobTestUser(t, f.s, "item-bank-link-other")
	bank, err := f.s.CreateItemBank(ctx, f.user, "Past papers", "", "")
	if err != nil {
		t.Fatal(err)
	}
	link := BankLink
	bank, err = f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &link})
	if err != nil || !strings.HasPrefix(bank.SharePath, "/open/"+bank.ID+".") {
		t.Fatalf("link bank = %+v, err %v", bank, err)
	}
	if _, err := f.s.GetItemBank(ctx, other, bank.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("before the link: err %v", err)
	}
	out, err := f.s.RedeemShareToken(ctx, other, strings.TrimPrefix(bank.SharePath, "/open/"))
	if err != nil || out.Kind != "bank" || out.ID != bank.ID {
		t.Fatalf("redeemed = %+v, err %v", out, err)
	}
	if got, err := f.s.GetItemBank(ctx, other, bank.ID); err != nil || got.Role != BankViewer || got.SharePath != "" {
		t.Fatalf("after the link = %+v, err %v", got, err)
	}
	private := BankPrivate
	if _, err := f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &private}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.GetItemBank(ctx, other, bank.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("private again: err %v", err)
	}
}

// A public bank admits every signed-in account as a viewer with no grant:
// they read it and copy out of it (into their bank, a duplicate, a quiz) but
// change nothing, and it stays out of their bank list (publicOnly) unless
// they reach it otherwise, as by its link, which keeps working while public
// and is remembered when redeemed then. Narrowed to link, it keeps its link
// holders; made private, it shuts everyone out again.
func TestItemBankPublic(t *testing.T) {
	f := newStudyFixture(t, "item-bank-public")
	ctx := context.Background()
	stranger := newBlobTestUser(t, f.s, "item-bank-public-stranger")
	holder := newBlobTestUser(t, f.s, "item-bank-public-holder")
	late := newBlobTestUser(t, f.s, "item-bank-public-late")
	bank, err := f.s.CreateItemBank(ctx, f.user, "Past papers", "", "")
	if err != nil {
		t.Fatal(err)
	}
	q, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q1", "Define osmosis"), []string{"osmosis"})
	if err != nil {
		t.Fatal(err)
	}
	link, public := BankLink, BankPublic
	bank, err = f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &link})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.RedeemShareToken(ctx, holder, strings.TrimPrefix(bank.SharePath, "/open/")); err != nil {
		t.Fatal(err)
	}
	if bank, err = f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &public}); err != nil ||
		bank.Privacy != BankPublic || bank.PublicOnly || !strings.HasPrefix(bank.SharePath, "/open/") {
		t.Fatalf("made public = %+v, err %v", bank, err)
	}

	// Its owner's id finds their other public banks ("More from").
	got, err := f.s.GetItemBank(ctx, stranger, bank.ID)
	if err != nil || got.Role != BankViewer || !got.PublicOnly || got.SharePath != "" || got.Count != 1 || got.Owner.ID != f.user {
		t.Fatalf("a stranger's read = %+v, err %v", got, err)
	}
	if listed, err := f.s.ItemBanks(ctx, stranger); err != nil || slices.ContainsFunc(listed, func(b ItemBank) bool { return b.ID == bank.ID }) {
		t.Fatalf("the stranger's banks = %+v, err %v", listed, err)
	}
	if _, err := f.s.RedeemShareToken(ctx, late, strings.TrimPrefix(bank.SharePath, "/open/")); err != nil {
		t.Fatal(err)
	}
	for _, who := range []string{holder, late} {
		if listed, err := f.s.ItemBanks(ctx, who); err != nil || !slices.ContainsFunc(listed, func(b ItemBank) bool {
			return b.ID == bank.ID && b.Role == BankViewer && !b.PublicOnly
		}) {
			t.Fatalf("%s's banks = %+v, err %v", who, listed, err)
		}
	}
	if page, err := f.s.ListItemBankQuestions(ctx, stranger, bank.ID, ItemBankFilter{}); err != nil || page.Total != 1 {
		t.Fatalf("the stranger's questions = %+v, err %v", page, err)
	}
	if ids, _, err := f.s.CopyItemBankQuestions(ctx, stranger, bank.ID, defaultBank(t, f.s, stranger), []string{q.ID}, false); err != nil || len(ids) != 1 {
		t.Fatalf("copied into the stranger's bank = %v, err %v", ids, err)
	}
	if copied, err := f.s.DuplicateItemBank(ctx, stranger, bank.ID, ""); err != nil || copied.Role != BankOwner || copied.Count != 1 {
		t.Fatalf("duplicated = %+v, err %v", copied, err)
	}
	own, err := f.s.CreateWorkspace(ctx, stranger, WorkspaceCreate{Name: "Mine", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: stranger, BankID: bank.ID, WorkspaceID: own.ID,
		WorkspaceName: own.Name, QuestionIDs: []string{q.ID}, Title: "From a public bank"}); err != nil {
		t.Fatalf("a quiz from the public bank: %v", err)
	}
	if _, err := f.s.CreateItemBankQuestion(ctx, stranger, bank.ID, bankQuestion(t, "q2", "Mine"), nil); !errors.Is(err, ErrForbidden) {
		t.Fatalf("a stranger adds: err %v", err)
	}

	if _, err := f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &link}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.GetItemBank(ctx, stranger, bank.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("narrowed to link, the stranger reads: err %v", err)
	}
	for _, who := range []string{holder, late} {
		if got, err := f.s.GetItemBank(ctx, who, bank.ID); err != nil || got.PublicOnly {
			t.Fatalf("narrowed to link, %s reads %+v, err %v", who, got, err)
		}
	}

	private := BankPrivate
	if _, err := f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &private}); err != nil {
		t.Fatal(err)
	}
	for _, who := range []string{stranger, holder, late} {
		if _, err := f.s.GetItemBank(ctx, who, bank.ID); !errors.Is(err, ErrNotFound) {
			t.Fatalf("private again, %s reads: err %v", who, err)
		}
	}
}

// Duplicate copies a bank the caller reads into a new bank of theirs, images
// charged to them; Copy to bank copies picks into a bank they edit, and Move
// also takes them out of a bank they edit.
func TestItemBankDuplicateCopyAndMove(t *testing.T) {
	f := newStudyFixture(t, "item-bank-copy")
	ctx := context.Background()
	reader := newBlobTestUser(t, f.s, "item-bank-copy-reader")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,$2,'editor')`, f.ws.ID, reader); err != nil {
		t.Fatal(err)
	}
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Paper", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	source := readyAsset(t, f.s, quiz.ID, f.user, "image")
	image := map[string]any{"type": "image", "image": map[string]any{"assetId": source}, "width": 10.0, "height": 10.0}
	bank, err := f.s.CreateItemBank(ctx, f.user, "Cells", "Year 10", "")
	if err != nil {
		t.Fatal(err)
	}
	pictured, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q1", "Label it", image), []string{"cells"})
	if err != nil {
		t.Fatal(err)
	}
	plain, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q2", "Define osmosis"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.ShareItemBank(ctx, f.user, bank.ID, f.ws.ID, "viewer"); err != nil {
		t.Fatal(err)
	}

	copy, err := f.s.DuplicateItemBank(ctx, reader, bank.ID, "")
	if err != nil || copy.Name != "Cells copy" || copy.Description != "Year 10" || copy.Role != BankOwner || copy.Count != 2 {
		t.Fatalf("duplicate = %+v, err %v", copy, err)
	}
	copied, err := f.s.ListItemBankQuestions(ctx, reader, copy.ID, ItemBankFilter{})
	if err != nil || !slices.Equal(bankQuestionIDs(copied), []string{"q2", "q1"}) {
		t.Fatalf("the copy's questions = %v, err %v", bankQuestionIDs(copied), err)
	}
	assetID := copied.Items[1].Question["stem"].([]any)[0].(map[string]any)["image"].(map[string]any)["assetId"].(string)
	if asset, err := f.s.GetEditorAsset(ctx, assetID); err != nil || asset.UserID != reader || asset.BankQuestionID != copied.Items[1].ID {
		t.Fatalf("the copy's image = %+v, err %v", asset, err)
	}

	// A default bank's duplicate is named for whose it is.
	mine := defaultBank(t, f.s, f.user)
	theirs := defaultBank(t, f.s, reader)
	if _, err := f.s.ShareItemBank(ctx, f.user, mine, f.ws.ID, "viewer"); err != nil {
		t.Fatal(err)
	}
	for bankID, want := range map[string]string{mine: "Blob Test’s bank copy", theirs: "My bank copy"} {
		if dup, err := f.s.DuplicateItemBank(ctx, reader, bankID, ""); err != nil || dup.Name != want {
			t.Fatalf("duplicate of a default = %+v, err %v; want %q", dup, err, want)
		}
	}

	if ids, _, err := f.s.CopyItemBankQuestions(ctx, reader, bank.ID, theirs, []string{plain.ID}, false); err != nil || len(ids) != 1 {
		t.Fatalf("copy picks = %v, err %v", ids, err)
	}
	if _, _, err := f.s.CopyItemBankQuestions(ctx, reader, bank.ID, theirs, []string{plain.ID}, true); !errors.Is(err, ErrForbidden) {
		t.Fatalf("a viewer moves out: err %v", err)
	}
	if _, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, bank.ID, []string{plain.ID}, false); !errors.Is(err, ErrSameItemBank) {
		t.Fatalf("copy into the same bank: err %v", err)
	}
	if ids, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, []string{pictured.ID, plain.ID}, true); err != nil || len(ids) != 2 {
		t.Fatalf("move = %v, err %v", ids, err)
	}
	if left, err := f.s.GetItemBank(ctx, f.user, bank.ID); err != nil || left.Count != 0 {
		t.Fatalf("after the move = %+v, err %v", left, err)
	}
	moved, err := f.s.ListItemBankQuestions(ctx, f.user, mine, ItemBankFilter{})
	if err != nil || !slices.Equal(bankQuestionIDs(moved), []string{"q2", "q1"}) {
		t.Fatalf("moved = %v, err %v", bankQuestionIDs(moved), err)
	}
}

// An account owns at most its plan's banks, its default included: a Free
// account's sixth is refused.
func TestItemBankCap(t *testing.T) {
	f := newStudyFixture(t, "item-bank-cap")
	ctx := context.Background()
	for range mustPlanLimits(t, f.s, PlanFree).ItemBanks - 1 {
		if _, err := f.s.CreateItemBank(ctx, f.user, "Bank", "", ""); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.s.CreateItemBank(ctx, f.user, "One more", "", ""); !errors.Is(err, ErrTooManyItemBanks) {
		t.Fatalf("past the cap: err %v", err)
	}
}

// A bank holds at most its owner's plan's questions, whoever adds them: a
// Free owner's bank refuses its 101st, made or copied in; a Pro owner's bank
// takes a Free editor's past it; a Free caller's duplicate of a bank past
// their cap is refused whole.
func TestItemBankQuestionCapIsTheOwnersPlan(t *testing.T) {
	f := newStudyFixture(t, "item-bank-full")
	ctx := context.Background()
	free := mustPlanLimits(t, f.s, PlanFree).BankQuestions
	fill := func(bankID string, n int) {
		t.Helper()
		if _, err := f.s.pool.Exec(ctx, `INSERT INTO item_bank_questions (id, bank_id, question)
			SELECT 'bq_fill' || n || $1, $1, '{}' FROM generate_series(1, $2) n`, bankID, n); err != nil {
			t.Fatal(err)
		}
	}
	full := defaultBank(t, f.s, f.user)
	fill(full, free)
	other, err := f.s.CreateItemBank(ctx, f.user, "Other", "", "")
	if err != nil {
		t.Fatal(err)
	}
	q, err := f.s.CreateItemBankQuestion(ctx, f.user, other.ID, bankQuestion(t, "q1", "One more"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.CreateItemBankQuestion(ctx, f.user, full, bankQuestion(t, "q2", "One more"), nil); !errors.Is(err, ErrTooManyBankQuestions) {
		t.Fatalf("a question into a full bank: err %v", err)
	}
	if _, _, err := f.s.CopyItemBankQuestions(ctx, f.user, other.ID, full, []string{q.ID}, false); !errors.Is(err, ErrTooManyBankQuestions) {
		t.Fatalf("copy into a full bank: err %v", err)
	}

	pro := newBlobTestUser(t, f.s, "item-bank-full-pro")
	if err := f.s.UpsertSubscription(ctx, proSubscription(pro, uid("sub"), time.Now().Unix())); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,$2,'editor')`, f.ws.ID, pro); err != nil {
		t.Fatal(err)
	}
	theirs, err := f.s.CreateItemBank(ctx, pro, "Pro bank", "", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	fill(theirs.ID, free-1)
	if _, err := f.s.CreateItemBankQuestion(ctx, f.user, theirs.ID, bankQuestion(t, "q3", "The last a Free bank holds"), nil); err != nil {
		t.Fatal(err)
	}
	if ids, _, err := f.s.CopyItemBankQuestions(ctx, f.user, other.ID, theirs.ID, []string{q.ID}, false); err != nil || len(ids) != 1 {
		t.Fatalf("a Free editor's copy into a Pro owner's bank past the Free cap = %v, err %v", ids, err)
	}
	if _, err := f.s.DuplicateItemBank(ctx, f.user, theirs.ID, ""); !errors.Is(err, ErrTooManyBankQuestions) {
		t.Fatalf("a Free caller duplicates %d questions: err %v", free+1, err)
	}
}

// A copy reads its questions bankCopyBatchBytes at a time and keeps their
// newest-first order across batches.
func TestItemBankCopyInBatches(t *testing.T) {
	f := newStudyFixture(t, "item-bank-batches")
	ctx := context.Background()
	bank, err := f.s.CreateItemBank(ctx, f.user, "Passages", "", "")
	if err != nil {
		t.Fatal(err)
	}
	// Three questions of 0.6 batches each: three batches.
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO item_bank_questions (id, bank_id, question, created_at)
		SELECT 'bq_batch' || n || $1, $1, jsonb_build_object('id', 'q' || n, 'pad', repeat('x', $2)),
			now() - make_interval(mins => n) FROM generate_series(1, 3) n`, bank.ID, bankCopyBatchBytes*6/10); err != nil {
		t.Fatal(err)
	}
	copy, err := f.s.DuplicateItemBank(ctx, f.user, bank.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	copied, err := f.s.ListItemBankQuestions(ctx, f.user, copy.ID, ItemBankFilter{})
	if err != nil || !slices.Equal(bankQuestionIDs(copied), []string{"q1", "q2", "q3"}) {
		t.Fatalf("the copy = %v, err %v", bankQuestionIDs(copied), err)
	}
}

// A bank is shared with at most ItemBankSharesPerBank workspaces; a share
// already there still changes its role.
func TestItemBankShareCap(t *testing.T) {
	f := newStudyFixture(t, "item-bank-shares")
	ctx := context.Background()
	bank, err := f.s.CreateItemBank(ctx, f.user, "Cells", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `WITH made AS (INSERT INTO workspaces (id, user_id, name)
			SELECT 'ws_share' || n || $2, $1, 'Class ' || n FROM generate_series(1, $3) n RETURNING id)
		INSERT INTO item_bank_shares (bank_id, workspace_id, role) SELECT $2, id, 'viewer' FROM made`,
		f.user, bank.ID, ItemBankSharesPerBank); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.ShareItemBank(ctx, f.user, bank.ID, f.ws.ID, "viewer"); !errors.Is(err, ErrTooManyItemBankShares) {
		t.Fatalf("past the cap: err %v", err)
	}
	if got, err := f.s.ShareItemBank(ctx, f.user, bank.ID, "ws_share1"+bank.ID, "editor"); err != nil || len(got.Shares) != ItemBankSharesPerBank {
		t.Fatalf("a role change at the cap = %d shares, err %v", len(got.Shares), err)
	}
}

// A frozen account keeps the removals and narrowing (delete a bank or a
// question, unshare, make private) but adds nothing (share, add a question,
// make public).
func TestItemBankFrozenAccountKeepsRemovals(t *testing.T) {
	f := newStudyFixture(t, "item-bank-frozen")
	ctx := context.Background()
	bank, err := f.s.CreateItemBank(ctx, f.user, "Cells", "", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	q, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q1", "Define osmosis"), nil)
	if err != nil {
		t.Fatal(err)
	}
	link, public := BankLink, BankPublic
	if _, err := f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &public}); err != nil {
		t.Fatal(err)
	}
	pushFrozen(t, f.s, f.user, f.ws.ID)

	_, err = f.s.ShareItemBank(ctx, f.user, bank.ID, f.ws.ID, "viewer")
	wantOverQuotaLock(t, "share", err)
	_, err = f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q2", "One more"), nil)
	wantOverQuotaLock(t, "add a question", err)
	// Public to link narrows; link back to public widens.
	if got, err := f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &link}); err != nil || got.Privacy != BankLink {
		t.Fatalf("narrow to link = %+v, err %v", got, err)
	}
	_, err = f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &public})
	wantOverQuotaLock(t, "make public", err)

	private := BankPrivate
	if got, err := f.s.UpdateItemBank(ctx, f.user, bank.ID, ItemBankPatch{Privacy: &private}); err != nil || got.Privacy != BankPrivate {
		t.Fatalf("make private = %+v, err %v", got, err)
	}
	if err := f.s.UnshareItemBank(ctx, f.user, bank.ID, f.ws.ID); err != nil {
		t.Fatalf("unshare: %v", err)
	}
	if err := f.s.DeleteItemBankQuestion(ctx, f.user, bank.ID, q.ID); err != nil {
		t.Fatalf("delete a question: %v", err)
	}
	if err := f.s.DeleteItemBank(ctx, f.user, bank.ID); err != nil {
		t.Fatalf("delete the bank: %v", err)
	}
}

// A suspended owner's bank reaches only them; a deletion-pending or deleted
// owner's reaches nobody. A suspended workspace owner's bank list keeps only
// the banks they still reach (their own).
func TestItemBankOwnerLifecycle(t *testing.T) {
	f := newStudyFixture(t, "item-bank-owner")
	ctx := context.Background()
	editor := newBlobTestUser(t, f.s, "item-bank-owner-editor")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,$2,'editor')`, f.ws.ID, editor); err != nil {
		t.Fatal(err)
	}
	ours, err := f.s.CreateItemBank(ctx, f.user, "Ours", "", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.CreateItemBank(ctx, editor, "Theirs", "", f.ws.ID); err != nil {
		t.Fatal(err)
	}
	reaches := func(who string) bool {
		t.Helper()
		_, err := f.s.GetItemBank(ctx, who, ours.ID)
		if err != nil && !errors.Is(err, ErrNotFound) {
			t.Fatal(err)
		}
		return err == nil
	}
	if !reaches(editor) {
		t.Fatal("the shared editor does not reach the bank")
	}

	if _, err := f.s.pool.Exec(ctx, `UPDATE users SET suspended_at=now(), suspended_reason='test' WHERE id=$1`, f.user); err != nil {
		t.Fatal(err)
	}
	if reaches(editor) || !reaches(f.user) {
		t.Fatalf("suspended: the editor reaches it %v, the owner %v", reaches(editor), reaches(f.user))
	}
	if listed, err := f.s.WorkspaceItemBanks(ctx, f.user, f.ws.ID); err != nil || len(listed) != 1 || listed[0].ID != ours.ID {
		t.Fatalf("a suspended workspace owner's bank list = %+v, err %v", listed, err)
	}
	for _, sql := range []string{
		`UPDATE users SET suspended_at=NULL, suspended_reason=NULL,
			deletion_requested_at=now(), purge_after=now()+interval '30 days' WHERE id=$1`,
		`UPDATE users SET deleted_at=now() WHERE id=$1`,
	} {
		if _, err := f.s.pool.Exec(ctx, sql, f.user); err != nil {
			t.Fatal(err)
		}
		if reaches(editor) {
			t.Fatalf("after %q the editor reaches it", sql)
		}
		if banks, err := f.s.ItemBanks(ctx, editor); err != nil || len(banks) != 2 {
			t.Fatalf("after %q the editor's banks = %+v, err %v", sql, banks, err)
		}
	}
}

// A move is refused rather than lose an image it cannot copy; a copy drops
// it, as before.
func TestItemBankMoveKeepsImages(t *testing.T) {
	f := newStudyFixture(t, "item-bank-move-images")
	ctx := context.Background()
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Paper", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	image := map[string]any{"type": "image", "image": map[string]any{"assetId": readyAsset(t, f.s, quiz.ID, f.user, "image")},
		"width": 10.0, "height": 10.0}
	bank, err := f.s.CreateItemBank(ctx, f.user, "Cells", "", "")
	if err != nil {
		t.Fatal(err)
	}
	pictured, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q1", "Label it", image), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE editor_assets SET status='pending', completed_at=NULL
		WHERE bank_question_id=$1`, pictured.ID); err != nil {
		t.Fatal(err)
	}
	mine := defaultBank(t, f.s, f.user)
	if _, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, []string{pictured.ID}, true); !errors.Is(err, ErrBankQuestionAssets) {
		t.Fatalf("move with an image it cannot copy: err %v", err)
	}
	if ids, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank.ID, mine, []string{pictured.ID}, false); err != nil || len(ids) != 1 {
		t.Fatalf("copy = %v, err %v", ids, err)
	}
	copied, err := f.s.ListItemBankQuestions(ctx, f.user, mine, ItemBankFilter{})
	if err != nil || len(copied.Items) != 1 || len(copied.Items[0].Question["stem"].([]any)) != 0 {
		t.Fatalf("the copy = %+v, err %v", copied.Items, err)
	}
	if left, err := f.s.GetItemBank(ctx, f.user, bank.ID); err != nil || left.Count != 1 {
		t.Fatalf("the source after the refused move = %+v, err %v", left, err)
	}
}

// A purged account's banks go with it, their shares too; questions it added
// to others' banks stay.
func TestItemBanksPurge(t *testing.T) {
	f := newStudyFixture(t, "item-bank-purge")
	ctx := context.Background()
	editor := newBlobTestUser(t, f.s, "item-bank-purge-editor")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,$2,'editor')`, f.ws.ID, editor); err != nil {
		t.Fatal(err)
	}
	ours, err := f.s.CreateItemBank(ctx, f.user, "Ours", "", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.CreateItemBankQuestion(ctx, editor, ours.ID, bankQuestion(t, "q1", "Theirs"), nil); err != nil {
		t.Fatal(err)
	}
	theirs, err := f.s.CreateItemBank(ctx, editor, "Theirs", "", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.RequestAccountDeletion(ctx, editor, true); err != nil {
		t.Fatal(err)
	}
	if err := f.s.PurgeUser(ctx, editor); err != nil {
		t.Fatal(err)
	}
	var banks, kept int
	if err := f.s.pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM item_banks WHERE user_id=$1),
		(SELECT count(*) FROM item_bank_questions WHERE bank_id=$2 AND created_by IS NULL)`, editor, ours.ID).Scan(&banks, &kept); err != nil {
		t.Fatal(err)
	}
	if banks != 0 || kept != 1 {
		t.Fatalf("after the purge: their banks %d, kept questions %d", banks, kept)
	}
	if _, err := f.s.GetItemBank(ctx, f.user, theirs.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("their shared bank: err %v", err)
	}
}

// Search tolerates typos as global search does: hits holding the query come
// first, newest first, then those with typos, and a hit with typos goes once
// searchFewHits closer hits are found. Its pages carry an offset.
func TestItemBankTypoSearch(t *testing.T) {
	f := newStudyFixture(t, "item-bank-typos")
	ctx := context.Background()
	bank := defaultBank(t, f.s, f.user)
	add := func(id, text string, age int) {
		t.Helper()
		q, err := f.s.CreateItemBankQuestion(ctx, f.user, bank, bankQuestion(t, id, text), nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.pool.Exec(ctx, `UPDATE item_bank_questions SET created_at = now() - make_interval(mins => $2) WHERE id=$1`, q.ID, age); err != nil {
			t.Fatal(err)
		}
	}
	search := func(query, cursor string, limit int) ItemBankPage {
		t.Helper()
		page, err := f.s.ListItemBankQuestions(ctx, f.user, bank, ItemBankFilter{Query: query, Limit: limit, Cursor: cursor})
		if err != nil {
			t.Fatal(err)
		}
		return page
	}
	ids := func(page ItemBankPage) []string {
		var out []string
		for _, item := range page.Items {
			out = append(out, item.Question["id"].(string))
		}
		return out
	}
	add("old", "Define turgor", 30)
	add("typo", "Explain turbor", 10)
	add("new", "Turgor in cells", 20)
	add("other", "Name the organelle", 5)

	first := search("turgor", "", 2)
	if first.Total != 3 || !slices.Equal(ids(first), []string{"new", "old"}) || first.NextCursor == "" {
		t.Fatalf("first page = %v (total %d)", ids(first), first.Total)
	}
	if next := search("turgor", first.NextCursor, 2); !slices.Equal(ids(next), []string{"typo"}) || next.NextCursor != "" {
		t.Fatalf("second page = %v", ids(next))
	}
	if _, err := f.s.ListItemBankQuestions(ctx, f.user, bank, ItemBankFilter{Query: "turgor", Cursor: encodeListCursor("x", searchCursor)}); !errors.Is(err, ErrInvalidCursor) {
		t.Fatalf("a bad search cursor: err %v", err)
	}

	add("third", "Turgor and wilting", 40)
	if page := search("turgor", "", 10); !slices.Equal(ids(page), []string{"new", "old", "third"}) || page.Total != 3 {
		t.Fatalf("with three exact hits = %v (total %d)", ids(page), page.Total)
	}
}

// Add to bank copies the quiz's images for the bank question, charged to who
// added it and readable only by the bank's readers; they go with the question.
func TestItemBankCopiesQuestionImages(t *testing.T) {
	f := newStudyFixture(t, "item-bank-images")
	ctx := context.Background()
	other := newBlobTestUser(t, f.s, "item-bank-images-other")
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Paper", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	source := readyAsset(t, f.s, quiz.ID, f.user, "image")
	image := map[string]any{"type": "image", "image": map[string]any{"assetId": source}, "width": 10.0, "height": 10.0}

	mine := defaultBank(t, f.s, f.user)
	item, err := f.s.CreateItemBankQuestion(ctx, f.user, mine, bankQuestion(t, "q1", "Label it", image), nil)
	if err != nil {
		t.Fatal(err)
	}
	copied := item.Question["stem"].([]any)[0].(map[string]any)["image"].(map[string]any)["assetId"].(string)
	asset, err := f.s.GetEditorAsset(ctx, copied)
	if err != nil || copied == source || asset.BankQuestionID != item.ID || asset.UserID != f.user {
		t.Fatalf("copy %s = %+v, err %v", copied, asset, err)
	}
	if ok, err := f.s.EditorAssetReadable(ctx, f.user, asset); err != nil || !ok {
		t.Fatalf("the owner reads the copy: %v, err %v", ok, err)
	}
	if ok, err := f.s.EditorAssetReadable(ctx, other, asset); err != nil || ok {
		t.Fatalf("someone else reads the copy: %v, err %v", ok, err)
	}
	// Saving it again keeps its own copy.
	again, err := f.s.UpdateItemBankQuestion(ctx, f.user, mine, item.ID, item.Question, []string{"labels"})
	if err != nil || again.Question["stem"].([]any)[0].(map[string]any)["image"].(map[string]any)["assetId"] != copied {
		t.Fatalf("saved again = %+v, err %v", again, err)
	}
	if err := f.s.DeleteItemBankQuestion(ctx, f.user, mine, item.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.GetEditorAsset(ctx, copied); !errors.Is(err, ErrNotFound) {
		t.Fatalf("the copy outlived its question: err %v", err)
	}
}

// An MCP agent's drawn canvas (Epo 2026-12-08): the board and picture the
// write's context carries become the bank question's own ready assets,
// charged to the caller, and its question names them.
func TestItemBankQuestionTakesDrawnCanvas(t *testing.T) {
	f := newStudyFixture(t, "item-bank-drawn")
	ctx := context.Background()
	board := DrawnBoard(boardjson.Board{JSON: json.RawMessage(`{"blocks":{}}`), Bytes: 120})
	image := DrawnAsset("image", "canvas.webp", "image/webp", ".webp", 300)
	canvas := map[string]any{"type": "canvas", "board": board.ID, "image": image.ID}
	drawn := WithDrawnAssets(ctx, []AgentAsset{board, image})
	item, err := f.s.CreateItemBankQuestion(drawn, f.user, defaultBank(t, f.s, f.user), bankQuestion(t, "q1", "Draw it", canvas), nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := item.Question["stem"].([]any)[0]; !reflect.DeepEqual(got, canvas) || len(item.Dropped) > 0 {
		t.Fatalf("stored %v, dropped %v", got, item.Dropped)
	}
	for _, want := range []AgentAsset{board, image} {
		asset, err := f.s.GetEditorAsset(ctx, want.ID)
		if err != nil || asset.BankQuestionID != item.ID || asset.UserID != f.user || asset.Purpose != want.Purpose ||
			asset.Status != "ready" || asset.ObjectPath != want.ObjectPath || asset.SizeBytes != want.SizeBytes {
			t.Fatalf("asset %s = %+v, err %v", want.ID, asset, err)
		}
	}
	// fetch on its board shows its picture (Epo 2026-12-10).
	stored, err := f.s.GetEditorAsset(ctx, board.ID)
	if err != nil {
		t.Fatal(err)
	}
	if named, err := f.s.QuestionCanvasImage(ctx, stored); err != nil || named != image.ID {
		t.Fatalf("picture = %q, err %v", named, err)
	}
}

// A quiz's drawn canvas names its picture in the quiz's content, which fetch
// on its board shows (Epo 2026-12-10).
func TestQuestionCanvasImageReadsTheQuiz(t *testing.T) {
	f := newStudyFixture(t, "question-canvas-image")
	ctx := context.Background()
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Forces", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	board, image := readyAsset(t, f.s, quiz.ID, f.user, "board"), readyAsset(t, f.s, quiz.ID, f.user, "image")
	raw, err := json.Marshal([]any{bankQuestion(t, "q1", "Draw it", map[string]any{"type": "canvas", "board": board, "image": image})})
	if err != nil {
		t.Fatal(err)
	}
	content, err := materialdoc.QuizDocument(raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET content=$2::jsonb WHERE id=$1`, quiz.ID, content); err != nil {
		t.Fatal(err)
	}
	if named, err := f.s.QuestionCanvasImage(ctx, EditorAsset{ID: board, MaterialID: quiz.ID}); err != nil || named != image {
		t.Fatalf("picture = %q, err %v", named, err)
	}
}

// From the bank copies the picked questions, in the order picked, into a new
// quiz with fresh ids; their images become the quiz's own, charged to the
// copier. A bank the caller does not read is not found.
func TestCreateQuizFromBankCopiesQuestionsAndImages(t *testing.T) {
	f := newStudyFixture(t, "item-bank-quiz")
	ctx := context.Background()
	editor := newBlobTestUser(t, f.s, "item-bank-quiz-editor")
	viewer := newBlobTestUser(t, f.s, "item-bank-quiz-viewer")
	if _, err := f.s.pool.Exec(ctx, `UPDATE workspaces SET kind='class' WHERE id=$1`, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	bank, err := f.s.CreateItemBank(ctx, f.user, "Class bank", "", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,$2,'editor'), ($1,$3,'viewer')`, f.ws.ID, editor, viewer); err != nil {
		t.Fatal(err)
	}
	paper, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Paper", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	source := readyAsset(t, f.s, paper.ID, f.user, "image")
	image := map[string]any{"type": "image", "image": map[string]any{"assetId": source}, "width": 10.0, "height": 10.0}
	first, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q1", "Label it", image), nil)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.s.CreateItemBankQuestion(ctx, f.user, bank.ID, bankQuestion(t, "q1", "Again"), nil)
	if err != nil {
		t.Fatal(err)
	}
	banked := first.Question["stem"].([]any)[0].(map[string]any)["image"].(map[string]any)["assetId"].(string)

	if _, _, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: viewer, BankID: bank.ID, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: []string{first.ID}, Title: "Theirs"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("the class's viewer copies from its bank: err %v", err)
	}
	// Made with its graded quiz (Epo 2026-11-16), which froze both questions.
	made, _, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: editor, BankID: bank.ID, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: []string{second.ID, first.ID}, Title: "From the bank",
		GradedQuiz: gradedForm(time.Now().Add(time.Hour)), Hidden: true})
	if err != nil {
		t.Fatal(err)
	}
	if !made.Hidden || made.OwnerUserID != editor || made.Kind != "quiz" || made.AssignmentID == "" {
		t.Fatalf("made = %+v", made)
	}
	graded, err := f.s.GetAssignment(ctx, editor, made.AssignmentID, time.Now())
	if err != nil || graded.Draft || graded.Questions != 2 {
		t.Fatalf("its graded quiz = %+v, err %v", graded, err)
	}
	quiz, err := f.s.GetQuiz(ctx, made.ID)
	if err != nil {
		t.Fatal(err)
	}
	var qs []map[string]any
	if err := json.Unmarshal(quiz.Questions, &qs); err != nil {
		t.Fatal(err)
	}
	// Both bank questions came from "q1": the copies get their own ids.
	if len(qs) != 2 || qs[0]["id"] == qs[1]["id"] || qs[0]["id"] == "q1" ||
		qs[0]["parts"].([]any)[0].(map[string]any)["blocks"].([]any)[0].(map[string]any)["text"] != "Again" {
		t.Fatalf("questions = %v", qs)
	}
	copied := qs[1]["stem"].([]any)[0].(map[string]any)["image"].(map[string]any)["assetId"].(string)
	asset, err := f.s.GetEditorAsset(ctx, copied)
	if err != nil || copied == banked || asset.MaterialID != made.ID || asset.UserID != editor || asset.BankQuestionID != "" {
		t.Fatalf("copy %s = %+v, err %v", copied, asset, err)
	}
	// The bank keeps its own image.
	if _, err := f.s.GetEditorAsset(ctx, banked); err != nil {
		t.Fatal(err)
	}
}

// A bank image is listed in its payer's Files (Epo 2026-11-14), as
// unreachable once they no longer read the bank; gone with their account, a
// copy into a quiz drops it rather than failing.
func TestBankImagesListAndGoMissing(t *testing.T) {
	f := newStudyFixture(t, "item-bank-payer")
	ctx := context.Background()
	editor := newBlobTestUser(t, f.s, "item-bank-payer-editor")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,$2,'editor')`, f.ws.ID, editor); err != nil {
		t.Fatal(err)
	}
	bank, err := f.s.CreateItemBank(ctx, f.user, "Shared", "", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	paper, err := f.s.CreateQuiz(ctx, Quiz{UserID: editor, Name: "Paper", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	source := readyAsset(t, f.s, paper.ID, editor, "image")
	image := map[string]any{"type": "image", "image": map[string]any{"assetId": source}, "width": 10.0, "height": 10.0}
	item, err := f.s.CreateItemBankQuestion(ctx, editor, bank.ID, bankQuestion(t, "q1", "Label it", image), nil)
	if err != nil {
		t.Fatal(err)
	}
	banked := item.Question["stem"].([]any)[0].(map[string]any)["image"].(map[string]any)["assetId"].(string)
	listed := func() *EditorAssetItem {
		t.Helper()
		page, err := f.s.ListItems(ctx, editor, ItemListFilter{Kinds: []string{"image"}})
		if err != nil {
			t.Fatal(err)
		}
		for _, row := range page.Items {
			if row.Embed != nil && row.Embed.ID == banked {
				return row.Embed
			}
		}
		return nil
	}
	if got := listed(); got == nil || !got.Bank || got.LostAccess || got.WorkspaceID != "" || got.MaterialID != "" {
		t.Fatalf("the bank image in Files = %+v", got)
	}
	if _, err := f.s.pool.Exec(ctx, `DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2`, f.ws.ID, editor); err != nil {
		t.Fatal(err)
	}
	if got := listed(); got == nil || !got.LostAccess || got.WorkspaceID != "" {
		t.Fatalf("the bank image after leaving = %+v", got)
	}

	// Their purge takes the image; the question copies without it.
	if _, err := f.s.pool.Exec(ctx, `DELETE FROM editor_assets WHERE user_id=$1`, editor); err != nil {
		t.Fatal(err)
	}
	made, _, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: f.user, BankID: bank.ID, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: []string{item.ID}, Title: "From the bank"})
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := f.s.GetQuiz(ctx, made.ID)
	if err != nil {
		t.Fatal(err)
	}
	var qs []map[string]any
	if err := json.Unmarshal(quiz.Questions, &qs); err != nil {
		t.Fatal(err)
	}
	if len(qs) != 1 || len(qs[0]["stem"].([]any)) != 0 {
		t.Fatalf("questions = %v", qs)
	}
}

// The editor's From the bank (Epo 2026-11-15) copies picked questions for an
// existing quiz, in the order picked, with fresh ids, and an image becomes the
// quiz's own editor asset. A bank holds no topics (Epo 2026-12-03), so a
// question's topics are dropped on the way in. The quiz's content is left to
// its rooms.
func TestItemBankCopiesIntoQuiz(t *testing.T) {
	f := newStudyFixture(t, "item-bank-into-quiz")
	ctx := context.Background()
	if _, err := f.s.pool.Exec(ctx, `UPDATE workspaces SET kind='class' WHERE id=$1`, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	cells, err := f.s.AddTopic(ctx, f.ws.ID, f.user, "Cells", "")
	if err != nil {
		t.Fatal(err)
	}
	bank := defaultBank(t, f.s, f.user)
	newQuiz := func(wsID, wsName string) Quiz {
		t.Helper()
		quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Paper", WorkspaceID: wsID, WorkspaceName: wsName,
			Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
		if err != nil {
			t.Fatal(err)
		}
		return quiz
	}
	paper := newQuiz(f.ws.ID, f.ws.Name)
	source := readyAsset(t, f.s, paper.ID, f.user, "image")
	image := map[string]any{"type": "image", "image": map[string]any{"assetId": source}, "width": 10.0, "height": 10.0}
	pictured := bankQuestion(t, "q1", "Label it", image)
	pictured["topicIds"] = []any{cells.ID}
	first, err := f.s.CreateItemBankQuestion(ctx, f.user, bank, pictured, nil)
	if err != nil || first.Question["topicIds"] != nil {
		t.Fatalf("banked = %+v, err %v", first, err)
	}
	second, err := f.s.CreateItemBankQuestion(ctx, f.user, bank, bankQuestion(t, "q1", "Again"), nil)
	if err != nil {
		t.Fatal(err)
	}

	result, err := f.s.CopyBankQuestionsToQuiz(ctx, f.user, paper.ID, bank, []string{second.ID, first.ID})
	if err != nil {
		t.Fatal(err)
	}
	copies := result.Questions
	if len(copies) != 2 || copies[0]["id"] == copies[1]["id"] || copies[1]["id"] == "q1" ||
		copies[0]["parts"].([]any)[0].(map[string]any)["blocks"].([]any)[0].(map[string]any)["text"] != "Again" ||
		copies[1]["parts"].([]any)[0].(map[string]any)["id"] == "p1" || copies[1]["topicIds"] != nil {
		t.Fatalf("copies = %v", copies)
	}
	copied := copies[1]["stem"].([]any)[0].(map[string]any)["image"].(map[string]any)["assetId"].(string)
	asset, err := f.s.GetEditorAsset(ctx, copied)
	if err != nil || asset.MaterialID != paper.ID || asset.WorkspaceID != f.ws.ID || asset.UserID != f.user || asset.BankQuestionID != "" {
		t.Fatalf("copy %s = %+v, err %v", copied, asset, err)
	}

}
