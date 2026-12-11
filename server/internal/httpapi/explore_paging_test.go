package httpapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

// keyedQuestion is a question with every kind of key: an mcq's correct option
// and solution, an open part's accepted answer and mark scheme, the last three
// holding "secret".
const keyedQuestion = `{"id":"q1","stem":[{"type":"text","text":"Cells"}],"layout":"paper","labels":"letters","parts":[
	{"id":"p1","blocks":[{"type":"text","text":"Which organelle?"}],"answer":{"type":"mcq","options":["Nucleus","Mitochondrion"],"correct":[1]},"marks":1,
		"solution":[{"type":"text","text":"secret-solution"}]},
	{"id":"p2","blocks":[{"type":"text","text":"Explain it"}],"answer":{"type":"open","accepted":["secret-answer"]},"marks":1,
		"markscheme":[{"text":"secret-scheme","marks":1}],"solution":[]}]}`

// noKeys fails when an Explore answer carries any of keyedQuestion's keys.
func noKeys(t *testing.T, what, body string) {
	t.Helper()
	for _, key := range []string{"secret", `"correct"`, `"accepted"`, `"markscheme"`, `"solution"`} {
		if strings.Contains(body, key) {
			t.Fatalf("%s carries %s: %.500s", what, key, body)
		}
	}
}

// TestExploreServesPagesFromThePreview (security regression: rate-limit audit
// H5). Explore answers pages of at most 50 with a cursor to the next, and
// quizzes come from their stored preview: a question count and the first
// question as a card shows it, no questions and no keys. A malformed cursor is
// a 400, a limit past 50 and match without q are 422s.
func TestExploreServesPagesFromThePreview(t *testing.T) {
	h, st, _ := openGradingAPI(t, "full")
	ctx := context.Background()
	created := map[string]bool{}
	t.Cleanup(func() {
		for id := range created {
			_, _ = st.Pool().Exec(ctx, `DELETE FROM materials WHERE id=$1`, id)
		}
	})
	for range store.ExplorePageSize + 1 {
		q, err := st.CreateQuiz(ctx, store.Quiz{UserID: "u_owner", Name: "Explore page", Questions: json.RawMessage(`[` + keyedQuestion + `]`), Privacy: store.PrivacyPublic})
		if err != nil {
			t.Fatal(err)
		}
		created[q.ID] = true
	}
	var marked string
	for id := range created {
		marked = id
		break
	}
	if _, err := st.Pool().Exec(ctx, `UPDATE materials SET preview=jsonb_set(preview, '{questionCount}', '7') WHERE id=$1`, marked); err != nil {
		t.Fatal(err)
	}

	seen := map[string]int{}
	cursor, pages := "", 0
	for {
		path := "/api/explore?kind=quiz&author=u_owner"
		if cursor != "" {
			path += "&cursor=" + url.QueryEscape(cursor)
		}
		rec := doReq(t, h, http.MethodGet, path, "u_other", nil)
		var page struct {
			Items []struct {
				ID            string
				QuestionCount *int
			}
			NextCursor string
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &page) != nil {
			t.Fatalf("explore page %d → %d %.300s", pages, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), `"questions"`) || !strings.Contains(rec.Body.String(), "Which organelle?") {
			t.Fatalf("explore page %d: want the preview's first question, no questions: %.500s", pages, rec.Body.String())
		}
		noKeys(t, "an explore page", rec.Body.String())
		if len(page.Items) > store.ExplorePageSize || (page.NextCursor != "" && len(page.Items) != store.ExplorePageSize) {
			t.Fatalf("explore page %d holds %d items (next %q)", pages, len(page.Items), page.NextCursor)
		}
		for _, item := range page.Items {
			if seen[item.ID]++; seen[item.ID] > 1 {
				t.Fatalf("quiz %s listed again on page %d", item.ID, pages)
			}
			if item.ID == marked && (item.QuestionCount == nil || *item.QuestionCount != 7) {
				t.Fatalf("question count %v, want the preview's 7", item.QuestionCount)
			}
		}
		pages++
		if cursor = page.NextCursor; cursor == "" {
			break
		}
	}
	if pages < 2 {
		t.Fatalf("%d public quizzes fit one page", len(seen))
	}
	for id := range created {
		if seen[id] != 1 {
			t.Fatalf("quiz %s missing from the pages", id)
		}
	}
	for path, want := range map[string]int{
		"/api/explore?kind=quiz&cursor=nope":   http.StatusBadRequest,
		"/api/explore?kind=quiz&limit=51":      http.StatusUnprocessableEntity,
		"/api/explore?kind=quiz&sort=match":    http.StatusUnprocessableEntity,
		"/api/explore?kind=quiz&sort=match&q=": http.StatusUnprocessableEntity,
		"/api/explore":                         http.StatusUnprocessableEntity,
	} {
		if rec := doReq(t, h, http.MethodGet, path, "u_other", nil); rec.Code != want {
			t.Fatalf("%s → %d, want %d", path, rec.Code, want)
		}
	}
}

// A public bank is on Explore with its newest question key-free; any
// signed-in account opens it as a viewer reaching it only because it is
// public (publicOnly), and its tags come with their question counts.
func TestExplorePublicBank(t *testing.T) {
	h, st, _ := openGradingAPI(t, "full")
	ctx := context.Background()
	bank, err := st.CreateItemBank(ctx, "u_owner", "Explore drills", "", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = st.Pool().Exec(ctx, `DELETE FROM item_banks WHERE id=$1`, bank.ID) })
	var question map[string]any
	if err := json.Unmarshal([]byte(keyedQuestion), &question); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateItemBankQuestion(ctx, "u_owner", bank.ID, question, []string{"cells"}); err != nil {
		t.Fatal(err)
	}
	if rec := doReq(t, h, http.MethodPatch, "/api/item-banks/"+bank.ID, "u_owner", map[string]any{"privacy": "public"}); rec.Code != http.StatusOK {
		t.Fatalf("make public → %d %s", rec.Code, rec.Body.String())
	}

	rec := doReq(t, h, http.MethodGet, "/api/explore?kind=bank&author=u_owner&q=explre+drills&sort=match", "u_other", nil)
	var page struct {
		Items []struct {
			ID            string
			QuestionCount int
			Question      map[string]any
		}
		Counts struct{ All, Bank int }
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &page) != nil || len(page.Items) != 1 ||
		page.Items[0].ID != bank.ID || page.Items[0].QuestionCount != 1 || page.Items[0].Question == nil || page.Counts.Bank != 1 {
		t.Fatalf("explore banks → %d %.500s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "Which organelle?") {
		t.Fatalf("the bank card lacks its question: %s", rec.Body.String())
	}
	noKeys(t, "the bank card", rec.Body.String())

	rec = doReq(t, h, http.MethodGet, "/api/item-banks/"+bank.ID, "u_other", nil)
	var got struct {
		Role       string
		PublicOnly bool
	}
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.Role != "viewer" || !got.PublicOnly {
		t.Fatalf("a stranger opens the bank → %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodGet, "/api/item-banks/"+bank.ID+"/tags", "u_other", nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `{"name":"cells","count":1}`) {
		t.Fatalf("tags → %d %s", rec.Code, rec.Body.String())
	}
}
