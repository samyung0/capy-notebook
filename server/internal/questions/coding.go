package questions

import "strings"

const (
	CodingSourceMax = 16384
	CodingCasesMax  = 20
	CodingTextMax   = 2048
)

func validateCoding(a map[string]any) error {
	if err := keys(a, "type language starter samples hidden", "reference"); err != nil {
		return err
	}
	if !enum(a["language"], "javascript typescript python java") || !str(a["starter"], CodingSourceMax, false) {
		return fail("invalid coding language or starter")
	}
	if ref, ok := a["reference"]; ok && !str(ref, CodingSourceMax, false) {
		return fail("invalid coding sample answer")
	}
	for _, name := range []string{"samples", "hidden"} {
		cases, ok := array(a[name], 1, CodingCasesMax)
		if !ok {
			return fail("invalid number of coding cases")
		}
		for _, raw := range cases {
			c, err := obj(raw)
			if err != nil || keys(c, "input expected", "") != nil || !str(c["input"], CodingTextMax, false) || !str(c["expected"], CodingTextMax, false) {
				return fail("invalid coding case")
			}
		}
	}
	return nil
}

// CodingRun contains only what the browser needs to call solve in test order.
type CodingRun struct {
	Language string   `json:"language"`
	Inputs   []string `json:"inputs"`
}

func CodingInputs(qs []map[string]any) map[string]CodingRun {
	out := map[string]CodingRun{}
	for _, q := range qs {
		parts, _ := q["parts"].([]any)
		for _, raw := range parts {
			p, _ := raw.(map[string]any)
			a, _ := p["answer"].(map[string]any)
			if a["type"] != "coding" {
				continue
			}
			id, _ := p["id"].(string)
			lang, _ := a["language"].(string)
			cases, _ := a["hidden"].([]any)
			inputs := make([]string, len(cases))
			for i, v := range cases {
				c, _ := v.(map[string]any)
				inputs[i], _ = c["input"].(string)
			}
			out[id] = CodingRun{lang, inputs}
		}
	}
	return out
}

func codingPrompt(a map[string]any) map[string]any {
	return map[string]any{"type": "coding", "language": a["language"], "starter": a["starter"], "samples": a["samples"]}
}

// HideCodingCases edits a graded copy. Its nested answers can still be
// shared with the original, so replace the answer instead of deleting keys.
func HideCodingCases(q map[string]any) {
	parts, _ := q["parts"].([]any)
	for _, raw := range parts {
		p, _ := raw.(map[string]any)
		if a, _ := p["answer"].(map[string]any); a["type"] == "coding" {
			p["answer"] = codingPrompt(a)
		}
	}
}

// Drafts carry just the source. A null output denotes a failed run, distinct
// from returning the empty string. Scores always use the frozen key.
func ValidCodingSubmission(value any) bool {
	v, err := obj(value)
	if err != nil || keys(v, "source", "outputs") != nil || !str(v["source"], CodingSourceMax, false) {
		return false
	}
	if _, ok := v["outputs"]; !ok {
		return true
	}
	outputs, ok := array(v["outputs"], 1, CodingCasesMax)
	if !ok {
		return false
	}
	for _, o := range outputs {
		if o != nil && !str(o, CodingTextMax, false) {
			return false
		}
	}
	return true
}

func codingResults(a map[string]any, value any) []bool {
	cases, _ := a["hidden"].([]any)
	results := make([]bool, len(cases))
	if !ValidCodingSubmission(value) {
		return results
	}
	v := value.(map[string]any)
	outputs, _ := v["outputs"].([]any)
	if len(outputs) != len(cases) || strings.TrimSpace(v["source"].(string)) == "" {
		return results
	}
	for i, raw := range cases {
		c, _ := raw.(map[string]any)
		actual, ok := outputs[i].(string)
		results[i] = ok && actual == c["expected"]
	}
	return results
}
