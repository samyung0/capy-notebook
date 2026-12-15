package questions

import "testing"

func TestCoding(t *testing.T) {
	cases := []any{map[string]any{"input": "x", "expected": "X "}, map[string]any{"input": "y", "expected": ""}, map[string]any{"input": "z", "expected": "Z"}}
	a := map[string]any{"type": "coding", "language": "typescript", "starter": "", "samples": cases[:1], "hidden": cases, "reference": "function solve(input: string): string {return input.toUpperCase()}"}
	if err := answer(a, Policy{}); err != nil {
		t.Fatal(err)
	}
	a["language"] = "java"
	a["reference"] = "public class Solution { public static String solve(String input) { return input.toUpperCase(); } }"
	if err := answer(a, Policy{}); err != nil {
		t.Fatal(err)
	}
	p := map[string]any{"id": "p", "marks": 5.0, "answer": a}
	q := map[string]any{"parts": []any{p}}
	v := map[string]any{"source": "code", "outputs": []any{"X", "", "Z"}}
	answers := map[string]any{"p": v}
	graded, score, _ := Graded(q, answers, nil)
	if score != 3 || Blank(q, answers) {
		t.Fatalf("score %v", score)
	}
	HideCodingCases(graded)
	for _, view := range []map[string]any{LearnerView(q), graded} {
		prompt := view["parts"].([]any)[0].(map[string]any)["answer"].(map[string]any)
		if prompt["reference"] != nil || prompt["hidden"] != nil || prompt["samples"] == nil {
			t.Fatal(prompt)
		}
	}
	if run := CodingInputs([]map[string]any{q})["p"]; run.Inputs[1] != "y" || run.Language != "java" {
		t.Fatal("lost frozen inputs")
	}
	v["outputs"] = []any{"X ", nil, "Z"}
	if _, items := ScorePart(p, v); items[1] {
		t.Fatal("failed run matched empty string")
	}
	v["source"] = " "
	if !Blank(q, answers) {
		t.Fatal("empty program")
	}
}

func TestCodingProgram(t *testing.T) {
	cases := []any{map[string]any{"input": "1 2", "expected": "3"}, map[string]any{"input": "", "expected": "a\n  b\n"}, map[string]any{"input": "x", "expected": "x"}}
	a := map[string]any{"type": "coding", "program": true, "language": "python", "starter": "", "samples": cases[:1], "hidden": cases}
	if err := answer(a, Policy{}); err != nil {
		t.Fatal(err)
	}
	p := map[string]any{"id": "p", "marks": 3.0, "answer": a}
	q := map[string]any{"parts": []any{p}}
	// Line ends and the output's end are free; leading spaces and inner lines count.
	v := map[string]any{"source": "code", "outputs": []any{"3\n", "a \r\n  b", " x"}}
	if score, items := ScorePart(p, v); score != 2 || !items[0] || !items[1] || items[2] {
		t.Fatalf("score %v %v", score, items)
	}
	if prompt := LearnerView(q)["parts"].([]any)[0].(map[string]any)["answer"].(map[string]any); prompt["program"] != true {
		t.Fatal(prompt)
	}
	if run := CodingInputs([]map[string]any{q})["p"]; !run.Program {
		t.Fatal("lost the program flag")
	}
	a["program"] = false
	if answer(a, Policy{}) == nil {
		t.Fatal("program must be true when present")
	}
	delete(a, "program")
	if _, items := ScorePart(p, v); items[0] {
		t.Fatal("a function's return value compares exactly")
	}
}
