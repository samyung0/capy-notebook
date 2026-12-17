package questions

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
)

func TestSharedFixtures(t *testing.T) {
	paths, err := filepath.Glob("testdata/*.json")
	if err != nil || len(paths) == 0 {
		t.Fatal("question fixtures unavailable", err)
	}
	for _, path := range paths {
		t.Run(filepath.Base(path), func(t *testing.T) {
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var fixture struct {
				Valid    bool
				Question map[string]any
				Policy   struct {
					Bank          bool
					BankAssetsURL string `json:"bankAssetsUrl"`
					Snapshot      bool
				}
			}
			if err := json.Unmarshal(raw, &fixture); err != nil {
				t.Fatal(err)
			}
			err = Validate(fixture.Question, Policy{Bank: fixture.Policy.Bank, BankAssetsURL: fixture.Policy.BankAssetsURL, Snapshot: fixture.Policy.Snapshot})
			if (err == nil) != fixture.Valid {
				t.Fatalf("valid=%v: %v", fixture.Valid, err)
			}
			if fixture.Valid {
				learner := LearnerView(fixture.Question)
				for _, raw := range learner["parts"].([]any) {
					p := raw.(map[string]any)
					for _, key := range []string{"markscheme", "solution", "awarded", "itemAwards"} {
						if _, ok := p[key]; ok {
							t.Fatalf("leaked %s", key)
						}
					}
					a := p["answer"].(map[string]any)
					for _, key := range []string{"correct", "accepted", "pairs"} {
						if _, ok := a[key]; ok {
							t.Fatalf("leaked answer %s", key)
						}
					}
				}
			}
		})
	}
}

func TestMaterialPartIDsAndAssetBoundary(t *testing.T) {
	raw, err := os.ReadFile("testdata/short.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	var other struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &other); err != nil {
		t.Fatal(err)
	}
	other.Question["id"] = "other"
	if err := ValidateAll([]map[string]any{f.Question, other.Question}, Policy{}); err == nil {
		t.Fatal("accepted shared part ID")
	}
	for _, base := range []string{"https://bank.example", "https://bank.example/", "https://bank.example/assets"} {
		if !assetURL("https://bank.example/assets/a.svg", base) {
			t.Fatalf("rejected asset under %s", base)
		}
	}
	for _, bad := range []string{"https://bank.example.evil/assets/a.svg", "https://bank.example/assets-evil/a.svg", "https://bank.example/assets/a.svg?redirect=evil", "http://bank.example/assets/a.svg"} {
		if assetURL(bad, "https://bank.example/assets") {
			t.Fatalf("accepted %s", bad)
		}
	}
}

func TestAuthoredSnapshotKeepsContentAndLeavesScoresOnOriginal(t *testing.T) {
	raw, err := os.ReadFile("testdata/snapshot-score.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	part := f.Question["parts"].([]any)[0].(map[string]any)
	part["itemAwards"] = []any{0.5}
	authored := Authored(f.Question)
	if err := Validate(authored, Policy{}); err != nil {
		t.Fatal(err)
	}
	if part["awarded"] != 0.5 || part["itemAwards"] == nil {
		t.Fatal("original snapshot was modified")
	}
	if Marks(authored) != Marks(f.Question) {
		t.Fatal("marking scheme was lost")
	}
	if err := Validate(f.Question, Policy{Snapshot: true}); err != nil {
		t.Fatal(err)
	}
}

func TestQuizBoundsCapPartsAndOpenParts(t *testing.T) {
	question := func(id string, open int, closed int) map[string]any {
		parts := []any{}
		for i := 0; i < open+closed; i++ {
			kind := "boolean"
			if i < open {
				kind = "open"
			}
			parts = append(parts, map[string]any{"id": fmt.Sprintf("%s-%d", id, i), "answer": map[string]any{"type": kind}})
		}
		return map[string]any{"id": id, "parts": parts}
	}
	many := func(n int, open int) []map[string]any {
		qs := []map[string]any{}
		for i := 0; i < n; i++ {
			o := 0
			if i < open {
				o = 1
			}
			qs = append(qs, question(fmt.Sprint(i), o, 1-o))
		}
		return qs
	}
	// 150 parts, 120 multiple-choice among them (Epo 2026-11-08), up to 100 of
	// them AI-marked: an add (QuizCaps) stops there.
	if err := QuizCaps(many(150, 100)); err != nil {
		t.Fatalf("150 parts, 100 AI-marked, rejected: %v", err)
	}
	if QuizCaps(many(151, 0)) == nil || QuizCaps(many(101, 101)) == nil {
		t.Fatal("an add past the caps accepted")
	}
	// A stored quiz holds up to twice each, as two editors' adds at once may
	// leave it (Epo 2026-11-22).
	if err := QuizBounds(many(300, 200)); err != nil {
		t.Fatalf("300 parts, 200 AI-marked, rejected: %v", err)
	}
	if QuizBounds(many(301, 0)) == nil || QuizBounds(many(201, 201)) == nil {
		t.Fatal("a quiz past twice the caps accepted")
	}
}

// Mirrors the prompt src/features/quizzes/scoreAttempt.ts used to build.
func TestGradingTextIncludesStemEarlierPartsAndFigures(t *testing.T) {
	q := map[string]any{
		"stem": []any{
			map[string]any{"type": "text", "text": "Prices rose."},
			map[string]any{"type": "image", "image": map[string]any{"assetId": "a1"}, "description": "A demand curve"},
			map[string]any{"type": "graph"},
			map[string]any{"type": "chart", "title": "Sales (kg)", "labels": []any{"Jan", "Feb", "Mar"},
				"series": []any{map[string]any{"name": "Shop", "values": []any{1.5, 2.0, nil}}}},
		},
		"parts": []any{
			map[string]any{"blocks": []any{map[string]any{"type": "table", "rows": []any{[]any{"a", "b"}, []any{"c", "d"}}}}},
			map[string]any{"blocks": []any{map[string]any{"type": "text", "text": "Explain."}}},
		},
	}
	// The image is numbered for the picture sent after it; the graph has none.
	want := "Prices rose.\n\n[Figure 1: A demand curve]\n\n[Figure]\n\nSales (kg)\nShop: Jan=1.5, Feb=2, Mar=–\n\nEarlier part 1: a | b\nc | d\n\nPart to grade: Explain."
	got, figures := GradingTextAndFigures(q, 1)
	if got != want {
		t.Fatalf("GradingText =\n%q\nwant\n%q", got, want)
	}
	if len(figures) != 1 || figures[0]["assetId"] != "a1" {
		t.Fatalf("figures = %v", figures)
	}
}

// Another part's drawn canvas is one of the question's figures, by its
// picture; a canvas part's own is its answer, so neither its text nor a
// figure, and an empty canvas shows nothing (Epo 2026-11-23).
func TestGradingTextTakesACanvasAsAFigureButACanvasPartsOwn(t *testing.T) {
	text := func(s string) map[string]any { return map[string]any{"type": "text", "text": s} }
	q := map[string]any{
		"stem": []any{text("A right triangle.")},
		"parts": []any{
			map[string]any{"answer": map[string]any{"type": "boolean"}, "blocks": []any{
				text("Is it right-angled?"),
				map[string]any{"type": "canvas", "board": "b1", "image": "c1"},
			}},
			map[string]any{"answer": map[string]any{"type": "short"}, "blocks": []any{
				text("Name it."), map[string]any{"type": "canvas"},
			}},
			map[string]any{"answer": map[string]any{"type": "canvas"}, "blocks": []any{
				text("Draw its height."),
				map[string]any{"type": "canvas", "board": "b2", "image": "c2"},
			}},
		},
	}
	want := "A right triangle.\n\nEarlier part 1: Is it right-angled?\n\n[Figure 1]\n\nEarlier part 2: Name it.\n\nPart to grade: Draw its height."
	got, figures := GradingTextAndFigures(q, 2)
	if got != want {
		t.Fatalf("GradingText =\n%q\nwant\n%q", got, want)
	}
	if len(figures) != 1 || figures[0]["assetId"] != "c1" {
		t.Fatalf("figures = %v", figures)
	}
	// A paper's answers are on its pages: the part's own canvas is a figure
	// too, the question as set (Epo 2026-11-23).
	got, figures = PaperTextAndFigures(q, 2)
	if want := want + "\n\n[Figure 2]"; got != want {
		t.Fatalf("PaperText =\n%q\nwant\n%q", got, want)
	}
	if len(figures) != 2 || figures[1]["assetId"] != "c2" {
		t.Fatalf("paper figures = %v", figures)
	}
}

// Canvas levels (Epo 2026-11-23): online, the stem's or group's canvas a
// shared part answers in is its answer, so no figure, while every other
// canvas above a part is one, as set; a paper part gets every canvas as a
// figure, the one it answers in too. An earlier canvas part's own canvas
// stays out of a later part's text.
func TestGradingTextLeavesOutOnlyTheCanvasAPartAnswersIn(t *testing.T) {
	text := func(s string) map[string]any { return map[string]any{"type": "text", "text": s} }
	canvas := func(image string) map[string]any {
		return map[string]any{"type": "canvas", "board": "b" + image, "image": image}
	}
	part := func(s, group string, shared bool, blocks ...any) map[string]any {
		answer := map[string]any{"type": "canvas"}
		if shared {
			answer["shared"] = true
		}
		p := map[string]any{"blocks": append([]any{text(s)}, blocks...), "answer": answer}
		if group != "" {
			p["group"] = group
		}
		return p
	}
	q := map[string]any{
		"stem":   []any{text("Stem."), canvas("stem")},
		"groups": []any{map[string]any{"id": "g", "blocks": []any{text("Group."), canvas("group")}}},
		"parts": []any{
			part("In the group's.", "g", true),
			part("In the stem's.", "", true),
			part("In its own.", "", false, canvas("own")),
			map[string]any{"blocks": []any{text("Explain.")}, "answer": map[string]any{"type": "open"}},
		},
	}
	const group = "Shared context: Group.\n\n[Figure 2]"
	for _, c := range []struct {
		part        int
		paper       bool
		want        string
		wantFigures string
	}{
		{0, false, "Stem.\n\n[Figure 1]\n\nShared context: Group.\n\nPart to grade: In the group's.", "[stem]"},
		{1, false, "Stem.\n\nShared context: Group.\n\n[Figure 1]\n\nEarlier part 1: In the group's.\n\nPart to grade: In the stem's.", "[group]"},
		{2, false, "Stem.\n\n[Figure 1]\n\n" + group + "\n\nEarlier part 1: In the group's.\n\nEarlier part 2: In the stem's.\n\nPart to grade: In its own.", "[stem group]"},
		{3, false, "Stem.\n\n[Figure 1]\n\n" + group + "\n\nEarlier part 1: In the group's.\n\nEarlier part 2: In the stem's.\n\nEarlier part 3: In its own.\n\nPart to grade: Explain.", "[stem group]"},
		{0, true, "Stem.\n\n[Figure 1]\n\n" + group + "\n\nPart to grade: In the group's.", "[stem group]"},
		{1, true, "Stem.\n\n[Figure 1]\n\n" + group + "\n\nEarlier part 1: In the group's.\n\nPart to grade: In the stem's.", "[stem group]"},
		{2, true, "Stem.\n\n[Figure 1]\n\n" + group + "\n\nEarlier part 1: In the group's.\n\nEarlier part 2: In the stem's.\n\nPart to grade: In its own.\n\n[Figure 3]", "[stem group own]"},
	} {
		read := GradingTextAndFigures
		if c.paper {
			read = PaperTextAndFigures
		}
		got, figures := read(q, c.part)
		ids := make([]string, len(figures))
		for i, f := range figures {
			ids[i], _ = f["assetId"].(string)
		}
		if got != c.want || fmt.Sprint(ids) != c.wantFigures {
			t.Errorf("part %d (paper %v):\n%q %v\nwant\n%q %s", c.part, c.paper, got, ids, c.want, c.wantFigures)
		}
	}
	// The question itself is untouched.
	if blocks := q["stem"].([]any); len(blocks) != 2 {
		t.Fatalf("stem = %v", blocks)
	}
}

// Only the canvas a part answers in on its own is its answer; any other
// drawn canvas in its blocks is a figure, as learners see it: a shared part's
// own, or a second one a merge left (Epo 2026-11-23).
func TestGradingTextTakesAPartsOtherCanvasesAsFigures(t *testing.T) {
	text := func(s string) map[string]any { return map[string]any{"type": "text", "text": s} }
	canvas := func(image string) map[string]any {
		return map[string]any{"type": "canvas", "board": "b" + image, "image": image}
	}
	q := map[string]any{
		"stem": []any{text("Stem."), canvas("stem")},
		"parts": []any{
			map[string]any{"answer": map[string]any{"type": "canvas", "shared": true},
				"blocks": []any{text("In the stem's."), canvas("shown")}},
			map[string]any{"answer": map[string]any{"type": "canvas"},
				"blocks": []any{text("In its own."), canvas("own"), canvas("merged")}},
		},
	}
	for _, c := range []struct {
		part        int
		want        string
		wantFigures string
	}{
		{0, "Stem.\n\nPart to grade: In the stem's.\n\n[Figure 1]", "[shown]"},
		{1, "Stem.\n\n[Figure 1]\n\nEarlier part 1: In the stem's.\n\n[Figure 2]\n\nPart to grade: In its own.\n\n[Figure 3]", "[stem shown merged]"},
	} {
		got, figures := GradingTextAndFigures(q, c.part)
		ids := make([]string, len(figures))
		for i, f := range figures {
			ids[i], _ = f["assetId"].(string)
		}
		if got != c.want || fmt.Sprint(ids) != c.wantFigures {
			t.Errorf("part %d:\n%q %v\nwant\n%q %s", c.part, got, ids, c.want, c.wantFigures)
		}
	}
}

// A part inside a group is graded with the group's text and figures (Epo
// 2026-11-04), once, before the group's first part; a question with no group
// reads byte for byte as before.
func TestGradingTextIncludesAGroupsTextOnce(t *testing.T) {
	text := func(s string) map[string]any { return map[string]any{"type": "text", "text": s} }
	part := func(s, group string) map[string]any {
		p := map[string]any{"blocks": []any{text(s)}}
		if group != "" {
			p["group"] = group
		}
		return p
	}
	q := map[string]any{
		"stem": []any{text("Blood contains several types of cell.")},
		"groups": []any{map[string]any{"id": "g", "blocks": []any{
			text("Fig. 3.2 shows the stages of clotting."),
			map[string]any{"type": "image", "description": "A flow chart"},
		}}},
		"parts": []any{
			part("State the function of red blood cells.", ""),
			part("Fill in the two empty boxes.", "g"),
			part("State two roles of clotting.", "g"),
			part("Explain why the wound stops bleeding.", ""),
		},
	}
	const shared = "Shared context: Fig. 3.2 shows the stages of clotting.\n\n[Figure: A flow chart]"
	const stem = "Blood contains several types of cell."
	const a = "Earlier part 1: State the function of red blood cells."
	for index, want := range []string{
		stem + "\n\nPart to grade: State the function of red blood cells.",
		stem + "\n\n" + a + "\n\n" + shared + "\n\nPart to grade: Fill in the two empty boxes.",
		stem + "\n\n" + a + "\n\n" + shared + "\n\nEarlier part 2: Fill in the two empty boxes.\n\nPart to grade: State two roles of clotting.",
		stem + "\n\n" + a + "\n\n" + shared + "\n\nEarlier part 2: Fill in the two empty boxes.\n\nEarlier part 3: State two roles of clotting.\n\nPart to grade: Explain why the wound stops bleeding.",
	} {
		if got := GradingText(q, index); got != want {
			t.Errorf("part %d:\n%q\nwant\n%q", index, got, want)
		}
	}
	// A group with no text adds nothing.
	q["groups"] = []any{map[string]any{"id": "g", "blocks": []any{}}}
	want := stem + "\n\n" + a + "\n\nPart to grade: Fill in the two empty boxes."
	if got := GradingText(q, 1); got != want {
		t.Errorf("no text:\n%q\nwant\n%q", got, want)
	}
	// With no group at all, nothing changes.
	ungrouped := map[string]any{
		"stem":  q["stem"],
		"parts": []any{part("State the function of red blood cells.", ""), part("Fill in the two empty boxes.", "")},
	}
	if got := GradingText(ungrouped, 1); got != want {
		t.Errorf("ungrouped:\n%q\nwant\n%q", got, want)
	}
}

// A group's text and figures reach a learner; its parts keep their group.
func TestLearnerViewKeepsGroups(t *testing.T) {
	raw, err := os.ReadFile("testdata/group-valid.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	learner := LearnerView(f.Question)
	if !reflect.DeepEqual(learner["groups"], f.Question["groups"]) {
		t.Fatalf("groups = %v", learner["groups"])
	}
	parts := learner["parts"].([]any)
	if parts[1].(map[string]any)["group"] != "g1" {
		t.Fatalf("part = %v", parts[1])
	}
	if _, ok := parts[0].(map[string]any)["group"]; ok {
		t.Fatalf("ungrouped part = %v", parts[0])
	}
}

// A canvas part answers in its own canvas or, shared, the nearest one above:
// its group's, else the stem's, never its own (Epo 2026-11-23). A learner
// view keeps shared, so it reads the same.
func TestPartAnswerCanvas(t *testing.T) {
	read := func(file string) map[string]any {
		raw, err := os.ReadFile("testdata/" + file)
		if err != nil {
			t.Fatal(err)
		}
		var f struct{ Question map[string]any }
		if err := json.Unmarshal(raw, &f); err != nil {
			t.Fatal(err)
		}
		return f.Question
	}
	type want struct {
		section, id string
		index       int
	}
	for _, c := range []struct {
		file  string
		part  int
		found want
	}{
		{"canvas-shared-group.json", 0, want{"group", "g1", 1}},
		{"canvas-shared-group.json", 1, want{"part", "p2", 1}},
		{"canvas-shared-stem.json", 1, want{"stem", "", 1}},
		{"canvas.json", 0, want{"part", "p1", 1}},
	} {
		q := read(c.file)
		for _, view := range []map[string]any{q, LearnerView(q)} {
			got, ok := PartAnswerCanvas(view, c.part)
			if !ok || got.Section != c.found.section || got.ID != c.found.id || got.Index != c.found.index || got.Block["type"] != "canvas" {
				t.Fatalf("%s part %d: %+v %v", c.file, c.part, got, ok)
			}
		}
	}
	// A grouped shared part whose group holds none answers in the stem's.
	q := read("canvas-shared-group.json")
	q["groups"].([]any)[0].(map[string]any)["blocks"] = []any{}
	q["stem"] = append(q["stem"].([]any), map[string]any{"type": "canvas"})
	if got, ok := PartAnswerCanvas(q, 0); !ok || got.Section != "stem" || got.Index != 1 {
		t.Fatalf("stem fallback: %+v %v", got, ok)
	}
	if _, ok := PartAnswerCanvas(read("canvas-shared-none-above-rejected.json"), 0); ok {
		t.Fatal("found a canvas above none")
	}
	if _, ok := PartAnswerCanvas(read("canvas-shown.json"), 0); ok {
		t.Fatal("a boolean part answers in a canvas")
	}
}

// An mcq's learner view says whether to answer with checkboxes (several
// correct options or Multiple answer), never which options are correct.
func TestLearnerViewMarksMultipleChoice(t *testing.T) {
	for file, want := range map[string]any{"mcq.json": nil, "mcq-several-correct.json": true, "mcq-multiple-answer.json": true} {
		raw, err := os.ReadFile("testdata/" + file)
		if err != nil {
			t.Fatal(err)
		}
		var f struct{ Question map[string]any }
		if err := json.Unmarshal(raw, &f); err != nil {
			t.Fatal(err)
		}
		answer := LearnerView(f.Question)["parts"].([]any)[0].(map[string]any)["answer"].(map[string]any)
		if answer["multiple"] != want {
			t.Errorf("%s: multiple = %v, want %v", file, answer["multiple"], want)
		}
		if _, ok := answer["correct"]; ok {
			t.Errorf("%s: leaked correct", file)
		}
	}
}

// Shuffle options (Epo 2026-11-15): learners see the options in `order`, the
// locked one in its place, the seeded view the same on every load, and a pick
// stored as the authored index of the option shown grades right.
func TestLearnerViewShufflesOptionsAroundLocked(t *testing.T) {
	raw, err := os.ReadFile("testdata/mcq-shuffle-locked.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	part := f.Question["parts"].([]any)[0].(map[string]any)
	answerOf := func(view map[string]any) map[string]any {
		return view["parts"].([]any)[0].(map[string]any)["answer"].(map[string]any)
	}
	seen := map[string]bool{}
	for range 40 {
		answer := answerOf(LearnerView(f.Question))
		order := answer["order"].([]any)
		if order[3] != 3 {
			t.Fatalf("locked option moved: %v", order)
		}
		if !reflect.DeepEqual(answer["options"], part["answer"].(map[string]any)["options"]) {
			t.Fatalf("options = %v", answer["options"])
		}
		seen[fmt.Sprint(order)] = true
		texts, authored := ShownChoices(answer)
		for shown, i := range authored {
			if texts[shown] != answer["options"].([]any)[i] {
				t.Fatalf("shown %d = %v, authored %d", shown, texts[shown], i)
			}
			// The learner picks the option at `shown`; the answer stores its authored index.
			if marks, _ := ScorePart(part, []any{float64(i)}); (marks == 1) != (i == 1) {
				t.Fatalf("pick of authored %d scored %v", i, marks)
			}
		}
	}
	if len(seen) < 2 {
		t.Fatalf("never shuffled: %v", seen)
	}
	first := answerOf(LearnerViewsSeeded([]map[string]any{f.Question}, "attempt")[0])
	again := answerOf(LearnerViewsSeeded([]map[string]any{f.Question}, "attempt")[0])
	if !reflect.DeepEqual(first["order"], again["order"]) {
		t.Fatalf("seeded order changed: %v then %v", first["order"], again["order"])
	}
}

// Scoring goes by part, so it needs no change for groups; what it returns keeps
// them, as a stored attempt's snapshot does.
func TestGradedAndAuthoredKeepGroups(t *testing.T) {
	raw, err := os.ReadFile("testdata/group-valid.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	graded, awarded, total := Graded(f.Question, map[string]any{"part-a": "oxygen", "part-b1": "fibrin"}, nil)
	if awarded != 3 || total != 8 {
		t.Fatalf("awarded %v of %v, want 3 of 8", awarded, total)
	}
	// As an attempt stores it.
	encoded, err := json.Marshal(graded)
	if err != nil {
		t.Fatal(err)
	}
	var snapshot map[string]any
	if err := json.Unmarshal(encoded, &snapshot); err != nil {
		t.Fatal(err)
	}
	if err := Validate(snapshot, Policy{Snapshot: true}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(snapshot["groups"], f.Question["groups"]) {
		t.Fatalf("graded groups = %v", snapshot["groups"])
	}
	authored := Authored(snapshot)
	if err := Validate(authored, Policy{}); err != nil {
		t.Fatal(err)
	}
	if authored["parts"].([]any)[1].(map[string]any)["group"] != "g1" {
		t.Fatalf("authored parts = %v", authored["parts"])
	}
	if !Blank(f.Question, map[string]any{}) {
		t.Fatal("no answers should be blank")
	}
}

// An image in a group counts as the question's, for clones and asset reads.
func TestGroupImagesAreTheQuestions(t *testing.T) {
	raw, err := os.ReadFile("testdata/group-valid.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if got := AssetIDs(f.Question); !reflect.DeepEqual(got, []string{"asset_clotting"}) {
		t.Fatalf("AssetIDs = %v", got)
	}
	if !RewriteAssetIDs(f.Question, map[string]string{"asset_clotting": "asset_copy"}) {
		t.Fatal("the question was lost")
	}
	if got := AssetIDs(f.Question); !reflect.DeepEqual(got, []string{"asset_copy"}) {
		t.Fatalf("rewritten AssetIDs = %v", got)
	}
	RewriteAssetIDs(f.Question, map[string]string{})
	if got := AssetIDs(f.Question); len(got) != 0 {
		t.Fatalf("dropped AssetIDs = %v", got)
	}
}

func TestPlotBlockBoundsAndGradingText(t *testing.T) {
	plot := func(edit func(map[string]any)) map[string]any {
		b := map[string]any{
			"type": "plot", "title": "Action potential", "xTitle": "Time (ms)", "yTitle": "Vm (mV)",
			"series": []any{map[string]any{"name": "Vm", "points": []any{[]any{0, -70}, []any{1.5, 30.5}}}},
			"lines":  []any{map[string]any{"axis": "y", "value": -55, "label": "threshold"}},
			"marks":  []any{map[string]any{"x": 1, "y": 0, "label": "Na+ in"}},
		}
		if edit != nil {
			edit(b)
		}
		return b
	}
	if err := ValidateBlock(plot(nil), Policy{}); err != nil {
		t.Fatalf("valid plot refused: %v", err)
	}
	if err := ValidateBlock(plot(func(b map[string]any) { b["kind"] = "scatter" }), Policy{}); err != nil {
		t.Fatalf("scatter plot refused: %v", err)
	}
	curve := func(points ...any) map[string]any { return map[string]any{"name": "c", "points": points} }
	two := []any{0, 1}
	for name, edit := range map[string]func(map[string]any){
		"five curves": func(b map[string]any) {
			b["series"] = []any{curve(two, two), curve(two, two), curve(two, two), curve(two, two), curve(two, two)}
		},
		"one point":        func(b map[string]any) { b["series"] = []any{curve(two)} },
		"three numbers":    func(b map[string]any) { b["series"] = []any{curve(two, []any{1, 2, 3})} },
		"text coordinate":  func(b map[string]any) { b["series"] = []any{curve(two, []any{"1", 2})} },
		"line axis":        func(b map[string]any) { b["lines"] = []any{map[string]any{"axis": "z", "value": 1}} },
		"unlabelled mark":  func(b map[string]any) { b["marks"] = []any{map[string]any{"x": 1, "y": 2}} },
		"missing y title":  func(b map[string]any) { delete(b, "yTitle") },
		"unknown kind":     func(b map[string]any) { b["kind"] = "bar" },
		"unknown property": func(b map[string]any) { b["shape"] = "line" },
	} {
		if err := ValidateBlock(plot(edit), Policy{}); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	got := GradingText(map[string]any{"stem": []any{plot(nil)}, "parts": []any{map[string]any{}}}, 0)
	want := "Action potential\nVm (mV) against Time (ms)\nVm: (0, -70) (1.5, 30.5)\nthreshold\nNa+ in\n\nPart to grade: "
	if got != want {
		t.Fatalf("GradingText =\n%q\nwant\n%q", got, want)
	}
}

// A question copied from the bank keeps linking its figures, and only there.
func TestQuizQuestionsLinkFiguresOnlyUnderTheBank(t *testing.T) {
	question := func(url string) map[string]any {
		var q map[string]any
		raw := `{"id":"q","stem":[{"type":"image","image":{"url":"` + url + `"},"width":4,"height":3,"description":"Fig"}],"parts":[{"id":"p","blocks":[{"type":"text","text":"?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}`
		if err := json.Unmarshal([]byte(raw), &q); err != nil {
			t.Fatal(err)
		}
		return q
	}
	if err := Validate(question("https://bank.example/assets/f.png"), Policy{}); err == nil {
		t.Fatal("a figure link was accepted with no bank configured")
	}
	QuizBankAssetsURL = "https://bank.example/assets"
	defer func() { QuizBankAssetsURL = "" }()
	if err := Validate(question("https://bank.example/assets/f.png"), Policy{}); err != nil {
		t.Fatal(err)
	}
	if err := Validate(question("https://elsewhere.example/f.png"), Policy{}); err == nil {
		t.Fatal("a figure link outside the bank was accepted")
	}
}

// A canvas part with no canvas to draw in is refused saying what to add:
// a canvas block in its blocks, or shared with one in the stem or its group.
func TestCanvasPartRefusalSaysWhatToAdd(t *testing.T) {
	question := func(answer map[string]any, blocks ...any) map[string]any {
		return map[string]any{"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters", "parts": []any{
			map[string]any{"id": "a", "blocks": append([]any{map[string]any{"type": "text", "text": "Draw the cell."}}, blocks...),
				"answer": answer, "marks": 1,
				"solution": []any{}, "markscheme": []any{map[string]any{"text": "A cell", "marks": 1}}},
		}}
	}
	own := map[string]any{"type": "canvas"}
	if err := Validate(question(own), Policy{}); err == nil || err.Error() != `invalid question: part a: a canvas part needs a canvas block `+
		`({"type": "canvas"}) in its blocks, or answer shared: true with one in the opening text (stem) or its group` {
		t.Fatalf("no canvas = %v", err)
	}
	shared := map[string]any{"type": "canvas", "shared": true}
	if err := Validate(question(shared), Policy{}); err == nil || err.Error() != `invalid question: part a: a canvas part answered in the `+
		`canvas above needs a canvas block ({"type": "canvas"}) in the opening text (stem) or its group` {
		t.Fatalf("shared with none above = %v", err)
	}
	if err := Validate(question(own, map[string]any{"type": "canvas"}), Policy{}); err != nil {
		t.Fatal(err)
	}
}

// A drawn canvas names at most the server-drawn board's pictures, refused
// past them in its words (boardcatalog's drawn.go).
func TestADrawnCanvasHoldsUpToItsPictures(t *testing.T) {
	question := func(count int) map[string]any {
		pictures := map[string]any{}
		for i := range count {
			pictures[fmt.Sprintf("hash_%02d", i)] = fmt.Sprintf("p_%02d", i)
		}
		return map[string]any{"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters", "parts": []any{
			map[string]any{"id": "a", "blocks": []any{map[string]any{"type": "canvas", "board": "c_board", "image": "c_image", "pictures": pictures}},
				"answer": map[string]any{"type": "canvas"}, "marks": 1,
				"solution": []any{}, "markscheme": []any{map[string]any{"text": "A cell", "marks": 1}}},
		}}
	}
	if err := Validate(question(boardcatalog.PicturesMax), Policy{}); err != nil {
		t.Fatal(err)
	}
	if err := Validate(question(boardcatalog.PicturesMax+1), Policy{}); err == nil ||
		err.Error() != "invalid question: part a: "+boardcatalog.CanvasPicturesOver() {
		t.Fatalf("eleven = %v", err)
	}
}

func TestClosedPartMarkschemeNamesThePartAndTheRule(t *testing.T) {
	raw, err := os.ReadFile("testdata/short.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct{ Question map[string]any }
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	part := f.Question["parts"].([]any)[0].(map[string]any)
	part["markscheme"] = []any{map[string]any{"text": "right", "marks": part["marks"]}}
	err = Validate(f.Question, Policy{})
	want := fmt.Sprintf("part %v: a short answer has no markscheme; explain it in solution", part["id"])
	if err == nil || err.Error() != "invalid question: "+want {
		t.Fatalf("got %v, want %q", err, want)
	}
}

// A refusal names the part it is about, or else the question, so a writer
// sending several questions of several parts finds it (Epo 2026-12-08).
func TestRefusalNamesItsPartOrQuestion(t *testing.T) {
	question := func() map[string]any {
		return map[string]any{"id": "q1", "stem": []any{}, "layout": "paper", "labels": "letters", "parts": []any{
			map[string]any{"id": "a", "blocks": []any{map[string]any{"type": "text", "text": "True?"}},
				"answer": map[string]any{"type": "boolean", "correct": true}, "marks": 1, "solution": []any{}},
			map[string]any{"id": "b", "blocks": []any{map[string]any{"type": "text", "text": "Explain."}},
				"answer": map[string]any{"type": "open", "accepted": []any{}}, "marks": 1,
				"solution": []any{}, "markscheme": []any{map[string]any{"text": "A reason", "marks": 1}}},
		}}
	}
	for _, tc := range []struct {
		name string
		edit func(map[string]any)
		want string
	}{
		{"missing key", func(q map[string]any) { delete(q["parts"].([]any)[0].(map[string]any), "solution") },
			"invalid question: part a: missing solution"},
		{"marking items", func(q map[string]any) { q["parts"].([]any)[1].(map[string]any)["marks"] = 2 },
			"invalid question: part b: marking items must add up to the part's marks"},
		{"question-wide", func(q map[string]any) { q["level"] = "hard" },
			"invalid question: question q1: invalid level"},
		{"layout", func(q map[string]any) { q["layout"] = "sideways" },
			"invalid question: question q1: invalid layout"},
	} {
		q := question()
		tc.edit(q)
		if err := Validate(q, Policy{}); err == nil || err.Error() != tc.want {
			t.Errorf("%s: got %v, want %q", tc.name, err, tc.want)
		}
	}
}

// TestRepairFigureFollowsTheSharedFixtures: Go's repair of a live figure
// (its index text's) is the collaboration server's and the browser's, on
// the fixtures all three read.
func TestRepairFigureFollowsTheSharedFixtures(t *testing.T) {
	raw, err := os.ReadFile("testdata/repairs/figures.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name     string         `json:"name"`
		Block    map[string]any `json:"block"`
		Repaired map[string]any `json:"repaired"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		before, _ := json.Marshal(c.Block)
		got := RepairFigure(c.Block)
		if !reflect.DeepEqual(got, c.Repaired) {
			t.Errorf("%s: got %v", c.Name, got)
		}
		if after, _ := json.Marshal(c.Block); string(after) != string(before) {
			t.Errorf("%s: the input changed", c.Name)
		}
	}
}

// A drawn canvas's and a drawn sample answer's boards and images are the
// quiz's assets: listed with its images and copied with them. A sample goes
// as a pair when either has no copy; a canvas keeps the one without a copy
// named as it was (Epo 2026-12-10).
func TestDrawnCanvasAndSampleAssets(t *testing.T) {
	question := func() map[string]any {
		return map[string]any{"parts": []any{map[string]any{
			"blocks": []any{
				map[string]any{"type": "text", "text": "Draw it."},
				map[string]any{"type": "canvas", "board": "c_board", "image": "c_image"},
			},
			"answer": map[string]any{"type": "canvas", "sample": map[string]any{"board": "a_board", "image": "a_image"}},
		}}}
	}
	q := question()
	if got := AssetIDs(q); !slices.Equal(got, []string{"c_board", "c_image", "a_board", "a_image"}) {
		t.Fatalf("asset ids = %v", got)
	}
	copies := map[string]string{"c_board": "d_board", "c_image": "d_image", "a_board": "b_board", "a_image": "b_image"}
	if !RewriteAssetIDs(q, copies) || !slices.Equal(AssetIDs(q), []string{"d_board", "d_image", "b_board", "b_image"}) {
		t.Fatalf("copied = %v", AssetIDs(q))
	}
	q = question()
	if !RewriteAssetIDs(q, map[string]string{"c_board": "d_board", "a_board": "b_board"}) ||
		!slices.Equal(AssetIDs(q), []string{"d_board", "c_image"}) {
		t.Fatalf("a half-copied canvas or sample = %v", AssetIDs(q))
	}
}

// The pictures on a drawn canvas's board are the question's assets too (Epo
// 2026-12-10, P8): listed with its board and picture, copied with them while
// the ids on the board stay, and one without a copy stays named, shown as
// missing, the canvas kept (Epo 2026-12-10).
func TestCanvasPictureAssets(t *testing.T) {
	question := func() map[string]any {
		return map[string]any{"parts": []any{map[string]any{
			"blocks": []any{map[string]any{"type": "canvas", "board": "c_board", "image": "c_image",
				"pictures": map[string]any{"hash_b": "p_2", "hash_a": "p_1"}}},
			"answer": map[string]any{"type": "canvas"},
		}}}
	}
	q := question()
	if got := AssetIDs(q); !slices.Equal(got, []string{"c_board", "c_image", "p_1", "p_2"}) {
		t.Fatalf("asset ids = %v", got)
	}
	if got := QuestionPictures(q); len(got) != 1 || !slices.Equal(got[0], []string{"p_1", "p_2"}) {
		t.Fatalf("pictures = %v", got)
	}
	copies := map[string]string{"c_board": "d_board", "c_image": "d_image", "p_1": "q_1", "p_2": "q_2"}
	if !RewriteAssetIDs(q, copies) {
		t.Fatal("refused")
	}
	canvas := q["parts"].([]any)[0].(map[string]any)["blocks"].([]any)[0]
	want := map[string]any{"type": "canvas", "board": "d_board", "image": "d_image",
		"pictures": map[string]any{"hash_a": "q_1", "hash_b": "q_2"}}
	if !reflect.DeepEqual(canvas, want) {
		t.Fatalf("copied = %v", canvas)
	}
	q = question()
	delete(copies, "p_2")
	RewriteAssetIDs(q, copies)
	want["pictures"] = map[string]any{"hash_a": "q_1", "hash_b": "p_2"}
	if canvas := q["parts"].([]any)[0].(map[string]any)["blocks"].([]any)[0]; !reflect.DeepEqual(canvas, want) {
		t.Fatalf("a canvas missing a picture's copy is %v", canvas)
	}
}

// The drawn boards a publish needs pictures of (Epo 2026-12-11): every drawn
// canvas with the pictures on it, then each drawn sample answer with the
// pictures of the canvas its part answers in, here the stem's shared one.
func TestDrawnBoardsTakeSampleAnswers(t *testing.T) {
	pictures := map[string]any{"hash_a": "p_1"}
	q := map[string]any{
		"stem": []any{map[string]any{"type": "canvas", "board": "c_board", "image": "c_image", "pictures": pictures}},
		"parts": []any{
			map[string]any{"answer": map[string]any{"type": "canvas", "shared": true,
				"sample": map[string]any{"board": "a_board", "image": "a_image"}}},
			map[string]any{"answer": map[string]any{"type": "canvas", "shared": true}},
		},
	}
	want := []DrawnBoard{
		{Board: "c_board", Image: "c_image", Pictures: map[string]string{"hash_a": "p_1"}},
		{Board: "a_board", Image: "a_image", Pictures: map[string]string{"hash_a": "p_1"}, Sample: true},
	}
	if got := DrawnBoards(q); !reflect.DeepEqual(got, want) {
		t.Fatalf("drawn boards = %+v", got)
	}
}
