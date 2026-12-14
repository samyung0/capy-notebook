package httpapi_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/pipeline"
)

func TestCodingAssignment(t *testing.T) {
	h := openShareAPI(t, pipeline.New("http://127.0.0.1:1", ""))
	classForTest(t)
	q := map[string]any{"id": "q1", "layout": "paper", "labels": "letters", "stem": []any{}, "parts": []any{map[string]any{
		"id": "p1", "blocks": []any{map[string]any{"type": "text", "text": "Uppercase the input."}}, "solution": []any{}, "marks": 3,
		"answer": map[string]any{"type": "coding", "language": "python", "starter": "def solve(s): pass",
			"samples": []any{map[string]any{"input": "one", "expected": "ONE"}},
			"hidden":  []any{map[string]any{"input": "two", "expected": "TWO"}, map[string]any{"input": "secret", "expected": "SECRET"}}},
	}}}
	form := gradedQuizForm("Code", "manual")
	form["allowUploads"] = true
	if rec := postGradedQuiz(t, h, "u_owner", []any{q}, form); rec.Code != 422 {
		t.Fatalf("upload option: %d %s", rec.Code, rec.Body)
	}
	form["allowUploads"] = false
	id, _ := makeGradedQuiz(t, h, "u_owner", []any{q}, form)
	started := doReq(t, h, http.MethodPost, "/api/assignments/"+id+"/start", "u_viewer", map[string]any{})
	var attempt struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(started.Body.Bytes(), &attempt); err != nil || attempt.ID == "" || strings.Contains(started.Body.String(), "secret") {
		t.Fatal(started.Body)
	}
	path := "/api/assignment-attempts/" + attempt.ID
	answer := map[string]any{"source": "def solve(s): return s.upper()"}
	// Hidden inputs wait for the submit, and a submit carries code only.
	if rec := doReq(t, h, http.MethodGet, path+"/coding-inputs", "u_viewer", nil); rec.Code != 404 {
		t.Fatal(rec.Code, rec.Body)
	}
	withOutputs := map[string]any{"source": answer["source"], "outputs": []any{"TWO", "SECRET"}}
	if rec := doReq(t, h, http.MethodPost, path+"/submit", "u_viewer", map[string]any{"answers": map[string]any{"p1": withOutputs}}); rec.Code != 422 {
		t.Fatal(rec.Code, rec.Body)
	}
	submitted := doReq(t, h, http.MethodPost, path+"/submit", "u_viewer", map[string]any{"answers": map[string]any{"p1": answer}})
	if submitted.Code != 200 || !strings.Contains(submitted.Body.String(), `"codingWaiting":true`) || strings.Contains(submitted.Body.String(), "secret") {
		t.Fatal(submitted.Code, submitted.Body)
	}
	if rec := doReq(t, h, http.MethodGet, path+"/coding-inputs", "u_other", nil); rec.Code != 404 {
		t.Fatal(rec.Code)
	}
	if rec := doReq(t, h, http.MethodGet, path+"/coding-inputs", "u_viewer", nil); rec.Code != 200 || !strings.Contains(rec.Body.String(), `["two","secret"]`) || strings.Contains(rec.Body.String(), "SECRET") {
		t.Fatal(rec.Body)
	}
	results := func(outputs ...any) map[string]any {
		return map[string]any{"outputs": map[string]any{"p1": outputs}}
	}
	if rec := doReq(t, h, http.MethodPost, path+"/coding-results", "u_viewer", results("TWO")); rec.Code != 422 {
		t.Fatal(rec.Code, rec.Body)
	}
	marked := doReq(t, h, http.MethodPost, path+"/coding-results", "u_viewer", results("TWO", nil))
	if marked.Code != 200 || strings.Contains(marked.Body.String(), "SECRET") || !strings.Contains(marked.Body.String(), `"awarded":1.5`) || !strings.Contains(marked.Body.String(), `"codingWaiting":false`) {
		t.Fatal(marked.Code, marked.Body)
	}
	// A part takes its outputs once, and gives no inputs again.
	if rec := doReq(t, h, http.MethodPost, path+"/coding-results", "u_viewer", results("TWO", "SECRET")); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"awarded":1.5`) {
		t.Fatal(rec.Code, rec.Body)
	}
	if rec := doReq(t, h, http.MethodGet, path+"/coding-inputs", "u_viewer", nil); rec.Code != 200 || strings.Contains(rec.Body.String(), "two") {
		t.Fatal(rec.Body)
	}
	if rec := doReq(t, h, http.MethodGet, path, "u_editor", nil); rec.Code != 200 || !strings.Contains(rec.Body.String(), "SECRET") || !strings.Contains(rec.Body.String(), "s.upper()") {
		t.Fatal(rec.Body)
	}
}
