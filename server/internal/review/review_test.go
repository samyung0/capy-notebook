package review

import (
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

func TestScoreRating(t *testing.T) {
	for score, want := range map[float64]Rating{0: Again, 0.49: Again, 0.5: Hard, 0.69: Hard, 0.7: Good, 1: Good} {
		if got := ScoreRating(score); got != want {
			t.Errorf("ScoreRating(%v) = %v, want %v", score, got, want)
		}
	}
}

func TestForgottenItemsRankFirst(t *testing.T) {
	start := time.Date(2026, 10, 1, 9, 0, 0, 0, time.UTC)
	good := Rate(nil, Good, start)
	missed := Rate(&good, Again, start.Add(48*time.Hour))
	if missed.Lapses != 1 || missed.Reps != 2 {
		t.Fatalf("after Again: %+v", missed)
	}
	later := start.Add(7 * 24 * time.Hour)
	steady := Rate(&good, Good, start.Add(48*time.Hour))
	if Retrievability(missed, later) >= Retrievability(steady, later) {
		t.Fatal("a lapsed item should be less retained than one answered well")
	}
}

func question(prompt string, answer any, marks float64, scheme ...any) map[string]any {
	part := map[string]any{"blocks": []any{map[string]any{"type": "text", "text": prompt}}, "answer": answer, "marks": marks, "solution": []any{"why"}}
	if scheme != nil {
		part["markscheme"] = scheme
	}
	return map[string]any{"id": "q1", "stem": []any{}, "layout": "paper", "parts": []any{part}}
}

func TestQuestionHashCoversThePromptTextOnly(t *testing.T) {
	base := question("Cells have membranes?", map[string]any{"type": "boolean", "correct": true}, 1)
	edited := question("Cells have membranes?", map[string]any{"type": "boolean", "correct": false}, 3,
		map[string]any{"text": "Names the membrane", "marks": 3})
	edited["layout"] = "split"
	edited["stem"] = []any{map[string]any{"type": "image", "image": map[string]any{"assetId": "a"}, "width": 640, "height": 480}}
	// A question's own topics move its answers, never reset them (Epo 2026-11-15).
	edited["topicIds"] = []any{"tp_cells", "tp_genetics"}
	if QuestionHash(base) != QuestionHash(edited) {
		t.Fatal("an answer, marking scheme, mark, layout, image or topic changed the hash")
	}
	if QuestionHash(base) == QuestionHash(question("Ribosomes have membranes?", map[string]any{"type": "boolean", "correct": true}, 1)) {
		t.Fatal("a new prompt kept the hash")
	}
	edited["stem"] = []any{map[string]any{"type": "text", "text": "Cell biology"}}
	if QuestionHash(base) == QuestionHash(edited) {
		t.Fatal("new stem text kept the hash")
	}
}

// A group's text counts as the stem's does; its figures and a group with no
// text do not, so grouping parts alone keeps the learner's progress.
func TestQuestionHashTreatsGroupTextAsStemText(t *testing.T) {
	text := func(s string) map[string]any { return map[string]any{"type": "text", "text": s} }
	question := func(group []any) map[string]any {
		q := map[string]any{
			"stem":  []any{text("Stem.")},
			"parts": []any{map[string]any{"blocks": []any{text("Prompt.")}}},
		}
		if group != nil {
			q["groups"] = []any{map[string]any{"id": "g", "blocks": group}}
			q["parts"].([]any)[0].(map[string]any)["group"] = "g"
		}
		return q
	}
	plain := QuestionHash(question(nil))
	if plain != QuestionHash(question([]any{})) {
		t.Error("grouping parts alone changed the hash")
	}
	if plain != QuestionHash(question([]any{map[string]any{"type": "image"}})) {
		t.Error("a group's figure changed the hash")
	}
	shared := QuestionHash(question([]any{text("Shared.")}))
	if shared == plain {
		t.Error("a group's text left the hash alone")
	}
	if shared == QuestionHash(question([]any{text("Other.")})) {
		t.Error("editing a group's text left the hash alone")
	}
}

func TestFirstMissIsALapse(t *testing.T) {
	now := time.Date(2026, 10, 1, 9, 0, 0, 0, time.UTC)
	missed := Rate(nil, Again, now)
	if got := Rate(&missed, Good, now.Add(time.Minute)); got.Lapses != 1 {
		t.Fatalf("new card Again then Good: lapses = %d", got.Lapses)
	}
}

func TestQuestionScoreUsesPartMarks(t *testing.T) {
	q := map[string]any{"parts": []any{
		map[string]any{"marks": 2.0, "awarded": 1.5},
		map[string]any{"marks": 2.0, "awarded": 0.0},
	}}
	if score, ok := QuestionScore(q); !ok || score != 0.375 {
		t.Fatalf("score = %v ok = %v", score, ok)
	}
	if _, ok := QuestionScore(map[string]any{"parts": []any{}}); ok {
		t.Fatal("a question without marks scored")
	}
}

// The order Epo signed off (2026-10-10), least to most in need of review.
func TestHistoryWeightsOrder(t *testing.T) {
	order := []string{"✓✓✓✓✓", "✗✓✓✓", "✓✓✓✗", "✓", "✗✓✗✓", "✗✓", "✗", "✗✗", "✗✗✗✗"}
	total := func(oldestFirst string) float64 {
		var newest []Rating
		for _, c := range oldestFirst {
			r := Good
			if c == '✗' {
				r = Again
			}
			newest = append([]Rating{r}, newest...)
		}
		w := HistoryWeights(newest)
		return w.Tricky + w.Learned
	}
	for i := 1; i < len(order); i++ {
		if total(order[i-1]) >= total(order[i]) {
			t.Errorf("%s (%.2f) should weigh less than %s (%.2f)", order[i-1], total(order[i-1]), order[i], total(order[i]))
		}
	}
	if w := HistoryWeights([]Rating{Good, Good, Good, Good, Good, Good, Good, Good}); w.Tricky != 0 || w.Learned > 1e-9 {
		t.Errorf("eight correct answers should weigh nothing extra: %+v", w)
	}
	// A single first miss leans on the assumption more than on the miss.
	if w := HistoryWeights([]Rating{Again}); w.Learned <= w.Tricky {
		t.Errorf("one miss: %+v", w)
	}
}

// A part left Not marked says nothing about recall, so the question isn't rated.
func TestQuestionScoreSkipsANotMarkedPart(t *testing.T) {
	q := map[string]any{"parts": []any{
		map[string]any{"awarded": 1.0, "marks": 1.0},
		map[string]any{"awarded": 0.0, "marks": 3.0, "pending": true},
	}}
	if _, ok := QuestionScore(q); ok {
		t.Fatal("a Not marked part was scored")
	}
}

func TestCardHash(t *testing.T) {
	c := materialdoc.Card{Front: "Q", Back: "A"}
	text := CardHash(c)
	if text != hash([]string{"Q", "A"}) {
		t.Fatal("text-only hash changed")
	}
	c.Image = &materialdoc.CardImage{AssetID: "picture"}
	image := CardHash(c)
	c.Image.AssetID = "new"
	if image == text || image == CardHash(c) {
		t.Fatal("picture identity omitted")
	}
	point := map[string]any{"type": "point", "coords": []any{0, 1}}
	c.BackFigure = map[string]any{"type": "graph", "width": 320, "elements": []any{point}}
	graph := CardHash(c)
	c.BackFigure["width"] = 450
	point["labelOffset"] = []any{1, 2}
	if graph != CardHash(c) {
		t.Fatal("presentation changed the hash")
	}
	point["coords"] = []any{1, 2}
	if graph == CardHash(c) {
		t.Fatal("coordinates omitted")
	}
}
