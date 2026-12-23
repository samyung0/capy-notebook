package materialdoc

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/embeds"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/questions"
)

func TestQuestionVoidIdentityAndEmptyQuiz(t *testing.T) {
	empty, err := QuizDocument(json.RawMessage("[]"), nil)
	if err != nil {
		t.Fatal(err)
	}
	got, limit, err := ExtractQuiz(empty)
	if err != nil || string(got) != "[]" || limit != nil {
		t.Fatalf("empty quiz: %s %v", got, err)
	}
	raw, err := os.ReadFile("../questions/testdata/rich-blocks.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	input, err := json.Marshal([]map[string]any{fixture.Question})
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := QuizDocument(input, nil)
	if err != nil {
		t.Fatal(err)
	}
	got, _, err = ExtractQuiz(encoded)
	if err != nil {
		t.Fatal(err)
	}
	var wantValue, gotValue any
	if err := json.Unmarshal(input, &wantValue); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(got, &gotValue); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(wantValue, gotValue) {
		t.Fatal("rich blocks changed during round trip")
	}
	for _, corrupt := range []func(map[string]any){
		func(node map[string]any) { node["id"] = "different" },
		func(node map[string]any) { node["children"] = []any{textLeaf("editable text")} },
		func(node map[string]any) { node["questionType"] = "short" },
	} {
		doc, err := Parse(encoded)
		if err != nil {
			t.Fatal(err)
		}
		corrupt(find(doc.Value, "quiz_question"))
		if err := Validate(doc); err == nil {
			t.Fatal("invalid question wrapper accepted")
		}
	}
}

func TestQuestionEmbedsValidateAndIndexWithoutSVGText(t *testing.T) {
	raw, err := os.ReadFile("../questions/testdata/rich-blocks.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	stem := fixture.Question["stem"].([]any)
	graph := map[string]any{"type": "graph", "id": "graph1", "block": stem[1], "children": []any{textLeaf("")}}
	chart := map[string]any{"type": "chart", "id": "chart1", "block": stem[2], "children": []any{textLeaf("")}}
	plot := map[string]any{"type": "plot", "id": "plot1", "children": []any{textLeaf("")}, "block": map[string]any{
		"type": "plot", "title": "Trace", "xTitle": "t", "yTitle": "V",
		"series": []any{map[string]any{"name": "V", "points": []any{[]any{0, -70}, []any{1, 30}}}},
	}}
	doc := Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{graph, chart, plot}}
	encoded, err := Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateKind(encoded, "note"); err != nil {
		t.Fatal(err)
	}
	// The figures' text is in testdata/index_text.
	text, err := ExtractIndexText(encoded, nil)
	if err != nil || !strings.HasPrefix(text, "A graph\n") {
		t.Fatalf("index = %q, error = %v", text, err)
	}
	doc.Value = []map[string]any{{"type": "callout", "id": "container", "children": []any{graph}}}
	if err := Validate(doc); err == nil {
		t.Fatal("nested graph accepted")
	}
}

func TestHTMLEmbedCapsSizeAndCountAndSkipsIndexing(t *testing.T) {
	embed := func(id, html string) map[string]any {
		return map[string]any{"type": HTMLEmbedType, "id": id, "caption": "Tangent", "html": html, "children": []any{textLeaf("")}}
	}
	doc := Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{ParagraphNode("intro")}}
	for i := range HTMLEmbedMaxCount {
		doc.Value = append(doc.Value, embed(fmt.Sprintf("e%d", i), strings.Repeat("x", HTMLEmbedMaxBytes)))
	}
	encoded, err := Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if text, err := ExtractIndexText(encoded, nil); err != nil || text != "intro" {
		t.Fatalf("index = %q, error = %v", text, err)
	}
	// Up to twice the count, as two people inserting at once may pass it (Epo
	// 2026-11-22).
	for i := HTMLEmbedMaxCount; i < 2*HTMLEmbedMaxCount; i++ {
		doc.Value = append(doc.Value, embed(fmt.Sprintf("e%d", i), "<p>x</p>"))
	}
	if err := Validate(doc); err != nil {
		t.Fatalf("twice the count of blocks: %v", err)
	}
	for name, value := range map[string][]map[string]any{
		"one past twice the count": append(doc.Value, embed("e_over", "<p>x</p>")),
		"oversized html":           {embed("e0", strings.Repeat("x", HTMLEmbedMaxBytes+1))},
		"long caption":             {{"type": HTMLEmbedType, "id": "e0", "html": "", "caption": strings.Repeat("c", embeds.BlockCaptionMax+1), "children": []any{textLeaf("")}}},
		"nested block":             {{"type": "callout", "id": "c", "children": []any{embed("e0", "")}}},
		"extra field":              {{"type": HTMLEmbedType, "id": "e0", "html": "", "src": "https://x", "children": []any{textLeaf("")}}},
	} {
		if err := Validate(Envelope{SchemaVersion: SchemaVersion, Value: value}); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

// Any block's indent stops at the catalog's ListIndentMax (Epo 2026-10-18),
// as the browser and the collaboration server check.
func TestBlockIndentStopsAtTheCatalogMax(t *testing.T) {
	item := func(indent int) Envelope {
		return Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{{"type": "p", "id": "l1", "indent": indent, "listStyleType": "disc", "children": []any{textLeaf("deep")}}}}
	}
	if err := Validate(item(embeds.ListIndentMax)); err != nil {
		t.Fatalf("indent %d: %v", embeds.ListIndentMax, err)
	}
	if err := Validate(item(embeds.ListIndentMax + 1)); err == nil {
		t.Fatalf("indent %d accepted", embeds.ListIndentMax+1)
	}
}

// A document a server writer makes new (an agent's material, a generated or
// extracted quiz) stops at each cap an editor stops at, though a stored one
// holds up to twice it (Epo 2026-11-22, "Yes, A everywhere"). Fails if a
// writer's new content may pass a cap again.
func TestCheckWrittenHoldsNewContentToTheCaps(t *testing.T) {
	part := func(n int) string {
		return fmt.Sprintf(`{"id":"p%d","blocks":[{"type":"text","text":"Answer?"}],"answer":{"type":"short","accepted":["alpha"]},"marks":1,"solution":[]}`, n)
	}
	quiz := func(parts int) string {
		list := make([]string, parts)
		for i := range list {
			list[i] = part(i)
		}
		raw, err := QuizDocument(json.RawMessage(`[{"id":"q1","stem":[],"parts":[`+strings.Join(list, ",")+`],"layout":"paper","labels":"letters"}]`), nil)
		if err != nil {
			t.Fatalf("%d parts: %v", parts, err)
		}
		return raw
	}
	if err := CheckWritten(quiz(fieldlimits.QuizQuestionParts)); err != nil {
		t.Fatalf("parts at the cap: %v", err)
	}
	if err := CheckWritten(quiz(fieldlimits.QuizQuestionParts + 1)); err == nil {
		t.Fatal("a writer's question past the parts cap was accepted")
	}
	embed := func(id string) map[string]any {
		return map[string]any{"type": HTMLEmbedType, "id": id, "html": "<p>x</p>", "children": []any{textLeaf("")}}
	}
	note := func(embeds int) string {
		doc := Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{ParagraphNode("intro")}}
		for i := range embeds {
			doc.Value = append(doc.Value, embed(fmt.Sprintf("e%d", i)))
		}
		raw, err := Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	if err := CheckWritten(note(HTMLEmbedMaxCount)); err != nil {
		t.Fatalf("interactive blocks at the cap: %v", err)
	}
	if err := CheckWritten(note(HTMLEmbedMaxCount + 1)); err == nil ||
		!strings.Contains(err.Error(), "11 interactive blocks over 10") {
		t.Fatalf("an eleventh interactive block: %v", err)
	}
	diagram, err := MermaidDocument("flowchart LR\n"+strings.Repeat("x", embeds.MermaidSourceMax), "")
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckWritten(diagram); err == nil || !strings.Contains(err.Error(), "diagram source characters") {
		t.Fatalf("a writer's diagram source past the cap: %v", err)
	}
}

// A new quiz's refused question is named as the check names it (by its part
// or its id), as an added question is; one with no id, by its place.
func TestQuizDocumentRefusalNamesThePart(t *testing.T) {
	_, err := QuizDocument(json.RawMessage(`[{"id":"q1","stem":[],"parts":[{"id":"p1","blocks":[{"type":"text","text":"Why?"}],`+
		`"answer":{"type":"open","accepted":[]},"marks":2,"solution":[],"markscheme":[{"text":"A reason","marks":1}]}],"layout":"paper","labels":"letters"}]`), nil)
	if want := "invalid material document: invalid question: part p1: marking items must add up to the part's marks"; err == nil || err.Error() != want {
		t.Fatalf("got %v, want %q", err, want)
	}
	_, err = QuizDocument(json.RawMessage(`[{"stem":[]}]`), nil)
	if want := "invalid material document: questions[0]: invalid question: missing id"; err == nil || err.Error() != want {
		t.Fatalf("got %v, want %q", err, want)
	}
}

func TestQuizRoundTripPreservesEveryQuestionTypeAndGrading(t *testing.T) {
	questions := json.RawMessage(`[{"id": "q0", "stem": [{"type": "text", "text": "Shared $x$ context."}], "parts": [{"id": "p0", "blocks": [{"type": "text", "text": "Answer?"}], "answer": {"type": "mcq", "options": ["A", "B"], "correct": [0]}, "marks": 1, "solution": []}], "layout": "paper", "labels": "letters"}, {"id": "q1", "stem": [{"type": "text", "text": "Shared $x$ context."}], "parts": [{"id": "p1", "blocks": [{"type": "text", "text": "Answer?"}], "answer": {"type": "mcq", "options": ["A", "B"], "correct": [0, 1]}, "marks": 1, "solution": []}], "layout": "paper", "labels": "letters"}, {"id": "q2", "stem": [{"type": "text", "text": "Shared $x$ context."}], "parts": [{"id": "p2", "blocks": [{"type": "text", "text": "Answer?"}], "answer": {"type": "boolean", "correct": false}, "marks": 1, "solution": []}], "layout": "paper", "labels": "letters"}, {"id": "q3", "stem": [{"type": "text", "text": "Shared $x$ context."}], "parts": [{"id": "p3", "blocks": [{"type": "text", "text": "Answer?"}], "answer": {"type": "short", "accepted": ["alpha"]}, "marks": 1, "solution": []}], "layout": "paper", "labels": "letters"}, {"id": "q4", "stem": [{"type": "text", "text": "Shared $x$ context."}], "parts": [{"id": "p4", "blocks": [{"type": "text", "text": "Answer?"}], "answer": {"type": "matching", "options": ["unused", "X", "Y"], "pairs": [{"left": "A", "right": 1}, {"left": "B", "right": 1}]}, "marks": 1, "solution": []}], "layout": "paper", "labels": "letters"}, {"id": "q5", "stem": [{"type": "text", "text": "Shared $x$ context."}], "parts": [{"id": "p5", "blocks": [{"type": "text", "text": "Answer?"}], "answer": {"type": "ordering", "items": ["A", "B"]}, "marks": 1, "solution": []}], "layout": "paper", "labels": "letters"}, {"id": "q6", "stem": [{"type": "text", "text": "Shared $x$ context."}], "parts": [{"id": "p6", "blocks": [{"type": "text", "text": "Answer?"}], "answer": {"type": "open", "accepted": ["explanation"]}, "marks": 1, "markscheme": [{"text": "Correct answer", "marks": 1}], "solution": []}], "layout": "paper", "labels": "letters"}]`)
	raw, err := QuizDocument(questions, nil)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(raw, `"questions"`) {
		t.Fatalf("opaque questions property was persisted: %s", raw)
	}
	got, _, err := ExtractQuiz(raw)
	if err != nil {
		t.Fatal(err)
	}

	var wantValue, gotValue any
	if err := json.Unmarshal(questions, &wantValue); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(got, &gotValue); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(wantValue, gotValue) {
		t.Fatalf("question grading payload changed:\nwant %#v\ngot  %#v", wantValue, gotValue)
	}
}

func TestStandaloneArtifactDocumentsContainOnlyTheirCustomBlock(t *testing.T) {
	quiz, err := QuizDocument(json.RawMessage(
		`[{"id":"q1","stem":[{"type":"text","text":"Shared $x$ context."}],"parts":[{"id":"part-1","blocks":[{"type":"text","text":"Answer?"}],"answer":{"type":"short","accepted":["alpha"]},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}]`,
	), nil)
	if err != nil {
		t.Fatal(err)
	}
	flashcards, err := FlashcardsDocument([]Card{{ID: "c_1", Front: "A", Back: "B"}})
	if err != nil {
		t.Fatal(err)
	}
	mermaid, err := MermaidDocument("flowchart LR\nA-->B", "")
	if err != nil {
		t.Fatal(err)
	}

	for kind, raw := range map[string]string{
		"quiz":       quiz,
		"flashcards": flashcards,
		"mermaid":    mermaid,
	} {
		doc, err := Parse(raw)
		if err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		if len(doc.Value) != 1 || doc.Value[0]["type"] != kind {
			t.Fatalf("%s document retained metadata title content: %#v", kind, doc.Value)
		}
	}
}

func TestFillQuestionTypeIsRejected(t *testing.T) {
	_, err := QuizDocument(json.RawMessage(
		`[{"id":"q1","type":"fill","level":"recall","prompt":"Fill?","accepted":[{"value":"alpha"}]}]`,
	), nil)
	if err == nil {
		t.Fatal("fill type was accepted")
	}
}

func TestRewriteFlashcardIDsStripsRuntimeCommentMarks(t *testing.T) {
	raw, err := FlashcardsDocument([]Card{{ID: "c_old", Front: "Front", Back: "Back"}})
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := Parse(raw)
	front := firstChild(find(doc.Value, "flashcard"), "flashcard_front")
	front["children"] = []any{map[string]any{"text": "Front", "comment": "disc_1"}}
	raw, _ = Marshal(doc)
	idMap := map[string]string{}
	rewritten, ids, err := RewriteFlashcardIDs(raw, idMap, func() string { return "c_new" })
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(ids, []string{"c_new"}) || idMap["c_old"] != "c_new" {
		t.Fatalf("unexpected mapping: %#v / %#v", ids, idMap)
	}
	reparsed, _ := Parse(rewritten)
	card := find(reparsed.Value, "flashcard")
	leaf := firstChild(card, "flashcard_front")["children"].([]any)[0].(map[string]any)
	if card["id"] != "c_new" || leaf["comment"] != nil {
		t.Fatalf("rewrite lost ID or retained comment metadata: %#v / %#v", card, leaf)
	}
}

func TestMarshalUsesJavaScriptCompatibleUTF8Escaping(t *testing.T) {
	raw, err := Marshal(Envelope{
		SchemaVersion: SchemaVersion,
		Value: []map[string]any{{
			"type":     "p",
			"children": []any{textLeaf("<>&\u2028\u2029")},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(raw, "<>&\u2028\u2029") ||
		strings.Contains(raw, `\u003c`) ||
		strings.Contains(raw, `\u2028`) ||
		strings.Contains(raw, `\u2029`) {
		t.Fatalf("JSON escaping does not match JSON.stringify: %q", raw)
	}
}

func TestMetricsExcludeRuntimeCommentMarks(t *testing.T) {
	clean := `{"schemaVersion":1,"value":[{"children":[{"bold":true,"commentary":"kept","text":"annotated"}],"id":"block_1","type":"p"}]}`
	marked := `{"schemaVersion":1,"value":[{"children":[{"bold":true,"comment":"discussion_1","comment_thread_1":true,"commentary":"kept","text":"annotated"}],"id":"block_1","type":"p"}]}`
	cleanMetrics, err := Metrics(clean)
	if err != nil {
		t.Fatal(err)
	}
	markedMetrics, err := Metrics(marked)
	if err != nil {
		t.Fatal(err)
	}
	if markedMetrics != cleanMetrics {
		t.Fatalf("runtime comment metrics = %+v, want %+v", markedMetrics, cleanMetrics)
	}
}

func TestMetricsMeasureEveryStructurallyValidDeepNode(t *testing.T) {
	node := map[string]any{"text": "bottom"}
	const depth = 300
	for range depth {
		node = map[string]any{
			"type":     "blockquote",
			"children": []any{node},
		}
	}
	doc := Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{node}}
	projection, err := NewProjection(doc)
	if err != nil {
		t.Fatal(err)
	}
	metrics, err := Metrics(projection.Raw)
	if err != nil {
		t.Fatal(err)
	}
	if metrics.MaxDepth != depth || metrics.NodeCount != depth+1 {
		t.Fatalf("deep metrics = %+v, want depth %d and %d nodes", metrics, depth, depth+1)
	}
}

func TestValidationRejectsOpaqueAndVoidCustomElements(t *testing.T) {
	cases := []Envelope{
		{
			SchemaVersion: 1,
			Value: []map[string]any{{
				"type": "quiz", "id": "quiz_1", "questions": []any{},
				"children": []any{textLeaf("")},
			}},
		},
		{
			SchemaVersion: 1,
			Value: []map[string]any{{
				"type": "flashcards", "id": "flashcardSet_1", "cards": []any{},
				"children": []any{textLeaf("")},
			}},
		},
		{
			SchemaVersion: 1,
			Value: []map[string]any{{
				"type": "mermaid", "id": "mermaid_1", "code": "A-->B",
				"children": []any{textElement("mermaid_caption", "")},
			}},
		},
		{SchemaVersion: 1, Value: []map[string]any{{"type": "p", "children": []any{}}}},
	}
	for i, doc := range cases {
		if err := Validate(doc); !errors.Is(err, ErrInvalid) {
			t.Fatalf("case %d: expected ErrInvalid, got %v", i, err)
		}
	}
}

func TestValidateKindRequiresTypedElement(t *testing.T) {
	raw, err := Marshal(Empty())
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateKind(raw, "quiz"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected missing quiz element to fail, got %v", err)
	}
	if err := ValidateKind(raw, "note"); err != nil {
		t.Fatalf("generic note should be valid: %v", err)
	}
}

func TestValidateKindRequiresUniqueTopLevelBlockIDs(t *testing.T) {
	for name, raw := range map[string]string{
		"missing": `{"schemaVersion":1,"value":[{"type":"p","children":[{"text":"body"}]}]}`,
		"duplicate": `{"schemaVersion":1,"value":[
			{"type":"p","id":"same","children":[{"text":"one"}]},
			{"type":"p","id":"same","children":[{"text":"two"}]}
		]}`,
	} {
		t.Run(name, func(t *testing.T) {
			if err := ValidateKind(raw, "note"); !errors.Is(err, ErrInvalid) {
				t.Fatalf("expected invalid top-level block IDs, got %v", err)
			}
		})
	}
}

func TestValidationAcceptsYouTubeEmbedAndRejectsUploadedVideo(t *testing.T) {
	valid := Envelope{
		SchemaVersion: 1,
		Value: []map[string]any{{
			"type": "video", "provider": "youtube", "videoId": "dQw4w9WgXcQ",
			"children": []any{textLeaf("")},
		}},
	}
	if err := Validate(valid); err != nil {
		t.Fatalf("YouTube embed should validate: %v", err)
	}
	for _, node := range []map[string]any{
		{
			"type": "video", "provider": "youtube", "videoId": "short",
			"children": []any{textLeaf("")},
		},
		{
			"type": "video", "provider": "upload", "videoId": "dQw4w9WgXcQ",
			"children": []any{textLeaf("")},
		},
		{
			"type": "video", "provider": "youtube", "videoId": "dQw4w9WgXcQ",
			"assetId": "asset-1", "children": []any{textLeaf("")},
		},
	} {
		if err := Validate(Envelope{SchemaVersion: 1, Value: []map[string]any{node}}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid video node accepted: %v", err)
		}
	}
}

func TestRewriteClonedEditorAssetIDsDropsUncopiedAssets(t *testing.T) {
	raw, err := Marshal(Envelope{
		SchemaVersion: SchemaVersion,
		Value: []map[string]any{
			{"type": "p", "id": "before", "children": []any{textLeaf("before")}},
			{"type": "img", "id": "ready", "assetId": "asset-ready", "children": []any{textLeaf("")}},
			{"type": "audio", "id": "pending", "assetId": "asset-pending", "children": []any{textLeaf("")}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	rewritten, err := RewriteClonedEditorAssetIDs(raw, map[string]string{
		"asset-ready": "asset-clone",
	})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(rewritten, "asset-pending") || strings.Contains(rewritten, `"id":"pending"`) {
		t.Fatalf("uncopied asset node survived: %s", rewritten)
	}
	if !strings.Contains(rewritten, `"assetId":"asset-clone"`) {
		t.Fatalf("ready asset was not rewritten: %s", rewritten)
	}
}

func TestEditorAssetIDsFindsNestedUniqueReferences(t *testing.T) {
	raw, err := Marshal(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{
		{
			"type": "column_group", "children": []any{
				map[string]any{"type": "img", "assetId": "asset-one", "children": []any{textLeaf("")}},
				map[string]any{"type": "audio", "assetId": "asset-two", "children": []any{textLeaf("")}},
			},
		},
		map[string]any{"type": "img", "assetId": "asset-one", "children": []any{textLeaf("")}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	ids, err := EditorAssetIDs(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 2 {
		t.Fatalf("asset ids = %#v, want two distinct references", ids)
	}
}

func TestRewriteClonedEditorAssetIDsLeavesValidEmptyDocument(t *testing.T) {
	raw, err := Marshal(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{{
		"type": "img", "id": "pending", "assetId": "asset-pending", "children": []any{textLeaf("")},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	rewritten, err := RewriteClonedEditorAssetIDs(raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Parse(rewritten); err != nil {
		t.Fatalf("empty clone document is invalid: %v", err)
	}
	if strings.Contains(rewritten, "asset-pending") {
		t.Fatalf("uncopied asset survived: %s", rewritten)
	}
}

func TestQuizImageEditorAssetsAreFoundAndRewrittenOnClone(t *testing.T) {
	image := func(assetID string) map[string]any {
		return map[string]any{"type": "image", "image": map[string]any{"assetId": assetID}, "width": 10, "height": 10, "description": "Figure"}
	}
	text := map[string]any{"type": "text", "text": "Answer?"}
	question := func(id string, stem, blocks, solution []any) map[string]any {
		q := map[string]any{
			"id": id, "stem": stem, "layout": "paper", "labels": "letters",
			"parts": []any{map[string]any{
				"id": id + "-part", "blocks": blocks, "solution": solution,
				"answer": map[string]any{"type": "boolean", "correct": true},
				"marks":  1,
			}},
		}
		return map[string]any{"type": "quiz_question", "id": id, "question": q, "children": []any{textLeaf("")}}
	}
	raw, err := Marshal(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{{
		"type": "quiz", "id": "quiz", "children": []any{
			question("kept", []any{image("asset-ready")}, []any{text}, []any{image("asset-gone")}),
			question("dropped", []any{}, []any{image("asset-gone")}, []any{}),
		},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	ids, err := EditorAssetIDs(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 2 {
		t.Fatalf("asset ids = %#v, want the two quiz image assets", ids)
	}
	rewritten, err := RewriteClonedEditorAssetIDs(raw, map[string]string{"asset-ready": "asset-clone"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Parse(rewritten); err != nil {
		t.Fatalf("cloned quiz is invalid: %v", err)
	}
	if !strings.Contains(rewritten, `"assetId":"asset-clone"`) || strings.Contains(rewritten, "asset-gone") || strings.Contains(rewritten, `"dropped"`) {
		t.Fatalf("quiz images were not rewritten: %s", rewritten)
	}
}

func TestFlashcardImagesAreFoundRewrittenAndChecked(t *testing.T) {
	raw, err := FlashcardsDocument([]Card{
		{ID: "kept", Front: "Mitochondria", Back: "ATP", Image: &CardImage{AssetID: "asset-ready"}, BackImage: &CardImage{AssetID: "asset-back"}},
		{ID: "lost", Front: "Nucleus", Back: "DNA", BackImage: &CardImage{AssetID: "asset-gone"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	ids, err := EditorAssetIDs(raw)
	if err != nil || len(ids) != 3 {
		t.Fatalf("asset ids = %#v, %v; want every card picture", ids, err)
	}
	rewritten, err := RewriteClonedEditorAssetIDs(raw, map[string]string{"asset-ready": "asset-clone", "asset-back": "asset-back-clone"})
	if err != nil {
		t.Fatal(err)
	}
	cards, err := ExtractFlashcards(rewritten)
	if err != nil {
		t.Fatal(err)
	}
	// An uncopied picture leaves its card in place, without the picture.
	if len(cards) != 2 || cards[0].Image == nil || cards[0].Image.AssetID != "asset-clone" ||
		cards[0].BackImage == nil || cards[0].BackImage.AssetID != "asset-back-clone" || cards[1].BackImage != nil {
		t.Fatalf("cloned cards = %+v", cards)
	}
	if err := ValidateKind(rewritten, "flashcards"); err != nil {
		t.Fatalf("cloned set is invalid: %v", err)
	}

	// A stored set holds a face up to twice its cap, as two people typing in it
	// at once may pass the cap (Epo 2026-11-22); a writer stops at the cap.
	for _, back := range []int{MaxCardBackRunes + 1, 2 * MaxCardBackRunes} {
		set, err := FlashcardsDocument([]Card{{ID: "c", Front: "f", Back: strings.Repeat("é", back)}})
		if err != nil {
			t.Fatalf("a %d-rune back: %v", back, err)
		}
		if err := ValidateKind(set, "flashcards"); err != nil {
			t.Fatalf("a %d-rune back was refused: %v", back, err)
		}
	}
	long := Card{ID: "c", Front: "f", Back: strings.Repeat("é", 2*MaxCardBackRunes+1)}
	if _, err := FlashcardsDocument([]Card{long}); err == nil {
		t.Fatal("a back over twice the limit was accepted")
	}
	// The front is capped too, at 200 runes (security regression: a stored
	// set Go cannot project breaks the material for everyone).
	if _, err := FlashcardsDocument([]Card{{ID: "c", Front: strings.Repeat("é", 2*MaxCardFrontRunes+1), Back: "b"}}); err == nil ||
		!strings.Contains(err.Error(), "a flashcard front holds at most 400 characters") {
		t.Fatalf("a front over twice the limit: %v", err)
	}
	if _, err := FlashcardsDocument([]Card{{ID: "c", Front: strings.Repeat("é", 2*MaxCardFrontRunes), Back: "b"}}); err != nil {
		t.Fatalf("a front at twice the limit was refused: %v", err)
	}
	if err := ValidateCardText(strings.Repeat("é", MaxCardFrontRunes+1), "b"); err == nil ||
		!strings.Contains(err.Error(), "a flashcard front holds at most 200 characters") {
		t.Fatalf("a writer's front over the limit: %v", err)
	}
	if err := ValidateCardText("f", strings.Repeat("é", MaxCardBackRunes)); err != nil {
		t.Fatalf("a writer's back at the limit: %v", err)
	}
	badImage := strings.Replace(raw, `"assetId":"asset-ready"`, `"assetId":"asset-ready","url":"https://x"`, 1)
	if err := ValidateKind(badImage, "flashcards"); err == nil {
		t.Fatal("an image with extra keys was accepted")
	}
}

// A Mermaid source stops at twice the catalog's MermaidSourceMax UTF-16 units
// (Epo 2026-10-22; twice, as two people typing at once may pass the cap the
// editor stops at, Epo 2026-11-22), as the browser and the collaboration
// server check; an astral character counts two. Security regression: an
// unbounded source costs every reader's browser a render that never ends.
func TestMermaidSourceStopsAtTheCatalogMax(t *testing.T) {
	diagram := func(source string) Envelope {
		return Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{{
			"type": "mermaid", "id": "m1", "source": source,
			"children": []any{textElement("mermaid_caption", "")},
		}}}
	}
	most := 2 * embeds.MermaidSourceMax
	if err := Validate(diagram(strings.Repeat("x", embeds.MermaidSourceMax+1))); err != nil {
		t.Fatalf("source past the cap: %v", err)
	}
	full := "flowchart LR\n" + strings.Repeat("x", most-len("flowchart LR\n")-2) + "😀"
	if err := Validate(diagram(full)); err != nil {
		t.Fatalf("source at twice the cap: %v", err)
	}
	if err := Validate(diagram(full + "x")); err == nil || !strings.Contains(err.Error(), "over 100000 characters") {
		t.Fatalf("source over twice the cap: %v", err)
	}
	if _, err := FromLegacyMarkdown("diagram", "```mermaid\n"+full+"x\n```"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("generated diagram over the cap: %v", err)
	}
}

func TestDiagramContract(t *testing.T) {
	raw, err := FromLegacyMarkdown("diagram", "```mermaid\nflowchart LR\nA-->B\n```")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	node := find(doc.Value, "mermaid")
	if node == nil || node["source"] != "flowchart LR\nA-->B" ||
		node["id"] == "" || firstChild(node, "mermaid_caption") == nil {
		t.Fatalf("unexpected diagram node: %#v", node)
	}
	if _, hasCode := node["code"]; hasCode {
		t.Fatalf("legacy code property survived: %#v", node)
	}
}

// A create stores a valid document or, for a mindmap or diagram, converts the
// generator's mermaid markdown. An invalid JSON note (indent past
// ListIndentMax) or plain text in a note is refused, never stored as text.
func TestCreateContentRefusesInvalidDocuments(t *testing.T) {
	deep, err := json.Marshal(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{
		{"type": "p", "id": "l1", "indent": embeds.ListIndentMax + 1, "listStyleType": "disc", "children": []any{textLeaf("deep")}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"indent 9": string(deep), "plain text": "alpha"} {
		if _, err := FromLegacyMarkdown("note", content); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: err = %v, want ErrInvalid", name, err)
		}
	}
	if _, err := FromLegacyMarkdown("diagram", string(deep)); !errors.Is(err, ErrInvalid) {
		t.Errorf("an invalid JSON diagram became mermaid source: %v", err)
	}
	valid, err := Marshal(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{ParagraphNode("kept")}})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := FromLegacyMarkdown("note", valid); err != nil || got != valid {
		t.Fatalf("valid note = %q, %v", got, err)
	}
}

func TestGeneratorReplayIgnoresMintedIDs(t *testing.T) {
	diagram, err := FromLegacyMarkdown("diagram", "```mermaid\nflowchart LR\nA-->B\n```")
	if err != nil {
		t.Fatal(err)
	}
	source, err := ExtractMermaidSource(diagram)
	if err != nil {
		t.Fatal(err)
	}
	if source != IncomingMermaidSource("```mermaid\nflowchart LR\nA-->B\n```") {
		t.Fatalf("mermaid replay source = %q", source)
	}
	if IncomingMermaidSource("```mermaid\nflowchart LR\nA-->C\n```") == source {
		t.Fatal("mermaid mismatch should not compare equal")
	}
}

// overLimitEnvelope builds a document whose node count is past MaxNodes.
func overLimitEnvelope() Envelope {
	value := make([]map[string]any, 0, MaxNodes)
	for i := range MaxNodes {
		value = append(value, map[string]any{
			"type":     "p",
			"id":       fmt.Sprintf("block_%d", i),
			"children": []any{textLeaf("x")},
		})
	}
	return Envelope{SchemaVersion: SchemaVersion, Value: value}
}

func TestLimitsGateWritesButNotReads(t *testing.T) {
	doc := overLimitEnvelope()
	// Encode without Marshal so the fixture bypasses the write gate the way a
	// bypassed user, an operator import or a lowered limit would.
	encoded, err := marshalCanonicalJSON(doc)
	if err != nil {
		t.Fatal(err)
	}
	raw := string(encoded)

	parsed, err := Parse(raw)
	if err != nil {
		t.Fatalf("read of an over-limit document failed: %v", err)
	}
	if len(parsed.Value) != len(doc.Value) {
		t.Fatalf("read returned %d nodes, want %d", len(parsed.Value), len(doc.Value))
	}

	metrics, err := Metrics(raw)
	if err != nil {
		t.Fatalf("metrics of an over-limit document failed: %v", err)
	}
	if metrics.NodeCount <= MaxNodes {
		t.Fatalf("fixture is not over the node limit: %d", metrics.NodeCount)
	}
	if err := metrics.LimitError(); !errors.Is(err, ErrLimitExceeded) {
		t.Fatalf("metrics.LimitError() = %v, want ErrLimitExceeded", err)
	}

	if _, err := Marshal(doc); !errors.Is(err, ErrLimitExceeded) {
		t.Fatalf("Marshal accepted an over-limit document: %v", err)
	}
	projected, err := NewProjection(doc)
	if err != nil {
		t.Fatalf("projection serialization rejected valid over-limit content: %v", err)
	}
	if projected.Raw != raw {
		t.Fatal("projection serialization did not preserve canonical over-limit content")
	}
}

func TestProjectionSerializationStillRejectsInvalidStructure(t *testing.T) {
	doc := Empty()
	doc.Value[0]["children"] = []any{map[string]any{
		"text":     "invalid",
		"children": []any{},
	}}
	if _, err := NewProjection(doc); !errors.Is(err, ErrInvalid) {
		t.Fatalf("NewProjection accepted invalid structure: %v", err)
	}
}

// A limit breach still reads as invalid so the handlers that already answer 400
// for rejected writes keep doing so.
func TestLimitExceededIsAnInvalidDocument(t *testing.T) {
	if !errors.Is(ErrLimitExceeded, ErrInvalid) {
		t.Fatal("ErrLimitExceeded no longer satisfies errors.Is(err, ErrInvalid)")
	}
}

func TestParseRejectsNestingBeyondTheRecursionCeiling(t *testing.T) {
	var builder strings.Builder
	builder.WriteString(`{"schemaVersion":1,"value":[`)
	depth := depthCeiling + 2
	for range depth {
		builder.WriteString(`{"type":"p","id":"b","children":[`)
	}
	builder.WriteString(`{"text":"x"}`)
	for range depth {
		builder.WriteString(`]}`)
	}
	builder.WriteString(`]}`)
	if _, err := Parse(builder.String()); !errors.Is(err, ErrInvalid) {
		t.Fatalf("pathological nesting error = %v, want invalid", err)
	}
}

func TestSuggestionPropertiesAreRejected(t *testing.T) {
	for _, raw := range []string{
		`{"schemaVersion":1,"value":[{"type":"p","id":"block","children":[{"text":"x","suggestion":true}]}]}`,
		`{"schemaVersion":1,"value":[{"type":"p","id":"block","children":[{"text":"x","suggestion_insert":{"id":"old"}}]}]}`,
		`{"schemaVersion":1,"value":[{"type":"p","id":"block","suggestion":{"id":"old"},"children":[{"text":"x"}]}]}`,
	} {
		if _, err := Parse(raw); !errors.Is(err, ErrInvalid) {
			t.Fatalf("obsolete suggestion metadata error = %v, want invalid", err)
		}
	}
}

func TestNoteKeepsStudyBlocksAsReferences(t *testing.T) {
	quiz, err := QuizDocument(json.RawMessage(`[{"id":"q1","stem":[{"type":"text","text":"Shared $x$ context."}],"parts":[{"id":"part-1","blocks":[{"type":"text","text":"Answer?"}],"answer":{"type":"short","accepted":["alpha"]},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateKind(quiz, "note"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("note should reject an inline quiz block, got %v", err)
	}
	ref := MaterialRefNode("mat_child", "quiz")
	if _, err := Marshal(Envelope{SchemaVersion: 1, Value: []map[string]any{{
		"type": "callout", "id": "block_1", "children": []any{ref},
	}}}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a nested reference should be refused, got %v", err)
	}
	withRef, err := Marshal(Envelope{SchemaVersion: 1, Value: []map[string]any{
		ParagraphNode("intro"), ref,
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateKind(withRef, "note"); err != nil {
		t.Fatalf("top-level reference should be valid: %v", err)
	}
	if err := ValidateKind(withRef, "quiz"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a quiz material should reject references, got %v", err)
	}
	refs, err := ExtractMaterialRefs(withRef)
	if err != nil {
		t.Fatal(err)
	}
	if len(refs) != 1 || refs[0].MaterialID != "mat_child" || refs[0].Kind != "quiz" {
		t.Fatalf("refs = %#v", refs)
	}
	rewritten, err := RewriteMaterialRefIDs(withRef, map[string]string{"mat_child": "mat_clone"})
	if err != nil {
		t.Fatal(err)
	}
	refs, err = ExtractMaterialRefs(rewritten)
	if err != nil {
		t.Fatal(err)
	}
	if len(refs) != 1 || refs[0].MaterialID != "mat_clone" {
		t.Fatalf("rewritten refs = %#v", refs)
	}
	// A reference to a material the clone did not copy is dropped.
	dropped, err := RewriteMaterialRefIDs(withRef, map[string]string{})
	if err != nil {
		t.Fatal(err)
	}
	if refs, err = ExtractMaterialRefs(dropped); err != nil || len(refs) != 0 ||
		!strings.Contains(dropped, "intro") {
		t.Fatalf("unmapped reference kept: %v %s", err, dropped)
	}
	// Converted agent markdown holds a pending reference until Go resolves it
	// to the row made for it; no document holds one (live-items REVIEW5).
	pending, err := json.Marshal(Envelope{SchemaVersion: 1, Value: []map[string]any{
		{"type": RefType, "id": "r", "materialId": "", "pending": "questions: []", "refKind": "quiz", "children": []any{textLeaf("")}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Parse(string(pending)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a pending reference parses: %v", err)
	}
	resolved, err := ResolvePendingRefs(string(pending), []string{"mat_new"})
	if err != nil {
		t.Fatal(err)
	}
	if refs, err := ExtractMaterialRefs(resolved); err != nil || len(refs) != 1 || refs[0].MaterialID != "mat_new" {
		t.Fatalf("resolved references = %v %v", refs, err)
	}
	for _, broken := range []map[string]any{
		{"type": RefType, "id": "r", "materialId": "", "refKind": "quiz", "children": []any{textLeaf("")}},
		{"type": RefType, "id": "r", "materialId": "m", "pending": "questions: []", "refKind": "quiz", "children": []any{textLeaf("")}},
		{"type": RefType, "id": "r", "materialId": "m", "refKind": "note", "children": []any{textLeaf("")}},
		{"type": RefType, "id": "r", "materialId": "m", "refKind": "quiz", "children": []any{textLeaf("x")}},
	} {
		raw, err := json.Marshal(Envelope{SchemaVersion: 1, Value: []map[string]any{broken}})
		if err != nil {
			t.Fatal(err)
		}
		if err := ValidateKind(string(raw), "note"); !errors.Is(err, ErrInvalid) {
			t.Fatalf("expected %v to be rejected, got %v", broken, err)
		}
	}
}

func TestPlainMentionsKeepsOnlyLiveUsers(t *testing.T) {
	raw := `{"schemaVersion":1,"value":[
		{"type":"p","id":"b1","children":[{"text":"Ask "},{"type":"mention","key":"u_member","value":"Ana","children":[{"text":""}]},{"text":" and "},{"type":"mention","key":"u_gone","value":"Bo","children":[{"text":""}]}]},
		{"type":"callout","id":"b2","children":[{"type":"p","children":[{"type":"mention","key":"u_gone","value":"Bo","children":[{"text":""}]}]}]}
	]}`
	out, err := PlainMentions(raw, func(id string) bool { return id == "u_member" })
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out, "u_gone") || strings.Count(out, `"text":"@Bo"`) != 2 ||
		!strings.Contains(out, `"key":"u_member"`) {
		t.Fatalf("mentions = %s", out)
	}
}

func TestResolvePendingRefsPointsFencesAtTheirRows(t *testing.T) {
	raw := `{"schemaVersion":1,"value":[` +
		`{"type":"material_ref","id":"r1","materialId":"","refKind":"quiz","pending":"questions: []","children":[{"text":""}]},` +
		`{"type":"p","children":[{"text":"between"}]},` +
		`{"type":"material_ref","id":"r2","materialId":"","refKind":"flashcards","pending":"cards: []","children":[{"text":""}]}]}`
	out, err := ResolvePendingRefs(raw, []string{"mat_q", "mat_f"})
	if err != nil {
		t.Fatal(err)
	}
	refs, err := ExtractMaterialRefs(out)
	if err != nil || len(refs) != 2 || refs[0].MaterialID != "mat_q" || refs[1].MaterialID != "mat_f" {
		t.Fatalf("refs = %+v, err = %v", refs, err)
	}
	if strings.Contains(out, "pending") {
		t.Fatalf("a resolved reference kept its fence body: %s", out)
	}
	if _, err := ResolvePendingRefs(raw, []string{"mat_q"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a count mismatch was accepted: %v", err)
	}
}

// The store reads a projection's kind check, references and assets from the
// value it serialized instead of parsing Raw again; both must agree.
func TestProjectionReadsWhatItsJSONHolds(t *testing.T) {
	paragraph := ParagraphNode("")
	paragraph["children"] = []any{map[string]any{"text": "marked", "comment": true, "comment_thread": true}}
	doc := Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{
		paragraph,
		MaterialRefNode("mat_child", "quiz"),
		{"type": "column_group", "id": "block_columns", "children": []any{
			map[string]any{"type": "img", "assetId": "asset-one", "children": []any{textLeaf("")}},
		}},
		{"type": "img", "id": "block_image", "assetId": "asset-two", "children": []any{textLeaf("")}},
	}}
	projection, err := NewProjection(doc)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(projection.Raw, "comment") {
		t.Fatalf("runtime comment marks reached the stored JSON: %s", projection.Raw)
	}
	metrics, err := Metrics(projection.Raw)
	if err != nil {
		t.Fatal(err)
	}
	if projection.Metrics != metrics {
		t.Fatalf("projection metrics = %+v, stored JSON measures %+v", projection.Metrics, metrics)
	}
	for _, kind := range []string{"note", "quiz", "flashcards", "diagram"} {
		parsed := ValidateKind(projection.Raw, kind)
		if got := projection.ValidateKind(kind); (got == nil) != (parsed == nil) {
			t.Fatalf("ValidateKind(%s) = %v, stored JSON gives %v", kind, got, parsed)
		}
	}
	refs, err := ExtractMaterialRefs(projection.Raw)
	if err != nil {
		t.Fatal(err)
	}
	if got := projection.MaterialRefs(); !reflect.DeepEqual(got, refs) || len(refs) != 1 {
		t.Fatalf("refs = %#v, stored JSON gives %#v", got, refs)
	}
	assets, err := EditorAssetIDs(projection.Raw)
	if err != nil {
		t.Fatal(err)
	}
	got := projection.EditorAssetIDs()
	slices.Sort(got)
	slices.Sort(assets)
	if !slices.Equal(got, assets) || len(assets) != 2 {
		t.Fatalf("asset ids = %v, stored JSON gives %v", got, assets)
	}
}

// A resizable block stores exactly what MediaFrame's resize handles write:
// "<n>%" with n a whole number from 20 to 100.
func TestResizableBlocksTakeOnlyTheResizeWidth(t *testing.T) {
	raw, err := os.ReadFile("../questions/testdata/rich-blocks.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	stem := fixture.Question["stem"].([]any)
	blocks := map[string]func() map[string]any{
		"chart": func() map[string]any {
			return map[string]any{"type": "chart", "id": "b", "block": stem[2], "children": []any{textLeaf("")}}
		},
		"graph": func() map[string]any {
			return map[string]any{"type": "graph", "id": "b", "block": stem[1], "children": []any{textLeaf("")}}
		},
		"film": func() map[string]any {
			return map[string]any{"type": FilmType, "id": "b", "fileId": "f_a", "children": []any{textLeaf("")}, "transparent": true, "hideControls": false}
		},
		"image": func() map[string]any {
			return map[string]any{"type": "img", "id": "b", "assetId": "asset", "children": []any{textLeaf("")}}
		},
		"mermaid": func() map[string]any {
			return map[string]any{"type": "mermaid", "id": "b", "source": "flowchart LR", "children": []any{
				map[string]any{"type": "mermaid_caption", "children": []any{textLeaf("")}},
			}}
		},
		"video": func() map[string]any {
			return map[string]any{"type": "video", "id": "b", "provider": "youtube", "videoId": "dQw4w9WgXcQ", "children": []any{textLeaf("")}}
		},
	}
	validate := func(block map[string]any) error {
		return Validate(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{block}})
	}
	for kind, block := range blocks {
		if err := validate(block()); err != nil {
			t.Fatalf("%s without width: %v", kind, err)
		}
		for _, width := range []string{"20%", "55%", "100%"} {
			node := block()
			node["width"] = width
			if err := validate(node); err != nil {
				t.Fatalf("%s width %q: %v", kind, width, err)
			}
		}
		for _, width := range []any{"19%", "101%", float64(50), "50px", "50.5%", "050%", "1e99%", 1e99, nil} {
			node := block()
			node["width"] = width
			if err := validate(node); err == nil || !strings.Contains(err.Error(), "width must be a whole percentage from 20 to 100") {
				t.Fatalf("%s width %#v: %v", kind, width, err)
			}
		}
	}
}

// A column stores the widths the editor writes: its layout presets and Plate's
// normalizer's floats, a plain decimal percentage above 0 and at most 100.
func TestColumnsTakeOnlyTheEditorWidth(t *testing.T) {
	validate := func(width any, set bool) error {
		column := map[string]any{"type": "column", "children": []any{
			map[string]any{"type": "p", "children": []any{textLeaf("a")}},
		}}
		if set {
			column["width"] = width
		}
		group := map[string]any{"type": "column_group", "id": "g", "children": []any{column, map[string]any{
			"type": "column", "children": []any{map[string]any{"type": "p", "children": []any{textLeaf("b")}}},
		}}}
		return Validate(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{group}})
	}
	if err := validate(nil, false); err != nil {
		t.Fatalf("column without width: %v", err)
	}
	for _, width := range []string{"50%", "33.333%", "33.334%", "66.667%", "49.9995%", "33.333333333333336%", "100%", "0.5%"} {
		if err := validate(width, true); err != nil {
			t.Fatalf("column width %q: %v", width, err)
		}
	}
	for _, width := range []any{"0%", "101%", "100.5%", "050%", "50.0%", "50.%", ".5%", "5e1%", "-5%", "50", "50px", " 50%", "50%;color:red", float64(50), nil} {
		if err := validate(width, true); err == nil || !strings.Contains(err.Error(), "column width must be a percentage above 0 and at most 100") {
			t.Fatalf("column width %#v: %v", width, err)
		}
	}
}

// A table stores the column sizes and left margin Plate's table resizing
// writes: px as numbers of 0 or more, a column size possibly empty (null).
func TestTablesTakeOnlyThePlateSizes(t *testing.T) {
	validate := func(sizes map[string]any) error {
		table := map[string]any{"type": "table", "id": "t", "children": []any{
			map[string]any{"type": "tr", "children": []any{
				map[string]any{"type": "td", "children": []any{
					map[string]any{"type": "p", "children": []any{textLeaf("a")}},
				}},
			}},
		}}
		for key, value := range sizes {
			table[key] = value
		}
		return Validate(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{table}})
	}
	for _, sizes := range []map[string]any{
		{},
		{"colSizes": []any{float64(120), float64(0), 48.5, nil}},
		{"colSizes": []any{}},
		{"marginLeft": float64(0)},
		{"marginLeft": float64(24)},
	} {
		if err := validate(sizes); err != nil {
			t.Fatalf("table %v: %v", sizes, err)
		}
	}
	for _, sizes := range []map[string]any{
		{"colSizes": []any{"120"}},
		{"colSizes": []any{"120px;color:red"}},
		{"colSizes": []any{float64(-1)}},
		{"colSizes": "120"},
		{"colSizes": nil},
		{"marginLeft": "24px"},
		{"marginLeft": float64(-1)},
		{"marginLeft": nil},
	} {
		if err := validate(sizes); err == nil || !strings.Contains(err.Error(), "table ") {
			t.Fatalf("table %v: %v", sizes, err)
		}
	}
}

// An indent is a number (Plate draws it as a class and a margin).
func TestIndentIsANumber(t *testing.T) {
	validate := func(indent any) error {
		return Validate(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{
			{"type": "p", "indent": indent, "children": []any{textLeaf("a")}},
		}})
	}
	for _, indent := range []any{nil, float64(1), 1.5, float64(embeds.ListIndentMax)} {
		if err := validate(indent); err != nil {
			t.Fatalf("indent %#v: %v", indent, err)
		}
	}
	for _, indent := range []any{"1", "1 fixed", true} {
		if err := validate(indent); err == nil || !strings.Contains(err.Error(), "indent must be a number") {
			t.Fatalf("indent %#v: %v", indent, err)
		}
	}
}

// The marks Plate draws as styles live on text: an element carrying one is
// refused (the catalog forbids them on every element), a leaf keeps it.
func TestTextMarksStayOnText(t *testing.T) {
	marks := map[string]any{"color": "#c0392b", "backgroundColor": "#fdebd0", "fontSize": "20px", "fontFamily": "Georgia"}
	leaf := textLeaf("a")
	for key, value := range marks {
		leaf[key] = value
	}
	if err := Validate(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{
		{"type": "p", "children": []any{leaf}},
	}}); err != nil {
		t.Fatalf("marked text: %v", err)
	}
	for key, value := range marks {
		err := Validate(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{
			{"type": "p", key: value, "children": []any{textLeaf("a")}},
		}})
		if err == nil || !strings.Contains(err.Error(), "p cannot carry "+key) {
			t.Fatalf("element %s: %v", key, err)
		}
	}
}

// A text mark's or a list's style value holds any value a browser writes but
// no ";" and no control character (Epo Q380).
func TestStyleValuesHoldNoSemicolon(t *testing.T) {
	validate := func(node map[string]any) error {
		return Validate(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{node}})
	}
	leaf := func(key string, value any) map[string]any {
		text := textLeaf("a")
		text[key] = value
		return map[string]any{"type": "p", "children": []any{text}}
	}
	list := func(value any) map[string]any {
		return map[string]any{"type": "p", "indent": float64(1), "listStyleType": value, "children": []any{textLeaf("a")}}
	}
	browser := map[string]string{
		"backgroundColor": "color-mix(in srgb, red 50%, blue)",
		"color":           "var(--accent)",
		"fontFamily":      `"Times New Roman", serif`,
		"fontSize":        "1.2em",
	}
	for key, value := range browser {
		for _, ok := range []any{value, nil} {
			if err := validate(leaf(key, ok)); err != nil {
				t.Fatalf("%s %#v: %v", key, ok, err)
			}
		}
		for _, bad := range []any{value + ";x:y", value + "\x00", value + "\n", value + "\x7f", []any{"red"}} {
			if err := validate(leaf(key, bad)); err == nil || !strings.Contains(err.Error(), key+" may hold no semicolon or control character") {
				t.Fatalf("%s %#v: %v", key, bad, err)
			}
		}
	}
	for _, ok := range []any{"decimal", "lower-alpha", `"▪ "`, nil} {
		if err := validate(list(ok)); err != nil {
			t.Fatalf("listStyleType %#v: %v", ok, err)
		}
	}
	for _, bad := range []any{"decimal;x:y", "decimal\x1f", "decimal\x7f", float64(3)} {
		if err := validate(list(bad)); err == nil || !strings.Contains(err.Error(), "listStyleType may hold no semicolon or control character") {
			t.Fatalf("listStyleType %#v: %v", bad, err)
		}
	}
}

// The every-block note (testdata/every-block-note.json) holds each Plate type
// a note stores. The collaboration validator and the UAT note journey read the
// same file, so a renamed or newly strict field fails here before a saved note
// stops loading (an unreadable note made GET /api/public/notes/{token} a 500).
// Its quiz and flashcards blocks are imported fences, as the journey imports
// them: a note stores them once they name their rows.
func TestEveryBlockNoteFixtureIsValid(t *testing.T) {
	raw, err := os.ReadFile("testdata/every-block-note.json")
	if err != nil {
		t.Fatal(err)
	}
	// Unresolved, its fence bodies would reach the store: refused.
	if _, err := Parse(string(raw)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a note holding pending references: %v", err)
	}
	stored, err := ResolvePendingRefs(string(raw), []string{"mat_quiz", "mat_cards"})
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateKind(stored, "note"); err != nil {
		t.Fatal(err)
	}
	metrics, err := Metrics(stored)
	if err != nil {
		t.Fatal(err)
	}
	if err := metrics.LimitError(); err != nil {
		t.Fatal(err)
	}
}

// A new set holds at most CardCount cards; a stored one up to twice it, as
// two people adding cards at once may pass the cap (Epo 2026-12-11, 500).
func TestFlashcardSetsHoldTheirCardCap(t *testing.T) {
	cards := func(n int) []Card {
		out := make([]Card, n)
		for i := range out {
			out[i] = Card{ID: fmt.Sprintf("c%d", i), Front: "f", Back: "b"}
		}
		return out
	}
	if _, err := FlashcardsDocument(cards(fieldlimits.CardCount)); err != nil {
		t.Fatalf("a set at the cap: %v", err)
	}
	if _, err := FlashcardsDocument(cards(fieldlimits.CardCount + 1)); !errors.Is(err, ErrInvalid) ||
		!strings.Contains(err.Error(), "a flashcard set holds at most 500 cards") {
		t.Fatalf("a new set past the cap: %v", err)
	}
	stored := func(n int) string {
		children := make([]any, n)
		for i, card := range cards(n) {
			children[i] = cardNode(card)
		}
		raw, err := json.Marshal(artifactDocument(map[string]any{"type": "flashcards", "id": "s", "children": children}))
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	if err := ValidateKind(stored(2*fieldlimits.CardCount), "flashcards"); err != nil {
		t.Fatalf("a stored set at twice the cap: %v", err)
	}
	if err := ValidateKind(stored(2*fieldlimits.CardCount+1), "flashcards"); !errors.Is(err, ErrInvalid) ||
		!strings.Contains(err.Error(), "a flashcard set holds at most 1000 cards") {
		t.Fatalf("a stored set past twice the cap: %v", err)
	}
}

// Agent and generated cards are refused with a clear message before the
// document check: the front's and the back's caps, in runes.
func TestValidateCardText(t *testing.T) {
	if err := ValidateCardText(strings.Repeat("é", MaxCardFrontRunes), strings.Repeat("é", MaxCardBackRunes)); err != nil {
		t.Fatal(err)
	}
	if err := ValidateCardText(strings.Repeat("é", MaxCardFrontRunes+1), "b"); err == nil || err.Error() != "a flashcard front holds at most 200 characters" {
		t.Fatalf("long front: %v", err)
	}
	if err := ValidateCardText("f", strings.Repeat("é", MaxCardBackRunes+1)); err == nil || err.Error() != "a flashcard back holds at most 1000 characters" {
		t.Fatalf("long back: %v", err)
	}
}

func validateNote(nodes ...map[string]any) error {
	return Validate(Envelope{SchemaVersion: SchemaVersion, Value: nodes})
}

// Image and audio blocks name their editor asset and carry no URL, as the
// browser and the collaboration server refuse otherwise.
func TestMediaBlocksNameTheirAsset(t *testing.T) {
	for _, typ := range []string{"img", "audio"} {
		node := func(extra map[string]any) map[string]any {
			node := map[string]any{"type": typ, "id": "m", "children": []any{textLeaf("")}}
			for key, value := range extra {
				node[key] = value
			}
			return node
		}
		if err := validateNote(node(map[string]any{"assetId": "a1"})); err != nil {
			t.Fatalf("%s with its asset: %v", typ, err)
		}
		if err := validateNote(node(map[string]any{"assetId": "a1", "url": nil})); err != nil {
			t.Fatalf("%s with a null url: %v", typ, err)
		}
		for _, extra := range []map[string]any{{}, {"assetId": ""}, {"assetId": 7}} {
			if err := validateNote(node(extra)); err == nil || !strings.Contains(err.Error(), typ+" requires an assetId") {
				t.Fatalf("%s %v: %v", typ, extra, err)
			}
		}
		for _, key := range []string{"url", "src"} {
			if err := validateNote(node(map[string]any{"assetId": "a1", key: "https://x.test/a.png"})); err == nil ||
				!strings.Contains(err.Error(), typ+" cannot contain "+key) {
				t.Fatalf("%s with %s: %v", typ, key, err)
			}
		}
	}
}

// diagram and mindmap are material kinds, not node types: their material
// holds a mermaid block.
func TestDiagramAndMindmapAreNotNodeTypes(t *testing.T) {
	block := func(typ string) map[string]any {
		return map[string]any{"type": typ, "id": "d", "source": "flowchart LR", "children": []any{
			map[string]any{"type": "mermaid_caption", "children": []any{textLeaf("")}},
		}}
	}
	for _, kind := range []string{"diagram", "mindmap"} {
		if err := validateKind([]map[string]any{block("mermaid")}, kind); err != nil {
			t.Fatalf("%s with a mermaid block: %v", kind, err)
		}
		if err := validateKind([]map[string]any{block(kind)}, kind); err == nil {
			t.Fatalf("%s accepted a %s node", kind, kind)
		}
	}
}

// TestLiveFiguresReadButAreNotWritten: what a merge of two editors' changes
// leaves in a live figure (Epo 2026-10-18), a chart or plot without series,
// a pie with no positive total, a negative value or a second series, a line
// of one point, is read in a stored note, taken in a room's projection and in
// a whole-document note write (ValidateKind), while an agent's blocks
// (ParseWrite), another kind's document and a question block refuse it.
func TestLiveFiguresReadButAreNotWritten(t *testing.T) {
	figure := func(block map[string]any) string {
		raw, err := json.Marshal(Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{{
			"type": block["type"], "id": "f1", "block": block, "children": []any{map[string]any{"text": ""}},
		}}})
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	chart := func(kind string, series ...any) map[string]any {
		return map[string]any{"type": "chart", "kind": kind, "title": "T", "labels": []any{"a", "b"}, "series": append([]any{}, series...)}
	}
	values := func(v ...any) map[string]any { return map[string]any{"name": "S", "values": v} }
	plot := func(series ...any) map[string]any {
		return map[string]any{"type": "plot", "title": "P", "xTitle": "x", "yTitle": "y", "series": append([]any{}, series...)}
	}
	merged := map[string]map[string]any{
		"no series":             chart("bar"),
		"no positive total":     chart("pie", values(0, nil)),
		"a negative pie":        chart("stacked", values(2, -1)),
		"a second pie series":   chart("pie", values(1, 2), values(3, 4)),
		"a plot without series": plot(),
		"a line of one point":   plot(map[string]any{"name": "S", "points": []any{[]any{0, 0}}}),
	}
	for name, block := range merged {
		raw := figure(block)
		if _, err := Parse(raw); err != nil {
			t.Errorf("%s: a stored note does not read: %v", name, err)
		}
		doc, err := decode(raw)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := NewProjection(doc); err != nil {
			t.Errorf("%s: a room's projection is refused: %v", name, err)
		}
		if err := ValidateKind(raw, "note"); err != nil {
			t.Errorf("%s: a whole-document note write is refused: %v", name, err)
		}
		if _, err := ParseWrite(raw); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: an agent's blocks take it: %v", name, err)
		}
		if err := questions.ValidateBlock(block, questions.Policy{}); err == nil {
			t.Errorf("%s: a question block takes it", name)
		}
	}
	// Beyond the kept states a note write is still checked.
	if err := ValidateKind(figure(chart("radar", values(1, 2))), "note"); !errors.Is(err, ErrInvalid) {
		t.Errorf("an unknown chart kind is taken: %v", err)
	}
}

// A workspace clone renames questions' own topics to the copies' ids; one the
// clone has no copy of goes, and a question left with none follows its quiz's
// topic.
func TestRewriteQuestionTopics(t *testing.T) {
	question := func(id, topics string) string {
		return `{"id":"` + id + `","stem":[],"topicIds":` + topics + `,"parts":[{"id":"` + id + `p","blocks":[{"type":"text","text":"Why?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}`
	}
	raw, err := QuizDocument(json.RawMessage(`[`+question("q1", `["tp_gone","tp_old"]`)+`,`+question("q2", `["tp_gone"]`)+`]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	out, err := RewriteQuestionTopics(raw, map[string]string{"tp_old": "tp_new"})
	if err != nil {
		t.Fatal(err)
	}
	quiz, _, err := ExtractQuiz(out)
	if err != nil {
		t.Fatal(err)
	}
	var qs []map[string]any
	if err := json.Unmarshal(quiz, &qs); err != nil {
		t.Fatal(err)
	}
	if _, has := qs[1]["topicIds"]; fmt.Sprint(qs[0]["topicIds"]) != "[tp_new]" || has {
		t.Fatalf("topics = %v, %v", qs[0]["topicIds"], qs[1]["topicIds"])
	}
}

// A film is a top-level note block naming its file; a workspace clone points
// it at the file's copy and drops one whose file was not copied.
func TestFilmBlock(t *testing.T) {
	film := func(fileID string) map[string]any {
		return map[string]any{"type": FilmType, "id": "fm", "fileId": fileID, "children": []any{textLeaf("")}}
	}
	doc, err := Marshal(Envelope{SchemaVersion: 1, Value: []map[string]any{ParagraphNode("intro"), film("f_a")}})
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateKind(doc, "note"); err != nil {
		t.Fatalf("a film should be valid in a note: %v", err)
	}
	blank, err := json.Marshal(Envelope{SchemaVersion: 1, Value: []map[string]any{film(" ")}})
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateKind(string(blank), "note"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a film without its file should be refused, got %v", err)
	}
	moved, err := RewriteFilmFileIDs(doc, map[string]string{"f_a": "f_b"})
	if err != nil || !strings.Contains(moved, `"fileId":"f_b"`) {
		t.Fatalf("film not moved to the copy: %v %s", err, moved)
	}
	dropped, err := RewriteFilmFileIDs(doc, map[string]string{})
	if err != nil || strings.Contains(dropped, FilmType) || !strings.Contains(dropped, "intro") {
		t.Fatalf("film whose file was not copied kept: %v %s", err, dropped)
	}
}

// FilmFileIDs reads every film a clone moves, once each, from a note's own
// blocks, a set's card faces and a quiz's stem, group and part blocks (a
// note's embedded quiz and set are rows of those kinds); RewriteFilmFileIDs
// moves the same films in a set and a quiz.
func TestFilmFileIDs(t *testing.T) {
	film := func(fileID string) map[string]any {
		return map[string]any{"type": FilmType, "id": "fm_" + fileID, "fileId": fileID, "children": []any{textLeaf("")}}
	}
	note, err := Marshal(Envelope{SchemaVersion: 1, Value: []map[string]any{
		film("f_a"), ParagraphNode("between"), MaterialRefNode("mat_quiz", "quiz"), film("f_b"), film("f_a"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	set, err := FlashcardsDocument([]Card{
		{ID: "c1", Front: "Wave", Film: &CardFilm{FileID: "f_front"}},
		{ID: "c2", Front: "Tide", BackFilm: &CardFilm{FileID: "f_back"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := QuizDocument(json.RawMessage(`[{"id":"q1","stem":[{"type":"film","fileId":"f_stem"}],
		"layout":"paper","labels":"letters","groups":[{"id":"g1","blocks":[{"type":"text","text":"Context."},{"type":"film","fileId":"f_group"}]}],
		"parts":[{"id":"q1:part:1","group":"g1","blocks":[{"type":"text","text":"True?"},{"type":"film","fileId":"f_part"}],
		"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}]}]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		raw  string
		want []string
	}{
		"note": {note, []string{"f_a", "f_b"}},
		"set":  {set, []string{"f_front", "f_back"}},
		"quiz": {quiz, []string{"f_stem", "f_group", "f_part"}},
	} {
		if got, err := FilmFileIDs(c.raw); err != nil || !slices.Equal(got, c.want) {
			t.Errorf("%s films = %v, %v; want %v", name, got, err, c.want)
		}
	}
	moved := map[string]string{"f_front": "f_front2", "f_back": "f_back2", "f_stem": "f_stem2", "f_group": "f_group2", "f_part": "f_part2"}
	for name, c := range map[string]struct {
		raw  string
		want []string
	}{
		"set":  {set, []string{"f_front2", "f_back2"}},
		"quiz": {quiz, []string{"f_stem2", "f_group2", "f_part2"}},
	} {
		copied, err := RewriteFilmFileIDs(c.raw, moved)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := FilmFileIDs(copied); err != nil || !slices.Equal(got, c.want) {
			t.Errorf("%s copy films = %v, %v; want %v", name, got, err, c.want)
		}
	}
}

// A clone that drops a film drops the question whose part held nothing else,
// as it does for an image, and keeps the rest; a quiz left with none is an
// empty quiz. An unstorable copy failed the whole workspace's clone.
func TestRewriteFilmFileIDsDropsAnEmptiedQuestion(t *testing.T) {
	question := func(id, stem, blocks string) string {
		return `{"id":"` + id + `","stem":[` + stem + `],"layout":"paper","labels":"letters",
			"groups":[{"id":"` + id + `g","blocks":[{"type":"film","fileId":"f_gone"}]}],
			"parts":[{"id":"` + id + `:part:1","group":"` + id + `g","blocks":[` + blocks + `],
			"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}]}`
	}
	const film, text = `{"type":"film","fileId":"f_gone"}`, `{"type":"text","text":"True?"}`
	left := func(questions ...string) []string {
		t.Helper()
		raw, err := QuizDocument(json.RawMessage("["+strings.Join(questions, ",")+"]"), nil)
		if err != nil {
			t.Fatal(err)
		}
		copied, err := RewriteFilmFileIDs(raw, map[string]string{})
		if err != nil {
			t.Fatal(err)
		}
		doc, err := Parse(copied)
		if err != nil {
			t.Fatal(err)
		}
		ids := []string{}
		for _, child := range children(doc.Value[0]) {
			if q, ok := child["question"].(map[string]any); ok {
				ids = append(ids, q["id"].(string))
			}
		}
		return ids
	}
	if got := left(question("q1", "", film), question("q2", film, text), question("q3", text, text+","+film)); !slices.Equal(got, []string{"q2", "q3"}) {
		t.Fatalf("questions kept = %v", got)
	}
	if got := left(question("q1", text, film)); len(got) != 0 {
		t.Fatalf("a quiz of one emptied question keeps %v", got)
	}
}

// A note of nothing but empty text is blank; one block that keeps its content
// in fields (a table view, an equation, an uncaptioned diagram) is not, though
// it holds no text (the MCP tester's table-view-only note, 2026-12-06).
func TestNoteIsBlankCountsBlocksWithoutText(t *testing.T) {
	blank := func(nodes ...map[string]any) bool {
		t.Helper()
		raw, err := json.Marshal(Envelope{SchemaVersion: SchemaVersion, Value: nodes})
		if err != nil {
			t.Fatal(err)
		}
		empty, err := NoteIsBlank(string(raw))
		if err != nil {
			t.Fatal(err)
		}
		return empty
	}
	p := func(id, text string) map[string]any {
		return map[string]any{"type": "p", "id": id, "children": []any{textLeaf(text)}}
	}
	if !blank(p("p1", ""), map[string]any{"type": "h2", "id": "h1", "children": []any{textLeaf("  ")}}) {
		t.Fatal("a note of empty text is not blank")
	}
	for name, node := range map[string]map[string]any{
		"text":       p("p1", "Krebs"),
		"table view": tableViewNode("tv", smallTableView()),
		"equation":   {"type": "equation", "id": "e1", "texExpression": "x^2", "children": []any{textLeaf("")}},
		"diagram": {"type": "mermaid", "id": "m1", "source": "graph TD; A-->B", "children": []any{
			map[string]any{"type": "mermaid_caption", "children": []any{textLeaf("")}},
		}},
	} {
		if blank(p("p0", ""), node) {
			t.Errorf("a note holding a %s is blank", name)
		}
	}
}

// Each face holds one picture or one film; the films follow a workspace
// clone's file copies, and one whose file was not copied leaves its card.
func TestFlashcardFaceVisuals(t *testing.T) {
	card := Card{ID: "c", Film: &CardFilm{FileID: "f_front"}, BackImage: &CardImage{AssetID: "asset_1"}}
	raw, err := FlashcardsDocument([]Card{card, {ID: "d", Front: "Wave", BackFilm: &CardFilm{FileID: "f_back"}}})
	if err != nil {
		t.Fatal(err)
	}
	cards, err := ExtractFlashcards(raw)
	if err != nil || !reflect.DeepEqual(cards[0], card) || cards[1].BackFilm.FileID != "f_back" {
		t.Fatalf("extracted %+v, %v", cards, err)
	}
	for _, both := range []Card{
		{ID: "c", Image: &CardImage{AssetID: "a"}, Film: &CardFilm{FileID: "f"}},
		{ID: "c", BackImage: &CardImage{AssetID: "a"}, BackFilm: &CardFilm{FileID: "f"}},
	} {
		if _, err := FlashcardsDocument([]Card{both}); err == nil {
			t.Fatalf("accepted a picture and a film on one face: %+v", both)
		}
	}
	moved, err := RewriteFilmFileIDs(raw, map[string]string{"f_front": "f_copy"})
	if err != nil {
		t.Fatal(err)
	}
	if cards, err = ExtractFlashcards(moved); err != nil || cards[0].Film.FileID != "f_copy" ||
		len(cards) != 2 || cards[1].BackFilm != nil || cards[1].Front != "Wave" {
		t.Fatalf("cloned cards = %+v, %v", cards, err)
	}
}
