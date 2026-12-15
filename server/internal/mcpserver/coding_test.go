package mcpserver

import (
	"strings"
	"testing"
)

func TestGetAssignmentCodingReview(t *testing.T) {
	// A republish changed the hidden test. Regrade against the submitted copy.
	starter := "def solve(input):\n    pass\n"
	source := "# " + strings.Repeat("<雪", 7900) + "\ndef solve(input):\n    return input\n"
	question := func(starter, expected string) map[string]any {
		return map[string]any{"id": "q1", "parts": []any{
			map[string]any{"id": "p1", "marks": 4, "answer": map[string]any{
				"type": "coding", "language": "python", "starter": starter,
				"samples": []any{map[string]string{"input": "abc", "expected": "abc"}},
				"hidden": []any{
					map[string]string{"input": "  雪\n", "expected": expected},
					map[string]string{"input": "", "expected": ""},
				},
			}},
			map[string]any{"id": "p2", "answer": map[string]any{"type": "boolean", "correct": true}},
		}}
	}
	graded := question(starter, "  雪\n")
	graded["parts"].([]any)[0].(map[string]any)["awarded"] = 2
	pending := question(starter, "snow")
	reference := "def solve(input):\n    return input\n"
	reported := question(starter, "snow")
	reported["parts"].([]any)[0].(map[string]any)["answer"].(map[string]any)["reference"] = reference
	pending["parts"].([]any)[0].(map[string]any)["pending"] = true
	app := jsonApp(map[string]any{
		"/api/assignment-attempts/att_expired": map[string]any{
			"assignmentId": "asg_1", "workspaceId": "ws_1", "status": "submitted", "questions": []any{pending},
			"answers": map[string]any{"p1": map[string]any{"source": starter}},
		},
		"/api/assignments/asg_1": map[string]any{"workspaceId": "ws_1", "manage": map[string]any{}},
		"/api/assignments/asg_1/report": map[string]any{"questions": []any{
			map[string]any{"question": reported},
		}},
		"/api/assignments/asg_large": map[string]any{"workspaceId": "ws_1", "manage": map[string]any{}},
		"/api/assignments/asg_large/report": map[string]any{"questions": []any{
			map[string]any{"question": question(source, "snow")},
		}},
		"/api/assignment-attempts/att_1": map[string]any{
			"assignmentId": "asg_1", "workspaceId": "ws_1", "status": "submitted",
			"questions": []any{graded},
			"answers":   map[string]any{"p1": map[string]any{"source": source, "outputs": []any{nil, ""}}},
		},
	})
	session := appSession(t, &fakeStore{accounts: map[string]string{"user_mcp": ""}}, app, nil, fakeBlob{})
	unrun, _ := readAttempt(t, session, map[string]any{"attempt_id": "att_expired", "coding_only": true})
	if len(unrun.Coding) != 4 || !unrun.Coding[0].Pending || unrun.Coding[0].Awarded != nil || *unrun.Coding[0].Text != starter {
		t.Fatal(unrun.Coding)
	}
	report, _ := readAttempt(t, session, map[string]any{"assignment_id": "asg_1", "coding_only": true})
	if len(report.Coding) != 5 || report.Coding[0].Kind != "starter" || *report.Coding[0].Text != starter ||
		report.Coding[1].Kind != "reference" || *report.Coding[1].Text != reference ||
		report.Coding[2].Kind != "sample" || *report.Coding[3].Expected != "snow" {
		t.Fatalf("assignment coding rows %+v", report.Coding)
	}
	large, _ := readAttempt(t, session, map[string]any{"assignment_id": "asg_large"})
	if large.Report["questions"].([]any)[0].(map[string]any)["cut"] != true {
		t.Fatal("expected a cut question in the ordinary report")
	}
	regular, _ := readAttempt(t, session, map[string]any{"attempt_id": "att_1"})
	if len(regular.Questions) != 1 || !regular.Questions[0].Cut {
		t.Fatal("expected a cut question in the ordinary attempt")
	}
	var code strings.Builder
	var hidden []codingRow
	chunks := 0
	args := map[string]any{"attempt_id": "att_1", "coding_only": true}
	for {
		out, _ := readAttempt(t, session, args)
		for _, row := range out.Coding {
			if row.PartID != "p1" || row.QuestionID != "q1" || row.Language != "python" ||
				row.Marks != 4 || row.Awarded == nil || *row.Awarded != 2 {
				t.Fatalf("wrong coding part %+v", row)
			}
			switch row.Kind {
			case "source":
				if row.Index != chunks || row.OutputCount == nil || *row.OutputCount != 2 {
					t.Fatalf("source chunk %d, wrong index or output count", chunks)
				}
				code.WriteString(*row.Text)
				chunks++
			case "hidden":
				hidden = append(hidden, row)
			}
		}
		if out.NextCursor == "" {
			break
		}
		args["cursor"] = out.NextCursor
	}
	if args["cursor"] == nil || code.String() != source {
		t.Fatal("submitted code did not survive paging")
	}
	if len(hidden) != 2 || *hidden[0].Input != "  雪\n" || *hidden[0].Expected != "  雪\n" ||
		hidden[0].ReportedOutput != nil || *hidden[1].ReportedOutput != "" {
		t.Fatalf("submitted tests %+v", hidden)
	}
}

func TestGetAssignmentCodingRestrictions(t *testing.T) {
	app := jsonApp(map[string]any{
		"/api/assignments/asg_member":          map[string]any{"workspaceId": "ws_1"},
		"/api/assignments/asg_staff":           map[string]any{"workspaceId": "ws_1", "manage": map[string]any{}},
		"/api/assignment-attempts/att_member":  map[string]any{"assignmentId": "asg_member", "status": "submitted"},
		"/api/assignment-attempts/att_running": map[string]any{"assignmentId": "asg_staff", "status": "running"},
	})
	session := appSession(t, &fakeStore{accounts: map[string]string{"user_mcp": ""}}, app, nil, fakeBlob{})
	for _, args := range []map[string]any{
		{"assignment_id": "asg_member"},
		{"attempt_id": "att_member"},
		{"attempt_id": "att_running"},
	} {
		args["coding_only"] = true
		res := callTool(t, session, "get_assignment", args)
		if !res.IsError || !strings.Contains(resultText(res), "coding_only") {
			t.Fatalf("expected a coding_only refusal for %v, got %s", args, resultText(res))
		}
	}
}
