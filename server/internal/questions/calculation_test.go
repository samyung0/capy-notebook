package questions

import (
	"encoding/json"
	"reflect"
	"testing"
)

const gardenSpec = `{"prompt":"Garden {w} by {h}","solution":"$2({w}+{h})={p}$","variables":[{"name":"w","values":[6,7,8,9,10,11,12]},{"name":"h","values":[3,4,5]},{"name":"p","expr":["2","w","h","+","*"]}],"answers":[["p"],["w","h","*"],["w","h","+"],["2","w","*","h","+"]]}`

func TestCalculatedQuestion(t *testing.T) {
	_, pool, err := parseCalculation(gardenSpec)
	if err != nil || len(pool) != 20 || pool[0] != 1 {
		t.Fatal(pool, err)
	}
	variant := func(version uint32) map[string]any {
		q := map[string]any{"id": "q", "labels": "letters", "layout": "paper", "stem": []any{}, "parts": []any{map[string]any{"id": "p", "marks": 1, "calculation": gardenSpec}}}
		if err := ResolveCalculations([]map[string]any{q}, "learner", version); err != nil {
			t.Fatal(err)
		}
		return q
	}
	q := variant(2)
	if !reflect.DeepEqual(q, variant(2)) || reflect.DeepEqual(q, variant(3)) {
		t.Fatal("unstable variant")
	}
	p := q["parts"].([]any)[0].(map[string]any)
	if p["calculation"] != nil || CalculationID(p) != CalculationID(map[string]any{"calculation": gardenSpec}) {
		t.Fatal("private key or identity")
	}
	view := LearnerView(q)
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

func TestCalculatedNumber(t *testing.T) {
	raw := `{"prompt":"Length {a}","variables":[{"name":"a","values":[3,4]},{"name":"b","expr":["a","2","^","16","+","sqrt","round"]}],"answers":[["b"]],"tolerance":2,"percent":true}`
	for i := range 2 {
		p := map[string]any{"id": "p", "marks": 1, "calculation": raw}
		q := map[string]any{"parts": []any{p}}
		if err := ResolveCalculations([]map[string]any{q}, "learner", uint32(i)); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			continue
		}
		a := p["answer"].(map[string]any)
		if x, ok := a["tolerance"].(float64); !ok || x < 0.1 || x > 0.12 {
			t.Fatal(a)
		}
		if score, _ := ScorePart(p, a["accepted"].([]any)[0]); score != 1 {
			t.Fatal(a)
		}
	}
}

func TestCalculatedLimits(t *testing.T) {
	for _, expr := range [][]string{{"a", "0", "/"}, {"unknown"}, {"a", "a"}, {"+"}} {
		raw, _ := json.Marshal(map[string]any{"prompt": "{a}", "variables": []any{map[string]any{"name": "a", "values": []int{1, 2}}}, "answers": [][]string{expr}})
		if _, _, err := parseCalculation(string(raw)); err == nil {
			t.Fatal(expr)
		}
	}
}

func TestCalculatedKeyAndTolerance(t *testing.T) {
	raw := `{"prompt":"{x} plus one","variables":[{"name":"x","values":[1,2]}],"answers":[["x"],["x","1","+"]],"correct":1}`
	p := map[string]any{"id": "p", "marks": 1, "calculation": raw}
	q := map[string]any{"parts": []any{p}}
	if err := ResolveCalculations([]map[string]any{q}, "", 0); err != nil {
		t.Fatal(err)
	}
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
