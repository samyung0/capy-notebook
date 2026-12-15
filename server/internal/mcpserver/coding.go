package mcpserver

const codingStaffOnly = refusal("only the class's owner and editors can use coding_only")

// A coding part can exceed the whole result budget. Page by case, splitting
// only the code, so an agent can reproduce the exact inputs and whitespace.
type codingRow struct {
	QuestionID     string   `json:"question_id"`
	PartID         string   `json:"part_id"`
	Language       string   `json:"language"`
	Program        bool     `json:"program,omitempty" jsonschema:"A whole program: each input goes on standard input and what it prints is compared, ignoring space ending a line and line breaks ending the output. Otherwise solve(input), compared exactly."`
	Marks          float64  `json:"marks" jsonschema:"Maximum marks for the part"`
	Pending        bool     `json:"pending,omitempty" jsonschema:"Saved source awaiting staff grading because no hidden outputs were submitted"`
	Awarded        *float64 `json:"awarded,omitempty" jsonschema:"Current marks on the submitted part"`
	Kind           string   `json:"kind" jsonschema:"starter (assignment), source (submitted answer), reference (the sample solution), sample or hidden"`
	Index          int      `json:"index" jsonschema:"Zero-based within this part and kind"`
	Text           *string  `json:"text,omitempty" jsonschema:"A starter, source or reference chunk. Concatenate in index order without separators. No source rows for an unanswered part."`
	Input          *string  `json:"input,omitempty" jsonschema:"The exact string to pass to solve(input), or to put on a program's standard input"`
	Expected       *string  `json:"expected,omitempty" jsonschema:"The expected result string"`
	ReportedOutput *string  `json:"reported_output,omitempty" jsonschema:"For a hidden test, what the browser reported, if anything. Unverified."`
	OutputCount    *int     `json:"output_count,omitempty" jsonschema:"On source rows, the number of browser results, including failed runs. A saved draft can have zero results and await staff grading."`
}

func codingPage(in getAssignmentIn, questions []any, answers map[string]any) (getAssignmentOut, error) {
	var rows []codingRow
	for _, raw := range questions {
		q, _ := raw.(map[string]any)
		if in.AssignmentID != "" {
			q, _ = q["question"].(map[string]any)
		}
		id, _ := q["id"].(string)
		parts, _ := q["parts"].([]any)
		for _, part := range parts {
			p, _ := part.(map[string]any)
			def, _ := p["answer"].(map[string]any)
			if def["type"] != "coding" {
				continue
			}
			partID, _ := p["id"].(string)
			lang, _ := def["language"].(string)
			base := codingRow{QuestionID: id, PartID: partID, Language: lang, Program: def["program"] == true}
			base.Marks, _ = p["marks"].(float64)
			base.Pending, _ = p["pending"].(bool)
			if awarded, ok := p["awarded"].(float64); ok && !base.Pending {
				base.Awarded = &awarded
			}
			submitted, _ := answers[partID].(map[string]any)
			outputs, _ := submitted["outputs"].([]any)
			if in.AttemptID != "" {
				if source, ok := submitted["source"].(string); ok {
					rows = appendCode(rows, base, "source", source, len(outputs))
				}
			} else if starter, ok := def["starter"].(string); ok {
				rows = appendCode(rows, base, "starter", starter, 0)
			}
			if reference, ok := def["reference"].(string); ok && reference != "" {
				rows = appendCode(rows, base, "reference", reference, 0)
			}
			samples, _ := def["samples"].([]any)
			hidden, _ := def["hidden"].([]any)
			rows = appendTests(rows, base, "sample", samples, nil)
			rows = appendTests(rows, base, "hidden", hidden, outputs)
		}
	}
	page, next, err := pageRows(rows, in.Cursor, resultBudget-512, size)
	return getAssignmentOut{Coding: page, NextCursor: next}, err
}

func appendCode(rows []codingRow, row codingRow, kind, code string, outputs int) []codingRow {
	// Even if JSON escapes every rune as six bytes, leave room for ids.
	const chunk = 7000
	row.Kind = kind
	if kind == "source" {
		row.OutputCount = &outputs
	}
	runes := []rune(code)
	for start := 0; start < max(1, len(runes)); start += chunk {
		text := string(runes[start:min(start+chunk, len(runes))])
		row.Index, row.Text = start/chunk, &text
		rows = append(rows, row)
	}
	return rows
}

func appendTests(rows []codingRow, base codingRow, kind string, tests, outputs []any) []codingRow {
	for i, raw := range tests {
		test, _ := raw.(map[string]any)
		input, _ := test["input"].(string)
		expected, _ := test["expected"].(string)
		row := base
		row.Kind, row.Index, row.Input, row.Expected = kind, i, &input, &expected
		if i < len(outputs) {
			if output, ok := outputs[i].(string); ok {
				row.ReportedOutput = &output
			}
		}
		rows = append(rows, row)
	}
	return rows
}

// The ordinary report and attempt must still page through to later questions
// when a single coding question is too large. Keep its identity and marks.
func omitCodingData(q, answers map[string]any) bool {
	parts, _ := q["parts"].([]any)
	cut := false
	for _, part := range parts {
		p, _ := part.(map[string]any)
		def, _ := p["answer"].(map[string]any)
		if def["type"] == "coding" {
			short := map[string]any{"type": "coding", "language": def["language"]}
			if def["program"] == true {
				short["program"] = true
			}
			p["answer"] = short
			id, _ := p["id"].(string)
			delete(answers, id)
			cut = true
		}
	}
	return cut
}
