// Package questions validates the shared authored question and attempt contract.
package questions

import (
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"maps"
	"math"
	"math/rand/v2"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
)

type Policy struct {
	Bank          bool
	BankAssetsURL string
	Snapshot      bool
	// Live takes a note figure in the states a merge of two editors leaves
	// that readers draw around (Epo 2026-10-18): a chart or plot without
	// series, a pie or stacked chart with extra series (its first is drawn)
	// or any values, a line plot's series of one point (skipped). Stored note
	// documents, room projections and whole-document note writes through the
	// content API set it (materialdoc); agent block writes, bank and quiz
	// questions and question media do not.
	Live bool
	// Written holds a question a server writer makes new (an agent's, a
	// generated or extracted quiz: materialdoc.CheckWritten) to the caps an
	// editor stops at: it has no merge to keep.
	Written bool
	// ItemBank holds an item bank's question: a quiz's, but with no film
	// (Epo 2026-12-21; films that travel with bank copies are their own
	// change).
	ItemBank bool
}

// held is a count or text length a live quiz's merges can pass, as the policy
// takes it (Epo 2026-11-22, "Yes, A everywhere"): twice the cap
// (fieldlimits.Merged) for quizzes, notes and attempt snapshots; a bank
// question, which no room merges, and a writer's new one at the cap.
func (p Policy) held(cap int) int {
	if p.Bank || p.Written {
		return cap
	}
	return fieldlimits.Merged(cap)
}

// QuizBankAssetsURL is the bank's public asset base, set once at startup. A
// question copied from the bank into a quiz keeps linking its figures there
// (immutable, content-hashed URLs) instead of copying them into the
// workspace. Empty refuses such links.
var QuizBankAssetsURL string

func tableCells(value any, policy Policy) bool {
	cells, ok := array(value, 1, policy.held(fieldlimits.QuestionTableColumns))
	if !ok {
		return false
	}
	for _, cell := range cells {
		if !str(cell, policy.held(fieldlimits.QuestionText), false) {
			return false
		}
	}
	return true
}

// GapMarker is a numbered blank in a gaps part's text: "(1) ______".
var GapMarker = regexp.MustCompile(`\((\d+)\) ?_{3,}`)

var quantityPattern = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?(?:\s*/\s*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)?$`)

func fail(message string) error { return fmt.Errorf("invalid question: %s", message) }
func obj(value any) (map[string]any, error) {
	m, ok := value.(map[string]any)
	if !ok {
		return nil, fail("expected object")
	}
	return m, nil
}
func keys(m map[string]any, required string, optional string) error {
	allowed := map[string]bool{}
	for _, key := range strings.Fields(required) {
		allowed[key] = true
		if _, ok := m[key]; !ok {
			return fail("missing " + key)
		}
	}
	for _, key := range strings.Fields(optional) {
		allowed[key] = true
	}
	for key := range m {
		if !allowed[key] {
			return fail("unexpected field " + key)
		}
	}
	return nil
}
func str(v any, max int, nonempty bool) bool {
	s, ok := v.(string)
	return ok && utf8.RuneCountInString(s) <= max && (!nonempty || strings.TrimSpace(s) != "")
}
func num(v any) (float64, bool) {
	var n float64
	switch x := v.(type) {
	case float64:
		n = x
	case int:
		n = float64(x)
	case int64:
		n = float64(x)
	case json.Number:
		var err error
		n, err = x.Float64()
		if err != nil {
			return 0, false
		}
	default:
		return 0, false
	}
	return n, !math.IsNaN(n) && !math.IsInf(n, 0)
}
func array(v any, min, max int) ([]any, bool) {
	a, ok := v.([]any)
	return a, ok && len(a) >= min && len(a) <= max
}

// topicIDs is a question's own topics: at most QuestionTopics distinct ids.
func topicIDs(v any) bool {
	if !stringsArray(v, 0, fieldlimits.QuestionTopics, fieldlimits.QuestionID) {
		return false
	}
	seen := map[any]bool{}
	for _, id := range v.([]any) {
		if seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}
func stringsArray(v any, min, max, length int) bool {
	a, ok := array(v, min, max)
	if !ok {
		return false
	}
	for _, s := range a {
		if !str(s, length, true) {
			return false
		}
	}
	return true
}
func enum(v any, choices string) bool {
	s, ok := v.(string)
	if !ok {
		return false
	}
	for _, choice := range strings.Fields(choices) {
		if s == choice {
			return true
		}
	}
	return false
}

// pointRule is what keeps a point where it was caught (Epo 2026-12-06): its
// shape only. A rule naming an element that is gone is dropped where it is
// read, the point kept where it stands, so a merge that removes the element
// is never refused for it.
func pointRule(v any) error {
	r, err := obj(v)
	if err != nil {
		return fail("invalid point rule")
	}
	id := func(key string) bool { return str(r[key], fieldlimits.QuestionID, true) }
	pair := func(key string) bool {
		a, ok := array(r[key], 2, 2)
		return ok && str(a[0], fieldlimits.QuestionID, true) && str(a[1], fieldlimits.QuestionID, true)
	}
	finite := func(key string) bool { _, ok := num(r[key]); return ok }
	// A tangent's touching point: which of the two.
	pick := func() bool {
		n, ok := num(r["pick"])
		return ok && (n == 0 || n == 1)
	}
	valid := false
	switch r["kind"] {
	case "on":
		err, valid = keys(r, "kind of t", ""), id("of") && finite("t")
	case "cross":
		err, valid = keys(r, "kind of", ""), pair("of")
	case "parallel", "perpendicular", "foot", "bisector":
		err, valid = keys(r, "kind of from", ""), pair("of") && id("from")
	case "divide":
		ratio, ok := tuple(r["ratio"], 2)
		err, valid = keys(r, "kind of ratio", ""), pair("of") && ok && ratio[0] > 0 && ratio[1] > 0
	case "touch":
		err, valid = keys(r, "kind of from pick", ""), id("of") && id("from") && pick()
	case "equal":
		err, valid = keys(r, "kind of from turn", ""), pair("of") && id("from") && finite("turn")
	case "angle":
		far, ok := num(r["far"])
		err = keys(r, "kind of at from far", "clockwise")
		valid = id("of") && id("at") && id("from") && ok && far > 0 && optionalBool(r, "clockwise")
	}
	if err != nil || !valid {
		return fail("invalid point rule")
	}
	return nil
}

func optionalString(m map[string]any, key string, max int) bool {
	v, ok := m[key]
	return !ok || str(v, max, false)
}
func optionalBool(m map[string]any, key string) bool {
	v, ok := m[key]
	if !ok {
		return true
	}
	_, ok = v.(bool)
	return ok
}
func tuple(v any, count int) ([]float64, bool) {
	a, ok := array(v, count, count)
	if !ok {
		return nil, false
	}
	r := make([]float64, count)
	for i, x := range a {
		n, ok := num(x)
		if !ok {
			return nil, false
		}
		r[i] = n
	}
	return r, true
}

// Validate accepts decoded JSON maps; it never repairs or fills authored fields.
// A refusal names the part it is about, or else the question, by the id sent
// ("invalid question: part b: missing solution"), so a writer sending several
// finds it (Epo 2026-12-08).
func Validate(q map[string]any, policy Policy) error {
	err := validate(q, policy)
	if id, _ := q["id"].(string); err != nil && id != "" && !errors.As(err, &partRefusal{}) {
		return named("question", id, err)
	}
	return err
}

// partRefusal is a refusal that already names its part.
type partRefusal struct{ error }

func named(kind, id string, err error) error {
	return fail(kind + " " + id + ": " + strings.TrimPrefix(err.Error(), "invalid question: "))
}

// inPart names the part a refusal is about, when it has an id to name.
func inPart(p map[string]any, err error) error {
	if id, _ := p["id"].(string); id != "" {
		return partRefusal{named("part", id, err)}
	}
	return err
}

func validate(q map[string]any, policy Policy) error {
	if err := keys(q, "id stem parts layout labels", "level groups topicIds"); err != nil {
		return err
	}
	if !str(q["id"], fieldlimits.QuestionID, true) {
		return fail("invalid id")
	}
	if !enum(q["layout"], "paper split") {
		return fail("invalid layout")
	}
	if !enum(q["labels"], "letters numbers") {
		return fail("invalid labels")
	}
	// A question's own topics (Epo 2026-11-15): absent or empty follows its
	// quiz's; one its quiz's workspace does not hold is ignored where it counts.
	if topics, ok := q["topicIds"]; ok && !topicIDs(topics) {
		return fail(fmt.Sprintf("topics must be at most %d distinct ids", fieldlimits.QuestionTopics))
	}
	if level, ok := q["level"]; ok && !enum(level, "recall application analysis") {
		return fail("invalid level")
	}
	if err := blocks(q["stem"], policy, true); err != nil {
		return err
	}
	maxParts, maxItems := policy.held(fieldlimits.QuizQuestionParts), policy.held(fieldlimits.QuizMarkscheme)
	if policy.Bank {
		maxParts, maxItems = fieldlimits.QuestionParts, fieldlimits.QuestionMarkscheme
	}
	parts, ok := array(q["parts"], 1, maxParts)
	if !ok {
		return fail(fmt.Sprintf("parts must contain 1 to %d parts", maxParts))
	}
	ids := map[string]bool{}
	for _, raw := range parts {
		p, err := obj(raw)
		if err != nil {
			return err
		}
		if raw, exists := p["calculation"]; exists {
			value, _ := raw.(string)
			c, err := calculationOf(value)
			a, _ := p["answer"].(map[string]any)
			if err != nil || len(parts) != 1 || policy.Bank || (len(c.spec.Answers) == 1 && a["type"] != "short") || (len(c.spec.Answers) > 1 && a["type"] != "mcq") {
				return fail("invalid calculated question")
			}
		}
		if err := checkPart(p, ids, maxItems, policy); err != nil {
			return inPart(p, err)
		}
	}
	if err := checkGroups(q, parts, maxParts, policy); err != nil {
		return err
	}
	// A canvas part answers on its own canvas, or on the one above it
	// (shared, Epo 2026-11-23).
	for i, raw := range parts {
		p := raw.(map[string]any)
		a, _ := p["answer"].(map[string]any)
		if a["type"] != "canvas" {
			continue
		}
		if _, ok := PartAnswerCanvas(q, i); ok {
			continue
		}
		if a["shared"] == true {
			return inPart(p, fail(`a canvas part answered in the canvas above needs a canvas block ({"type": "canvas"}) in the opening text (stem) or its group`))
		}
		return inPart(p, fail(`a canvas part needs a canvas block ({"type": "canvas"}) in its blocks, or answer shared: true with one in the opening text (stem) or its group`))
	}
	images, canvases := questionFigures(q)
	if images > fieldlimits.QuestionImages {
		return fail(fmt.Sprintf("a question holds at most %d images, its stem, groups and parts together", fieldlimits.QuestionImages))
	}
	if canvases > fieldlimits.QuestionCanvases {
		return fail(fmt.Sprintf("a question holds at most %d canvases, its drawn sample answers included", fieldlimits.QuestionCanvases))
	}
	return nil
}

// checkPart checks one part; ids holds the question's part ids so far.
func checkPart(p map[string]any, ids map[string]bool, maxItems int, policy Policy) error {
	// Only model-marked parts (open and canvas) carry a marking scheme: the
	// model marks against it. A closed part's answer is its own key and its
	// solution explains it.
	a, _ := p["answer"].(map[string]any)
	open := ModelMarked(a["type"])
	required, optional := "id blocks answer marks solution", "group calculation"
	if open {
		required += " markscheme"
	}
	if policy.Snapshot {
		optional += " awarded calculationId"
		if open {
			optional += " itemAwards"
		}
	}
	if _, has := p["markscheme"]; has && !open {
		// Models attach one to every part; name the rule (the part is
		// named with it) so one rewrite fixes them all.
		return fail(fmt.Sprintf("a %v answer has no markscheme; explain it in solution", a["type"]))
	}
	if err := keys(p, required, optional); err != nil {
		return err
	}
	if !str(p["id"], fieldlimits.QuestionID, true) {
		return fail("invalid part id")
	}
	id := p["id"].(string)
	if ids[id] {
		return fail("duplicate part id")
	}
	ids[id] = true
	if err := blocks(p["blocks"], policy, true); err != nil {
		return err
	}
	if len(p["blocks"].([]any)) == 0 {
		return fail("part requires content")
	}
	if err := blocks(p["solution"], policy, false); err != nil {
		return err
	}
	if policy.Bank && len(p["solution"].([]any)) == 0 {
		return fail("bank part requires a solution")
	}
	// A part with marking items is worth their total, which two editors'
	// items merged at once may take past the cap, up to twice it; a part
	// turned closed meanwhile keeps it, so any part may hold it.
	maxMarks := policy.held(fieldlimits.QuestionMarks)
	marks, ok := num(p["marks"])
	if !ok || marks < 1 || marks > float64(maxMarks) || marks != math.Trunc(marks) {
		return fail(fmt.Sprintf("a part has 1 to %d marks", maxMarks))
	}
	if open {
		_, itemMarks, err := markscheme(p["markscheme"], maxItems, policy.held(fieldlimits.QuestionMarkItem))
		if err != nil {
			return err
		}
		if sum(itemMarks) != marks {
			return fail("marking items must add up to the part's marks")
		}
		if err := itemAwards(p, itemMarks); err != nil {
			return err
		}
	}
	if err := answer(p["answer"], policy); err != nil {
		return err
	}
	if a["type"] == "gaps" && !gapsNumbered(p) {
		return fail("write each gap in the text as (1) ______, (2) ______ and so on, one per accepted list")
	}
	if v, exists := p["awarded"]; exists {
		n, ok := num(v)
		if !ok || n < 0 || n > marks || n*2 != math.Trunc(n*2) {
			return fail("invalid awarded marks")
		}
	}
	return nil
}

// questionFigures counts a question's images, the ones the grader is sent
// (the stem's, the groups' and the parts' own; solutions stay with the key),
// and its canvases (Epo 2026-11-23): its canvas blocks there and its drawn
// sample answers. A drawn canvas is no image.
func questionFigures(q map[string]any) (images, canvases int) {
	stem, _ := q["stem"].([]any)
	lists := [][]any{stem}
	groups, _ := q["groups"].([]any)
	for _, raw := range groups {
		g, _ := raw.(map[string]any)
		blocks, _ := g["blocks"].([]any)
		lists = append(lists, blocks)
	}
	parts, _ := q["parts"].([]any)
	for _, raw := range parts {
		p, _ := raw.(map[string]any)
		blocks, _ := p["blocks"].([]any)
		lists = append(lists, blocks)
		if drawnSample(p) != nil {
			canvases++
		}
	}
	for _, blocks := range lists {
		for _, raw := range blocks {
			switch b, _ := raw.(map[string]any); b["type"] {
			case "image":
				images++
			case "canvas":
				canvases++
			}
		}
	}
	return images, canvases
}

// partCanvases is the canvases one block list holds, the stem's, a group's
// or a part's (Epo 2026-11-23): one, which an editor stops at (TS
// PART_CANVASES_MAX).
const partCanvases = 1

// AnswerCanvas is the canvas a canvas part answers in: the block, where it
// sits (Section "stem", "group" or "part", ID the group's or the part's id,
// empty for the stem) and its index in that list.
type AnswerCanvas struct {
	Block   map[string]any
	Section string
	ID      string
	Index   int
}

// PartAnswerCanvas is the canvas part partIndex answers in (Epo
// 2026-11-23), for an authored question or a learner view: its own blocks'
// first canvas, or, answered in the canvas above (shared), the first canvas
// of its group's blocks when it is in a group that holds one, else the
// stem's. False for a part of another type, or when that canvas is missing
// (Validate refuses it). TS partAnswerCanvas is the same.
func PartAnswerCanvas(q map[string]any, partIndex int) (AnswerCanvas, bool) {
	parts, _ := q["parts"].([]any)
	if partIndex < 0 || partIndex >= len(parts) {
		return AnswerCanvas{}, false
	}
	p, _ := parts[partIndex].(map[string]any)
	a, _ := p["answer"].(map[string]any)
	if a["type"] != "canvas" {
		return AnswerCanvas{}, false
	}
	if a["shared"] != true {
		id, _ := p["id"].(string)
		return firstCanvas(p["blocks"], "part", id)
	}
	if id, ok := p["group"].(string); ok {
		if found, ok := firstCanvas(GroupBlocks(q, p), "group", id); ok {
			return found, true
		}
	}
	return firstCanvas(q["stem"], "stem", "")
}

// firstCanvas is the first canvas block of a block list.
func firstCanvas(list any, section, id string) (AnswerCanvas, bool) {
	blocks, _ := list.([]any)
	for i, raw := range blocks {
		if b, _ := raw.(map[string]any); b["type"] == "canvas" {
			return AnswerCanvas{Block: b, Section: section, ID: id, Index: i}, true
		}
	}
	return AnswerCanvas{}, false
}

// QuestionBlocks is a part's blocks as its question reads them: the canvas a
// canvas part answers in on its own, its first, is its answer, so neither its
// text nor a figure; any other canvas there (a shared part's own, a second
// one a merge left) is a figure as learners see it (Epo 2026-11-23).
func QuestionBlocks(p map[string]any) []any {
	blocks, _ := p["blocks"].([]any)
	if a, _ := p["answer"].(map[string]any); a["type"] != "canvas" || a["shared"] == true {
		return blocks
	}
	own, ok := firstCanvas(blocks, "part", "")
	if !ok {
		return blocks
	}
	return slices.Delete(slices.Clone(blocks), own.Index, own.Index+1)
}

// canvasImage is a drawn canvas block's picture, an editor asset.
func canvasImage(b map[string]any) (string, bool) {
	image, ok := b["image"].(string)
	return image, ok && b["type"] == "canvas" && image != ""
}

// checkGroups holds grouped parts (Epo 2026-11-04): a group is text and
// figures with no answer or marks, listed in `groups`; a part names its group
// in `group`, and a group's parts sit next to each other in the flat list. A
// group has at least one part and never holds another group.
func checkGroups(q map[string]any, parts []any, maxParts int, policy Policy) error {
	held := map[string]bool{}
	if value, exists := q["groups"]; exists {
		groups, ok := array(value, 0, maxParts)
		if !ok {
			return fail(fmt.Sprintf("groups must contain at most %d groups", maxParts))
		}
		for _, raw := range groups {
			g, err := obj(raw)
			if err != nil {
				return err
			}
			if err := keys(g, "id blocks", ""); err != nil {
				return err
			}
			if !str(g["id"], fieldlimits.QuestionID, true) {
				return fail("invalid group id")
			}
			id := g["id"].(string)
			if held[id] {
				return fail("duplicate group id")
			}
			held[id] = true
			if err := blocks(g["blocks"], policy, true); err != nil {
				return err
			}
		}
	}
	seen := map[string]bool{}
	previous := ""
	for _, raw := range parts {
		p, _ := raw.(map[string]any)
		value, grouped := p["group"]
		if !grouped {
			previous = ""
			continue
		}
		id, ok := value.(string)
		if !ok || !held[id] {
			return fail("a part names a group the question does not have")
		}
		if seen[id] && previous != id {
			return fail("a group's parts must sit next to each other")
		}
		seen[id], previous = true, id
	}
	if len(seen) != len(held) {
		return fail("a group needs at least one part")
	}
	return nil
}

// GroupBlocks is the blocks of the group a part names, or nil when it has none.
func GroupBlocks(q map[string]any, part map[string]any) []any {
	id, ok := part["group"].(string)
	if !ok {
		return nil
	}
	groups, _ := q["groups"].([]any)
	for _, raw := range groups {
		if g, _ := raw.(map[string]any); g["id"] == id {
			blocks, _ := g["blocks"].([]any)
			return blocks
		}
	}
	return nil
}

// ValidateAll also protects the flat part-id answer map across a whole quiz.
func ValidateAll(qs []map[string]any, policy Policy) error {
	if policy.Bank && len(qs) > fieldlimits.QuestionCount {
		return fail("too many questions")
	}
	if !policy.Bank {
		if err := QuizBounds(qs); err != nil {
			return err
		}
	}
	ids, parts := map[string]bool{}, map[string]bool{}
	for _, q := range qs {
		if err := Validate(q, policy); err != nil {
			return err
		}
		id := q["id"].(string)
		if ids[id] {
			return fail("duplicate question id")
		}
		ids[id] = true
		for _, raw := range q["parts"].([]any) {
			id := raw.(map[string]any)["id"].(string)
			if parts[id] {
				return fail("duplicate part id")
			}
			parts[id] = true
		}
	}
	return nil
}

// blocks checks a block list. The stem's, a group's and a part's hold
// canvases (holdsCanvas, Epo 2026-11-23), one each, which two editors' adds
// at once may make two; an explanation holds none, and the bank none yet: its
// images are public links.
func blocks(value any, policy Policy, holdsCanvas bool) error {
	most := policy.held(fieldlimits.QuestionBlocks)
	a, ok := array(value, 0, most)
	if !ok {
		return fail(fmt.Sprintf("blocks must contain at most %d blocks", most))
	}
	canvases := 0
	for _, raw := range a {
		b, err := obj(raw)
		if err != nil {
			return err
		}
		if b["type"] == "film" && !holdsCanvas {
			return fail("films belong in question content")
		}
		if b["type"] != "canvas" {
			if err := ValidateBlock(b, policy); err != nil {
				return err
			}
			continue
		}
		switch {
		case !holdsCanvas:
			return fail("a canvas goes in the opening text (stem), a group or a part's text (blocks), not an explanation (solution)")
		case policy.Bank:
			return fail("bank questions can't hold a canvas yet")
		}
		if err := canvas(b); err != nil {
			return err
		}
		canvases++
	}
	if canvases > policy.held(partCanvases) {
		return fail("the opening text (stem), a group and a part each hold at most one canvas")
	}
	return nil
}

// canvas checks a canvas block (Epo 2026-11-23): empty, or its board (a
// gzipped board, the `board` editor asset purpose) and its picture (a quiz
// image) together, both the quiz's editor assets. A drawn one may hold
// pictures (Epo 2026-12-10, P8): `pictures` names, for each picture's id on
// the board (its image block's `sourceId`), the image asset holding its file,
// at most boardcatalog.PicturesMax of them (the server-drawn board's). The ids
// stay with the board, so a copy only changes the assets they name.
func canvas(b map[string]any) error {
	if err := keys(b, "type", "board image pictures"); err != nil {
		return err
	}
	_, board := b["board"]
	_, image := b["image"]
	if board != image {
		return fail("a drawn canvas needs both its board and its picture")
	}
	if board && (!str(b["board"], fieldlimits.QuestionID, true) || !str(b["image"], fieldlimits.QuestionID, true)) {
		return fail("invalid canvas")
	}
	raw, pictured := b["pictures"]
	if !pictured {
		return nil
	}
	if !board {
		return fail("only a drawn canvas holds pictures")
	}
	pictures, ok := raw.(map[string]any)
	if !ok || len(pictures) == 0 {
		return fail("invalid canvas pictures")
	}
	if len(pictures) > boardcatalog.PicturesMax {
		return fail(boardcatalog.CanvasPicturesOver())
	}
	for id, asset := range pictures {
		if !PictureID.MatchString(id) || !str(asset, fieldlimits.QuestionID, true) {
			return fail("invalid canvas picture")
		}
	}
	return nil
}

// PictureID is a picture's id on a board, the one its image block keeps:
// BlockSuite's hash of the file (base64url), or the asset id an agent's image
// names.
var PictureID = regexp.MustCompile(`^[A-Za-z0-9_=-]{1,128}$`)

// CanvasPictures is a drawn canvas block's pictures, each picture's id on the
// board to its image asset; nil when it holds none.
func CanvasPictures(b map[string]any) map[string]string {
	raw, _ := b["pictures"].(map[string]any)
	if len(raw) == 0 {
		return nil
	}
	out := make(map[string]string, len(raw))
	for id, asset := range raw {
		if s, ok := asset.(string); ok {
			out[id] = s
		}
	}
	return out
}

// minSeries is the fewest series a chart or plot holds: none for a live note
// figure (Policy.Live), one otherwise.
func minSeries(policy Policy) int {
	if policy.Live {
		return 0
	}
	return 1
}

// validatePlot checks a plot: one to four series of [x, y] points drawn as a
// line or a scatter (kind), optional reference lines {axis x|y, value,
// label?} and labelled points {x, y, label}.
func validatePlot(b map[string]any, policy Policy) error {
	if err := keys(b, "type title xTitle yTitle series", "kind unit lines marks description"); err != nil {
		return err
	}
	if !optionalDescription(b, policy) {
		return fail("invalid plot description")
	}
	if k, ok := b["kind"]; ok && !enum(k, "line scatter") {
		return fail("invalid plot kind")
	}
	for _, key := range []string{"title", "xTitle", "yTitle"} {
		if !str(b[key], fieldlimits.QuestionPlotTitle, false) {
			return fail("invalid plot label")
		}
	}
	if !optionalString(b, "unit", fieldlimits.QuestionPlotTitle) {
		return fail("invalid plot unit")
	}
	series, ok := array(b["series"], minSeries(policy), fieldlimits.QuestionPlotSeries)
	if !ok {
		return fail("invalid plot series")
	}
	// A scatter series needs one point, a line two (Epo 2026-10-14).
	// A live line's one-point series is skipped where it is drawn.
	minPoints := 2
	if b["kind"] == "scatter" || policy.Live {
		minPoints = 1
	}
	for _, raw := range series {
		s, err := obj(raw)
		if err != nil {
			return err
		}
		if err := keys(s, "name points", ""); err != nil {
			return err
		}
		points, ok := array(s["points"], minPoints, fieldlimits.QuestionPlotPoints)
		if !str(s["name"], fieldlimits.QuestionPlotLabel, false) || !ok {
			return fail("invalid plot curve")
		}
		for _, point := range points {
			if _, ok := tuple(point, 2); !ok {
				return fail("invalid plot point")
			}
		}
	}
	if raw, ok := b["lines"]; ok {
		lines, ok := array(raw, 0, fieldlimits.QuestionPlotMarks)
		if !ok {
			return fail("invalid plot lines")
		}
		for _, raw := range lines {
			line, err := obj(raw)
			if err != nil {
				return err
			}
			if err := keys(line, "axis value", "label"); err != nil {
				return err
			}
			if _, ok := num(line["value"]); !ok || !enum(line["axis"], "x y") || !optionalString(line, "label", fieldlimits.QuestionPlotLabel) {
				return fail("invalid plot line")
			}
		}
	}
	if raw, ok := b["marks"]; ok {
		marks, ok := array(raw, 0, fieldlimits.QuestionPlotMarks)
		if !ok {
			return fail("invalid plot marks")
		}
		for _, raw := range marks {
			mark, err := obj(raw)
			if err != nil {
				return err
			}
			if err := keys(mark, "x y label", ""); err != nil {
				return err
			}
			_, xOK := num(mark["x"])
			_, yOK := num(mark["y"])
			if !xOK || !yOK || !str(mark["label"], fieldlimits.QuestionPlotLabel, false) {
				return fail("invalid plot mark")
			}
		}
	}
	return nil
}

// ValidateBlock is shared by questions and standalone note chart, plot and
// graph embeds.
func ValidateBlock(b map[string]any, policy Policy) error {
	switch b["type"] {
	case "text":
		if err := keys(b, "type text", ""); err != nil {
			return err
		}
		if !str(b["text"], policy.held(fieldlimits.QuestionText), true) {
			return fail("invalid text block")
		}
	case "table":
		if err := keys(b, "type header rows", ""); err != nil {
			return err
		}
		if _, ok := b["header"].(bool); !ok {
			return fail("invalid table header")
		}
		rows, ok := array(b["rows"], 1, policy.held(fieldlimits.QuestionTableRows))
		if !ok {
			return fail("invalid table rows")
		}
		width := -1
		for _, row := range rows {
			cells, ok := array(row, 1, policy.held(fieldlimits.QuestionTableColumns))
			if !ok || !tableCells(row, policy) {
				return fail("invalid table cells")
			}
			if width != -1 && len(cells) != width {
				return fail("ragged table")
			}
			width = len(cells)
		}
	case "chart":
		if err := keys(b, "type kind title labels series", "xTitle yTitle gridlines description"); err != nil {
			return err
		}
		if !optionalDescription(b, policy) {
			return fail("invalid chart description")
		}
		if !enum(b["kind"], "bar hbar line area pie stacked") || !str(b["title"], fieldlimits.QuestionChartTitle, false) {
			return fail("invalid chart")
		}
		// Category labels may be empty (Epo 2026-10-14).
		labels, ok := array(b["labels"], 1, policy.held(fieldlimits.QuestionChartLabels))
		if !ok {
			return fail("invalid chart labels")
		}
		for _, label := range labels {
			if !str(label, fieldlimits.QuestionChartLabel, false) {
				return fail("invalid chart label")
			}
		}
		for _, key := range []string{"xTitle", "yTitle"} {
			if !optionalString(b, key, fieldlimits.QuestionChartTitle) {
				return fail("invalid chart label")
			}
		}
		if g, ok := b["gridlines"]; ok && !enum(g, "normal fine") {
			return fail("invalid gridlines")
		}
		series, ok := array(b["series"], minSeries(policy), policy.held(fieldlimits.QuestionChartSeries))
		if !ok {
			return fail("invalid chart series")
		}
		single := b["kind"] == "pie" || b["kind"] == "stacked"
		if single && len(series) > 1 && !policy.Live {
			return fail("pie and stacked require one series")
		}
		for _, raw := range series {
			s, err := obj(raw)
			if err != nil {
				return err
			}
			if err := keys(s, "name values", ""); err != nil {
				return err
			}
			if !str(s["name"], fieldlimits.QuestionChartSeriesName, false) {
				return fail("invalid series name")
			}
			values, ok := array(s["values"], len(b["labels"].([]any)), len(b["labels"].([]any)))
			if !ok {
				return fail("chart values must align with labels")
			}
			// null is an empty cell, drawn as nothing (Epo 2026-10-14).
			for _, v := range values {
				if v == nil {
					continue
				}
				n, ok := num(v)
				if !ok || math.Abs(n) > fieldlimits.QuestionChartValue || (single && !policy.Live && n < 0) {
					return fail("invalid chart value")
				}
			}
		}
		if single && !policy.Live {
			positive := false
			for _, raw := range series[0].(map[string]any)["values"].([]any) {
				n, _ := num(raw)
				positive = positive || n > 0
			}
			if !positive {
				return fail("chart requires a positive total")
			}
		}
	case "plot":
		if err := validatePlot(b, policy); err != nil {
			return err
		}
	case "film":
		// Rust's and the editor's words.
		if policy.Bank || policy.ItemBank {
			return fail("bank questions can't hold a film")
		}
		if !str(b["fileId"], fieldlimits.QuestionID, true) {
			return fail("a quiz film needs a fileId")
		}
		return keys(b, "type fileId", "")
	case "image":
		if err := keys(b, "type image width height", "description attribution"); err != nil {
			return err
		}
		// An image's description is typed, so two people typing at once may
		// pass its cap.
		if err := imageFields(b, policy, policy.held(fieldlimits.QuestionDescription)); err != nil {
			return err
		}
		im, err := obj(b["image"])
		if err != nil {
			return err
		}
		// Bank figures are public URLs; quiz figures are private workspace editor
		// assets, or a copied bank question's public URL.
		if policy.Bank || im["url"] != nil {
			if err := keys(im, "url", ""); err != nil {
				return err
			}
			if !assetURL(im["url"], bankBase(policy)) {
				return fail("invalid bank asset URL")
			}
		} else {
			if err := keys(im, "assetId", ""); err != nil {
				return err
			}
			if !str(im["assetId"], fieldlimits.QuestionID, true) {
				return fail("invalid image asset")
			}
		}
	case "graph":
		// Elements alone: every view draws them, no picture is stored (Epo
		// 2026-11-16).
		if err := keys(b, "type board elements width height", "description"); err != nil {
			return err
		}
		if err := imageFields(b, policy, fieldlimits.QuestionDescription); err != nil {
			return err
		}
		for _, key := range []string{"width", "height"} {
			if n, _ := num(b[key]); n < fieldlimits.QuestionGraphDimensionMin || n > fieldlimits.QuestionGraphDimensionMax {
				return fail("invalid graph dimensions")
			}
		}
		if err := graph(b, policy); err != nil {
			return err
		}
	default:
		return fail("unsupported block type")
	}
	return nil
}

// bankBase is where a figure URL may point: the bank's own base for a bank
// question, QuizBankAssetsURL for one copied into a quiz.
func bankBase(policy Policy) string {
	if policy.Bank {
		return policy.BankAssetsURL
	}
	return QuizBankAssetsURL
}

// imageFields checks an image's or a graph's size and description, which
// holds at most `description` outside the bank.
func imageFields(b map[string]any, policy Policy, description int) error {
	for _, key := range []string{"width", "height"} {
		n, ok := num(b[key])
		if !ok || n <= 0 || n > fieldlimits.QuestionImageDimension || n != math.Trunc(n) {
			return fail("invalid image dimensions")
		}
	}
	if !describedWithin(b, policy, description) || !optionalString(b, "attribution", fieldlimits.QuestionMetadata) {
		return fail("invalid image description")
	}
	return nil
}

// optionalDescription: a chart's or plot's description, when it has one, is
// a non-blank text within QuestionDescription (written whole), the bank's
// QuestionText (optional on every figure, Epo 2026-10-14).
func optionalDescription(b map[string]any, policy Policy) bool {
	return describedWithin(b, policy, fieldlimits.QuestionDescription)
}

// describedWithin: a figure's description, when it has one, is a non-blank
// text within `max`, the bank's QuestionText.
func describedWithin(b map[string]any, policy Policy, max int) bool {
	if policy.Bank {
		max = fieldlimits.QuestionText
	}
	v, ok := b["description"]
	return !ok || str(v, max, true)
}

func assetURL(value any, base string) bool {
	s, ok := value.(string)
	if !ok || len(s) > fieldlimits.QuestionAssetURL {
		return false
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	root, err := url.Parse(base)
	if err != nil || root.Scheme != "https" || root.Host == "" {
		return false
	}
	return u.Scheme == root.Scheme && u.Host == root.Host && !strings.Contains(u.Path, "\\") && strings.HasPrefix(path.Clean(u.Path), strings.TrimRight(path.Clean("/"+root.Path), "/")+"/")
}

func graph(b map[string]any, policy Policy) error {
	board, err := obj(b["board"])
	if err != nil {
		return err
	}
	// polar: rings and spokes in place of the square grid.
	if err := keys(board, "bbox axis grid", "polar"); err != nil {
		return err
	}
	bbox, ok := tuple(board["bbox"], 4)
	if !ok || bbox[0] >= bbox[2] || bbox[1] <= bbox[3] {
		return fail("invalid graph bounding box")
	}
	for _, key := range []string{"axis", "grid"} {
		if _, ok := board[key].(bool); !ok {
			return fail("invalid board flag")
		}
	}
	if !optionalBool(board, "polar") {
		return fail("invalid board flag")
	}
	elems, ok := array(b["elements"], 0, policy.held(fieldlimits.QuestionGraphElements))
	if !ok {
		return fail("invalid graph elements")
	}
	points, ids := map[string]bool{}, map[string]bool{}
	for _, raw := range elems {
		e, err := obj(raw)
		if err != nil {
			return err
		}
		if !str(e["id"], fieldlimits.QuestionID, true) {
			return fail("invalid graph element id")
		}
		id := e["id"].(string)
		if ids[id] {
			return fail("duplicate graph element id")
		}
		ids[id] = true
		if e["type"] == "point" {
			points[id] = true
		}
	}
	for _, raw := range elems {
		e := raw.(map[string]any)
		required, optional := "type id", "hidden"
		switch e["type"] {
		case "expression":
			// A formula row's LaTeX as typed (Epo 2026-11-18): browsers read
			// what it draws, so no grammar is checked here.
			required += " latex"
			optional += " dash weight fillRange fillTo hatch"
		case "point":
			// dotless: the name without the dot, as exam figures print vertices;
			// rule: what keeps it where it was caught.
			required += " coords"
			optional += " name dotless rule labelOffset"
		case "line":
			required += " points"
			optional += " dash weight"
		case "segment":
			// With arrow="both", the segment is a dimension line.
			required += " points"
			optional += " dash weight ticks arrow label measure parallel labelOffset leader"
		case "circle":
			required += " center radius"
			optional += " dash weight"
		case "text":
			required += " coords text"
			optional += " size"
		// The free marks hold their own coordinates (Epo 2026-11-16, D1): a
		// stroke, a curve with optional [in, out] Bézier handles per point, an
		// upright ellipse and a LaTeX formula centred on its point (D6).
		case "polyline":
			required += " coords"
			optional += " dash weight arrow"
		case "curve":
			required += " coords"
			optional += " dash weight handles"
		case "ellipse":
			required += " center radii"
			optional += " dash weight"
		case "formula":
			required += " coords latex"
			optional += " size"
		case "angle":
			// label: typed text, or with measure its size; arcs: 1 to 3 marking
			// equal angles; reflex: the angle round the other way.
			required += " points"
			optional += " label measure arcs reflex labelOffset arcScale labelDistance"
		case "arc":
			// clockwise: the arc the other way round (Swap ends).
			required += " center points"
			optional += " dash weight clockwise fillTo hatch"
		case "sector":
			required += " center points"
			optional += " dash weight shade hatch clockwise"
		case "polygon":
			required += " points"
			optional += " dash weight shade hatch"
		default:
			return fail("unsupported graph element")
		}
		if err := keys(e, required, optional); err != nil {
			return err
		}
		if !optionalBool(e, "hidden") || (!optionalBool(e, "dash") && e["dash"] != "dotted") || !optionalBool(e, "hatch") || !optionalBool(e, "shade") ||
			(!optionalBool(e, "arrow") && !(e["type"] == "segment" && e["arrow"] == "both")) || !optionalBool(e, "leader") ||
			!optionalBool(e, "dotless") || !optionalBool(e, "measure") || !optionalBool(e, "reflex") ||
			!optionalBool(e, "clockwise") {
			return fail("invalid graph flag")
		}
		for _, key := range []string{"parallel", "weight"} {
			if value, ok := e[key]; ok {
				if n, valid := num(value); !valid || n < 1 || n > 3 || n != math.Trunc(n) {
					return fail("invalid graph " + key)
				}
			}
		}
		if value, ok := e["labelOffset"]; ok {
			if pair, valid := tuple(value, 2); !valid || math.Abs(pair[0]) > fieldlimits.QuestionGraphLabelOffset || math.Abs(pair[1]) > fieldlimits.QuestionGraphLabelOffset {
				return fail("invalid label offset")
			}
		}
		if value, ok := e["fillRange"]; ok {
			if pair, valid := tuple(value, 2); !valid || pair[0] >= pair[1] || pair[0] < -fieldlimits.QuestionChartValue || pair[1] > fieldlimits.QuestionChartValue {
				return fail("invalid graph fill interval")
			}
		}
		if value, ok := e["fillTo"]; ok && !str(value, fieldlimits.QuestionID, true) {
			ids, list := value.([]any)
			if e["type"] != "arc" || !list || len(ids) == 0 || len(ids) >= fieldlimits.QuestionGraphPolygon {
				return fail("invalid graph fill reference")
			}
			for _, id := range ids {
				if !str(id, fieldlimits.QuestionID, true) {
					return fail("invalid graph fill reference")
				}
			}
		}
		if size, exists := e["size"]; exists {
			if n, ok := num(size); !ok || n != math.Trunc(n) || n < fieldlimits.QuestionGraphTextSizeMin || n > fieldlimits.QuestionGraphTextSizeMax {
				return fail("invalid text size")
			}
		}
		if t, exists := e["ticks"]; exists {
			if n, ok := num(t); !ok || n < 1 || n > 3 || n != math.Trunc(n) {
				return fail("invalid equal-length ticks")
			}
		}
		for _, key := range []string{"arcScale", "labelDistance"} {
			if v, exists := e[key]; exists {
				if n, ok := num(v); !ok || !boardcatalog.AngleScale(n) {
					return fail(key + " must be " + boardcatalog.AngleScalesText())
				}
			}
		}
		if a, exists := e["arcs"]; exists {
			if n, ok := num(a); !ok || n < 1 || n > 3 || n != math.Trunc(n) {
				return fail("invalid equal-angle arcs")
			}
		}
		switch e["type"] {
		case "expression":
			if !str(e["latex"], fieldlimits.QuestionGraphExpression, true) {
				return fail("invalid expression")
			}
		case "point", "text":
			if _, ok := tuple(e["coords"], 2); !ok {
				return fail("invalid coordinates")
			}
			if !optionalString(e, "name", fieldlimits.QuestionGraphName) {
				return fail("invalid point name")
			}
			if rule, exists := e["rule"]; exists {
				if err := pointRule(rule); err != nil {
					return err
				}
			}
			if e["type"] == "text" && !str(e["text"], fieldlimits.QuestionGraphLabel, true) {
				return fail("invalid graph text")
			}
		case "line", "segment", "angle", "arc", "sector", "polygon":
			// Angles take three points with the vertex in the middle; arcs and
			// sectors run counterclockwise between two points around a center.
			count, most := 2, 2
			switch e["type"] {
			case "angle":
				count, most = 3, 3
			case "polygon":
				count, most = 3, fieldlimits.QuestionGraphPolygon
			}
			refs, ok := array(e["points"], count, most)
			if !ok {
				return fail("invalid point references")
			}
			seen := map[string]bool{}
			for _, ref := range refs {
				id, ok := ref.(string)
				if !ok || !points[id] {
					return fail("unknown graph point")
				}
				if seen[id] {
					return fail("repeated graph point")
				}
				seen[id] = true
			}
			if center, exists := e["center"]; exists {
				id, ok := center.(string)
				if !ok || !points[id] || seen[id] {
					return fail("invalid arc center")
				}
			}
			if !optionalString(e, "label", fieldlimits.QuestionGraphName) {
				return fail("invalid graph label")
			}
		case "circle":
			center, ok := e["center"].(string)
			radius, valid := num(e["radius"])
			if !ok || !points[center] || !valid || radius <= 0 {
				return fail("invalid circle")
			}
		case "polyline", "curve":
			// One point while a stroke is being drawn on the canvas plane.
			coords, ok := array(e["coords"], 1, fieldlimits.QuestionGraphPath)
			if !ok {
				return fail("invalid stroke points")
			}
			for _, pair := range coords {
				if _, ok := tuple(pair, 2); !ok {
					return fail("invalid coordinates")
				}
			}
			if handles, exists := e["handles"]; exists {
				pairs, ok := array(handles, len(coords), len(coords))
				if !ok {
					return fail("invalid curve handles")
				}
				for _, raw := range pairs {
					pair, ok := array(raw, 2, 2)
					if !ok {
						return fail("invalid curve handles")
					}
					for _, handle := range pair {
						if _, ok := tuple(handle, 2); !ok {
							return fail("invalid curve handles")
						}
					}
				}
			}
		case "ellipse":
			_, center := tuple(e["center"], 2)
			_, radii := tuple(e["radii"], 2)
			if !center || !radii {
				return fail("invalid ellipse")
			}
		case "formula":
			if _, ok := tuple(e["coords"], 2); !ok {
				return fail("invalid coordinates")
			}
			// In UTF-16 units, as the server's picture counts a formula
			// (Epo 2026-12-11, todo-canvas-picture-renderer.md §12).
			if latex, ok := e["latex"].(string); !ok || len(utf16.Encode([]rune(latex))) > fieldlimits.QuestionGraphLatex || strings.TrimSpace(latex) == "" {
				return fail("invalid formula")
			}
		}
	}
	return nil
}

// markscheme checks an open part's marking items (each text at most
// maxText) and returns their texts and marks. Each item carries whole marks,
// so a harder step can be worth more.
func markscheme(v any, maxItems, maxText int) ([]string, []float64, error) {
	items, ok := array(v, 1, maxItems)
	if !ok {
		return nil, nil, fail(fmt.Sprintf("a marking scheme has 1 to %d items", maxItems))
	}
	texts, marks := make([]string, len(items)), make([]float64, len(items))
	for i, raw := range items {
		item, err := obj(raw)
		if err != nil {
			return nil, nil, err
		}
		if err := keys(item, "text marks", ""); err != nil {
			return nil, nil, err
		}
		n, ok := num(item["marks"])
		if !str(item["text"], maxText, true) || !ok || n < 1 || n != math.Trunc(n) {
			return nil, nil, fail("a marking item has text and whole marks")
		}
		texts[i], marks[i] = item["text"].(string), n
	}
	return texts, marks, nil
}

// gapsNumbered checks that a gaps part's text numbers its blanks 1 to n in
// order, one per accepted list.
func gapsNumbered(p map[string]any) bool {
	blocks, _ := p["blocks"].([]any)
	next := 1
	for _, raw := range blocks {
		b, _ := raw.(map[string]any)
		text, _ := b["text"].(string)
		if b["type"] != "text" {
			continue
		}
		for _, match := range GapMarker.FindAllStringSubmatch(text, -1) {
			if match[1] != strconv.Itoa(next) {
				return false
			}
			next++
		}
	}
	accepted, _ := p["answer"].(map[string]any)["accepted"].([]any)
	return next-1 == len(accepted)
}

func sum(values []float64) float64 {
	total := 0.0
	for _, v := range values {
		total += v
	}
	return total
}

// MarkItems returns a validated open part's marking item texts and marks.
func MarkItems(p map[string]any) ([]string, []float64) {
	texts, marks, _ := markscheme(p["markscheme"], math.MaxInt, math.MaxInt)
	return texts, marks
}

// itemAwards are an open part's model marks: none, half or all of each marking
// item's marks, summing to the part's awarded marks.
func itemAwards(p map[string]any, itemMarks []float64) error {
	raw, exists := p["itemAwards"]
	if !exists {
		return nil
	}
	list, ok := array(raw, len(itemMarks), len(itemMarks))
	awarded, hasAwarded := num(p["awarded"])
	if !ok || !hasAwarded {
		return fail("item awards need one mark per marking item and an awarded total")
	}
	total := 0.0
	for i, v := range list {
		n, ok := num(v)
		if !ok || (n != 0 && n != itemMarks[i]/2 && n != itemMarks[i]) {
			return fail("item awards are none, half or all of an item's marks")
		}
		total += n
	}
	if total != awarded {
		return fail("item awards must sum to the awarded marks")
	}
	return nil
}

// QuizBounds caps a user quiz's total and open parts, each up to twice its
// cap as two editors' adds at once may leave it (Epo 2026-11-22); the
// per-question checks in Validate bound parts per question and marking items
// per part.
func QuizBounds(qs []map[string]any) error {
	return quizBounds(qs, fieldlimits.Merged)
}

// QuizCaps is QuizBounds at the caps themselves: what an add (copies from a
// bank) may bring.
func QuizCaps(qs []map[string]any) error {
	return quizBounds(qs, func(cap int) int { return cap })
}

func quizBounds(qs []map[string]any, bound func(int) int) error {
	parts, open := 0, 0
	for _, q := range qs {
		list, _ := q["parts"].([]any)
		parts += len(list)
		for _, raw := range list {
			p, _ := raw.(map[string]any)
			if a, _ := p["answer"].(map[string]any); ModelMarked(a["type"]) {
				open++
			}
		}
	}
	if most := bound(fieldlimits.QuizParts); parts > most {
		return fail(fmt.Sprintf("a quiz has at most %d parts", most))
	}
	if most := bound(fieldlimits.QuizOpenParts); open > most {
		return fail(fmt.Sprintf("a quiz has at most %d AI-marked parts", most))
	}
	return nil
}

func answer(value any, policy Policy) error {
	a, err := obj(value)
	if err != nil {
		return err
	}
	required, optional := "type", ""
	switch a["type"] {
	case "mcq":
		required += " options correct"
		// Multiple answer (Epo 2026-11-15): checkboxes even with one correct;
		// Shuffle options with the options locked in place (Epo 2026-11-15).
		optional = "multiple shuffle locked"
	case "boolean":
		required += " correct"
	case "short":
		required += " accepted"
		optional = "unit"
		if policy.Snapshot {
			optional += " tolerance"
		}
	case "coding":
		return validateCoding(a)
	case "matching":
		required += " options pairs"
	case "ordering":
		required += " items"
	case "open":
		required += " accepted"
	case "canvas":
		// Answered on the part's canvas or, shared, the one above it (Epo
		// 2026-11-23), which the bank holds none of yet; an optional drawn
		// sample answer (Q3).
		if policy.Bank {
			return fail("bank questions can't hold a canvas yet")
		}
		optional = "sample shared"
	case "gaps":
		// One accepted list per numbered gap in the part's text.
		required += " accepted"
	default:
		return fail("invalid answer type")
	}
	if err := keys(a, required, optional); err != nil {
		return err
	}
	answers, text := policy.held(fieldlimits.QuestionAnswers), policy.held(fieldlimits.QuestionText)
	switch a["type"] {
	case "mcq", "matching":
		if !stringsArray(a["options"], 1, answers, text) {
			return fail("invalid options")
		}
		count := len(a["options"].([]any))
		if a["type"] != "matching" && count < 2 {
			return fail("choice answers require two options")
		}
		if a["type"] == "matching" {
			pairs, ok := array(a["pairs"], 1, answers)
			if !ok {
				return fail("invalid pairs")
			}
			seen := map[string]bool{}
			for _, raw := range pairs {
				p, err := obj(raw)
				if err != nil {
					return err
				}
				if err := keys(p, "left right", ""); err != nil {
					return err
				}
				if !str(p["left"], text, true) {
					return fail("invalid matching left item")
				}
				left := p["left"].(string)
				seen[left] = true
				if !index(p["right"], count) {
					return fail("invalid matching index")
				}
			}
		} else {
			// One or more distinct correct options (Epo 2026-10-15).
			correct, ok := array(a["correct"], 1, count)
			if !ok {
				return fail("invalid correct indices")
			}
			seen := map[float64]bool{}
			for _, raw := range correct {
				n, _ := num(raw)
				if !index(raw, count) || seen[n] {
					return fail("invalid correct index")
				}
				seen[n] = true
			}
			if multiple, ok := a["multiple"]; ok && multiple != true {
				return fail("invalid multiple")
			}
			if shuffle, ok := a["shuffle"]; ok && shuffle != true {
				return fail("invalid shuffle")
			}
			// Locked options keep their places among shuffled ones: sorted,
			// distinct option indices, only with shuffle.
			if raw, ok := a["locked"]; ok {
				locked, ok := array(raw, 1, count)
				if !ok || a["shuffle"] != true {
					return fail("invalid locked options")
				}
				last := -1.0
				for _, v := range locked {
					n, _ := num(v)
					if !index(v, count) || n <= last {
						return fail("invalid locked options")
					}
					last = n
				}
			}
		}
	case "boolean":
		if _, ok := a["correct"].(bool); !ok {
			return fail("invalid boolean answer")
		}
	case "gaps":
		gaps, ok := array(a["accepted"], 1, fieldlimits.QuestionAnswers)
		if !ok {
			return fail("invalid gaps")
		}
		for _, accepted := range gaps {
			if !stringsArray(accepted, 1, answers, text) {
				return fail("invalid accepted answers for a gap")
			}
		}
	case "short", "open":
		length, least, most := text, 1, answers
		if a["type"] == "open" {
			// At most one sample answer, and it is optional (Epo 2026-10-15).
			least, most = 0, 1
			if !policy.Bank {
				length = policy.held(fieldlimits.QuizOpenAnswer)
			}
		}
		if !stringsArray(a["accepted"], least, most, length) {
			return fail("invalid accepted answers")
		}
		if unit, exists := a["unit"]; exists {
			if !str(unit, fieldlimits.QuestionUnit, true) {
				return fail("invalid unit")
			}
			for _, v := range a["accepted"].([]any) {
				value := strings.TrimSpace(v.(string))
				valid := quantityPattern.MatchString(value)
				if _, denominator, fraction := strings.Cut(value, "/"); fraction {
					mantissa := strings.FieldsFunc(strings.TrimSpace(denominator), func(r rune) bool { return r == 'e' || r == 'E' })
					valid = valid && len(mantissa) > 0 && strings.Trim(mantissa[0], "+-.0") != ""
				}
				if !valid {
					return fail("quantity answers must contain values only")
				}
			}
		}
	case "ordering":
		if !stringsArray(a["items"], 2, answers, text) {
			return fail("invalid ordering items")
		}
	case "canvas":
		if shared, ok := a["shared"]; ok && shared != true {
			return fail("invalid shared")
		}
		raw, exists := a["sample"]
		if !exists {
			break
		}
		// The board (to edit again) and its image (shown after a check and sent
		// to marking), both the quiz's own editor assets, as its images are.
		sample, err := obj(raw)
		if err != nil {
			return err
		}
		if err := keys(sample, "board image", ""); err != nil {
			return err
		}
		if !str(sample["board"], fieldlimits.QuestionID, true) || !str(sample["image"], fieldlimits.QuestionID, true) {
			return fail("invalid drawn sample answer")
		}
	}
	return nil
}

// ModelMarked says whether an answer type is marked by a model against the
// part's marking items: written (open) and drawn (canvas) answers.
func ModelMarked(answerType any) bool {
	return answerType == "open" || answerType == "canvas"
}

func index(v any, size int) bool {
	n, ok := num(v)
	return ok && n >= 0 && n < float64(size) && n == math.Trunc(n)
}

func Marks(q map[string]any) int {
	total := 0
	parts, _ := q["parts"].([]any)
	for _, raw := range parts {
		p, _ := raw.(map[string]any)
		total += partMarks(p)
	}
	return total
}

func partMarks(p map[string]any) int {
	marks, _ := num(p["marks"])
	return int(marks)
}

// Authored removes attempt-only scores without mutating the submitted snapshot.
// Other nested content is shared; callers must treat both values as immutable.
func Authored(q map[string]any) map[string]any {
	out := make(map[string]any, len(q))
	for key, value := range q {
		out[key] = value
	}
	parts, _ := q["parts"].([]any)
	clean := make([]any, 0, len(parts))
	for _, raw := range parts {
		part, _ := raw.(map[string]any)
		copy := make(map[string]any, len(part))
		for key, value := range part {
			if key != "awarded" && key != "itemAwards" {
				copy[key] = value
			}
		}
		clean = append(clean, copy)
	}
	out["parts"] = clean
	return out
}

// LearnerView is a question as readers who are not editing see it: no answer
// keys, accepted answers, marking schemes or worked solutions, with matching
// options and ordering items shuffled; an mcq with several correct options or
// the author's Multiple answer flag says only `multiple: true`, and one with
// Shuffle options carries `order`, the authored index of each option as shown
// (locked ones in their places), so answers stay authored indices. An allowlist keeps new author-only
// fields out. Stored content is read with checked assertions, so a malformed
// question loses fields instead of panicking; a calculated part whose template
// cannot be computed fails the view instead, never showing its stored example
// (Epo 2026-12-21, "Show the error").
func LearnerView(q map[string]any) (map[string]any, error) {
	return learnerView(q, func(values []any, _ string) []any { return shuffled(values, rand.Shuffle) })
}

// LearnerViewsSeeded is LearnerViews with each part's matching options,
// ordering items and shuffled mcq options in an order fixed by seed and the part: an attempt answered on
// paper reads the same letters on every load as the read call gets.
func LearnerViewsSeeded(qs []map[string]any, seed string) ([]map[string]any, error) {
	return LearnerViewsRun(qs, seed, 0)
}

// LearnerViewsRun is LearnerViewsSeeded for a practice run (Study again's
// variant): a calculated part's order also follows the run, so a new run
// moves its right option as it changes its numbers (Epo 2026-12-21). Run 0
// keeps the seed's order, and other parts keep it on every run.
func LearnerViewsRun(qs []map[string]any, seed string, run uint32) ([]map[string]any, error) {
	out := make([]map[string]any, len(qs))
	for i, q := range qs {
		calculated := map[string]bool{}
		list, _ := q["parts"].([]any)
		for _, raw := range list {
			p, _ := raw.(map[string]any)
			if id, ok := p["id"].(string); ok && run > 0 && (p["calculationId"] != nil || p["calculation"] != nil) {
				calculated[id] = true
			}
		}
		view, err := learnerView(q, func(values []any, partID string) []any {
			h := fnv.New64a()
			_, _ = h.Write([]byte(seed + "/" + partID))
			if calculated[partID] {
				_, _ = h.Write([]byte("/" + strconv.FormatUint(uint64(run), 10)))
			}
			return shuffled(values, rand.New(rand.NewPCG(h.Sum64(), 0)).Shuffle)
		})
		if err != nil {
			return nil, err
		}
		out[i] = view
	}
	return out, nil
}

// learnerView reads a part still holding its template as the template's first
// example, as public, review and Explore grading resolve it (Epo 2026-12-21);
// the part itself is not written. A template that cannot be computed fails
// the view like an invalid question, never showing the stored example.
func learnerView(q map[string]any, shuffle func(values []any, partID string) []any) (map[string]any, error) {
	out := map[string]any{}
	for _, key := range []string{"id", "stem", "groups", "layout", "labels", "level"} {
		if v, ok := q[key]; ok {
			out[key] = v
		}
	}
	parts := []any{}
	list, _ := q["parts"].([]any)
	for _, raw := range list {
		p, _ := raw.(map[string]any)
		if template, ok := p["calculation"].(string); ok {
			first, err := resolvedPart(p, template, "", 0)
			if err != nil {
				return nil, inPart(p, err)
			}
			p = first
		}
		a, _ := p["answer"].(map[string]any)
		learner := map[string]any{"type": a["type"]}
		partID, _ := p["id"].(string)
		switch a["type"] {
		case "mcq":
			learner["options"] = a["options"]
			// Only whether to answer with checkboxes: several correct options
			// (Epo 2026-11-08) or Multiple answer (Epo 2026-11-15); the key
			// itself stays out.
			if correct, _ := a["correct"].([]any); len(correct) > 1 || a["multiple"] == true {
				learner["multiple"] = true
			}
			if a["shuffle"] == true {
				options, _ := a["options"].([]any)
				locked, _ := a["locked"].([]any)
				learner["order"] = shownOrder(len(options), locked, func(free []any) []any { return shuffle(free, partID) })
			}
		case "short":
			if unit, ok := a["unit"]; ok {
				learner["unit"] = unit
			}
		case "coding":
			learner = codingPrompt(a)
		case "matching":
			options, _ := a["options"].([]any)
			learner["options"] = shuffle(options, partID)
			left := []any{}
			pairs, _ := a["pairs"].([]any)
			for _, raw := range pairs {
				pair, _ := raw.(map[string]any)
				left = append(left, pair["left"])
			}
			learner["left"] = left
		case "gaps":
			accepted, _ := a["accepted"].([]any)
			learner["gaps"] = len(accepted)
		case "ordering":
			items, _ := a["items"].([]any)
			learner["items"] = shuffle(items, partID)
		case "canvas":
			// Answered in the canvas above (PartAnswerCanvas).
			if a["shared"] == true {
				learner["shared"] = true
			}
		}
		if _, ok := p["calculationId"]; ok {
			out["calculated"] = true
		}
		part := map[string]any{"id": p["id"], "blocks": p["blocks"], "answer": learner, "marks": partMarks(p)}
		if group, ok := p["group"]; ok {
			part["group"] = group
		}
		parts = append(parts, part)
	}
	out["parts"] = parts
	return out, nil
}

// LearnerViews applies LearnerView to a list.
func LearnerViews(qs []map[string]any) ([]map[string]any, error) {
	out := make([]map[string]any, len(qs))
	for i, q := range qs {
		view, err := LearnerView(q)
		if err != nil {
			return nil, err
		}
		out[i] = view
	}
	return out, nil
}

// shownOrder is an mcq's option indices as Shuffle options shows them: the
// locked ones in their own places, the others shuffled into the rest.
func shownOrder(count int, locked []any, shuffle func(free []any) []any) []any {
	keep := map[int]bool{}
	for _, v := range locked {
		if n, ok := num(v); ok {
			keep[int(n)] = true
		}
	}
	free := []any{}
	for i := range count {
		if !keep[i] {
			free = append(free, i)
		}
	}
	free = shuffle(free)
	out := make([]any, count)
	for i := range count {
		if keep[i] {
			out[i] = i
			continue
		}
		out[i], free = free[0], free[1:]
	}
	return out
}

// ShownChoices is an mcq learner view's options in the order shown, with each
// one's authored index (what an answer stores).
func ShownChoices(view map[string]any) ([]any, []int) {
	options, _ := view["options"].([]any)
	order, _ := view["order"].([]any)
	texts := make([]any, len(options))
	indexes := make([]int, len(options))
	for i := range options {
		indexes[i] = i
		if i < len(order) {
			if n, ok := num(order[i]); ok && int(n) >= 0 && int(n) < len(options) {
				indexes[i] = int(n)
			}
		}
		texts[i] = options[indexes[i]]
	}
	return texts, indexes
}

func shuffled(values []any, shuffle func(n int, swap func(i, j int))) []any {
	out := append([]any{}, values...)
	shuffle(len(out), func(i, j int) { out[i], out[j] = out[j], out[i] })
	return out
}

// AssetIDs returns the editor assets referenced by a quiz question's images,
// its drawn canvases' boards, pictures and the pictures on their boards, and
// its drawn sample answers' boards and images.
func AssetIDs(q map[string]any) []string {
	var ids []string
	for _, blocks := range blockLists(q) {
		for _, raw := range blocks {
			if id, ok := imageAssetID(raw); ok {
				ids = append(ids, id)
			}
			if board, image, ok := drawnCanvas(raw); ok {
				ids = append(ids, board, image)
				ids = append(ids, PictureAssets(raw.(map[string]any))...)
			}
		}
	}
	parts, _ := q["parts"].([]any)
	for _, raw := range parts {
		if sample := drawnSample(raw); sample != nil {
			ids = append(ids, sample["board"].(string), sample["image"].(string))
		}
	}
	return ids
}

// DrawnBoard is a drawn board of a question with its picture: a drawn canvas
// block, or a canvas part's drawn sample answer (Sample). Board and Image are
// its assets, Pictures the pictures on its board, each id on the board to its
// image asset: a sample's are those of the canvas its part answers in, which
// it started as a copy of.
type DrawnBoard struct {
	Board, Image string
	Pictures     map[string]string
	Sample       bool
}

// DrawnBoards are q's drawn canvas blocks in block order, then its parts'
// drawn sample answers in part order.
func DrawnBoards(q map[string]any) []DrawnBoard {
	var out []DrawnBoard
	for _, blocks := range blockLists(q) {
		for _, raw := range blocks {
			if board, image, ok := drawnCanvas(raw); ok {
				out = append(out, DrawnBoard{Board: board, Image: image, Pictures: CanvasPictures(raw.(map[string]any))})
			}
		}
	}
	parts, _ := q["parts"].([]any)
	for i, raw := range parts {
		sample := drawnSample(raw)
		if sample == nil {
			continue
		}
		drawn := DrawnBoard{Board: sample["board"].(string), Image: sample["image"].(string), Sample: true}
		if canvas, ok := PartAnswerCanvas(q, i); ok {
			drawn.Pictures = CanvasPictures(canvas.Block)
		}
		out = append(out, drawn)
	}
	return out
}

// DrawnImage is the picture q names beside board: its drawn canvas's image or
// its drawn sample answer's, or "".
func DrawnImage(q map[string]any, board string) string {
	for _, blocks := range blockLists(q) {
		for _, raw := range blocks {
			if named, image, ok := drawnCanvas(raw); ok && named == board {
				return image
			}
		}
	}
	parts, _ := q["parts"].([]any)
	for _, raw := range parts {
		if sample := drawnSample(raw); sample != nil && sample["board"] == board {
			return sample["image"].(string)
		}
	}
	return ""
}

// DrawnSampleImage is the editor asset of a part's drawn sample answer image,
// which marking sends before the student's drawing (Q3), or "".
func DrawnSampleImage(part map[string]any) string {
	if sample := drawnSample(part); sample != nil {
		return sample["image"].(string)
	}
	return ""
}

// drawnSample is a part's drawn sample answer, {board, image}, or nil.
func drawnSample(raw any) map[string]any {
	p, _ := raw.(map[string]any)
	a, _ := p["answer"].(map[string]any)
	sample, _ := a["sample"].(map[string]any)
	board, okBoard := sample["board"].(string)
	image, okImage := sample["image"].(string)
	if a["type"] != "canvas" || !okBoard || !okImage || board == "" || image == "" {
		return nil
	}
	return sample
}

// PictureAssets is the image assets a drawn canvas block's board shows, in
// the order of their ids on the board.
func PictureAssets(b map[string]any) []string {
	pictures := CanvasPictures(b)
	ids := make([]string, 0, len(pictures))
	for _, id := range slices.Sorted(maps.Keys(pictures)) {
		ids = append(ids, pictures[id])
	}
	return ids
}

// QuestionPictures groups picture assets by canvas so each has its own byte budget.
func QuestionPictures(q map[string]any) [][]string {
	var ids [][]string
	for _, blocks := range blockLists(q) {
		for _, raw := range blocks {
			if _, _, ok := drawnCanvas(raw); ok {
				if pictures := PictureAssets(raw.(map[string]any)); len(pictures) > 0 {
					ids = append(ids, pictures)
				}
			}
		}
	}
	return ids
}

// drawnCanvas is a drawn canvas block's board and picture.
func drawnCanvas(raw any) (board, image string, ok bool) {
	b, _ := raw.(map[string]any)
	board, okBoard := b["board"].(string)
	image, okImage := canvasImage(b)
	return board, image, okBoard && okImage && board != ""
}

// RewriteAssetIDs maps image assets through idMap and removes images whose
// asset has no replacement, as a drawn sample answer goes whole; a drawn
// canvas keeps every asset it names, its board, its picture and the pictures
// on its board, mapped where idMap has a copy and named as it was where it has
// none (Epo 2026-12-10: a reference that cannot be resolved never empties
// what holds it). It returns false when a part is left without content,
// because that question can no longer be stored.
func RewriteAssetIDs(q map[string]any, idMap map[string]string) bool {
	rewrite := func(raw any) []any {
		blocks, _ := raw.([]any)
		kept := []any{}
		for _, block := range blocks {
			if id, ok := imageAssetID(block); ok {
				if idMap[id] == "" {
					continue
				}
				block.(map[string]any)["image"].(map[string]any)["assetId"] = idMap[id]
			}
			if board, image, ok := drawnCanvas(block); ok {
				// An asset with no copy (gone, or not the copier's to copy)
				// stays named: the canvas keeps its reference and shows what
				// it cannot load as missing (Epo 2026-12-10).
				moved := func(asset string) string {
					if copied := idMap[asset]; copied != "" {
						return copied
					}
					return asset
				}
				b := block.(map[string]any)
				b["board"], b["image"] = moved(board), moved(image)
				if pictures := CanvasPictures(b); pictures != nil {
					next := make(map[string]any, len(pictures))
					for id, asset := range pictures {
						next[id] = moved(asset)
					}
					b["pictures"] = next
				}
			}
			kept = append(kept, block)
		}
		return kept
	}
	q["stem"] = rewrite(q["stem"])
	groups, _ := q["groups"].([]any)
	for _, raw := range groups {
		if g, ok := raw.(map[string]any); ok {
			g["blocks"] = rewrite(g["blocks"])
		}
	}
	parts, _ := q["parts"].([]any)
	for _, raw := range parts {
		p, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		had, _ := p["blocks"].([]any)
		p["blocks"] = rewrite(p["blocks"])
		p["solution"] = rewrite(p["solution"])
		// Emptied by its removed images. A part written with no blocks (a
		// file's graded quiz's one part, paperQuestion) stands as it is.
		if len(had) > 0 && len(p["blocks"].([]any)) == 0 {
			return false
		}
		// A drawn sample answer goes whole when either asset has no replacement;
		// the part stands without it.
		if sample := drawnSample(p); sample != nil {
			board, image := idMap[sample["board"].(string)], idMap[sample["image"].(string)]
			if board == "" || image == "" {
				delete(p["answer"].(map[string]any), "sample")
			} else {
				sample["board"], sample["image"] = board, image
			}
		}
	}
	return true
}

func blockLists(q map[string]any) [][]any {
	stem, _ := q["stem"].([]any)
	lists := [][]any{stem}
	groups, _ := q["groups"].([]any)
	for _, raw := range groups {
		if g, ok := raw.(map[string]any); ok {
			blocks, _ := g["blocks"].([]any)
			lists = append(lists, blocks)
		}
	}
	parts, _ := q["parts"].([]any)
	for _, raw := range parts {
		if p, ok := raw.(map[string]any); ok {
			blocks, _ := p["blocks"].([]any)
			solution, _ := p["solution"].([]any)
			lists = append(lists, blocks, solution)
		}
	}
	return lists
}

func imageAssetID(raw any) (string, bool) {
	b, ok := raw.(map[string]any)
	if !ok || b["type"] != "image" {
		return "", false
	}
	im, _ := b["image"].(map[string]any)
	id, ok := im["assetId"].(string)
	return id, ok && id != ""
}

// GradingText is the question text a grader sees for one part: the stem, the
// earlier parts and the part itself, with figures as their descriptions. A
// group's text and figures come once, before the group's first part, so a part
// inside a group is graded with its context; a question with no group reads
// exactly as it did before groups.
func GradingText(q map[string]any, partIndex int) string {
	text, _ := GradingTextAndFigures(q, partIndex)
	return text
}

// GradingTextAndFigures is GradingText with its images numbered in order,
// "[Figure 1: description]", and their `image` values (an editor asset id or
// a bank URL) in that order, sent with the part as "Figure N:" (Epo
// 2026-11-23). A drawn canvas is one by its picture, as set, but the canvas
// the part answers in, which marking sends as the answer: its own
// (QuestionBlocks), or the stem's or group's a shared part answers in (Epo
// 2026-11-23). A graph has no stored picture and stays "[Figure: ...]".
func GradingTextAndFigures(q map[string]any, partIndex int) (string, []map[string]any) {
	return gradingTextAndFigures(q, partIndex, false)
}

// PaperTextAndFigures is GradingTextAndFigures for a paper, whose answers are
// on its pages: every canvas is a figure, as set, the one the part answers in
// too (Epo 2026-11-23).
func PaperTextAndFigures(q map[string]any, partIndex int) (string, []map[string]any) {
	return gradingTextAndFigures(q, partIndex, true)
}

func gradingTextAndFigures(q map[string]any, partIndex int, paper bool) (string, []map[string]any) {
	var figures []map[string]any
	blocksText := func(blocks []any) string { return blocksTextNumbered(blocks, &figures) }
	// Online, a shared part's answer canvas, the stem's or its group's, is
	// left out where it sits.
	answer, _ := PartAnswerCanvas(q, partIndex)
	if paper || answer.Section == "part" {
		answer = AnswerCanvas{}
	}
	without := func(blocks []any, section, id string) []any {
		if answer.Section != section || answer.ID != id {
			return blocks
		}
		return slices.Delete(slices.Clone(blocks), answer.Index, answer.Index+1)
	}
	stem, _ := q["stem"].([]any)
	sections := []string{blocksText(without(stem, "stem", ""))}
	parts, _ := q["parts"].([]any)
	shared := map[string]bool{}
	context := func(p map[string]any) {
		if group, grouped := p["group"].(string); grouped && !shared[group] {
			shared[group] = true
			if text := blocksText(without(GroupBlocks(q, p), "group", group)); text != "" {
				sections = append(sections, "Shared context: "+text)
			}
		}
	}
	for i, raw := range parts[:partIndex] {
		p, _ := raw.(map[string]any)
		context(p)
		sections = append(sections, fmt.Sprintf("Earlier part %d: %s", i+1, blocksText(QuestionBlocks(p))))
	}
	p, _ := parts[partIndex].(map[string]any)
	context(p)
	own := QuestionBlocks(p)
	if paper {
		own, _ = p["blocks"].([]any)
	}
	sections = append(sections, "Part to grade: "+blocksText(own))
	nonEmpty := sections[:0]
	for _, section := range sections {
		if section != "" {
			nonEmpty = append(nonEmpty, section)
		}
	}
	return strings.Join(nonEmpty, "\n\n"), figures
}

// PartText is a part's own text as a paper shows it: the question's stem and
// any shared context before its first part, then the part's blocks.
func PartText(q map[string]any, partIndex int) string {
	parts, _ := q["parts"].([]any)
	p, _ := parts[partIndex].(map[string]any)
	var sections []string
	if partIndex == 0 {
		stem, _ := q["stem"].([]any)
		sections = append(sections, blocksText(stem))
	}
	if group, grouped := p["group"].(string); grouped {
		first := true
		for _, raw := range parts[:partIndex] {
			earlier, _ := raw.(map[string]any)
			if earlier["group"] == group {
				first = false
			}
		}
		if first {
			sections = append(sections, blocksText(GroupBlocks(q, p)))
		}
	}
	sections = append(sections, blocksText(QuestionBlocks(p)))
	nonEmpty := sections[:0]
	for _, section := range sections {
		if section != "" {
			nonEmpty = append(nonEmpty, section)
		}
	}
	return strings.Join(nonEmpty, "\n\n")
}

func blocksText(blocks []any) string {
	return blocksTextNumbered(blocks, nil)
}

// blocksTextNumbered is blocksText; with figures it numbers each image after
// those already in it and appends the image's `image` value.
func blocksTextNumbered(blocks []any, figures *[]map[string]any) string {
	out := make([]string, 0, len(blocks))
	for _, raw := range blocks {
		b, _ := raw.(map[string]any)
		str := func(key string) string { s, _ := b[key].(string); return s }
		switch b["type"] {
		case "text":
			out = append(out, str("text"))
		case "image", "graph", "canvas":
			// A canvas only as its picture; an empty one shows nothing.
			canvas, drawn := canvasImage(b)
			if b["type"] == "canvas" && !drawn {
				continue
			}
			label := "Figure"
			if image, ok := b["image"].(map[string]any); ok && b["type"] == "image" && figures != nil {
				*figures = append(*figures, image)
				label = fmt.Sprintf("Figure %d", len(*figures))
			}
			if drawn && figures != nil {
				*figures = append(*figures, map[string]any{"assetId": canvas})
				label = fmt.Sprintf("Figure %d", len(*figures))
			}
			if description := str("description"); description != "" {
				out = append(out, "["+label+": "+description+"]")
			} else {
				out = append(out, "["+label+"]")
			}
		case "table":
			rows, _ := b["rows"].([]any)
			lines := make([]string, 0, len(rows))
			for _, row := range rows {
				cells := []string{}
				for _, cell := range row.([]any) {
					s, _ := cell.(string)
					cells = append(cells, s)
				}
				lines = append(lines, strings.Join(cells, " | "))
			}
			out = append(out, strings.Join(lines, "\n"))
		case "chart":
			title := str("title")
			labels, _ := b["labels"].([]any)
			series, _ := b["series"].([]any)
			lines := []string{title}
			for _, raw := range series {
				s, _ := raw.(map[string]any)
				values, _ := s["values"].([]any)
				pairs := make([]string, len(values))
				for i, v := range values {
					label, _ := labels[i].(string)
					if n, ok := num(v); ok {
						pairs[i] = label + "=" + strconv.FormatFloat(n, 'f', -1, 64)
					} else {
						pairs[i] = label + "=–" // an empty cell
					}
				}
				name, _ := s["name"].(string)
				lines = append(lines, name+": "+strings.Join(pairs, ", "))
			}
			out = append(out, strings.Join(lines, "\n"))
		case "plot":
			title := str("title")
			if unit := str("unit"); unit != "" {
				title += " (" + unit + ")"
			}
			lines := []string{title, str("yTitle") + " against " + str("xTitle")}
			series, _ := b["series"].([]any)
			for _, raw := range series {
				s, _ := raw.(map[string]any)
				points, _ := s["points"].([]any)
				pairs := make([]string, len(points))
				for i, p := range points {
					xy, _ := tuple(p, 2)
					if len(xy) == 2 {
						pairs[i] = "(" + strconv.FormatFloat(xy[0], 'f', -1, 64) + ", " + strconv.FormatFloat(xy[1], 'f', -1, 64) + ")"
					}
				}
				name, _ := s["name"].(string)
				lines = append(lines, name+": "+strings.Join(pairs, " "))
			}
			for _, key := range []string{"lines", "marks"} {
				items, _ := b[key].([]any)
				for _, raw := range items {
					item, _ := raw.(map[string]any)
					if label, _ := item["label"].(string); label != "" {
						lines = append(lines, label)
					}
				}
			}
			out = append(out, strings.Join(lines, "\n"))
		}
	}
	return strings.Join(out, "\n\n")
}

// RepairFigure is a live chart, plot or graph as readers draw it (Epo
// 2026-10-17, 2026-10-18): a chart's series and a graph's elements are all
// kept up to twice their caps, which two people's adds at once may reach (Epo
// 2026-11-22), and only a tampered list past that keeps its first ones; a pie
// or stacked chart keeps its first series; a chart series' values
// are padded with null or cut to its labels; a line plot's series of fewer
// than two points is skipped (before the cap); a graph element naming a point
// that is gone is skipped. A block needing none of it comes back as it is;
// the input is never changed. The collaboration server's repair_figure and
// the browser's repairFigureBlock are the same; all three run
// testdata/repairs/figures.json. Go draws nothing, so only its index text
// uses it, for stored content a whole-document write left as sent.
func RepairFigure(block map[string]any) map[string]any {
	kind, _ := block["kind"].(string)
	var list string
	var max int
	switch block["type"] {
	case "chart":
		list, max = "series", fieldlimits.Merged(fieldlimits.QuestionChartSeries)
		if kind == "pie" || kind == "stacked" {
			max = 1
		}
	case "plot":
		list, max = "series", fieldlimits.QuestionPlotSeries
	case "graph":
		list, max = "elements", fieldlimits.Merged(fieldlimits.QuestionGraphElements)
	default:
		return block
	}
	entries, ok := block[list].([]any)
	if !ok {
		return block
	}
	changed := false
	kept := entries
	if block["type"] == "plot" && kind != "scatter" {
		kept = []any{}
		for _, raw := range entries {
			s, _ := raw.(map[string]any)
			if points, ok := s["points"].([]any); !ok || len(points) >= 2 {
				kept = append(kept, raw)
			}
		}
		changed = len(kept) != len(entries)
	}
	if len(kept) > max {
		kept, changed = kept[:max], true
	}
	if labels, ok := block["labels"].([]any); ok && block["type"] == "chart" {
		resized := make([]any, len(kept))
		for i, raw := range kept {
			resized[i] = raw
			s, ok := raw.(map[string]any)
			values, isList := s["values"].([]any)
			if !ok || !isList || len(values) == len(labels) {
				continue
			}
			padded := make([]any, len(labels))
			copy(padded, values)
			copied := make(map[string]any, len(s))
			for key, value := range s {
				copied[key] = value
			}
			copied["values"] = padded
			resized[i], changed = copied, true
		}
		kept = resized
	}
	if block["type"] == "graph" {
		points := map[string]bool{}
		for _, raw := range kept {
			if e, _ := raw.(map[string]any); e["type"] == "point" {
				if id, ok := e["id"].(string); ok {
					points[id] = true
				}
			}
		}
		named := []any{}
		for _, raw := range kept {
			e, _ := raw.(map[string]any)
			refs, _ := e["points"].([]any)
			if center, ok := e["center"]; ok {
				refs = append(append([]any{}, refs...), center)
			}
			whole := true
			for _, ref := range refs {
				if id, ok := ref.(string); ok && !points[id] {
					whole = false
				}
			}
			if whole {
				named = append(named, raw)
			}
		}
		changed = changed || len(named) != len(kept)
		kept = named
	}
	if !changed {
		return block
	}
	out := make(map[string]any, len(block))
	for key, value := range block {
		out[key] = value
	}
	out[list] = kept
	return out
}

// PromptText is a question's words for a one-line listing: its stem, or its
// first part's text when the stem is empty, figures as their descriptions,
// without bold, italic or underline markers.
func PromptText(q map[string]any) string {
	stem, _ := q["stem"].([]any)
	if text := strings.TrimSpace(StripMarks(blocksText(stem))); text != "" {
		return text
	}
	parts, _ := q["parts"].([]any)
	if len(parts) == 0 {
		return ""
	}
	p, _ := parts[0].(map[string]any)
	return strings.TrimSpace(StripMarks(blocksText(QuestionBlocks(p))))
}
