package questions

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
)

const gardenSpec = `{"prompt":"Garden {w} by {h}","solution":"$2({w}+{h})={p}$","variables":[{"name":"w","values":[6,7,8,9,10,11,12]},{"name":"h","values":[3,4,5]},{"name":"p","expr":["2","w","h","+","*"]}],"answers":[["p"],["w","h","*"],["w","h","+"],["2","w","*","h","+"]]}`

func calculatedQuestion(raw string) map[string]any {
	return map[string]any{"id": "q", "labels": "letters", "layout": "paper", "stem": []any{}, "parts": []any{map[string]any{"id": "p", "marks": 1, "calculation": raw}}}
}

func onlyPart(q map[string]any) map[string]any {
	return q["parts"].([]any)[0].(map[string]any)
}

func TestCalculatedQuestion(t *testing.T) {
	c, err := parseCalculation(gardenSpec)
	if err != nil || len(c.valid) != 20 || c.valid[0] != 1 {
		t.Fatal(c, err)
	}
	variant := func(version uint32) map[string]any {
		q, err := ResolveCalculation(calculatedQuestion(gardenSpec), "learner", version)
		if err != nil {
			t.Fatal(err)
		}
		return q
	}
	q := variant(2)
	if !reflect.DeepEqual(q, variant(2)) || reflect.DeepEqual(q, variant(3)) {
		t.Fatal("unstable variant")
	}
	p := onlyPart(q)
	if p["calculation"] != nil || CalculationID(p) != CalculationID(map[string]any{"calculation": gardenSpec}) {
		t.Fatal("private key or identity")
	}
	view := viewOf(t, q)
	if view["calculated"] != true {
		t.Fatal(view)
	}
	a := p["answer"].(map[string]any)
	graded, score, _ := Graded(q, map[string]any{"p": a["correct"]}, nil)
	if score != 1 {
		t.Fatal(graded)
	}
	if err := Validate(graded, Policy{Snapshot: true}); err != nil {
		t.Fatal(err)
	}
}

// Go and the editor pick and print the same examples (Epo 2026-12-21): the
// fixture is the editor's, read by calculation.test.ts too.
func TestCalculatedExamplesMatchTheEditor(t *testing.T) {
	raw, err := os.ReadFile("testdata/calculations/examples.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Templates []struct {
			Name, Calculation string
			Examples          []struct {
				Prompt, Solution string
				Options          []any
				Tolerance        *float64
			}
		}
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, tc := range fixture.Templates {
		c, err := parseCalculation(tc.Calculation)
		if err != nil || len(c.valid) != len(tc.Examples) {
			t.Fatalf("%s: %v valid %v", tc.Name, err, c)
		}
		q, err := ResolveCalculation(calculatedQuestion(tc.Calculation), "", 0)
		if err != nil {
			t.Fatal(err)
		}
		for i, want := range tc.Examples {
			row := c.example(c.valid[i])
			if row.prompt != want.Prompt || row.solution != want.Solution || !reflect.DeepEqual(row.options, want.Options) {
				t.Errorf("%s[%d] = %q %q %v, want %+v", tc.Name, i, row.prompt, row.solution, row.options, want)
			}
			if i == 0 && want.Tolerance != nil && onlyPart(q)["answer"].(map[string]any)["tolerance"] != *want.Tolerance {
				t.Errorf("%s tolerance = %v, want %v", tc.Name, onlyPart(q)["answer"], *want.Tolerance)
			}
		}
	}
}

func TestCalculatedNumber(t *testing.T) {
	raw := `{"prompt":"Length {a}","variables":[{"name":"a","values":[3,4]},{"name":"b","expr":["a","2","^","16","+","sqrt","round"]}],"answers":[["b"]],"tolerance":2,"percent":true}`
	q, err := ResolveCalculation(map[string]any{"parts": []any{map[string]any{"id": "p", "marks": 1, "calculation": raw}}}, "learner", 1)
	if err != nil {
		t.Fatal(err)
	}
	p := onlyPart(q)
	a := p["answer"].(map[string]any)
	if x, ok := a["tolerance"].(float64); !ok || x < 0.1 || x > 0.12 {
		t.Fatal(a)
	}
	if score, _ := ScorePart(p, a["accepted"].([]any)[0]); score != 1 {
		t.Fatal(a)
	}
}

// The editor's bounds: 100 tokens an expression, and the evaluator's
// operators are no variable's name.
func TestCalculatedLimits(t *testing.T) {
	long := []string{"a"}
	for len(long) < 101 {
		long = append(long, "1", "+")
	}
	for _, expr := range [][]string{{"a", "0", "/"}, {"unknown"}, {"a", "a"}, {"+"}, long} {
		raw, _ := json.Marshal(map[string]any{"prompt": "{a}", "variables": []any{map[string]any{"name": "a", "values": []int{1, 2}}}, "answers": [][]string{expr}})
		if _, err := parseCalculation(string(raw)); err == nil {
			t.Fatal(expr)
		}
	}
	if _, err := parseCalculation(strings.Replace(gardenSpec, `"name":"p"`, `"name":"sqrt"`, 1)); err == nil {
		t.Fatal("an operator's name")
	}
}

func TestCalculatedKeyAndTolerance(t *testing.T) {
	raw := `{"prompt":"{x} plus one","variables":[{"name":"x","values":[1,2]}],"answers":[["x"],["x","1","+"]],"correct":1}`
	q, err := ResolveCalculation(map[string]any{"parts": []any{map[string]any{"id": "p", "marks": 1, "calculation": raw}}}, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	p := onlyPart(q)
	if got, _ := ScorePart(p, []any{1.0}); got != 1 {
		t.Fatal(p)
	}
	p["answer"] = map[string]any{"type": "short", "accepted": []any{"5"}, "tolerance": 0.05}
	for text, want := range map[string]float64{"5.05": 1, "4.95": 1, "5.06": 0, "5x": 0} {
		if got, _ := ScorePart(p, text); got != want {
			t.Fatalf("%s got %v", text, got)
		}
	}
}

// A review check resolves a question from the shared study cache: its own
// copy, never the cached maps (Epo 2026-12-21).
func TestResolvingLeavesTheQuestionAlone(t *testing.T) {
	q := calculatedQuestion(gardenSpec)
	before, _ := json.Marshal(q)
	resolved, err := ResolveCalculation(q, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	after, _ := json.Marshal(q)
	if string(before) != string(after) || onlyPart(resolved)["calculationId"] == nil {
		t.Fatalf("%s became %s", before, after)
	}
}

// Public, review and Explore reads show the template's first example, as
// their grading resolves it (Epo 2026-12-21).
func TestLearnerViewShowsTheFirstExample(t *testing.T) {
	q := calculatedQuestion(gardenSpec)
	onlyPart(q)["blocks"] = []any{map[string]any{"type": "text", "text": "Square 5"}}
	first, err := ResolveCalculation(q, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	view := onlyPart(viewOf(t, q))
	if !reflect.DeepEqual(view["blocks"], onlyPart(first)["blocks"]) || view["answer"].(map[string]any)["options"] == nil {
		t.Fatal(view)
	}
}

// Study again moves a calculated part's right option with its numbers; run 0
// keeps the user-and-quiz order and other parts keep theirs (Epo 2026-12-21).
func TestRunMovesACalculatedOrder(t *testing.T) {
	plain := map[string]any{"id": "m", "parts": []any{map[string]any{"id": "mp", "answer": map[string]any{
		"type": "mcq", "correct": []any{0.0}, "shuffle": true, "options": []any{"a", "b", "c", "d", "e", "f"}}}}}
	order := func(q map[string]any, run uint32) []any {
		views := learnerRun(t, []map[string]any{q}, "learner/quiz", run)
		return onlyPart(views[0])["answer"].(map[string]any)["order"].([]any)
	}
	shown := map[string]bool{}
	for run := range uint32(4) {
		q, err := ResolveCalculation(calculatedQuestion(gardenSpec), "learner/quiz", run)
		if err != nil {
			t.Fatal(err)
		}
		shown[fmtOrder(order(q, run))] = true
		if run == 0 && !reflect.DeepEqual(order(q, 0), onlyPart(learnerSeeded(t, []map[string]any{q}, "learner/quiz")[0])["answer"].(map[string]any)["order"]) {
			t.Fatal("run 0 changed the order")
		}
		if !slices.Equal(order(plain, run), order(plain, 0)) {
			t.Fatal("a plain part's order follows the run")
		}
	}
	if len(shown) < 2 {
		t.Fatal("the same order on every run", shown)
	}
}

func fmtOrder(order []any) string {
	b, _ := json.Marshal(order)
	return string(b)
}

// Review progress follows what the template asks, its prompt and variables
// (Epo 2026-12-21).
func TestCalculationIDFollowsWhatItAsks(t *testing.T) {
	id := func(raw string) string { return CalculationID(map[string]any{"calculation": raw}) }
	kept := strings.Replace(gardenSpec, `"solution":"$2({w}+{h})={p}$"`, `"solution":"Add the sides","tolerance":0.5`, 1)
	if id(gardenSpec) != id(kept) || id(gardenSpec) == id(strings.Replace(gardenSpec, "Garden", "Field", 1)) {
		t.Fatal("hash")
	}
}

// An agent's figure, film or text in a calculated part would never show
// (Epo 2026-12-21): only its template's first example passes.
func TestAgentCalculatedPartHoldsItsExample(t *testing.T) {
	first, err := ResolveCalculation(calculatedQuestion(gardenSpec), "", 0)
	if err != nil {
		t.Fatal(err)
	}
	q := calculatedQuestion(gardenSpec)
	part := onlyPart(q)
	part["blocks"], part["solution"] = onlyPart(first)["blocks"], onlyPart(first)["solution"]
	if err := CheckCalculatedParts(q); err != nil {
		t.Fatal(err)
	}
	part["blocks"] = append(slices.Clone(part["blocks"].([]any)), map[string]any{"type": "film", "fileId": "f1"})
	if err := CheckCalculatedParts(q); err == nil || !strings.Contains(err.Error(), "opening text (stem)") {
		t.Fatal(err)
	}
}

// An item bank's question is a quiz's: a calculated template (Epo 2026-12-21),
// films included (Epo 2026-12-22). Only the shared bank refuses a film.
func TestItemBankTakesTemplatesAndFilms(t *testing.T) {
	q, err := ResolveCalculation(calculatedQuestion(gardenSpec), "", 0)
	if err != nil {
		t.Fatal(err)
	}
	part := maps.Clone(onlyPart(q))
	delete(part, "calculationId")
	part["calculation"] = gardenSpec
	delete(part["answer"].(map[string]any), "shuffle")
	q["parts"] = []any{part}
	q["stem"] = []any{map[string]any{"type": "film", "fileId": "f1"}}
	if err := Validate(q, Policy{}); err != nil {
		t.Fatal(err)
	}
	if err := Validate(q, Policy{Bank: true}); err == nil || !strings.Contains(err.Error(), "bank questions can't hold a film") {
		t.Fatal(err)
	}
}

// viewOf is LearnerView of a question the test expects it to read.
func viewOf(t testing.TB, q map[string]any) map[string]any {
	t.Helper()
	view, err := LearnerView(q)
	if err != nil {
		t.Fatal(err)
	}
	return view
}

// learnerRun is LearnerViewsRun of questions the test expects it to read.
func learnerRun(t testing.TB, qs []map[string]any, seed string, run uint32) []map[string]any {
	t.Helper()
	views, err := LearnerViewsRun(qs, seed, run)
	if err != nil {
		t.Fatal(err)
	}
	return views
}

// learnerSeeded is learnerRun at run 0, LearnerViewsSeeded.
func learnerSeeded(t testing.TB, qs []map[string]any, seed string) []map[string]any {
	t.Helper()
	return learnerRun(t, qs, seed, 0)
}

// A read parses each template once (Epo 2026-12-21, "each read parses it
// once"): validation's parse is the one the read's resolve and learner view
// take, and the parses kept stay within their bound.
func TestATemplateParsesOnce(t *testing.T) {
	first, err := calculationOf(gardenSpec)
	if err != nil {
		t.Fatal(err)
	}
	if again, _ := calculationOf(gardenSpec); again != first {
		t.Fatal("parsed again")
	}
	for i := range calculationCacheSize + 10 {
		if _, err := calculationOf(strings.Replace(gardenSpec, "Garden", fmt.Sprintf("Garden %d", i), 1)); err != nil {
			t.Fatal(err)
		}
	}
	calculations.Lock()
	kept := len(calculations.parsed)
	calculations.Unlock()
	if kept > calculationCacheSize {
		t.Fatalf("%d parses kept", kept)
	}
}

// A learner view of a template it cannot compute fails as an invalid question
// does, never showing the stored example (Epo 2026-12-21, "Show the error").
func TestLearnerViewRefusesATemplateItCannotCompute(t *testing.T) {
	q, err := ResolveCalculation(calculatedQuestion(gardenSpec), "", 0)
	if err != nil {
		t.Fatal(err)
	}
	part := maps.Clone(onlyPart(q))
	part["calculation"] = strings.Replace(gardenSpec, `"answers"`, `"x"`, 1)
	q["parts"] = []any{part}
	if _, err := LearnerView(q); err == nil || !strings.Contains(err.Error(), "invalid calculation") {
		t.Fatal(err)
	}
}

// A template's keys are read with their exact letter case, as the editor and
// Rust read them (Epo 2026-12-21): "Answers" and "Name" are no keys of a
// template, and a repeated key's last value counts.
func TestTemplateKeysKeepTheirCase(t *testing.T) {
	for _, raw := range []string{
		strings.Replace(gardenSpec, `"answers"`, `"Answers"`, 1),
		strings.Replace(gardenSpec, `"name":"h"`, `"Name":"h"`, 1),
	} {
		if _, err := parseCalculation(raw); err == nil {
			t.Fatalf("took %s", raw)
		}
	}
	two := strings.Replace(gardenSpec, `"answers":[["p"],["w","h","*"],["w","h","+"],["2","w","*","h","+"]]`,
		`"answers":[["p"],["w","h","*"]],"Answers":[["p"]]`, 1)
	if c, err := parseCalculation(two); err != nil || len(c.spec.Answers) != 2 {
		t.Fatal(c, err)
	}
	if c, err := parseCalculation(strings.Replace(gardenSpec, `"answers"`, `"answers":[["p"]],"answers"`, 1)); err != nil || len(c.spec.Answers) != 4 {
		t.Fatal(c, err)
	}
}
